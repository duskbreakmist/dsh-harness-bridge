import { randomUUID } from 'node:crypto'
import { Refusal } from './paths.mjs'
import { parseRequest } from './queue.mjs'
import { readSessionHistory, readSessionState } from './session_read.mjs'
import { maxWaitMs, waitForSession } from './session_wait.mjs'

const sessionIdPattern = /^session-[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const grouping = { archive: 'archiveSession', restore: 'unarchiveSession', pin: 'pinSession', unpin: 'unpinSession' }
export const controlOperations = ['send', 'continue', 'cancel', 'status', 'rename', 'list_sessions',
  'list_workspaces', 'inspect', 'queue', 'fork', 'archive', 'pin']
const notificationOperations = ['list_notifications', 'dismiss_notification']

function page(items, { offset = 0, limit = 50 }) {
  return { items: items.slice(offset, offset + limit), nextOffset: offset + limit < items.length ? offset + limit : null }
}

function titleOf(values) {
  const title = values?.title ?? values?.sessionTitle
  return typeof title === 'string' ? title : title?.title
}

async function discovery(host, request, signal) {
  const { op, workspaceId, query } = request
  const workspaces = host.workspaceRegistry.list()
  const needle = query?.trim().toLowerCase()
  const matches = text => typeof text === 'string' && text.toLowerCase().includes(needle)
  if (op === 'list_workspaces') {
    const rows = workspaces.filter(workspace => !needle || [workspace.id, workspace.title, workspace.path].some(matches))
    return page(rows.map(w => ({ workspaceId: w.id, title: w.title, path: w.path, sessionCount: w.sessionIds.length })), request)
  }
  if (workspaceId !== undefined && !host.workspaceRegistry.get(workspaceId)) throw new Refusal('workspace_not_found')
  const [list, search] = await Promise.all([
    host.sessionController.list({}, signal),
    needle ? host.sessionController.search({ query: query.trim() }, signal).catch(error => {
      signal.throwIfAborted()
      if (/session search is disabled/i.test(error?.message)) return { unavailable: true }
      throw error
    }) : undefined,
  ])
  const snippets = new Map()
  for (const item of search?.items ?? []) {
    if (!snippets.has(item.sessionId)) snippets.set(item.sessionId, item.snippet)
  }
  const membership = new Map(workspaces.flatMap(w => w.sessionIds.map(id => [id, w.id])))
  const archived = new Set(host.workspaceRegistry.archivedSessionIds ?? [])
  const pinned = new Set(host.workspaceRegistry.pinnedSessionIds ?? [])
  const rows = list.items.map(({ sessionId, cwd, updatedAt, blank, running, projections }) => ({
    sessionId, workspaceId: membership.get(sessionId), title: titleOf(projections?.values ?? projections),
    cwd, updatedAt, blank, running, archived: archived.has(sessionId), pinned: pinned.has(sessionId),
    ...(snippets.has(sessionId) && { snippet: snippets.get(sessionId) }),
  })).filter(item => (workspaceId === undefined || item.workspaceId === workspaceId) &&
    (!needle || snippets.has(item.sessionId) || [item.title, item.sessionId].some(matches)))
  return { ...page(rows, request), ...(search && { contentSearch: search.unavailable ? 'disabled' : search.hasMore ? 'partial' : 'complete' }) }
}

export async function controlSession(host, request, signal, requestId = randomUUID()) {
  signal.throwIfAborted()
  const { op, sessionId, text, title } = request
  const ref = { sessionId }
  const submitting = op === 'send' || op === 'continue'
  try {
    if (submitting) {
      const content = text === undefined ? [] : [{ type: 'text', text }]
      const receipt = await host.sessionController.prompt({ ...ref, requestId, mode: request.mode ?? 'queue', content }, signal)
      return { ...ref, requestId, status: receipt.accepted ? 'accepted' : 'not_accepted' }
    }
    if (op === 'cancel') {
      const receipt = await host.sessionController.cancel(ref)
      return { ...ref, status: receipt.accepted ? 'cancel_requested' : 'not_accepted' }
    }
    if (op === 'rename') {
      const renamed = await host.sessionController.rename({ ...ref, title })
      return { ...ref, status: 'ok', title: renamed.title, seq: renamed.seq }
    }
    if (op === 'list_sessions' || op === 'list_workspaces') return { status: 'ok', ...await discovery(host, request, signal) }
    if (op === 'fork') {
      const forked = await host.sessionController.fork({ ...ref, atSeq: request.atSeq })
      return { ...ref, status: 'ok', forkedSessionId: forked.sessionId }
    }
    if (op === 'archive' || op === 'pin') {
      const action = op === 'archive' ? (request.archived ? 'archive' : 'restore') : (request.pinned ? 'pin' : 'unpin')
      const args = action === 'archive' ? { ...ref, stopActivity: request.stopActivity === true } : ref
      await host.workspaceController[grouping[action]](args)
      return { ...ref, status: 'ok', ...(op === 'archive' ? { archived: request.archived } : { pinned: request.pinned }) }
    }
    if (op === 'queue') {
      const action = request.action === 'edit' ? { kind: 'edit', content: [{ type: 'text', text }] } : { kind: request.action }
      const receipt = await host.sessionController.updateQueue({ ...ref, itemId: request.itemId, action })
      return { ...ref, status: receipt.accepted ? 'ok' : 'not_accepted', itemId: request.itemId, accepted: !!receipt.accepted }
    }
    const state = await readSessionState(host, ref, signal)
    const summary = { ...ref, status: 'ok', active: state.active, running: state.running, cursor: state.cursor,
      queued: state.queue?.length ?? null, pendingInput: state.pendingInput.length }
    if (op !== 'inspect') return summary
    const snapshot = await host.sessionController.projections(ref, signal)
    const queued = state.queue && page(state.queue, request)
    const queue = queued?.items.map(({ id, rpcId, placement, content }) => {
      const text = content.filter(block => block.type === 'text').map(block => block.text).join('\n')
      return { itemId: id, requestId: rpcId, placement, text: text.slice(0, 2048), textTruncated: text.length > 2048,
        attachments: content.filter(block => block.type !== 'text').length }
    })
    return { ...summary, title: titleOf(snapshot?.values), model: snapshot?.values?.modelSelection?.next,
      inputKinds: state.pendingInput, queue: queue ?? null, nextOffset: queued?.nextOffset ?? null }
  } catch (error) {
    signal.throwIfAborted()
    if (error?.code === 'session/not-found') return { ...ref, status: 'session_unavailable' }
    if (error?.code === 'session/agent-busy' || error?.code === 'session/title-invalid') return { ...ref, status: 'not_accepted' }
    if (error?.code === 'session/queue-item-not-found' || error?.code === 'session/steer-unavailable' ||
      error?.code === 'workspace/session-active') return { ...ref, status: error.code }
    if (error instanceof Refusal) return { ...ref, status: 'invalid_request', error: error.message }
    return { ...ref, ...(submitting && { requestId }), status: 'outcome_unknown' }
  }
}

export function registerSessionControl(host, getController = () => undefined,
  creationHint = () => '配置 experimentRoot 后可从插件自动创建普通对话') {
  host.tools.register({
    name: 'bridge_session',
    description: '操作普通 DSH 对话，无需父子绑定。send/continue 可用 notifyOnCompletion:true 后台派发；收到 dispatched 后立即结束本轮，不要 wait 或轮询，任务结束会自动叫醒本对话。用 list_notifications 查看本对话的待发通知，dismiss_notification 按 requestId 撤销。create 新建会话；wait 同步等待；也支持搜索、检查、编辑队列、取消、改名、分叉、归档和置顶。',
    parameters: {
      type: 'object', required: ['op'], additionalProperties: false,
      properties: {
        op: { type: 'string', enum: ['create', 'wait', ...controlOperations, ...notificationOperations] },
        sessionId: { type: 'string', pattern: sessionIdPattern.source },
        text: { type: 'string' }, title: { type: 'string' },
        workspace: { type: 'string' }, workspaceId: { type: 'string' }, folder: { type: 'string' },
        existing: { type: 'boolean' }, provider: { type: 'string' }, model: { type: 'string' }, reasoningEffort: { type: 'string' },
        query: { type: 'string' }, limit: { type: 'integer' }, offset: { type: 'integer' },
        itemId: { type: 'string' }, action: { type: 'string', enum: ['edit', 'remove', 'steer'] },
        mode: { type: 'string', enum: ['queue', 'steer'] }, atSeq: { type: 'integer' },
        notifyOnCompletion: { type: 'boolean' },
        archived: { type: 'boolean' }, pinned: { type: 'boolean' }, stopActivity: { type: 'boolean' },
        requestId: { type: 'string' }, timeoutMs: { type: 'integer', minimum: 1, maximum: maxWaitMs },
      },
    },
    output: {
      schema: { type: 'object', additionalProperties: true, properties: {} },
      render: (_, value) => [{ type: 'text', text: JSON.stringify(value) }],
    },
    async execute(args, { agent, signal }) {
      signal.throwIfAborted()
      const callerId = agent?.session?.id
      if (!callerId || host.agents.get(callerId) !== agent) return { status: 'session_unavailable' }
      if (!['create', 'wait', ...controlOperations, ...notificationOperations].includes(args.op)) return { status: 'invalid_request' }
      try {
        if (args.op === 'wait') {
          const { sessionId, requestId, timeoutMs } = args
          if (Object.keys(args).some(key => !['op', 'sessionId', 'requestId', 'timeoutMs'].includes(key))) throw new Refusal('invalid wait fields')
          parseRequest(Buffer.from(JSON.stringify({ op: 'result', sessionId, requestId })))
          const read = async request => {
            const value = request.op === 'status' ? await controlSession(host, request, signal) :
              await readSessionHistory(host, request, signal, 'result')
            if (['session_unavailable', 'history_unavailable', 'outcome_unknown'].includes(value.status)) throw new Refusal(value.status)
            return value
          }
          return await waitForSession(read, { sessionId, requestId, timeoutMs }, signal)
        }
        const request = parseRequest(Buffer.from(JSON.stringify(args)))
        if (request.background !== undefined) return { status: 'invalid_request' }
        const controller = getController()
        if (controller) return await controller(request, signal, agent.session)
        if (request.notifyOnCompletion || notificationOperations.includes(request.op)) {
          return { status: 'notification_unavailable', error: creationHint() }
        }
        if (request.op === 'create') return { status: 'creation_unavailable', error: creationHint() }
        return await controlSession(host, request, signal)
      } catch (error) {
        signal.throwIfAborted()
        return error instanceof Refusal ? { status: 'invalid_request', error: error.message } : { status: 'outcome_unknown' }
      }
    },
  })
}
