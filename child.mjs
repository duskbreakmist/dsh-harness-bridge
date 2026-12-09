import { setTimeout as delay } from 'node:timers/promises'
import { parseRequest } from './queue.mjs'
import { Refusal } from './paths.mjs'

export function readResult(session, requestId, state) {
  if (!requestId) return { status: 'no_request' }
  if (state.pendingInput.length) return { status: 'needs_input' }
  if (state.running || state.queue?.length) return { status: 'running' }
  // 以 Host 的用户请求标识绑定轮次。手动续聊、日志不完整时拒绝猜测。
  const events = session.snapshotEvents()
  let turn, matched = false, message, reason
  for (const { type, data } of events) {
    if (type === 'turn/start') {
      if (matched) return { status: 'superseded' }
      turn = data.turn
    }
    if (type === 'user/message' && data.source?.kind === 'user') {
      if (matched) return { status: 'superseded' }
      matched = data.source.rpcId === requestId
    }
    if (!matched || turn === undefined || data.turn !== turn) continue
    if (type === 'assistant/message') message = data.message
    if (type === 'turn/end') reason = data.reason?.kind
  }
  if (!matched || !reason) return { status: 'unconfirmed' }
  if (reason !== 'completed') return { turn, status: reason === 'aborted' ? 'cancelled' : 'failed' }
  const reply = message?.content?.filter(c => c.type === 'text').map(c => c.text).join('\n')
  if (!reply?.trim()) return { turn, status: 'no_text' }
  if (Buffer.byteLength(JSON.stringify(reply)) > 65536) return { turn, status: 'too_large' }
  return { turn, status: 'completed', reply }
}

export function childTool(execute, lifetime) {
  return {
    name: 'bridge_child',
    description: '在工作区新建对话、委派任务、读取调用链和结果的原生工具。用户说在某已有工作区新开对话时用 run {folder:工作区名,existing:true,text:任务}。新目录盲测省略 existing。用户指定模型或委托你按任务选择时，先用 models 查可用 provider、model 与 reasoningEffort 的 ID，再传给 run/create。既有子对话用 set_effort 仅调整推理强度。委派优先用 background:true，收到 dispatched 后立即结束本轮。自动通知只查 result 和 trace。dismiss 取消通知，children 查询自己的子对话，send 续聊，status 查状态，cancel 停止。禁止用 shell、队列或查源码代替。错误时报告原因，勿重复派发。',
    timeoutMs: 60000,
    parameters: {
      type: 'object', required: ['op'], additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['run', 'create', 'children', 'models', 'set_effort', 'send', 'status', 'result', 'trace', 'dismiss', 'cancel'] },
        background: { type: 'boolean', description: 'run/send 后台执行并在完成后自动唤醒父对话' },
        existing: { type: 'boolean', description: '在已登记的指定工作区新建对话时为 true' }, folder: { type: 'string' }, turn: { type: 'integer' }, offset: { type: 'integer' },
        sessionId: { type: 'string' }, text: { type: 'string' },
        provider: { type: 'string', description: 'run/create 指定模型的提供方 ID，和 model 一起传入' },
        model: { type: 'string', description: 'run/create 指定模型 ID' },
        reasoningEffort: { type: 'string', description: 'run/create/set_effort 指定该模型支持的推理强度 ID' },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, exec) {
      const caller = exec.agent?.session
      if (!caller || !execute.isParent(caller)) throw new Refusal('parent not authorized')
      const signal = AbortSignal.any([lifetime, exec.signal])
      const call = request => execute(parseRequest(Buffer.from(JSON.stringify(request))), signal, undefined, caller)
      let { op, sessionId, text, folder, existing, background, provider, model, reasoningEffort } = args
      let workspace, selected
      try {
        if (op === 'run') {
          if (Object.keys(args).some(key => !['op', 'text', 'folder', 'existing', 'background', 'provider', 'model', 'reasoningEffort'].includes(key)) ||
              !Object.hasOwn(args, 'text')) throw new Refusal('invalid run fields')
          parseRequest(Buffer.from(JSON.stringify({ op: 'send', text, sessionId: 'session-00000000-0000-0000-0000-000000000000' })))
          if (background !== undefined && typeof background !== 'boolean') throw new Refusal('background must be boolean')
          ;({ sessionId, workspace, selected } = await call({ op: 'create', folder, existing, provider, model, reasoningEffort }))
          const ack = await call({ op: 'send', sessionId, text, background })
          if (!ack.accepted) return { sessionId, ...(workspace && { workspace }), status: 'not_accepted' }
        } else {
          if (!['create', 'children', 'models', 'set_effort', 'send', 'status', 'result', 'trace', 'dismiss', 'cancel'].includes(op)) throw new Refusal('invalid operation')
          const value = await call(args)
          if (op !== 'send') return sessionId ? { sessionId, ...value } : value
          if (!value.accepted) return { sessionId, ...(workspace && { workspace }), status: 'not_accepted' }
        }
        if (background) return { sessionId, ...(workspace && { workspace }), ...(selected && { selected }), status: 'dispatched',
          wakePending: true, instruction: '已登记完成通知。立即结束本轮，不要轮询或重复派发。' }
        const deadline = performance.now() + 45000
        for (;;) {
          const result = await call({ op: 'result', sessionId })
          if (!['unconfirmed', 'running'].includes(result.status) || performance.now() >= deadline) {
            const reply = { sessionId, ...(workspace && { workspace }), ...(selected && { selected }), ...result }
            if (result.status === 'completed') {
              try { reply.trace = await call({ op: 'trace', sessionId, turn: result.turn }) }
              catch { reply.trace = { status: 'unavailable' } }
            }
            return reply
          }
          await delay(500, undefined, { signal })
        }
      } catch (error) {
        signal.throwIfAborted()
        return { ...(sessionId ? { sessionId } : {}), ...(workspace && { workspace }), status: 'error',
          error: error instanceof Refusal ? error.message : 'Host outcome unknown. Check status before retrying.' }
      }
    },
  }
}
