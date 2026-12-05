/**
 * bot-l-planner.ts — EXPERIMENTAL pure structural L (r=0) vertical-drop approximation.
 *
 * Browser evidence (independently network-isolated anonymous local matches):
 * - Board is `Array(40)` rows x `Array(10)` cols, row 39 is the bottom,
 *   row and col increase down/right.
 * - One initially empty board with falling `type='l'`, rotation `r=0`, `x=4`
 *   and one hard drop locked exactly cells `(38,5)`, `(39,3)`, `(39,4)`,
 *   `(39,5)`.
 * - In a second match with an existing stack, after a single observed move to
 *   `x=3`, the newly occupied cells were `(27,4)`, `(28,2)`, `(28,3)`,
 *   `(28,4)` with no line clear. Natural gravity was also active.
 * - Tested shape offsets around the horizontal center `x` at the landing
 *   bottom row `b`: `(-1,+1)`, `(0,-1)`, `(0,0)`, `(0,+1)`, i.e. cells
 *   `(b-1,x+1)`, `(b,x-1)`, `(b,x)`, `(b,x+1)`.
 * - `hy` at observation was 26 and is explicitly NOT verified as final
 *   landing; `y` coordinate mapping is unverified, so both are ignored here.
 *
 * Explicitly unverified (not claimed): all other shapes, all other rotations,
 * `y` mapping, wall kicks, lateral movement, height limits, garbage blocks,
 * line-clear semantics, official physics, timing, and scoring. This file is a
 * narrow structural approximation only and is NOT a game simulation or
 * official. An experimental one-piece driver may use it; it is not a complete
 * continuous bot strategy.
 *
 * Approximation contract (`planObservedL`):
 * - Strictly validates via existing `parseObservedBotBoard`; fail closed on
 *   any malformed input (getters/proxies/symbols/cycles rejected by parser).
 * - Accepts only lowercase `type='l'`, `r===0`, integer `x` in `1..8`;
 *   anything else yields `undefined` (bounds `1..8` keep the `x-1..x+1`
 *   footprint inside `0..9`).
 * - Pure structural VERTICAL DROP APPROXIMATION per candidate `x` in `1..8`:
 *   start with bottom row `b=1`, require all 4 shape cells within `0..39`
 *   and empty (`null`); if the initial position collides the candidate is
 *   discarded. Otherwise advance `b` downward while ALL cells of `b+1` stay
 *   within `0..39` and empty, stopping before collision/floor. Max `b` is 39.
 * - For each surviving candidate, build a detached predicted board by copying
 *   rows and writing `'l'` at the 4 cells (never mutates input), then measure
 *   with existing `measureObservedBoard` on
 *   `{ board: predicted, falling: { type:'l', r:0, x:targetX, y:b, hy:b },
 *   piecesPlaced }` (falling/placed values are structural placeholders only;
 *   metrics depend on the board alone). If measurement fails, discard.
 * - Metrics: `fullRows` = complete rows, `holes`, `heightSum` = sum of
 *   `columnHeights`, `bumpiness` = sum of `|h[i+1]-h[i]|` for `i` in `0..8`.
 * - Drop/score semantics: the recomputed metrics use the post-placement board
 *   WITH full rows still in place; no line-clear simulation, no post-clear
 *   board semantics, no scoring, and no clearing are performed.
 * - Deterministic lexicographic best: maximize `fullRows`, then minimize
 *   `holes`, then minimize `heightSum`, then minimize `bumpiness`, then
 *   minimize horizontal movement `|targetX-actualX|`, then lower `targetX`.
 * - Output is a small frozen plan only; no board or references are returned,
 *   no input is attempted, no globals or side effects at import.
 *
 * Explicit non-goals: movement reachability, lateral collision, SRS/rotation,
 * timing, scoring, garbage, levels, line-clear simulation, and a complete bot.
 * No I/O, no network, no randomness, no clock, no globals.
 */

import { BOT_BOARD_COLS, BOT_BOARD_ROWS, parseObservedBotBoard } from './bot-board'
import { measureObservedBoard } from './bot-board-metrics'

/** Lowest candidate horizontal center (keeps `x-1 >= 0`). */
export const OBSERVED_L_MIN_X = 1

/** Highest candidate horizontal center (keeps `x+1 <= 9`). */
export const OBSERVED_L_MAX_X = 8

/**
 * Observed L r=0 offsets as `[dRow, dCol]` around `(landingBottomRow, targetX)`.
 * Frozen; structural only, no physics claim.
 */
export const OBSERVED_L_OFFSETS: readonly (readonly [number, number])[] = Object.freeze([
  Object.freeze([-1, 1]),
  Object.freeze([0, -1]),
  Object.freeze([0, 0]),
  Object.freeze([0, 1]),
] as unknown as readonly (readonly [number, number])[])

/** Small frozen placement plan (numbers + optional reason only). */
export interface ObservedLPlan {
  readonly targetX: number
  readonly horizontalDelta: number
  readonly projectedLandingBottomRow: number
  readonly projectedFullRows: number
  readonly projectedHoles: number
  readonly projectedHeightSum: number
  readonly reason?: string
}

/**
 * Pure helper: 4 L cells for `(targetX, bottomRow)`, or `undefined` for any
 * out-of-range input. Returns a fresh array of fresh pairs (never shared).
 */
export function observedLCells(
  targetX: number,
  bottomRow: number,
): readonly (readonly [number, number])[] | undefined {
  if (!Number.isInteger(targetX) || targetX < OBSERVED_L_MIN_X || targetX > OBSERVED_L_MAX_X) {
    return undefined
  }
  if (!Number.isInteger(bottomRow) || bottomRow < 1 || bottomRow >= BOT_BOARD_ROWS) {
    return undefined
  }
  const cells: [number, number][] = [
    [bottomRow - 1, targetX + 1],
    [bottomRow, targetX - 1],
    [bottomRow, targetX],
    [bottomRow, targetX + 1],
  ]
  for (const [row, col] of cells) {
    if (row < 0 || row >= BOT_BOARD_ROWS || col < 0 || col >= BOT_BOARD_COLS) return undefined
  }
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
 * Pure deterministic structural vertical-drop approximation for L r=0.
 *
 * Returns a frozen {@link ObservedLPlan} for the lexicographically best
 * candidate, or `undefined` when input is malformed, not L r=0 x in 1..8, or
 * no candidate survives the drop. Never throws for hostile input (fail
 * closed), never mutates input, never performs I/O, never touches globals.
 */
export function planObservedL(snapshot: unknown): ObservedLPlan | undefined {
  let parsed: ReturnType<typeof parseObservedBotBoard>
  try {
    parsed = parseObservedBotBoard(snapshot)
  } catch {
    return undefined
  }
  if (parsed === undefined) return undefined
  const falling = parsed.falling
  if (falling.type !== 'l') return undefined
  if (falling.r !== 0) return undefined
  const actualX = falling.x
  if (!Number.isInteger(actualX) || actualX < OBSERVED_L_MIN_X || actualX > OBSERVED_L_MAX_X) {
    return undefined
  }

  interface Candidate {
    targetX: number
    bottom: number
    fullRows: number
    holes: number
    heightSum: number
    bumpiness: number
  }
  let best: Candidate | undefined

  for (let targetX = OBSERVED_L_MIN_X; targetX <= OBSERVED_L_MAX_X; targetX += 1) {
    const start = observedLCells(targetX, 1)
    if (start === undefined) continue
    if (!isFree(parsed.board, start)) continue
    let bottom = 1
    while (bottom + 1 < BOT_BOARD_ROWS) {
      const next = observedLCells(targetX, bottom + 1)
      if (next === undefined) break
      if (!isFree(parsed.board, next)) break
      bottom += 1
    }
    const cells = observedLCells(targetX, bottom)
    if (cells === undefined) continue
    if (!isFree(parsed.board, cells)) continue
    // Detached predicted board: copy every row, then stamp 'l'.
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
      predicted[r]![c] = 'l'
    }
    let metrics: ReturnType<typeof measureObservedBoard>
    try {
      metrics = measureObservedBoard({
        board: predicted,
        falling: { type: 'l', r: 0, x: targetX, y: bottom, hy: bottom },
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
    `L r0 ${actualX}->${best.targetX} drop to row ${best.bottom} ` +
    `fullRows=${best.fullRows} holes=${best.holes} ` +
    `heightSum=${best.heightSum} bumpiness=${best.bumpiness}`
  return Object.freeze({
    targetX: best.targetX,
    horizontalDelta: best.targetX - actualX,
    projectedLandingBottomRow: best.bottom,
    projectedFullRows: best.fullRows,
    projectedHoles: best.holes,
    projectedHeightSum: best.heightSum,
    reason,
  })
}
