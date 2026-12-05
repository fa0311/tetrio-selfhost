// Shared localhost-only helpers for the mock bot examples.
//
// These examples never contact the official service. Every HTTP and
// WebSocket URL is built from 127.0.0.1 explicitly so the bot cannot be
// pointed at a remote host by accident.
export const LOOPBACK_HOST = '127.0.0.1'

export const LOCAL_BOT_USERNAME = 'LocalBot'
export const LOCAL_BOT_PASSWORD = 'local-bot'

/** Ribbon hello byte sent immediately after the socket opens. */
export const RIBBON_HELLO = new Uint8Array([25])

export function parsePort(raw: string | undefined, defaultPort = 3000): number {
  if (raw === undefined || raw === '') return defaultPort
  const port = Number(raw)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port ${JSON.stringify(raw)}: expected 1-65535`)
  }
  return port
}

export function httpOrigin(port: number): string {
  return `http://${LOOPBACK_HOST}:${port}`
}

export function wsUrl(port: number, endpoint: string): string {
  if (!endpoint.startsWith('/')) throw new Error('Invalid Ribbon endpoint')
  return `ws://${LOOPBACK_HOST}:${port}${endpoint}`
}

export function fail(message: string): never {
  console.error(message)
  process.exit(1)
}

function connectionHint(port: number): string {
  return `Is the local mock server running? Start it with: bun run web:dev --port ${port}`
}

/** Authenticate the insecure local fixture bot over loopback HTTP. */
export async function authenticateLocalBot(
  origin: string,
  port: number,
  username = LOCAL_BOT_USERNAME,
  password = LOCAL_BOT_PASSWORD,
): Promise<string> {
  let response: Response
  try {
    response = await fetch(`${origin}/api/users/authenticate`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username, password }),
    })
  } catch {
    fail(`Local authentication request failed (${origin}). ${connectionHint(port)}`)
  }
  if (!response.ok) {
    fail(`Local authentication failed: HTTP ${response.status}. ${connectionHint(port)}`)
  }
  const { token } = (await response.json()) as { token?: unknown }
  if (typeof token !== 'string' || !token) fail('Local authentication returned no token')
  return token
}

/** Discover the loopback Ribbon endpoint advertised by the mock server. */
export async function discoverRibbonEndpoint(origin: string, port: number): Promise<string> {
  let response: Response
  try {
    response = await fetch(`${origin}/api/server/ribbon`)
  } catch {
    fail(`Local Ribbon discovery request failed (${origin}). ${connectionHint(port)}`)
  }
  if (!response.ok) fail(`Local Ribbon discovery failed: HTTP ${response.status}`)
  const { endpoint } = (await response.json()) as { endpoint?: unknown }
  if (typeof endpoint !== 'string' || !endpoint.startsWith('/ribbon/')) {
    fail('Unexpected local Ribbon endpoint')
  }
  return endpoint
}

/** Open a loopback Ribbon WebSocket with binary frames. */
export function openRibbonSocket(port: number, endpoint: string): WebSocket {
  const socket = new WebSocket(wsUrl(port, endpoint))
  socket.binaryType = 'arraybuffer'
  return socket
}

/** Create a monotonically increasing Ribbon request id generator. */
export function createSequence(): () => number {
  let sequence = 0
  return () => ++sequence
}
