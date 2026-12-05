import { describe, expect, test } from 'bun:test'
import { buildEstimatedPostClearRowsForTest, estimatePostClearBoard } from './bot-clear-estimate'

type Cell = string | null

function emptyBoard(): Cell[][] {
  return Array.from({ length: 40 }, () => Array<Cell>(10).fill(null))
}

function snapshotOf(board: Cell[][]) {
  return {
    board,
    falling: { type: 't', r: 0, x: 4, y: 24.800001, hy: 25 },
    piecesPlaced: 0,
  }
}

function fullRow(letter: string): Cell[] {
  return Array<Cell>(10).fill(letter)
}

/** Independent reference: simultaneous clear + metrics, written separately. */
function reference(board: Cell[][]): {
  cleared: number
  holes: number
  heightSum: number
  bumpiness: number
  rows: Cell[][]
} {
  const kept = board.filter((row) => !row.every((cell) => cell !== null))
  const cleared = board.length - kept.length
  const rows: Cell[][] = []
  for (let i = 0; i < cleared; i += 1) rows.push(Array<Cell>(10).fill(null))
  for (const row of kept) rows.push([...row])
  const heights = Array<number>(10).fill(0)
  let holes = 0
  for (let r = 0; r < 40; r += 1) {
    for (let c = 0; c < 10; c += 1) {
      if (rows[r]![c] !== null) {
        if (heights[c] === 0) heights[c] = 40 - r
      } else if (heights[c] !== 0) {
        holes += 1
      }
    }
  }
  const heightSum = heights.reduce((a, b) => a + b, 0)
  let bumpiness = 0
  for (let c = 0; c + 1 < 10; c += 1) bumpiness += Math.abs(heights[c]! - heights[c + 1]!)
  return { cleared, holes, heightSum, bumpiness, rows }
}

describe('bot-clear-estimate (offline structural estimate only)', () => {
  test('seed: empty 40x10 board clears nothing', () => {
    const input = snapshotOf(emptyBoard())
    expect(estimatePostClearBoard(input)).toEqual({
      estimatedClearedRows: 0,
      estimatedPostClearHoles: 0,
      estimatedPostClearHeightSum: 0,
      estimatedPostClearBumpiness: 0,
    })
    const rows = buildEstimatedPostClearRowsForTest(input)!
    expect(rows).toHaveLength(40)
    for (const row of rows) expect([...row]).toEqual(Array(10).fill(null))
  })

  test('seed: after-one-T board (396 null + 4 t) clears nothing', () => {
    const board = emptyBoard()
    board[39]![4] = 't'
    board[39]![5] = 't'
    board[39]![6] = 't'
    board[38]![5] = 't'
    const input = { board, falling: { type: 'i', r: 0, x: 4, y: 19.528, hy: 20 }, piecesPlaced: 1 }
    const result = estimatePostClearBoard(input)!
    expect(result.estimatedClearedRows).toBe(0)
    expect(result).toEqual({
      estimatedClearedRows: 0,
      estimatedPostClearHoles: 0,
      estimatedPostClearHeightSum: 4,
      estimatedPostClearBumpiness: 4,
    })
  })

  test('no full rows: metrics match independent reference', () => {
    const board = emptyBoard()
    board[39]![0] = 'a'
    board[39]![1] = 'b'
    board[38]![0] = 'c'
    board[37]![5] = 'd'
    const expected = reference(board)
    expect(estimatePostClearBoard(snapshotOf(board))).toEqual({
      estimatedClearedRows: expected.cleared,
      estimatedPostClearHoles: expected.holes,
      estimatedPostClearHeightSum: expected.heightSum,
      estimatedPostClearBumpiness: expected.bumpiness,
    })
    expect(expected.cleared).toBe(0)
  })

  test('one full row removed simultaneously, blocks drop by exactly one', () => {
    const board = emptyBoard()
    board[39] = fullRow('x')
    board[38]![0] = 'a'
    board[37]![9] = 'b'
    const result = estimatePostClearBoard(snapshotOf(board))!
    const expected = reference(board)
    expect(result.estimatedClearedRows).toBe(1)
    expect(result).toEqual({
      estimatedClearedRows: expected.cleared,
      estimatedPostClearHoles: expected.holes,
      estimatedPostClearHeightSum: expected.heightSum,
      estimatedPostClearBumpiness: expected.bumpiness,
    })
    // 'a' was at row 38, now at row 39; 'b' was at 37, now at 38.
    const rows = buildEstimatedPostClearRowsForTest(snapshotOf(board))!
    expect(rows[39]![0]).toBe('a')
    expect(rows[38]![9]).toBe('b')
    expect(rows[0]!.every((cell) => cell === null)).toBe(true)
  })

  test('multiple full rows removed simultaneously', () => {
    const board = emptyBoard()
    board[39] = fullRow('x')
    board[37] = fullRow('y')
    board[38]![3] = 'k'
    board[36]![3] = 'm'
    const result = estimatePostClearBoard(snapshotOf(board))!
    expect(result.estimatedClearedRows).toBe(2)
    expect(result).toEqual({
      estimatedClearedRows: 2,
      estimatedPostClearHoles: reference(board).holes,
      estimatedPostClearHeightSum: reference(board).heightSum,
      estimatedPostClearBumpiness: reference(board).bumpiness,
    })
    const rows = buildEstimatedPostClearRowsForTest(snapshotOf(board))!
    // Order preserved: old row 36 ('m') stays above old row 38 ('k').
    expect(rows[38]![3]).toBe('m')
    expect(rows[39]![3]).toBe('k')
    expect(rows[0]!.every((cell) => cell === null)).toBe(true)
    expect(rows[1]!.every((cell) => cell === null)).toBe(true)
  })

  test('all 40 rows full: everything clears to an empty board', () => {
    const board = Array.from({ length: 40 }, () => fullRow('z'))
    const result = estimatePostClearBoard(snapshotOf(board))!
    expect(result).toEqual({
      estimatedClearedRows: 40,
      estimatedPostClearHoles: 0,
      estimatedPostClearHeightSum: 0,
      estimatedPostClearBumpiness: 0,
    })
    const rows = buildEstimatedPostClearRowsForTest(snapshotOf(board))!
    expect(rows).toHaveLength(40)
    for (const row of rows) {
      expect(row).toHaveLength(10)
      expect([...row]).toEqual(Array(10).fill(null))
    }
  })

  test('holes/height/bumpiness use an independent reference on a mixed board', () => {
    const board = emptyBoard()
    board[39] = fullRow('t') // bottom full row (cleared)
    board[38]![0] = 'i'
    board[36]![0] = 'o'
    board[35]![4] = 'l'
    board[34]![4] = 'l'
    board[33] = fullRow('s') // second cleared row
    const expected = reference(board)
    expect(expected.cleared).toBe(2)
    expect(estimatePostClearBoard(snapshotOf(board))).toEqual({
      estimatedClearedRows: expected.cleared,
      estimatedPostClearHoles: expected.holes,
      estimatedPostClearHeightSum: expected.heightSum,
      estimatedPostClearBumpiness: expected.bumpiness,
    })
  })

  test('order preservation is visible through metrics on a crafted board', () => {
    // Row 38 is full (cleared). Kept rows 37 ('a' at col 0) and 39 ('b' at
    // col 1) keep their relative order after the clear: 'a' lands at row 38
    // and 'b' stays at row 39. Swapping them would give heights [1,2] with 0
    // holes instead of the correct heights [2,1] with 1 hole.
    const board = emptyBoard()
    board[38] = fullRow('x')
    board[37]![0] = 'a'
    board[39]![1] = 'b'
    const result = estimatePostClearBoard(snapshotOf(board))!
    expect(result).toEqual({
      estimatedClearedRows: 1,
      estimatedPostClearHoles: 1,
      estimatedPostClearHeightSum: 3,
      estimatedPostClearBumpiness: 2,
    })
    const rows = buildEstimatedPostClearRowsForTest(snapshotOf(board))!
    expect(rows[38]![0]).toBe('a')
    expect(rows[39]![1]).toBe('b')
  })

  test('40x10 bounds: helper always returns exactly 40 rows of 10 cells', () => {
    for (const board of [
      emptyBoard(),
      (() => {
        const b = emptyBoard()
        b[39] = fullRow('q')
        return b
      })(),
      Array.from({ length: 40 }, () => fullRow('w')),
    ]) {
      const rows = buildEstimatedPostClearRowsForTest(snapshotOf(board))!
      expect(rows).toHaveLength(40)
      for (const row of rows) expect(row).toHaveLength(10)
    }
  })

  test('original input is unchanged and result is detached', () => {
    const board = emptyBoard()
    board[39] = fullRow('e')
    board[38]![2] = 'v'
    const input = snapshotOf(board)
    const before = JSON.stringify(input)
    const first = estimatePostClearBoard(input)!
    expect(first).toEqual({
      estimatedClearedRows: 1,
      estimatedPostClearHoles: 0,
      estimatedPostClearHeightSum: 1,
      estimatedPostClearBumpiness: 2,
    })
    expect(JSON.stringify(input)).toBe(before)
    const rows = buildEstimatedPostClearRowsForTest(input)!
    // 'v' was at row 38 with row 39 cleared, so it lands at row 39.
    expect(rows[39]![2]).toBe('v')
    // Mutating the input afterwards cannot move the frozen earlier results.
    input.board[38]![2] = null
    expect(first).toEqual({
      estimatedClearedRows: 1,
      estimatedPostClearHoles: 0,
      estimatedPostClearHeightSum: 1,
      estimatedPostClearBumpiness: 2,
    })
    expect(rows[39]![2]).toBe('v')
    expect(estimatePostClearBoard(input)).toEqual({
      estimatedClearedRows: 1,
      estimatedPostClearHoles: 0,
      estimatedPostClearHeightSum: 0,
      estimatedPostClearBumpiness: 0,
    })
  })

  test('repeat calls are deterministic and deeply frozen', () => {
    const board = emptyBoard()
    board[39] = fullRow('f')
    board[38]![7] = 'g'
    const input = snapshotOf(board)
    const first = estimatePostClearBoard(input)!
    const second = estimatePostClearBoard(snapshotOf(board))!
    expect(second).toEqual(first)
    expect(Object.isFrozen(first)).toBe(true)
    const rows = buildEstimatedPostClearRowsForTest(input)!
    expect(Object.isFrozen(rows)).toBe(true)
    for (const row of rows) expect(Object.isFrozen(row)).toBe(true)
  })

  test('summary exposes only numeric aggregates and rejects malformed metadata', () => {
    const input = snapshotOf(emptyBoard())
    const summary = estimatePostClearBoard(input)!
    expect(Object.keys(summary).sort()).toEqual([
      'estimatedClearedRows',
      'estimatedPostClearBumpiness',
      'estimatedPostClearHeightSum',
      'estimatedPostClearHoles',
    ])
    expect(Object.values(summary).every(Number.isFinite)).toBe(true)
    expect(estimatePostClearBoard({ ...input, piecesPlaced: -1 })).toBeUndefined()
    expect(estimatePostClearBoard({ ...input, piecesPlaced: 0.5 })).toBeUndefined()
    expect(
      estimatePostClearBoard({ ...input, falling: { ...input.falling, y: NaN } }),
    ).toBeUndefined()
    const tagged = { ...input, [Symbol('extra')]: true }
    expect(estimatePostClearBoard(tagged)).toBeUndefined()
    const cyclic: Record<string, unknown> = { ...input }
    cyclic.extra = cyclic
    expect(estimatePostClearBoard(cyclic)).toBeUndefined()
  })

  test('malformed, sparse, accessor, and proxy inputs fail closed', () => {
    expect(estimatePostClearBoard(null)).toBeUndefined()
    expect(estimatePostClearBoard([])).toBeUndefined()
    expect(estimatePostClearBoard({})).toBeUndefined()
    // Wrong dimensions.
    const short = Array.from({ length: 39 }, () => Array<Cell>(10).fill(null))
    expect(estimatePostClearBoard(snapshotOf(short as Cell[][]))).toBeUndefined()
    const wide = emptyBoard()
    wide[0] = Array<Cell>(11).fill(null)
    expect(estimatePostClearBoard(snapshotOf(wide))).toBeUndefined()
    // Non-letter and non-null cells are rejected by the strict validator.
    for (const bad of ['tt', '1', '', 0, true, undefined, {}]) {
      const board = emptyBoard()
      ;(board[0] as Cell[])[0] = bad as Cell
      expect(estimatePostClearBoard(snapshotOf(board))).toBeUndefined()
    }
    // Sparse board (hole) fails closed.
    const sparse = emptyBoard()
    sparse[5] = Array<Cell>(10).fill(null)
    delete (sparse[5] as Cell[])[3]
    expect(estimatePostClearBoard(snapshotOf(sparse))).toBeUndefined()
    const sparseRows = emptyBoard()
    // deno-lint-ignore-line no-unused-vars
    delete (sparseRows as Cell[][])[7]
    expect(estimatePostClearBoard(snapshotOf(sparseRows))).toBeUndefined()
    // Throwing accessor is never invoked; validator rejects by descriptor.
    let calls = 0
    const accessor = snapshotOf(emptyBoard())
    Object.defineProperty(accessor.board[0]!, '0', {
      get() {
        calls += 1
        throw new Error('must not be invoked')
      },
    })
    expect(estimatePostClearBoard(accessor)).toBeUndefined()
    expect(calls).toBe(0)
    expect(buildEstimatedPostClearRowsForTest(accessor)).toBeUndefined()
    // Throwing proxy fails closed without throwing.
    const proxy = new Proxy(snapshotOf(emptyBoard()), {
      getOwnPropertyDescriptor() {
        throw new Error('proxy trap')
      },
    })
    expect(estimatePostClearBoard(proxy)).toBeUndefined()
    expect(buildEstimatedPostClearRowsForTest(proxy)).toBeUndefined()
  })
})
