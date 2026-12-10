import { constants } from 'node:fs'
import { access, mkdir, realpath, rename, writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { installWakeups, notificationLimit, notificationWorkspace, validNotification, wakePrefix } from './wake.mjs'
import { bindingStore } from './bindings.mjs'
import { registerSkill } from './skill.mjs'
import { traceTurn } from './trace.mjs'
import { registerUpdates } from './updates.mjs'
import { readSessionHistory, readSessionState, registerSessionRead } from './session_read.mjs'
import { controlOperations, controlSession, registerSessionControl } from './session_control.mjs'
import { readModelCatalog, registerEffortCommand, registerSessionModel, sessionModel, setEffort, validateSelection } from './model_selection.mjs'
import { randomUUID } from 'node:crypto'
import { childTool, readResult } from './child.mjs'
import { startQueue, validFolder } from './queue.mjs'
import { checkDirectory, containsDirectory, openDirectory, openExternalWorkspace, openQueue, Refusal } from './paths.mjs'

const sessionIdPattern = /^session-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const serviceNames = [
  'tools', 'agents', 'permissionPresets', 'sessionController', 'workingDirectory',
  'workspaceController', 'workspaceRegistry', 'agentDefaultModel', 'llm', 'sessionQuery', 'typertGateway',
]

const setupHint = '请在 DSH Host 上创建专用实验目录和同级控制队列，在 profile 的 cordis.patch.yml 中设置 experimentRoot，或在启动时设置 DSH_HARNESS_EXPERIMENT_ROOT，然后重启 Host。'
const setupIssues = {
  missing: '尚未配置实验根目录 experimentRoot。',
  experiment: '实验根目录不可用。请选择已存在、可写且不含符号链接的绝对路径。',
  queue: '控制队列不可用。请确认实验根目录加 .dsh-harness-queue 后得到的同级目录已创建且可写。',
  blind: '新工作区的父目录不可用。请检查 blindRoot，或确认可以创建并写入默认的同级 .blind 目录。',
  controller: '实验目录初始化失败。请检查队列状态文件的访问权限以及 DSH Host 日志。',
}

function setupNotice(html, issue) {
  // Only fixed strings are rendered. Local paths and exception details stay off the page.
  const notice = `<details id="harness-dsh-native-setup" open style="position:fixed;z-index:1000;top:12px;right:12px;width:min(28rem,calc(100vw - 24px));box-sizing:border-box;padding:12px 16px;border:1px solid #a16207;border-radius:8px;background:#fffbeb;color:#422006;box-shadow:0 2px 12px #0002;font:14px/1.5 system-ui">
  <summary style="cursor:pointer;font-weight:600">Harness Bridge 需要配置</summary>
  <p style="margin:8px 0 0">${setupIssues[issue]} ${setupHint}</p>
  </details>`
  return html.replace(/<\/body\s*>/i, closing => notice + closing)
}

function acceptedPreset(permissions) {
  const preset = permissions.resolve('workspace-write')
  return preset?.sandbox === 'workspace-write' && preset.approval === 'ask'
}

function findWorkspace(registry, id, name, required) {
  if (id !== undefined) {
    const workspace = registry.get(id)
    if (!workspace) throw new Refusal('workspace ID is not registered in DSH')
    return workspace
  }
  const canonical = value => process.platform === 'win32' ? value.toLowerCase() : value
  const key = canonical(name)
  const matches = registry.list().filter(w => [w.title, basename(w.path)].some(
    value => typeof value === 'string' && canonical(value) === key))
  if (matches.length === 0 && required) throw new Refusal('workspace name is not registered in DSH')
  if (matches.length > 1) throw new Refusal('ambiguous workspace name; use workspaceId')
  return matches[0]
}

export function createController(ctx, experiment, blindRoot, options = {}) {
  const parents = new Map()
  const imported = new Set()
  const workspaceGrants = new Set()
  const { store, allowWorkspaceParents = false } = options
  const watches = new Map()
  const notifications = new Map()
  const owners = new Map()
  const requests = new Map()
  const sessionIds = new Map()
  const { agents, permissionPresets, sessionController, workingDirectory, workspaceController, workspaceRegistry } = ctx

  function grant(id, sent = 0, created = 0) {
    const parent = { id, children: new Set(), created, sent }
    parents.set(id, parent)
    return parent
  }
  for (const row of store?.records ?? []) {
    if (row.owner || (row.imported && !allowWorkspaceParents)) continue
    if (row.imported) imported.add(row.id)
    sessionIds.set(row.id, { workspaceId: row.workspaceId, directory: row.directory ?? experiment,
      ...(row.externalWorkspace && { externalWorkspace: true }) })
    if (row.workspaceGrant) workspaceGrants.add(row.id)
    if (row.parent && (!row.workspaceGrant || allowWorkspaceParents)) grant(row.id, row.sent, row.created)
    if (row.request) requests.set(row.id, row.request)
  }
  for (const row of store?.records ?? []) {
    const parent = parents.get(row.owner)
    if (!parent || sessionIds.has(row.id)) continue
    sessionIds.set(row.id, { workspaceId: row.workspaceId, directory: row.directory })
    parent.children.add(row.id)
    owners.set(row.id, parent)
    if (row.watch?.request && row.watch.request === row.request && Number.isSafeInteger(row.watch.parentTurn)) {
      watches.set(row.id, row.watch)
    }
    if (row.request) requests.set(row.id, row.request)
  }
  for (const item of store?.notifications ?? []) {
    if (validNotification(item, ctx)) notifications.set(item.requestId, item)
  }
  async function save() {
    if (!store) return
    await store.save([...sessionIds].map(([id, binding]) => ({
      id, ...binding, imported: imported.has(id), parent: parents.has(id),
      workspaceGrant: workspaceGrants.has(id),
      owner: owners.get(id)?.id, request: requests.get(id), watch: watches.get(id),
      created: parents.get(id)?.created, sent: parents.get(id)?.sent,
    })), [...notifications.values()])
  }

  // 普通桌面对话须由操作者显式开启工作区授权。只认宿主的实时身份和工作区成员表。
  function eligible(session) {
    if (!allowWorkspaceParents || !sessionIdPattern.test(session?.id) || owners.has(session.id) ||
        agents.get(session.id)?.session !== session || !acceptedPreset(permissionPresets) ||
        permissionPresets.current(session) !== 'workspace-write') return
    return workspaceRegistry.list().find(w => relative(experiment.directory, w.path) === '' &&
      w.sessionIds.includes(session.id))
  }
  function parentOf(session) {
    return parents.get(session?.id)
  }

  async function checkSession(sessionId) {
    const binding = sessionIds.get(sessionId)
    if (!binding) throw new Refusal('unknown session')
    const { workspaceId, directory } = binding
    await checkDirectory(directory)
    const root = directory.directory
    const workspace = workspaceRegistry.get(workspaceId)
    if (!workspace?.sessionIds?.includes(sessionId) || relative(root, workspace.path) !== '') {
      throw new Refusal('session outside this experiment or workspace binding no longer matches')
    }
    if (!agents.get(sessionId)) await sessionController.resolveAgent?.(sessionId)
    const agent = agents.get(sessionId)
    if (!agent || agent.session.id && agent.session.id !== sessionId) {
      throw new Refusal('session is outside this experiment or no longer active in the Host')
    }
    const cwd = workingDirectory.get(agent.session)
    if (!isAbsolute(cwd)) throw new Refusal('invalid session working directory')
    const liveDirectory = await realpath(cwd)
    if (!containsDirectory(root, liveDirectory)) {
      throw new Refusal('session working directory left the experiment')
    }
    return agent.session
  }

  // 只串行化短操作。子任务等待期间，外部控制器仍可查询或取消。
  let tail = Promise.resolve()
  function serialize(task) {
    const operation = tail.then(task)
    tail = operation.catch(() => {})
    return operation
  }
  const schedule = options.lifetime && installWakeups({
    host: ctx, signal: options.lifetime, watches, notifications, owners, requests, serialize, checkSession, save,
    permitted: session => acceptedPreset(permissionPresets) && permissionPresets.current(session) === 'workspace-write',
  })
  function execute(request, signal, requestId = randomUUID(), caller) {
    return serialize(() => dispatch(request, signal, requestId, caller))
  }
  execute.isParent = session => !!session && (!!parentOf(session) || !!eligible(session))
  execute.ordinary = (request, signal, caller) => serialize(() => ordinary(request, signal, randomUUID(), caller))
  return execute

  async function ordinaryNotification(request, signal, requestId, caller) {
    if (!schedule || !caller || agents.get(caller.id)?.session !== caller) {
      return { status: 'notification_unavailable', error: '自动通知需要从发起会话的当前有效轮次提交。' }
    }
    if (request.op === 'list_notifications') {
      return { status: 'ok', items: [...notifications.values()].filter(item =>
        item.sourceId === caller.id && validNotification(item, ctx)).map(({ targetId: sessionId, requestId, createdAt }) =>
        ({ sessionId, requestId, createdAt })) }
    }
    if (request.op === 'dismiss_notification') {
      const item = notifications.get(request.requestId)
      if (item?.sourceId !== caller.id) return { status: 'notification_unavailable' }
      notifications.delete(request.requestId)
      await save()
      return { status: 'ok', requestId: request.requestId, dismissed: true }
    }
    const events = caller.snapshotEvents()
    const last = events.findLast(event => event.type === 'turn/start' || event.type === 'turn/end')
    const sourceTurn = last?.type === 'turn/start' ? last.data.turn : undefined
    const input = events.slice(events.indexOf(last) + 1)
      .find(event => event.type === 'user/message' && event.data.source?.kind === 'user')
    if (input?.data.content?.some(block => block.type === 'text' && block.text.startsWith(wakePrefix))) {
      throw new Refusal('不能从自动通知派发新的后台任务')
    }
    const targetId = request.sessionId
    const item = { requestId, sourceId: caller.id, sourceTurn, targetId, createdAt: Date.now(),
      sourceWorkspaceId: notificationWorkspace(ctx, caller.id), targetWorkspaceId: notificationWorkspace(ctx, targetId) }
    if (!validNotification(item, ctx)) throw new Refusal('自动通知需要同一 Host 的两个不同、未归档会话，以及发起会话的当前轮次')
    for (const [id, value] of notifications) {
      if (!validNotification(value, ctx)) notifications.delete(id)
    }
    if (notifications.size >= notificationLimit ||
      [...notifications.values()].filter(value => value.sourceId === caller.id).length >= 4) {
      throw new Refusal('待发通知已达上限，请等待完成或撤销原通知')
    }
    signal.throwIfAborted()
    notifications.set(requestId, item)
    try { await save() } catch (error) {
      notifications.delete(requestId)
      throw error
    }
    const value = await ordinary({ ...request, notifyOnCompletion: false }, signal, requestId)
    if (value.status === 'accepted' || value.status === 'outcome_unknown') {
      schedule(requestId)
      return { ...value, status: value.status === 'accepted' ? 'dispatched' : value.status, wakePending: true }
    }
    notifications.delete(requestId)
    await save()
    return value
  }

  async function ordinary(request, signal, requestId, caller) {
    if (request.notifyOnCompletion || ['list_notifications', 'dismiss_notification'].includes(request.op)) {
      return await ordinaryNotification(request, signal, requestId, caller)
    }
    if (request.op === 'create') return await dispatch(request, signal, requestId)
    // These operations use Host identities even for sessions created in the UI.
    const value = await controlSession(ctx, request, signal, requestId)
    const id = request.sessionId
    if (value.status === 'accepted' && sessionIds.has(id)) {
      requests.set(id, requestId)
      watches.delete(id)
      await save()
    } else if (value.status === 'cancel_requested' && watches.delete(id)) {
      await save()
    }
    return value
  }

  async function dispatch(request, signal, requestId, caller) {
    signal.throwIfAborted()
    await checkDirectory(experiment)
    if (request.notifyOnCompletion || ['list_notifications', 'dismiss_notification'].includes(request.op)) {
      throw new Refusal('use bridge_session in the conversation that should receive the notification')
    }
    if (!caller && controlOperations.includes(request.op)) {
      if (request.background !== undefined) throw new Refusal('background requires the parent tool')
      const { status, sessionId, ...value } = await ordinary(request, signal, requestId)
      if (status === 'accepted' || status === 'cancel_requested') return { accepted: true }
      if (status === 'ok') return value
      if (status === 'session_unavailable') throw new Refusal('unknown session')
      throw new Refusal(value.error ?? status)
    }
    if (!caller && ['get_model', 'set_model', 'set_effort'].includes(request.op)) {
      const value = await sessionModel(ctx, { ...request, op: request.op === 'get_model' ? 'get' : 'set' }, signal)
      if (value.status !== 'ok') throw new Refusal(value.error ?? value.status)
      return { selected: value.selected }
    }
    if (!caller && ['history', 'trace', 'result'].includes(request.op)) {
      const bound = request.op === 'result' && request.turn === undefined && request.requestId === undefined ?
        requests.get(request.sessionId) : undefined
      const args = bound ? { ...request, requestId: bound } : request
      const value = await readSessionHistory(ctx, args, signal, request.op)
      if (value.status === 'session_unavailable' || value.status === 'history_unavailable') throw new Refusal(value.status)
      return bound && value.status === 'request_unavailable' ? { status: 'unconfirmed' } : value
    }
    let parent = caller && parentOf(caller)
    if (caller && !parent) {
      const workspace = eligible(caller)
      if (!workspace) throw new Refusal('parent not authorized')
      if (!sessionIds.has(caller.id)) {
        sessionIds.set(caller.id, { workspaceId: workspace.id, directory: experiment })
        imported.add(caller.id)
      }
      workspaceGrants.add(caller.id)
      parent = grant(caller.id)
    }
    if (caller !== undefined) {
      if (!parent || await checkSession(parent.id) !== caller || !acceptedPreset(permissionPresets) ||
          permissionPresets.current(caller) !== 'workspace-write') throw new Refusal('parent not authorized')
      if (request.op === 'children') {
        return { children: [...parent.children].map(sessionId => ({
          sessionId, workspace: sessionIds.get(sessionId).directory.directory, wakePending: watches.has(sessionId),
        })) }
      }
      if (request.op === 'models') return await readModelCatalog(ctx)
      if (request.op === 'create') {
        if (request.workspace !== undefined || request.workspaceId !== undefined) throw new Refusal('use folder in the parent tool')
        if (parent.created >= 4) throw new Refusal('child limit reached')
      } else if (!parent.children.has(request.sessionId)) throw new Refusal('not your child')
      if (request.op === 'send' && parent.sent >= 8) throw new Refusal('send limit reached')
    }
    if (request.op === 'models') return await readModelCatalog(ctx)
    if (!parent && (request.background !== undefined || request.op === 'dismiss')) throw new Refusal('parent tool required')
    if (!parent && request.op === 'children') throw new Refusal('parent tool required')
    if (!parent && request.existing !== undefined && request.folder === undefined) throw new Refusal('existing needs a folder')
    if (request.op === 'create' || request.op === 'create_parent') {
      if ([...sessionIds.keys()].filter(id => agents.get(id)).length >= 64) throw new Refusal('session limit reached')
      if (!acceptedPreset(permissionPresets)) throw new Refusal('workspace-write preset requires approval policy ask')
      let selected
      if (request.model !== undefined || request.reasoningEffort !== undefined) {
        const route = request.model === undefined ? ctx.agentDefaultModel.currentSelection() : request
        selected = await validateSelection(ctx, {
          provider: route.provider, model: route.model,
          ...(request.reasoningEffort !== undefined && { reasoningEffort: request.reasoningEffort }),
        })
        signal.throwIfAborted()
      }
      let directory = experiment
      let workspaceId
      const queuePath = experiment.directory + '.dsh-harness-queue'
      const externalWorkspace = !parent && [request.workspace, request.workspaceId, request.folder].some(value => value !== undefined)
      const registeredName = request.workspace ?? (request.existing === false ? undefined : request.folder)
      const workspace = externalWorkspace && (request.workspaceId !== undefined || registeredName !== undefined) ?
        findWorkspace(workspaceRegistry, request.workspaceId, registeredName, request.folder === undefined || request.existing === true) : undefined
      if (workspace) {
        directory = await openExternalWorkspace(workspace.path, queuePath)
        workspaceId = workspace.id
        if (!workspaceId) throw new Refusal('workspace ID unavailable')
      } else if (parent || externalWorkspace) {
        if (!blindRoot) throw new Refusal('blind root unavailable')
        await checkDirectory(blindRoot)
        const name = request.folder ?? ('trial-' + randomUUID())
        if (!validFolder(name)) throw new Refusal('invalid new folder name')
        const target = join(blindRoot.directory, name)
        if (request.existing) {
          // 只复用已登记在盲测根正下方的工作区，不接管其中任何旧对话。
          if (!workspaceRegistry.list().some(w => relative(target, w.path) === '')) {
            throw new Refusal('existing workspace not registered under blindRoot')
          }
        } else {
          try { await mkdir(target, { mode: 0o700 }) } catch {
            throw new Refusal('folder unavailable; only for a requested existing workspace use existing:true')
          }
        }
        await checkDirectory(blindRoot)
        directory = externalWorkspace ? await openExternalWorkspace(target, queuePath) : await openDirectory(target)
      }
      if (!workspaceId) {
        const reply = await workspaceController.create({ path: directory.directory })
        workspaceId = reply.workspace.workspaceId
        if (!workspaceId || relative(directory.directory, reply.workspace.path) !== '') throw new Refusal('unexpected workspace')
      }
      await checkDirectory(directory)
      signal.throwIfAborted()
      // 未提供会话 ID，Host 会在目标工作区创建新会话。
      const { sessionId } = await sessionController.create({ workspaceId })
      if (typeof sessionId !== 'string' || !sessionIdPattern.test(sessionId) || sessionIds.has(sessionId)) throw new Refusal('unexpected session ID')
      const usesExternalRoot = externalWorkspace && relative(directory.directory, experiment.directory) !== ''
      sessionIds.set(sessionId, { workspaceId, directory, ...(usesExternalRoot && { externalWorkspace: true }) })
      try {
        const session = await checkSession(sessionId)
        permissionPresets.set(session, 'workspace-write')
        if (permissionPresets.current(session) !== 'workspace-write') throw new Refusal('could not apply session permissions')
        if (selected) agents.get(sessionId).model.select(selected)
      } catch (error) {
        sessionIds.delete(sessionId)
        throw error
      }
      if (parent) {
        parent.children.add(sessionId)
        parent.created++
        owners.set(sessionId, parent)
      } else if (request.op === 'create_parent') {
        grant(sessionId)
      }
      await save()
      return { sessionId, ...(externalWorkspace && { workspaceId }), ...((parent || externalWorkspace) && { workspace: directory.directory }),
        ...(selected && { selected }) }
    }

    const live = await checkSession(request.sessionId)
    if (parent && owners.get(request.sessionId) !== parent) throw new Refusal('not your child')
    const sessionRef = { sessionId: request.sessionId }
    signal.throwIfAborted()
    if (request.op === 'cancel' || request.op === 'dismiss') {
      const removed = watches.delete(request.sessionId)
      if (removed) await save()
      if (request.op === 'dismiss') return { dismissed: removed }
      return await sessionController.cancel(sessionRef)
    }
    const state = await readSessionState(ctx, sessionRef, signal)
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
    if (request.op === 'set_effort') {
      return { selected: await setEffort(ctx, agents.get(request.sessionId), request.reasoningEffort, signal) }
    }
    if (request.op !== 'send') throw new Refusal('unknown operation')
    if (watches.has(request.sessionId)) throw new Refusal('notification pending; use dismiss before continuing')
    const parentTurn = request.background && caller.snapshotEvents().findLast(e => e.type === 'turn/start')?.data.turn
    if (request.background && (!schedule || !Number.isSafeInteger(parentTurn))) throw new Refusal('background requires a live parent turn')
    if (parent) parent.sent++
    requests.delete(request.sessionId)
    await save()
    const response = await sessionController.prompt({
      ...sessionRef,
      requestId,
      mode: 'queue',
      content: [{ type: 'text', text: request.text }],
    }, signal)
    if (response.accepted) {
      requests.set(request.sessionId, requestId)
      if (request.background) {
        watches.set(request.sessionId, { request: requestId, parentTurn })
        schedule(request.sessionId)
      }
    }
    await save()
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
  const configured = config.experimentRoot || process.env.DSH_HARNESS_EXPERIMENT_ROOT
  const linux = process.platform === 'linux'
  let startupIssue = configured ? undefined : 'missing'
  let ordinary
  const reportIssue = issue => {
    const message = 'harness-dsh-native: ' + setupIssues[issue] + ' ' + setupHint
    // The DSH logger may not have a console exporter during Web startup.
    if (linux) console.warn(message)
    else ctx.logger.warn(message)
  }
  if (linux) {
    ctx.inject(['webServer'], host => {
      if (typeof host.webServer.tapIndex === 'function') {
        host.effect(() => host.webServer.tapIndex(html => startupIssue ? setupNotice(html, startupIssue) : html))
      }
    })
    if (startupIssue) reportIssue(startupIssue)
  }
  ctx.inject(['skills'], host => registerSkill(host))
  ctx.inject(['commands', 'userQuestions'], host => registerUpdates(host))
  ctx.inject(['tools', 'agents', 'sessionQuery'], host => registerSessionRead(host))
  ctx.inject(['tools', 'agents', 'sessionController', 'sessionQuery', 'workspaceRegistry', 'workspaceController', 'typertGateway'],
    host => registerSessionControl(host, () => ordinary, () => startupIssue
      ? setupIssues[startupIssue] + ' ' + setupHint
      : '实验目录正在初始化，请稍后重试或检查 DSH Host 日志。'))
  ctx.inject(['commands', 'agents', 'llm'], host => registerEffortCommand(host))
  ctx.inject(['tools', 'agents', 'llm', 'sessionController'], host => registerSessionModel(host))
  if (!configured) return
  ctx.inject(serviceNames, (host) => {
    host.effect(() => {
      const stop = new AbortController()
      let stage = 'experiment'
      const start = async () => {
        const experiment = await openDirectory(configured)
        if (linux) await access(experiment.directory, constants.W_OK | constants.X_OK)
        stage = 'queue'
        // 队列与实验目录并排，避免被实验会话的工作区写权限覆盖。
        const queue = await openQueue(experiment)
        if (!stop.signal.aborted) {
          stage = 'blind'
          const blindRoot = await prepareRoot(experiment, config.blindRoot)
          if (linux) await access(blindRoot.directory, constants.W_OK | constants.X_OK)
          stage = 'controller'
          const store = await bindingStore(queue, experiment, blindRoot, host.workspaceRegistry)
          const execute = createController(host, experiment, blindRoot, {
            store, lifetime: stop.signal, allowWorkspaceParents: config.allowWorkspaceParents === true,
          })
          stop.signal.throwIfAborted()
          stage = 'queue'
          const ready = join(queue.directory, 'ready-' + process.pid + '.txt')
          const temp = ready + '.' + randomUUID() + '.tmp'
          await checkDirectory(queue)
          await writeFile(temp, 'ready', { flag: 'wx' })
          await checkDirectory(queue)
          stop.signal.throwIfAborted()
          await rename(temp, ready)
          stop.signal.throwIfAborted()
          stage = 'controller'
          host.tools.register(childTool(execute, stop.signal), {
            when: ({ agent }) => execute.isParent(agent?.session),
          })
          startQueue(queue, execute, stop.signal)
          ordinary = execute.ordinary
          startupIssue = undefined
        }
      }
      void start().catch(() => {
        if (stop.signal.aborted) return
        startupIssue = stage
        reportIssue(stage)
      })
      return () => {
        ordinary = undefined
        stop.abort()
      }
    })
  })
}
