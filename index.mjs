import { realpath } from 'node:fs/promises'
import { isAbsolute, relative, sep } from 'node:path'
import { startQueue } from './queue.mjs'
import { checkDirectory, openDirectory, openQueue, Refusal } from './paths.mjs'

const sessionIdPattern = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const serviceNames = [
  'agents', 'permissionPresets', 'sessionController', 'workingDirectory',
  'workspaceController', 'workspaceRegistry',
]

function acceptedPreset(permissions) {
  const preset = permissions.resolve('workspace-write')
  return preset?.sandbox === 'workspace-write' && preset.approval === 'ask'
}

export function createController(ctx, experiment) {
  const sessionIds = new Map()
  const { agents, permissionPresets, sessionController, workingDirectory, workspaceController, workspaceRegistry } = ctx
  const root = experiment.directory

  async function checkSession(sessionId) {
    const workspaceId = sessionIds.get(sessionId)
    if (!workspaceId) throw new Refusal('unknown session')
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

  return async function execute(request, signal, requestId) {
    signal.throwIfAborted()
    await checkDirectory(experiment)
    if (request.op === 'create') {
      if (sessionIds.size >= 64) throw new Refusal('session limit reached')
      if (!acceptedPreset(permissionPresets)) throw new Refusal('workspace-write preset requires approval policy ask')
      const reply = await workspaceController.create({ path: root })
      const { workspaceId, path } = reply.workspace
      if (!workspaceId || relative(root, path) !== '') throw new Refusal('unexpected workspace')
      await checkDirectory(experiment)
      signal.throwIfAborted()
      // 未提供会话 ID，Host 会创建新会话。插件仅认可本进程记住的会话。
      const { sessionId } = await sessionController.create({ workspaceId })
      if (typeof sessionId !== 'string' || !sessionIdPattern.test(sessionId) || sessionIds.has(sessionId)) throw new Refusal('unexpected session ID')
      sessionIds.set(sessionId, workspaceId)
      try {
        const session = await checkSession(sessionId)
        permissionPresets.set(session, 'workspace-write')
        if (permissionPresets.current(session) !== 'workspace-write') throw new Refusal('could not apply session permissions')
      } catch (error) {
        sessionIds.delete(sessionId)
        throw error
      }
      return { sessionId }
    }

    await checkSession(request.sessionId)
    const sessionRef = { sessionId: request.sessionId }
    signal.throwIfAborted()
    if (request.op === 'cancel') return await sessionController.cancel(sessionRef)
    const state = await sessionController.state(sessionRef, signal)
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
    return await sessionController.prompt({
      ...sessionRef,
      requestId,
      mode: 'queue',
      content: [{ type: 'text', text: request.text }],
    }, signal)
  }
}

export default function apply(ctx, config = {}) {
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
          startQueue(queue, createController(host, experiment), stop.signal)
          const { writeFile } = await import('node:fs/promises')
          await writeFile(queue.directory + '/ready-' + process.pid + '.txt', 'ready', { flag: 'wx' })
        }
      }
      void start().catch(() => host.logger.warn('harness-dsh-native: local queue unavailable'))
      return () => stop.abort()
    })
  })
}
