import { mkdir, realpath } from 'node:fs/promises'
import { isAbsolute, join, relative, sep } from 'node:path'
import { traceTurn } from './trace.mjs'
import { registerUpdates } from './updates.mjs'
import { randomUUID } from 'node:crypto'
import { childTool, readResult } from './child.mjs'
import { startQueue, validFolder } from './queue.mjs'
import { checkDirectory, openDirectory, openQueue, Refusal } from './paths.mjs'

const sessionIdPattern = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const serviceNames = [
  'tools', 'agents', 'permissionPresets', 'sessionController', 'workingDirectory',
  'workspaceController', 'workspaceRegistry',
]

function acceptedPreset(permissions) {
  const preset = permissions.resolve('workspace-write')
  return preset?.sandbox === 'workspace-write' && preset.approval === 'ask'
}

export function createController(ctx, experiment, blindRoot) {
  const parents = new WeakMap()
  const owners = new Map()
  const requests = new Map()
  const sessionIds = new Map()
  const { agents, permissionPresets, sessionController, workingDirectory, workspaceController, workspaceRegistry } = ctx

  async function checkSession(sessionId) {
    const binding = sessionIds.get(sessionId)
    if (!binding) throw new Refusal('unknown session')
    const { workspaceId, directory } = binding
    await checkDirectory(directory)
    const root = directory.directory
    const workspace = workspaceRegistry.get(workspaceId)
    const agent = agents.get(sessionId)
    if (!agent || !workspace?.sessionIds?.includes(sessionId) || relative(root, workspace.path) !== '') {
      throw new Refusal('session is outside this experiment or no longer active in the Host')
    }
    const cwd = workingDirectory.get(agent.session)
    if (!isAbsolute(cwd)) throw new Refusal('invalid session working directory')
    const liveDirectory = await realpath(cwd)
    const subpath = relative(root, liveDirectory)
    if (subpath === '..' || subpath.startsWith('..' + sep) || isAbsolute(subpath)) {
      throw new Refusal('session working directory left the experiment')
    }
    return agent.session
  }

  // 只串行化短操作。子任务等待期间，外部控制器仍可查询或取消。
  let tail = Promise.resolve()
  function execute(request, signal, requestId = randomUUID(), caller) {
    const operation = tail.then(() => dispatch(request, signal, requestId, caller))
    tail = operation.catch(() => {})
    return operation
  }
  execute.isParent = session => parents.has(session)
  return execute

  async function dispatch(request, signal, requestId, caller) {
    signal.throwIfAborted()
    await checkDirectory(experiment)
    const parent = caller && parents.get(caller)
    if (caller !== undefined) {
      if (!parent || await checkSession(parent.id) !== caller || !acceptedPreset(permissionPresets) ||
          permissionPresets.current(caller) !== 'workspace-write') throw new Refusal('parent not authorized')
      if (request.op === 'create') {
        if (parent.created >= 4) throw new Refusal('child limit reached')
      } else if (!parent.children.has(request.sessionId)) throw new Refusal('not your child')
      if (request.op === 'send' && parent.sent >= 8) throw new Refusal('send limit reached')
    }
    if (!parent && request.folder !== undefined) throw new Refusal('folder requires parent tool')
    if (request.op === 'create' || request.op === 'create_parent') {
      if (sessionIds.size >= 64) throw new Refusal('session limit reached')
      if (!acceptedPreset(permissionPresets)) throw new Refusal('workspace-write preset requires approval policy ask')
      let directory = experiment
      if (parent) {
        if (!blindRoot) throw new Refusal('blind root unavailable')
        await checkDirectory(blindRoot)
        const name = request.folder ?? ('trial-' + randomUUID())
        if (!validFolder(name)) throw new Refusal('invalid new folder name')
        const target = join(blindRoot.directory, name)
        // 独占创建，拒绝复用已有目录和链接。失败后保留现场，不自动删除。
        try { await mkdir(target, { mode: 0o700 }) } catch { throw new Refusal('folder already exists or is unavailable') }
        await checkDirectory(blindRoot)
        directory = await openDirectory(target)
      }
      const reply = await workspaceController.create({ path: directory.directory })
      const { workspaceId, path } = reply.workspace
      if (!workspaceId || relative(directory.directory, path) !== '') throw new Refusal('unexpected workspace')
      await checkDirectory(directory)
      signal.throwIfAborted()
      // 未提供会话 ID，Host 会创建新会话。插件仅认可本进程记住的会话。
      const { sessionId } = await sessionController.create({ workspaceId })
      if (typeof sessionId !== 'string' || !sessionIdPattern.test(sessionId) || sessionIds.has(sessionId)) throw new Refusal('unexpected session ID')
      sessionIds.set(sessionId, { workspaceId, directory })
      try {
        const session = await checkSession(sessionId)
        permissionPresets.set(session, 'workspace-write')
        if (permissionPresets.current(session) !== 'workspace-write') throw new Refusal('could not apply session permissions')
      } catch (error) {
        sessionIds.delete(sessionId)
        throw error
      }
      if (parent) {
        parent.children.add(sessionId)
        parent.created++
        owners.set(sessionId, parent)
      } else if (request.op === 'create_parent') {
        parents.set(agents.get(sessionId).session, { id: sessionId, children: new Set(), created: 0, sent: 0 })
      }
      return parent ? { sessionId, workspace: directory.directory } : { sessionId }
    }

    const live = await checkSession(request.sessionId)
    if (parent && owners.get(request.sessionId) !== parent) throw new Refusal('not your child')
    const sessionRef = { sessionId: request.sessionId }
    signal.throwIfAborted()
    if (request.op === 'cancel') return await sessionController.cancel(sessionRef)
    const state = await sessionController.state(sessionRef, signal)
    if (request.op === 'trace') return traceTurn(live.snapshotEvents(), request.turn, request.offset)
    if (request.op === 'result') return readResult(live, requests.get(request.sessionId), state)
    if (request.op === 'status') {
      return {
        active: state.active,
        running: state.running,
        cursor: state.cursor,
        queued: state.queue?.length ?? null,
        pendingInput: state.pendingInput.length,
      }
    }
    if (state.running || state.pendingInput.length || !Array.isArray(state.queue) || state.queue.length) {
      throw new Refusal('session is busy or waiting for desktop input')
    }
    await checkDirectory(experiment)
    const session = await checkSession(request.sessionId)
    if (!acceptedPreset(permissionPresets) || permissionPresets.current(session) !== 'workspace-write') {
      throw new Refusal('session no longer uses workspace-write with policy ask')
    }
    signal.throwIfAborted()
    if (request.op !== 'send') throw new Refusal('unknown operation')
    if (parent) parent.sent++
    requests.delete(request.sessionId)
    const response = await sessionController.prompt({
      ...sessionRef,
      requestId,
      mode: 'queue',
      content: [{ type: 'text', text: request.text }],
    }, signal)
    if (response.accepted) requests.set(request.sessionId, requestId)
    return response
  }
}

export async function prepareRoot(experiment, configured) {
  const path = configured ?? (experiment.directory + '.blind')
  if (!configured) {
    try { await mkdir(path, { mode: 0o700 }) } catch (error) {
      if (error.code !== 'EEXIST') throw error
    }
  }
  const blind = await openDirectory(path)
  for (const other of [experiment.directory, experiment.directory + '.dsh-harness-queue']) {
    for (const [a, b] of [[other, blind.directory], [blind.directory, other]]) {
      const rel = relative(a, b)
      if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep)) throw new Refusal('overlapping roots')
    }
  }
  return blind
}

export default function apply(ctx, config = {}) {
  ctx.inject(['commands', 'userQuestions'], host => registerUpdates(host))
  const configured = config.experimentRoot || process.env.DSH_HARNESS_EXPERIMENT_ROOT
  if (!configured) return
  ctx.inject(serviceNames, (host) => {
    host.effect(() => {
      const stop = new AbortController()
      const start = async () => {
        const experiment = await openDirectory(configured)
        // 队列与实验目录并排，避免被实验会话的工作区写权限覆盖。
        const queue = await openQueue(experiment)
        if (!stop.signal.aborted) {
          const blindRoot = await prepareRoot(experiment, config.blindRoot)
          const execute = createController(host, experiment, blindRoot)
          host.tools.register(childTool(execute, stop.signal), {
            when: ({ agent }) => execute.isParent(agent?.session),
          })
          startQueue(queue, execute, stop.signal)
          const { writeFile } = await import('node:fs/promises')
          await writeFile(queue.directory + '/ready-' + process.pid + '.txt', 'ready', { flag: 'wx' })
        }
      }
      void start().catch(() => host.logger.warn('harness-dsh-native: local queue unavailable'))
      return () => stop.abort()
    })
  })
}
