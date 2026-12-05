import { BOT_BOARD_COLS, BOT_BOARD_ROWS, parseObservedBotBoard } from './bot-board'

/**
 * Structural metrics for a normalized snapshot, not a game engine or bot.
 * In one isolated test row 39 was the bottom and non-null letters were locked
 * blocks. Other cell types, garbage and full client rules remain unverified.
 */
export interface ObservedBoardMetrics {
  readonly columnHeights: readonly number[]
  readonly holes: number
  readonly occupied: number
  readonly fullRows: number
}

/** Validate a snapshot and measure it without mutating or retaining it. */
export function measureObservedBoard(value: unknown): ObservedBoardMetrics | undefined {
  const snapshot = parseObservedBotBoard(value)
  if (!snapshot) return undefined
  const columnHeights = Array<number>(BOT_BOARD_COLS).fill(0)
  let holes = 0
  let occupied = 0
  let fullRows = 0
  for (let row = 0; row < BOT_BOARD_ROWS; row++) {
    let rowCount = 0
    for (let col = 0; col < BOT_BOARD_COLS; col++) {
      if (snapshot.board[row]![col] !== null) {
        if (columnHeights[col] === 0) columnHeights[col] = BOT_BOARD_ROWS - row
        occupied++
        rowCount++
      } else if (columnHeights[col] !== 0) {
        holes++
      }
    }
    if (rowCount === BOT_BOARD_COLS) fullRows++
  }
  return Object.freeze({ columnHeights: Object.freeze(columnHeights), holes, occupied, fullRows })
}
