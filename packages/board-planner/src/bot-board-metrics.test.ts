import { describe, expect, test } from 'bun:test'
import { measureObservedBoard } from './bot-board-metrics'

function snapshot() {
  return {
    board: Array.from({ length: 40 }, () => Array<string | null>(10).fill(null)),
    falling: { type: 'i', r: 0, x: 4, y: 19.528, hy: 20 },
    piecesPlaced: 1,
  }
}

describe('observed board metrics (structural only)', () => {
  test('measures an empty 40x10 board', () => {
    expect(measureObservedBoard(snapshot())).toEqual({
      columnHeights: Array(10).fill(0),
      holes: 0,
      occupied: 0,
      fullRows: 0,
    })
  })

  test('measures observed L placement with bottom row at index 39', () => {
    const input = snapshot()
    for (const [row, col] of [
      [38, 5],
      [39, 3],
      [39, 4],
      [39, 5],
    ] as const) {
      input.board[row]![col] = 'l'
    }
    expect(measureObservedBoard(input)).toEqual({
      columnHeights: [0, 0, 0, 1, 1, 2, 0, 0, 0, 0],
      holes: 0,
      occupied: 4,
      fullRows: 0,
    })
  })

  test('counts holes below blocks and counts full rows', () => {
    const input = snapshot()
    input.board[39]!.fill('t')
    input.board[37]![0] = 'i'
    input.board[38]![1] = 'o'
    const result = measureObservedBoard(input)!
    expect(result.columnHeights).toEqual([3, 2, 1, 1, 1, 1, 1, 1, 1, 1])
    expect(result.holes).toBe(1)
    expect(result.occupied).toBe(12)
    expect(result.fullRows).toBe(1)
    expect(Object.isFrozen(result)).toBe(true)
    expect(Object.isFrozen(result.columnHeights)).toBe(true)
    input.board[39]![0] = null
    expect(result.occupied).toBe(12)
  })

  test('rejects malformed snapshots without invoking accessors', () => {
    let calls = 0
    const input = snapshot()
    Object.defineProperty(input.board[0]!, '0', {
      get() {
        calls++
        throw Error('unexpected')
      },
    })
    expect(measureObservedBoard(input)).toBeUndefined()
    expect(measureObservedBoard(null)).toBeUndefined()
    expect(calls).toBe(0)
  })
})
