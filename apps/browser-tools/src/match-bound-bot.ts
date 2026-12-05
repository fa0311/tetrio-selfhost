/**
 * Experimental bounded orchestration for the opt-in bot-board CLI, not a full bot.
 * Requires a manually focused custom match, both experimental board flags, and
 * independently network-isolated disposable Chrome; never use real accounts.
 * The page and CDP are untrusted. An attach token is only a page-provided
 * liveness hint, not authentication, security, or an authoritative match ID.
 * It may remain unchanged when the client does not reattach, be forged, collide,
 * or race. This only detects observed attach changes; it cannot guarantee no
 * rematch input. Cancellation is checked between actions and at board reads,
 * but an in-flight CDP dispatch or read-to-keydown race cannot be interrupted.
 * Caller owns the already-connected CDP and its cleanup. No fallback or retry.
 */
import { readObservedBotBoardWithToken } from './bot-board-reader'
import { playOneObservedInitial, type PlayInitialOptions } from './bot-play-l'
import { planEstimatedPostClearPiece } from '@tetrio-selfhost/board-planner/bot-post-clear-planner'
import { runObservedPieceLoop, type ObservedPieceLoopResult } from './bot-run-loop'
import { createMatchBoundBoardReader, type TokenizedBoardReader } from './match-bound-board'

/**
 * Sanitized abort subreason for `--diagnostics`. Heuristic only: `unavailable-read`
 * merges many causes (missing/unreadable board, malformed snapshot, transport
 * failure) and none of these promise focus, authentication, or a complete game.
 */
export type MatchBoundAbortDetail =
  | 'unavailable-read'
  | 'piece-changed'
  | 'count-changed'
  | 'board-changed'
  | 'unexpected-x'
  | 'timeout'

const ABORT_DETAILS: ReadonlySet<string> = new Set([
  'unavailable-read',
  'piece-changed',
  'count-changed',
  'board-changed',
  'unexpected-x',
  'timeout',
])

export interface MatchBoundInitialBotOptions {
  readonly cycles: number
  readonly delayMs?: number
  readonly signal?: { readonly aborted: boolean }
  /**
   * EXPERIMENTAL opt-in horizontal hold (ms) for Left/Right only (never
   * Enter/Space), integer 1..100; absent preserves the existing immediate
   * down/up exactly with no extra delay. Threaded to `playOneObservedInitial`
   * only when present, so the default injected `playOne` options shape is
   * unchanged. Weak independent evidence only (one manual 100ms held-left
   * trial moved one cell; a separate immediate CLI trial timed out): no proof
   * of cause, no default change, no timeout fix claimed.
   */
  readonly horizontalHoldMs?: number
  /**
   * EXPERIMENTAL opt-in observed-multicell tolerance for held moves only.
   * Absent means the existing exact single-cell expectation. Present must be
   * the own data value `true` and requires an explicit `horizontalHoldMs`
   * 1..100, else the configuration fails closed before any read. Threaded to
   * `playOneObservedInitial` only with the hold, so the default injected
   * `playOne` options shape is unchanged. Accepts a freshly observed integer
   * `x` strictly forward up to the planned target within the same step
   * deadline (same revision, same guard); reverse/overshoot/fractional/
   * revision/invalid/timeout still abort with no further keyDown/Space and no
   * retry. No delivery/provenance, physics, wall-kick, line-clear, auth, or
   * rematch claim; no timeout fix claimed (observed browser abort x/cause
   * unknown, no browser proof for this flag).
   */
  readonly acceptObservedMulticell?: boolean
  /**
   * EXPERIMENTAL opt-in estimated post-clear piece planning. Absent means the
   * existing `planObservedInitialPiece` ranking. Present must be the own data
   * value `true`; getters, setters, inherited values, proxies that throw or
   * disagree with the descriptor, or any other value (including `false`) throw
   * before any read. When `true`, guarded one-piece planning uses the existing
   * `planEstimatedPostClearPiece` instead of the default
   * `planObservedInitialPiece` for the same provisional vertical-drop 7 r0
   * shapes with simultaneous row removal; no rotation/hold/reachability/game
   * physics/scoring/garbage, no reliability or official claim. Threaded to
   * `playOneObservedInitial` as `planInitial` only when present, so the default
   * injected `playOne` options shape is unchanged.
   */
  readonly estimateLineClears?: boolean
  /**
   * Strictly optional diagnostic hook. When explicitly requested, it is invoked
   * best-effort with the sanitized abort subreason after a real `playOne`
   * result returns `outcome: 'aborted'` with an allowed reason. Never receives
   * board/falling/token/coordinates/moves or errors; synchronous hook errors
   * are swallowed. A slow or nonreturning hook can delay or block the loop.
   */
  readonly onAbortDetail?: (detail: MatchBoundAbortDetail) => void
}

function ownDataValue(record: object, key: string): { ok: boolean; value?: unknown } {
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
    return { ok: true, value: (descriptor as { value?: unknown }).value }
  } catch {
    return { ok: false }
  }
}

function sanitizedAbortDetail(raw: unknown): MatchBoundAbortDetail | undefined {
  try {
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined
    const outcome = ownDataValue(raw as object, 'outcome')
    if (!outcome.ok || outcome.value !== 'aborted') return undefined
    const reason = ownDataValue(raw as object, 'reason')
    if (!reason.ok || typeof reason.value !== 'string' || !ABORT_DETAILS.has(reason.value)) {
      return undefined
    }
    return reason.value as MatchBoundAbortDetail
  } catch {
    return undefined
  }
}

/** Internal test hooks; production callers should omit this argument. */
interface TestHooks {
  readonly tokenReader?: TokenizedBoardReader
  readonly playOne?: (cdp: unknown, port: number, options: PlayInitialOptions) => Promise<unknown>
  readonly delay?: (ms: number) => Promise<void>
  readonly now?: () => number
}

/**
 * Strict own-data read of the experimental `horizontalHoldMs`. Absent means no
 * extra key in the injected `playOne` options. Present must be an own data
 * property holding a safe integer 1..100; getters, setters, inherited values,
 * proxies that throw or disagree with the descriptor, or any other shape throw
 * (mapped to the generic configuration error by the caller) before any read.
 */
function readHoldMs(options: MatchBoundInitialBotOptions): number | undefined {
  let descriptor: PropertyDescriptor | undefined
  try {
    descriptor = Object.getOwnPropertyDescriptor(options, 'horizontalHoldMs')
  } catch {
    throw new TypeError('bad hold')
  }
  if (descriptor !== undefined) {
    // Reject accessors without invoking the getter/setter.
    try {
      if ('get' in descriptor || 'set' in descriptor) throw new TypeError('bad hold')
    } catch (error) {
      throw error instanceof TypeError ? error : new TypeError('bad hold')
    }
  }
  if (descriptor === undefined) {
    try {
      if ('horizontalHoldMs' in options) throw new TypeError('bad hold')
    } catch {
      throw new TypeError('bad hold')
    }
  }
  let direct: unknown
  try {
    direct = (options as { horizontalHoldMs?: unknown }).horizontalHoldMs
  } catch {
    throw new TypeError('bad hold')
  }
  if (descriptor === undefined) {
    if (direct !== undefined) throw new TypeError('bad hold')
    return undefined
  }
  let value: unknown
  try {
    value = (descriptor as { value?: unknown }).value
  } catch {
    throw new TypeError('bad hold')
  }
  if (direct !== value) throw new TypeError('bad hold')
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 100) {
    throw new RangeError('bad hold')
  }
  return value
}

/**
 * Strict own-data read of the experimental `acceptObservedMulticell`. Absent
 * means exact single-cell expectation. Present must be the own data value
 * `true`; getters, setters, inherited values, proxies that throw or disagree
 * with the descriptor, or any other value (including `false`) throw before
 * any read.
 */
function readAcceptObservedMulticell(options: MatchBoundInitialBotOptions): boolean | undefined {
  let descriptor: PropertyDescriptor | undefined
  try {
    descriptor = Object.getOwnPropertyDescriptor(options, 'acceptObservedMulticell')
  } catch {
    throw new TypeError('bad accept')
  }
  if (descriptor !== undefined) {
    try {
      if ('get' in descriptor || 'set' in descriptor) throw new TypeError('bad accept')
    } catch (error) {
      throw error instanceof TypeError ? error : new TypeError('bad accept')
    }
  }
  if (descriptor === undefined) {
    try {
      if ('acceptObservedMulticell' in options) throw new TypeError('bad accept')
    } catch {
      throw new TypeError('bad accept')
    }
  }
  let direct: unknown
  try {
    direct = (options as { acceptObservedMulticell?: unknown }).acceptObservedMulticell
  } catch {
    throw new TypeError('bad accept')
  }
  if (descriptor === undefined) {
    if (direct !== undefined) throw new TypeError('bad accept')
    return undefined
  }
  let value: unknown
  try {
    value = (descriptor as { value?: unknown }).value
  } catch {
    throw new TypeError('bad accept')
  }
  if (direct !== value) throw new TypeError('bad accept')
  if (value !== true) throw new TypeError('bad accept')
  return true
}

/**
 * Strict own-data read of the experimental `estimateLineClears`. Absent means
 * the existing `planObservedInitialPiece` ranking. Present must be the own data
 * value `true`; getters, setters, inherited values, proxies that throw or
 * disagree with the descriptor, or any other value (including `false`) throw
 * before any read.
 */
function readEstimateLineClears(options: MatchBoundInitialBotOptions): boolean | undefined {
  let descriptor: PropertyDescriptor | undefined
  try {
    descriptor = Object.getOwnPropertyDescriptor(options, 'estimateLineClears')
  } catch {
    throw new TypeError('bad estimate')
  }
  if (descriptor !== undefined) {
    try {
      if ('get' in descriptor || 'set' in descriptor) throw new TypeError('bad estimate')
    } catch (error) {
      throw error instanceof TypeError ? error : new TypeError('bad estimate')
    }
  }
  if (descriptor === undefined) {
    try {
      if ('estimateLineClears' in options) throw new TypeError('bad estimate')
    } catch {
      throw new TypeError('bad estimate')
    }
  }
  let direct: unknown
  try {
    direct = (options as { estimateLineClears?: unknown }).estimateLineClears
  } catch {
    throw new TypeError('bad estimate')
  }
  if (descriptor === undefined) {
    if (direct !== undefined) throw new TypeError('bad estimate')
    return undefined
  }
  let value: unknown
  try {
    value = (descriptor as { value?: unknown }).value
  } catch {
    throw new TypeError('bad estimate')
  }
  if (direct !== value) throw new TypeError('bad estimate')
  if (value !== true) throw new TypeError('bad estimate')
  return true
}

export async function runMatchBoundInitialBot(
  cdp: unknown,
  serverPort: number,
  options: MatchBoundInitialBotOptions,
  hooks: TestHooks = {},
): Promise<ObservedPieceLoopResult> {
  try {
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError()
    const { cycles, delayMs, signal } = options
    if (!Number.isSafeInteger(cycles) || cycles < 1 || cycles > 1000) throw new RangeError()
    if (
      delayMs !== undefined &&
      (!Number.isSafeInteger(delayMs) || delayMs < 250 || delayMs > 10000)
    )
      throw new RangeError()
    const { onAbortDetail } = options as { onAbortDetail?: unknown }
    if (onAbortDetail !== undefined && typeof onAbortDetail !== 'function') throw new TypeError()
    const horizontalHoldMs = readHoldMs(options)
    const acceptObservedMulticell = readAcceptObservedMulticell(options)
    if (acceptObservedMulticell === true && horizontalHoldMs === undefined) {
      throw new TypeError('bad accept without hold')
    }
    // Snapshot the opt-in estimate flag immutably before the first await; a
    // race mutation across awaits cannot change the selected planner.
    const estimateLineClears = readEstimateLineClears(options)
    const boundReader = createMatchBoundBoardReader(
      hooks.tokenReader ?? readObservedBotBoardWithToken,
      serverPort,
    )
    const isCancelled = (): boolean => {
      try {
        return signal !== undefined && signal.aborted !== false
      } catch {
        return true
      }
    }
    const guardedReader: typeof boundReader = async (connection, port) => {
      if (isCancelled()) return undefined
      const snapshot = await boundReader(connection, port)
      return isCancelled() ? undefined : snapshot
    }
    const playOne = hooks.playOne ?? playOneObservedInitial
    if (typeof playOne !== 'function') throw new TypeError()
    const notifyAborted =
      typeof onAbortDetail === 'function'
        ? (onAbortDetail as (detail: MatchBoundAbortDetail) => void)
        : undefined
    const holdOpt: { horizontalHoldMs?: number; acceptObservedMulticell?: true } =
      horizontalHoldMs === undefined
        ? {}
        : acceptObservedMulticell === true
          ? { horizontalHoldMs, acceptObservedMulticell: true as const }
          : { horizontalHoldMs }
    // When the explicit opt-in is present, guarded one-piece planning uses the
    // existing post-clear estimator instead of the default initial planner.
    // The estimator returns the same guarded `pieceType`/`targetX`/
    // `horizontalDelta` fields the shared executor validates, so no adapter
    // mapping is required; extra estimated fields are ignored by the executor.
    const estimateOpt: { planInitial?: typeof planEstimatedPostClearPiece } =
      estimateLineClears === true ? { planInitial: planEstimatedPostClearPiece } : {}
    const directPlayOne = (c: unknown, p: number): Promise<unknown> =>
      playOne(c, p, { readBoard: guardedReader, ...holdOpt, ...estimateOpt })
    const wrappedPlayOne =
      notifyAborted === undefined
        ? directPlayOne
        : async (c: unknown, p: number): Promise<unknown> => {
            const result = await playOne(c, p, {
              readBoard: guardedReader,
              ...holdOpt,
              ...estimateOpt,
            })
            // Capture only after the action returns; the hook is synchronous.
            const detail = sanitizedAbortDetail(result)
            if (detail !== undefined) {
              try {
                notifyAborted(detail)
              } catch {
                // Diagnostic hook is best-effort; never propagates.
              }
            }
            return result
          }
    return await runObservedPieceLoop(cdp, serverPort, {
      cycles,
      delayMs,
      signal,
      delay: hooks.delay,
      now: hooks.now,
      playOne: wrappedPlayOne,
    })
  } catch {
    // Configuration failures must not disclose page, CDP, or token data.
    throw new TypeError('Invalid match-bound bot configuration')
  }
}
