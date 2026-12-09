import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, realpath, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { request } from './native_client.mjs'
import { openDirectory, openQueue } from './paths.mjs'
import { processOne, startQueue } from './queue.mjs'

async function setup(t) {
  const temp = await mkdtemp(join(await realpath(tmpdir()), 'dsh-client-'))
  t.after(() => rm(temp, { recursive: true, force: true }))
  const root = join(temp, 'experiment')
  await mkdir(root)
  await mkdir(root + '.dsh-harness-queue')
  return { root, queue: await openQueue(await openDirectory(root)) }
}

async function pendingRequest(queue) {
  for (let attempt = 0; attempt < 50; attempt++) {
    const name = (await readdir(queue.directory)).find(entry => entry.endsWith('.request.json'))
    if (name) return name
    await delay(20)
  }
  assert.fail('request was not published')
}

async function runCLI(root, args, stdin) {
  const client = fileURLToPath(new URL('./native_client.mjs', import.meta.url))
  const child = spawn(process.execPath, [client, ...args], {
    env: { ...process.env, DSH_HARNESS_EXPERIMENT_ROOT: root },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  const stdout = []
  const stderr = []
  child.stdout.on('data', chunk => stdout.push(chunk))
  child.stderr.on('data', chunk => stderr.push(chunk))
  child.stdin.end(stdin)
  const code = await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('close', resolve)
  })
  assert.equal(Buffer.concat(stderr).toString('utf8'), '')
  return { code, response: JSON.parse(Buffer.concat(stdout).toString('utf8')) }
}

test('client publishes a request and receives the Host response with the request ID', async t => {
  const { root, queue } = await setup(t)
  const pending = request(root, { op: 'create' }, 4000)
  const name = await pendingRequest(queue)
  await processOne(queue, name, async payload => payload.op, new AbortController().signal)
  assert.deepEqual(await pending, { ok: true, value: 'create', id: name.slice(0, 36) })
  await assert.rejects(request(root, { op: 'send', sessionId: 'foreign', text: 'test' }), /invalid session ID/)
  await assert.rejects(request(root, { op: 'create' }, Infinity), /nonnegative timeout/)
})

test('timeout keeps the request ID available and does not automatically retry', async t => {
  const { root, queue } = await setup(t)
  const reply = await request(root, { op: 'create' }, 0)
  assert.equal(reply.ok, false)
  assert.match(reply.error, /^Unknown outcome/)
  const name = reply.id + '.request.json'
  assert.deepEqual(await readdir(queue.directory), [name])
  await processOne(queue, name, () => 'accepted later', new AbortController().signal)
  const later = JSON.parse(await readFile(join(queue.directory, reply.id + '.response.json'), 'utf8'))
  assert.deepEqual(later, { ok: true, value: 'accepted later' })
})

test('client refuses a linked reply and reports delivery as uncertain', async t => {
  const { root, queue } = await setup(t)
  const pending = request(root, { op: 'create' }, 4000)
  const name = await pendingRequest(queue)
  const id = name.slice(0, 36)
  const other = join(root, 'untrusted.json')
  await writeFile(other, JSON.stringify({ ok: true, value: 'forged' }))
  await link(other, join(queue.directory, id + '.response.json'))
  const reply = await pending
  assert.deepEqual({ id: reply.id, ok: reply.ok }, { id, ok: false })
  assert.match(reply.error, /^Unknown outcome/)
})

test('CLI accepts a UTF-8 prompt on stdin and rejects malformed input before queuing', async t => {
  const { root, queue } = await setup(t)
  const sessionId = 'session-' + randomUUID()
  const invalid = await runCLI(root, ['send', sessionId, '-'], Buffer.from([0xff]))
  assert.equal(invalid.code, 2)
  assert.equal(invalid.response.ok, false)
  assert.deepEqual(await readdir(queue.directory), [])

  const submitted = []
  const controller = new AbortController()
  t.after(() => controller.abort())
  startQueue(queue, payload => {
    submitted.push(payload)
    return { accepted: true }
  }, controller.signal)
  const valid = await runCLI(root, ['send', sessionId, '-'], Buffer.from('运行实验'))
  assert.equal(valid.code, 0)
  assert.deepEqual(valid.response.value, { accepted: true })
  const created = await runCLI(root, ['create', '--workspace', 'External Project', '--model', 'provider/model', '--reasoning-effort', 'high'])
  assert.equal(created.code, 0)
  const invalidCreate = await runCLI(root, ['create', '--workspace', 'one', '--workspace-id', 'two'])
  assert.equal(invalidCreate.code, 2)
  assert.match(invalidCreate.response.error, /choose one workspace/)
  const correlation = randomUUID()
  assert.equal((await runCLI(root, ['history', sessionId, '--request-id', correlation, '--offset', '40'])).code, 0)
  assert.equal((await runCLI(root, ['set-model', sessionId, '--reasoning-effort', 'low'])).code, 0)
  assert.equal((await runCLI(root, ['continue', sessionId])).code, 0)
  assert.deepEqual(submitted, [
    { op: 'send', sessionId, text: '运行实验' },
    { op: 'create', workspace: 'External Project', model: 'model', reasoningEffort: 'high', provider: 'provider' },
    { op: 'history', sessionId, requestId: correlation, offset: 40 },
    { op: 'set_model', sessionId, reasoningEffort: 'low' },
    { op: 'continue', sessionId },
  ])
})

test('MCP advertises tools, validates inputs and admits queue edits while waiting for a specific request', { timeout: 8000 }, async t => {
  const { root, queue } = await setup(t)
  const sessionId = 'session-' + randomUUID()
  const controller = new AbortController()
  t.after(() => controller.abort())
  let edited = false
  let submittedId
  startQueue(queue, (payload, _signal, requestId) => {
    switch (payload.op) {
      case 'send':
        submittedId = requestId
        return { accepted: true }
      case 'status': return { running: !edited, queued: 0, pendingInput: 0, cursor: edited ? 2 : 1 }
      case 'result':
        assert.equal(payload.requestId, submittedId)
        return { status: edited ? 'completed' : 'request_unavailable' }
      case 'queue':
        assert.deepEqual(payload, { op: 'queue', sessionId, itemId: 'test-item', action: 'edit', text: '更新后的消息' })
        edited = true
        return { accepted: true }
      default: assert.fail('Unexpected operation ' + payload.op)
    }
  }, controller.signal)
  const entry = fileURLToPath(new URL('./mcp_stdio.mjs', import.meta.url))
  const child = spawn(process.execPath, [entry], { env: { ...process.env, DSH_HARNESS_EXPERIMENT_ROOT: root } })
  t.after(() => child.kill())
  const replies = new Map()
  const lines = createInterface({ input: child.stdout })
  lines.on('line', line => {
    const response = JSON.parse(line)
    assert.equal(response.jsonrpc, '2.0')
    assert(replies.has(response.id))
    replies.get(response.id)(response)
    replies.delete(response.id)
  })
  child.on('error', error => assert.fail(error))
  let nextId = 0
  const send = message => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
  const call = (method, params) => new Promise(resolve => {
    const id = ++nextId
    replies.set(id, resolve)
    send({ id, method, params })
  })
  const tool = async (name, args) => (await call('tools/call', { name, arguments: args })).result

  assert.equal((await call('tools/list')).error.code, -32002)
  const init = await call('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'regression', version: '1' } })
  assert.equal(init.result.protocolVersion, '2025-11-25')
  send({ method: 'notifications/initialized' })
  const catalog = (await call('tools/list')).result.tools
  assert(catalog.some(entry => entry.name === 'dsh_manage_queue'))
  assert.equal((await tool('dsh_send_message', { sessionId, text: 'test', unknown: true })).isError, true)
  const submitted = (await tool('dsh_send_message', { sessionId, text: 'test' })).structuredContent
  assert.equal(submitted.ok, true)
  const waiting = tool('dsh_wait_session', { sessionId, requestId: submitted.id, timeoutMs: 4000 })
  assert.equal((await tool('dsh_manage_queue', { sessionId, itemId: 'test-item', action: 'edit', text: '更新后的消息' })).isError, false)
  const done = (await waiting).structuredContent
  assert.equal(done.value.reason, 'settled')
  assert.equal(done.value.result.status, 'completed')
})
