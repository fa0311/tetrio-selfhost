/**
 * bot-run-loop.ts — EXPERIMENTAL bounded orchestration for already-observed pieces.
 *
 * Narrow scope: runs at most `cycles` (safe integer 1..1000) injected single-piece
 * executions `playOne(cdp, serverPort)` against an already-connected caller-supplied
 * local CDP object. This module never opens a CDP connection and never closes it
 * (connecting and cleanup are the caller's responsibility), never issues CDP
 * commands itself, never sends key input, performs no networking, never logs,
 * and leaves no timers or background tasks behind: the only asynchronous wait
 * is one awaited bounded delay between placed pieces.
 *
 * Result handling is terminal and never guesses: each finite `playOne` result must
 * be an object with `outcome` of exactly `'placed'`, `'sent-unconfirmed'`, or
 * `'aborted'`. `'placed'` continues to the next piece only after the bounded
 * inter-piece delay; `'sent-unconfirmed'` stops immediately with reason
 * `'unconfirmed'` and is never retried; `'aborted'` stops immediately with reason
 * `'aborted'`. Anything else (undefined, null, unknown outcome shapes, malformed
 * values, or a `playOne` throw — including out-of-scope static rejections such as
 * unsupported shapes or no-plan) stops immediately with the generic reason
 * `'error'`. There is deliberately NO fallback piece, NO retry, and NO guessing;
 * unknown or out-of-scope static results stop the loop rather than sending input.
 * Raw errors, messages, identifiers, and board data are never carried in results
 * or thrown messages (generic fixed strings only).
 *
 * The loop is one sequential chain (no unbounded poll, no parallel calls, no
 * fan-out, no intervals): `playOne` is invoked exactly once per cycle in
 * order, at most `cycles` times, with an optional caller `AbortSignal` checked
 * before every call, immediately after every action completes, and again after
 * every inter-piece delay. Cancellation yields reason `'cancelled'` with the
 * placed count kept exact (incremented only when the just-finished action
 * reported placed) and no further delay or action. All clocks/delays are
 * bounded (`delayMs` safe integer 250..10000, default 1000); injected
 * `delay`/`now` dependencies exist only for tests. The inter-piece wait is
 * measured: the clock is read before the delay and again after, and the
 * second reading must be finite and at least `delayMs` later, otherwise the
 * loop fails closed to `'error'` with no further piece. An in-flight `playOne`
 * or `delay` promise that never settles cannot itself be interrupted by this
 * module; cancellation is polled only between actions, never inside a pending
 * promise, so an unresponsive dependency stays pending rather than looping.
 *
 * Limits: the per-piece outcome is heuristic only (inherited from the injected
 * driver, which itself observes a page that may be stale or manipulated); this
 * loop adds no verification. Use only a manually started, independently
 * network-isolated, disposable local page; never official accounts or services.
 * Page/CDP state can race or be manipulated (TOCTOU / cross-CDP races), so this
 * orchestration is not official and not authoritative, claims no gameplay skill,
 * and makes no network/isolation guarantees. No globals or side effects at
 * import: this module only defines types and the async runner. The explicit
 * bot-board command uses it; ordinary bot behavior is unchanged.
 */

/** Injected single-piece driver: receives the caller's CDP and port, returns a finite result. */
export type ObservedPieceLoopPlayOne = (cdp: unknown, serverPort: number) => Promise<unknown>

/** Milliseconds delay dependency (defaults to a single awaited timeout). Test-only override. */
export type ObservedPieceLoopDelay = (ms: number) => Promise<void>

/** Monotonic clock dependency (defaults to performance.now). Test-only override. */
export type ObservedPieceLoopClock = () => number

/** Bounded orchestration options with strict safe defaults. */
export interface ObservedPieceLoopOptions {
  /** Maximum pieces to attempt. Required safe integer 1..1000. */
  readonly cycles: number
  /** Injected one-piece action. Required; the ONLY CDP user in this loop. */
  readonly playOne: ObservedPieceLoopPlayOne
  /** Bounded wait between placed pieces. Default 1000, bounds 250..10000. */
  readonly delayMs?: number
  /** Delay implementation. Default is a single awaited timeout. */
  readonly delay?: ObservedPieceLoopDelay
  /** Monotonic clock implementation. Default is performance.now. */
  readonly now?: ObservedPieceLoopClock
  /** Optional cancellation, checked before each call and after each delay. */
  readonly signal?: { readonly aborted: boolean }
}

/** Terminal stop reason: exact placed count is reported alongside. */
export type ObservedPieceLoopReason =
  | 'completed'
  | 'unconfirmed'
  | 'aborted'
  | 'cancelled'
  | 'error'

/** Immutable loop result: exact placed count plus the stop reason. No raw errors. */
export interface ObservedPieceLoopResult {
  readonly placed: number
  readonly attempts: number
  readonly reason: ObservedPieceLoopReason
}

const MIN_CYCLES = 1
const MAX_CYCLES = 1000
const DEFAULT_DELAY_MS = 1000
const MIN_DELAY_MS = 250
const MAX_DELAY_MS = 10000
const MIN_PORT = 1
const MAX_PORT = 65535

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidPort(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= MIN_PORT &&
    value <= MAX_PORT
  )
}

function defaultDelay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function defaultNow(): number {
  return globalThis.performance.now()
}

function parseOutcome(value: unknown): 'placed' | 'sent-unconfirmed' | 'aborted' | undefined {
  try {
    if (!isRecord(value)) return undefined
    const outcome = value['outcome']
    if (outcome === 'placed' || outcome === 'sent-unconfirmed' || outcome === 'aborted') {
      return outcome
    }
    return undefined
  } catch {
    return undefined
  }
}

function isCancelled(signal: { readonly aborted: boolean } | undefined): boolean {
  try {
    // A changed, malformed, or throwing signal is not permission to continue.
    return signal !== undefined && signal.aborted !== false
  } catch {
    return true
  }
}

function readClock(nowFn: ObservedPieceLoopClock): number | undefined {
  try {
    const value = nowFn()
    if (typeof value !== 'number' || !Number.isFinite(value)) return undefined
    return value
  } catch {
    return undefined
  }
}

function freezeResult(
  placed: number,
  attempts: number,
  reason: ObservedPieceLoopReason,
): ObservedPieceLoopResult {
  return Object.freeze({ placed, attempts, reason })
}

/**
 * Run at most `cycles` injected single-piece executions in one sequential chain.
 *
 * Expects an already-connected CDP object and a server port; validates both plus
 * every option before the first call and throws a generic fixed-message error
 * (no sensitive values) on invalid input. Afterwards the loop itself never
 * throws for per-piece outcomes: `'placed'` advances (with the measured
 * inter-piece delay) until `cycles` is reached (`'completed'`),
 * `'sent-unconfirmed'` maps to `'unconfirmed'` with no retry, `'aborted'`
 * maps to `'aborted'`, and any unknown/malformed result or `playOne` throw
 * maps to the generic `'error'`. A cancelled signal before a call,
 * immediately after an action completes (a just-finished placed action still
 * counts toward placed, with no further delay or action), after a delay, or
 * alongside a thrown action maps to `'cancelled'`. An in-flight promise that
 * never settles cannot be interrupted; cancellation is polled only between
 * actions. The returned object is frozen and carries only counts and the
 * reason.
 */
export async function runObservedPieceLoop(
  cdp: unknown,
  serverPort: unknown,
  options: unknown,
): Promise<ObservedPieceLoopResult> {
  if (!isRecord(cdp)) throw new TypeError('invalid cdp')
  if (!isValidPort(serverPort)) throw new RangeError('invalid port')
  if (!isRecord(options)) throw new TypeError('invalid options')
  const opts = options as Partial<ObservedPieceLoopOptions>
  const { cycles, playOne } = opts
  if (typeof playOne !== 'function') throw new TypeError('invalid playOne')
  if (
    typeof cycles !== 'number' ||
    !Number.isSafeInteger(cycles) ||
    cycles < MIN_CYCLES ||
    cycles > MAX_CYCLES
  ) {
    throw new RangeError('invalid cycles')
  }
  const delayMs = opts.delayMs ?? DEFAULT_DELAY_MS
  if (
    typeof delayMs !== 'number' ||
    !Number.isSafeInteger(delayMs) ||
    delayMs < MIN_DELAY_MS ||
    delayMs > MAX_DELAY_MS
  ) {
    throw new RangeError('invalid delayMs')
  }
  const delayFn: ObservedPieceLoopDelay = opts.delay ?? defaultDelay
  const nowFn: ObservedPieceLoopClock = opts.now ?? defaultNow
  if (typeof delayFn !== 'function') throw new TypeError('invalid delay')
  if (typeof nowFn !== 'function') throw new TypeError('invalid now')
  const signal = opts.signal
  if (signal !== undefined) {
    if (!isRecord(signal) || (signal as { aborted?: unknown }).aborted === undefined) {
      throw new TypeError('invalid signal')
    }
    if (typeof (signal as { aborted?: unknown }).aborted !== 'boolean') {
      throw new TypeError('invalid signal')
    }
  }
  const typedSignal = signal as { readonly aborted: boolean } | undefined

  let placed = 0
  // Bounded single chain: exactly one playOne per iteration, at most cycles.
  for (let attempt = 1; attempt <= cycles; attempt += 1) {
    if (isCancelled(typedSignal)) return freezeResult(placed, attempt - 1, 'cancelled')
    let raw: unknown
    try {
      raw = await (playOne as ObservedPieceLoopPlayOne)(cdp, serverPort)
    } catch {
      // An abort that lands while the action is in flight surfaces here as a
      // throw: report cancellation rather than a generic error. An in-flight
      // promise that never settles cannot itself be interrupted; cancellation
      // is polled only between actions.
      if (isCancelled(typedSignal)) return freezeResult(placed, attempt, 'cancelled')
      return freezeResult(placed, attempt, 'error')
    }
    // Check immediately after the action completes: an abort that landed
    // during the final piece must report cancellation, not completion. The
    // placed count is exact (incremented only for a placed outcome) and no
    // further delay or action follows.
    if (isCancelled(typedSignal)) {
      if (parseOutcome(raw) === 'placed') placed += 1
      return freezeResult(placed, attempt, 'cancelled')
    }
    const outcome = parseOutcome(raw)
    if (outcome === 'placed') {
      placed += 1
      if (attempt >= cycles) return freezeResult(placed, attempt, 'completed')
      // Measured inter-piece wait: the clock must advance by at least
      // delayMs across the delay, otherwise fail closed with no new piece.
      // (A real timer that fires early fails closed here; that is accepted.)
      const before = readClock(nowFn)
      if (before === undefined) return freezeResult(placed, attempt, 'error')
      try {
        await delayFn(delayMs)
      } catch {
        if (isCancelled(typedSignal)) return freezeResult(placed, attempt, 'cancelled')
        return freezeResult(placed, attempt, 'error')
      }
      if (isCancelled(typedSignal)) return freezeResult(placed, attempt, 'cancelled')
      const after = readClock(nowFn)
      if (after === undefined || after < before + delayMs) {
        return freezeResult(placed, attempt, 'error')
      }
      continue
    }
    if (outcome === 'sent-unconfirmed') return freezeResult(placed, attempt, 'unconfirmed')
    if (outcome === 'aborted') return freezeResult(placed, attempt, 'aborted')
    return freezeResult(placed, attempt, 'error')
  }
  return freezeResult(placed, cycles, 'completed')
}
