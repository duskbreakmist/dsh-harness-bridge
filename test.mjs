import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, realpath, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { childTool, readResult } from './child.mjs'
import { registerUpdates, newer } from './updates.mjs'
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

test('calls native services for an idle session created within the experiment', async (t) => {
  const { temp, root } = await setup(t)
  const session = {}
  const sessionId = 'session-' + randomUUID()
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
      state: () => ({ running, active: true, pendingInput: [], queue: [], cursor: 1 }),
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
  assert.deepEqual(await controller({ op: 'create' }, signal()), { sessionId })
  assert.deepEqual(await controller(status, signal()), {
    active: true, running: false, cursor: 1, queued: 0, pendingInput: 0,
  })
  assert.deepEqual(await controller(send, signal(), requestId), { accepted: true })
  assert.deepEqual(submitted, [{ sessionId, requestId, mode: 'queue', content: [{ type: 'text', text: send.text }] }])
  running = true
  await assert.rejects(controller(send, signal(), randomUUID()), /busy/)
  assert.deepEqual(await controller({ op: 'cancel', sessionId }, signal()), { accepted: true })
  running = false
  currentPreset = 'full-access'
  await assert.rejects(controller(send, signal(), randomUUID()), /no longer uses/)
  currentPreset = 'workspace-write'
  cwd = temp
  await assert.rejects(controller(send, signal(), randomUUID()), /left the experiment/)
  cwd = root
  workspace.path = temp
  await assert.rejects(controller(status, signal()), /outside this experiment/)
  assert.equal(submitted.length, 1)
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
  const ctx = {
    agents, workspaceController: { create: ({ path }) => {
      if (!spaces.has(path)) spaces.set(path, { id: path, workspaceId: path, sessionIds: [], path })
      return { workspace: spaces.get(path) }
    } }, workspaceRegistry: spaces,
    workingDirectory: { get: session => session.path },
    permissionPresets: { resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }),
      set() {}, current: () => 'workspace-write' },
    sessionController: {
      create({ workspaceId }) {
        const workspace = spaces.get(workspaceId)
        const sessionId = 'session-' + randomUUID()
        workspace.sessionIds.push(sessionId)
        agents.set(sessionId, { session: { id: sessionId, path: workspaceId, events: [], snapshotEvents() { return this.events } } })
        return { sessionId }
      },
      state: () => ({ pendingInput: [], queue: [], running: false }),
      prompt({ sessionId, requestId, content }) {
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
  const first = await invoke(parent, { op: 'run', text: 'one', folder: 'case1' })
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
  for (let turn = 2; turn <= 8; turn++) {
    const text = 'reply-' + turn
    const { trace, ...reply } = await invoke(parent, { op: 'send', sessionId, text })
    assert.equal(trace.turn, turn)
    assert.deepEqual(reply, { turn, sessionId, status: 'completed', reply: text })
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
  const stopped = new AbortController()
  stopped.abort()
  await assert.rejects(tool.execute({ op: 'create' }, { agent: other, signal: stopped.signal }), /abort/i)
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
