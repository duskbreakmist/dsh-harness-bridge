import { setTimeout as delay } from 'node:timers/promises'

export const maxWaitMs = 120000
const terminal = new Set(['completed', 'cancelled', 'failed', 'no_text', 'too_large'])

// Each read is short. Waiting must leave the queue free to admit a cancel or edit.
export async function waitForSession(read, { sessionId, requestId, timeoutMs = 30000 }, signal) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > maxWaitMs) {
    throw Error('timeoutMs must be an integer from 1 to ' + maxWaitMs)
  }
  const deadline = performance.now() + timeoutMs
  let state, result, resultCursor
  for (;;) {
    signal?.throwIfAborted()
    const remaining = deadline - performance.now()
    if (remaining <= 0) return { reason: 'timeout', state, result }
    try {
      state = await read({ op: 'status', sessionId }, remaining)
      const idle = !state.running && !state.queued
      if ((requestId !== undefined || idle) && (!result || resultCursor !== state.cursor)) {
        result = await read({ op: 'result', sessionId, requestId }, deadline - performance.now())
        resultCursor = state.cursor
      }
      if (requestId !== undefined && terminal.has(result?.status)) return { reason: 'settled', state, result }
      if (state.pendingInput > 0) return { reason: 'input_required', state, result }
      if (requestId === undefined && idle) return { reason: 'idle', state, result }
    } catch (error) {
      signal?.throwIfAborted()
      if (performance.now() >= deadline) return { reason: 'timeout', state, result }
      throw error
    }
    await delay(Math.max(0, Math.min(600, deadline - performance.now())), undefined, { signal })
  }
}
