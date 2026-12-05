/**
 * bot-board.ts — EXPERIMENTAL normalized local board snapshot validator.
 *
 * Narrow pure validator for an already-extracted plain record shaped as
 * `{ board, falling, piecesPlaced }`. It performs no game simulation and makes
 * no physics or timing claim. It validates the opt-in board diagnostic and
 * the experimental one-piece driver; it does not implement a complete bot.
 *
 * Browser evidence (network-disconnected anonymous local match, sandbox-only
 * reference hook): `game.state` is a getter; `state.board` and
 * `state.falling` own data properties. This validator never touches that
 * live graph: its contract input is explicitly an already-extracted plain
 * record, and it avoids invoking getters anywhere (every property and cell
 * is read once via `Object.getOwnPropertyDescriptor`; accessors are
 * rejected without invoking them).
 *
 * Observed shapes only (synthetic tests mirror these exactly):
 * - `board` is exactly `Array(40)` rows, each exactly `Array(10)` cells.
 * - Initial snapshot: all cells `null`.
 * - After one T hard drop: 396 `null` + 4 strings `'t'`.
 * - `falling` observed as `{ type: 't', r: 0, x: 4, y: 24.800001, hy: 25 }`
 *   then `{ type: 'i', r: 0, x: 4, y: 19.528, hy: 20 }`; `piecesPlaced` 0 -> 1.
 *
 * Explicitly unverified (not claimed here): all other shapes, other
 * pieces/colors, garbage blocks, complete coordinate bounds, and timing.
 * Cell letters are forward-compatible structural only (`null` or a single
 * ASCII alphabetic character); no meaning is assigned to any letter.
 * Coordinate ranges below are locally chosen structural guards, not a true
 * physics claim. `x` may be fractional where behavior is unknown.
 *
 * This is NOT the official schema and NOT a full board model. It is a
 * narrow experimental structural check only. No AI play is completed by
 * this file.
 *
 * Hardening: length is snapshotted via its descriptor before any per-item
 * work (huge arrays fail without loops or copies), every value is read at
 * most once via its data descriptor, holes/accessors/extras/symbols/cycles
 * fail closed, throwing proxy traps yield `undefined`, and prototypes for
 * the input record and `falling` must be `Object.prototype` or `null`.
 * Array rows must be real arrays (`Array.prototype`). Proxies can lie about
 * any trap, so no purity is claimed in the face of malicious proxy side
 * effects — this function only fails closed as far as descriptors allow.
 * Enumerating keys on an arbitrary object can allocate in proportion to the
 * number of keys; bound transport size before parsing untrusted input.
 *
 * Private identifiers: none.
 */

/** One board cell: empty or a single ASCII letter (structural only). */
export type ObservedBotCell = string | null

/** Falling piece snapshot (structural only, no physics claim). */
export interface ObservedBotFalling {
  readonly type: string
  readonly r: number
  readonly x: number
  readonly y: number
  readonly hy: number
}

/** Detached immutable normalized board snapshot. */
export interface ObservedBotBoard {
  readonly board: readonly (readonly ObservedBotCell[])[]
  readonly falling: ObservedBotFalling
  readonly piecesPlaced: number
}

/** Exact board height accepted. */
export const BOT_BOARD_ROWS = 40

/** Exact row width accepted. */
export const BOT_BOARD_COLS = 10

/** Largest accepted `piecesPlaced` (inclusive). */
export const BOT_BOARD_MAX_PIECES_PLACED = 1_000_000

/** Coordinate guard for falling `x`/`y`/`hy` (inclusive, finite). */
export const BOT_BOARD_COORD_MIN = -512
export const BOT_BOARD_COORD_MAX = 512

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

function isDataDescriptor(desc: PropertyDescriptor): boolean {
  if (!('value' in desc)) return false
  const get = (desc as { get?: unknown }).get
  const set = (desc as { set?: unknown }).set
  if (get !== undefined || set !== undefined) return false
  return true
}

function isAsciiLetterCell(cell: string): boolean {
  if (cell.length !== 1) return false
  const code = cell.charCodeAt(0)
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isFiniteCoord(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    value >= BOT_BOARD_COORD_MIN &&
    value <= BOT_BOARD_COORD_MAX
  )
}

function readDataValue(holder: object, key: string): { ok: boolean; value?: unknown } {
  const desc = Object.getOwnPropertyDescriptor(holder, key)
  if (desc === undefined || !isDataDescriptor(desc)) return { ok: false }
  return { ok: true, value: desc.value }
}

/**
 * Validate an already-extracted `{ board, falling, piecesPlaced }` record.
 *
 * Returns a freshly allocated, deeply frozen {@link ObservedBotBoard} on
 * success, or `undefined` for any malformed, out-of-range, sparse, or
 * hostile input. Never throws, never mutates its input, performs no I/O,
 * and never shares references with the input.
 */
export function parseObservedBotBoard(value: unknown): ObservedBotBoard | undefined {
  try {
    if (typeof value !== 'object' || value === null) return undefined
    if (Array.isArray(value)) return undefined
    const proto = Object.getPrototypeOf(value)
    if (proto !== Object.prototype && proto !== null) return undefined
    if (Object.getOwnPropertySymbols(value).length !== 0) return undefined
    const names = Object.getOwnPropertyNames(value)
    if (names.length !== 3) return undefined
    let hasBoard = false
    let hasFalling = false
    let hasPieces = false
    for (const name of names) {
      if (name === 'board') {
        if (hasBoard) return undefined
        hasBoard = true
      } else if (name === 'falling') {
        if (hasFalling) return undefined
        hasFalling = true
      } else if (name === 'piecesPlaced') {
        if (hasPieces) return undefined
        hasPieces = true
      } else {
        return undefined
      }
    }
    if (!hasBoard || !hasFalling || !hasPieces) return undefined

    const boardSlot = readDataValue(value, 'board')
    const fallingSlot = readDataValue(value, 'falling')
    const piecesSlot = readDataValue(value, 'piecesPlaced')
    if (!boardSlot.ok || !fallingSlot.ok || !piecesSlot.ok) return undefined
    const boardRaw = boardSlot.value
    const fallingRaw = fallingSlot.value
    const piecesRaw = piecesSlot.value

    if (
      typeof piecesRaw !== 'number' ||
      !Number.isSafeInteger(piecesRaw) ||
      piecesRaw < 0 ||
      piecesRaw > BOT_BOARD_MAX_PIECES_PLACED
    ) {
      return undefined
    }

    const seen = new Set<object>()
    seen.add(value as object)

    // Validate falling before board so field errors fail fast.
    if (typeof fallingRaw !== 'object' || fallingRaw === null) return undefined
    if (Array.isArray(fallingRaw)) return undefined
    if (seen.has(fallingRaw as object)) return undefined
    seen.add(fallingRaw as object)
    const fallingProto = Object.getPrototypeOf(fallingRaw)
    if (fallingProto !== Object.prototype && fallingProto !== null) return undefined
    if (Object.getOwnPropertySymbols(fallingRaw).length !== 0) return undefined
    const fallingNames = Object.getOwnPropertyNames(fallingRaw)
    if (fallingNames.length !== 5) return undefined
    let hasType = false
    let hasR = false
    let hasX = false
    let hasY = false
    let hasHy = false
    for (const name of fallingNames) {
      if (name === 'type') {
        if (hasType) return undefined
        hasType = true
      } else if (name === 'r') {
        if (hasR) return undefined
        hasR = true
      } else if (name === 'x') {
        if (hasX) return undefined
        hasX = true
      } else if (name === 'y') {
        if (hasY) return undefined
        hasY = true
      } else if (name === 'hy') {
        if (hasHy) return undefined
        hasHy = true
      } else {
        return undefined
      }
    }
    if (!hasType || !hasR || !hasX || !hasY || !hasHy) return undefined
    const typeSlot = readDataValue(fallingRaw, 'type')
    const rSlot = readDataValue(fallingRaw, 'r')
    const xSlot = readDataValue(fallingRaw, 'x')
    const ySlot = readDataValue(fallingRaw, 'y')
    const hySlot = readDataValue(fallingRaw, 'hy')
    if (!typeSlot.ok || !rSlot.ok || !xSlot.ok || !ySlot.ok || !hySlot.ok) return undefined
    const typeRaw = typeSlot.value
    const rRaw = rSlot.value
    const xRaw = xSlot.value
    const yRaw = ySlot.value
    const hyRaw = hySlot.value
    if (typeof typeRaw !== 'string' || !isAsciiLetterCell(typeRaw)) return undefined
    if (typeof rRaw !== 'number' || !Number.isInteger(rRaw) || rRaw < 0 || rRaw > 3) {
      return undefined
    }
    if (!isFiniteCoord(xRaw) || !isFiniteCoord(yRaw) || !isFiniteCoord(hyRaw)) return undefined

    // Validate board: exactly 40 rows x 10 cols.
    if (!Array.isArray(boardRaw)) return undefined
    if (seen.has(boardRaw)) return undefined
    seen.add(boardRaw)
    if (Object.getPrototypeOf(boardRaw) !== Array.prototype) return undefined
    const boardLenSlot = readDataValue(boardRaw, 'length')
    if (!boardLenSlot.ok || boardLenSlot.value !== BOT_BOARD_ROWS) return undefined
    if (Object.getOwnPropertySymbols(boardRaw).length !== 0) return undefined
    const boardNames = Object.getOwnPropertyNames(boardRaw)
    if (boardNames.length !== BOT_BOARD_ROWS + 1) return undefined
    {
      let sawLength = false
      const sawRows = new Set<string>()
      for (const name of boardNames) {
        if (name === 'length') {
          if (sawLength) return undefined
          sawLength = true
        } else {
          // Canonical array index in 0..39 with no leading zeros.
          if (name.length === 0 || name.length > 2) return undefined
          if (name[0] === '0' && name.length !== 1) return undefined
          let n = 0
          for (let i = 0; i < name.length; i += 1) {
            const c = name.charCodeAt(i)
            if (c < 48 || c > 57) return undefined
            n = n * 10 + (c - 48)
          }
          if (n < 0 || n >= BOT_BOARD_ROWS) return undefined
          if (sawRows.has(name)) return undefined
          sawRows.add(name)
        }
      }
      if (!sawLength || sawRows.size !== BOT_BOARD_ROWS) return undefined
    }

    const outRows: (readonly ObservedBotCell[])[] = []
    for (let rowIndex = 0; rowIndex < BOT_BOARD_ROWS; rowIndex += 1) {
      const rowSlot = readDataValue(boardRaw, String(rowIndex))
      if (!rowSlot.ok) return undefined
      const rowRaw = rowSlot.value
      if (!Array.isArray(rowRaw)) return undefined
      if (seen.has(rowRaw)) return undefined
      seen.add(rowRaw)
      if (Object.getPrototypeOf(rowRaw) !== Array.prototype) return undefined
      const rowLenSlot = readDataValue(rowRaw, 'length')
      if (!rowLenSlot.ok || rowLenSlot.value !== BOT_BOARD_COLS) return undefined
      if (Object.getOwnPropertySymbols(rowRaw).length !== 0) return undefined
      const rowNames = Object.getOwnPropertyNames(rowRaw)
      if (rowNames.length !== BOT_BOARD_COLS + 1) return undefined
      {
        let sawLength = false
        const sawCols = new Set<string>()
        for (const name of rowNames) {
          if (name === 'length') {
            if (sawLength) return undefined
            sawLength = true
          } else {
            if (name.length !== 1) return undefined
            const c = name.charCodeAt(0)
            if (c < 48 || c > 57 || c - 48 >= BOT_BOARD_COLS) return undefined
            if (sawCols.has(name)) return undefined
            sawCols.add(name)
          }
        }
        if (!sawLength || sawCols.size !== BOT_BOARD_COLS) return undefined
      }
      const outCells: ObservedBotCell[] = []
      for (let colIndex = 0; colIndex < BOT_BOARD_COLS; colIndex += 1) {
        const cellSlot = readDataValue(rowRaw, String(colIndex))
        if (!cellSlot.ok) return undefined
        const cell = cellSlot.value
        if (cell === null) {
          outCells.push(null)
        } else if (typeof cell === 'string' && isAsciiLetterCell(cell)) {
          outCells.push(cell)
        } else {
          return undefined
        }
      }
      outRows.push(Object.freeze(outCells) as readonly ObservedBotCell[])
    }

    const outFalling: ObservedBotFalling = Object.freeze({
      type: typeRaw as string,
      r: rRaw as number,
      x: normalizeZero(xRaw as number),
      y: normalizeZero(yRaw as number),
      hy: normalizeZero(hyRaw as number),
    })
    const outBoard = Object.freeze(outRows) as readonly (readonly ObservedBotCell[])[]
    return Object.freeze({
      board: outBoard,
      falling: outFalling,
      piecesPlaced: normalizeZero(piecesRaw as number),
    })
  } catch {
    // Throwing getters and proxy traps fail closed.
    return undefined
  }
}
