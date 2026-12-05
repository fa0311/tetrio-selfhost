/**
 * play-l-cli.ts — EXPERIMENTAL explicitly user-invoked local single-piece L driver CLI.
 *
 * Narrow scope: `bun run browser:play-l --debug-port PORT --target-id ID --server-port PORT`
 * attaches to an already-existing manually started and manually focused local
 * page, plays exactly ONE already-falling lowercase `type='l'` with `r=0`
 * via `playOneObservedL(cdp, serverPort)`, prints sanitized JSON, and always
 * closes the CDP connection in `finally`. No other piece, rotation, or
 * fallback is attempted: any non-L shape, non-zero rotation, out-of-range x,
 * or unavailable/static plan throws a static `PlayLStaticError` with zero keys
 * sent; there is deliberately NO rotate, NO other piece, and NO fallback.
 *
 * Keys ARE sent by design (unlike observe-board): at most seven arrow
 * down/up pairs (`ArrowLeft`/`ArrowRight`) plus exactly one `Space` down/up
 * pair (at most 16 key events) through `Input.dispatchKeyEvent`. The plan is
 * an estimation approximate/static-board vertical-drop approximation only
 * (not movement/rotation reachability, no line-clear simulation, no game
 * physics, no official compatibility) and may fail; move confirmation timing
 * and gravity may change the result, so the printed `outcome` is heuristic
 * only: `placed` describes the observed `piecesPlaced` count only (not
 * authenticated), `sent-unconfirmed` never retries, and `aborted` is surfaced
 * as nonzero (not success).
 *
 * Transport: `connectLocalCdp({ port: debugPort, targetId })` opens exactly
 * one loopback WebSocket (`ws://127.0.0.1:<port>/devtools/page/<targetId>`);
 * no caller-supplied URLs are accepted. `playOneObservedL` requires the
 * already-connected CDP (it never opens a connection itself) and this module
 * always closes it (close is best-effort and idempotent). No fetch, no
 * navigation, no scoring, and no autonomous bot loop is performed here.
 *
 * Isolation: use only a manually started, independently network-isolated,
 * disposable local browser; never official accounts or services. CDP is
 * unauthenticated; page state can race/be manipulated (stale snapshots,
 * focus race, TOCTOU / cross-CDP races). There is no guarantee of
 * isolation/authenticity/physics. The host must first serve with BOTH
 * the default settings on 127.0.0.1, and the human
 * must manually start and manually focus the local custom match page.
 *
 * Output is sanitized JSON only: the exact `playOneObservedL` result
 * (`outcome` plus `moves`/`targetX`/`startX`, or `reason`/`movesCompleted`/
 * `targetX`/`startX`). No raw board, targetId, URLs, username, or credentials
 * are printed. Static failures print a static sanitized reason (union
 * whitelist only) and rethrow the static error (nonzero exit). Unexpected
 * CDP/dispatch errors print a generic `play-l failed` without raw content and
 * throw a generic error (nonzero exit). `aborted` results are logged as JSON
 * then surfaced as a generic nonzero error (not success); `sent-unconfirmed`
 * logs JSON plus an explicit heuristic warning and exits zero without retry.
 *
 * No globals or side effects at import: this module only defines pure
 * helpers and the async runner. No bot is called by default and no game
 * operations run on import.
 */

import { connectLocalCdp } from './local-cdp'
import { type PlayLStaticReason, PlayLStaticError, playOneObservedL } from './bot-play-l'

/** Validated play-l CLI options (ports are 1..65535, target id is CDP-safe). */
export interface PlayLCLIOptions {
  debugPort: number
  targetId: string
  serverPort: number
}

export const PLAY_L_HELP = `Usage: bun run browser:play-l --debug-port PORT --target-id ID --server-port PORT

Experimental local single-piece L driver (explicitly user-invoked only).
Host with serve on 127.0.0.1.
and the human must manually start and manually focus the local custom match page.
Attaches to the existing page only via already-connected local CDP, plays exactly
ONE falling L r0 piece, prints sanitized JSON, and always closes the connection.

Exactly ONE falling L r0 only: unsupported pieces, rotations, or positions return
a static error (for example not-l), and no keys are sent. No rotate, no other
piece, no fallback, no gameplay engine, no autonomous bot loop.

Keys ARE sent: at most seven arrow down/up pairs (ArrowLeft/ArrowRight) plus
one Space down/up pair. If a release fails it may be retried once before stopping.
The plan is estimation approximate/static and may fail: static-board vertical-drop
approximation only, not movement/rotation reachability, with no line-clear simulation,
no game physics or official compatibility. Move confirmation timing and gravity may
change the result; output outcome is heuristic only (placed describes the observed
piecesPlaced count only, not authenticated; sent-unconfirmed never retries and exits
zero with an explicit warning; aborted is surfaced as nonzero, not success).

Use independently network-isolated disposable browser only; never official accounts
or services. CDP is unauthenticated; state can race/be manipulated (stale snapshots,
focus race, TOCTOU/cross-CDP races). No guarantee of isolation/authenticity/physics.
State may be stale or manipulated. Run "bun run browser:play-l --help" for this message.
`

const TARGET_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

const STATIC_REASONS: ReadonlySet<string> = new Set<string>([
  'bad-cdp',
  'bad-port',
  'bad-options',
  'unavailable-snapshot',
  'not-l',
  'bad-rotation',
  'bad-x',
  'no-plan',
  'invalid-plan',
])

function parsePortFlag(name: string, raw: string | undefined): number {
  if (raw === undefined) throw new TypeError('required argument missing')
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new TypeError(`invalid ${name}`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || value > 65535) {
    throw new RangeError(`invalid ${name}`)
  }
  return value
}

/**
 * Parse `play-l` CLI args. Requires exactly the three unique flags
 * `--debug-port`, `--target-id`, `--server-port` (each exactly once, no
 * extras, no values starting with `--`). Ports are canonical integers
 * `1..65535`; target id matches the observe-board regex. Rejects before any
 * socket is opened and never includes raw values in errors.
 */
export function parsePlayLArgs(args: string[]): PlayLCLIOptions {
  const names = ['debug-port', 'target-id', 'server-port'] as const
  const values = new Map<string, string>()
  for (let i = 0; i < args.length;) {
    const flag = args[i]
    const value = args[i + 1]
    if (
      flag === undefined ||
      !flag.startsWith('--') ||
      !(names as readonly string[]).includes(flag.slice(2)) ||
      value === undefined ||
      value.startsWith('--') ||
      values.has(flag.slice(2))
    ) {
      throw new TypeError('invalid arguments')
    }
    values.set(flag.slice(2), value)
    i += 2
  }
  for (const name of names) {
    if (!values.has(name)) throw new TypeError('required argument missing')
  }
  const debugPort = parsePortFlag('debug-port', values.get('debug-port'))
  const serverPort = parsePortFlag('server-port', values.get('server-port'))
  const targetId = values.get('target-id')!
  if (!TARGET_ID_RE.test(targetId)) throw new TypeError('invalid target-id')
  return { debugPort, targetId, serverPort }
}

export interface PlayLCLIDeps {
  connect?: typeof connectLocalCdp
  play?: typeof playOneObservedL
  log?: (message: string) => void
  error?: (message: string) => void
}

function isPlayLCLIOptions(value: unknown): value is PlayLCLIOptions {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  if (Object.keys(record).length !== 3) return false
  return (
    Number.isSafeInteger(record['debugPort']) &&
    (record['debugPort'] as number) >= 1 &&
    (record['debugPort'] as number) <= 65535 &&
    typeof record['targetId'] === 'string' &&
    TARGET_ID_RE.test(record['targetId'] as string) &&
    Number.isSafeInteger(record['serverPort']) &&
    (record['serverPort'] as number) >= 1 &&
    (record['serverPort'] as number) <= 65535
  )
}

function sanitizedStaticReason(reason: unknown): PlayLStaticReason | undefined {
  if (typeof reason !== 'string') return undefined
  if (!STATIC_REASONS.has(reason)) return undefined
  return reason as PlayLStaticReason
}

/**
 * Connect, play exactly one observed L, print sanitized JSON, always close.
 *
 * Opens exactly one loopback CDP connection, awaits `playOneObservedL` with
 * the already-connected CDP (never opens its own socket), prints only the
 * result JSON (no raw board/ids/URLs/credentials), and always closes in
 * `finally` (best-effort). Static `PlayLStaticError`s print the whitelisted
 * reason and rethrow (nonzero exit, zero keys were sent). Any other CDP or
 * dispatch failure prints generic `play-l failed` and throws a generic error
 * without raw content. An `aborted` outcome is logged as JSON then surfaced
 * as a generic nonzero error; `sent-unconfirmed` logs JSON plus an explicit
 * heuristic warning and exits zero without retry; `placed` logs JSON only
 * (observed count, not authenticated).
 */
export async function runPlayL(options: PlayLCLIOptions, deps: PlayLCLIDeps = {}): Promise<void> {
  if (!isPlayLCLIOptions(options)) throw new TypeError('invalid arguments')
  const connect = deps.connect ?? connectLocalCdp
  const play = deps.play ?? playOneObservedL
  const log = deps.log ?? console.log
  const err = deps.error ?? console.error
  let cdp: Awaited<ReturnType<typeof connectLocalCdp>>
  try {
    cdp = await connect({ port: options.debugPort, targetId: options.targetId })
  } catch {
    err('play-l failed')
    throw new Error('play-l failed')
  }
  try {
    let result: Awaited<ReturnType<typeof playOneObservedL>>
    try {
      result = await play(cdp, options.serverPort)
    } catch (error) {
      if (error instanceof PlayLStaticError) {
        const reason = sanitizedStaticReason((error as PlayLStaticError).reason)
        err(`play-l: ${reason ?? 'static-error'}`)
        if (reason) throw new PlayLStaticError(reason, `play-l: ${reason}`)
        throw new Error('play-l: static-error')
      }
      err('play-l failed')
      throw new Error('play-l failed')
    }
    log(JSON.stringify(result))
    if (result.outcome === 'aborted') {
      err('play-l: aborted (heuristic only, not success)')
      throw new Error('play-l: aborted')
    }
    if (result.outcome === 'sent-unconfirmed') {
      err('play-l: sent-unconfirmed (heuristic only, never retries)')
    }
  } finally {
    try {
      cdp.close()
    } catch {
      // Close is best-effort and idempotent; never mask the play outcome.
    }
  }
}
