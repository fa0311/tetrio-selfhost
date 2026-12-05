/**
 * bot-clear-estimate.ts — EXPERIMENTAL pure offline estimated post-clear board
 * transformation for the provisional 40x10 observed board.
 *
 * SCOPE (practical, read first):
 * - Input is the SAME provisional observed snapshot shape validated by
 *   `parseObservedBotBoard` (`{ board, falling, piecesPlaced }`, board is
 *   exactly 40 rows x 10 cols, cells are `null` or a single ASCII letter,
 *   row 39 is the bottom, rows/cols increase down/right per the one isolated
 *   local observation reused in `bot-board-metrics.ts`). Nothing else is read.
 * - This file performs ONE narrow structural estimate: remove every
 *   all-occupied row (every cell !== `null`) SIMULTANEOUSLY, preserve all
 *   other rows in original top-to-bottom order, prepend that many independent
 *   fresh `null[10]` rows so the result stays exactly 40x10, then report a
 *   small sanitized aggregate. No gravity beyond the prepend, no cascade, no
 *   scoring, no garbage semantics, no rotation, no reachability, no timing.
 * - Cell letters are opaque structural markers only (validator permits any
 *   single ASCII letter or `null`). No meaning is assigned to any letter, no
 *   official TETR.IO / guideline claim is made, and no non-letter "garbage"
 *   logic exists here (non-letter cells already fail validation upstream).
 * - `falling.y` / `falling.hy` coordinate mapping is unverified and IGNORED:
 *   `falling` is only passed through the strict validator so malformed
 *   snapshots fail closed; no metric reads `y`/`hy`/`x`/`r`/`type`.
 *
 * SAFETY / NON-GOALS:
 * - Pure, optional, OFFLINE estimate only. Safe by default: importing this
 *   file performs no I/O, touches no network, clock, randomness, globals, or
 *   DOM and sends no inputs. The post-clear planner uses it in the opt-in
 *   read-only observe-board diagnostic and the separately opted-in bot-board
 *   command; the latter can send actual keys.
 * - Strictly bounded: fixed 40x10 loops only, small fixed allocations (at
 *   most 40 fresh rows + a few numbers). No recursion, no unbounded loops,
 *   no retained references to the input.
 * - Never throws for hostile input: everything runs inside `try/catch` and
 *   any malformed, sparse, accessor, symbol, cyclic, or proxy-throwing input
 *   fails closed to `undefined` (delegated to `parseObservedBotBoard`, which
 *   reads each property at most once via its data descriptor and never
 *   invokes getters). No purity is claimed against malicious proxy side
 *   effects beyond failing closed as far as descriptors allow.
 * - No mutation: the input is never written to; the post-clear board is built
 *   from fresh copies. Results are deeply frozen. The main estimate returns a
 *   SMALL aggregate only (four numbers) with NO raw board in the output.
 * - No new options: `estimatePostClearBoard(snapshot)` takes exactly one
 *   `unknown` snapshot argument. No flags, no tuning, no planner behavior.
 *
 * METRICS (structural only, same conventions as `measureObservedBoard`):
 * - `estimatedClearedRows`: count of simultaneously removed all-occupied rows.
 * - `estimatedPostClearHoles`: `null` cells with at least one occupied cell
 *   above them in the same column of the POST-CLEAR board.
 * - Column height per column: `40 - topmostOccupiedRow`, or `0` when empty.
 * - `estimatedPostClearHeightSum`: sum of the 10 post-clear column heights.
 * - `estimatedPostClearBumpiness`: sum of `|h[i+1]-h[i]|` for `i` in `0..8`.
 *
 * LIMITATIONS: single simultaneous clear pass only (no cascade / second
 * pass), order preservation is top-to-bottom with fresh empty rows on top
 * (a modeling choice, not an official rule claim), and empty-board / full-
 * board extremes are structural edge cases, not gameplay claims.
 */

import { BOT_BOARD_COLS, BOT_BOARD_ROWS, parseObservedBotBoard } from './bot-board'

/** Small frozen aggregate describing the estimated post-clear board. */
export interface EstimatedPostClearSummary {
  readonly estimatedClearedRows: number
  readonly estimatedPostClearHoles: number
  readonly estimatedPostClearHeightSum: number
  readonly estimatedPostClearBumpiness: number
}

interface BuiltPostClear {
  readonly clearedRows: number
  readonly rows: readonly (readonly (string | null)[])[]
}

/**
 * Shared internal builder: validate (detached via `parseObservedBotBoard`),
 * then simultaneously drop every row whose 10 cells are all non-null,
 * keeping all other rows in order as fresh copies and prepending one fresh
 * `null[10]` row per dropped row. Returns the cleared count plus the frozen
 * 40x10 rows, or `undefined` for malformed input. Never throws.
 */
function buildPostClear(snapshot: unknown): BuiltPostClear | undefined {
  try {
    const parsed = parseObservedBotBoard(snapshot)
    if (parsed === undefined) return undefined
    const kept: (string | null)[][] = []
    let clearedRows = 0
    for (let row = 0; row < BOT_BOARD_ROWS; row += 1) {
      const source = parsed.board[row]!
      let full = true
      for (let col = 0; col < BOT_BOARD_COLS; col += 1) {
        if (source[col] === null) {
          full = false
          break
        }
      }
      if (full) {
        clearedRows += 1
        continue
      }
      const copy: (string | null)[] = []
      for (let col = 0; col < BOT_BOARD_COLS; col += 1) copy.push(source[col]!)
      kept.push(copy)
    }
    const out: (readonly (string | null)[])[] = []
    for (let i = 0; i < clearedRows; i += 1) {
      out.push(Object.freeze(Array<string | null>(BOT_BOARD_COLS).fill(null)))
    }
    for (let i = 0; i < kept.length; i += 1) {
      out.push(Object.freeze(kept[i]!))
    }
    return { clearedRows, rows: Object.freeze(out) as readonly (readonly (string | null)[])[] }
  } catch {
    return undefined
  }
}

/**
 * Test/diagnostic-only helper: detached frozen 40x10 post-clear rows.
 *
 * Exposed ONLY so tests can assert row order directly without the main
 * estimate ever returning a raw board. Not for bot use, not wired anywhere.
 * Returns `undefined` for any malformed input (fail closed, never throws).
 */
export function buildEstimatedPostClearRowsForTest(
  snapshot: unknown,
): readonly (readonly (string | null)[])[] | undefined {
  const built = buildPostClear(snapshot)
  return built === undefined ? undefined : built.rows
}

function bumpinessOf(columnHeights: readonly number[]): number {
  let total = 0
  for (let i = 0; i + 1 < columnHeights.length; i += 1) {
    total += Math.abs(columnHeights[i]! - columnHeights[i + 1]!)
  }
  return total
}

/**
 * Pure offline estimate of the post-clear board aggregate.
 *
 * Validates `snapshot` via `parseObservedBotBoard` (detached), removes all
 * fully occupied rows simultaneously, rebuilds a detached 40x10 board with
 * fresh empty rows prepended, and measures holes/height-sum/bumpiness of
 * THAT board. Returns a deeply frozen 4-number summary, or `undefined` for
 * any malformed input. Never mutates, never performs I/O, never touches
 * `falling` coordinates.
 */
export function estimatePostClearBoard(snapshot: unknown): EstimatedPostClearSummary | undefined {
  try {
    const built = buildPostClear(snapshot)
    if (built === undefined) return undefined
    const rows = built.rows
    const columnHeights = Array<number>(BOT_BOARD_COLS).fill(0)
    let holes = 0
    for (let row = 0; row < BOT_BOARD_ROWS; row += 1) {
      const source = rows[row]!
      for (let col = 0; col < BOT_BOARD_COLS; col += 1) {
        if (source[col] !== null) {
          if (columnHeights[col] === 0) columnHeights[col] = BOT_BOARD_ROWS - row
        } else if (columnHeights[col] !== 0) {
          holes += 1
        }
      }
    }
    let heightSum = 0
    for (let col = 0; col < BOT_BOARD_COLS; col += 1) heightSum += columnHeights[col]!
    const bumpiness = bumpinessOf(columnHeights)
    return Object.freeze({
      estimatedClearedRows: built.clearedRows,
      estimatedPostClearHoles: holes,
      estimatedPostClearHeightSum: heightSum,
      estimatedPostClearBumpiness: bumpiness,
    })
  } catch {
    return undefined
  }
}
