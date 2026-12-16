import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, realpath, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { childTool, readResult } from './child.mjs'
import { registerUpdates, newer, satisfiesDshRange, compatibleDshRange } from './updates.mjs'
import { readSessionState, registerSessionRead } from './session_read.mjs'
import { registerSessionControl } from './session_control.mjs'
import { registerEffortCommand, registerSessionModel } from './model_selection.mjs'
import { bindingStore } from './bindings.mjs'
import { traceTurn } from './trace.mjs'
import { createController, prepareRoot } from './index.mjs'
import { checkDirectory, openDirectory } from './paths.mjs'
import { parseRequest, processOne } from './queue.mjs'

function signal() {
  return new AbortController().signal
}

async function setup(t) {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'dsh-native-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = join(temp, 'experiment')
  const queue = join(temp, 'experiment.dsh-harness-queue')
  await mkdir(root)
  await mkdir(queue)
  return { temp, root, queue }
}

const bytes = value => Buffer.from(JSON.stringify(value))

test('reads pending input and inbox state when the Web Host predates session/state', async () => {
  const sessionId = 'session-' + randomUUID()
  const header = { cwd: 'experiment' }
  const frame = (agentId, event) => ({ frame: { agentId, event } })
  let disposed = false
  const host = {
    sessionController: {}, agents: new Map(),
    sessionQuery: { observeSession: async () => ({ header, cursor: 8, [Symbol.dispose]() { disposed = true } }) },
    typertGateway: { pendingRemoteEvents: new Map([
      [1, frame(sessionId, 'user-questions/request')], [2, frame(sessionId, 'user-questions/request')],
      [3, frame('other-session', 'approval/request')],
    ]) },
  }
  assert.deepEqual(await readSessionState(host, { sessionId }, signal()), {
    cursor: 8, active: false, running: false, queue: null, pendingInput: ['question'],
  })
  assert.equal(disposed, true)
  const message = { id: 'pending-item', source: { kind: 'user', rpcId: randomUUID() }, content: [{ type: 'text', text: 'pending' }] }
  host.agents.set(sessionId, { session: { header, seq: 12 }, status: 'running', inbox: { nextTurn: [message], nextStep: [] } })
  assert.deepEqual(await readSessionState(host, { sessionId }, signal()), {
    cursor: 11, active: true, running: true, pendingInput: ['question'],
    queue: [{ id: message.id, rpcId: message.source.rpcId, placement: 'queued', content: message.content }],
  })
})

function sessionReadFixture(observeSession) {
  const agent = { session: { id: 'session-' + randomUUID() } }
  const sessionId = 'session-' + randomUUID()
  let tool
  registerSessionRead({
    tools: { register(definition) { tool = definition } },
    agents: new Map([[agent.session.id, agent]]),
    sessionQuery: { observeSession },
  })
  return { agent, sessionId, invoke: (args = {}, abort = signal()) => tool.execute({ sessionId, ...args }, { agent, signal: abort }) }
}

test('reads ordinary session history directly and resolves a sent request to its own turn', async () => {
  const requestId = randomUUID()
  let reads = 0, disposed = 0
  const fixture = sessionReadFixture((id, options) => {
    assert.equal(id, fixture.sessionId)
    assert.equal(options.projectionMode, 'none')
    reads++
    const event = (time, type, data, extra) => ({ time, seq: time, type, data, ...extra })
    const content = text => [{ type: 'text', text }]
    return {
      events: [
        event(1, 'turn/start', { turn: 1 }),
        event(2, 'turn/end', { turn: 1, reason: { kind: 'completed' } }),
        event(10, 'turn/start', { turn: 2 }),
        event(11, 'user/message', { source: { kind: 'user', rpcId: requestId }, content: content('question') }),
        event(12, 'user/message', { source: { kind: 'notification' }, content: content('internal notice') }),
        event(13, 'system/message', { message: { content: content('system instructions') } }),
        event(15, 'tool/call', { name: 'fetch', callId: 'call-1', args: 'private args' }),
        event(20, 'tool/result', { message: { toolCallId: 'call-1', content: content('raw result') } }),
        event(21, 'assistant/message', { turn: 2, message: { content: [
          { type: 'reasoning', text: 'private reasoning' }, ...content('answer'),
        ] } }),
        event(24, 'turn/end', { turn: 2, reason: { kind: 'completed' } }),
        event(25, 'turn/start', { turn: 3 }),
      ],
      [Symbol.dispose]() { disposed++ },
    }
  })
  const value = await fixture.invoke({ requestId })
  assert.equal(value.status, 'ok')
  assert.equal(value.requestId, requestId)
  assert.equal(value.turn, 2)
  assert.equal(value.previousTurn, 1)
  assert.equal(value.nextTurn, 3)
  assert.deepEqual(value.messages, [{ role: 'user', text: 'question' }, { role: 'assistant', text: 'answer' }])
  assert.equal(value.trace.elapsed_ms, 14)
  assert.equal(value.trace.events[0].duration_ms, 5)
  assert.equal(value.trace.events[0].tool, 'fetch')
  assert.doesNotMatch(JSON.stringify(value), /private args|raw result|private reasoning|internal notice|system instructions/)
  assert.equal(reads, 1)
  assert.equal(disposed, 1)
  assert.equal((await fixture.invoke()).turn, 3)
  assert.equal((await fixture.invoke({ requestId: randomUUID() })).status, 'request_unavailable')
  assert.equal((await fixture.invoke({ requestId, turn: 2 })).status, 'invalid_request')
})

test('history read reports missing sessions and does not read after cancellation', async () => {
  const abort = new AbortController()
  let reads = 0
  const fixture = sessionReadFixture(() => {
    reads++
    throw Object.assign(Error(), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
  })
  assert.deepEqual(await fixture.invoke(), { status: 'session_unavailable' })
  abort.abort()
  await assert.rejects(fixture.invoke({}, abort.signal), { name: 'AbortError' })
  assert.deepEqual(await fixture.invoke({ offset: 40 }), { status: 'invalid_request' })
  assert.equal(reads, 1)
})

test('ordinary session creation reports the Host setup failure', async () => {
  let tool
  const agent = { session: { id: 'session-' + randomUUID() } }
  const hint = 'configure experimentRoot and restart the Host'
  registerSessionControl({
    tools: { register(definition) { tool = definition } },
    agents: new Map([[agent.session.id, agent]]),
  }, undefined, () => hint)
  const result = await tool.execute({ op: 'create', folder: 'new-workspace' }, { agent, signal: signal() })
  assert.deepEqual(result, { status: 'creation_unavailable', error: hint })
})

test('ordinary sessions send, continue, inspect and cancel unrelated existing sessions by ID', async () => {
  let tool
  const caller = { session: { id: 'session-' + randomUUID() } }
  const target = 'session-' + randomUUID()
  const sent = [], cancelled = []
  registerSessionControl({
    tools: { register(definition) { tool = definition } },
    agents: new Map([[caller.session.id, caller]]),
    sessionController: {
      prompt(request) {
        if (request.sessionId !== target) throw Object.assign(Error(), { code: 'session/not-found' })
        sent.push(request)
        return { accepted: true }
      },
      cancel(ref) { cancelled.push(ref); return { accepted: true } },
      rename({ title }) { return { title: title.trim(), seq: 9 } },
      state: () => ({ active: true, running: true, cursor: 9, queue: [{ content: 'private' }], pendingInput: ['approval'] }),
    },
  })
  const invoke = args => tool.execute({ sessionId: target, ...args }, { agent: caller, signal: signal() })
  const first = await invoke({ op: 'send', text: 'new message' })
  const next = await invoke({ op: 'continue', text: 'follow-up' })
  const resumed = await invoke({ op: 'continue' })
  assert.deepEqual([first.status, next.status, resumed.status], ['accepted', 'accepted', 'accepted'])
  assert.equal(new Set([first.requestId, next.requestId, resumed.requestId]).size, 3)
  assert.deepEqual(sent, [
    { sessionId: target, requestId: first.requestId, mode: 'queue', content: [{ type: 'text', text: 'new message' }] },
    { sessionId: target, requestId: next.requestId, mode: 'queue', content: [{ type: 'text', text: 'follow-up' }] },
    { sessionId: target, requestId: resumed.requestId, mode: 'queue', content: [] },
  ])
  assert.deepEqual(await invoke({ op: 'status' }), {
    sessionId: target, status: 'ok', active: true, running: true, cursor: 9, queued: 1, pendingInput: 1,
  })
  assert.equal((await invoke({ op: 'rename', title: 'ordinary title' })).title, 'ordinary title')
  assert.equal((await invoke({ op: 'cancel' })).status, 'cancel_requested')
  assert.deepEqual(cancelled, [{ sessionId: target }])
  assert.equal((await invoke({ op: 'send', text: '/test' })).status, 'invalid_request')
  assert.equal((await invoke({ op: 'send', sessionId: 'session-' + randomUUID(), text: 'missing' })).status, 'session_unavailable')
  assert.equal(sent.length, 3)
})

test('ordinary sessions can select their own model or adjust an existing unrelated session', async () => {
  const original = Object.freeze({ provider: 'test', model: 'flash', reasoningEffort: 'high' })
  const make = () => {
    let selected = original
    return {
      session: { id: 'session-' + randomUUID() },
      model: { current: () => selected, select: value => { selected = value } },
    }
  }
  const current = make(), other = make(), inactive = make()
  const agents = new Map([[current.session.id, current], [other.session.id, other]])
  let tool
  const host = {
    agents, tools: { register: definition => { tool = definition } },
    llm: {
      resolveModelInfo: () => ({ reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }),
      resolveCallConfig() {},
    },
    sessionController: {
      modelCatalog: () => ({ default: original, groups: [] }),
      resolveAgent(id) {
        if (id !== inactive.session.id) return { error: new Error('unknown session') }
        agents.set(id, inactive)
        return { agent: inactive }
      },
      selectModel: () => assert.fail('called the default-changing endpoint'),
    },
  }
  registerSessionModel(host)
  const invoke = args => tool.execute(args, { agent: current, signal: signal() })
  assert.deepEqual((await invoke({ op: 'get' })).selected, original)
  const selection = { provider: 'test', model: 'another', reasoningEffort: 'low' }
  assert.deepEqual((await invoke({ op: 'set', ...selection })).selected, selection)
  assert.deepEqual(current.model.current(), selection)
  assert.deepEqual(other.model.current(), original)
  const change = { op: 'set', sessionId: other.session.id, reasoningEffort: 'low' }
  assert.equal((await invoke({ ...change, reasoningEffort: 'invalid' })).status, 'error')
  assert.equal(other.model.current(), original)
  assert.deepEqual((await invoke(change)).selected, { ...original, reasoningEffort: 'low' })
  assert.deepEqual((await invoke({ ...change, sessionId: inactive.session.id })).selected, other.model.current())
  assert.equal((await invoke({ ...change, sessionId: make().session.id })).status, 'session_unavailable')
  assert.equal((await invoke({ op: 'set', model: 'unqualified' })).status, 'invalid_request')
  assert.deepEqual((await invoke({ op: 'models' })).default, original)
})

test('rejects unknown fields, input types, operations and slash commands', () => {
  const sessionId = 'session-' + randomUUID()
  assert.deepEqual(parseRequest(bytes({ op: 'create' })), { op: 'create' })
  for (const request of [
    null, { op: 'create', cwd: '/tmp' }, { op: 'create', agentPreset: 'creator' },
    { op: 'new' }, { op: 'send', text: 'task', sessionId: 'foreign' },
    { op: 'send', text: ' ', sessionId }, { op: 'send', text: ' /permission auto', sessionId },
    { op: ['status'], sessionId }, { op: 'send', text: 'X'.repeat(40000), sessionId },
  ]) assert.throws(() => parseRequest(bytes(request)))
  assert.throws(() => parseRequest(Buffer.from([0xff])))
})

test('external operations follow native session identity independently of creation or workspace binding', async (t) => {
  const { temp, root } = await setup(t)
  const session = {}
  const sessionId = 'session-' + randomUUID()
  const otherId = 'session-' + randomUUID()
  const workspaceId = 'workspace-1'
  const workspace = { workspaceId, path: root, sessionIds: [] }
  let cwd = root
  let currentPreset = 'full-access'
  let running = false
  const submitted = []
  const ctx = {
    agents: { get: id => id === sessionId ? { session } : undefined },
    workingDirectory: { get: () => cwd },
    workspaceRegistry: { get: id => id === workspaceId ? workspace : undefined },
    workspaceController: {
      create: request => {
        assert.deepEqual(request, { path: root })
        return { workspace }
      },
    },
    permissionPresets: {
      resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      current: () => currentPreset,
      set: (target, preset) => {
        assert.equal(target, session)
        currentPreset = preset
      },
    },
    sessionController: {
      create: request => {
        assert.deepEqual(request, { workspaceId })
        workspace.sessionIds.push(sessionId)
        return { sessionId }
      },
      state: ({ sessionId: id }) => {
        if (id !== otherId && !workspace.sessionIds.includes(id)) throw Object.assign(Error(), { code: 'session/not-found' })
        return { running, active: true, pendingInput: [], queue: [], cursor: 1 }
      },
      prompt: request => { submitted.push(request); return { accepted: true } },
      cancel: request => {
        assert.deepEqual(request, { sessionId })
        return { accepted: true }
      },
    },
  }
  const controller = createController(ctx, await openDirectory(root))
  const status = { op: 'status', sessionId }
  const send = { op: 'send', sessionId, text: 'Run the experiment' }
  const requestId = randomUUID()
  await assert.rejects(controller(status, signal()), /unknown session/)
  assert.equal((await controller({ op: 'status', sessionId: otherId }, signal())).active, true)
  assert.deepEqual(await controller({ op: 'create' }, signal()), { sessionId })
  assert.deepEqual(await controller(status, signal()), {
    active: true, running: false, cursor: 1, queued: 0, pendingInput: 0,
  })
  assert.deepEqual(await controller(send, signal(), requestId), { accepted: true })
  assert.deepEqual(submitted, [{ sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: send.text }] }])
  running = true
  assert.equal((await controller(send, signal(), randomUUID())).accepted, true)
  assert.deepEqual(await controller({ op: 'cancel', sessionId }, signal()), { accepted: true })
  running = false
  currentPreset = 'full-access'
  assert.equal((await controller(send, signal(), randomUUID())).accepted, true)
  currentPreset = 'workspace-write'
  cwd = temp
  assert.equal((await controller({ ...send, sessionId: otherId }, signal(), randomUUID())).accepted, true)
  cwd = root
  workspace.path = temp
  assert.equal((await controller(status, signal())).active, true)
  assert.equal(submitted.length, 4)
})

test('checks directory identity and refuses a replacement', async (t) => {
  const { root } = await setup(t)
  const reference = await openDirectory(root)
  await rename(root, root + '-moved')
  await mkdir(root)
  await assert.rejects(checkDirectory(reference), /directory changed/)
})

test('publishes one atomic response and refuses replay or a hard-linked request', async (t) => {
  const { queue } = await setup(t)
  const directory = await openDirectory(queue)
  const id = randomUUID()
  const name = id + '.request.json'
  let calls = 0
  const fake = (request, _, requestId) => {
    assert.equal(requestId, id)
    assert.equal(request.op, 'create')
    calls++
    return { sessionId: 'session-' + requestId }
  }
  await writeFile(join(queue, name), bytes({ op: 'create' }))
  await processOne(directory, name, fake, signal())
  const response = JSON.parse(await readFile(join(queue, id + '.response.json'), 'utf8'))
  assert.deepEqual(response, { ok: true, value: { sessionId: 'session-' + id } })
  await writeFile(join(queue, name), bytes({ op: 'create' }))
  await processOne(directory, name, fake, signal())
  assert.equal(calls, 1)

  const linkedId = randomUUID()
  const linkedName = linkedId + '.request.json'
  await link(join(queue, name), join(queue, linkedName))
  await processOne(directory, linkedName, fake, signal())
  const rejected = JSON.parse(await readFile(join(queue, linkedId + '.response.json'), 'utf8'))
  assert.deepEqual(rejected, { ok: false, error: 'invalid request file' })
  assert.equal(calls, 1)
})

test('cleans only the claimed regular input and retains the response and claim', async t => {
  const { queue } = await setup(t)
  const directory = await openDirectory(queue)
  const id = randomUUID()
  const name = id + '.request.json'
  await writeFile(join(queue, name), bytes({ op: 'create' }))
  await processOne(directory, name, () => ({ accepted: true }), signal())
  assert.deepEqual((await readdir(queue)).sort(), [id + '.claimed.json', id + '.response.json'])
})

test('preserves a substituted input after the claim is processed', async t => {
  const { queue } = await setup(t)
  const directory = await openDirectory(queue)
  const id = randomUUID()
  const name = id + '.request.json'
  await writeFile(join(queue, name), bytes({ op: 'create' }))
  let processing
  await processOne(directory, name, async () => {
    const folder = (await readdir(queue)).find(entry => entry.startsWith(id + '.input-'))
    assert.ok(folder)
    processing = join(queue, folder)
    const path = join(processing, id + '.input.json')
    await rename(path, join(processing, 'original.json'))
    await writeFile(path, 'replacement')
    return { accepted: true }
  }, signal())
  assert.equal(await readFile(join(processing, id + '.input.json'), 'utf8'), 'replacement')
  assert.deepEqual(JSON.parse(await readFile(join(queue, id + '.response.json'), 'utf8')), {
    ok: true,
    value: { accepted: true },
  })
})

test('result requires the matching completed turn and only returns final public text', () => {
  const events = []
  const read = (state = {}) => readResult({ snapshotEvents: () => events }, 'target', { pendingInput: [], ...state })
  const add = (type, fields) => events.push({ type, data: { turn: 7, ...fields } })
  add('turn/start')
  add('user/message', { source: { kind: 'user', rpcId: 'target' } })
  add('assistant/message', { message: { content: [{ type: 'text', text: 'progress' }] } })
  assert.equal(read().status, 'unconfirmed')
  add('assistant/message', { message: { content: [{ type: 'reasoning', text: 'private' }, { type: 'text', text: 'answer' }] } })
  add('turn/end', { reason: { kind: 'completed' } })
  assert.deepEqual(read(), { status: 'completed', turn: 7, reply: 'answer' })
  assert.deepEqual(read({ running: true }), { status: 'running' })
  assert.deepEqual(read({ pendingInput: [1] }), { status: 'needs_input' })
  assert.equal(readResult({ snapshotEvents: () => events }, 'other', { pendingInput: [] }).status, 'unconfirmed')
  events.at(-1).data.reason.kind = 'aborted'
  assert.deepEqual(read(), { status: 'cancelled', turn: 7 })
  events.at(-1).data.reason.kind = 'completed'
  events.at(-2).data.message.content.pop()
  assert.equal(read().status, 'no_text')
  events.at(-2).data.message.content.push({ type: 'text', text: 'x'.repeat(65536) })
  assert.equal(read().status, 'too_large')
  add('turn/start', { turn: 8 })
  assert.deepEqual(read(), { status: 'superseded' })
})

test('native tool binds parent identity, checks quotas and rejects lateral or recursive delegation', async t => {
  const { root } = await setup(t)
  const agents = new Map()
  const spaces = new Map()
  spaces.list = () => [...spaces.values()]
  const defaultModel = Object.freeze({ provider: 'test', model: 'flash', reasoningEffort: 'high' })
  const requests = []
  const ctx = {
    agentDefaultModel: { currentSelection: () => defaultModel, saveSelection: () => assert.fail('changed the global default') },
    llm: {
      resolveModelInfo(provider, model) {
        assert.equal(provider, 'test')
        assert.ok(['flash', 'other'].includes(model))
        return { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }
      },
      resolveCallConfig: () => ({}),
    },
    agents, workspaceController: { create: ({ path }) => {
      if (!spaces.has(path)) spaces.set(path, { id: path, workspaceId: path, sessionIds: [], path })
      return { workspace: spaces.get(path) }
    } }, workspaceRegistry: spaces,
    workingDirectory: { get: session => session.path },
    sessionQuery: {
      observeSession(id) {
        const agent = agents.get(id)
        if (!agent) throw Object.assign(Error(), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
        return { events: agent.session.events, [Symbol.dispose]() {} }
      },
    },
    permissionPresets: { resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      set() {}, current: () => 'workspace-write' },
    sessionController: {
      create({ workspaceId }) {
        const workspace = spaces.get(workspaceId)
        const sessionId = 'session-' + randomUUID()
        workspace.sessionIds.push(sessionId)
        let selected = defaultModel
        agents.set(sessionId, {
          session: { id: sessionId, path: workspace.path, events: [], snapshotEvents() { return this.events } },
          model: { current: () => selected, select: value => { selected = value } },
        })
        return { sessionId }
      },
      state: () => ({ pendingInput: [], queue: [], running: false }),
      modelCatalog: () => ({ default: defaultModel, groups: [], failures: ['private'] }),
      prompt({ sessionId, requestId, content }) {
        requests.push(agents.get(sessionId).model.current())
        const events = agents.get(sessionId).session.events
        const turn = events.length / 4 + 1
        events.push({ type: 'turn/start', data: { turn } },
          { type: 'user/message', data: { source: { kind: 'user', rpcId: requestId } } },
          { type: 'assistant/message', data: { turn, message: { content } } },
          { type: 'turn/end', data: { turn, reason: { kind: 'completed' } } })
        return { accepted: true }
      },
    },
  }
  const experiment = await openDirectory(root)
  await assert.rejects(prepareRoot(experiment, root), /overlapping/)
  const blind = await prepareRoot(experiment)
  const dispatch = createController(ctx, experiment, blind)
  const tool = childTool(dispatch, signal())
  const make = async op => agents.get((await dispatch(parseRequest(bytes({ op })), signal())).sessionId)
  const parent = await make('create_parent')
  const other = await make('create_parent')
  const ordinary = await make('create')
  const invoke = (agent, args) => tool.execute(args, { agent, signal: signal() })
  await assert.rejects(invoke(ordinary, { op: 'create' }), /not authorized/)
  for (const args of [{ op: 'create_parent' }, { op: 'run', text: '/permission' }, { op: 'run', text: 'x', path: '/' }]) {
    assert.equal((await invoke(parent, args)).status, 'error')
  }
  assert.equal(agents.size, 3)
  for (const folder of ['../bad', 'C:/tmp', 'CON', '.git', 'a/b', '']) {
    assert.equal((await invoke(parent, { op: 'create', folder })).status, 'error')
  }
  assert.deepEqual(await invoke(parent, { op: 'models' }), { default: defaultModel, groups: [] })
  const selection = { provider: 'test', model: 'other', reasoningEffort: 'low' }
  const badModel = await invoke(parent, { op: 'run', text: 'x', folder: 'bad-model', ...selection, reasoningEffort: 'max' })
  assert.match(badModel.error, /low, high/)
  assert.equal(agents.size, 3)
  assert.deepEqual(await readdir(blind.directory), [])
  const first = await invoke(parent, { op: 'run', text: 'one', folder: 'case1', ...selection })
  assert.deepEqual(first.selected, selection)
  assert.deepEqual(requests.at(-1), selection)
  assert.equal(first.workspace, join(blind.directory, 'case1'))
  assert.deepEqual(await readdir(first.workspace), [])
  assert.equal((await invoke(parent, { op: 'create', folder: 'case1' })).status, 'error')
  assert.equal((await invoke(parent, { op: 'trace', sessionId: first.sessionId })).turn, 1)
  assert.equal(first.reply, 'one')
  const { sessionId } = first
  await assert.rejects(invoke(agents.get(sessionId), { op: 'create' }), /not authorized/)
  for (const op of ['status', 'cancel', 'result', 'send', 'trace']) {
    const args = op === 'send' ? { op, sessionId, text: 'x' } : { op, sessionId }
    assert.match((await invoke(other, args)).error, /not your child/)
  }
  const change = { op: 'set_effort', sessionId, reasoningEffort: 'high' }
  assert.match((await invoke(other, change)).error, /not your child/)
  assert.deepEqual((await dispatch(parseRequest(bytes(change)), signal())).selected, { ...selection, reasoningEffort: 'high' })
  assert.deepEqual((await invoke(parent, change)).selected, { ...selection, reasoningEffort: 'high' })
  assert.equal(parent.model.current(), defaultModel)
  assert.equal(ordinary.model.current(), defaultModel)
  for (let turn = 2; turn <= 8; turn++) {
    const text = 'reply-' + turn
    const { trace, ...reply } = await invoke(parent, { op: 'send', sessionId, text })
    assert.equal(trace.turn, turn)
    assert.deepEqual(reply, { turn, sessionId, status: 'completed', reply: text })
    assert.deepEqual(requests.at(-1), { ...selection, reasoningEffort: 'high' })
  }
  assert.match((await invoke(parent, { op: 'send', sessionId, text: 'x' })).error, /send limit/)
  await Promise.all(Array.from({ length: 6 }, () => invoke(parent, { op: 'create' })))
  assert.equal(agents.size, 7)
  const q = await openDirectory(root + '.dsh-harness-queue')
  const reload = async allowWorkspaceParents => childTool(createController(ctx, experiment, blind, {
    store: await bindingStore(q, experiment, blind), allowWorkspaceParents,
  }), signal())
  const current = await reload(true)
  const run = (tool, args) => tool.execute(args, { agent: ordinary, signal: signal() })
  const request = { op: 'run', folder: 'case1', existing: true, text: 'fresh' }
  assert.equal((await run(current, { ...request, folder: 'unregistered' })).status, 'error')
  const child = await run(current, request)
  assert.equal(child.reply, 'fresh')
  assert.notEqual(child.sessionId, first.sessionId)
  assert.equal(child.workspace, first.workspace)
  const restored = await reload(true)
  assert.equal((await run(restored, { op: 'children' })).children[0].sessionId, child.sessionId)
  assert.equal((await run(restored, { op: 'result', sessionId: child.sessionId })).reply, 'fresh')
  await assert.rejects(run(await reload(false), request), /not authorized/)
  await assert.rejects(restored.execute(request, { agent: agents.get(child.sessionId), signal: signal() }), /not authorized/)
  const another = await make('create')
  assert.equal((await current.execute({ op: 'children' }, { agent: another, signal: signal() })).children.length, 0)
  let command
  registerEffortCommand({ ...ctx, commands: { register: definition => { command = definition } } })
  assert.equal((await command.handler({ agent: another, rawInput: 'low', signal: signal() })).kind, 'success')
  assert.deepEqual(another.model.current(), { ...defaultModel, reasoningEffort: 'low' })
  assert.equal(ordinary.model.current(), defaultModel)
  const stopped = new AbortController()
  stopped.abort()
  await assert.rejects(tool.execute({ op: 'create' }, { agent: other, signal: stopped.signal }), /abort/i)

  const project = root + '-external-project'
  await mkdir(project)
  const workspaceId = 'workspace-external'
  const registered = { id: workspaceId, path: project, title: 'External Project', sessionIds: [] }
  spaces.set(workspaceId, registered)
  const external = async () => {
    const controller = createController(ctx, experiment, blind, { store: await bindingStore(q, experiment, blind, spaces) })
    return payload => controller(parseRequest(bytes(payload)), signal())
  }
  const invokeExternal = await external()
  await assert.rejects(invokeExternal({ op: 'create', workspace: 'missing' }), /not registered/)
  spaces.set('duplicate', { id: 'duplicate', title: registered.title, path: root, sessionIds: [] })
  await assert.rejects(invokeExternal({ op: 'create', workspace: registered.title }), /ambiguous/)
  spaces.delete('duplicate')
  spaces.set('queue-workspace', { id: 'queue-workspace', path: q.directory, sessionIds: [] })
  await assert.rejects(invokeExternal({ op: 'create', workspaceId: 'queue-workspace' }), /overlaps/)
  const named = await invokeExternal({ op: 'create', workspace: registered.title, model: 'test/other', reasoningEffort: 'low' })
  assert.deepEqual(named, { sessionId: named.sessionId, workspaceId, workspace: project, selected: selection })
  assert.deepEqual(registered.sessionIds, [named.sessionId])
  assert.equal((await invokeExternal({ op: 'send', sessionId: named.sessionId, text: 'external reply' })).accepted, true)
  assert.deepEqual(requests.at(-1), selection)
  const derived = await invokeExternal({ op: 'create', folder: 'experiment-external-project' })
  assert.equal(derived.workspaceId, workspaceId)
  assert.equal((await invokeExternal({ op: 'create', workspaceId })).workspace, project)
  const fresh = await invokeExternal({ op: 'create', folder: 'external-fresh', existing: false })
  assert.equal(fresh.workspace, join(blind.directory, 'external-fresh'))
  await assert.rejects(invokeExternal({ op: 'create', folder: 'external-auto', existing: true }), /not registered/)
  const automatic = await invokeExternal({ op: 'create', folder: 'external-auto' })
  assert.equal(automatic.workspace, join(blind.directory, 'external-auto'))
  const restoredExternal = await external()
  assert.equal((await restoredExternal({ op: 'result', sessionId: named.sessionId })).reply, 'external reply')
  assert.equal((await restoredExternal({ op: 'history', sessionId: named.sessionId })).messages.at(-1).text, 'external reply')
  assert.equal((await restoredExternal({ op: 'set_model', sessionId: named.sessionId, reasoningEffort: 'high' })).selected.reasoningEffort, 'high')
  const openController = createController(ctx, experiment, blind, { store: await bindingStore(q, experiment, blind, spaces) })
  let ordinaryTool
  registerSessionControl({ ...ctx, tools: { register: definition => { ordinaryTool = definition } } }, () => openController.ordinary)
  const createdInternally = await ordinaryTool.execute({ op: 'create', workspaceId, model: 'test/other', reasoningEffort: 'low' },
    { agent: ordinary, signal: signal() })
  assert.equal(createdInternally.workspaceId, workspaceId)
  assert.deepEqual((await restoredExternal({ op: 'get_model', sessionId: createdInternally.sessionId })).selected, selection)
  registered.sessionIds = []
  assert.equal((await restoredExternal({ op: 'status', sessionId: named.sessionId })).running, false)
  assert.equal((await bindingStore(q, experiment, blind, spaces)).records.some(row => row.id === named.sessionId), false)
})

test('trace pages are bounded and do not export tool arguments, bodies, or other turns', () => {
  const events = []
  const add = (type, data) => events.push({ type, data, time: events.length * 10, seq: events.length })
  add('turn/start', { turn: 1 })
  for (let i = 0; i < 41; i++) {
    add('tool/call', { callId: i, name: 'write', arguments: 'private' })
    add('tool/result', { message: { toolCallId: i, content: 'private', isError: i === 0 } })
  }
  add('turn/end', { reason: { kind: 'completed' } })
  add('turn/start', { turn: 2 })
  const a = traceTurn(events, 1)
  assert.equal(a.failed, 1)
  assert.equal(a.timing.call_ms, 410)
  assert.equal(a.nextOffset, 40)
  assert.equal(traceTurn(events, 1, 40).events.length, 1)
  assert.equal(traceTurn(events).turn, 2)
  assert.equal(JSON.stringify(a).includes('private'), false)
  assert.throws(() => parseRequest(bytes({ op: 'trace', sessionId: 'session-' + randomUUID(), offset: -1 })))
})

test('update requires explicit approval of a stable newer release', async () => {
  assert.equal(newer('0.10.0', '0.9.9'), true)
  assert.throws(() => newer('3.0.0-rc', '0.1.0'))
  let handler, selected = [], target = '99.0.0', count = 0
  const host = {
    commands: { register: c => { handler = c.handler } },
    userQuestions: { ask: async () => ({ answers: [{ id: 'bridge-update', selected }] }) },
  }
  registerUpdates(host, async () => target, async () => { count++ })
  const invoke = () => handler({ rawInput: '', signal: signal(), agent: {} })
  await invoke()
  selected = ['暂不更新']
  await invoke()
  assert.equal(count, 0)
  selected = ['立即更新']
  await invoke()
  assert.equal(count, 1)
  target = '0.0.1'
  await invoke()
  assert.equal(count, 1)
})

test('DSH engine range accepts current and future releases from 0.2.1-rc.2 onward', () => {
  assert.equal(satisfiesDshRange('0.2.1-rc.2', '>=0.2.1-rc.2'), true)
  assert.equal(satisfiesDshRange('0.2.2-rc.5', '>=0.2.1-rc.2'), true)
  assert.equal(satisfiesDshRange('0.3.0-rc.2', '>=0.2.1-rc.2'), true)
  assert.equal(satisfiesDshRange('0.4.0-alpha.1', '>=0.2.1-rc.2'), true)
  assert.equal(satisfiesDshRange('1.0.0', '>=0.2.1-rc.2'), true)
  assert.equal(satisfiesDshRange('0.2.1-alpha.1', '>=0.2.1-rc.2'), false)
  assert.equal(satisfiesDshRange('0.2.0', '>=0.2.1-rc.2'), false)
  assert.equal(satisfiesDshRange('0.2.2-rc.5', '0.2.1-rc.2 || 0.2.2-rc.5'), true)
  assert.equal(satisfiesDshRange('0.3.0-rc.2', '0.2.1-rc.2 || 0.2.2-rc.5'), false)
  assert.equal(compatibleDshRange('0.2.1-rc.2 || 0.2.2-rc.5', '>=0.2.1-rc.2'), true)
  assert.equal(compatibleDshRange('>=0.2.1-rc.2', '>=0.2.1-rc.2'), true)
  assert.equal(compatibleDshRange('>=0.2.1-rc.2', '>=0.3.0-rc.2'), false)
})
