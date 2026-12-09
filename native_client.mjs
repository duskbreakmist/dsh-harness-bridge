#!/usr/bin/env node

import { randomUUID } from 'node:crypto'
import { constants, createReadStream, realpathSync } from 'node:fs'
import { lstat, open, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { parseArgs } from 'node:util'
import { checkDirectory, openDirectory, openQueue } from './paths.mjs'
import { maxInputBytes, parseRequest } from './queue.mjs'
import { waitForSession } from './session_wait.mjs'

const maxResponseBytes = 1024 * 1024
const unknownOutcome = 'Unknown outcome. Request can still execute. Inspect response before retrying.'
const operations = new Set(['create', 'create_parent', 'models', 'history', 'result', 'trace', 'status', 'send',
  'continue', 'cancel', 'rename', 'get-model', 'set-model', 'sessions', 'workspaces', 'inspect', 'queue', 'wait',
  'fork', 'archive', 'unarchive', 'pin', 'unpin'])
const modelOptions = { provider: { type: 'string' }, model: { type: 'string' }, 'reasoning-effort': { type: 'string' } }
const usage = 'Usage: dsh-harness create [workspace/model options] | create_parent | models | sessions/workspaces [--query TEXT] | send ID FILE | continue ID [FILE] | wait ID [--request-id ID] [--timeout-ms N] | status/inspect/cancel/fork/archive/unarchive/pin/unpin ID | queue ID ITEM_ID edit FILE | queue ID ITEM_ID remove/steer | rename ID TITLE | history/trace/result ID [--turn N | --request-id ID] | get-model ID | set-model ID [model options] (use - for stdin)'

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

export async function request(root, payload, timeout = 15000, signal) {
  signal?.throwIfAborted()
  if (!Number.isFinite(timeout) || timeout < 0) throw Error('Expected a nonnegative timeout in milliseconds')
  const data = Buffer.from(JSON.stringify(payload))
  parseRequest(data)
  const experiment = await openDirectory(root)
  const queue = await openQueue(experiment)
  const id = randomUUID()
  const stem = join(queue.directory, id)
  await checkDirectory(experiment)
  await checkDirectory(queue)
  signal?.throwIfAborted()
  await writeFile(stem + '.tmp', data, { flag: 'wx', mode: 0o600 })
  await checkDirectory(experiment)
  await checkDirectory(queue)
  await rename(stem + '.tmp', stem + '.request.json')

  const deadline = performance.now() + timeout
  while (performance.now() < deadline) {
    signal?.throwIfAborted()
    try {
      await checkDirectory(queue)
      const reply = await readResponse(stem + '.response.json')
      await checkDirectory(queue)
      return { ...reply, id }
    } catch (error) {
      if (error.code !== 'ENOENT') break
    }
    await delay(Math.max(0, Math.min(200, deadline - performance.now())), undefined, { signal })
  }
  return { ok: false, id, error: unknownOutcome }
}

export async function waitForDesktop(root, { sessionId, requestId, timeoutMs }, signal) {
  parseRequest(Buffer.from(JSON.stringify({ op: 'result', sessionId, requestId })))
  const read = async (payload, remaining) => {
    if (remaining <= 0) throw Error('wait deadline reached')
    const reply = await request(root, payload, Math.min(15000, remaining), signal)
    if (!reply.ok) throw Error(reply.error)
    return reply.value
  }
  return await waitForSession(read, { sessionId, requestId, timeoutMs }, signal)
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
  const [op, ...args] = process.argv.slice(2)
  if (!operations.has(op)) throw Error(usage)
  const root = process.env.DSH_HARNESS_EXPERIMENT_ROOT
  if (!root) throw Error('Set DSH_HARNESS_EXPERIMENT_ROOT first')

  const payload = { op: op.replace('-', '_') }
  if (op === 'create') {
    const { values } = parseArgs({ args, options: {
      workspace: { type: 'string' }, 'workspace-id': { type: 'string' }, 'new-folder': { type: 'string' },
      ...modelOptions,
    } })
    const { workspace, 'workspace-id': workspaceId, 'new-folder': folder,
      provider, model, 'reasoning-effort': reasoningEffort } = values
    Object.assign(payload, { workspace, workspaceId, provider, model, reasoningEffort,
      ...(folder !== undefined && { folder, existing: false }) })
  } else if (op === 'create_parent' || op === 'models') {
    if (args.length) throw Error(usage)
  } else if (op === 'sessions' || op === 'workspaces') {
    const { values } = parseArgs({ args, options: {
      query: { type: 'string' }, limit: { type: 'string' }, offset: { type: 'string' },
      ...(op === 'sessions' && { 'workspace-id': { type: 'string' } }),
    } })
    Object.assign(payload, { op: 'list_' + op, query: values.query, workspaceId: values['workspace-id'],
      limit: integer(values.limit, 'limit'), offset: integer(values.offset, 'offset') })
  } else {
    const [sessionId, ...options] = args
    if (!sessionId) throw Error(usage)
    payload.sessionId = sessionId
    if (op === 'send' || op === 'continue') {
      const [file, steer] = options
      if (options.length > 2 || (steer !== undefined && (op !== 'send' || steer !== '--steer')) ||
        file === '' || (op === 'send' && file === undefined)) throw Error(usage)
      if (steer) payload.mode = 'steer'
      if (file !== undefined) {
        parseRequest(Buffer.from(JSON.stringify({ ...payload, text: 'x' })))
        payload.text = await readPrompt(file)
      }
    } else if (op === 'rename') {
      if (options.length !== 1) throw Error(usage)
      payload.title = options[0]
    } else if (op === 'queue') {
      const [itemId, action, file] = options
      if (!itemId || !['edit', 'remove', 'steer'].includes(action) || options.length !== (action === 'edit' ? 3 : 2)) throw Error(usage)
      Object.assign(payload, { itemId, action, ...(file !== undefined && { text: await readPrompt(file) }) })
    } else if (op === 'wait') {
      const { values } = parseArgs({ args: options, options: { 'request-id': { type: 'string' }, 'timeout-ms': { type: 'string' } } })
      const value = await waitForDesktop(root, { sessionId, requestId: values['request-id'], timeoutMs: integer(values['timeout-ms'], 'timeout-ms') })
      console.log(JSON.stringify({ ok: true, value }))
      return
    } else if (op === 'inspect' || op === 'fork') {
      const { values } = parseArgs({ args: options, options: op === 'inspect' ?
        { limit: { type: 'string' }, offset: { type: 'string' } } : { 'at-seq': { type: 'string' } } })
      Object.assign(payload, { atSeq: integer(values['at-seq'], 'at-seq'), limit: integer(values.limit, 'limit'), offset: integer(values.offset, 'offset') })
    } else if (['archive', 'unarchive', 'pin', 'unpin'].includes(op)) {
      if (options.length && !(op === 'archive' && options.length === 1 && options[0] === '--stop')) throw Error(usage)
      if (op.endsWith('archive')) Object.assign(payload, { op: 'archive', archived: op === 'archive', ...(options.length && { stopActivity: true }) })
      else Object.assign(payload, { op: 'pin', pinned: op === 'pin' })
    } else if (op === 'set-model') {
      const { values } = parseArgs({ args: options, options: modelOptions })
      const { provider, model, 'reasoning-effort': reasoningEffort } = values
      Object.assign(payload, { provider, model, reasoningEffort })
    } else if (['history', 'trace', 'result'].includes(op)) {
      const { values } = parseArgs({ args: options, options: {
        turn: { type: 'string' }, 'request-id': { type: 'string' }, ...(op !== 'result' && { offset: { type: 'string' } }),
      } })
      for (const key of ['turn', 'offset']) {
        payload[key] = integer(values[key], key)
      }
      payload.requestId = values['request-id']
    } else if (options.length) {
      throw Error(usage)
    }
  }
  const result = await request(root, payload)
  console.log(JSON.stringify(result))
  if (!result.ok) process.exitCode = 1
}

function integer(value, name) {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) throw Error('Invalid ' + name)
  return Number(value)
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
