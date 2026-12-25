/**
 * bot-play-l.ts — EXPERIMENTAL single-piece board-aware local driver, L r=0 only.
 *
 * Narrow scope: exactly one already-falling lowercase `type='l'` with `r=0`
 * and integer `x` in `1..8` is handled. Any other piece, rotation, position,
 * or unavailable static plan throws a static error with zero keys sent; there
 * is deliberately NO non-L fallback, NO rotation, NO gameplay engine,
 * NO cancellation, NO scoring, and NO other shape.
 *
 * Static plan: `planObservedL` is a pure static-board vertical-drop
 * approximation (not movement/rotation reachability, no line-clear simulation,
 * no game physics, no official compatibility). It is NOT authoritative: the
 * snapshot may be stale or manipulated and gravity keeps running, so the plan
 * inherits those limits.
 *
 * Guards: every `readObservedBotBoard` evaluation runs the fixed loopback
 * exact-origin plus custom game/menu/focus/visibility plus shared dialog guard
 * inside one page eval, and every `Input.dispatchKeyEvent` races browser
 * navigation (TOCTOU / cross-CDP races). Those origin+DOM guards are heuristic
 * only and are NOT egress guarantees. Use only a manually started,
 * independently network-isolated, disposable local Chrome page; never official
 * accounts or services. A stale or navigated page can lie to both the reader
 * and the dispatcher.
 *
 * Revision identity: `piecesPlaced`, falling `type`/`r`, and normalized board
 * cells (exact per-cell equality) must match the initial snapshot before every
 * keyDown and before the hard drop. Falling `y`/`hy` are intentionally ignored
 * (gravity may evolve them); falling `x` must equal the expected column.
 * ANY board change (garbage, line clear, lock, overlap, or otherwise) is fatal
 * and aborts without further keyDown input. Post-placement detection and
 * attribution are confounded by gravity, so confirmation is heuristic only and
 * never claimed as authoritative.
 *
 * Transport: expects an already-connected caller-supplied CDP object with
 * `send(method, params?)`. This module never opens a connection
 * (`connectLocalCdp` is never called), never closes it (cleanup is the
 * caller's responsibility), never logs, performs no fetch/WebSocket, and has
 * no top-level effects or timers left behind. Malicious CDP/reader throws are
 * caught and fail closed (static throw before any input, abort result
 * mid-run, dispatch errors rethrown after a best-effort key release).
 *
 * Bounds: legacy L allows at most 7 horizontal move pairs plus one hard-drop
 * pair; the initial policy allows at most 8 horizontal move pairs plus one
 * hard-drop pair (shape-specific ranges: `i` 1..7, `o` 0..8, `j/l/s/t/z`
 * 1..8). A failed key release may be retried once before stopping. One
 * short-lived execution; no extra input after the hard drop, never
 * automatically repeats the drop. Polls use a monotonic clock and an
 * iteration cap; an in-flight transport or injected dependency that never
 * resolves cannot be interrupted by this module itself.
 *
 * Seven-shape extension (`playOneObservedInitial`, exposed by `play-initial`):
 * `planObservedInitialPiece` plus `observedInitialXRange` drive one
 * already-falling lowercase `j/l/s/i/t/o/z` r=0 piece through the same private
 * shared one-piece executor with an explicit policy. Legacy L behavior above
 * is unchanged (L still requires `not-l`, range `1..8`, max 7 moves; initial
 * policy allows at most 8 moves for the `o` 0..8 span). All seven shapes are
 * only once-observed with 5-7 second gravity gaps (5.2-7.2s in the source
 * two-browser snapshots; ~6.6s for the later z trial: ONE isolated
 * two-browser z/r0/x4 reading, one manual Space, ~6.6s gravity gap, count+1,
 * exactly 4 new z cells/no clear; offset `[(-1,-1),(-1,0),(0,0),(0,1)]`,
 * uncertain association): semantics are provisional, unverified official
 * physics/timing/scoring/reachability/clears, only for an independently
 * network-isolated disposable local page, never official accounts.
 * One T action was observed in an isolated browser; T/S/L had earlier
 * isolated one-action tests with gravity and races. Z action real-browser is
 * not yet tested (no claim); other rotations and general gameplay remain
 * unverified.
 */

import {
  parseObservedBotBoard,
  type ObservedBotBoard,
} from '@tetrio-selfhost/board-planner/bot-board'
import { readObservedBotBoard } from './bot-board-reader'
import {
  OBSERVED_L_MAX_X,
  OBSERVED_L_MIN_X,
  planObservedL,
} from '@tetrio-selfhost/board-planner/bot-l-planner'
import {
  observedInitialXRange,
  planObservedInitialPiece,
  type ObservedInitialPieceType,
} from '@tetrio-selfhost/board-planner/bot-piece-planner'

/** Minimal already-connected CDP surface used by this driver. */
export interface PlayLActionCdp {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>
}

/** Reader dependency (defaults to `readObservedBotBoard`). Test-only override. */
export type PlayLReader = (
  cdp: PlayLActionCdp,
  serverPort: number,
) => Promise<ObservedBotBoard | undefined>

/** Planner dependency (defaults to `planObservedL`). Test-only override. */
export type PlayLPlanner = (snapshot: unknown) => unknown

/** Milliseconds delay dependency (defaults to setTimeout). Test-only override. */
export type PlayLDelay = (ms: number) => Promise<void>

/** Clock dependency (defaults to Date.now). Test-only override. */
export type PlayLClock = () => number

/** Timed-out / guarded execution options with strict bounded safe defaults. */
export interface PlayLOptions {
  readonly readBoard?: PlayLReader
  readonly planL?: PlayLPlanner
  readonly delay?: PlayLDelay
  readonly now?: PlayLClock
  /** Poll interval between guarded re-reads for each horizontal step. Default 30, bounds 1..250. */
  readonly stepPollIntervalMs?: number
  /** Bounded wait per horizontal step for x to become expected. Default 1200, bounds 50..5000. */
  readonly stepTimeoutMs?: number
  /** Poll interval while awaiting placement confirmation. Default 30, bounds 1..250. */
  readonly confirmPollIntervalMs?: number
  /** Bounded wait for piecesPlaced==before+1 after hard drop. Default 1500, bounds 0..5000. 0 skips polling. */
  readonly confirmTimeoutMs?: number
}

/** Timed-out / guarded execution options for the seven-shape entrypoint. */
export interface PlayInitialOptions {
  readonly readBoard?: PlayLReader
  readonly planInitial?: PlayLPlanner
  readonly delay?: PlayLDelay
  readonly now?: PlayLClock
  /** Poll interval between guarded re-reads for each horizontal step. Default 30, bounds 1..250. */
  readonly stepPollIntervalMs?: number
  /** Bounded wait per horizontal step for x to become expected. Default 1200, bounds 50..5000. */
  readonly stepTimeoutMs?: number
  /** Poll interval while awaiting placement confirmation. Default 30, bounds 1..250. */
  readonly confirmPollIntervalMs?: number
  /** Bounded wait for piecesPlaced==before+1 after hard drop. Default 1500, bounds 0..5000. 0 skips polling. */
  readonly confirmTimeoutMs?: number
  /**
   * EXPERIMENTAL opt-in hold for horizontal Left/Right only (never Enter/Space),
   * integer decimal 1..100 inclusive; absent means existing immediate down/up
   * exactly with no extra awaited delay. When present, each horizontal step is
   * down -> await one bounded delay(holdMs) -> up (try/finally, up retried once
   * best-effort); after each release the existing guarded expected-x/revision
   * poll still applies, so a multi-cell overrun aborts. Motivation is weak
   * independent evidence only (one network-isolated anonymous manual trial
   * showed one 100ms held left moving one cell; a separate immediate CLI trial
   * timed out): not proof of cause or official timings, no default change, no
   * timeout fix claimed. No strict latency/OS isolation is promised; the CDP
   * call may hang and a signal cannot interrupt the hold timer (<=100ms) or an
   * in-flight CDP dispatch. Early repeat/DAS can move >1; the driver fails
   * closed on unexpected x but can still move more before the guard. Not
   * available on the legacy L entrypoint.
   */
  readonly horizontalHoldMs?: number
  /**
   * EXPERIMENTAL opt-in observed-multicell tolerance for held horizontal moves
   * only. Absent (no own property) means the existing exact single-cell
   * expectation. Present must be the own data value true (any other value,
   * getter/setter, inherited or proxy shape is bad-options with zero keys) AND
   * requires an explicit own horizontalHoldMs 1..100, else bad-options. When
   * both are present on the seven-shape entrypoint only, each held poll may
   * accept a freshly observed integer x strictly in the intended direction
   * from the last confirmed x, no farther than the planned target, with the
   * same piece type/rotation/count/board revision and within the same per-key
   * step deadline; unchanged x only waits within that same deadline.
   * Advancing k>1 cells consumes k cells of progress but sends no makeup keys:
   * at most one held pair per confirmed position, at most moves pairs total,
   * and reaching the target sends no further horizontal key (reread guard plus
   * one Space). Reverse, overshoot beyond target, fractional/non-integer,
   * revision change, invalid read, or timeout still abort immediately
   * (unexpected-x or the existing reason) with no further keyDown/Space and no
   * retry. moves/movesCompleted count cells moved, so accepted multicells make
   * actual key pairs fewer than moves; counts never claim delivery/provenance
   * (page/CDP untrusted, concurrent manual input indistinguishable, no
   * physics/wall-kick/line-clear/auth/rematch claim). No timeout fix claimed:
   * the observed browser abort reported exact x/cause unknown, and this path
   * has no browser proof.
   */
  readonly acceptObservedMulticell?: boolean
}

/** Static rejection reasons (thrown before any key input). */
export type PlayLStaticReason =
  | 'bad-cdp'
  | 'bad-port'
  | 'bad-options'
  | 'unavailable-snapshot'
  | 'not-l'
  | 'unsupported-piece'
  | 'bad-rotation'
  | 'bad-x'
  | 'no-plan'
  | 'invalid-plan'

/** Mid-run abort reasons (returned, never thrown, except dispatch failures). */
export type PlayLAbortReason =
  | 'unavailable-read'
  | 'piece-changed'
  | 'count-changed'
  | 'board-changed'
  | 'unexpected-x'
  | 'timeout'

/** Successful terminal outcomes after the hard drop was sent. */
export type PlayLPlacedOutcome = 'placed' | 'sent-unconfirmed'

/** Result of one execution. `moves`/`movesCompleted` count cells moved, not
 * key pairs: with the explicit observed-multicell opt-in, accepted multicells
 * make actual held pairs fewer than `moves`. No provenance is claimed. */
export type PlayLResult =
  | {
      readonly outcome: PlayLPlacedOutcome
      readonly moves: number
      readonly targetX: number
      readonly startX: number
    }
  | {
      readonly outcome: 'aborted'
      readonly reason: PlayLAbortReason
      readonly movesCompleted: number
      readonly targetX: number
      readonly startX: number
    }

/** Static pre-input failure. Carries a typed `reason`; zero keys were sent. */
export class PlayLStaticError extends Error {
  readonly reason: PlayLStaticReason
  constructor(reason: PlayLStaticReason, message?: string) {
    super(message ?? `playOneObservedL static rejection: ${reason}`)
    this.name = 'PlayLStaticError'
    this.reason = reason
  }
}

const DEFAULT_STEP_POLL_MS = 30
const DEFAULT_STEP_TIMEOUT_MS = 1200
const DEFAULT_CONFIRM_POLL_MS = 30
const DEFAULT_CONFIRM_TIMEOUT_MS = 1500

const KEY_LEFT = { key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37 } as const
const KEY_RIGHT = { key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 37 + 2 } as const
const KEY_DROP = { key: ' ', code: 'Space', windowsVirtualKeyCode: 32 } as const

const SUPPORTED_INITIAL_TYPES: readonly ObservedInitialPieceType[] = [
  'j',
  'l',
  's',
  'i',
  't',
  'o',
  'z',
]

function isSupportedInitialType(value: unknown): value is ObservedInitialPieceType {
  return (
    value === 'j' ||
    value === 'l' ||
    value === 's' ||
    value === 'i' ||
    value === 't' ||
    value === 'o' ||
    value === 'z'
  )
}

/** Explicit policy selecting legacy-L vs seven-shape static validation. */
type OnePiecePolicy =
  | { readonly kind: 'l-legacy'; readonly staticPrefix: 'playOneObservedL' }
  | { readonly kind: 'initial-seven'; readonly staticPrefix: 'playOneObservedInitial' }

interface OnePieceDeps {
  readonly reader: PlayLReader
  readonly plannerOverride: PlayLPlanner | undefined
  readonly delayFn: PlayLDelay
  readonly nowFn: PlayLClock
  readonly stepPollMs: number
  readonly stepTimeoutMs: number
  readonly confirmPollMs: number
  readonly confirmTimeoutMs: number
  /** Present only for the seven-shape entrypoint when explicitly opted in. */
  readonly horizontalHoldMs?: number
  /** Present as true only with explicit hold on the seven-shape entrypoint. */
  readonly acceptObservedMulticell?: boolean
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 65535
}

function isValidCdp(value: unknown): value is PlayLActionCdp {
  if (!isRecord(value)) return false
  return typeof (value as { send?: unknown }).send === 'function'
}

function normalizeBounded(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  prefix = 'playOneObservedL',
): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new PlayLStaticError('bad-options', `${prefix} invalid timing option`)
  }
  return value
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function boardsEqual(
  a: readonly (readonly (string | null)[])[],
  b: readonly (readonly (string | null)[])[],
): boolean {
  if (a.length !== b.length) return false
  for (let row = 0; row < a.length; row += 1) {
    const rowA = a[row]!
    const rowB = b[row]!
    if (rowA.length !== rowB.length) return false
    for (let col = 0; col < rowA.length; col += 1) {
      if (rowA[col] !== rowB[col]) return false
    }
  }
  return true
}

function sameRevision(base: ObservedBotBoard, fresh: ObservedBotBoard): boolean {
  if (fresh.piecesPlaced !== base.piecesPlaced) return false
  if (fresh.falling.type !== base.falling.type) return false
  if (fresh.falling.r !== base.falling.r) return false
  return boardsEqual(base.board, fresh.board)
}

function revisionAbortReason(base: ObservedBotBoard, fresh: ObservedBotBoard): PlayLAbortReason {
  if (fresh.piecesPlaced !== base.piecesPlaced) return 'count-changed'
  if (fresh.falling.type !== base.falling.type || fresh.falling.r !== base.falling.r) {
    return 'piece-changed'
  }
  return 'board-changed'
}

function checkedSnapshot(value: unknown): ObservedBotBoard | undefined {
  try {
    const parsed = parseObservedBotBoard(value)
    return parsed ?? undefined
  } catch {
    return undefined
  }
}

function checkedPlanShape(plan: unknown): { targetX: number; horizontalDelta: number } | undefined {
  if (!isRecord(plan)) return undefined
  const targetX = (plan as { targetX?: unknown }).targetX
  const horizontalDelta = (plan as { horizontalDelta?: unknown }).horizontalDelta
  if (typeof targetX !== 'number' || !Number.isInteger(targetX)) return undefined
  if (typeof horizontalDelta !== 'number' || !Number.isInteger(horizontalDelta)) return undefined
  return { targetX, horizontalDelta }
}

function checkedInitialPlanShape(
  plan: unknown,
): { pieceType: string; targetX: number; horizontalDelta: number } | undefined {
  if (!isRecord(plan)) return undefined
  const pieceType = (plan as { pieceType?: unknown }).pieceType
  const targetX = (plan as { targetX?: unknown }).targetX
  const horizontalDelta = (plan as { horizontalDelta?: unknown }).horizontalDelta
  if (typeof pieceType !== 'string') return undefined
  if (typeof targetX !== 'number' || !Number.isInteger(targetX)) return undefined
  if (typeof horizontalDelta !== 'number' || !Number.isInteger(horizontalDelta)) return undefined
  return { pieceType, targetX, horizontalDelta }
}

async function safeRead(
  reader: PlayLReader,
  cdp: PlayLActionCdp,
  serverPort: number,
): Promise<{ ok: true; value: ObservedBotBoard | undefined } | { ok: false }> {
  try {
    const value = await reader(cdp, serverPort)
    return { ok: true, value }
  } catch {
    return { ok: false }
  }
}

async function sendBalancedPair(
  cdp: PlayLActionCdp,
  key: { readonly key: string; readonly code: string; readonly windowsVirtualKeyCode: number },
): Promise<void> {
  const down = {
    type: 'keyDown',
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.windowsVirtualKeyCode,
  }
  const up = {
    type: 'keyUp',
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.windowsVirtualKeyCode,
  }
  let downFailed = false
  let downError: unknown
  try {
    await cdp.send('Input.dispatchKeyEvent', { ...down })
  } catch (error) {
    downFailed = true
    downError = error
  }
  let upFailed = false
  let upError: unknown
  try {
    await cdp.send('Input.dispatchKeyEvent', { ...up })
  } catch (error) {
    upFailed = true
    upError = error
    // Best-effort single retry; a failed response does not prove release.
    // A closed connection or navigation can still retain a held key.
    try {
      await cdp.send('Input.dispatchKeyEvent', { ...up })
    } catch {
      // Ignore retry outcome; the original up error is preserved below.
    }
  }
  // Preserve the down error when both legs fail.
  if (downFailed) throw downError
  if (upFailed) throw upError
}

/**
 * EXPERIMENTAL held horizontal press for Left/Right only (never Enter/Space),
 * once per step: down -> await one bounded delayFn(holdMs) -> up with the same
 * single best-effort retry as the balanced pair. No extra timers are left
 * behind: exactly one awaited delayFn call per step. If the down send fails,
 * the hold timer is skipped (nothing held) but up is still attempted
 * best-effort with one retry and the original down error propagates. If the
 * hold timer rejects (including an explicit abort racing the timer), up is
 * still sent/retried best-effort, then the original hold error propagates and
 * the caller stops without further keydown. A signal cannot interrupt the
 * timer (<=100ms) or an in-flight CDP call; cancellation is observed via the
 * existing guarded readBoard after release. Strict key latency and OS-level
 * isolation are not promised; CDP delivery may hang.
 */
async function sendHeldHorizontalPair(
  cdp: PlayLActionCdp,
  key: { readonly key: string; readonly code: string; readonly windowsVirtualKeyCode: number },
  holdMs: number,
  delayFn: PlayLDelay,
): Promise<void> {
  const down = {
    type: 'keyDown',
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.windowsVirtualKeyCode,
  }
  const up = {
    type: 'keyUp',
    key: key.key,
    code: key.code,
    windowsVirtualKeyCode: key.windowsVirtualKeyCode,
  }
  try {
    await cdp.send('Input.dispatchKeyEvent', { ...down })
  } catch (downError) {
    // Down failed: still best-effort up (with one retry), then propagate the
    // original down error. No hold delay: nothing is known to be held.
    try {
      await cdp.send('Input.dispatchKeyEvent', { ...up })
    } catch {
      try {
        await cdp.send('Input.dispatchKeyEvent', { ...up })
      } catch {
        // Ignore retry outcome; the original down error is preserved below.
      }
    }
    throw downError
  }
  try {
    await delayFn(holdMs)
  } catch (holdError) {
    // Hold timer rejected: release best-effort (with one retry), then stop.
    try {
      await cdp.send('Input.dispatchKeyEvent', { ...up })
    } catch {
      try {
        await cdp.send('Input.dispatchKeyEvent', { ...up })
      } catch {
        // Ignore retry outcome; the original hold error is preserved below.
      }
    }
    throw holdError
  }
  try {
    await cdp.send('Input.dispatchKeyEvent', { ...up })
  } catch (upError) {
    // Best-effort single retry; a failed response does not prove release.
    try {
      await cdp.send('Input.dispatchKeyEvent', { ...up })
    } catch {
      // Ignore retry outcome; the original up error is preserved below.
    }
    throw upError
  }
}

function failStatic(prefix: string, reason: PlayLStaticReason): never {
  throw new PlayLStaticError(reason, `${prefix} static rejection: ${reason}`)
}

/**
 * Strict own-data read of the experimental `horizontalHoldMs` (initial only).
 * Absent (no own property and no accessible value) means existing immediate
 * down/up exactly. Present must be an own data property holding a safe integer
 * 1..100; getters, setters, inherited values, proxies that throw or disagree
 * with the descriptor, or any other shape are `bad-options` with zero keys.
 */
function readHorizontalHoldMs(opts: PlayInitialOptions, prefix: string): number | undefined {
  const bad = (): PlayLStaticError =>
    new PlayLStaticError('bad-options', `${prefix} static rejection: bad-options`)
  let descriptor: PropertyDescriptor | undefined
  try {
    descriptor = Object.getOwnPropertyDescriptor(opts, 'horizontalHoldMs')
  } catch {
    throw bad()
  }
  if (descriptor !== undefined) {
    // Accessor descriptors are rejected WITHOUT invoking the getter/setter:
    // getOwnPropertyDescriptor never runs them, and no value read happens
    // on this path.
    try {
      if ('get' in descriptor || 'set' in descriptor) throw bad()
    } catch (error) {
      if (error instanceof PlayLStaticError) throw error
      throw bad()
    }
  }
  if (descriptor === undefined) {
    try {
      if ('horizontalHoldMs' in opts) throw bad()
    } catch {
      throw bad()
    }
  }
  // Only plain data (or absent) descriptors reach a value read, so no
  // accessor is ever invoked by this function.
  let direct: unknown
  try {
    direct = (opts as { horizontalHoldMs?: unknown }).horizontalHoldMs
  } catch {
    throw bad()
  }
  if (descriptor === undefined) {
    // Inherited or proxy-provided values without an own descriptor fail;
    // a truly absent option reads back as undefined.
    if (direct !== undefined) throw bad()
    return undefined
  }
  let value: unknown
  try {
    value = (descriptor as { value?: unknown }).value
  } catch {
    throw bad()
  }
  // A proxy get trap disagreeing with the descriptor fails closed.
  if (direct !== value) throw bad()
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw bad()
  }
  return value
}

/**
 * Strict own-data read of the experimental `acceptObservedMulticell` (initial
 * only, held moves only). Absent (no own property and no accessible value)
 * means the existing exact single-cell expectation. Present must be the own
 * data value `true`; getters, setters, inherited values, proxies that throw
 * or disagree with the descriptor, or any other value (including `false`) are
 * `bad-options` with zero keys.
 */
function readAcceptObservedMulticell(
  opts: PlayInitialOptions,
  prefix: string,
): boolean | undefined {
  const bad = (): PlayLStaticError =>
    new PlayLStaticError('bad-options', `${prefix} static rejection: bad-options`)
  let descriptor: PropertyDescriptor | undefined
  try {
    descriptor = Object.getOwnPropertyDescriptor(opts, 'acceptObservedMulticell')
  } catch {
    throw bad()
  }
  if (descriptor !== undefined) {
    // Accessor descriptors are rejected WITHOUT invoking the getter/setter.
    try {
      if ('get' in descriptor || 'set' in descriptor) throw bad()
    } catch (error) {
      if (error instanceof PlayLStaticError) throw error
      throw bad()
    }
  }
  if (descriptor === undefined) {
    try {
      if ('acceptObservedMulticell' in opts) throw bad()
    } catch {
      throw bad()
    }
  }
  let direct: unknown
  try {
    direct = (opts as { acceptObservedMulticell?: unknown }).acceptObservedMulticell
  } catch {
    throw bad()
  }
  if (descriptor === undefined) {
    if (direct !== undefined) throw bad()
    return undefined
  }
  let value: unknown
  try {
    value = (descriptor as { value?: unknown }).value
  } catch {
    throw bad()
  }
  if (direct !== value) throw bad()
  if (value !== true) throw bad()
  return true
}

/**
 * Private shared one-piece executor. Takes an explicit policy selecting
 * legacy-L (`l-legacy`) vs seven-shape (`initial-seven`) static validation, then
 * runs the identical guarded ArrowLeft/ArrowRight + Space flow: board
 * count/type/r/cells plus `x` (never `y`/`hy`) before every keyDown and after
 * every step, bounded deadline/capped polls, balanced down/up pairs with
 * best-effort hold cleanup, no rotations, no input after the hard drop, and a
 * heuristic-only `piecesPlaced == before + 1` confirmation. The experimental
 * `horizontalHoldMs` dep (initial-seven only, set only by explicit opt-in)
 * holds each horizontal Left/Right once per confirmed position (down -> one
 * bounded delay -> up with best-effort release); Space is always the immediate
 * balanced pair. The `acceptObservedMulticell` dep (initial-seven only, `true`
 * only with an explicit hold) optionally accepts a freshly observed integer `x`
 * strictly forward from the last confirmed `x` up to the planned target within
 * the same per-key deadline, consuming that many cells of progress with no
 * makeup keys; reverse/overshoot/fractional/revision/invalid/timeout still
 * abort with no further keyDown/Space and no retry. `moves`/`movesCompleted`
 * count cells moved, so accepted multicells make actual key pairs fewer.
 */
async function executeOneObservedPiece(
  cdp: PlayLActionCdp,
  serverPort: number,
  deps: OnePieceDeps,
  policy: OnePiecePolicy,
): Promise<PlayLResult> {
  const prefix = policy.staticPrefix
  const { reader, delayFn, nowFn, stepPollMs, stepTimeoutMs, confirmPollMs, confirmTimeoutMs } =
    deps

  // Initial read once; any failure is static with zero keys.
  const first = await safeRead(reader, cdp, serverPort)
  if (!first.ok || first.value === undefined) {
    failStatic(prefix, 'unavailable-snapshot')
  }
  const base = checkedSnapshot(first.value)
  if (base === undefined) failStatic(prefix, 'unavailable-snapshot')

  let startX: number
  let currentType: string
  let targetX: number
  let delta: number

  if (policy.kind === 'l-legacy') {
    if (base.falling.type !== 'l') failStatic(prefix, 'not-l')
    if (base.falling.r !== 0) failStatic(prefix, 'bad-rotation')
    if (
      !Number.isInteger(base.falling.x) ||
      base.falling.x < OBSERVED_L_MIN_X ||
      base.falling.x > OBSERVED_L_MAX_X
    ) {
      failStatic(prefix, 'bad-x')
    }
    startX = base.falling.x
    currentType = base.falling.type
    void currentType
    const planner: PlayLPlanner = deps.plannerOverride ?? planObservedL
    let rawPlan: unknown
    try {
      rawPlan = await planner(base)
    } catch {
      rawPlan = undefined
    }
    if (rawPlan === undefined) failStatic(prefix, 'no-plan')
    const shape = checkedPlanShape(rawPlan)
    if (shape === undefined) failStatic(prefix, 'invalid-plan')
    if (shape.targetX < OBSERVED_L_MIN_X || shape.targetX > OBSERVED_L_MAX_X) {
      failStatic(prefix, 'invalid-plan')
    }
    if (shape.horizontalDelta !== shape.targetX - startX) {
      failStatic(prefix, 'invalid-plan')
    }
    if (Math.abs(shape.horizontalDelta) > OBSERVED_L_MAX_X - OBSERVED_L_MIN_X) {
      failStatic(prefix, 'invalid-plan')
    }
    targetX = shape.targetX
    delta = shape.horizontalDelta
  } else {
    if (!isSupportedInitialType(base.falling.type)) failStatic(prefix, 'unsupported-piece')
    currentType = base.falling.type
    if (base.falling.r !== 0) failStatic(prefix, 'bad-rotation')
    const legal = observedInitialXRange(currentType as ObservedInitialPieceType)
    if (
      !Number.isInteger(base.falling.x) ||
      base.falling.x < legal.minX ||
      base.falling.x > legal.maxX
    ) {
      failStatic(prefix, 'bad-x')
    }
    startX = base.falling.x
    const planner: PlayLPlanner = deps.plannerOverride ?? planObservedInitialPiece
    let rawPlan: unknown
    try {
      rawPlan = await planner(base)
    } catch {
      rawPlan = undefined
    }
    if (rawPlan === undefined) failStatic(prefix, 'no-plan')
    const shape = checkedInitialPlanShape(rawPlan)
    if (shape === undefined) failStatic(prefix, 'invalid-plan')
    if (shape.pieceType !== currentType) failStatic(prefix, 'invalid-plan')
    if (!Number.isInteger(shape.targetX) || shape.targetX < 0 || shape.targetX > 9) {
      failStatic(prefix, 'invalid-plan')
    }
    if (!isSupportedInitialType(shape.pieceType)) failStatic(prefix, 'invalid-plan')
    const shapeRange = observedInitialXRange(shape.pieceType)
    if (shape.targetX < shapeRange.minX || shape.targetX > shapeRange.maxX) {
      failStatic(prefix, 'invalid-plan')
    }
    if (shape.horizontalDelta !== shape.targetX - startX) {
      failStatic(prefix, 'invalid-plan')
    }
    if (Math.abs(shape.horizontalDelta) > 8) failStatic(prefix, 'invalid-plan')
    targetX = shape.targetX
    delta = shape.horizontalDelta
  }

  const basePlaced = base.piecesPlaced
  const moves = Math.abs(delta!)
  const direction = delta! === 0 ? 0 : delta! > 0 ? 1 : -1
  const moveKey = direction > 0 ? KEY_RIGHT : KEY_LEFT

  const guardedFresh = async (): Promise<
    { ok: true; snapshot: ObservedBotBoard } | { ok: false; reason: PlayLAbortReason }
  > => {
    const read = await safeRead(reader, cdp, serverPort)
    if (!read.ok || read.value === undefined) return { ok: false, reason: 'unavailable-read' }
    const snapshot = checkedSnapshot(read.value)
    if (snapshot === undefined) return { ok: false, reason: 'unavailable-read' }
    return { ok: true, snapshot }
  }

  // Horizontal moves: guarded down/up per confirmed position plus bounded x
  // confirmation. `moves`/`movesCompleted` count cells moved, not key pairs:
  // an accepted multicell consumes several cells with a single held pair.
  const tolerant =
    policy.kind === 'initial-seven' &&
    deps.horizontalHoldMs !== undefined &&
    deps.acceptObservedMulticell === true
  let confirmedX = startX!
  let pairsSent = 0
  // Each success strictly advances confirmedX toward targetX, so at most
  // `moves` pairs are ever sent; the cap below fails closed if violated.
  while (confirmedX !== targetX!) {
    const expectedCurrent = confirmedX
    const expectedNext = expectedCurrent + direction
    const cellsDone = Math.abs(expectedCurrent - startX!)
    if (pairsSent >= moves) {
      return {
        outcome: 'aborted',
        reason: 'timeout',
        movesCompleted: cellsDone,
        targetX: targetX!,
        startX: startX!,
      }
    }
    const guard = await guardedFresh()
    if (!guard.ok) {
      return {
        outcome: 'aborted',
        reason: guard.reason,
        movesCompleted: cellsDone,
        targetX: targetX!,
        startX: startX!,
      }
    }
    if (!sameRevision(base, guard.snapshot)) {
      return {
        outcome: 'aborted',
        reason: revisionAbortReason(base, guard.snapshot),
        movesCompleted: cellsDone,
        targetX: targetX!,
        startX: startX!,
      }
    }
    if (guard.snapshot.falling.x !== expectedCurrent) {
      return {
        outcome: 'aborted',
        reason: 'unexpected-x',
        movesCompleted: cellsDone,
        targetX: targetX!,
        startX: startX!,
      }
    }
    // EXPERIMENTAL opt-in: only the seven-shape policy holds horizontal
    // Left/Right (never Enter/Space, never the hard drop below), once per
    // confirmed position. Absent means the existing immediate down/up exactly
    // with no extra delay.
    if (policy.kind === 'initial-seven' && deps.horizontalHoldMs !== undefined) {
      await sendHeldHorizontalPair(cdp, moveKey, deps.horizontalHoldMs, delayFn)
    } else {
      await sendBalancedPair(cdp, moveKey)
    }
    pairsSent += 1
    // Bounded poll: exactly expectedNext wins; previous x keeps waiting;
    // any revision change or foreign x aborts immediately. With the explicit
    // multicell opt-in, a freshly observed integer x strictly forward up to
    // the target (same revision, same deadline) also wins and consumes that
    // many cells with no makeup keys. Reverse, overshoot, fractional, or any
    // other x aborts with unexpected-x.
    let deadline: number
    try {
      const start = nowFn()
      if (!Number.isFinite(start)) throw new Error('invalid clock')
      deadline = start + stepTimeoutMs
    } catch {
      return {
        outcome: 'aborted',
        reason: 'timeout',
        movesCompleted: cellsDone,
        targetX: targetX!,
        startX: startX!,
      }
    }
    let advancedTo: number | undefined
    // The cap also bounds a broken/injected clock that never advances.
    const maxPolls = Math.ceil(stepTimeoutMs / stepPollMs) + 1
    for (let polls = 0; polls < maxPolls; polls++) {
      try {
        await delayFn(stepPollMs)
        const now = nowFn()
        if (!Number.isFinite(now) || now >= deadline) break
      } catch {
        return {
          outcome: 'aborted',
          reason: 'timeout',
          movesCompleted: cellsDone,
          targetX: targetX!,
          startX: startX!,
        }
      }
      const poll = await guardedFresh()
      try {
        const now = nowFn()
        if (!Number.isFinite(now) || now >= deadline) break
      } catch {
        return {
          outcome: 'aborted',
          reason: 'timeout',
          movesCompleted: cellsDone,
          targetX: targetX!,
          startX: startX!,
        }
      }
      if (!poll.ok) {
        return {
          outcome: 'aborted',
          reason: poll.reason,
          movesCompleted: cellsDone,
          targetX: targetX!,
          startX: startX!,
        }
      }
      if (!sameRevision(base, poll.snapshot)) {
        return {
          outcome: 'aborted',
          reason: revisionAbortReason(base, poll.snapshot),
          movesCompleted: cellsDone,
          targetX: targetX!,
          startX: startX!,
        }
      }
      const observedX: unknown = poll.snapshot.falling.x
      if (observedX === expectedNext) {
        advancedTo = expectedNext
        break
      }
      if (observedX === expectedCurrent) {
        continue
      }
      if (
        tolerant &&
        typeof observedX === 'number' &&
        Number.isInteger(observedX) &&
        (direction > 0
          ? observedX > expectedCurrent && observedX <= targetX!
          : observedX < expectedCurrent && observedX >= targetX!)
      ) {
        advancedTo = observedX
        break
      }
      return {
        outcome: 'aborted',
        reason: 'unexpected-x',
        movesCompleted: cellsDone,
        targetX: targetX!,
        startX: startX!,
      }
    }
    if (advancedTo === undefined) {
      return {
        outcome: 'aborted',
        reason: 'timeout',
        movesCompleted: cellsDone,
        targetX: targetX!,
        startX: startX!,
      }
    }
    confirmedX = advancedTo
  }

  // At target: reacquire guard, then one balanced hard drop.
  const beforeDrop = await guardedFresh()
  if (!beforeDrop.ok) {
    return {
      outcome: 'aborted',
      reason: beforeDrop.reason,
      movesCompleted: moves,
      targetX: targetX!,
      startX: startX!,
    }
  }
  if (!sameRevision(base, beforeDrop.snapshot)) {
    return {
      outcome: 'aborted',
      reason: revisionAbortReason(base, beforeDrop.snapshot),
      movesCompleted: moves,
      targetX: targetX!,
      startX: startX!,
    }
  }
  if (beforeDrop.snapshot.falling.x !== targetX!) {
    return {
      outcome: 'aborted',
      reason: 'unexpected-x',
      movesCompleted: moves,
      targetX: targetX!,
      startX: startX!,
    }
  }
  await sendBalancedPair(cdp, KEY_DROP)

  // Bounded placement poll: piecesPlaced == before + 1 is heuristic only.
  // Non-L after placement is normal; stale reads or board-first changes yield
  // sent-unconfirmed and never repeat the drop.
  if (confirmTimeoutMs === 0) {
    return { outcome: 'sent-unconfirmed', moves, targetX: targetX!, startX: startX! }
  }
  let confirmDeadline: number
  try {
    const start = nowFn()
    if (!Number.isFinite(start)) throw new Error('invalid clock')
    confirmDeadline = start + confirmTimeoutMs
  } catch {
    return { outcome: 'sent-unconfirmed', moves, targetX: targetX!, startX: startX! }
  }
  const maxConfirmPolls = Math.ceil(confirmTimeoutMs / confirmPollMs) + 1
  for (let polls = 0; polls < maxConfirmPolls; polls++) {
    try {
      await delayFn(confirmPollMs)
      const now = nowFn()
      if (!Number.isFinite(now) || now >= confirmDeadline) break
    } catch {
      return { outcome: 'sent-unconfirmed', moves, targetX: targetX!, startX: startX! }
    }
    const poll = await safeRead(reader, cdp, serverPort)
    try {
      const now = nowFn()
      if (!Number.isFinite(now) || now >= confirmDeadline) break
    } catch {
      return { outcome: 'sent-unconfirmed', moves, targetX: targetX!, startX: startX! }
    }
    if (!poll.ok || poll.value === undefined) {
      return { outcome: 'sent-unconfirmed', moves, targetX: targetX!, startX: startX! }
    }
    const snapshot = checkedSnapshot(poll.value)
    if (snapshot === undefined) {
      return { outcome: 'sent-unconfirmed', moves, targetX: targetX!, startX: startX! }
    }
    if (snapshot.piecesPlaced === basePlaced + 1) {
      return { outcome: 'placed', moves, targetX: targetX!, startX: startX! }
    }
    if (snapshot.piecesPlaced !== basePlaced) {
      return { outcome: 'sent-unconfirmed', moves, targetX: targetX!, startX: startX! }
    }
    if (!boardsEqual(base.board, snapshot.board)) {
      return { outcome: 'sent-unconfirmed', moves, targetX: targetX!, startX: startX! }
    }
    if (snapshot.falling.type !== base.falling.type || snapshot.falling.r !== base.falling.r) {
      return { outcome: 'sent-unconfirmed', moves, targetX: targetX!, startX: startX! }
    }
  }
  return { outcome: 'sent-unconfirmed', moves, targetX: targetX!, startX: startX! }
}

/**
 * Play exactly one observed L (r=0) piece using guarded board-aware input.
 *
 * Expects an already-connected CDP; never opens or closes a connection, never
 * logs, and has no top-level effects. Static rejections (bad port/cdp/options,
 * unavailable snapshot, non-L shape, missing/invalid plan) throw
 * {@link PlayLStaticError} with zero keys sent. Mid-run guard failures return
 * `{ outcome: 'aborted', reason }` with no further keyDown. Dispatch failures
 * throw the original CDP error after a best-effort key release. After the
 * single hard drop, returns `placed` when `piecesPlaced == before + 1` is
 * observed within the bounded confirm window, else `sent-unconfirmed` (never
 * repeats the drop; non-L after placement is treated as normal).
 */
export async function playOneObservedL(
  cdp: unknown,
  serverPort: unknown,
  options?: PlayLOptions,
): Promise<PlayLResult> {
  if (!isValidCdp(cdp)) throw new PlayLStaticError('bad-cdp')
  if (!isValidPort(serverPort)) throw new PlayLStaticError('bad-port')
  if (
    options !== undefined &&
    (options === null || typeof options !== 'object' || Array.isArray(options))
  ) {
    throw new PlayLStaticError('bad-options')
  }
  const opts: PlayLOptions = options ?? {}
  if (
    (opts.readBoard !== undefined && typeof opts.readBoard !== 'function') ||
    (opts.planL !== undefined && typeof opts.planL !== 'function') ||
    (opts.delay !== undefined && typeof opts.delay !== 'function') ||
    (opts.now !== undefined && typeof opts.now !== 'function')
  ) {
    throw new PlayLStaticError('bad-options')
  }
  const stepPollMs = normalizeBounded(opts.stepPollIntervalMs, DEFAULT_STEP_POLL_MS, 1, 250)
  const stepTimeoutMs = normalizeBounded(opts.stepTimeoutMs, DEFAULT_STEP_TIMEOUT_MS, 50, 5000)
  const confirmPollMs = normalizeBounded(
    opts.confirmPollIntervalMs,
    DEFAULT_CONFIRM_POLL_MS,
    1,
    250,
  )
  const confirmTimeoutMs = normalizeBounded(
    opts.confirmTimeoutMs,
    DEFAULT_CONFIRM_TIMEOUT_MS,
    0,
    5000,
  )
  const delayFn: PlayLDelay = opts.delay ?? defaultDelay
  const nowFn: PlayLClock = opts.now ?? (() => performance.now())
  const reader: PlayLReader = opts.readBoard ?? readObservedBotBoard
  return executeOneObservedPiece(
    cdp,
    serverPort,
    {
      reader,
      plannerOverride: opts.planL,
      delayFn,
      nowFn,
      stepPollMs,
      stepTimeoutMs,
      confirmPollMs,
      confirmTimeoutMs,
    },
    { kind: 'l-legacy', staticPrefix: 'playOneObservedL' },
  )
}

/**
 * Play exactly one once-observed initial piece (`j/l/s/i/t/o/z`, r=0) using
 * the same guarded board-aware input as the L driver.
 *
 * Provisional semantics: the seven r=0 footprints are only once-observed with
 * 5-7 second gravity gaps (5.2-7.2s in the source snapshots; ~6.6s for the
 * later z trial: ONE isolated two-browser z/r0/x4 reading, one manual Space,
 * ~6.6s gravity gap, count+1, exactly 4 new z cells/no clear; offset
 * `[(-1,-1),(-1,0),(0,0),(0,1)]`, uncertain association), so offsets, landing
 * rows, official physics/timing/scoring, reachability, clears, lifecycle and
 * TOCTOU/race behavior are unverified and nonauthoritative. Use only an
 * independently network-isolated disposable local page; never official
 * accounts. Z action real-browser is not yet tested (no claim); T/S/L had
 * earlier isolated one-action tests with gravity and races. Static rejections
 * throw {@link PlayLStaticError} with zero keys: other/uppercase types
 * (including `q`) yield `unsupported-piece`, `r!=0` yields `bad-rotation`,
 * non-integer/out-of-range `x` (per-piece `observedInitialXRange`: `i` 1..7,
 * `o` 0..8, `j/l/s/t/z` 1..8) yields `bad-x`, and malformed/stale plans yield
 * `no-plan`/`invalid-plan` (`pieceType` must match, `targetX` in the
 * shape-specific range within `0..9`, `horizontalDelta` exactly
 * `target-start` with `abs <= 8`). No extra rotates, no fallback, no
 * automatic loop. Otherwise the guarded ArrowLeft/ArrowRight + Space flow,
 * deadline/capped polls, hold cleanup, single-drop rule, and heuristic-only
 * `piecesPlaced + 1` confirmation match the L driver exactly. Sends keys by
 * design. Exposed only by the explicitly invoked `play-initial` command.
 */
export async function playOneObservedInitial(
  cdp: unknown,
  serverPort: unknown,
  options?: PlayInitialOptions,
): Promise<PlayLResult> {
  if (!isValidCdp(cdp)) {
    throw new PlayLStaticError('bad-cdp', `playOneObservedInitial static rejection: bad-cdp`)
  }
  if (!isValidPort(serverPort)) {
    throw new PlayLStaticError('bad-port', `playOneObservedInitial static rejection: bad-port`)
  }
  if (
    options !== undefined &&
    (options === null || typeof options !== 'object' || Array.isArray(options))
  ) {
    throw new PlayLStaticError(
      'bad-options',
      `playOneObservedInitial static rejection: bad-options`,
    )
  }
  const opts: PlayInitialOptions = options ?? {}
  if (
    (opts.readBoard !== undefined && typeof opts.readBoard !== 'function') ||
    (opts.planInitial !== undefined && typeof opts.planInitial !== 'function') ||
    (opts.delay !== undefined && typeof opts.delay !== 'function') ||
    (opts.now !== undefined && typeof opts.now !== 'function')
  ) {
    throw new PlayLStaticError(
      'bad-options',
      `playOneObservedInitial static rejection: bad-options`,
    )
  }
  const prefix = 'playOneObservedInitial'
  const stepPollMs = normalizeBounded(opts.stepPollIntervalMs, DEFAULT_STEP_POLL_MS, 1, 250, prefix)
  const stepTimeoutMs = normalizeBounded(
    opts.stepTimeoutMs,
    DEFAULT_STEP_TIMEOUT_MS,
    50,
    5000,
    prefix,
  )
  const confirmPollMs = normalizeBounded(
    opts.confirmPollIntervalMs,
    DEFAULT_CONFIRM_POLL_MS,
    1,
    250,
    prefix,
  )
  const confirmTimeoutMs = normalizeBounded(
    opts.confirmTimeoutMs,
    DEFAULT_CONFIRM_TIMEOUT_MS,
    0,
    5000,
    prefix,
  )
  const delayFn: PlayLDelay = opts.delay ?? defaultDelay
  const nowFn: PlayLClock = opts.now ?? (() => performance.now())
  const reader: PlayLReader = opts.readBoard ?? readObservedBotBoard
  const horizontalHoldMs = readHorizontalHoldMs(opts, prefix)
  const acceptObservedMulticell = readAcceptObservedMulticell(opts, prefix)
  if (acceptObservedMulticell === true && horizontalHoldMs === undefined) {
    throw new PlayLStaticError('bad-options', `${prefix} static rejection: bad-options`)
  }
  return executeOneObservedPiece(
    cdp,
    serverPort,
    {
      reader,
      plannerOverride: opts.planInitial,
      delayFn,
      nowFn,
      stepPollMs,
      stepTimeoutMs,
      confirmPollMs,
      confirmTimeoutMs,
      ...(horizontalHoldMs === undefined ? {} : { horizontalHoldMs }),
      ...(acceptObservedMulticell === true ? { acceptObservedMulticell: true as const } : {}),
    },
    { kind: 'initial-seven', staticPrefix: 'playOneObservedInitial' },
  )
}

export { SUPPORTED_INITIAL_TYPES }
