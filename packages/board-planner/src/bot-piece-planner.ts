/**
 * bot-piece-planner.ts — EXPERIMENTAL pure provisional structural planner for
 * seven observed initial r=0 footprints (j/l/s/i/t/o/z). It powers an opt-in
 * diagnostic and experimental one-piece input; it is not a complete game engine.
 *
 * PROVISIONAL SEMANTICS + ROW-ASSOCIATION UNCERTAINTY (read first):
 * - Source observations were independently network-isolated two-browser
 *   snapshots via `readObservedBotBoard` normalized copies: manual `Space`
 *   presses only, no rotations, no horizontal movement, `x=4` throughout.
 * - For each of the 7 shapes the initial reading and the final reading showed
 *   `piecesPlaced + 1` and exactly four new cells, with no removed cells and
 *   no line clear. The four new cells are recorded below as r=0 offsets
 *   relative to `(row-bottom, col-x)`.
 * - All seven shapes rest on exactly one isolated one-match observation each.
 *   Initial and final readings were 5-7s apart WITH gravity still running
 *   (5.2-7.2s in the source snapshots; ~6.6s for the later z trial: reading
 *   z/r0/x4/pieces3, then one manual `Space`, then after ~6.6s pieces4 with
 *   exactly four new `z` cells, no removals, no clear), so which falling piece
 *   produced the four new cells is PLAUSIBLE but NOT authoritative: the piece
 *   could have drifted/fallen between reads and the row association is
 *   approximate. An earlier isolated L x3 trial with `ArrowLeft` matched the
 *   same L offsets, which raises confidence slightly without removing the
 *   uncertainty.
 * - Treat every offset, landing row, and plan below as a PROVISIONAL LOCAL
 *   SNAPSHOT STRUCTURAL APPROXIMATION only: useful for offline reasoning about
 *   footprints, not a claim about official physics, timing, scoring, mapping
 *   of `y`/`hy`, wall kicks, reachability, garbage, clears, or line-clear
 *   simulation. Nonauthoritative: no physics, no line-clear semantics, no
 *   reachability, no keys are ever sent (read-only diagnostic estimate only).
 * - `z` offsets are `[(-1,-1),(-1,0),(0,0),(0,1)]` from the later isolated
 *   two-browser local snapshot described above (unmodified snapshot read).
 *   Only r=0 is implemented for `z`; no other rotation is inferred.
 * - Unknown lowercase `q`, uppercase letters, and any other unlisted type,
 *   rotation, or non-integer/out-of-footprint `x` fail closed. Original L
 *   exact semantics are unchanged and helper data stays deeply frozen.
 *
 * Browser-shaped board facts reused from the L-only approximation:
 * - Board is `Array(40)` rows x `Array(10)` cols, row 39 is the bottom, row
 *   and col increase down/right.
 * - `hy`/`y` coordinate mapping is unverified and ignored here (structural
 *   placeholders `y=b, hy=b` are passed to the metrics helper only because
 *   its validator requires the fields; metrics depend on the board alone).
 *
 * Approximation contract (`planObservedInitialPiece`):
 * - Strictly validates via existing `parseObservedBotBoard`; fail closed on
 *   any malformed input (getters/proxies/symbols/cycles rejected by parser).
 * - Accepts only lowercase `type` in `j/l/s/i/t/o/z`, `r===0`, integer `x`
 *   inside the per-piece candidate range derived from that piece's column
 *   offsets (keeps every footprint cell inside `0..9`). Anything else —
 *   including `q`, uppercase, unknown letters, rotations, fractional/NaN/
 *   out-of-range `x` — yields `undefined`.
 * - Pure structural VERTICAL DROP APPROXIMATION per candidate `targetX`:
 *   start with the topmost legal bottom row (`1` for shapes with a `-1` row
 *   offset, `0` for I whose offsets are all row `0`), require all 4 shape
 *   cells within `0..39`/`0..9` and empty (`null`); discard the candidate on
 *   initial collision. Otherwise advance `b` downward while ALL cells of
 *   `b+1` stay within bounds and empty, stopping before collision/floor.
 *   Max `b` is 39. No clears, no rotation, no lateral reachability, no `y`
 *   mapping, no score, no official game rules.
 * - For each surviving candidate, build a detached predicted board by copying
 *   rows and writing the piece letter at the 4 cells (never mutates input),
 *   then measure with existing `measureObservedBoard` on
 *   `{ board: predicted, falling: { type, r:0, x:targetX, y:b, hy:b },
 *   piecesPlaced }`. If measurement fails, discard.
 * - Metrics: `fullRows` = complete rows WITH rows still in place (no
 *   line-clear simulation, no post-clear semantics), `holes`, `heightSum` =
 *   sum of `columnHeights`, `bumpiness` = sum of `|h[i+1]-h[i]|` for `i` in
 *   `0..8`.
 * - Deterministic lexicographic best: maximize `fullRows`, then minimize
 *   `holes`, then minimize `heightSum`, then minimize `bumpiness`, then
 *   minimize horizontal movement `|targetX-actualX|`, then lower `targetX`.
 * - Output is a small frozen plan only (`pieceType`, `targetX`,
 *   `horizontalDelta`, `projectedLandingBottomRow`, `projectedFullRows`,
 *   `projectedHoles`, `projectedHeightSum`, optional `reason`); no board or
 *   references are returned, no input is attempted, no globals or side
 *   effects at import.
 *
 * Explicit non-goals: movement reachability, lateral collision, SRS/rotation,
 * timing, scoring, garbage, levels, line-clear simulation, `y`/`hy` mapping,
 * and any real bot use. No I/O, no network, no randomness, no clock, no
 * globals, no logging.
 */

import { BOT_BOARD_COLS, BOT_BOARD_ROWS, parseObservedBotBoard } from './bot-board'
import { measureObservedBoard } from './bot-board-metrics'

/** Observed initial piece types (lowercase only; seven provisionally observed). */
export type ObservedInitialPieceType = 'j' | 'l' | 's' | 'i' | 't' | 'o' | 'z'

/** One `[dRow, dCol]` offset around `(landingBottomRow, targetX)`. */
export type ObservedInitialOffset = readonly [number, number]

/**
 * Provisional observed r=0 offsets per piece, as `[dRow, dCol]` pairs around
 * `(landingBottomRow, targetX)`. Deeply frozen. Structural approximations
 * only — see the header note on row-association uncertainty.
 *
 * - j: `[(-1,-1),(0,-1),(0,0),(0,1)]`
 * - l: `[(-1,1),(0,-1),(0,0),(0,1)]`
 * - s: `[(-1,0),(-1,1),(0,-1),(0,0)]`
 * - i: `[(0,-1),(0,0),(0,1),(0,2)]` (flat row only, bottom row may be 0)
 * - t: `[(-1,0),(0,-1),(0,0),(0,1)]`
 * - o: `[(-1,0),(-1,1),(0,0),(0,1)]`
 * - z: `[(-1,-1),(-1,0),(0,0),(0,1)]` (later isolated z/r0/x4 observation:
 *   pieces3 -> one manual Space -> ~6.6s later pieces4, exactly four new `z`
 *   cells, no removals/clear; row association approximate; r0 only)
 */
export const OBSERVED_INITIAL_OFFSETS: Record<
  ObservedInitialPieceType,
  readonly (readonly [number, number])[]
> = Object.freeze({
  j: Object.freeze([
    Object.freeze([-1, -1]),
    Object.freeze([0, -1]),
    Object.freeze([0, 0]),
    Object.freeze([0, 1]),
  ] as unknown as readonly (readonly [number, number])[]),
  l: Object.freeze([
    Object.freeze([-1, 1]),
    Object.freeze([0, -1]),
    Object.freeze([0, 0]),
    Object.freeze([0, 1]),
  ] as unknown as readonly (readonly [number, number])[]),
  s: Object.freeze([
    Object.freeze([-1, 0]),
    Object.freeze([-1, 1]),
    Object.freeze([0, -1]),
    Object.freeze([0, 0]),
  ] as unknown as readonly (readonly [number, number])[]),
  i: Object.freeze([
    Object.freeze([0, -1]),
    Object.freeze([0, 0]),
    Object.freeze([0, 1]),
    Object.freeze([0, 2]),
  ] as unknown as readonly (readonly [number, number])[]),
  t: Object.freeze([
    Object.freeze([-1, 0]),
    Object.freeze([0, -1]),
    Object.freeze([0, 0]),
    Object.freeze([0, 1]),
  ] as unknown as readonly (readonly [number, number])[]),
  o: Object.freeze([
    Object.freeze([-1, 0]),
    Object.freeze([-1, 1]),
    Object.freeze([0, 0]),
    Object.freeze([0, 1]),
  ] as unknown as readonly (readonly [number, number])[]),
  z: Object.freeze([
    Object.freeze([-1, -1]),
    Object.freeze([-1, 0]),
    Object.freeze([0, 0]),
    Object.freeze([0, 1]),
  ] as unknown as readonly (readonly [number, number])[]),
})

function isObservedInitialPieceType(value: unknown): value is ObservedInitialPieceType {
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

/**
 * Topmost legal bottom row for a piece: `0` for I (all offsets sit on row 0,
 * so no upper block exists), `1` for every other observed shape (each has a
 * `-1` row offset that would leave the board at bottom row 0).
 */
export function observedInitialStartBottomRow(pieceType: ObservedInitialPieceType): number {
  const offsets = OBSERVED_INITIAL_OFFSETS[pieceType]!
  for (let i = 0; i < offsets.length; i += 1) {
    if (offsets[i]![0] === -1) return 1
  }
  return 0
}

/**
 * Candidate horizontal range derived from a piece's column offsets so every
 * footprint cell stays inside columns `0..9`:
 * `minX = -minDCol`, `maxX = (COLS-1) - maxDCol`.
 */
export function observedInitialXRange(pieceType: ObservedInitialPieceType): {
  readonly minX: number
  readonly maxX: number
} {
  const offsets = OBSERVED_INITIAL_OFFSETS[pieceType]!
  let minDCol = Infinity
  let maxDCol = -Infinity
  for (let i = 0; i < offsets.length; i += 1) {
    const dc = offsets[i]![1]!
    if (dc < minDCol) minDCol = dc
    if (dc > maxDCol) maxDCol = dc
  }
  return Object.freeze({ minX: 0 - minDCol, maxX: BOT_BOARD_COLS - 1 - maxDCol })
}

/** Small frozen placement plan (numbers + piece identity + optional reason). */
export interface ObservedInitialPiecePlan {
  readonly pieceType: ObservedInitialPieceType
  readonly targetX: number
  readonly horizontalDelta: number
  readonly projectedLandingBottomRow: number
  readonly projectedFullRows: number
  readonly projectedHoles: number
  readonly projectedHeightSum: number
  readonly reason?: string
}

/**
 * Pure helper: 4 cells for `(pieceType, targetX, bottomRow)`, or `undefined`
 * for any unknown piece or out-of-range input. Returns a fresh array of fresh
 * pairs (never shared).
 */
export function observedInitialPieceCells(
  pieceType: unknown,
  targetX: number,
  bottomRow: number,
): readonly (readonly [number, number])[] | undefined {
  if (!isObservedInitialPieceType(pieceType)) return undefined
  if (!Number.isInteger(targetX) || !Number.isInteger(bottomRow)) return undefined
  const range = observedInitialXRange(pieceType)
  if (targetX < range.minX || targetX > range.maxX) return undefined
  const startRow = observedInitialStartBottomRow(pieceType)
  if (bottomRow < startRow || bottomRow >= BOT_BOARD_ROWS) return undefined
  const offsets = OBSERVED_INITIAL_OFFSETS[pieceType]!
  const cells: [number, number][] = []
  for (let i = 0; i < offsets.length; i += 1) {
    const row = bottomRow + offsets[i]![0]!
    const col = targetX + offsets[i]![1]!
    if (row < 0 || row >= BOT_BOARD_ROWS || col < 0 || col >= BOT_BOARD_COLS) return undefined
    cells.push([row, col])
  }
  if (cells.length !== 4) return undefined
  return cells
}

function isFree(
  board: readonly (readonly (string | null)[])[],
  cells: readonly (readonly [number, number])[],
): boolean {
  for (let i = 0; i < cells.length; i += 1) {
    const cell = cells[i]!
    const row = cell[0]
    const col = cell[1]
    if (row < 0 || row >= BOT_BOARD_ROWS || col < 0 || col >= BOT_BOARD_COLS) return false
    if (board[row]![col] !== null) return false
  }
  return true
}

function bumpinessOf(columnHeights: readonly number[]): number {
  let total = 0
  for (let i = 0; i + 1 < columnHeights.length; i += 1) {
    total += Math.abs(columnHeights[i]! - columnHeights[i + 1]!)
  }
  return total
}

function heightSumOf(columnHeights: readonly number[]): number {
  let total = 0
  for (let i = 0; i < columnHeights.length; i += 1) total += columnHeights[i]!
  return total
}

/**
 * Pure deterministic structural VERTICAL DROP APPROXIMATION for the seven
 * observed initial r=0 footprints.
 *
 * Returns a frozen {@link ObservedInitialPiecePlan} for the lexicographically
 * best candidate, or `undefined` when input is malformed, the type/rotation/
 * position is not an observed lowercase r=0 footprint in its candidate range,
 * or no candidate survives the drop. Never throws for hostile input (fail
 * closed), never mutates input, never performs I/O, never touches globals.
 */
export function planObservedInitialPiece(snapshot: unknown): ObservedInitialPiecePlan | undefined {
  let parsed: ReturnType<typeof parseObservedBotBoard>
  try {
    parsed = parseObservedBotBoard(snapshot)
  } catch {
    return undefined
  }
  if (parsed === undefined) return undefined
  const falling = parsed.falling
  if (!isObservedInitialPieceType(falling.type)) return undefined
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
    fullRows: number
    holes: number
    heightSum: number
    bumpiness: number
  }
  let best: Candidate | undefined

  for (let targetX = range.minX; targetX <= range.maxX; targetX += 1) {
    const start = observedInitialPieceCells(pieceType, targetX, startRow)
    if (start === undefined) continue
    if (!isFree(parsed.board, start)) continue
    let bottom = startRow
    while (bottom + 1 < BOT_BOARD_ROWS) {
      const next = observedInitialPieceCells(pieceType, targetX, bottom + 1)
      if (next === undefined) break
      if (!isFree(parsed.board, next)) break
      bottom += 1
    }
    const cells = observedInitialPieceCells(pieceType, targetX, bottom)
    if (cells === undefined) continue
    if (!isFree(parsed.board, cells)) continue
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
      predicted[r]![c] = pieceType
    }
    let metrics: ReturnType<typeof measureObservedBoard>
    try {
      metrics = measureObservedBoard({
        board: predicted,
        falling: { type: pieceType, r: 0, x: targetX, y: bottom, hy: bottom },
        piecesPlaced: parsed.piecesPlaced,
      })
    } catch {
      continue
    }
    if (metrics === undefined) continue
    const heightSum = heightSumOf(metrics.columnHeights)
    const bumpiness = bumpinessOf(metrics.columnHeights)
    const candidate: Candidate = {
      targetX,
      bottom,
      fullRows: metrics.fullRows,
      holes: metrics.holes,
      heightSum,
      bumpiness,
    }
    if (best === undefined) {
      best = candidate
      continue
    }
    const move = Math.abs(targetX - actualX)
    const bestMove = Math.abs(best.targetX - actualX)
    let better = false
    if (candidate.fullRows !== best.fullRows) {
      better = candidate.fullRows > best.fullRows
    } else if (candidate.holes !== best.holes) {
      better = candidate.holes < best.holes
    } else if (candidate.heightSum !== best.heightSum) {
      better = candidate.heightSum < best.heightSum
    } else if (candidate.bumpiness !== best.bumpiness) {
      better = candidate.bumpiness < best.bumpiness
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
    `fullRows=${best.fullRows} holes=${best.holes} ` +
    `heightSum=${best.heightSum} bumpiness=${best.bumpiness}`
  return Object.freeze({
    pieceType,
    targetX: best.targetX,
    horizontalDelta: best.targetX - actualX,
    projectedLandingBottomRow: best.bottom,
    projectedFullRows: best.fullRows,
    projectedHoles: best.holes,
    projectedHeightSum: best.heightSum,
    reason,
  })
}
