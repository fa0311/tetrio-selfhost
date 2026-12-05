/**
 * play-initial-cli.ts — EXPERIMENTAL explicitly user-invoked local single-piece initial driver CLI.
 *
 * Narrow scope: `bun run browser:play-initial --debug-port PORT --target-id ID --server-port PORT`
 * attaches to an already-existing manually started and manually focused local
 * page, plays exactly ONE already-falling lowercase `type` in `j/l/s/i/t/o/z`
 * with `r=0` via `playOneObservedInitial(cdp, serverPort)`, prints sanitized
 * JSON, and always closes the CDP connection in `finally`. Only the seven
 * once-observed shapes are handled in their shape-specific ranges
 * (`i` 1..7, `o` 0..8, `j/l/s/t/z` 1..8); any other type including `q`,
 * uppercase, rotation `r!=0`, or out-of-range `x` throws a static error with
 * zero keys sent (`q` yields `unsupported-piece` before any key). There is
 * deliberately NO other shape, NO rotation, NO fallback, NO gameplay engine,
 * NO continuous loop, and NO automatic repeats: one piece only.
 *
 * Keys ARE sent by design (unlike observe-board): at most eight arrow
 * down/up pairs (`ArrowLeft`/`ArrowRight`) plus exactly one `Space` down/up
 * pair through `Input.dispatchKeyEvent`. A failed key release is retried once
 * before stopping; no automatic repeats and no input after the hard drop. The
 * plan is an estimation approximate/static-board vertical-drop approximation
 * only (not movement/rotation reachability, no line-clear simulation, no game
 * physics, no official compatibility) and may fail; per-key guarded reads,
 * move confirmation timing and gravity may change the result, so the printed
 * `outcome` is heuristic only: `placed` describes the observed `piecesPlaced`
 * count only (not authenticated), `sent-unconfirmed` never retries, and
 * `aborted` is surfaced as nonzero (not success). Snapshot and origin checks
 * can race or go stale (TOCTOU / cross-CDP races, focus race).
 *
 * Transport: `connectLocalCdp({ port: debugPort, targetId })` opens exactly
 * one loopback WebSocket (`ws://127.0.0.1:<port>/devtools/page/<targetId>`);
 * no caller-supplied URLs are accepted. `playOneObservedInitial` requires the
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
 * must manually start and manually focus the local custom match page. The
 * seven r=0 footprints are heuristic provisional observations only: observed
 * only once each with 5-7s gravity gaps (5.2-7.2s in the source snapshots;
 * ~6.6s for the later z trial: ONE isolated two-browser z/r0/x4 reading, one
 * manual Space, count+1, exactly 4 new z cells/no clear, uncertain
 * association); no actual official physics/timing/scoring/reachability/
 * clears. T/S/L had earlier isolated one-action tests with gravity and races,
 * not full physics, line clears, rotation, movement, or scoring. Z action
 * real-browser is not yet tested (no claim). Network isolation is not
 * guaranteed.
 *
 * Output is sanitized JSON only: the exact `playOneObservedInitial` result
 * (`outcome` plus `moves`/`targetX`/`startX`, or `reason`/`movesCompleted`/
 * `targetX`/`startX`). No raw board, targetId, URLs, username, or credentials
 * are printed. Static failures print a static sanitized reason (union
 * whitelist only, including `unsupported-piece`) and rethrow the static error
 * (nonzero exit). Unexpected CDP/dispatch errors print a generic
 * `play-initial failed` without raw content and throw a generic error
 * (nonzero exit). `aborted` results are logged as JSON then surfaced as a
 * generic nonzero error (not success); `sent-unconfirmed` logs JSON plus an
 * explicit heuristic warning and exits zero without retry.
 *
 * No globals or side effects at import: this module only defines pure
 * helpers and the async runner. No bot is called by default and no game
 * operations run on import.
 */

import { connectLocalCdp } from './local-cdp'
import { type PlayLStaticReason, PlayLStaticError, playOneObservedInitial } from './bot-play-l'

/** Validated play-initial CLI options (ports are 1..65535, target id is CDP-safe). */
export interface PlayInitialCLIOptions {
  debugPort: number
  targetId: string
  serverPort: number
}

export const PLAY_INITIAL_HELP = `Usage: bun run browser:play-initial --debug-port PORT --target-id ID --server-port PORT

Experimental local single-piece initial driver (explicitly user-invoked only).
Host with serve on 127.0.0.1.
and the human must manually start and manually focus the local custom match page.
Attaches to the existing page only via already-connected local CDP, plays exactly
ONE falling j/l/s/i/t/o r0 piece, prints sanitized JSON, and always closes the connection.

Exactly ONE falling initial piece only: only observed lowercase j/l/s/i/t/o/z r0 in
shape-specific ranges (i 1..7, o 0..8, j/l/s/t/z 1..8). Unhandled types including q
and uppercase yield a static error (for example unsupported-piece), and no keys
are sent for unknown pieces. No rotate, no other shape, no fallback, no gameplay
engine, no autonomous bot loop, no continuous loop: one piece only, no automatic
repeats.

Keys ARE sent: up to eight arrow down/up pairs (ArrowLeft/ArrowRight) plus
one Space down/up pair. If a release fails it is retried once before stopping.
No automatic repeats and no input after the hard drop. The plan is estimation
approximate/static and may fail: static-board vertical-drop approximation only,
not movement/rotation reachability, with no line-clear simulation, no game physics
or official compatibility. Per-key guarded reads apply; snapshot and origin can
race or go stale (TOCTOU/cross-CDP races, focus race). Move confirmation timing
and gravity may change the result; output outcome is heuristic only (placed
describes the observed piecesPlaced count only, not authenticated;
sent-unconfirmed never retries and exits zero with an explicit warning; aborted
is surfaced as nonzero, not success).

Heuristic provisional seven shapes observed only once each with 5-7s gravity gaps
(5.2-7.2s in the source snapshots; ~6.6s for the later z trial with uncertain
association; no actual official physics/timing/scoring/reachability/clears).
T/S/L had earlier isolated one-action tests with gravity and races, not full
physics, line clears, rotation, movement, or scoring. Z action real-browser is
not yet tested.

Use independently network-isolated disposable browser only; network isolation
is not guaranteed. Never use official accounts or services. CDP unauthenticated;
state can race or be manipulated (stale snapshots, focus race, TOCTOU/cross-CDP
races). No guarantee of isolation/authenticity/physics.
Run "bun run browser:play-initial --help" for this message.
`

const TARGET_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

const STATIC_REASONS: ReadonlySet<string> = new Set<string>([
  'bad-cdp',
  'bad-port',
  'bad-options',
  'unavailable-snapshot',
  'unsupported-piece',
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
 * Parse `play-initial` CLI args. Requires exactly the three unique flags
 * `--debug-port`, `--target-id`, `--server-port` (each exactly once, no
 * extras, no values starting with `--`). Ports are canonical integers
 * `1..65535`; target id matches the observe-board regex. Rejects before any
 * socket is opened and never includes raw values in errors.
 */
export function parsePlayInitialArgs(args: string[]): PlayInitialCLIOptions {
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

export interface PlayInitialCLIDeps {
  connect?: typeof connectLocalCdp
  play?: typeof playOneObservedInitial
  log?: (message: string) => void
  error?: (message: string) => void
}

function isPlayInitialCLIOptions(value: unknown): value is PlayInitialCLIOptions {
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
 * Connect, play exactly one observed initial piece, print sanitized JSON, always close.
 *
 * Opens exactly one loopback CDP connection, awaits `playOneObservedInitial`
 * with the already-connected CDP (never opens its own socket), prints only the
 * result JSON (no raw board/ids/URLs/credentials), and always closes in
 * `finally` (best-effort). Static `PlayLStaticError`s print the whitelisted
 * reason (including `unsupported-piece`) and rethrow (nonzero exit, zero keys
 * were sent). Any other CDP or dispatch failure prints generic
 * `play-initial failed` and throws a generic error without raw content. An
 * `aborted` outcome is logged as JSON then surfaced as a generic nonzero
 * error; `sent-unconfirmed` logs JSON plus an explicit heuristic warning and
 * exits zero without retry; `placed` logs JSON only (observed count, not
 * authenticated). One piece only: no continuous loop, no automatic repeats;
 * at most eight move pairs plus one drop, with one release retry on error.
 */
export async function runPlayInitial(
  options: PlayInitialCLIOptions,
  deps: PlayInitialCLIDeps = {},
): Promise<void> {
  if (!isPlayInitialCLIOptions(options)) throw new TypeError('invalid arguments')
  const connect = deps.connect ?? connectLocalCdp
  const play = deps.play ?? playOneObservedInitial
  const log = deps.log ?? console.log
  const err = deps.error ?? console.error
  let cdp: Awaited<ReturnType<typeof connectLocalCdp>>
  try {
    cdp = await connect({ port: options.debugPort, targetId: options.targetId })
  } catch {
    err('play-initial failed')
    throw new Error('play-initial failed')
  }
  try {
    let result: Awaited<ReturnType<typeof playOneObservedInitial>>
    try {
      result = await play(cdp, options.serverPort)
    } catch (error) {
      if (error instanceof PlayLStaticError) {
        const reason = sanitizedStaticReason((error as PlayLStaticError).reason)
        err(`play-initial: ${reason ?? 'static-error'}`)
        if (reason) throw new PlayLStaticError(reason, `play-initial: ${reason}`)
        throw new Error('play-initial: static-error')
      }
      err('play-initial failed')
      throw new Error('play-initial failed')
    }
    log(JSON.stringify(result))
    if (result.outcome === 'aborted') {
      err('play-initial: aborted (heuristic only, not success)')
      throw new Error('play-initial: aborted')
    }
    if (result.outcome === 'sent-unconfirmed') {
      err('play-initial: sent-unconfirmed (heuristic only, never retries)')
    }
  } finally {
    try {
      cdp.close()
    } catch {
      // Close is best-effort and idempotent; never mask the play outcome.
    }
  }
}
