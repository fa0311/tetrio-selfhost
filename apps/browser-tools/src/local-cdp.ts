/**
 * Minimal local-only Chrome DevTools Protocol (CDP) transport.
 *
 * Transport only: opens a single WebSocket to a pre-existing Chrome page
 * target on the exact loopback interface and routes CDP command
 * request/response pairs. It does not spawn processes, discover targets,
 * provide gameplay, or offer browser containment.
 *
 * Local-only: the URL is always constructed internally as
 * `ws://127.0.0.1:<port>/devtools/page/<targetId>`. No caller-supplied
 * URLs, hostnames, IPv6 literals, credentials, or extra network paths
 * are accepted.
 */

export interface ConnectLocalCdpOptions {
  /** TCP port of the local DevTools endpoint (1..65535). */
  port: number
  /** Pre-existing page target id, `[A-Za-z0-9_-]{1,128}`. */
  targetId: string
  /** Per-command and connect timeout in ms. Default 3000, bounds 50..30000. */
  timeoutMs?: number
  /** Max inbound message length. Default 1MiB, bounds 1KiB..4MiB. */
  maxMessageBytes?: number
}

export interface LocalCdpConnection {
  /** Send one CDP command; resolves with `result`, rejects on CDP `error`. */
  send(method: string, params?: Record<string, unknown>): Promise<unknown>
  /** Idempotent close: rejects pending commands and closes the socket. */
  close(): void
}

const DEFAULT_TIMEOUT_MS = 3000
const MIN_TIMEOUT_MS = 50
const MAX_TIMEOUT_MS = 30_000
const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024
const MIN_MAX_MESSAGE_BYTES = 1024
const MAX_MAX_MESSAGE_BYTES = 4 * 1024 * 1024
const MAX_PENDING = 32
const TARGET_ID_RE = /^[A-Za-z0-9_-]{1,128}$/
const METHOD_RE = /^[A-Za-z0-9._-]{1,128}$/

interface PendingEntry {
  resolve: (value: unknown) => void
  reject: (reason: Error) => void
  timer: ReturnType<typeof setTimeout>
}

function describeError(value: unknown): string {
  if (value !== null && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    const parts: string[] = []
    if (typeof rec['message'] === 'string' && rec['message'].length > 0) {
      parts.push(rec['message'].slice(0, 200))
    }
    if (typeof rec['code'] === 'number' && Number.isSafeInteger(rec['code'])) {
      parts.push(`code ${rec['code']}`)
    }
    if (parts.length > 0) return parts.join(' ')
  }
  return 'CDP error response'
}

/**
 * Connect to a pre-existing local page target. No process is spawned and
 * no target discovery is performed; exactly one loopback WebSocket is opened.
 */
export async function connectLocalCdp(
  options: ConnectLocalCdpOptions,
): Promise<LocalCdpConnection> {
  if (options === null || typeof options !== 'object' || Array.isArray(options)) {
    throw new TypeError('options must be an object')
  }
  const { port, targetId } = options
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxMessageBytes = options.maxMessageBytes ?? DEFAULT_MAX_MESSAGE_BYTES

  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new RangeError('port must be a safe integer between 1 and 65535')
  }
  if (typeof targetId !== 'string' || !TARGET_ID_RE.test(targetId)) {
    throw new TypeError('targetId must match /^[A-Za-z0-9_-]{1,128}$/')
  }
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < MIN_TIMEOUT_MS ||
    timeoutMs > MAX_TIMEOUT_MS
  ) {
    throw new RangeError(
      `timeoutMs must be a safe integer between ${MIN_TIMEOUT_MS} and ${MAX_TIMEOUT_MS}`,
    )
  }
  if (
    !Number.isSafeInteger(maxMessageBytes) ||
    maxMessageBytes < MIN_MAX_MESSAGE_BYTES ||
    maxMessageBytes > MAX_MAX_MESSAGE_BYTES
  ) {
    throw new RangeError(
      `maxMessageBytes must be a safe integer between ${MIN_MAX_MESSAGE_BYTES} and ${MAX_MAX_MESSAGE_BYTES}`,
    )
  }

  // Exact loopback only. targetId is restricted to [A-Za-z0-9_-] so no
  // encoding, traversal, credential, IPv6, or hostname injection is possible.
  const url = `ws://127.0.0.1:${port}/devtools/page/${targetId}`

  const ws = new globalThis.WebSocket(url)
  const pending = new Map<number, PendingEntry>()
  let nextId = 1
  let closed = false
  let settled = false

  const clearPending = (reason: Error): void => {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer)
      entry.reject(reason)
    }
    pending.clear()
  }

  const closeSocket = (): void => {
    try {
      if (
        ws.readyState === globalThis.WebSocket.OPEN ||
        ws.readyState === globalThis.WebSocket.CONNECTING
      ) {
        ws.close()
      }
    } catch {
      // Ignore: close is best-effort and must stay idempotent.
    }
  }

  const failClosed = (reason: Error): void => {
    if (closed) return
    closed = true
    clearPending(reason)
    detach()
    closeSocket()
  }

  const detach = (): void => {
    ws.onopen = null
    ws.onmessage = null
    ws.onerror = null
    ws.onclose = null
  }

  // Wait for the socket to open (bounded by timeoutMs).
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      detach()
      closeSocket()
      reject(new Error(`local CDP connect timed out after ${timeoutMs}ms`))
    }, timeoutMs)

    ws.onopen = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      ws.onopen = null
      resolve()
    }
    ws.onerror = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      detach()
      closeSocket()
      reject(new Error('local CDP WebSocket failed to connect'))
    }
    ws.onclose = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      detach()
      reject(new Error('local CDP WebSocket closed before connect'))
    }
  })

  const allocId = (): number => {
    // Increment with a safe-int cap; wrap past MAX_SAFE_INTEGER while
    // skipping ids that are still pending (at most MAX_PENDING of them).
    for (let attempts = 0; attempts <= MAX_PENDING + 1; attempts += 1) {
      if (!Number.isSafeInteger(nextId) || nextId < 1) nextId = 1
      const candidate = nextId
      nextId = nextId >= Number.MAX_SAFE_INTEGER ? 1 : nextId + 1
      if (!pending.has(candidate)) return candidate
    }
    throw new Error('local CDP request id space exhausted')
  }

  ws.onmessage = (event: MessageEvent) => {
    if (closed) return
    const raw: unknown = (event as MessageEvent<string>).data
    if (typeof raw !== 'string') {
      failClosed(new Error('local CDP received non-text frame'))
      return
    }
    if (raw.length > maxMessageBytes || Buffer.byteLength(raw, 'utf8') > maxMessageBytes) {
      failClosed(new Error('local CDP response exceeds maxMessageBytes'))
      return
    }
    // Parse input is bounded by maxMessageBytes (<= 4MiB) by the check above.
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      failClosed(new Error('local CDP received malformed message'))
      return
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      failClosed(new Error('local CDP received malformed message'))
      return
    }
    const record = parsed as Record<string, unknown>
    if (typeof record['id'] === 'number') {
      const id = record['id']
      if (!Number.isSafeInteger(id)) {
        failClosed(new Error('local CDP received malformed message'))
        return
      }
      const entry = pending.get(id)
      if (entry === undefined) {
        // Unknown/stale id: ignore so spoofed or late ids cannot disturb routing.
        return
      }
      pending.delete(id)
      clearTimeout(entry.timer)
      if (record['error'] !== undefined) {
        entry.reject(new Error(describeError(record['error'])))
        return
      }
      if (!('result' in record)) {
        const error = new Error('local CDP response missing result')
        entry.reject(error)
        failClosed(error)
        return
      }
      entry.resolve(record['result'])
      return
    }
    if (typeof record['method'] === 'string') {
      // Unrelated CDP event (no id): ignore.
      return
    }
    failClosed(new Error('local CDP received malformed message'))
  }

  ws.onerror = () => {
    failClosed(new Error('local CDP WebSocket error'))
  }

  ws.onclose = () => {
    failClosed(new Error('local CDP WebSocket closed'))
  }

  const send = (method: string, params?: Record<string, unknown>): Promise<unknown> => {
    if (typeof method !== 'string' || !METHOD_RE.test(method)) {
      return Promise.reject(new TypeError('method must match /^[A-Za-z0-9._-]{1,128}$/'))
    }
    if (
      params !== undefined &&
      (params === null || typeof params !== 'object' || Array.isArray(params))
    ) {
      return Promise.reject(new TypeError('params must be an object when provided'))
    }
    if (closed) {
      return Promise.reject(new Error('local CDP connection is closed'))
    }
    if (pending.size >= MAX_PENDING) {
      return Promise.reject(new Error(`local CDP allows at most ${MAX_PENDING} pending commands`))
    }
    let id: number
    try {
      id = allocId()
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error('local CDP request id space exhausted'),
      )
    }
    let text: string
    try {
      text =
        params === undefined
          ? JSON.stringify({ id, method })
          : JSON.stringify({ id, method, params })
    } catch {
      return Promise.reject(new TypeError('params must be JSON-serializable'))
    }
    if (text.length > maxMessageBytes || Buffer.byteLength(text, 'utf8') > maxMessageBytes) {
      return Promise.reject(new RangeError('local CDP request exceeds maxMessageBytes'))
    }
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (pending.delete(id)) {
          reject(new Error(`local CDP command ${method} timed out after ${timeoutMs}ms`))
        }
      }, timeoutMs)
      pending.set(id, { resolve, reject, timer })
      try {
        ws.send(text)
      } catch (error) {
        const entry = pending.get(id)
        if (entry !== undefined) {
          pending.delete(id)
          clearTimeout(entry.timer)
        }
        reject(error instanceof Error ? error : new Error('local CDP send failed'))
      }
    })
  }

  const close = (): void => {
    failClosed(new Error('local CDP connection closed'))
  }

  return { send, close }
}
