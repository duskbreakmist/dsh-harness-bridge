import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { link, mkdir, mkdtemp, realpath, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
  assert.deepEqual(submitted, [{ op: 'send', sessionId, text: '运行实验' }])
})
