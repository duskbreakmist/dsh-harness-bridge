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
    description: 'Delegate to a new DSH desktop chat with run(text). Returns sessionId, status and final reply. If running, use result(sessionId). send(sessionId,text) continues and waits. create, status and cancel also available. Each child gets a new empty workspace. Optional folder (simple new name) for run/create. trace(sessionId, optional turn and offset) reads tool metadata. Never retry ambiguous sends.',
    timeoutMs: 60000,
    parameters: {
      type: 'object', required: ['op'], additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['run', 'create', 'send', 'status', 'result', 'trace', 'cancel'] },
        folder: { type: 'string' }, turn: { type: 'integer' }, offset: { type: 'integer' },
        sessionId: { type: 'string' }, text: { type: 'string' },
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
      let { op, sessionId, text, folder } = args
      let workspace
      try {
        if (op === 'run') {
          if (Object.keys(args).some(key => !['op', 'text', 'folder'].includes(key)) || !Object.hasOwn(args, 'text')) throw new Refusal('run requires only text')
          parseRequest(Buffer.from(JSON.stringify({ op: 'send', text, sessionId: 'session-00000000-0000-0000-0000-000000000000' })))
          ;({ sessionId, workspace } = await call({ op: 'create', folder }))
          const ack = await call({ op: 'send', sessionId, text })
          if (!ack.accepted) return { sessionId, ...(workspace && { workspace }), status: 'not_accepted' }
        } else {
          if (!['create', 'send', 'status', 'result', 'trace', 'cancel'].includes(op)) throw new Refusal('invalid operation')
          const value = await call(args)
          if (op !== 'send') return { sessionId, ...value }
          if (!value.accepted) return { sessionId, ...(workspace && { workspace }), status: 'not_accepted' }
        }
        const deadline = performance.now() + 30000
        for (;;) {
          const result = await call({ op: 'result', sessionId })
          if (!['unconfirmed', 'running'].includes(result.status) || performance.now() >= deadline) {
            return { sessionId, ...(workspace && { workspace }), ...result }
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
