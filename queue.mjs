import { constants } from 'node:fs'
import { lstat, mkdtemp, open, opendir, rename, rmdir, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { checkDirectory, openDirectory, Refusal } from './paths.mjs'
import { validModelId } from './model_selection.mjs'

export const maxInputBytes = 32 * 1024
const uuid = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
const requestName = new RegExp('^(' + uuid + ')\\.request\\.json$')
const requestIdPattern = new RegExp('^' + uuid + '$')
const sessionId = new RegExp('^session-' + uuid + '$')
const operations = {
  create: ['op'],
  children: ['op'],
  models: ['op'],
  list_sessions: ['op'],
  list_workspaces: ['op'],
  create_parent: ['op'],
  set_effort: ['op', 'sessionId', 'reasoningEffort'],
  get_model: ['op', 'sessionId'],
  set_model: ['op', 'sessionId'],
  history: ['op', 'sessionId'],
  trace: ['op', 'sessionId'],
  result: ['op', 'sessionId'],
  status: ['op', 'sessionId'],
  inspect: ['op', 'sessionId'],
  queue: ['op', 'sessionId', 'itemId', 'action'],
  fork: ['op', 'sessionId'],
  archive: ['op', 'sessionId', 'archived'],
  pin: ['op', 'sessionId', 'pinned'],
  send: ['op', 'sessionId', 'text'],
  continue: ['op', 'sessionId'],
  rename: ['op', 'sessionId', 'title'],
  dismiss: ['op', 'sessionId'],
  list_notifications: ['op'],
  dismiss_notification: ['op', 'requestId'],
  cancel: ['op', 'sessionId'],
}
const optionalFields = {
  create: ['workspace', 'workspaceId', 'folder', 'existing', 'provider', 'model', 'reasoningEffort'],
  send: ['background', 'mode', 'notifyOnCompletion'],
  continue: ['text', 'notifyOnCompletion'],
  set_model: ['provider', 'model', 'reasoningEffort'],
  history: ['turn', 'requestId', 'offset'],
  trace: ['turn', 'requestId', 'offset'],
  result: ['turn', 'requestId'],
  list_sessions: ['query', 'workspaceId', 'limit', 'offset'],
  list_workspaces: ['query', 'limit', 'offset'],
  inspect: ['limit', 'offset'],
  queue: ['text'],
  fork: ['atSeq'],
  archive: ['stopActivity'],
}

export function validFolder(name) {
  return typeof name === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(name) &&
    !/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i.test(name)
}

function validWorkspaceName(name) {
  return typeof name === 'string' && name.length > 0 && name.length <= 255 && name === name.trim() &&
    name !== '.' && name !== '..' && !/[\\/:*?"<>|\x00-\x1f]/.test(name)
}

export function parseRequest(input) {
  if (input.length > maxInputBytes) throw new Refusal('request too large')
  let request
  try {
    request = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(input))
  } catch {
    throw new Refusal('invalid UTF-8 JSON')
  }
  const expected = request && typeof request.op === 'string' && Object.hasOwn(operations, request.op) && operations[request.op]
  const reading = ['history', 'trace', 'result'].includes(request?.op)
  if (reading) {
    for (const key of ['turn', 'offset']) {
      if (!Object.hasOwn(request, key)) continue
      if (!Number.isSafeInteger(request[key]) || request[key] < (key === 'turn' ? 1 : 0)) throw new Refusal('invalid trace range')
    }
    if (Object.hasOwn(request, 'requestId') &&
        (Object.hasOwn(request, 'turn') || typeof request.requestId !== 'string' ||
          !requestIdPattern.test(request.requestId))) throw new Refusal('invalid history request ID')
  }
  if (request?.op === 'create' && Object.hasOwn(request, 'folder') && !validWorkspaceName(request.folder)) throw new Refusal('invalid workspace or folder name')
  if (request?.op === 'create' && Object.hasOwn(request, 'existing') &&
      (typeof request.existing !== 'boolean' || (request.existing && !request.folder))) throw new Refusal('existing needs a folder')
  if (request?.op === 'send' && Object.hasOwn(request, 'background') && typeof request.background !== 'boolean') {
    throw new Refusal('background must be boolean')
  }
  const optional = Object.hasOwn(optionalFields, request?.op) ? optionalFields[request.op] : []
  if (!expected || Object.keys(request).some(key => !expected.includes(key) && !optional.includes(key)) || !expected.every(key => Object.hasOwn(request, key))) {
    throw new Refusal('unsupported operation or fields')
  }
  if (expected.includes('sessionId') && (typeof request.sessionId !== 'string' || !sessionId.test(request.sessionId))) {
    throw new Refusal('invalid session ID')
  }
  if (request.op === 'dismiss_notification' && (typeof request.requestId !== 'string' ||
    !requestIdPattern.test(request.requestId))) throw new Refusal('invalid notification request ID')
  if (Object.hasOwn(request, 'notifyOnCompletion') && (typeof request.notifyOnCompletion !== 'boolean' ||
    (request.notifyOnCompletion && (request.mode === 'steer' || !request.text || request.background !== undefined)))) {
    throw new Refusal('completion notifications require a queued message with text')
  }
  if (Object.hasOwn(request, 'workspace') && !validWorkspaceName(request.workspace)) throw new Refusal('invalid workspace name')
  if (Object.hasOwn(request, 'workspaceId') && !validModelId(request.workspaceId)) throw new Refusal('invalid workspace ID')
  if (request.op === 'create' && (['workspace', 'workspaceId', 'folder'].filter(key => Object.hasOwn(request, key)).length > 1 ||
      (Object.hasOwn(request, 'existing') && (request.workspace !== undefined || request.workspaceId !== undefined)))) {
    throw new Refusal('choose one workspace selector')
  }
  if (['create', 'set_model'].includes(request.op) && request.provider === undefined && typeof request.model === 'string') {
    const separator = request.model.indexOf('/')
    if (separator > 0) {
      request.provider = request.model.slice(0, separator)
      request.model = request.model.slice(separator + 1)
    }
  }
  for (const key of ['provider', 'model', 'reasoningEffort']) {
    if (Object.hasOwn(request, key) && !validModelId(request[key])) throw new Refusal('invalid ' + key)
  }
  if (Object.hasOwn(request, 'provider') !== Object.hasOwn(request, 'model')) {
    throw new Refusal('provider and model must be supplied together')
  }
  if (request.op === 'set_model' && request.model === undefined && request.reasoningEffort === undefined) {
    throw new Refusal('specify a model or a reasoning effort')
  }
  if (Object.hasOwn(request, 'query') && (typeof request.query !== 'string' || !request.query.trim() || request.query.length > 256)) {
    throw new Refusal('query must contain 1–256 characters')
  }
  for (const key of ['limit', 'offset', 'atSeq']) {
    if (!Object.hasOwn(request, key)) continue
    const value = request[key]
    if (!Number.isSafeInteger(value) || value < (key === 'limit' ? 1 : 0) || (key === 'limit' && value > 100)) {
      throw new Refusal('invalid ' + key)
    }
  }
  if (request.op === 'queue' && (!validModelId(request.itemId) || !['edit', 'remove', 'steer'].includes(request.action) ||
    (request.action === 'edit') !== Object.hasOwn(request, 'text'))) throw new Refusal('invalid queue operation')
  if (Object.hasOwn(request, 'mode') && !['queue', 'steer'].includes(request.mode)) throw new Refusal('invalid delivery mode')
  for (const key of ['archived', 'pinned', 'stopActivity']) {
    if (Object.hasOwn(request, key) && typeof request[key] !== 'boolean') throw new Refusal('invalid ' + key)
  }
  if (Object.hasOwn(request, 'title') && (typeof request.title !== 'string' || !request.title.trim())) throw new Refusal('nonempty title required')
  if (Object.hasOwn(request, 'text') && (typeof request.text !== 'string' || !request.text.trim())) {
    throw new Refusal('nonempty text required')
  }
  if (Object.hasOwn(request, 'text') && /^\//.test(request.text.trimStart())) {
    throw new Refusal('desktop slash commands are disabled')
  }
  return request
}

function isSingleFile(info) {
  return info.isFile() && info.nlink === 1n && info.ino !== 0n
}

function isSameInput(info, current) {
  return isSingleFile(current) && current.dev === info.dev && current.ino === info.ino
}

async function readRequest(path, info) {
  if (!isSameInput(info, await lstat(path, { bigint: true }))) throw new Refusal('request file changed')
  if (info.size > BigInt(maxInputBytes)) throw new Refusal('invalid request file')
  const file = await open(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    if (!isSameInput(info, await file.stat({ bigint: true }))) throw new Refusal('request file changed')
    const buffer = Buffer.alloc(maxInputBytes + 1)
    let total = 0
    while (total < buffer.length) {
      const { bytesRead } = await file.read(buffer, total, buffer.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
    }
    return parseRequest(buffer.subarray(0, total))
  } finally {
    await file.close()
  }
}

async function cleanInput(queue, processing, path, info) {
  try {
    await checkDirectory(queue)
    await checkDirectory(processing)
    // 只删除本次认领的原始文件。替换项、链接和非空目录由操作者检查。
    if (path) {
      const current = await lstat(path, { bigint: true })
      if (!isSameInput(info, current)) return
      await unlink(path)
    }
    await checkDirectory(processing)
    await rmdir(processing.directory)
  } catch {
    // 清理失败时保留现场，并继续尝试写入本次处理结果。
  }
}

export async function processOne(queue, name, execute, signal) {
  const id = requestName.exec(name)?.[1]
  if (!id) return
  const source = join(queue.directory, name)
  const claim = join(queue.directory, id + '.claimed.json')
  const temp = join(queue.directory, id + '.reply.tmp')
  const response = join(queue.directory, id + '.response.json')
  await checkDirectory(queue)
  // 永久保留 claim 标记，进程在调用结果不明时重启也不会重复投递。
  try {
    await writeFile(claim, '', { flag: 'wx', mode: 0o600 })
  } catch (error) {
    if (error.code === 'EEXIST') return
    throw error
  }
  let reply
  let processing
  let input
  let info
  let moved = false
  try {
    info = await lstat(source, { bigint: true })
    if (!isSingleFile(info)) throw new Refusal('invalid request file')
    processing = await openDirectory(await mkdtemp(join(queue.directory, id + '.input-')))
    input = join(processing.directory, id + '.input.json')
    await checkDirectory(queue)
    await checkDirectory(processing)
    await rename(source, input)
    moved = true
    const request = await readRequest(input, info)
    await checkDirectory(queue)
    signal.throwIfAborted()
    reply = { ok: true, value: await execute(request, signal, id) }
  } catch (error) {
    reply = { ok: false, error: error instanceof Refusal ? error.message : 'host operation failed or outcome unknown' }
  } finally {
    if (processing) await cleanInput(queue, processing, moved ? input : null, info)
  }
  await checkDirectory(queue)
  await writeFile(temp, JSON.stringify(reply) + '\n', { flag: 'wx', mode: 0o600 })
  await checkDirectory(queue)
  // 原子公开完整响应，调用方可能同时读取目录。
  await rename(temp, response)
}

export function startQueue(queue, execute, signal) {
  let active = false
  const timer = setInterval(async () => {
    if (active || signal.aborted) return
    active = true
    try {
      await checkDirectory(queue)
      const entries = await opendir(queue.directory)
      for await (const entry of entries) {
        if (signal.aborted) break
        if (!requestName.test(entry.name)) continue
        await processOne(queue, entry.name, execute, signal)
      }
    } catch {
      // 目录失效时停止轮询，等待用户修复目录后重启 Host。
      clearInterval(timer)
    } finally {
      active = false
    }
  }, 500)
  timer.unref()
  signal.addEventListener('abort', () => clearInterval(timer), { once: true })
}
