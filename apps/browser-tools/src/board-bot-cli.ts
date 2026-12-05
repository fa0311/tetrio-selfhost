/**
 * board-bot-cli.ts — EXPERIMENTAL explicitly user-invoked bounded initial-piece loop CLI.
 *
 * Narrow scope: `bun run browser:bot-board --debug-port PORT --target-id ID --server-port PORT --cycles N [--interval-ms MS] [--join-room ABCD] [--wait-ms MS] [--diagnostics]`
 * attaches by default to an already-existing manually started and manually
 * focused local page, runs exactly one `runMatchBoundInitialBot(cdp, serverPort, { cycles, delayMs, signal })`
 * against the already-connected local CDP, prints sanitized JSON, and always
 * closes the CDP connection in `finally`. One loopback connect, one bounded
 * run, one close; no fetch, no navigation, no scoring, no autonomous discovery.
 * With explicit opt-in `--join-room ABCD` the same single connection first runs
 * one tested `autoJoinRoom(cdp, { serverPort, joinRoom, joinWaitMs })` against a
 * cancellable view of that CDP and only then, when still unaborted, runs the
 * existing bounded loop; the host must still manually press START and the
 * initial room/playing checks are a snapshot-specific heuristic only, never
 * official compatibility or match-authentication.
 *
 * This command ACTUALLY SENDS keyboard commands and hard drops; it is not a
 * simulation, not a dry run, and not a planner. Each placed piece is driven by
 * the seven provisional initial r0 shapes (`j/l/s/i/t/o/z`, `r=0` only, no
 * rotation, no holds, no fallback) with a bounded delay between placed pieces
 * (`--interval-ms`, default 1000, bounds 250..10000) and a capped cycle count
 * (`--cycles`, required, 1..100, never unlimited). It is not a full game:
 * capped pieces only, and incoming garbage, line clears, game physics, score,
 * and official compatibility are all unverified.
 *
 * Browser hook token: the page hook's `__DSH_LOCAL_ATTACH_TOKEN__` is only a
 * per-`_AttachLocal` liveness hint, not a match ID and not authentication.
 * An observed token change permanently stops the loop (no further input, no
 * retry, no fallback). The token can stay the same across unobserved rematches,
 * and it can be forged, reloaded, collided, or race the read-to-keydown gap,
 * so there is no promise of no post-rematch input. Cancellation is checked
 * before and after observed board reads and between pieces, but an in-flight
 * hung CDP action or the read-to-keydown race cannot be interrupted by this
 * module; no hard security claim is made. The page and CDP are not a security
 * boundary: use only a manually started, independently network-isolated,
 * disposable local Chrome page; never use official accounts or services.
 * `--no-on-demand-assets` only disables server-side asset fetches and is NOT
 * browser isolation.
 *
 * Prototype evidence (sandbox only, no authority): a real-source sandbox
 * prototype placed 3 pieces with gravity still running (browser state can
 * change under the bot; no authority claimed), and the attach token changed
 * once across an `/abort` plus rematch. An earlier built `bot-board` CLI also
 * reported three placements in one isolated browser run; gravity and races
 * prevent attributing those placements to input or proving rematch safety.
 *
 * Transport: `connectLocalCdp({ port: debugPort, targetId })` opens exactly
 * one loopback WebSocket (`ws://127.0.0.1:<port>/devtools/page/<targetId>`);
 * no caller-supplied URLs are accepted. `runMatchBoundInitialBot` requires the
 * already-connected CDP (it never opens a connection itself) and this module
 * always closes it (close is best-effort and idempotent).
 *
 * Output is sanitized JSON only: exactly `{placed,attempts,reason}` with
 * integer bounds `0..cycles` (and `placed <= attempts`) and `reason` in
 * `completed/cancelled/aborted/unconfirmed/error`. Extra fields from a
 * hostile or buggy runner (board, snapshot, token, targetId, URLs, usernames,
 * credentials) are never printed: the object is manually reconstructed after
 * validating bounds and reason, and any invalid result fails closed with a
 * generic `bot-board failed` (nonzero exit, no raw content, never retried).
 * `completed` prints the JSON and exits zero. Every other reason prints the
 * same whitelisted JSON plus a static explanatory error and throws a static
 * nonzero error with no retry and no automatic repeat: `cancelled` (SIGINT or
 * abort), `aborted` (guard or rematch hint), `unconfirmed` (a Space down/up
 * pair might already have been sent, so it must never be retried), and `error`
 * (generic heuristic failure). `runMatchBoundInitialBot` already maps runtime
 * failures to generic results; only invalid configuration throws, which this
 * module maps to the same generic failure without raw data.
 *
 * Graceful Ctrl-C: after validation (before connecting), one `SIGINT`
 * listener is installed on the injected process adapter (default: the host
 * `process` when it exposes `on`/`off`) that calls `controller.abort()`. The
 * same `AbortSignal` is passed to the bounded run and gates the optional
 * autojoin through a cancellable CDP view: after abort later autojoin sends
 * reject with a static cancellation, except while an exact Enter keyDown is
 * outstanding the wrapper still forwards only the bounded exact
 * `Runtime.evaluate` origin check (`{expression:'location.origin',
 * returnByValue:true}`, no context or extras, at most two forwards) required
 * by the existing `dispatchKeyChecked`, then the exact Enter keyUp
 * (`type/key/code Enter, windowsVirtualKeyCode 13`, at most two release
 * forwards). Outstanding is set before the down attempt and kept when the
 * down throws or rejects (it may already have arrived); only a successful
 * keyUp clears it, a failed keyUp stays retryable, and no extra release is
 * ever initiated. Malformed params/getters fail closed, other evals, clicks,
 * downs, and mismatched keys are rejected, an in-flight
 * transport call cannot be interrupted, and the original close stays owned by
 * the outer finally. The listener is installed
 * exactly once and removed in `finally` even on success or failure, so no
 * handler leaks and no duplicate registration survives. A second Ctrl-C only
 * re-aborts the same idempotent controller; it does not force-exit, install
 * another listener, or promise to interrupt a hung CDP action. Tests inject a
 * fake process adapter as a dependency; production callers omit it.
 *
 * No globals or side effects at import: this module only defines pure
 * helpers and the async runner. No bot is called by default and no game
 * operations run on import.
 */

import { connectLocalCdp } from './local-cdp'
import {
  DEFAULT_JOIN_WAIT_MS,
  autoJoinRoom,
  normalizeJoinRoom,
  normalizeJoinWaitMs,
} from './bot-autojoin'
import { runMatchBoundInitialBot } from './match-bound-bot'

/** Validated bot-board CLI options (ports 1..65535, canonical target id, capped cycles). */
export interface BoardBotCLIOptions {
  debugPort: number
  targetId: string
  serverPort: number
  cycles: number
  intervalMs: number
  /** Already canonicalized to 4 uppercase ASCII letters; absent means manual join/focus. */
  joinRoom?: string
  /** Bounded wait budget in ms; only present with `joinRoom`. */
  joinWaitMs?: number
  /**
   * Strictly opt-in abort-detail diagnostic. Only present as `true` when the
   * standalone `--diagnostics` flag was given; absent otherwise so the default
   * parsed shape is unchanged.
   */
  diagnostics?: boolean
  /**
   * EXPERIMENTAL opt-in horizontal hold (ms) for Left/Right only (never
   * Enter/Space), integer 1..100; absent preserves the existing immediate
   * down/up exactly with no extra delay. Weak independent evidence only (one
   * manual 100ms held-left trial moved one cell; a separate immediate CLI
   * trial timed out): no proof of cause, no timeout fix claimed.
   */
  horizontalHoldMs?: number
  /**
   * EXPERIMENTAL opt-in observed-multicell tolerance for held moves only.
   * Present only as `true` with the standalone `--accept-observed-multicell`
   * flag AND an explicit `--horizontal-hold-ms N`; absent preserves the exact
   * single-cell expectation. Any other value, getter/setter, inherited value, or `true` without a hold fails closed before any socket.
   * Accepts a freshly observed integer `x` strictly forward up to the planned
   * target within the same step deadline (same revision, same guard); reverse,
   * overshoot, fractional, revision change, invalid read, or timeout still
   * abort with no further keyDown/Space and no retry. No delivery/provenance,
   * physics, wall-kick, line-clear, auth, or rematch claim; no timeout fix
   * claimed (observed browser abort x/cause unknown, no browser proof).
   */
  acceptObservedMulticell?: boolean
  /**
   * EXPERIMENTAL opt-in estimated post-clear piece planning. Present only as
   * `true` with the standalone `--estimate-line-clears` flag; absent preserves
   * the existing `planObservedInitialPiece` ranking and default output/shape.
   * When `true`, guarded one-piece planning uses the existing
   * `planEstimatedPostClearPiece` instead of the default
   * `planObservedInitialPiece` for the same provisional vertical-drop 7 r0
   * shapes (`j/l/s/i/t/o/z`, `r=0` only, no rotation, no holds by default, no
   * fallback) with simultaneous row removal (every all-occupied row removed at
   * once, order preserved, fresh empty rows prepended, single pass, no
   * cascade) then holes/height-sum/bumpiness ranking. No
   * rotation/hold/reachability/game physics/scoring/garbage, no reliability or
   * official claim; real keyboard inputs may still be sent by the bot, so the
   * explicit flag is required for any post-clear estimate use. Any other
   * value, getter/setter, inherited value, duplicate, or valued flag fails
   * closed before any socket.
   */
  estimateLineClears?: boolean
}

export const BOARD_BOT_HELP = `Usage: bun run browser:bot-board --debug-port PORT --target-id ID --server-port PORT --cycles N [--interval-ms MS] [--join-room ABCD] [--wait-ms MS] [--diagnostics] [--horizontal-hold-ms N] [--accept-observed-multicell] [--estimate-line-clears]

Experimental bounded initial-piece loop (explicitly user-invoked only).
Host with serve on 127.0.0.1.
and the human must manually start and manually focus the local custom match page.
Attaches to the existing page only via already-connected local CDP, runs one capped
loop, prints sanitized JSON, and always closes the connection.
By default the page must already be manually joined, manually started, and manually
focused: with no new flags the CLI sends no navigation, no focus, and no join input
before driving, preserving exactly the manual focus behavior and CDP/input sequence.

Optional automatic anonymous local custom room join/wait: add --join-room ABCD
(exactly 4 ASCII letters, case-insensitive, canonicalized to uppercase) to enter
that local custom room anonymously and wait for the host to START before driving.
--wait-ms MS applies only with --join-room (default 60000, bounds 1000..300000);
it is one total budget for joining and waiting for START.
Example: bun run browser:bot-board --debug-port 9222 --target-id ID --server-port 43893 --cycles 3 --join-room ABCD --wait-ms 60000
The host must still separately and manually press START; this mode never starts a
match by itself. The room id is optional and local only, for a local custom
room. The initial
room/playing checks from the automatic join are a snapshot-specific heuristic,
not official compatibility, and this mode never match-authenticates. It cannot
auto rotate, cannot play a full game, and cannot verify official physics, score,
or garbage. Origin checks race navigation and provide no egress guarantee and no
hard safety promise: possible network isolation risks remain, so use only a
manually started, independently network-isolated, disposable local Chrome page
and never use official accounts or services.

This command ACTUALLY SENDS keyboard commands and hard drops; it is not a simulation,
not a dry run, and not a planner. Each placed piece uses only the seven provisional
initial r0 shapes j/l/s/i/t/o/z with r=0 only: no rotation, no holds by default, no fallback,
no other piece. A bounded delay runs between placed pieces (--interval-ms, default
1000, bounds 250..10000). Capped cycles only (--cycles, required, 1..100, never
unlimited): not a full game. Incoming garbage, line clears, game physics, score, and
official compatibility are all unverified.

Optional experimental horizontal hold: add --horizontal-hold-ms N (integer decimal
1..100; absent means the existing immediate ArrowLeft/ArrowRight down/up exactly
with no extra async delay and no default output/shape change). When present, each
horizontal Left/Right is held once per step (down, one bounded awaited delay, up
with best-effort release; if down fails up is still attempted; if the hold timer
rejects or SIGINT lands while holding, up is still sent/retried then the run stops
without further keydown; Enter and Space are never held, Space stays immediate). After each release
the existing guarded expected-x/revision poll still applies, so a multi-cell
overrun (early repeat/DAS) aborts. Evidence is weak and independent only: one
network-isolated anonymous manual trial held left 100ms and moved one cell with
focus true, while a separate earlier CLI trial with the immediate pair timed out;
this is not a controlled comparison, not proof of cause, and claims no official
timings. No strict key-latency/OS precision is promised; the CDP call may hang and
a signal cannot interrupt the hold timer (<=100ms) or an in-flight CDP dispatch.
Example: bun run browser:bot-board --debug-port 9222 --target-id ID --server-port 43893 --cycles 3 --horizontal-hold-ms 100
Use only a disposable, independently network-isolated local browser; never use
official accounts or services.

Optional observed-multicell tolerance: add --accept-observed-multicell ONLY with
an explicit --horizontal-hold-ms N (at most once each, no value for the former;
absent preserves the exact single-cell expectation and default output/shape).
When both are present, each held poll may accept a freshly observed integer x
strictly in the intended direction from the last confirmed x, no farther than
the planned target, with the same piece type/rotation/count/board revision and
within the same per-key step deadline; unchanged x only waits within that same
deadline. Advancing k>1 cells (for example x4->x6 toward x7) consumes k cells of
progress and sends at most one more held pair from the latest confirmed x; if
the target is reached no extra horizontal key is sent (reread guard and Space
once). moves/movesCompleted count cells moved, so actual key pairs can be
fewer; counts never claim delivery or provenance. Reverse or beyond-target x,
floating/fractional x, revision change, invalid read, or timeout still stop
immediately as aborted (unexpected-x or the existing reason) with no further
keyDown/Space and never retried. Manual input is indistinguishable from hold
repeat, and page/CDP are untrusted, so use only an isolated no-user disposable
page. No request/delivery provenance, no physics/wall-kick/line-clear/auth/
rematch guarantee, and no timeout fix is claimed: the prior 100ms abort
reported exact x/cause unknown, and this flag has no browser proof.
Example: bun run browser:bot-board --debug-port 9222 --target-id ID --server-port 43893 --cycles 3 --horizontal-hold-ms 100 --accept-observed-multicell
Duplicate or hold-less --accept-observed-multicell is rejected before any socket.

Optional estimated post-clear planning: add --estimate-line-clears ONLY as a standalone
flag (at most once, no value; absent preserves the existing planObservedInitialPiece
ranking and default output/shape). When present, guarded one-piece planning uses the
existing planEstimatedPostClearPiece instead of the default planObservedInitialPiece
for the same provisional vertical-drop 7 r0 shapes (j/l/s/i/t/o/z, r=0 only, no
rotation, no holds by default, no fallback) with simultaneous row removal (every
all-occupied row removed at once, order preserved, fresh empty rows prepended,
single pass, no cascade) then holes/height-sum/bumpiness ranking; no
rotation/hold/reachability/game physics/scoring/garbage, no reliability or official
claim. The two rankings can differ by design on the same snapshot. Real keyboard
inputs may still be sent by the bot, so the explicit flag is required for any
post-clear estimate use.
Example: bun run browser:bot-board --debug-port 9222 --target-id ID --server-port 43893 --cycles 3 --estimate-line-clears
Duplicate or valued --estimate-line-clears is rejected before any socket.

Browser hook token is only a per-_AttachLocal liveness hint, not a match ID and not
authentication. An observed token change permanently stops the loop with no further
input, no retry, and no fallback. The token can stay the same across unobserved
rematches and can be forged, reloaded, collided, or race the read-to-keydown gap,
so there is no promise of no post-rematch input. Cancellation is checked before and
after observed board reads and between pieces, but a hung CDP action in flight or
the read-to-keydown race cannot be interrupted; no hard security claim is made.
The page and CDP are not a security boundary. Use only a manually started,
independently network-isolated, disposable local Chrome page; never use official
accounts or services. --no-on-demand-assets only disables server-side asset fetches
and is NOT browser isolation.

Graceful Ctrl-C installs exactly one SIGINT listener that aborts the bounded run;
the listener is removed afterwards even on failure. A second Ctrl-C only re-aborts
the same idempotent controller and does not force-exit or interrupt a hung action.

Result reasons are completed/cancelled/aborted/unconfirmed/error. completed exits
zero; every other reason exits nonzero with a static explanatory error and is never
retried (unconfirmed means a Space down/up pair might already have been sent, so it
must never be retried). Output is exactly {placed,attempts,reason} with no board,
token, URL, ID, or credentials.

Optional standalone --diagnostics adds only a sanitized stderr hint for an aborted
piece: "bot-board abort detail: <reason>" where <reason> is one of
unavailable-read/piece-changed/count-changed/board-changed/unexpected-x/timeout.
The detail is heuristic only: unavailable-read merges many causes (missing board,
malformed snapshot, transport failure) and none of these promise focus,
authentication, or a complete game. It does not intentionally change stdout JSON,
exit codes, retries, or key selection; the hook may add latency. It never appears
for completed/cancelled/unconfirmed/
error or when the run throws. It requires the same disposable,
independently network-isolated local browser and never uses official services.

The same standalone --diagnostics separately adds only one sanitized stderr hint
when the optional automatic join fails before driving:
"bot-board join detail: <category>" where <category> is one of
active-focus/active-timeout/setup-timeout/room-changed/origin-check/join-field/
unsupported-screen/other. The mapping uses only an exact own-data Error.message
literal (never interpolated values, never raw text): 'active game focus
verification failed' maps to active-focus, 'timed out waiting for active game'
maps to active-timeout, 'already in a different room' maps to room-changed,
'origin check failed' maps to origin-check, 'join field lost focus' and
'join field changed after input' map to join-field, the finite exact setup timeout
literals map to setup-timeout, and the exact unsupported-screen literals map to
unsupported-screen; anything else (including unknown text, URLs, non-Error
values, and malformed or throwing message accessors) maps to other without
printing raw content. The hint is heuristic only: an injected adapter can forge
the message and spoof the category, so it is not an authenticated cause, not a
focus proof, and not production browser proof. It never changes input, focus,
retries, stdout JSON, or exit codes beyond the existing static failure, never
appears when diagnostics is absent, on cancellation (even spoofed), on connect
failure, after a successful join, or for gameplay failures, and it never retries.

Prototype evidence (sandbox only, no authority): a real-source sandbox prototype placed
3 pieces with gravity still running (browser state can change under the bot); the
attach token changed once across an /abort plus rematch. An earlier built bot-board
CLI also reported three placements in one isolated browser run; gravity and races
prevent attributing them to input or proving rematch safety.
Run "bun run browser:bot-board --help" for this message.
`

const TARGET_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

const RESULT_REASONS: ReadonlySet<string> = new Set([
  'completed',
  'cancelled',
  'aborted',
  'unconfirmed',
  'error',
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

function parseCyclesFlag(raw: string | undefined): number {
  if (raw === undefined) throw new TypeError('required argument missing')
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new TypeError('invalid cycles')
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new RangeError('invalid cycles')
  }
  return value
}

function parseIntervalFlag(raw: string | undefined): number {
  if (raw === undefined) return 1000
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new TypeError('invalid interval-ms')
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 250 || value > 10000) {
    throw new RangeError('invalid interval-ms')
  }
  return value
}

function parseHoldMsFlag(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  // Canonical integer decimal only: no signs, no fractions, no leading zeros.
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new TypeError('invalid horizontal-hold-ms')
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new RangeError('invalid horizontal-hold-ms')
  }
  return value
}

/**
 * Parse `bot-board` CLI args. Requires the four unique flags `--debug-port`,
 * `--target-id`, `--server-port`, `--cycles` (each exactly once) plus the
 * optional unique `--interval-ms` (at most once, default 1000), the optional
 * unique `--join-room` (at most once, exactly 4 ASCII letters, case-insensitive,
 * canonicalized to uppercase), the optional unique `--wait-ms` (at most once,
 * only with `--join-room`, default 60000, bounds 1000..300000), the optional
 * standalone boolean `--diagnostics` (at most once, no value), and the optional
 * unique `--horizontal-hold-ms` (at most once, canonical integer decimal
 * 1..100; absent preserves the immediate down/up exactly) plus the optional
 * standalone `--accept-observed-multicell` (at most once, no value; requires an
 * explicit `--horizontal-hold-ms`, absent preserves exact single-cell checks) plus
 * the optional standalone `--estimate-line-clears` (at most once, no value;
 * absent preserves the existing `planObservedInitialPiece` ranking). Rejects
 * unknown flags, extras, values starting with `--`, non-canonical numerics,
 * bad target ids, out-of-range cycles (1..100, never unlimited) and intervals
 * (250..10000), bad room ids, wait-ms without join-room, out-of-range
 * waits, bad hold values (0, empty, signs, fractions, 101+, dupes, overflow),
 * and any `--diagnostics`/`--accept-observed-multicell`/`--estimate-line-clears`
 * value/dup before any socket is opened and
 * never includes raw values.
 */
export function parseBoardBotArgs(args: string[]): BoardBotCLIOptions {
  const names = [
    'debug-port',
    'target-id',
    'server-port',
    'cycles',
    'interval-ms',
    'join-room',
    'wait-ms',
    'diagnostics',
    'horizontal-hold-ms',
    'accept-observed-multicell',
    'estimate-line-clears',
  ] as const
  const values = new Map<string, string>()
  for (let i = 0; i < args.length;) {
    const flag = args[i]
    if (flag === undefined || !flag.startsWith('--')) {
      throw new TypeError('invalid arguments')
    }
    const name = flag.slice(2)
    if (!(names as readonly string[]).includes(name) || values.has(name)) {
      throw new TypeError('invalid arguments')
    }
    if (
      name === 'diagnostics' ||
      name === 'accept-observed-multicell' ||
      name === 'estimate-line-clears'
    ) {
      // Standalone booleans: no value accepted.
      values.set(name, '')
      i += 1
      continue
    }
    const value = args[i + 1]
    if (value === undefined || value.startsWith('--')) {
      throw new TypeError('invalid arguments')
    }
    values.set(name, value)
    i += 2
  }
  for (const name of ['debug-port', 'target-id', 'server-port', 'cycles'] as const) {
    if (!values.has(name)) throw new TypeError('required argument missing')
  }
  if (values.has('wait-ms') && !values.has('join-room')) throw new TypeError('invalid arguments')
  const debugPort = parsePortFlag('debug-port', values.get('debug-port'))
  const serverPort = parsePortFlag('server-port', values.get('server-port'))
  const targetId = values.get('target-id')!
  if (!TARGET_ID_RE.test(targetId)) throw new TypeError('invalid target-id')
  const cycles = parseCyclesFlag(values.get('cycles'))
  const intervalMs = parseIntervalFlag(values.get('interval-ms'))
  const diagnostics = values.has('diagnostics') ? true : undefined
  const horizontalHoldMs = parseHoldMsFlag(
    values.has('horizontal-hold-ms') ? values.get('horizontal-hold-ms') : undefined,
  )
  const acceptObservedMulticell = values.has('accept-observed-multicell') ? true : undefined
  if (acceptObservedMulticell === true && horizontalHoldMs === undefined) {
    throw new TypeError('invalid arguments')
  }
  const estimateLineClears = values.has('estimate-line-clears') ? true : undefined
  const withHold =
    horizontalHoldMs === undefined
      ? {}
      : acceptObservedMulticell === true
        ? { horizontalHoldMs, acceptObservedMulticell: true as const }
        : { horizontalHoldMs }
  const withEstimate = estimateLineClears === true ? { estimateLineClears: true as const } : {}
  if (!values.has('join-room')) {
    return diagnostics === true
      ? {
          debugPort,
          targetId,
          serverPort,
          cycles,
          intervalMs,
          diagnostics,
          ...withHold,
          ...withEstimate,
        }
      : { debugPort, targetId, serverPort, cycles, intervalMs, ...withHold, ...withEstimate }
  }
  const joinRoom = normalizeJoinRoom(values.get('join-room'))
  const joinWaitMs = values.has('wait-ms')
    ? normalizeJoinWaitMs(values.get('wait-ms'))
    : DEFAULT_JOIN_WAIT_MS
  return diagnostics === true
    ? {
        debugPort,
        targetId,
        serverPort,
        cycles,
        intervalMs,
        joinRoom,
        joinWaitMs,
        diagnostics,
        ...withHold,
        ...withEstimate,
      }
    : {
        debugPort,
        targetId,
        serverPort,
        cycles,
        intervalMs,
        joinRoom,
        joinWaitMs,
        ...withHold,
        ...withEstimate,
      }
}

/** Process surface needed only for graceful Ctrl-C (injected in tests). */
export interface BoardBotProcessLike {
  on(event: 'SIGINT', listener: () => void): void
  off(event: 'SIGINT', listener: () => void): void
}

export interface BoardBotCLIDeps {
  connect?: typeof connectLocalCdp
  runMatch?: typeof runMatchBoundInitialBot
  join?: typeof autoJoinRoom
  log?: (message: string) => void
  error?: (message: string) => void
  processLike?: BoardBotProcessLike | undefined
}

function defaultProcessLike(): BoardBotProcessLike | undefined {
  try {
    const proc = (globalThis as { process?: unknown }).process as
      | {
          on?: unknown
          off?: unknown
          removeListener?: unknown
        }
      | undefined
    if (proc !== null && typeof proc === 'object') {
      if (typeof proc.on === 'function' && typeof proc.off === 'function') {
        return proc as BoardBotProcessLike
      }
      if (typeof proc.on === 'function' && typeof proc.removeListener === 'function') {
        const on = (proc.on as (event: string, listener: () => void) => void).bind(proc)
        const remove = (proc.removeListener as (event: string, listener: () => void) => void).bind(
          proc,
        )
        return {
          on: (event, listener) => on(event, listener),
          off: (event, listener) => remove(event, listener),
        }
      }
    }
  } catch {
    return undefined
  }
  return undefined
}

function isBoardBotCLIOptions(value: unknown): value is BoardBotCLIOptions {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (keys.length < 5 || keys.length > 11) return false
  const allowed = new Set([
    'debugPort',
    'targetId',
    'serverPort',
    'cycles',
    'intervalMs',
    'joinRoom',
    'joinWaitMs',
    'diagnostics',
    'horizontalHoldMs',
    'acceptObservedMulticell',
    'estimateLineClears',
  ])
  for (const key of keys) {
    if (!allowed.has(key)) return false
  }
  if ('horizontalHoldMs' in record) {
    const hold = record['horizontalHoldMs']
    if (typeof hold !== 'number' || !Number.isSafeInteger(hold) || hold < 1 || hold > 100) {
      return false
    }
  }
  if (
    'acceptObservedMulticell' in record &&
    (record['acceptObservedMulticell'] !== true || !('horizontalHoldMs' in record))
  ) {
    return false
  }
  if (
    !(
      Number.isSafeInteger(record['debugPort']) &&
      (record['debugPort'] as number) >= 1 &&
      (record['debugPort'] as number) <= 65535 &&
      typeof record['targetId'] === 'string' &&
      TARGET_ID_RE.test(record['targetId'] as string) &&
      Number.isSafeInteger(record['serverPort']) &&
      (record['serverPort'] as number) >= 1 &&
      (record['serverPort'] as number) <= 65535 &&
      Number.isSafeInteger(record['cycles']) &&
      (record['cycles'] as number) >= 1 &&
      (record['cycles'] as number) <= 100 &&
      Number.isSafeInteger(record['intervalMs']) &&
      (record['intervalMs'] as number) >= 250 &&
      (record['intervalMs'] as number) <= 10000
    )
  ) {
    return false
  }
  const hasJoinRoom = 'joinRoom' in record
  const hasJoinWaitMs = 'joinWaitMs' in record
  if (hasJoinWaitMs && !hasJoinRoom) return false
  if (hasJoinRoom) {
    if (
      typeof record['joinRoom'] !== 'string' ||
      !/^[A-Z]{4}$/.test(record['joinRoom'] as string)
    ) {
      return false
    }
  }
  if (hasJoinWaitMs) {
    if (
      !Number.isSafeInteger(record['joinWaitMs']) ||
      (record['joinWaitMs'] as number) < 1000 ||
      (record['joinWaitMs'] as number) > 300000
    ) {
      return false
    }
  }
  if ('diagnostics' in record && record['diagnostics'] !== true) return false
  if ('estimateLineClears' in record && record['estimateLineClears'] !== true) return false
  return true
}

// Proxy reflection traps can execute or lie. Never directly read caller fields:
// validate only the detached own data values obtained from those traps.
function snapshotBoardBotOptions(value: unknown): Readonly<BoardBotCLIOptions> {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) throw 0
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) throw 0
    const allowed = new Set([
      'debugPort',
      'targetId',
      'serverPort',
      'cycles',
      'intervalMs',
      'joinRoom',
      'joinWaitMs',
      'diagnostics',
      'horizontalHoldMs',
      'acceptObservedMulticell',
      'estimateLineClears',
    ])
    if (proto === Object.prototype) {
      for (const key of allowed) {
        if (Object.getOwnPropertyDescriptor(proto, key) !== undefined) throw 0
      }
    }
    const snapshot: Record<string, unknown> = Object.create(null)
    for (const key of Reflect.ownKeys(value)) {
      if (typeof key !== 'string' || !allowed.has(key)) throw 0
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      if (descriptor === undefined || !('value' in descriptor)) throw 0
      snapshot[key] = descriptor.value
    }
    if (!isBoardBotCLIOptions(snapshot)) throw 0
    return Object.freeze(snapshot)
  } catch {
    throw new TypeError('invalid arguments')
  }
}

const ABORT_DETAILS: ReadonlySet<string> = new Set([
  'unavailable-read',
  'piece-changed',
  'count-changed',
  'board-changed',
  'unexpected-x',
  'timeout',
])

/**
 * Whitelisted autojoin failure categories for the optional standalone
 * `--diagnostics` join hint. Exact literals only: no interpolation, no raw
 * passthrough. Anything unrecognized maps to `other`. `undefined` means
 * suppress entirely (spoofed cancellation). Heuristic only: a forged
 * `Error.message` from an injected adapter can spoof the category, so this
 * is not an authenticated cause, not a focus proof, and not production
 * browser proof; it never triggers a retry.
 */
const JOIN_DETAIL_BY_MESSAGE: Readonly<Record<string, string>> = {
  'active game focus verification failed': 'active-focus',
  'timed out waiting for active game': 'active-timeout',
  'already in a different room': 'room-changed',
  'origin check failed': 'origin-check',
  'join field lost focus': 'join-field',
  'join field changed after input': 'join-field',
  'timed out waiting for room join': 'setup-timeout',
  'timed out waiting for join field': 'setup-timeout',
  'timed out waiting for lobby': 'setup-timeout',
  'timed out waiting for home menu': 'setup-timeout',
  'timed out waiting for multi menu': 'setup-timeout',
  'timed out waiting for #entry_button': 'setup-timeout',
  'timed out waiting for #play_multi': 'setup-timeout',
  'unsupported screen waiting for lobby': 'unsupported-screen',
  'unsupported screen waiting for active game': 'unsupported-screen',
  'unsupported screen waiting for home menu': 'unsupported-screen',
  'unsupported screen waiting for multi menu': 'unsupported-screen',
  'unsupported screen waiting for #entry_button': 'unsupported-screen',
  'unsupported screen waiting for #play_multi': 'unsupported-screen',
  'unsupported initial screen': 'unsupported-screen',
  'unsupported screen before multiplayer': 'unsupported-screen',
  'unsupported screen before join': 'unsupported-screen',
}

function classifyBoardBotJoinFailure(value: unknown): string | undefined {
  let message: unknown
  try {
    if (value === null || (typeof value !== 'object' && typeof value !== 'function')) {
      return 'other'
    }
    let descriptor: PropertyDescriptor | undefined
    try {
      descriptor = Object.getOwnPropertyDescriptor(value, 'message')
    } catch {
      return 'other'
    }
    if (descriptor === undefined) return 'other'
    try {
      if ('get' in descriptor || 'set' in descriptor) return 'other'
    } catch {
      return 'other'
    }
    try {
      if (!Object.hasOwn(value, 'message')) return 'other'
    } catch {
      return 'other'
    }
    try {
      message = (descriptor as { value?: unknown }).value
    } catch {
      return 'other'
    }
  } catch {
    return 'other'
  }
  try {
    if (message === 'bot-board: cancelled') return undefined
  } catch {
    return 'other'
  }
  try {
    if (typeof message !== 'string') return 'other'
    if (!Object.hasOwn(JOIN_DETAIL_BY_MESSAGE, message)) return 'other'
    const detail = (JOIN_DETAIL_BY_MESSAGE as Record<string, string | undefined>)[message]
    if (typeof detail === 'string') return detail
    return 'other'
  } catch {
    return 'other'
  }
}

function sanitizedLoopResult(
  raw: unknown,
  cycles: number,
): { placed: number; attempts: number; reason: string } | undefined {
  try {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const record = raw as Record<string, unknown>
    const placed = record['placed']
    const attempts = record['attempts']
    const reason = record['reason']
    if (
      typeof placed !== 'number' ||
      !Number.isSafeInteger(placed) ||
      placed < 0 ||
      placed > cycles
    ) {
      return undefined
    }
    if (
      typeof attempts !== 'number' ||
      !Number.isSafeInteger(attempts) ||
      attempts < 0 ||
      attempts > cycles
    ) {
      return undefined
    }
    if (placed > attempts) return undefined
    if (typeof reason !== 'string' || !RESULT_REASONS.has(reason)) return undefined
    // Manually reconstruct exactly three whitelisted fields; hostile extra
    // fields (board, snapshot, token, URLs, ids) are dropped, never printed.
    return { placed, attempts, reason }
  } catch {
    return undefined
  }
}

/**
 * Connect once, optionally auto-join one local room, run one bounded match
 * loop, print exactly `{placed,attempts,reason}`, always close and remove the
 * SIGINT handler.
 *
 * Opens exactly one loopback CDP connection, and only when `joinRoom` is set
 * awaits one injected `autoJoinRoom` call against a cancellable view of that
 * same connection before awaiting one `runMatchBoundInitialBot` call (never
 * more, never retried), prints only the manually reconstructed whitelist JSON
 * (no board/token/URL/ID/room id), and always closes in `finally`
 * (best-effort) while also removing the single SIGINT listener even on success
 * or failure. With no `joinRoom` no extra CDP call runs before driving and the
 * manual focus behavior and CDP/input sequence are unchanged. With `joinRoom`
 * the host must still separately and manually press START; the initial
 * room/playing checks are a snapshot-specific heuristic only, not official
 * compatibility and never match-authentication. `completed` returns normally
 * (exit zero); `cancelled`/`aborted`/`unconfirmed`/`error` each log the JSON
 * plus a static explanatory error and throw a static nonzero error with no
 * retry (`unconfirmed` explicitly warns that Space might already have been
 * sent). An autojoin rejection performs no further action and maps to static
 * `bot-board: cancelled` when the controller aborted or generic
 * `bot-board failed` otherwise, never logging room ids, tokens, URLs, or keys.
 * While an exact Enter keyDown is outstanding after abort, only the bounded
 * exact origin check (at most two) and the exact Enter keyUp (at most two
 * releases) are forwarded; outstanding survives a throwing or rejecting down
 * and a failed keyUp stays retryable, and only a successful keyUp clears it.
 * A transport call already in flight and the read-to-keydown race cannot be
 * interrupted; no strong safety guarantee is made. The SIGINT listener aborts
 * the same controller; a second Ctrl-C only re-aborts idempotently and cannot
 * interrupt a hung CDP action or the read-to-keydown race.
 */
export async function runBoardBot(
  callerOptions: BoardBotCLIOptions,
  deps: BoardBotCLIDeps = {},
): Promise<void> {
  const options = snapshotBoardBotOptions(callerOptions)
  // Snapshot the opt-in estimate flag immutably before the first await; the
  // frozen snapshot is read-only so a race mutation across awaits cannot
  // change the selected planner.
  const wantEstimateLineClears = options.estimateLineClears === true
  const connect = deps.connect ?? connectLocalCdp
  const runMatch = deps.runMatch ?? runMatchBoundInitialBot
  const joinFn = deps.join ?? autoJoinRoom
  const log = deps.log ?? console.log
  const err = deps.error ?? console.error
  const processLike = deps.processLike !== undefined ? deps.processLike : defaultProcessLike()
  const controller = new AbortController()
  const isAborted = (): boolean => {
    try {
      return controller.signal.aborted === true
    } catch {
      // A throwing signal getter fails closed as aborted.
      return true
    }
  }
  const onSigint = (): void => {
    try {
      controller.abort()
    } catch {
      // Abort is idempotent; a throwing signal must not break the handler.
    }
  }
  // Installed exactly once after validation, removed in finally below.
  try {
    processLike?.on('SIGINT', onSigint)
  } catch {
    try {
      processLike?.off('SIGINT', onSigint)
    } catch {
      // Handler removal is best-effort; never mask the outcome.
    }
    err('bot-board failed')
    throw new Error('bot-board failed')
  }
  try {
    let cdp: Awaited<ReturnType<typeof connectLocalCdp>>
    try {
      cdp = await connect({ port: options.debugPort, targetId: options.targetId })
    } catch {
      err('bot-board failed')
      throw new Error('bot-board failed')
    }
    try {
      if (options.joinRoom !== undefined) {
        const joinWaitMs = options.joinWaitMs ?? DEFAULT_JOIN_WAIT_MS
        // Cancellable view of the same connection: after abort, every later
        // send rejects with a static cancellation, except while an exact Enter
        // keyDown is outstanding the wrapper forwards only the bounded exact
        // origin check plus the exact Enter keyUp required by the existing
        // `dispatchKeyChecked` release path. A post-abort keyUp is forwarded
        // only after a post-abort exact origin check resolved with the
        // expected loopback origin; a failed, foreign, malformed, or skipped
        // origin check keeps the release blocked (each retry performs its own
        // origin check). Revision guard: every post-abort request starts a new
        // revision and clears the verified flag, so a keyUp racing a pending
        // second origin eval stays blocked and a stale earlier origin success
        // cannot overwrite a newer foreign result. A keyUp consumes the
        // immediately preceding verification once. The real autoJoin order is
        // sequential (origin success, matching up, stop); parallel probes are
        // synthetic hardening only, never a real-browser promise. Params are validated via own data
        // descriptors only (accessors never invoked, no symbols, no custom
        // prototype) and only a sanitized copy is forwarded, so a getter
        // cannot change values between inspection and send. No extra release
        // is ever initiated here. Malformed params/getters fail closed (no
        // bypass, no leak). The original close stays owned by the outer
        // finally below.
        let enterOutstanding = false
        let releaseEvals = 0
        let releaseUps = 0
        let releaseVerified = false
        let releaseRevision = 0
        const expectedReleaseOrigin = `http://127.0.0.1:${options.serverPort}`
        const isPlainRecord = (value: unknown): value is Record<string, unknown> => {
          try {
            return value !== null && typeof value === 'object' && !Array.isArray(value)
          } catch {
            return false
          }
        }
        const ownDataValue = (record: object, key: string): { ok: boolean; value?: unknown } => {
          let descriptor: PropertyDescriptor | undefined
          try {
            descriptor = Object.getOwnPropertyDescriptor(record, key)
          } catch {
            return { ok: false }
          }
          if (descriptor === undefined) return { ok: false }
          try {
            if ('get' in descriptor || 'set' in descriptor) return { ok: false }
          } catch {
            return { ok: false }
          }
          try {
            if (!Object.prototype.hasOwnProperty.call(record, key)) return { ok: false }
          } catch {
            return { ok: false }
          }
          try {
            return { ok: true, value: (descriptor as { value?: unknown }).value }
          } catch {
            return { ok: false }
          }
        }
        const hasNoSymbolsOrCustomProto = (record: object): boolean => {
          try {
            const proto = Object.getPrototypeOf(record)
            if (proto !== Object.prototype && proto !== null) return false
          } catch {
            return false
          }
          try {
            if (Object.getOwnPropertySymbols(record).length !== 0) return false
          } catch {
            return false
          }
          return true
        }
        const isVerifiedOriginResponse = (response: unknown, expected: string): boolean => {
          try {
            if (response === null || typeof response !== 'object' || Array.isArray(response)) {
              return false
            }
            try {
              if ('exceptionDetails' in (response as object)) return false
            } catch {
              return false
            }
            const result = ownDataValue(response as object, 'result')
            if (
              !result.ok ||
              result.value === null ||
              typeof result.value !== 'object' ||
              Array.isArray(result.value)
            ) {
              return false
            }
            if (!hasNoSymbolsOrCustomProto(result.value as object)) return false
            const type = ownDataValue(result.value as object, 'type')
            const value = ownDataValue(result.value as object, 'value')
            if (!type.ok || !value.ok) return false
            return type.value === 'string' && value.value === expected
          } catch {
            return false
          }
        }
        const sanitizedExactOriginCheck = (
          method: string,
          params: unknown,
        ): Record<string, unknown> | undefined => {
          try {
            if (method !== 'Runtime.evaluate') return undefined
            if (!isPlainRecord(params)) return undefined
            if (!hasNoSymbolsOrCustomProto(params)) return undefined
            let names: string[]
            try {
              names = Object.getOwnPropertyNames(params)
            } catch {
              return undefined
            }
            if (names.length !== 2) return undefined
            const keySet = new Set(names)
            if (!keySet.has('expression') || !keySet.has('returnByValue')) return undefined
            const expression = ownDataValue(params, 'expression')
            const returnByValue = ownDataValue(params, 'returnByValue')
            if (!expression.ok || !returnByValue.ok) return undefined
            if (expression.value !== 'location.origin' || returnByValue.value !== true) {
              return undefined
            }
            return { expression: 'location.origin', returnByValue: true }
          } catch {
            return undefined
          }
        }
        const sanitizedExactEnter = (
          method: string,
          params: unknown,
          expectedType: 'keyDown' | 'keyUp',
        ): Record<string, unknown> | undefined => {
          try {
            if (method !== 'Input.dispatchKeyEvent') return undefined
            if (!isPlainRecord(params)) return undefined
            if (!hasNoSymbolsOrCustomProto(params)) return undefined
            let names: string[]
            try {
              names = Object.getOwnPropertyNames(params)
            } catch {
              return undefined
            }
            if (names.length !== 4) return undefined
            const keySet = new Set(names)
            if (
              !keySet.has('type') ||
              !keySet.has('key') ||
              !keySet.has('code') ||
              !keySet.has('windowsVirtualKeyCode')
            ) {
              return undefined
            }
            const type = ownDataValue(params, 'type')
            const key = ownDataValue(params, 'key')
            const code = ownDataValue(params, 'code')
            const vk = ownDataValue(params, 'windowsVirtualKeyCode')
            if (!type.ok || !key.ok || !code.ok || !vk.ok) return undefined
            if (
              type.value !== expectedType ||
              key.value !== 'Enter' ||
              code.value !== 'Enter' ||
              vk.value !== 13
            ) {
              return undefined
            }
            return { type: expectedType, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
          } catch {
            return undefined
          }
        }
        let originalSend: unknown
        try {
          originalSend = (cdp as { send?: unknown }).send
        } catch {
          originalSend = undefined
        }
        if (typeof originalSend !== 'function') {
          err('bot-board failed')
          throw new Error('bot-board failed')
        }
        const boundSend = (
          originalSend as (method: string, params?: Record<string, unknown>) => Promise<unknown>
        ).bind(cdp)
        const cancellableSend = (
          method: string,
          params?: Record<string, unknown>,
        ): Promise<unknown> => {
          const aborted = isAborted()
          if (aborted) {
            // Every post-abort request starts a new revision and clears the
            // flag first, so even early returns invalidate in-flight origins.
            const wasVerified = releaseVerified
            releaseRevision += 1
            const callRevision = releaseRevision
            releaseVerified = false
            let safeMethod: string | undefined
            try {
              safeMethod = typeof method === 'string' ? method : undefined
            } catch {
              safeMethod = undefined
            }
            if (safeMethod === undefined || !enterOutstanding) {
              return Promise.reject(new Error('bot-board: cancelled'))
            }
            let cleanOrigin: Record<string, unknown> | undefined
            let cleanUp: Record<string, unknown> | undefined
            try {
              cleanOrigin = sanitizedExactOriginCheck(safeMethod, params)
            } catch {
              cleanOrigin = undefined
            }
            try {
              cleanUp = sanitizedExactEnter(safeMethod, params, 'keyUp')
            } catch {
              cleanUp = undefined
            }
            // Classification may invoke proxy traps in an injected adapter.
            // Never use a verification consumed by a nested send.
            if (callRevision !== releaseRevision)
              return Promise.reject(new Error('bot-board: cancelled'))
            if (cleanOrigin !== undefined && releaseEvals < 2) {
              releaseEvals += 1
              const myRev = callRevision
              let pending: Promise<unknown>
              try {
                pending = boundSend(safeMethod, cleanOrigin)
              } catch {
                return Promise.reject(new Error('bot-board: cancelled'))
              }
              try {
                return Promise.resolve(pending).then(
                  (response) => {
                    const verified = isVerifiedOriginResponse(response, expectedReleaseOrigin)
                    if (myRev === releaseRevision) releaseVerified = verified
                    return response
                  },
                  (error) => {
                    throw error
                  },
                )
              } catch {
                return Promise.reject(new Error('bot-board: cancelled'))
              }
            }
            if (cleanUp !== undefined && releaseUps < 2 && wasVerified) {
              releaseUps += 1
              let result: Promise<unknown>
              try {
                result = boundSend(safeMethod, cleanUp)
              } catch {
                return Promise.reject(new Error('bot-board: cancelled'))
              }
              try {
                const tracked = Promise.resolve(result).then(
                  (value) => {
                    enterOutstanding = false
                    return value
                  },
                  (error) => {
                    throw error
                  },
                )
                return tracked
              } catch {
                return Promise.reject(new Error('bot-board: cancelled'))
              }
            }
            return Promise.reject(new Error('bot-board: cancelled'))
          }
          let safeMethod: string | undefined
          try {
            safeMethod = typeof method === 'string' ? method : undefined
          } catch {
            safeMethod = undefined
          }
          if (safeMethod === undefined) {
            return Promise.reject(new Error('bot-board failed'))
          }
          let cleanOrigin: Record<string, unknown> | undefined
          let cleanDown: Record<string, unknown> | undefined
          let cleanUp: Record<string, unknown> | undefined
          try {
            cleanOrigin = sanitizedExactOriginCheck(safeMethod, params)
          } catch {
            cleanOrigin = undefined
          }
          try {
            cleanDown = sanitizedExactEnter(safeMethod, params, 'keyDown')
          } catch {
            cleanDown = undefined
          }
          try {
            cleanUp = sanitizedExactEnter(safeMethod, params, 'keyUp')
          } catch {
            cleanUp = undefined
          }
          // A proxy supplied by an injected adapter can trigger SIGINT while
          // parameters are inspected; do not forward an action after it.
          if (isAborted()) {
            releaseRevision += 1
            releaseVerified = false
            return Promise.reject(new Error('bot-board: cancelled'))
          }
          if (cleanDown !== undefined) {
            // Set before the attempt and keep it when the down throws or
            // rejects: the key may already have arrived.
            enterOutstanding = true
            releaseEvals = 0
            releaseUps = 0
            releaseVerified = false
          }
          if (cleanUp !== undefined && enterOutstanding) {
            let result: Promise<unknown>
            try {
              result = boundSend(safeMethod, cleanUp)
            } catch {
              return Promise.reject(new Error('bot-board failed'))
            }
            try {
              return Promise.resolve(result).then(
                (value) => {
                  enterOutstanding = false
                  return value
                },
                (error) => {
                  throw error
                },
              )
            } catch {
              return Promise.reject(new Error('bot-board failed'))
            }
          }
          if (cleanDown !== undefined) {
            try {
              return boundSend(safeMethod, cleanDown)
            } catch {
              return Promise.reject(new Error('bot-board failed'))
            }
          }
          if (cleanOrigin !== undefined) {
            try {
              return boundSend(safeMethod, cleanOrigin)
            } catch {
              return Promise.reject(new Error('bot-board failed'))
            }
          }
          try {
            return boundSend(safeMethod, params)
          } catch {
            return Promise.reject(new Error('bot-board failed'))
          }
        }
        let joinCdp: Awaited<ReturnType<typeof connectLocalCdp>>
        try {
          joinCdp = { ...(cdp as object), send: cancellableSend } as Awaited<
            ReturnType<typeof connectLocalCdp>
          >
        } catch {
          err('bot-board failed')
          throw new Error('bot-board failed')
        }
        try {
          await joinFn(joinCdp, {
            serverPort: options.serverPort,
            joinRoom: options.joinRoom,
            joinWaitMs,
          })
        } catch (joinError) {
          if (isAborted()) {
            err('bot-board: cancelled')
            throw new Error('bot-board: cancelled')
          }
          // Optional safe autojoin failure hint under the existing standalone
          // `--diagnostics` only. Classification reads only the thrown
          // own-data `message` string via its descriptor (never invoking a
          // getter, guarded against throwing traps), compares exact literals
          // only against the whitelist, and emits only the constant enum.
          // Heuristic only: a forged message can spoof the category, so this
          // is not an authenticated cause, not a focus proof, and not
          // production browser proof; it never retries and never prints raw
          // content. Suppressed on cancellation (including a spoofed
          // `bot-board: cancelled` message or an abort racing classification),
          // and silent unless diagnostics is explicitly `true`.
          let joinDetail: string | undefined
          try {
            joinDetail = classifyBoardBotJoinFailure(joinError)
          } catch {
            joinDetail = 'other'
          }
          if (isAborted()) {
            err('bot-board: cancelled')
            throw new Error('bot-board: cancelled')
          }
          if (joinDetail !== undefined && options.diagnostics === true) {
            err(`bot-board join detail: ${joinDetail}`)
          }
          err('bot-board failed')
          throw new Error('bot-board failed')
        }
        if (isAborted()) {
          err('bot-board: cancelled')
          throw new Error('bot-board: cancelled')
        }
      }
      // Opt-in abort detail: whitelisted last value only, emitted after the
      // loop settles for a terminal `aborted` result. The callback records
      // only the enum and does not intentionally change the action sequence.
      let lastAbortDetail: string | undefined
      const wantDiagnostics = options.diagnostics === true
      const onAbortDetail =
        wantDiagnostics === true
          ? (value: unknown): void => {
              try {
                if (typeof value === 'string' && ABORT_DETAILS.has(value)) {
                  lastAbortDetail = value
                }
              } catch {
                // Malformed callback input is ignored; no diagnostic emitted.
              }
            }
          : undefined
      let raw: unknown
      try {
        // Preserve the default runMatch shape; the frozen snapshot was already validated.
        // The estimate flag was snapshotted before the first await and is read-only.
        const holdOpt =
          options.horizontalHoldMs === undefined
            ? {}
            : options.acceptObservedMulticell === true
              ? {
                  horizontalHoldMs: options.horizontalHoldMs,
                  acceptObservedMulticell: true as const,
                }
              : { horizontalHoldMs: options.horizontalHoldMs }
        const estimateOpt = wantEstimateLineClears ? { estimateLineClears: true as const } : {}
        raw =
          onAbortDetail === undefined
            ? await runMatch(cdp, options.serverPort, {
                cycles: options.cycles,
                delayMs: options.intervalMs,
                signal: controller.signal,
                ...holdOpt,
                ...estimateOpt,
              })
            : await runMatch(cdp, options.serverPort, {
                cycles: options.cycles,
                delayMs: options.intervalMs,
                signal: controller.signal,
                onAbortDetail,
                ...holdOpt,
                ...estimateOpt,
              })
      } catch {
        err('bot-board failed')
        throw new Error('bot-board failed')
      }
      const clean = sanitizedLoopResult(raw, options.cycles)
      if (!clean) {
        err('bot-board failed')
        throw new Error('bot-board failed')
      }
      log(JSON.stringify(clean))
      if (clean.reason !== 'completed') {
        if (clean.reason === 'cancelled') {
          err('bot-board: cancelled (SIGINT or abort; heuristic only, not success; never retries)')
        } else if (clean.reason === 'aborted') {
          err('bot-board: aborted (heuristic only, not success; never retries)')
          if (wantDiagnostics === true && lastAbortDetail !== undefined) {
            err(`bot-board abort detail: ${lastAbortDetail}`)
          }
        } else if (clean.reason === 'unconfirmed') {
          err(
            'bot-board: unconfirmed (Space might already have sent; must not retry, never retries)',
          )
        } else {
          err('bot-board: error (heuristic only, not success; never retries)')
        }
        throw new Error(`bot-board: ${clean.reason}`)
      }
    } finally {
      try {
        cdp.close()
      } catch {
        // Close is best-effort and idempotent; never mask the loop outcome.
      }
    }
  } finally {
    try {
      processLike?.off('SIGINT', onSigint)
    } catch {
      // Handler removal is best-effort; never mask the loop outcome.
    }
  }
}
