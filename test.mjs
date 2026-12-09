import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, realpath, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createController } from './index.mjs'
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
