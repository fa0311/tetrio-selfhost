#!/usr/bin/env bun
import { Hono } from 'hono'
import { resolve } from 'node:path'
import { createCompatibleApi, type OidcOptions } from '@tetrio-selfhost/compatible-api'
import { createFrontendProxy, type DownloadedClient } from '@tetrio-selfhost/frontend-proxy'
import { isValidLocalBoardOrigin } from '@tetrio-selfhost/frontend-proxy/bot-board-patch'
import {
  createRibbonServer,
  type RibbonSocketData,
  type RoomStore,
} from '@tetrio-selfhost/compatible-api/ribbon'
import { logger } from 'hono/logger'
import { readOidcOptions, withOidcEntry } from './oidc-entry'
import type { SoloStore } from '@tetrio-selfhost/compatible-api/solo'
import { openDatabase } from './database'

export { createApi } from '@tetrio-selfhost/compatible-api/api'
export {
  patchClientJavaScript,
  patchDisableDebuggerLoop,
  patchInviteLinkOrigin,
} from '@tetrio-selfhost/frontend-proxy/client'
export {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
} from '@tetrio-selfhost/compatible-api/ribbon'
export {
  inspectReplayIGEHeaders,
  inspectReplayTargetEvents,
} from '@tetrio-selfhost/compatible-api/replay-end'
export { buildMockIncomingGarbage } from '@tetrio-selfhost/compatible-api/garbage'

const help = `tetrio-selfhost (experimental; requires Bun)

  bun run web:dev [--port 3000] [--local-backend ORIGIN] [--dir .tetrio-selfhost] [--no-on-demand-assets] [--allow-origin https://tunnel-host.example]

--dir sets the data directory for the database and asset cache. --local-backend selects the loopback origin.
--allow-origin trusts an additional browser origin.
--no-on-demand-assets disables server-side fetching of missing assets. It does not
isolate the client from the network.
With a 127.0.0.1 backend, the server enables the page-global read-only board observer.
The board state can be stale or manipulated. Use local guest sessions and avoid official
accounts. The observer provides no privacy guarantees. See bun run browser:observe-board --help.
`

function args(argv: string[]) {
  const command = !argv[0] || (/^--/.test(argv[0]) && argv[0] !== '--help') ? 'serve' : argv[0]
  const firstOption = command === argv[0] ? 1 : 0
  if (!['serve', 'help', '--help', '-h'].includes(command))
    throw new Error(`Unknown command: ${command}
${help}`)
  let explicitPort: number | undefined
  let backend: URL | undefined
  let dir = '.tetrio-selfhost'
  let onDemandAssets = true
  const allowedOrigins: string[] = []
  /** Normalize a --allow-origin value to a bare http(s) origin, or throw. */
  const normalizeAllowOrigin = (raw: string | undefined): string => {
    let url: URL
    try {
      url = new URL(raw ?? '')
    } catch {
      throw new Error('--allow-origin must be an HTTP(S) origin URL')
    }
    if (
      (url.protocol !== 'http:' && url.protocol !== 'https:') ||
      url.username ||
      url.password ||
      url.pathname !== '/' ||
      url.search ||
      url.hash
    )
      throw new Error('--allow-origin must be a bare HTTP(S) origin without a path or credentials')
    return url.origin
  }
  for (let i = firstOption; i < argv.length; i++) {
    if (argv[i] === '--port') explicitPort = Number(argv[++i])
    else if (argv[i] === '--local-backend') {
      const value = argv[++i] ?? ''
      if (
        !/^http:\/\/(localhost|127\.0\.0\.1)(?::[0-9]+)?\/?$/i.test(value) ||
        !URL.canParse(value)
      )
        throw new Error('--local-backend expects an HTTP origin on localhost or 127.0.0.1')
      backend = new URL(value)
    } else if (argv[i] === '--dir') dir = argv[++i] ?? ''
    else if (argv[i] === '--no-on-demand-assets') onDemandAssets = false
    else if (argv[i] === '--allow-origin') allowedOrigins.push(normalizeAllowOrigin(argv[++i]))
    else throw new Error(`Unknown option: ${argv[i]}`)
  }
  const backendPort = backend ? Number(backend.port || '80') : undefined
  if (backendPort !== undefined && explicitPort !== undefined && backendPort !== explicitPort)
    throw new Error('--port must match the port in --local-backend')
  const port = explicitPort ?? backendPort ?? 3000
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port')
  if (!dir) throw new Error('Invalid directory')
  return {
    command,
    port,
    dir: resolve(dir),
    origin: `http://${backend?.hostname ?? '127.0.0.1'}:${port}`,
    onDemandAssets,
    allowedOrigins,
  }
}

export async function main(argv = process.argv.slice(2)) {
  const { command, port, dir, origin, onDemandAssets, allowedOrigins } = args(argv)
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(help)
    return
  }
  const oidc = readOidcOptions(process.env)
  const database = openDatabase(resolve(dir, 'selfhost.sqlite'))
  let server: ReturnType<typeof startServer>
  try {
    server = startServer(undefined, port, true, {
      hostname: process.env.TETRIO_SELFHOST_HOST,
      oidc: oidc && { ...oidc, store: database.oidc },
      localOrigin: origin,
      experimentalBotBoard: new URL(origin).hostname === '127.0.0.1',
      experimentalZenithStandardMods: true,
      onDemandAssets,
      onDemandCacheDir: resolve(dir, 'frontend-cache'),
      allowedOrigins,
      roomStore: database.rooms,
      soloStore: database.solo,
      traceRibbon: process.env.TETRIO_SELFHOST_TRACE === '1',
    })
  } catch (error) {
    database.close()
    throw error
  }
  // As PID 1 in a container the process gets no default signal action, so
  // without a handler `docker stop` waits out its timeout and kills it.
  const shutdown = () => {
    void server.stop(true).finally(() => {
      database.close()
      process.exit(0)
    })
  }
  process.once('SIGTERM', shutdown)
  process.once('SIGINT', shutdown)
  console.log(`Local experimental server: ${origin}`)
  if (allowedOrigins.length > 0)
    console.warn(`Trusted extra browser origins: ${allowedOrigins.join(', ')}`)
  console.warn(
    'Only a subset of the protocol is implemented. Never enter official TETR.IO credentials; upstream URLs may remain in the client.',
  )
}

export interface ServerOptions {
  roomStore?: RoomStore
  soloStore?: SoloStore
  hostname?: string
  oidc?: OidcOptions
  /**
   * Back-compat no-op. Custom 1v1 garbage is self-reported (cheat-able)
   * whenever game setup is on; the flag only still requires game setup.
   */
  experimentalSelfReportedAttacks?: boolean
  /**
   * Experimental opt-in read-only board observer. Requires game setup and a
   * fixed loopback listen port (port 0 is rejected when enabled). Serve-only;
   * disabled unless enabled in server options.
   */
  experimentalBotBoard?: boolean
  /**
   * Experimental local-only Quick Play NO HOLD fragment. Requires game setup.
   * Serve-only; disabled unless enabled in server options. When enabled,
   * user/me reports a fake zenith.floor 2 unlock and Quick Play cmd48 accepts
   * exactly ['nohold'] for a local practice with zenith_mods ['nohold'] and
   * display_hold false. No tower/enemy, scoring, persistence, ranks, or
   * official option proof.
   */
  experimentalZenithNohold?: boolean
  /** Experimental local-only GRAVITY practice fragment; requires game setup. */
  experimentalZenithGravity?: boolean
  /**
   * Experimental local-only standard-mods practice fragments. Requires game
   * setup. Serve-only; disabled unless enabled in server options. When
   * enabled, user/me reports a fake zenith.floor 8 unlock (otherwise-locked
   * cards like INVISIBLE may appear unlocked but stay unsupported, no
   * records/rank/progress) and Quick Play cmd48 accepts nonempty
   * descriptor-validated subsets of
   * {nohold,gravity,messy,volatile,doublehole,allspin} (max 6, any order)
   * with per-item client booleans. Local unverified client config fragments
   * only: no authoritative tower/score/result/opponent/ranking/persistence,
   * no complete/official combinations, no guarantee of client effects.
   */
  experimentalZenithStandardMods?: boolean
  localOrigin?: string
  /** Log every Ribbon command received or sent (`TETRIO_SELFHOST_TRACE=1`). */
  traceRibbon?: boolean
  /** Upstream origin for on-demand asset fetches; defaults to https://tetr.io. */
  upstream?: string
  /**
   * Extra browser origins trusted for `/api` and `/ribbon/` beyond
   * same-origin (normalized `http(s)://host[:port]` strings, no path).
   * Serve-only; disabled unless enabled in server options. Intended for
   * a public tunnel URL whose TLS terminates at the proxy, so the local
   * request origin arrives as `http` while the browser `Origin` is `https`.
   * Any other foreign origin is still rejected.
   */
  allowedOrigins?: string[]
  /** Set false to disable on-demand upstream fetches (tests, offline use). */
  onDemandAssets?: boolean
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  /** Override the on-demand fetch timeout in ms (tests only; defaults to 10_000). */
  onDemandFetchTimeoutMs?: number
  /** Directory for the persistent on-demand asset cache. Omit for memory-only. */
  onDemandCacheDir?: string
}

/**
 * Narrow advisory browser-origin decision for `/api`.
 *
 * Test hook, not a public API and not an authentication boundary. Returns true
 * when the request may proceed to the app; false means reject with a static 403.
 * Paths outside exactly `/api` or below `/api/` always proceed. Requests without
 * an `Origin` header (non-browser bots) always proceed. Otherwise the `Origin`
 * header must exactly equal the request URL origin (same-origin, any loopback
 * hostname such as `127.0.0.1` or `localhost`). Foreign origins are rejected;
 * this is not authentication, DNS-rebinding immunity for arbitrary
 * non-browsers, network isolation, or full CSRF protection.
 */
export function isApiBrowserRequestAllowed(
  pathname: string,
  requestOrigin: string,
  originHeader: string | null,
  allowedOrigins: readonly string[] = [],
): boolean {
  if (pathname !== '/api' && !pathname.startsWith('/api/')) return true
  if (originHeader === null) return true
  if (originHeader === requestOrigin) return true
  // Explicitly trusted public origins (e.g. an https tunnel URL whose TLS is
  // terminated by the proxy, so the local request origin arrives as http).
  return allowedOrigins.includes(originHeader)
}

/**
 * Same-origin decision for `/ribbon/` browser WebSocket upgrades. The upgrade
 * request URL uses a `ws(s)` scheme while the `Origin` header carries the
 * `http(s)` page origin, so hosts (hostname + port) are compared instead of
 * full origins. Absent `Origin` (non-browser bots) still proceeds. Explicitly
 * trusted `--allow-origin` entries bypass the host comparison.
 *
 * Test hook, not a public API and not an authentication boundary.
 */
export function isSameOriginWebSocketRequest(
  originHeader: string,
  requestUrl: string,
  allowedOrigins: readonly string[] = [],
): boolean {
  if (allowedOrigins.includes(originHeader)) return true
  let origin: URL
  let target: URL
  try {
    origin = new URL(originHeader)
    target = new URL(requestUrl)
  } catch {
    return false
  }
  if (origin.protocol !== 'http:' && origin.protocol !== 'https:') return false
  return origin.host === target.host
}

/** Start a server bound to loopback by default. Pass port 0 to select an available port in tests. */
export function startServer(
  client: DownloadedClient | undefined,
  port = 3000,
  experimentalGameSetup = false,
  options: ServerOptions = {},
) {
  if (options.experimentalSelfReportedAttacks && !experimentalGameSetup)
    throw new Error('experimentalSelfReportedAttacks requires experimentalGameSetup')
  if (options.experimentalBotBoard && !experimentalGameSetup)
    throw new Error('experimentalBotBoard requires experimentalGameSetup')
  if (options.experimentalZenithNohold && !experimentalGameSetup)
    throw new Error('experimentalZenithNohold requires experimentalGameSetup')
  if (options.experimentalZenithGravity && !experimentalGameSetup)
    throw new Error('experimentalZenithGravity requires experimentalGameSetup')
  if (options.experimentalZenithStandardMods && !experimentalGameSetup)
    throw new Error('experimentalZenithStandardMods requires experimentalGameSetup')
  if (experimentalGameSetup)
    console.warn(
      'Experimental custom games: 1v1 garbage and result stats are client self-reported and cheat-able.',
    )
  if (options.experimentalBotBoard) {
    // The board observer is pinned to the exact listen origin, so an
    // ephemeral port cannot be patched correctly. Reject before binding;
    // the port-0 default still works when the flag is off.
    if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
      throw new Error('experimentalBotBoard requires a fixed listen port 1..65535')
    if (!isValidLocalBoardOrigin(`http://127.0.0.1:${port}`))
      throw new Error('experimentalBotBoard requires a canonical loopback origin')
    console.warn(
      'Experimental board observer: exposes a page-global read-only board observer to any page scripts; state may be stale/manipulated; never use official accounts; no guarantee of privacy/authenticity/network isolation.',
    )
  }
  if (options.experimentalZenithNohold) {
    console.warn(
      'Experimental local-only Zenith NO HOLD fragment: fake floor 2 unlock, no scoring/tower, no official compatibility.',
    )
  }
  if (options.experimentalZenithGravity) {
    console.warn(
      'Experimental local-only Zenith GRAVITY fragment: fake floor 4 unlock, no scoring/tower, no official compatibility.',
    )
  }
  if (options.experimentalZenithStandardMods) {
    console.warn(
      'Experimental local-only Zenith standard-mods fragments: fake floor 8 unlock, unverified client config only, no scoring/tower/official compatibility.',
    )
  }
  const log = logger()
  const app = new Hono().use('*', (c, next) =>
    options.oidc && c.req.path === '/api/oidc/callback' ? next() : log(c, next),
  )
  if (options.oidc) {
    app.use('*', async (c, next) => {
      await next()
      if (
        (c.req.path === '/' || c.req.path === '/index.html') &&
        c.res.headers.get('Content-Type')?.startsWith('text/html')
      )
        c.res = withOidcEntry(c.res)
    })
  }

  const frontend = createFrontendProxy({
    ...options,
    client,
    experimentalGameSetup,
    localOrigin: options.localOrigin ?? `http://127.0.0.1:${port}`,
  })
  const api = createCompatibleApi({
    ribbonEndpoint: '/ribbon/local',
    oidc: options.oidc,
    soloStore: options.soloStore,
    publicRooms: () => ribbon.publicRooms(),
    getClientVersion: frontend.getClientVersion,
    experimentalZenithNohold: !!options.experimentalZenithNohold,
    experimentalZenithGravity: !!options.experimentalZenithGravity,
    experimentalZenithStandardMods: !!options.experimentalZenithStandardMods,
    users: [
      {
        id: '000000000000000000000001',
        username: 'LocalBot',
        role: 'bot',
        token: 'local-bot-token',
        password: 'local-bot',
      },
    ],
  })
  app.use('/api/*', api.middleware)
  app.route('/', frontend)
  const ribbon = createRibbonServer({
    roomStore: options.roomStore,
    trace: options.traceRibbon ? (line) => console.log(`ribbon ${line}`) : undefined,
    experimentalGameSetup,
    sharedQuickPlay: true,
    experimentalSelfReportedAttacks: experimentalGameSetup,
    experimentalZenithNohold: !!options.experimentalZenithNohold,
    experimentalZenithGravity: !!options.experimentalZenithGravity,
    experimentalZenithStandardMods: !!options.experimentalZenithStandardMods,
    authenticate(token) {
      const user = api.findUserByToken(token)
      return user ? { id: user.id, username: user.username, role: user.role } : null
    },
  })

  return Bun.serve<RibbonSocketData>({
    hostname: options.hostname ?? '127.0.0.1',
    port,
    fetch(req, server) {
      let pathname = ''
      let requestOrigin = ''
      try {
        const url = new URL(req.url)
        pathname = url.pathname
        requestOrigin = url.origin
      } catch {
        return new Response('Bad Request', { status: 400 })
      }
      if (pathname.startsWith('/ribbon/')) {
        // A browser must not open this insecure local mock from an unrelated site.
        // Non-browser bot clients commonly omit Origin and are still supported.
        // Same-origin (any loopback hostname) or an explicit --allow-origin
        // proceeds; other foreign origins are rejected.
        const origin = req.headers.get('origin')
        if (origin && !isSameOriginWebSocketRequest(origin, req.url, options.allowedOrigins))
          return new Response('Cross-origin WebSocket rejected', { status: 403 })
        return ribbon.upgrade(req, server)
      }
      // Narrow advisory guard for simple cross-origin browser writes (for example
      // a text/plain POST that decodes as JSON and mutates in-memory fixtures).
      // Runs before any body decode. Same-origin (any loopback hostname) or an
      // explicit --allow-origin proceeds; absent Origin still proceeds for
      // non-browser clients; this is not authentication, DNS-rebinding immunity
      // for arbitrary non-browsers, network isolation, or full CSRF protection.
      // No CORS headers or cookies are added.
      if (
        !isApiBrowserRequestAllowed(
          pathname,
          requestOrigin,
          req.headers.get('origin'),
          options.allowedOrigins,
        )
      )
        return new Response('Forbidden', { status: 403 })
      return app.fetch(req)
    },
    websocket: {
      open: ribbon.websocket.open,
      close: ribbon.websocket.close,
      message(socket, message) {
        ribbon.websocket.message(socket, message)
      },
    },
  })
}

if (import.meta.main)
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
