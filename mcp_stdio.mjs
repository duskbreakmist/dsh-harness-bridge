#!/usr/bin/env node

import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { request, waitForDesktop } from './native_client.mjs'
import { maxWaitMs } from './session_wait.mjs'

const { name, version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']
const string = { type: 'string' }
const boolean = { type: 'boolean' }
const nonnegative = { type: 'integer', minimum: 0 }
const session = { sessionId: { ...string, description: 'DSH session ID' } }
const paging = { offset: nonnegative, limit: { type: 'integer', minimum: 1, maximum: 100 } }
const model = { provider: string, model: { ...string, description: 'Model ID, or provider/model when provider is omitted' }, reasoningEffort: string }
const reading = { ...session, turn: { type: 'integer', minimum: 1 }, requestId: string }

function definition(op, name, description, properties = {}, required = []) {
  return [name, { op, spec: { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } } }]
}

const tools = new Map([
  definition('list_workspaces', 'dsh_list_workspaces', 'Find registered DSH workspaces by name, ID or path.', { ...paging, query: string }),
  definition('list_sessions', 'dsh_list_sessions', 'List DSH sessions or search their titles and saved messages.', { ...paging, query: string, workspaceId: string }),
  definition('create', 'dsh_create_session', 'Create a new desktop session. Specify one of workspace, workspaceId or folder.', {
    ...model, workspace: string, workspaceId: string, folder: string, existing: boolean,
  }),
  definition('inspect', 'dsh_get_session', 'Read live state, session model and a page of pending messages. Use itemId for queue edits.', { ...session, ...paging }, ['sessionId']),
  definition('send', 'dsh_send_message', 'Submit text. The default mode queues a new turn. Pass the returned id as requestId when waiting or reading history.', {
    ...session, text: string, mode: { type: 'string', enum: ['queue', 'steer'] },
  }, ['sessionId', 'text']),
  definition('continue', 'dsh_continue_session', 'Continue with new text, or omit text to request recovery of an interrupted generation.', { ...session, text: string }, ['sessionId']),
  definition('cancel', 'dsh_cancel_session', 'Cancel the active turn. Pending messages remain queued.', session, ['sessionId']),
  definition('wait', 'dsh_wait_session', 'Wait for idle, pending input, or a specific submitted request to finish. Timeout does not stop the session.', {
    ...session, requestId: string, timeoutMs: { type: 'integer', minimum: 1, maximum: maxWaitMs },
  }, ['sessionId']),
  definition('queue', 'dsh_manage_queue', 'Edit, remove, or steer a still-pending item found with dsh_get_session. Text is required for edit.', {
    ...session, itemId: string, action: { type: 'string', enum: ['edit', 'remove', 'steer'] }, text: string,
  }, ['sessionId', 'itemId', 'action']),
  definition('history', 'dsh_read_history', 'Read public messages and timings for a selected turn or request ID.', { ...reading, offset: nonnegative }, ['sessionId']),
  definition('trace', 'dsh_read_trace', 'Read tool timings by turn or request ID.', { ...reading, offset: nonnegative }, ['sessionId']),
  definition('result', 'dsh_get_result', 'Return the final public text and outcome for a finished turn.', reading, ['sessionId']),
  definition('models', 'dsh_list_models', 'List DSH model routes and available reasoning efforts.'),
  definition('get_model', 'dsh_get_model', 'Read the target session’s model selection.', session, ['sessionId']),
  definition('set_model', 'dsh_set_model', 'Select a model or reasoning effort for this session alone.', { ...session, ...model }, ['sessionId']),
  definition('rename', 'dsh_rename_session', 'Change a DSH session title.', { ...session, title: string }, ['sessionId', 'title']),
  definition('fork', 'dsh_fork_session', 'Fork a DSH session from a specific event sequence or the latest completed turn.', { ...session, atSeq: nonnegative }, ['sessionId']),
  definition('archive', 'dsh_archive_session', 'Archive or restore a session. Set stopActivity only to explicitly stop active work before archiving.', {
    ...session, archived: boolean, stopActivity: boolean,
  }, ['sessionId', 'archived']),
  definition('pin', 'dsh_pin_session', 'Pin or unpin a DSH session.', { ...session, pinned: boolean }, ['sessionId', 'pinned']),
])

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateArguments(args, schema) {
  if (!isObject(args)) throw Error('arguments must be an object')
  for (const key of schema.required) {
    if (!Object.hasOwn(args, key)) throw Error('missing argument: ' + key)
  }
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key)) throw Error('unknown argument: ' + key)
    const spec = schema.properties[key]
    if (spec.type === 'integer' ? !Number.isSafeInteger(value) || value < spec.minimum || value > spec.maximum :
      typeof value !== spec.type || (spec.enum && !spec.enum.includes(value))) throw Error('invalid argument: ' + key)
  }
}

function output(value) {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError: !value.ok }
}

function send(message) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n')
}

function rpcError(id, code, message) {
  send({ id, error: { code, message } })
}

let negotiation = 'new'
const active = new Map()
const input = createInterface({ input: process.stdin, crlfDelay: Infinity })

async function handle(line) {
  let message
  try {
    if (Buffer.byteLength(line) > 128 * 1024) throw Error()
    message = JSON.parse(line)
  } catch {
    return rpcError(null, -32700, 'Invalid JSON message')
  }
  const id = message?.id
  if (!isObject(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
    (id !== undefined && !(typeof id === 'string' || (typeof id === 'number' && Number.isSafeInteger(id))))) {
    return rpcError(null, -32600, 'Invalid request')
  }
  const { method, params } = message
  if (id === undefined) {
    if (method === 'notifications/initialized' && negotiation === 'initializing') negotiation = 'ready'
    if (method === 'notifications/cancelled') active.get(params?.requestId)?.abort()
    return
  }
  if (method === 'ping') return send({ id, result: {} })
  if (method === 'initialize') {
    if (negotiation !== 'new' || typeof params?.protocolVersion !== 'string') return rpcError(id, -32602, 'Invalid initialization')
    negotiation = 'initializing'
    return send({ id, result: { protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
      serverInfo: { name, version }, capabilities: { tools: {} } } })
  }
  if (negotiation !== 'ready') return rpcError(id, -32002, 'Initialize first')
  if (method === 'tools/list') {
    if (params?.cursor !== undefined) return rpcError(id, -32602, 'Unknown tools cursor')
    return send({ id, result: { tools: [...tools.values()].map(tool => tool.spec) } })
  }
  if (method !== 'tools/call') return rpcError(id, -32601, 'Method not found')

  const tool = tools.get(params?.name)
  if (!tool) return rpcError(id, -32602, 'Unknown tool')
  if (active.has(id)) return rpcError(id, -32600, 'Duplicate request ID')
  const controller = new AbortController()
  active.set(id, controller)
  try {
    const args = params.arguments === undefined ? {} : params.arguments
    validateArguments(args, tool.spec.inputSchema)
    const root = process.env.DSH_HARNESS_EXPERIMENT_ROOT
    if (!root) throw Error('Set DSH_HARNESS_EXPERIMENT_ROOT to the DSH Desktop queue root')
    const reply = tool.op === 'wait' ? { ok: true, value: await waitForDesktop(root, args, controller.signal) } :
      await request(root, { ...args, op: tool.op }, undefined, controller.signal)
    if (!controller.signal.aborted) send({ id, result: output(reply) })
  } catch (error) {
    if (!controller.signal.aborted) send({ id, result: output({ ok: false, error: error.message }) })
  } finally {
    active.delete(id)
  }
}

input.on('line', line => { void handle(line) })
input.on('close', () => { for (const request of active.values()) request.abort() })
