#!/usr/bin/env bun
import { Hono } from 'hono'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { createApi } from './api'
import {
  downloadClient,
  patchDisableDebuggerLoop,
  patchInviteLinkOrigin,
  patchQuickPlayResultFallback,
  patchSelfReportedAttackTap,
  patchSelfReportedStatsTap,
  type DownloadedClient,
} from './client'
import { isValidLocalBoardOrigin, patchLocalBoardObservation } from './bot-board-patch'
import { OBSERVE_BOARD_HELP, parseObserveBoardArgs, runObserveBoard } from './observe-board'
import { PLAY_L_HELP, parsePlayLArgs, runPlayL } from './play-l-cli'
import { PLAY_INITIAL_HELP, parsePlayInitialArgs, runPlayInitial } from './play-initial-cli'
import { BOARD_BOT_HELP, parseBoardBotArgs, runBoardBot } from './board-bot-cli'
import { createRibbonServer, type RibbonSocketData } from './ribbon'
import { parseBotArgs, runBot } from './keyboard-bot'

export { createApi } from './api'
export {
  downloadClient,
  patchClientJavaScript,
  patchDisableDebuggerLoop,
  patchInviteLinkOrigin,
} from './client'
export { createRibbonServer, decodeRibbonPacket, encodeRibbonCommand } from './ribbon'
export { inspectReplayIGEHeaders, inspectReplayTargetEvents } from './replay-end'
export { buildMockIncomingGarbage } from './garbage'

const help = `tetrio-selfhost (experimental; requires Bun)

  bun run dev download [--port 3000] [--local-backend ORIGIN] [--dir .tetrio-selfhost] [--max-resource-mib 20]
  bun run dev serve    [--port 3000] [--local-backend ORIGIN] [--dir .tetrio-selfhost] [--no-on-demand-assets] [--no-experimental-game-setup] [--experimental-self-reported-attacks] [--experimental-bot-board] [--experimental-zenith-nohold] [--experimental-zenith-gravity] [--experimental-zenith-standard-mods] [--allow-origin https://tunnel-host.example]
  bun run dev bot --debug-port PORT --target-id ID --server-port PORT --interval-ms MS --seed N [--cycles N] [--require-custom-game] [--join-room ABCD] [--wait-ms MS]
  bun run dev headless-rpc [--snapshot PATH]
  bun run dev observe-board --debug-port PORT --target-id ID --server-port PORT [--plan-l] [--plan-initial]
  bun run dev play-l --debug-port PORT --target-id ID --server-port PORT
  bun run dev play-initial --debug-port PORT --target-id ID --server-port PORT
  bun run dev bot-board --debug-port PORT --target-id ID --server-port PORT --cycles N [--interval-ms MS] [--join-room ABCD] [--wait-ms MS] [--diagnostics] [--horizontal-hold-ms N] [--accept-observed-multicell]

--no-on-demand-assets disables server-side fetching of missing assets. It does not
isolate the client from the network. --allow-origin (repeatable, serve-only) trusts
an extra browser origin for /api and /ribbon beyond same-origin, as a bare
https://host URL with no path; intended for a public tunnel URL whose TLS terminates
at the proxy (browser Origin https vs local http request origin). Other foreign
origins stay rejected. Game setup is on by default for serve;
pass --no-experimental-game-setup to restore the lobby-only mock. The explicit
--experimental-game-setup flag remains accepted for back-compat and is a no-op.
--experimental-self-reported-attacks is accepted for back-compat and is a no-op:
with game setup on, custom 1v1 garbage and result stats are client self-reported
and cheat-able.
--experimental-bot-board requires --experimental-game-setup and is serve-only: it
exposes a page-global read-only board observer to any page scripts; state may be
stale/manipulated; never use official accounts; no guarantee of
privacy/authenticity/network isolation. Never enabled through download or by default.
--experimental-zenith-nohold requires --experimental-game-setup and is serve-only:
local-only Quick Play NO HOLD practice fragment only (fake user/me zenith.floor 2,
single ['nohold'] mods path with zenith_mods ['nohold'] + display_hold false);
no tower/enemy, scoring, persistence, ranks, or official option proof.
--experimental-zenith-gravity also requires --experimental-game-setup and is
serve-only: local GRAVITY practice fragment, fake floor 4 and a single ['gravity']
mod. Other unlocked-looking cards remain unsupported; no scoring/tower/official proof.
--experimental-zenith-standard-mods also requires --experimental-game-setup and
is serve-only: local unverified client config fragments only, fake zenith.floor 8
(otherwise-locked cards like INVISIBLE may appear unlocked but stay unsupported,
no records/rank/progress). Under this flag only, Quick Play accepts nonempty
subsets of {nohold,gravity,messy,volatile,doublehole,allspin} at most once each
(max 6, any order) with per-item client booleans; no authoritative tower/score/
result/opponent/ranking/persistence, no complete/official combinations, and no
guarantee the client performs any effect. Use independently network-isolated
disposable browsers only, never official accounts.

--local-backend ORIGIN selects the loopback HTTP origin used by the client and
the server port. Use the same value with download and serve, for example
--local-backend http://localhost:4100. The default is http://127.0.0.1:PORT.
Downloads public HTML and a bounded set of same-origin scripts and assets without credentials.
The local mock server listens on 127.0.0.1 only. Do not use real credentials.
observe-board --plan-l adds an optional read-only ONLY-L-r=0 static-board
vertical-drop approximation (not movement/rotation reachability, no line-clear
simulation, no game physics or official compatibility, no automatic keys;
stale state/focus race still applies; non-L yields null, not failure).
observe-board --plan-initial adds an optional read-only estimated initial-piece plan
for the seven observed shapes j/l/s/i/t/o/z r=0 only (q/uppercase/other
type/rotation/out-of-footprint x yields null, not failure; immutable estimated
frozen result; provisional isolated one-match-per-shape 5-7s gravity-gap
associations, ~6.6s for the later z trial, row association approximate,
nonauthoritative; assumes no SRS/rotation, no lateral reachability, no line-clear
simulation, no actual scoring, no game physics; diagnostic only, no automatic
input/keys; stale state/focus race still applies; never use official services;
no network/isolation guarantees).
play-l plays exactly one observed L r=0 piece only (other pieces yield static
not-l, no keys; no rotate/other piece/fallback); keys ARE sent (at most seven
arrow down/up pairs plus one Space pair); estimation approximate/static may fail,
move confirmation timing and gravity may change the result, outcome is heuristic
only; host serve requires both --experimental-game-setup and --experimental-bot-board,
manually start/focus the local custom match; use independently network-isolated
disposable browser only, never official accounts, CDP unauthenticated, state can
race/be manipulated, no guarantee of isolation/authenticity/physics.
Run "bun run dev bot --help" for the experimental local keyboard bot.
Run "bun run dev observe-board --help" for the experimental read-only board diagnostic.
Run "bun run dev play-l --help" for the experimental single-piece L driver.
Run "bun run dev play-initial --help" for the experimental single-piece initial driver.
Run "bun run dev bot-board --help" for the experimental bounded initial loop.
bot-board --horizontal-hold-ms N is an explicitly opt-in EXPERIMENTAL hold for
horizontal Left/Right only (integer decimal 1..100; absent means the existing
immediate down/up exactly with no extra delay or output change). Weak independent
evidence only: one manual 100ms held-left trial moved one cell while a separate
immediate CLI trial timed out; not a controlled comparison or proof of cause, no
default change, no timeout fix claimed. Early repeat/DAS can move more than one
cell; the bot fails closed on unexpected x and never holds Space/Enter.
bot-board --accept-observed-multicell is a further explicit opt-in (standalone,
no value; requires --horizontal-hold-ms N, rejected otherwise before any socket)
that tolerates a freshly observed integer x strictly forward up to the planned
target within the same step deadline (same revision/guard); reverse, overshoot,
fractional, revision, invalid-read, or timeout still abort with no further
keyDown/Space and no retry. moves/movesCompleted count cells moved, so key pairs
can be fewer. No provenance/physics/clear/auth claim and no timeout fix claimed
(prior abort x/cause unknown, no browser proof).
play-initial plays exactly one observed j/l/s/i/t/o/z r=0 piece only (other types
including q/uppercase yield static unsupported-piece, no keys; no rotate/other
shape/fallback; no continuous loop, one piece only); keys ARE sent (up to eight
arrow down/up pairs plus one Space pair, failed release retried once, no automatic
repeats); estimation approximate/static may fail, per-key guarded reads apply,
snapshot and origin can race/stale, move confirmation timing and gravity may change
the result, outcome is heuristic only; host serve requires both
--experimental-game-setup and --experimental-bot-board, manually start/focus the
local custom match; heuristic provisional seven shapes observed only once each with
5-7s gravity gaps (5.2-7.2s, ~6.6s for the later z trial with uncertain association;
no actual official physics/timing/scoring/reachability/clears), T/S/L earlier
isolated one-action tests with gravity and races not full physics/line
clears/rotation/movement or scoring, Z action real-browser not yet tested; use
independently network-isolated disposable browser only, network isolation not
guaranteed, never official accounts, CDP unauthenticated, no guarantee of
isolation/authenticity/physics.
`

const botHelp = `Usage: bun run dev bot --debug-port PORT --target-id ID --server-port PORT --interval-ms MS --seed N [--cycles N] [--require-custom-game] [--join-room ABCD] [--wait-ms MS]

Launch an isolated Chrome page with local remote debugging first. With --join-room,
the bot may enter anonymously and join that custom room, then waits for the host
to start the match. Without it, join and start the game manually. The command never
starts a browser or a match. --wait-ms applies only to --join-room (default 60000).

Weak naive strategy with no board visibility and no skill claim. There is no
authoritative end detection: the custom-game UI guard used by --join-room or
--require-custom-game is a snapshot-specific heuristic and may reject valid play
or race transitions. Without it, input may continue on lobby/results screens.

Origin checks race navigation and provide no hard egress guarantee. Never use
official accounts or services; use independently network-isolated, disposable Chrome.
`

const BOT_WARNING =
  'Use only manually started, independently network-isolated disposable Chrome; never official accounts or services. Origin checks can race navigation and are not an egress guarantee. Input may continue on lobby/results screens until cycles end.'

function args(argv: string[]) {
  const command = argv[0] ?? 'help'
  let explicitPort: number | undefined
  let backend: URL | undefined
  let dir = '.tetrio-selfhost'
  let experimentalGameSetup = true
  let experimentalSelfReportedAttacks = false
  let experimentalBotBoard = false
  let experimentalZenithNohold = false
  let experimentalZenithGravity = false
  let experimentalZenithStandardMods = false
  let onDemandAssets = true
  let maxResourceMiB = 20
  let extraUrls: string | undefined
  let allowedOrigins: string[] = []
  let sawGameSetupOn = false
  let sawGameSetupOff = false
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
  for (let i = 1; i < argv.length; i++) {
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
    else if (argv[i] === '--experimental-game-setup') sawGameSetupOn = true
    else if (argv[i] === '--no-experimental-game-setup') sawGameSetupOff = true
    else if (argv[i] === '--experimental-self-reported-attacks')
      experimentalSelfReportedAttacks = true
    else if (argv[i] === '--experimental-bot-board') experimentalBotBoard = true
    else if (argv[i] === '--experimental-zenith-nohold') experimentalZenithNohold = true
    else if (argv[i] === '--experimental-zenith-gravity') experimentalZenithGravity = true
    else if (argv[i] === '--experimental-zenith-standard-mods')
      experimentalZenithStandardMods = true
    else if (argv[i] === '--no-on-demand-assets') onDemandAssets = false
    else if (argv[i] === '--max-resource-mib') maxResourceMiB = Number(argv[++i])
    else if (argv[i] === '--extra-urls') extraUrls = argv[++i]
    else if (argv[i] === '--allow-origin') allowedOrigins.push(normalizeAllowOrigin(argv[++i]))
    else throw new Error(`Unknown option: ${argv[i]}`)
  }
  if (sawGameSetupOn && sawGameSetupOff)
    throw new Error(
      'Conflicting game setup flags: --experimental-game-setup and --no-experimental-game-setup',
    )
  experimentalGameSetup = !sawGameSetupOff
  if (experimentalSelfReportedAttacks && !experimentalGameSetup)
    throw new Error('--experimental-self-reported-attacks requires --experimental-game-setup')
  if (experimentalBotBoard && !experimentalGameSetup)
    throw new Error('--experimental-bot-board requires --experimental-game-setup')
  if (experimentalZenithNohold && !experimentalGameSetup)
    throw new Error('--experimental-zenith-nohold requires --experimental-game-setup')
  if (experimentalZenithGravity && !experimentalGameSetup)
    throw new Error('--experimental-zenith-gravity requires --experimental-game-setup')
  if (experimentalZenithStandardMods && !experimentalGameSetup)
    throw new Error('--experimental-zenith-standard-mods requires --experimental-game-setup')
  if (command === 'download' && !onDemandAssets)
    throw new Error('--no-on-demand-assets only applies to serve')
  if (command === 'download' && experimentalBotBoard)
    throw new Error('--experimental-bot-board only applies to serve')
  if (command === 'download' && experimentalZenithNohold)
    throw new Error('--experimental-zenith-nohold only applies to serve')
  if (command === 'download' && experimentalZenithGravity)
    throw new Error('--experimental-zenith-gravity only applies to serve')
  if (command === 'download' && experimentalZenithStandardMods)
    throw new Error('--experimental-zenith-standard-mods only applies to serve')
  if (command === 'download' && allowedOrigins.length > 0)
    throw new Error('--allow-origin only applies to serve')
  const backendPort = backend ? Number(backend.port || '80') : undefined
  if (backendPort !== undefined && explicitPort !== undefined && backendPort !== explicitPort)
    throw new Error('--port must match the port in --local-backend')
  if (experimentalBotBoard && backend && backend.hostname !== '127.0.0.1')
    throw new Error('--experimental-bot-board requires a 127.0.0.1 backend')
  const port = explicitPort ?? backendPort ?? 3000
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid port')
  if (!dir) throw new Error('Invalid directory')
  if (!Number.isInteger(maxResourceMiB) || maxResourceMiB < 1 || maxResourceMiB > 256)
    throw new Error('Resource limit must be an integer between 1 and 256 MiB')
  return {
    command,
    port,
    dir: resolve(dir),
    origin: `http://${backend?.hostname ?? '127.0.0.1'}:${port}`,
    experimentalGameSetup,
    experimentalSelfReportedAttacks,
    experimentalBotBoard,
    experimentalZenithNohold,
    experimentalZenithGravity,
    experimentalZenithStandardMods,
    onDemandAssets,
    maxResourceMiB,
    extraUrls,
    allowedOrigins,
  }
}

export async function main(argv = process.argv.slice(2)) {
  if (argv[0] === 'headless-rpc') {
    const { runHeadlessRpcCli } = await import('./headless-rpc-cli')
    await runHeadlessRpcCli(argv.slice(1))
    return
  }
  if (argv[0] === 'bot') {
    const rest = argv.slice(1)
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h' || rest[0] === 'help')) {
      console.log(botHelp)
      return
    }
    console.error(BOT_WARNING)
    await runBot(parseBotArgs(rest))
    return
  }
  if (argv[0] === 'observe-board') {
    const rest = argv.slice(1)
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h' || rest[0] === 'help')) {
      console.log(OBSERVE_BOARD_HELP)
      return
    }
    await runObserveBoard(parseObserveBoardArgs(rest))
    return
  }
  if (argv[0] === 'play-l') {
    const rest = argv.slice(1)
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h' || rest[0] === 'help')) {
      console.log(PLAY_L_HELP)
      return
    }
    await runPlayL(parsePlayLArgs(rest))
    return
  }
  if (argv[0] === 'play-initial') {
    const rest = argv.slice(1)
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h' || rest[0] === 'help')) {
      console.log(PLAY_INITIAL_HELP)
      return
    }
    await runPlayInitial(parsePlayInitialArgs(rest))
    return
  }
  if (argv[0] === 'bot-board') {
    const rest = argv.slice(1)
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h' || rest[0] === 'help')) {
      console.log(BOARD_BOT_HELP)
      return
    }
    await runBoardBot(parseBoardBotArgs(rest))
    return
  }
  const {
    command,
    port,
    dir,
    origin,
    experimentalGameSetup,
    experimentalSelfReportedAttacks,
    experimentalBotBoard,
    experimentalZenithNohold,
    experimentalZenithGravity,
    experimentalZenithStandardMods,
    onDemandAssets,
    maxResourceMiB,
    extraUrls,
    allowedOrigins,
  } = args(argv)
  if (command === 'help' || command === '--help' || command === '-h') {
    console.log(help)
    return
  }
  const file = resolve(dir, 'client.json')
  if (command === 'download') {
    console.log('Downloading public TETR.IO HTML and JavaScript...')
    let extraResourcePaths: string[] | undefined
    if (extraUrls) {
      const raw = await readFile(resolve(extraUrls), 'utf8')
      extraResourcePaths = raw
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
    }
    const client = await downloadClient({
      localOrigin: origin,
      downloadResources: true,
      maxResourceBytes: maxResourceMiB * 1024 * 1024,
      extraResourcePaths,
    })
    await mkdir(dir, { recursive: true })
    await writeFile(file, JSON.stringify({ origin, client }))
    console.log(
      `Saved ${client.scripts.length} scripts and ${client.resources?.length ?? 0} resources to ${file}`,
    )
    for (const script of client.scripts)
      console.log(`${script.path}: ${script.replacements} URL replacements`)
    for (const warning of client.warnings) console.warn(`Warning: ${warning}`)
    return
  }
  if (command !== 'serve') throw new Error(`Unknown command: ${command}\n${help}`)
  let stored: { origin: string; client: DownloadedClient }
  try {
    stored = JSON.parse(await readFile(file, 'utf8'))
  } catch {
    throw new Error(`Cannot read ${file}; run download first`)
  }
  if (stored.origin !== origin)
    throw new Error(
      `Client was patched for ${stored.origin}; re-run download with --local-backend ${origin}`,
    )
  startServer(stored.client, port, experimentalGameSetup, {
    experimentalSelfReportedAttacks,
    experimentalBotBoard,
    experimentalZenithNohold,
    experimentalZenithGravity,
    experimentalZenithStandardMods,
    onDemandAssets,
    onDemandCacheDir: onDemandAssets ? resolve(dir, 'on-demand-assets') : undefined,
    allowedOrigins,
  })
  console.log(`Local experimental server: ${origin}`)
  if (allowedOrigins.length > 0)
    console.warn(`Trusted extra browser origins: ${allowedOrigins.join(', ')}`)
  console.log(`Local experimental server: ${origin}`)
  console.warn(
    'Only a subset of the protocol is implemented. Never enter real credentials; upstream URLs may remain in the client.',
  )
}

export interface ServerOptions {
  /**
 * Back-compat no-op. Custom 1v1 garbage is self-reported (cheat-able)
 * whenever game setup is on; the flag only still requires game setup.
 */
  experimentalSelfReportedAttacks?: boolean
  /**
   * Experimental opt-in read-only board observer. Requires game setup and a
   * fixed loopback listen port (port 0 is rejected when enabled). Serve-only;
   * never enabled through download or by default.
   */
  experimentalBotBoard?: boolean
  /**
   * Experimental local-only Quick Play NO HOLD fragment. Requires game setup.
   * Serve-only; never enabled through download or by default. When enabled,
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
   * setup. Serve-only; never enabled through download or by default. When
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
  /** Upstream origin for on-demand asset fetches; defaults to https://tetr.io. */
  upstream?: string
  /**
   * Extra browser origins trusted for `/api` and `/ribbon/` beyond
   * same-origin (normalized `http(s)://host[:port]` strings, no path).
   * Serve-only; never enabled through download or by default. Intended for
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

const ON_DEMAND_BLOCKED_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'application/javascript',
  'text/javascript',
  'application/ecmascript',
  'text/ecmascript',
  'application/x-javascript',
  'text/jscript',
])

const EXACT_ON_DEMAND_RCD_PATHNAME = '/res/bgm/zenith.rcd'
/** Exact sound descriptors already downloaded when the bootstrap atlas is requested. */
const EXACT_ON_DEMAND_RSD_PATHNAMES = new Set(['/sfx/tetrio.aac.rsd', '/sfx/tetrio.opus.rsd'])
/** Same-origin prefixes that must never be fetched via an on-demand redirect. */
const ON_DEMAND_REDIRECT_FORBIDDEN_PREFIX = /^\/(?:api|socket\.io|users|auth)(?:\/|$)/i

/** Fail-closed raw check on an on-demand `Location` value before URL resolution. */
function hasDangerousOnDemandRedirectPath(location: string): boolean {
  const withoutFragment = (location.split('#', 1)[0] ?? '').toString()
  const pathPart = (withoutFragment.split('?', 1)[0] ?? '').toString()
  if (pathPart.includes('\\')) return true
  if (pathPart.includes('%')) return true
  if (/(^|\/)\.\.(\/|$)/.test(pathPart)) return true
  if (/(^|\/)\.(\/|$)/.test(pathPart)) return true
  return false
}

/** Validate a fetched asset MIME type against its file extension (fail-closed). */
function isAllowedOnDemandMime(pathname: string, contentType: string): boolean {
  const mime = contentType.toLowerCase().split(';')[0]?.trim() ?? ''
  if (!mime) return false
  if (ON_DEMAND_BLOCKED_MIMES.has(mime)) return false
  const dot = pathname.toLowerCase().lastIndexOf('.')
  if (dot < 0) return false
  const ext = pathname.toLowerCase().slice(dot + 1)
  switch (ext) {
    // This exact public descriptor was observed during local Quick Play startup.
    case 'rcd':
      return pathname === EXACT_ON_DEMAND_RCD_PATHNAME && mime === 'application/octet-stream'
    // Exact sound descriptors observed via the bootstrap sound atlas template.
    // Real snapshots declare `application/rsd+xml` (magic 74525344, ~6-9MB).
    // No octet-stream fallback: without safe format evidence it stays rejected.
    case 'rsd':
      return EXACT_ON_DEMAND_RSD_PATHNAMES.has(pathname) && mime === 'application/rsd+xml'
    case 'png':
      return mime === 'image/png'
    case 'jpg':
    case 'jpeg':
      return mime === 'image/jpeg'
    case 'gif':
      return mime === 'image/gif'
    case 'webp':
      return mime === 'image/webp'
    case 'svg':
      return mime === 'image/svg+xml'
    case 'ico':
      return mime === 'image/x-icon' || mime === 'image/vnd.microsoft.icon'
    case 'css':
      return mime === 'text/css'
    case 'woff':
    case 'woff2':
      return (
        mime.startsWith('font/') ||
        mime === 'application/font-woff' ||
        mime === 'application/font-woff2'
      )
    case 'ttf':
    case 'otf':
    case 'fnt':
      return (
        mime.startsWith('font/') ||
        mime === 'application/font-sfnt' ||
        mime === 'application/x-font-ttf' ||
        mime === 'application/x-font-otf' ||
        mime === 'application/font-woff' ||
        mime === 'application/font-woff2'
      )
    case 'json':
      return mime === 'application/json'
    case 'webmanifest':
      return mime === 'application/manifest+json' || mime === 'application/json'
    case 'mp3':
      return mime === 'audio/mpeg' || mime === 'audio/mp3'
    case 'ogg':
    case 'oga':
      return mime === 'audio/ogg' || mime === 'video/ogg' || mime === 'application/ogg'
    case 'wav':
      return (
        mime === 'audio/wav' ||
        mime === 'audio/x-wav' ||
        mime === 'audio/wave' ||
        mime === 'audio/x-pn-wav'
      )
    case 'mp4':
      return mime === 'video/mp4' || mime === 'audio/mp4'
    case 'webm':
      return mime === 'video/webm' || mime === 'audio/webm'
    default:
      return false
  }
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

/** Start a loopback-only server. Pass port 0 to select an available port in tests. */
export function startServer(
  client: DownloadedClient,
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
  const app = new Hono()
  const bootstrap = client.scripts.find(
    (script) => new URL(script.path, 'http://localhost').pathname === '/bootstrap.js',
  )
  const version =
    bootstrap && new URL(bootstrap.path, 'http://localhost').searchParams.get('hv')?.split('.')
  const clientVersion =
    version?.length === 3 && version.every((part) => /^[a-zA-Z0-9_-]+$/.test(part))
      ? { commitId: version[0], serverCycle: version[1], buildId: version[2] }
      : undefined
  // Narrow same-snapshot heuristic for the exact Zenith music descriptor.
  // Snapshots may store it bare as `/res/bgm/zenith.rcd` while the saved
  // client requests `/res/bgm/zenith.rcd?hv=<window.HARD_VER>`. Only when
  // the stored bootstrap path is exactly `/bootstrap.js?hv=<hv>` with a
  // single safe dot-separated triple (same rules as clientVersion above)
  // is `hv` remembered. It is a same-snapshot hint only, not proof the
  // bytes equal the official upstream file (no hash check).
  let zenithRcdHv: string | undefined
  {
    const candidates = client.scripts.filter((script) => {
      try {
        return new URL(script.path, 'http://localhost').pathname === '/bootstrap.js'
      } catch {
        return false
      }
    })
    if (candidates.length === 1) {
      const stored = candidates[0]!.path
      try {
        const parsed = new URL(stored, 'http://localhost')
        const hv = parsed.searchParams.get('hv')
        if (
          parsed.pathname === '/bootstrap.js' &&
          parsed.hash === '' &&
          typeof hv === 'string' &&
          hv.length > 0 &&
          parsed.search === `?hv=${hv}` &&
          stored === `/bootstrap.js?hv=${hv}`
        ) {
          const parts = hv.split('.')
          if (parts.length === 3 && parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part)))
            zenithRcdHv = hv
        }
      } catch {
        // Leave undefined: the alias stays disabled.
      }
    }
  }
  const api = createApi({
    ribbonEndpoint: '/ribbon/local',
    publicRooms: () => ribbon.publicRooms(),
    clientVersion,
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
  app.route('/api', api)
  app.get('/', (c) => {
    c.header(
      'Content-Security-Policy',
      "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'self'",
    )
    return c.html(client.html)
  })
  const gameScripts = client.scripts.filter(
    (script) => new URL(script.path, 'http://localhost').pathname === '/js/tetrio.js',
  )
  if (experimentalGameSetup && gameScripts.length !== 1)
    console.warn('Self-reported attack patch unavailable: expected exactly one game script')
  if (options.experimentalBotBoard && gameScripts.length !== 1)
    console.warn('Local board observer patch unavailable: expected exactly one game script')
  const scripts = new Map(
    client.scripts.map((script) => {
      let source = script.source
      // Custom-room / replay invite links always point at the opened origin,
      // not upstream tetr.io. Applied to the in-memory served copy so saved
      // snapshots need no re-download; failures keep the existing source.
      if (gameScripts.includes(script)) {
        try {
          const inviteResult = patchInviteLinkOrigin(source)
          if (inviteResult.applied) source = inviteResult.code
          // Silent best-effort: unknown layouts keep the original link
          // behavior instead of warning on every non-game script.
        } catch {
          /* keep the existing served source */
        }
        // Anti-debug `debugger` trip runs every second and pauses DevTools.
        // Emptying `p` keeps the interval as a no-op; game logic is untouched.
        // In-memory served copy only; failures keep the existing source.
        try {
          const debuggerResult = patchDisableDebuggerLoop(source)
          if (debuggerResult.applied) source = debuggerResult.code
          else console.warn('Debugger-loop patch unavailable for this client')
        } catch {
          console.warn('Debugger-loop patch unavailable for this client')
        }
      }
      if (experimentalGameSetup && gameScripts.includes(script)) {
        // Both patches operate only on the in-memory served copy.
        try {
          const result = patchQuickPlayResultFallback(source)
          if (!result.applied)
            console.warn('Quick Play local results fallback unavailable for this client')
          source = result.code
        } catch {
          console.warn('Quick Play local results fallback unavailable for this client')
        }
        if (experimentalGameSetup && gameScripts.length === 1) {
          try {
            const result = patchSelfReportedAttackTap(source)
            if (result.applied) source = result.code
            else console.warn('Self-reported attack patch unavailable for this client')
          } catch {
            console.warn('Self-reported attack patch unavailable for this client')
          }
          try {
            const result = patchSelfReportedStatsTap(source)
            if (result.applied) source = result.code
            else console.warn('Self-reported stats patch unavailable for this client')
          } catch {
            console.warn('Self-reported stats patch unavailable for this client')
          }
        }
        if (options.experimentalBotBoard && gameScripts.length === 1) {
          // Applied exactly once, after the other opt-in patches, only to the
          // one matching /js/tetrio.js. Failures keep the existing served
          // source with no hook; the saved snapshot is never written.
          try {
            const boardResult = patchLocalBoardObservation(source, `http://127.0.0.1:${port}`)
            if (boardResult.applied) source = boardResult.source
            else console.warn('Local board observer patch unavailable for this client')
          } catch {
            console.warn('Local board observer patch unavailable for this client')
          }
        }
      }
      return [script.path, source] as const
    }),
  )
  const resources = new Map((client.resources ?? []).map((resource) => [resource.path, resource]))
  const upstream = new URL(options.upstream ?? 'https://tetr.io')
  const onDemand = options.onDemandAssets ?? true
  const assetFetch = options.fetch ?? fetch
  // On-demand upstream cache: snapshot misses under /res/ and /sfx/ are
  // fetched once from upstream and kept in memory. The cache is bounded by
  // entry count and total bytes (LRU eviction) because the key includes an
  // arbitrary query string.
  const ON_DEMAND_MAX_BYTES = 16 * 1024 * 1024
  const ON_DEMAND_CACHE_MAX_ENTRIES = 50
  const ON_DEMAND_CACHE_MAX_BYTES = 32 * 1024 * 1024
  const ON_DEMAND_FETCH_TIMEOUT_MS = options.onDemandFetchTimeoutMs ?? 10_000
  const ON_DEMAND_MAX_CONCURRENT = 4
  const ON_DEMAND_MAX_KEY_LENGTH = 2048
  // Document sandboxing reduces active asset risks; it is not network or OS isolation.
  const ASSET_SANDBOX_CSP = 'sandbox'
  const onDemandCache = new Map<string, { body: Uint8Array; contentType: string }>()
  let onDemandCacheBytes = 0
  // Persistent disk cache: on-demand fetches survive restarts. Files are
  // named by base64url(key), so no request input becomes a path.
  const ON_DEMAND_DISK_MAX_BYTES = 128 * 1024 * 1024
  const onDemandDiskDir = options.onDemandCacheDir
  function onDemandDiskName(key: string): string {
    return Buffer.from(key, 'utf8').toString('base64url')
  }
  function onDemandDiskLoad(): void {
    if (!onDemandDiskDir || !onDemand) return
    let names: string[]
    try {
      names = readdirSync(onDemandDiskDir)
    } catch {
      return
    }
    for (const name of names) {
      if (!name.endsWith('.meta.json')) continue
      try {
        const meta = JSON.parse(readFileSync(join(onDemandDiskDir, name), 'utf8')) as {
          key?: unknown
          contentType?: unknown
        }
        if (typeof meta.key !== 'string' || typeof meta.contentType !== 'string') continue
        if (meta.key.length > ON_DEMAND_MAX_KEY_LENGTH) continue
        if (onDemandDiskName(meta.key) !== name.slice(0, -'.meta.json'.length)) continue
        const body = new Uint8Array(
          readFileSync(join(onDemandDiskDir, `${onDemandDiskName(meta.key)}.body`)),
        )
        if (body.byteLength === 0 || body.byteLength > ON_DEMAND_MAX_BYTES) continue
        onDemandCacheSet(meta.key, { body, contentType: meta.contentType }, false)
      } catch {
        /* skip corrupt entries; refetched on demand */
      }
    }
  }
  function onDemandDiskEnforceCap(): void {
    if (!onDemandDiskDir) return
    try {
      const entries = readdirSync(onDemandDiskDir)
        .map((name) => {
          try {
            return { name, mtime: statSync(join(onDemandDiskDir, name)).mtimeMs }
          } catch {
            return null
          }
        })
        .filter((entry) => entry !== null)
        .sort((a, b) => a.mtime - b.mtime)
      let total = entries.reduce((sum, entry) => {
        try {
          return sum + statSync(join(onDemandDiskDir, entry.name)).size
        } catch {
          return sum
        }
      }, 0)
      for (const entry of entries) {
        if (total <= ON_DEMAND_DISK_MAX_BYTES) break
        // Delete body+meta pairs by stem.
        const stem = entry.name.endsWith('.meta.json')
          ? entry.name.slice(0, -'.meta.json'.length)
          : entry.name.endsWith('.body')
            ? entry.name.slice(0, -'.body'.length)
            : null
        if (stem === null) continue
        for (const suffix of ['.meta.json', '.body']) {
          try {
            const path = join(onDemandDiskDir, `${stem}${suffix}`)
            total -= statSync(path).size
            unlinkSync(path)
          } catch {
            /* already gone */
          }
        }
      }
    } catch {
      /* disk cache is best-effort */
    }
  }
  function onDemandDiskStore(key: string, value: { body: Uint8Array; contentType: string }): void {
    if (!onDemandDiskDir || !onDemand) return
    const stem = onDemandDiskName(key)
    mkdir(onDemandDiskDir, { recursive: true })
      .then(() =>
        Promise.all([
          writeFile(
            join(onDemandDiskDir, `${stem}.meta.json`),
            JSON.stringify({ key, contentType: value.contentType }),
          ),
          writeFile(join(onDemandDiskDir, `${stem}.body`), value.body),
        ]),
      )
      .then(() => {
        onDemandDiskEnforceCap()
      })
      .catch(() => {
        /* disk cache is best-effort */
      })
  }
  onDemandDiskLoad()
  const onDemandInflight = new Map<
    string,
    Promise<{ body: Uint8Array; contentType: string } | null>
  >()
  let onDemandActive = 0
  const onDemandWaiters: Array<() => void> = []
  function onDemandCacheGet(key: string) {
    const entry = onDemandCache.get(key)
    if (entry) {
      // Refresh LRU order.
      onDemandCache.delete(key)
      onDemandCache.set(key, entry)
    }
    return entry
  }
  function onDemandCacheSet(
    key: string,
    value: { body: Uint8Array; contentType: string },
    persist = true,
  ) {
    const existing = onDemandCache.get(key)
    if (existing) {
      onDemandCacheBytes -= existing.body.byteLength
      onDemandCache.delete(key)
    }
    onDemandCache.set(key, value)
    onDemandCacheBytes += value.body.byteLength
    if (persist) onDemandDiskStore(key, value)
    while (
      (onDemandCache.size > ON_DEMAND_CACHE_MAX_ENTRIES ||
        onDemandCacheBytes > ON_DEMAND_CACHE_MAX_BYTES) &&
      onDemandCache.size > 0
    ) {
      const oldest = onDemandCache.keys().next()
      if (oldest.done) break
      const evicted = onDemandCache.get(oldest.value)
      onDemandCache.delete(oldest.value)
      if (evicted) onDemandCacheBytes -= evicted.body.byteLength
    }
  }
  async function onDemandAcquire() {
    if (onDemandActive < ON_DEMAND_MAX_CONCURRENT) {
      onDemandActive++
      return
    }
    await new Promise<void>((resolve) => {
      onDemandWaiters.push(resolve)
    })
    onDemandActive++
  }
  function onDemandRelease() {
    onDemandActive--
    const next = onDemandWaiters.shift()
    if (next) next()
  }
  async function cancelReaderQuietly(
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): Promise<void> {
    // Request stream cancellation without hanging forever if the
    // underlying source never settles.
    try {
      await Promise.race([
        reader.cancel().catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 1000)),
      ])
    } catch {
      // ignore cancel errors
    }
  }
  async function readCappedBody(
    response: Response,
    signal: AbortSignal,
    timedOut: Promise<never>,
  ): Promise<Uint8Array> {
    const lengthHeader = response.headers.get('content-length')
    if (lengthHeader !== null) {
      const declared = Number(lengthHeader.trim())
      if (Number.isFinite(declared) && declared > ON_DEMAND_MAX_BYTES)
        throw new Error('content too large')
    }
    const body = response.body
    if (!body) {
      const fallback = new Uint8Array(await Promise.race([response.arrayBuffer(), timedOut]))
      if (signal.aborted) throw new Error('fetch timeout')
      if (fallback.byteLength === 0 || fallback.byteLength > ON_DEMAND_MAX_BYTES)
        throw new Error('content too large')
      return fallback
    }
    const reader = body.getReader()
    try {
      const chunks: Uint8Array[] = []
      let total = 0
      let reads = 0
      for (;;) {
        if (signal.aborted) {
          await cancelReaderQuietly(reader)
          throw new Error('fetch timeout')
        }
        let next: Awaited<ReturnType<typeof reader.read>>
        try {
          next = await Promise.race([reader.read(), timedOut])
        } catch (error) {
          // Timeout (or abort) won the race while a read was pending:
          // cancel the reader so the stream does not hang, without
          // awaiting cancellation indefinitely.
          await cancelReaderQuietly(reader)
          throw error
        }
        if (signal.aborted) {
          await cancelReaderQuietly(reader)
          throw new Error('fetch timeout')
        }
        const { done, value } = next
        if (done) break
        if (++reads > 65_536) {
          await cancelReaderQuietly(reader)
          throw new Error('too many body chunks')
        }
        if (value && value.byteLength > 0) {
          total += value.byteLength
          if (total > ON_DEMAND_MAX_BYTES) {
            await cancelReaderQuietly(reader)
            throw new Error('content too large')
          }
          chunks.push(value)
        }
      }
      if (total === 0) throw new Error('empty body')
      const out = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        out.set(chunk, offset)
        offset += chunk.byteLength
      }
      return out
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // ignore lock errors
      }
    }
  }
  /**
   * Strict public-path check for on-demand redirect targets.
   * Mirrors the direct allowlist but stays fail-closed: any `.rsd`
   * target must be exact, and an original RSD request must stay
   * within the exact RSD set. Pure and sanitized: callers log only
   * `pathname`, never query/credentials.
   */
  function isAllowedOnDemandRedirectTarget(target: URL, originalPathname: string): boolean {
    if (target.origin !== upstream.origin) return false
    if (target.username || target.password) return false
    if (!['http:', 'https:'].includes(target.protocol)) return false
    const pathname = target.pathname
    if (/%|\\/.test(pathname)) return false
    if (/(^|\/)\.\.(?:\/|$)/.test(pathname)) return false
    if (ON_DEMAND_REDIRECT_FORBIDDEN_PREFIX.test(pathname)) return false
    // Never hop to an unknown `.rsd`, even case-variant or suffixed.
    if (/\.rsd$/i.test(pathname) && !EXACT_ON_DEMAND_RSD_PATHNAMES.has(pathname)) return false
    if (
      EXACT_ON_DEMAND_RSD_PATHNAMES.has(originalPathname) &&
      !EXACT_ON_DEMAND_RSD_PATHNAMES.has(pathname)
    )
      return false
    if (pathname === EXACT_ON_DEMAND_RCD_PATHNAME) return true
    if (EXACT_ON_DEMAND_RSD_PATHNAMES.has(pathname)) return true
    if (!/^\/(?:res|sfx|user-content\/avatars)\//.test(pathname)) return false
    // Already-public admissible media extensions only (case-sensitive, no `.rsd`/`.rcd` here).
    return /\.(?:css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|fnt|json|webmanifest|mp3|ogg|wav|mp4|webm)$/.test(
      pathname,
    )
  }
  function fetchOnDemandAsset(
    key: string,
    target: string,
  ): Promise<{ body: Uint8Array; contentType: string } | null> {
    const running = onDemandInflight.get(key)
    if (running) return running
    const task = (async () => {
      await onDemandAcquire()
      const controller = new AbortController()
      let timeoutId: ReturnType<typeof setTimeout> | undefined
      const timedOut = new Promise<never>((_, reject) => {
        timeoutId = setTimeout(() => {
          controller.abort()
          reject(new Error('fetch timeout'))
        }, ON_DEMAND_FETCH_TIMEOUT_MS)
      })
      // Avoid unhandled rejection when the fetch finishes before the timeout.
      timedOut.catch(() => {})
      try {
        let current = new URL(target)
        const originalPathname = current.pathname
        const originalLogPathname = originalPathname.slice(0, 128)
        for (let redirects = 0; redirects <= 5; redirects++) {
          if (redirects > 0 && !isAllowedOnDemandRedirectTarget(current, originalPathname))
            throw new Error('rejected redirect')
          const response = await Promise.race([
            assetFetch(current.toString(), {
              redirect: 'manual',
              credentials: 'omit',
              signal: controller.signal,
            }),
            timedOut,
          ])
          if (controller.signal.aborted) throw new Error('fetch timeout')
          // A real-like fetch that followed a redirect itself surfaces it via `response.url`.
          if (response.url) {
            let seen: URL
            try {
              seen = new URL(response.url)
            } catch {
              throw new Error('rejected redirect')
            }
            if (seen.origin !== upstream.origin) throw new Error('rejected redirect')
            if (
              seen.href !== current.href &&
              !isAllowedOnDemandRedirectTarget(seen, originalPathname)
            )
              throw new Error('rejected redirect')
            // Trust the requested hop, not an untrusted body URL, for MIME/cache scope.
            if (seen.href !== current.href && seen.pathname !== current.pathname) {
              current = seen
              if (!isAllowedOnDemandRedirectTarget(current, originalPathname))
                throw new Error('rejected redirect')
            }
          }
          if ([301, 302, 303, 307, 308].includes(response.status)) {
            const location = response.headers.get('location')
            if (!location || redirects === 5) throw new Error('rejected redirect')
            if (hasDangerousOnDemandRedirectPath(location)) throw new Error('rejected redirect')
            let next: URL
            try {
              next = new URL(location, current)
            } catch {
              throw new Error('rejected redirect')
            }
            // Fail closed before the next upstream hop (no token/query in errors).
            if (!isAllowedOnDemandRedirectTarget(next, originalPathname))
              throw new Error('rejected redirect')
            current = next
            continue
          }
          if (!response.ok) return null
          // Missing content-type never accepts (no octet-stream fallback for RSD).
          const rawContentType = response.headers.get('content-type')
          if (!rawContentType) throw new Error('rejected content-type')
          const mime = rawContentType.toLowerCase().split(';')[0]?.trim() ?? ''
          if (!mime) throw new Error('rejected content-type')
          if (ON_DEMAND_BLOCKED_MIMES.has(mime)) throw new Error('rejected content-type')
          if (!isAllowedOnDemandMime(current.pathname, rawContentType))
            throw new Error('rejected content-type')
          const buffer = await readCappedBody(response, controller.signal, timedOut)
          // Exact RSD descriptors are binary with a shared `tRSD` header
          // (hex 74525344). Exact MIME alone can disguise XML/HTML, so
          // require the magic prefix and reject undersized bodies.
          if (EXACT_ON_DEMAND_RSD_PATHNAMES.has(current.pathname)) {
            if (
              buffer.byteLength < 4 ||
              buffer[0] !== 0x74 ||
              buffer[1] !== 0x52 ||
              buffer[2] !== 0x53 ||
              buffer[3] !== 0x44
            )
              throw new Error('rejected rsd body')
          }
          const entry = { body: buffer, contentType: rawContentType }
          onDemandCacheSet(key, entry)
          console.warn(`Fetched on-demand asset: ${originalLogPathname}`)
          return entry
        }
        throw new Error('rejected redirect')
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId)
        onDemandRelease()
        onDemandInflight.delete(key)
      }
    })()
    onDemandInflight.set(key, task)
    return task
  }
  const onDemandAsset =
    /^\/(?:res|sfx|user-content\/avatars)\/[A-Za-z0-9_./-]+\.(?:css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|fnt|json|webmanifest|mp3|ogg|wav|mp4|webm)(\?.*)?$/
  app.get('*', async (c) => {
    const url = new URL(c.req.url)
    // The game bundle may be requested with a cache-busting query that was not
    // present in the snapshot. Only this explicitly downloaded bundle is safe
    // to resolve by pathname; other query variants may be different resources.
    const script =
      scripts.get(url.pathname + url.search) ??
      (url.pathname === '/js/tetrio.js' ? scripts.get('/js/tetrio.js') : undefined)
    if (script !== undefined)
      return c.body(script, 200, { 'Content-Type': 'application/javascript; charset=utf-8' })
    const resource = resources.get(url.pathname + url.search)
    if (resource)
      return new Response(Uint8Array.from(Buffer.from(resource.bodyBase64, 'base64')), {
        headers: {
          'Content-Type': resource.contentType,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': ASSET_SANDBOX_CSP,
        },
      })
    // Narrow offline alias: only the exact versioned Zenith descriptor
    // request whose single `hv` query exactly equals the safely parsed
    // same-snapshot bootstrap `hv` falls back to the literal bare bytes.
    // The exact stored pathname+query resource above already won; every
    // other path, missing/duplicated/extra/noncanonical query, missing
    // bare resource, or unsafe bootstrap stays on the existing path below
    // (404 under --no-on-demand-assets, no other fetch, no query logged).
    if (
      zenithRcdHv !== undefined &&
      url.pathname === EXACT_ON_DEMAND_RCD_PATHNAME &&
      url.hash === '' &&
      url.search === `?hv=${zenithRcdHv}`
    ) {
      const bare = resources.get(EXACT_ON_DEMAND_RCD_PATHNAME)
      if (bare)
        return new Response(Uint8Array.from(Buffer.from(bare.bodyBase64, 'base64')), {
          headers: {
            'Content-Type': bare.contentType,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': ASSET_SANDBOX_CSP,
          },
        })
    }
    const key = url.pathname + url.search
    if (key.length > ON_DEMAND_MAX_KEY_LENGTH) {
      console.warn(`Missing local resource: ${url.pathname.slice(0, 128)} (key too long)`)
      return c.text('Not available in local client snapshot', 404)
    }
    const cached = onDemandCacheGet(key)
    if (cached)
      return new Response(Buffer.from(cached.body), {
        headers: {
          'Content-Type': cached.contentType,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': ASSET_SANDBOX_CSP,
        },
      })
    if (
      onDemand &&
      (onDemandAsset.test(key) ||
        url.pathname === EXACT_ON_DEMAND_RCD_PATHNAME ||
        EXACT_ON_DEMAND_RSD_PATHNAMES.has(url.pathname))
    ) {
      try {
        if (key.includes('%') || key.includes('\\')) throw new Error('rejected path')
        const rawPath = key.split('?', 1)[0] ?? ''
        if (/(^|\/)\.\.(?:\/|$)/.test(rawPath)) throw new Error('rejected path')
        if (/(^|\/)\.(?:\/|$)/.test(rawPath)) throw new Error('rejected path')
        const target = new URL(key, upstream)
        if (target.origin !== upstream.origin) throw new Error('origin mismatch')
        if (target.username || target.password) throw new Error('rejected path')
        if (!['http:', 'https:'].includes(target.protocol)) throw new Error('origin mismatch')
        if (/(^|\/)\.\.(?:\/|$)/.test(target.pathname)) throw new Error('rejected path')
        if (!/^\/(?:res|sfx|user-content\/avatars)\//.test(target.pathname))
          throw new Error('escaped asset root')
        // No arbitrary `.rsd`: only the two exact case-sensitive descriptors.
        if (/\.rsd$/i.test(target.pathname) && !EXACT_ON_DEMAND_RSD_PATHNAMES.has(target.pathname))
          throw new Error('rejected path')
        if (/\.rcd$/i.test(target.pathname) && target.pathname !== EXACT_ON_DEMAND_RCD_PATHNAME)
          throw new Error('rejected path')
        const fetched = await fetchOnDemandAsset(key, target.toString())
        if (fetched) {
          return new Response(Buffer.from(fetched.body), {
            headers: {
              'Content-Type': fetched.contentType,
              'X-Content-Type-Options': 'nosniff',
              'Content-Security-Policy': ASSET_SANDBOX_CSP,
            },
          })
        }
      } catch {
        // Upstream errors and response headers are untrusted and may contain secrets.
        console.warn(`On-demand asset failed: ${url.pathname.slice(0, 128)}`)
      }
    }
    console.warn(`Missing local resource: ${url.pathname.slice(0, 128)}`)
    return c.text('Not available in local client snapshot', 404)
  })
  const ribbon = createRibbonServer({
    experimentalGameSetup,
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
    hostname: '127.0.0.1',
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
