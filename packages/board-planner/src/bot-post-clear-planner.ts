/**
 * bot-post-clear-planner.ts — EXPERIMENTAL pure offline estimated post-clear
 * structural planner for seven observed initial r=0 footprints (j/l/s/i/t/o/z).
 * It is a pure, opt-in estimate, not a complete game engine. The read-only
 * observe-board diagnostic and explicitly enabled bot-board can call it.
 *
 * PROVISIONAL SEMANTICS + ROW-ASSOCIATION UNCERTAINTY (read first):
 * - Reuses the SAME provisional r=0 footprint approximation as
 *   `src/bot-piece-planner.ts`: seven lowercase shapes with one isolated
 *   one-match observation each (`piecesPlaced + 1`, exactly four new cells,
 *   no removals/clear), initial/final reads 5-7s apart with gravity running,
 *   so piece↔cell association and row association are PLAUSIBLE but NOT
 *   authoritative. Offsets, landing rows, and drops below are PROVISIONAL
 *   LOCAL SNAPSHOT STRUCTURAL APPROXIMATIONS only.
 * - Per-candidate VERTICAL DROP APPROXIMATION is duplicated carefully here
 *   (not shared control flow): start at the topmost legal bottom row (`1`
 *   for shapes with a `-1` row offset, `0` for flat I), require all 4 cells
 *   inside `0..39`/`0..9` and empty (`null`), discard on initial collision,
 *   otherwise advance `b` downward while ALL cells of `b+1` stay in bounds
 *   and empty, stopping before collision/floor. Max `b` is 39. The loop is
 *   strictly bounded (at most 40 advances) with strict row/col checks on
 *   every cell; no mutation of the input ever occurs.
 * - For each surviving candidate a detached predicted board is built (fresh
 *   row copies + 4 stamped cells), then TWO pure offline measurements are
 *   taken on that predicted board: pre-clear `fullRows` via existing
 *   `measureObservedBoard`, and post-clear holes/height-sum/bumpiness via the
 *   new pure `estimatePostClearBoard` (simultaneous removal of every
 *   all-occupied row, order preserved, fresh empty rows prepended, single
 *   pass, no cascade). No clears are simulated beyond that one estimate.
 * - Deterministic lexicographic best: maximize pre-clear `fullRows`, then
 *   minimize post-clear holes, then minimize post-clear height-sum, then
 *   minimize post-clear bumpiness, then minimize horizontal movement
 *   `|targetX - actualX|`, then lower `targetX`.
 * - Output is a small frozen scalar summary ONLY with unambiguous
 *   `estimated...` / `projected...` names; no raw board, no input keys, no
 *   network identifiers, no references are returned.
 *
 * VALIDATION (fail closed, no getters):
 * - Strictly validates via existing `parseObservedBotBoard` (detached,
 *   descriptor-only reads; getters/proxies/symbols/cycles rejected without
 *   invocation as far as descriptors allow). Never throws for hostile input.
 * - Accepts only lowercase `type` in `j/l/s/i/t/o/z`, `r === 0`, integer `x`
 *   inside the per-piece candidate range from `observedInitialXRange` (keeps
 *   every footprint cell inside `0..9`). Anything else — including `q`,
 *   uppercase, unknown letters, rotations, fractional/NaN/out-of-footprint
 *   `x` — yields `undefined`. `y`/`hy`/`piecesPlaced` are validated but
 *   otherwise ignored except pass-through to the metric helpers.
 *
 * REUSED HELPERS (imported, not redefined):
 * - `observedInitialPieceCells`, `observedInitialXRange`,
 *   `observedInitialStartBottomRow` from `src/bot-piece-planner.ts`.
 * - NOTE: `src/bot-piece-planner.ts` does NOT export its
 *   `isObservedInitialPieceType` guard, so a narrow local copy is used here
 *   (exact `j/l/s/i/t/o/z` string equality only).
 * - `parseObservedBotBoard` from `src/bot-board.ts`,
 *   `measureObservedBoard` from `src/bot-board-metrics.ts` (pre-clear
 *   full-row count), `estimatePostClearBoard` from
 *   `src/bot-clear-estimate.ts` (post-clear holes/height/bumpiness).
 *
 * ASSUMPTIONS (also summarized in every `reason` string):
 * - Static-board vertical drop only; no SRS/rotation, no lateral
 *   reachability, no wall kicks, no timing, no `y`/`hy` mapping.
 * - Single simultaneous post-clear pass only (fresh empty rows on top, order
 *   preserved); not an official clear rule, no cascade/second pass.
 * - Cell letters are opaque structural markers only; no meaning assigned.
 *
 * EXPLICIT NON-GOALS (not claimed, not implemented):
 * - No official physics, no reachability, no rotation/movement planning, no
 *   Bot control or key input, no scoring, no garbage, no tower/level logic.
 * - No line-clear simulation beyond the single post-clear estimate, no
 *   cascade, no statistics beyond the frozen summary.
 * - NOT wired to the default `planObservedInitialPiece` planner or server.
 *   The opt-in `observe-board` diagnostic and `bot-board` can call it; the
 *   latter can send actual keys. Importing this file performs no I/O and
 *   touches no network, clock, randomness, globals, DOM, or logging.
 *
 * SAFETY BOUNDS:
 * - Fixed 40x10 loops only, small fixed allocations (one predicted board +
 *   helpers per candidate, at most 8-9 candidates), no recursion, no
 *   unbounded loops (drop capped at 40 steps), no retained references.
 * - Results are deeply frozen (`Object.freeze`); input is never written to.
 *
 * LIMITATIONS:
 * - Provisional footprints (one observation per shape, approximate rows).
 * - Post-clear estimate is a modeling choice (simultaneous + prepend),
 *   not an official rule; empty/full-board extremes are structural edges.
 * - High isolated blocks produce high landings by construction (vertical
 *   drop stops at the first collision from the top); this can differ from
 *   any real game drop and from the pre-clear planner ranking by design.
 * - No purity is claimed against malicious proxy side effects beyond
 *   failing closed as far as descriptors allow.
 */

import { BOT_BOARD_COLS, BOT_BOARD_ROWS, parseObservedBotBoard } from './bot-board'
import { measureObservedBoard } from './bot-board-metrics'
import { estimatePostClearBoard } from './bot-clear-estimate'
import {
  observedInitialPieceCells,
  observedInitialStartBottomRow,
  observedInitialXRange,
  type ObservedInitialPieceType,
} from './bot-piece-planner'

/** Narrow local guard (mirrors the unexported guard in bot-piece-planner). */
function isEstimatedPostClearPieceType(value: unknown): value is ObservedInitialPieceType {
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

/** Small frozen estimated post-clear plan (scalars + optional reason only). */
export interface EstimatedPostClearPiecePlan {
  readonly pieceType: ObservedInitialPieceType
  readonly targetX: number
  readonly horizontalDelta: number
  readonly projectedLandingBottomRow: number
  readonly estimatedPreClearFullRows: number
  readonly estimatedPostClearHoles: number
  readonly estimatedPostClearHeightSum: number
  readonly estimatedPostClearBumpiness: number
  readonly reason?: string
}

function isFreeBoardCell(
  board: readonly (readonly (string | null)[])[],
  cells: readonly (readonly [number, number])[],
): boolean {
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i]!
    const row = cell[0]
    const col = cell[1]
    if (!Number.isInteger(row) || !Number.isInteger(col)) return false
    if (row < 0 || row >= BOT_BOARD_ROWS || col < 0 || col >= BOT_BOARD_COLS) return false
    if (board[row]![col] !== null) return false
  }
  return true
}

/**
 * Pure offline estimated post-clear planner for the seven observed initial
 * r=0 footprints.
 *
 * Mirrors the bounded vertical-drop candidate generation of
 * `planObservedInitialPiece`, then ranks by pre-clear full rows
 * (`measureObservedBoard`) followed by post-clear holes/height/bumpiness
 * (`estimatePostClearBoard`), movement distance, and `targetX`.
 *
 * Returns a frozen {@link EstimatedPostClearPiecePlan} for the
 * lexicographically best candidate, or `undefined` for malformed input,
 * unobserved type/rotation/position, or no surviving candidate. Never throws
 * for hostile input (fail closed), never mutates input, never performs I/O.
 */
export function planEstimatedPostClearPiece(
  snapshot: unknown,
): EstimatedPostClearPiecePlan | undefined {
  try {
    let parsed: ReturnType<typeof parseObservedBotBoard>
    try {
      parsed = parseObservedBotBoard(snapshot)
    } catch {
      return undefined
    }
    if (parsed === undefined) return undefined
    const falling = parsed.falling
    if (!isEstimatedPostClearPieceType(falling.type)) return undefined
    if (falling.r !== 0) return undefined
    const pieceType = falling.type
    const range = observedInitialXRange(pieceType)
    const actualX = falling.x
    if (!Number.isInteger(actualX) || actualX < range.minX || actualX > range.maxX) {
      return undefined
    }
    const startRow = observedInitialStartBottomRow(pieceType)

    interface Candidate {
      targetX: number
      bottom: number
      preFullRows: number
      postHoles: number
      postHeightSum: number
      postBumpiness: number
    }
    let best: Candidate | undefined

    for (let targetX = range.minX; targetX <= range.maxX; targetX += 1) {
      const start = observedInitialPieceCells(pieceType, targetX, startRow)
      if (start === undefined) continue
      if (!isFreeBoardCell(parsed.board, start)) continue
      let bottom = startRow
      // Strictly bounded vertical drop: at most 40 single-row advances,
      // every next-footprint strictly bounds-checked, no mutation.
      for (let step = 0; step < 40; step += 1) {
        if (bottom + 1 >= BOT_BOARD_ROWS) break
        const next = observedInitialPieceCells(pieceType, targetX, bottom + 1)
        if (next === undefined) break
        if (!isFreeBoardCell(parsed.board, next)) break
        bottom += 1
      }
      const cells = observedInitialPieceCells(pieceType, targetX, bottom)
      if (cells === undefined) continue
      if (!isFreeBoardCell(parsed.board, cells)) continue
      // Detached predicted board: copy every row, then stamp the piece letter.
      const predicted: (string | null)[][] = []
      for (let row = 0; row < BOT_BOARD_ROWS; row += 1) {
        const source = parsed.board[row]!
        const copy: (string | null)[] = []
        for (let col = 0; col < BOT_BOARD_COLS; col += 1) copy.push(source[col]!)
        predicted.push(copy)
      }
      for (let i = 0; i < cells.length; i += 1) {
        const r = cells[i]![0]
        const c = cells[i]![1]
        if (r < 0 || r >= BOT_BOARD_ROWS || c < 0 || c >= BOT_BOARD_COLS) {
          predicted.length = 0
          break
        }
        predicted[r]![c] = pieceType
      }
      if (predicted.length !== BOT_BOARD_ROWS) continue
      let pre: ReturnType<typeof measureObservedBoard>
      try {
        pre = measureObservedBoard({
          board: predicted,
          falling: { type: pieceType, r: 0, x: targetX, y: bottom, hy: bottom },
          piecesPlaced: parsed.piecesPlaced,
        })
      } catch {
        continue
      }
      if (pre === undefined) continue
      let post: ReturnType<typeof estimatePostClearBoard>
      try {
        post = estimatePostClearBoard({
          board: predicted,
          falling: { type: pieceType, r: 0, x: targetX, y: bottom, hy: bottom },
          piecesPlaced: parsed.piecesPlaced,
        })
      } catch {
        continue
      }
      if (post === undefined) continue
      const candidate: Candidate = {
        targetX,
        bottom,
        preFullRows: pre.fullRows,
        postHoles: post.estimatedPostClearHoles,
        postHeightSum: post.estimatedPostClearHeightSum,
        postBumpiness: post.estimatedPostClearBumpiness,
      }
      if (best === undefined) {
        best = candidate
        continue
      }
      const move = Math.abs(targetX - actualX)
      const bestMove = Math.abs(best.targetX - actualX)
      let better = false
      if (candidate.preFullRows !== best.preFullRows) {
        better = candidate.preFullRows > best.preFullRows
      } else if (candidate.postHoles !== best.postHoles) {
        better = candidate.postHoles < best.postHoles
      } else if (candidate.postHeightSum !== best.postHeightSum) {
        better = candidate.postHeightSum < best.postHeightSum
      } else if (candidate.postBumpiness !== best.postBumpiness) {
        better = candidate.postBumpiness < best.postBumpiness
      } else if (move !== bestMove) {
        better = move < bestMove
      } else {
        better = candidate.targetX < best.targetX
      }
      if (better) best = candidate
    }

    if (best === undefined) return undefined
    const reason =
      `${pieceType} r0 ${actualX}->${best.targetX} drop to row ${best.bottom} ` +
      `preFullRows=${best.preFullRows} postHoles=${best.postHoles} ` +
      `postHeightSum=${best.postHeightSum} postBumpiness=${best.postBumpiness} ` +
      `(vertical drop approx + simultaneous post-clear estimate; no physics/reachability/rotation/scoring/garbage; heuristic only)`
    return Object.freeze({
      pieceType,
      targetX: best.targetX,
      horizontalDelta: best.targetX - actualX,
      projectedLandingBottomRow: best.bottom,
      estimatedPreClearFullRows: best.preFullRows,
      estimatedPostClearHoles: best.postHoles,
      estimatedPostClearHeightSum: best.postHeightSum,
      estimatedPostClearBumpiness: best.postBumpiness,
      reason,
    })
  } catch {
    return undefined
  }
}
