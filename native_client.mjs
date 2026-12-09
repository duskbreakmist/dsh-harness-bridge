#!/usr/bin/env node

import { randomUUID } from 'node:crypto'
import { constants, createReadStream, realpathSync } from 'node:fs'
import { lstat, open, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { checkDirectory, openDirectory, openQueue } from './paths.mjs'
import { maxInputBytes, parseRequest } from './queue.mjs'

const maxResponseBytes = 1024 * 1024
const unknownOutcome = 'Unknown outcome. Request can still execute. Inspect response before retrying.'
const operations = new Set(['create', 'create_parent', 'result', 'trace', 'status', 'send', 'cancel'])

async function readResponse(path) {
  const before = await lstat(path, { bigint: true })
  if (!before.isFile() || before.nlink !== 1n || before.size > BigInt(maxResponseBytes)) {
    throw Error('Invalid response file')
  }

  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0))
  try {
    const actual = await file.stat({ bigint: true })
    if (!actual.isFile() || actual.nlink !== 1n || actual.dev !== before.dev || actual.ino !== before.ino ||
      actual.size !== before.size) {
      throw Error('Response file changed')
    }
    const size = Number(actual.size)
    const buffer = Buffer.alloc(size + 1)
    let offset = 0
    while (offset < buffer.length) {
      const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset)
      if (bytesRead === 0) break
      offset += bytesRead
    }
    if (offset !== size) throw Error('Response file changed')
    const reply = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)))
    if (typeof reply?.ok !== 'boolean' || (!reply.ok && typeof reply.error !== 'string')) {
      throw Error('Invalid response')
    }
    return reply.ok ? { ok: true, value: reply.value } : { ok: false, error: reply.error }
  } finally {
    await file.close()
  }
}

export async function request(root, payload, timeout = 15000) {
  if (!Number.isFinite(timeout) || timeout < 0) throw Error('Expected a nonnegative timeout in milliseconds')
  const data = Buffer.from(JSON.stringify(payload))
  parseRequest(data)
  const experiment = await openDirectory(root)
  const queue = await openQueue(experiment)
  const id = randomUUID()
  const stem = join(queue.directory, id)
  await checkDirectory(experiment)
  await checkDirectory(queue)
  await writeFile(stem + '.tmp', data, { flag: 'wx', mode: 0o600 })
  await checkDirectory(experiment)
  await checkDirectory(queue)
  await rename(stem + '.tmp', stem + '.request.json')

  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    try {
      await checkDirectory(queue)
      const reply = await readResponse(stem + '.response.json')
      await checkDirectory(queue)
      return { ...reply, id }
    } catch (error) {
      if (error.code !== 'ENOENT') break
    }
    await delay(Math.max(0, Math.min(200, deadline - performance.now())))
  }
  return { ok: false, id, error: unknownOutcome }
}

async function readPrompt(file) {
  const input = file === '-' ? process.stdin : createReadStream(file)
  const parts = []
  let size = 0
  for await (const chunk of input) {
    size += chunk.length
    if (size > maxInputBytes) throw Error('Prompt exceeds the request size limit')
    parts.push(chunk)
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(parts, size))
}

async function main() {
  const [op, sessionId, file, ...extra] = process.argv.slice(2)
  if (!operations.has(op) || extra.length || (['create', 'create_parent'].includes(op)) !== (sessionId === undefined) ||
    (op === 'send') !== (file !== undefined) || sessionId === '' || file === '') {
    throw Error('Usage: dsh-harness create | create_parent | result ID | trace ID | status ID | send ID FILE | cancel ID (use - for stdin)')
  }
  const root = process.env.DSH_HARNESS_EXPERIMENT_ROOT
  if (!root) throw Error('Set DSH_HARNESS_EXPERIMENT_ROOT first')
  const payload = ['create', 'create_parent'].includes(op) ? { op } : { op, sessionId }
  if (op === 'send') {
    parseRequest(Buffer.from(JSON.stringify({ ...payload, text: 'x' })))
    payload.text = await readPrompt(file)
  }
  const result = await request(root, payload)
  console.log(JSON.stringify(result))
  if (!result.ok) process.exitCode = 1
}

function isEntryPoint() {
  if (typeof import.meta.main === 'boolean') return import.meta.main
  if (!process.argv[1]) return false
  try {
    return realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)
  } catch {
    return false
  }
}

if (isEntryPoint()) {
  try {
    await main()
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error.message }))
    process.exitCode = 2
  }
}
