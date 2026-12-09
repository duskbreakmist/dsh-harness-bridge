import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { createController, prepareRoot } from './index.mjs'
import { bindingStore } from './bindings.mjs'
import { openDirectory } from './paths.mjs'
import { childTool } from './child.mjs'

async function fixture(t) {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'bridge-wake-'))
  const path = join(base, 'experiment')
  await mkdir(path)
  await mkdir(path + '.dsh-harness-queue')
  const root = await openDirectory(path)
  const queue = await openDirectory(path + '.dsh-harness-queue')
  const blind = await prepareRoot(root)
  const agents = new Map(), spaces = new Map(), sent = []
  let event, stop, parent, tool
  t.after(async () => { stop.abort(); await rm(base, { recursive: true, force: true }) })
  const ctx = {
    agents, workspaceRegistry: spaces, logger: { warn() {} },
    on(name, handler) { assert.equal(name, 'session/event'); event = handler; return () => { event = null } },
    workspaceController: { create({ path }) {
      if (!spaces.has(path)) spaces.set(path, { path, workspaceId: path, sessionIds: [] })
      return { workspace: spaces.get(path) }
    } },
    permissionPresets: { current: () => 'workspace-write', set() {},
      resolve: () => ({ sandbox: 'workspace-write', approval: 'ask' }) },
    workingDirectory: { get: session => session.path },
    sessionController: {
      create({ workspaceId }) {
        const id = 'session-' + randomUUID()
        spaces.get(workspaceId).sessionIds.push(id)
        agents.set(id, { session: { id, path: workspaceId, log: [], snapshotEvents() { return this.log } } })
        return { sessionId: id }
      },
      state({ sessionId }) {
        const s = agents.get(sessionId).session
        return { running: !!s.running, pendingInput: s.pending ? [{}] : [], queue: [] }
      },
      prompt(req) {
        const s = agents.get(req.sessionId).session
        sent.push(req)
        s.running = true
        s.log.push({ type: 'turn/start', data: { turn: 1 } },
          { type: 'user/message', data: { source: { kind: 'user', rpcId: req.requestId } } })
        return { accepted: true }
      },
      cancel() { return { accepted: true } },
    },
  }
  async function load() {
    stop?.abort()
    stop = new AbortController()
    const controller = createController(ctx, root, blind, {
      lifetime: stop.signal, store: await bindingStore(queue, root, blind),
    })
    tool = childTool(controller, stop.signal)
    if (!parent) {
      const { sessionId } = await controller({ op: 'create_parent' }, stop.signal)
      parent = agents.get(sessionId)
      parent.session.running = true
      parent.session.log.push({ type: 'turn/start', data: { turn: 1 } })
    }
  }
  await load()
  const call = args => tool.execute(args, { agent: parent, signal: stop.signal })
  const ack = await call({ op: 'run', text: 'task', background: true })
  assert.equal(ack.status, 'dispatched')
  assert.equal(sent.length, 1)
  const child = agents.get(ack.sessionId).session
  const finish = (s, kind = 'completed') => {
    s.running = false
    s.log.push({ type: 'assistant/message', data: { turn: 1, message: { content: [{ type: 'text', text: 'private child text' }] } } })
    const end = { type: 'turn/end', data: { turn: 1, reason: { kind } } }
    s.log.push(end)
    event(s, end)
    event(s, end)
  }
  return { parent: parent.session, child, call, sent, finish, load }
}

test('background returns immediately, defers while parent runs, then wakes once without child text', async t => {
  const { parent, child, sent, finish, call } = await fixture(t)
  finish(child)
  await delay(250)
  assert.equal(sent.length, 1)
  finish(parent)
  await delay(250)
  assert.equal(sent.length, 2)
  assert.equal(sent[1].sessionId, parent.id)
  assert.ok(sent[1].content[0].text.includes(child.id))
  assert.ok(!sent[1].content[0].text.includes('private child text'))
  assert.equal((await call({ op: 'children' })).children[0].wakePending, false)
  assert.equal((await call({ op: 'result', sessionId: child.id })).reply, 'private child text')
})

test('restores pending wake after restart and does not repeat after delivery', async t => {
  const { parent, child, sent, finish, load } = await fixture(t)
  finish(parent)
  finish(child)
  await load()
  await delay(1450)
  assert.equal(sent.length, 2)
  await load()
  await delay(1300)
  assert.equal(sent.length, 2)
})

for (const action of ['dismiss', 'cancel', 'parent-abort']) {
  test(action + ' prevents notification', async t => {
    const { parent, child, sent, finish, call } = await fixture(t)
    if (action !== 'parent-abort') await call({ op: action, sessionId: child.id })
    finish(parent, action === 'parent-abort' ? 'aborted' : 'completed')
    finish(child)
    await delay(240)
    assert.equal(sent.length, 1)
  })
}

test('pending input blocks wake, a later parent end unlocks it, and duplicate events are harmless', async t => {
  const { parent, child, sent, finish } = await fixture(t)
  parent.pending = true
  finish(parent)
  finish(child)
  await delay(230)
  assert.equal(sent.length, 1)
  parent.pending = false
  finish(parent)
  await delay(230)
  finish(child)
  await delay(230)
  assert.equal(sent.length, 2)
})

test('unrelated manual child turn supersedes a pending notification', async t => {
  const { parent, child, sent, finish } = await fixture(t)
  finish(parent)
  finish(child)
  child.log.push({ type: 'turn/start', data: { turn: 2 } })
  await delay(230)
  assert.equal(sent.length, 1)
})
