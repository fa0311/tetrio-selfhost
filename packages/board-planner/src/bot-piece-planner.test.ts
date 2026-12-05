/**
 * bot-piece-planner.test.ts — structural tests for the provisional seven-piece
 * r=0 vertical-drop approximation (`planObservedInitialPiece`).
 *
 * Provisional semantics (mirrors the planner header): the seven r=0 offsets
 * come from network-isolated two-browser `readObservedBotBoard` copies around
 * manual `Space` presses at `x=4` (piecesPlaced+1, exactly four new cells, no
 * removals/clears per shape; the later z trial read z/r0/x4/pieces3, then one
 * manual `Space`, then after ~6.6s pieces4 with exactly four new `z` cells).
 * Initial/final reads were 5-7s apart (5.2-7.2s in source snapshots) with
 * gravity running, so piece↔cell association is plausible, not authoritative;
 * an earlier isolated L x3 `ArrowLeft` trial matched the L footprint. All
 * seven shapes rest on exactly one isolated one-match observation each. All
 * expectations below are structural approximations, not game-rule claims:
 * nonauthoritative, no physics, no line-clear simulation, no reachability,
 * no keys. Only r0 is tested; no other rotation is inferred. Note the I
 * footprint is a flat row with no upper block, so its topmost legal bottom
 * row is 0 (all other observed shapes start at 1).
 */

import { describe, expect, test } from 'bun:test'
import { BOT_BOARD_COLS, BOT_BOARD_ROWS } from './bot-board'
import { measureObservedBoard } from './bot-board-metrics'
import { planObservedL } from './bot-l-planner'
import {
  OBSERVED_INITIAL_OFFSETS,
  observedInitialPieceCells,
  observedInitialStartBottomRow,
  observedInitialXRange,
  planObservedInitialPiece,
  type ObservedInitialPieceType,
} from './bot-piece-planner'

// ---------- helpers ----------

const PIECES: readonly ObservedInitialPieceType[] = ['j', 'l', 's', 'i', 't', 'o', 'z']

// Independent literal copies for the brute oracle (NOT imported logic).
const BRUTE_OFFSETS: Record<ObservedInitialPieceType, readonly (readonly [number, number])[]> = {
  j: [
    [-1, -1],
    [0, -1],
    [0, 0],
    [0, 1],
  ],
  l: [
    [-1, 1],
    [0, -1],
    [0, 0],
    [0, 1],
  ],
  s: [
    [-1, 0],
    [-1, 1],
    [0, -1],
    [0, 0],
  ],
  i: [
    [0, -1],
    [0, 0],
    [0, 1],
    [0, 2],
  ],
  t: [
    [-1, 0],
    [0, -1],
    [0, 0],
    [0, 1],
  ],
  o: [
    [-1, 0],
    [-1, 1],
    [0, 0],
    [0, 1],
  ],
  z: [
    [-1, -1],
    [-1, 0],
    [0, 0],
    [0, 1],
  ],
}

function emptyBoard(): (string | null)[][] {
  return Array.from({ length: BOT_BOARD_ROWS }, () =>
    Array<string | null>(BOT_BOARD_COLS).fill(null),
  )
}

function snapshotAt(type: string, x: number, board?: (string | null)[][], r = 0, piecesPlaced = 0) {
  return {
    board: board ?? emptyBoard(),
    falling: { type, r, x, y: 26, hy: 26 },
    piecesPlaced,
  }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a |= 0
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function bruteCells(piece: ObservedInitialPieceType, x: number, b: number): [number, number][] {
  return BRUTE_OFFSETS[piece]!.map(([dr, dc]) => [b + dr, x + dc] as [number, number])
}

function bruteFree(board: (string | null)[][], cells: [number, number][]): boolean {
  for (const [r, c] of cells) {
    if (r < 0 || r >= 40 || c < 0 || c >= 10) return false
    if (board[r]![c]! !== null) return false
  }
  return true
}

function bruteStartRow(piece: ObservedInitialPieceType): number {
  return BRUTE_OFFSETS[piece]!.some(([dr]) => dr === -1) ? 1 : 0
}

function bruteRange(piece: ObservedInitialPieceType): { minX: number; maxX: number } {
  const dcs = BRUTE_OFFSETS[piece]!.map(([, dc]) => dc)
  // `0 - min` (not `-min`) so an all-non-negative footprint yields +0, never -0.
  return { minX: 0 - Math.min(...dcs), maxX: 9 - Math.max(...dcs) }
}

function bruteLanding(
  board: (string | null)[][],
  piece: ObservedInitialPieceType,
  x: number,
): number | undefined {
  const { minX, maxX } = bruteRange(piece)
  if (!Number.isInteger(x) || x < minX || x > maxX) return undefined
  const start = bruteStartRow(piece)
  if (!bruteFree(board, bruteCells(piece, x, start))) return undefined
  let b = start
  while (b + 1 < 40) {
    if (!bruteFree(board, bruteCells(piece, x, b + 1))) break
    b += 1
  }
  return b
}

function heightSum(h: readonly number[]): number {
  return h.reduce((a, v) => a + v, 0)
}

function bumpiness(h: readonly number[]): number {
  let t = 0
  for (let i = 0; i + 1 < h.length; i += 1) t += Math.abs(h[i]! - h[i + 1]!)
  return t
}

interface BruteBest {
  targetX: number
  bottom: number
  fullRows: number
  holes: number
  heightSum: number
  bumpiness: number
}

function bruteBestFor(
  board: (string | null)[][],
  piece: ObservedInitialPieceType,
  actualX: number,
): BruteBest | undefined {
  const { minX, maxX } = bruteRange(piece)
  let best: BruteBest | undefined
  for (let x = minX; x <= maxX; x += 1) {
    const b = bruteLanding(board, piece, x)
    if (b === undefined) continue
    const copy = board.map((row) => [...row])
    for (const [r, c] of bruteCells(piece, x, b)) copy[r]![c] = piece
    const m = measureObservedBoard({
      board: copy,
      falling: { type: piece, r: 0, x, y: b, hy: b },
      piecesPlaced: 0,
    })
    if (!m) continue
    const cand: BruteBest = {
      targetX: x,
      bottom: b,
      fullRows: m.fullRows,
      holes: m.holes,
      heightSum: heightSum(m.columnHeights),
      bumpiness: bumpiness(m.columnHeights),
    }
    if (!best) {
      best = cand
      continue
    }
    const mv = Math.abs(x - actualX)
    const bm = Math.abs(best.targetX - actualX)
    let better = false
    if (cand.fullRows !== best.fullRows) better = cand.fullRows > best.fullRows
    else if (cand.holes !== best.holes) better = cand.holes < best.holes
    else if (cand.heightSum !== best.heightSum) better = cand.heightSum < best.heightSum
    else if (cand.bumpiness !== best.bumpiness) better = cand.bumpiness < best.bumpiness
    else if (mv !== bm) better = mv < bm
    else better = cand.targetX < best.targetX
    if (better) best = cand
  }
  return best
}

// ---------- offsets exactly ----------

describe('bot-piece-planner offsets exactly', () => {
  test('seven observed shapes match the provisional r=0 footprints', () => {
    expect(Object.keys(OBSERVED_INITIAL_OFFSETS).sort()).toEqual([
      'i',
      'j',
      'l',
      'o',
      's',
      't',
      'z',
    ])
    expect(OBSERVED_INITIAL_OFFSETS.j).toEqual([
      [-1, -1],
      [0, -1],
      [0, 0],
      [0, 1],
    ])
    expect(OBSERVED_INITIAL_OFFSETS.l).toEqual([
      [-1, 1],
      [0, -1],
      [0, 0],
      [0, 1],
    ])
    expect(OBSERVED_INITIAL_OFFSETS.s).toEqual([
      [-1, 0],
      [-1, 1],
      [0, -1],
      [0, 0],
    ])
    expect(OBSERVED_INITIAL_OFFSETS.i).toEqual([
      [0, -1],
      [0, 0],
      [0, 1],
      [0, 2],
    ])
    expect(OBSERVED_INITIAL_OFFSETS.t).toEqual([
      [-1, 0],
      [0, -1],
      [0, 0],
      [0, 1],
    ])
    expect(OBSERVED_INITIAL_OFFSETS.o).toEqual([
      [-1, 0],
      [-1, 1],
      [0, 0],
      [0, 1],
    ])
    expect(OBSERVED_INITIAL_OFFSETS.z).toEqual([
      [-1, -1],
      [-1, 0],
      [0, 0],
      [0, 1],
    ])
    // `q` was never observed: absent from the table and rejected by helper.
    expect((OBSERVED_INITIAL_OFFSETS as Record<string, unknown>)['q']).toBeUndefined()
    expect(observedInitialPieceCells('q', 4, 39)).toBeUndefined()
    // Deeply frozen table.
    expect(Object.isFrozen(OBSERVED_INITIAL_OFFSETS)).toBe(true)
    for (const p of PIECES) {
      expect(Object.isFrozen(OBSERVED_INITIAL_OFFSETS[p])).toBe(true)
      expect(OBSERVED_INITIAL_OFFSETS[p]).toHaveLength(4)
    }
  })

  test('candidate ranges derive from column offsets', () => {
    // j/l/s/t/z: cols -1..+1 -> 1..8; i: -1..+2 -> 1..7; o: 0..+1 -> 0..8.
    expect(observedInitialXRange('j')).toEqual({ minX: 1, maxX: 8 })
    expect(observedInitialXRange('l')).toEqual({ minX: 1, maxX: 8 })
    expect(observedInitialXRange('s')).toEqual({ minX: 1, maxX: 8 })
    expect(observedInitialXRange('t')).toEqual({ minX: 1, maxX: 8 })
    expect(observedInitialXRange('z')).toEqual({ minX: 1, maxX: 8 })
    expect(observedInitialXRange('i')).toEqual({ minX: 1, maxX: 7 })
    expect(observedInitialXRange('o')).toEqual({ minX: 0, maxX: 8 })
    // Independent derivation agrees.
    for (const p of PIECES) expect(observedInitialXRange(p)).toEqual(bruteRange(p))
  })

  test('start rows: I bottom row 0 (no upper block), others 1', () => {
    // I is a flat row with no -1 offset, so bottom row 0 is legal and has no
    // upper block; every other observed shape needs row 1 at the top.
    expect(observedInitialStartBottomRow('i')).toBe(0)
    for (const p of ['j', 'l', 's', 't', 'o', 'z'] as const) {
      expect(observedInitialStartBottomRow(p)).toBe(1)
    }
    expect(observedInitialPieceCells('i', 4, 0)).toHaveLength(4)
    expect(observedInitialPieceCells('j', 4, 0)).toBeUndefined()
    expect(observedInitialPieceCells('o', 4, 0)).toBeUndefined()
    expect(observedInitialPieceCells('z', 4, 0)).toBeUndefined()
  })
})

describe('bot-piece-planner z provisional observation', () => {
  test('z offsets match the later isolated z/r0/x4 observation', () => {
    expect(OBSERVED_INITIAL_OFFSETS.z).toEqual([
      [-1, -1],
      [-1, 0],
      [0, 0],
      [0, 1],
    ])
    expect(observedInitialXRange('z')).toEqual({ minX: 1, maxX: 8 })
    expect(observedInitialStartBottomRow('z')).toBe(1)
  })

  test('z bounds: 1..8 accept, 0/9 and row 0 reject', () => {
    expect(planObservedInitialPiece(snapshotAt('z', 1))).toBeDefined()
    expect(planObservedInitialPiece(snapshotAt('z', 8))).toBeDefined()
    expect(planObservedInitialPiece(snapshotAt('z', 0))).toBeUndefined()
    expect(planObservedInitialPiece(snapshotAt('z', 9))).toBeUndefined()
    expect(observedInitialPieceCells('z', 4, 0)).toBeUndefined()
    expect(observedInitialPieceCells('z', 4, 1)).toHaveLength(4)
  })

  test('z round-trips the observed x=4 row-39 footprint', () => {
    expect([...observedInitialPieceCells('z', 4, 39)!].map(([r, c]) => `${r},${c}`).sort()).toEqual(
      ['38,3', '38,4', '39,4', '39,5'],
    )
  })

  test('valid z plans on empty and obstructed boards', () => {
    const plan = planObservedInitialPiece(snapshotAt('z', 4))!
    expect(plan).toBeDefined()
    expect(plan.pieceType).toBe('z')
    expect(plan.projectedLandingBottomRow).toBe(39)
    expect(plan.projectedFullRows).toBe(0)
    expect(plan.targetX).toBe(bruteBestFor(emptyBoard(), 'z', 4)!.targetX)
    // Single block forces a higher landing for the covered target.
    const board = emptyBoard()
    board[39]![4] = 'o'
    expect(bruteLanding(board, 'z', 4)).toBe(38)
    const moved = planObservedInitialPiece(snapshotAt('z', 4, board))!
    expect(moved.projectedLandingBottomRow).toBe(bruteLanding(board, 'z', moved.targetX)!)
  })

  test('only r0 is planned for z; other rotations reject', () => {
    expect(planObservedInitialPiece(snapshotAt('z', 4))).toBeDefined()
    for (const r of [1, 2, 3]) {
      expect(planObservedInitialPiece(snapshotAt('z', 4, undefined, r))).toBeUndefined()
    }
  })
})

// ---------- rejects ----------

describe('bot-piece-planner rejects fail closed', () => {
  test('unknown / uppercase types reject (z now accepts)', () => {
    for (const t of ['Z', 'J', 'L', 'S', 'I', 'T', 'O', 'q', 'Q', 'x', '', 'jj']) {
      expect(planObservedInitialPiece(snapshotAt(t, 4))).toBeUndefined()
    }
    // Unknown lowercase `q` explicitly yields null-plan (undefined here).
    expect(planObservedInitialPiece(snapshotAt('q', 4))).toBeUndefined()
    expect(observedInitialPieceCells('q', 4, 39)).toBeUndefined()
    // Lowercase observed types accept on an empty board.
    for (const p of PIECES) {
      expect(planObservedInitialPiece(snapshotAt(p, 4))).toBeDefined()
    }
  })

  test('rotations reject', () => {
    for (const p of PIECES) {
      for (const r of [1, 2, 3]) {
        expect(planObservedInitialPiece(snapshotAt(p, 4, undefined, r))).toBeUndefined()
      }
    }
  })

  test('fractional / out-of-range x rejects per piece', () => {
    for (const p of PIECES) {
      const { minX, maxX } = bruteRange(p)
      for (const x of [minX - 1, maxX + 1, 4.5, NaN, Infinity, '4' as unknown, null as unknown]) {
        const s = snapshotAt(p, 4)
        ;(s.falling as Record<string, unknown>)['x'] = x
        expect(planObservedInitialPiece(s)).toBeUndefined()
      }
      // Bounds themselves accept on an empty board.
      expect(planObservedInitialPiece(snapshotAt(p, minX))).toBeDefined()
      expect(planObservedInitialPiece(snapshotAt(p, maxX))).toBeDefined()
    }
    // I/O/z footprint bounds: i rejects 0/8, o accepts 0 but rejects 9,
    // z (1..8) rejects 0/9 but accepts 1/8.
    expect(planObservedInitialPiece(snapshotAt('i', 0))).toBeUndefined()
    expect(planObservedInitialPiece(snapshotAt('i', 8))).toBeUndefined()
    expect(planObservedInitialPiece(snapshotAt('o', 0))).toBeDefined()
    expect(planObservedInitialPiece(snapshotAt('o', 9))).toBeUndefined()
    expect(planObservedInitialPiece(snapshotAt('z', 0))).toBeUndefined()
    expect(planObservedInitialPiece(snapshotAt('z', 9))).toBeUndefined()
    expect(planObservedInitialPiece(snapshotAt('z', 1))).toBeDefined()
    expect(planObservedInitialPiece(snapshotAt('z', 8))).toBeDefined()
  })

  test('malformed snapshots reject', () => {
    expect(planObservedInitialPiece(null)).toBeUndefined()
    expect(planObservedInitialPiece(undefined)).toBeUndefined()
    expect(planObservedInitialPiece([])).toBeUndefined()
    expect(planObservedInitialPiece({})).toBeUndefined()
    expect(planObservedInitialPiece({ board: emptyBoard() })).toBeUndefined()
    const badBoard = snapshotAt('t', 4)
    badBoard.board[0]!.length = 9 as never
    expect(planObservedInitialPiece(badBoard)).toBeUndefined()
    const badCell = snapshotAt('t', 4)
    badCell.board[10]![0] = 'xx'
    expect(planObservedInitialPiece(badCell)).toBeUndefined()
    expect(planObservedInitialPiece({ ...snapshotAt('t', 4), junk: 1 })).toBeUndefined()
  })
})

// ---------- empty board fits ----------

describe('bot-piece-planner empty board fits', () => {
  test('each piece at x=4 lands on row 39 with 4 free in-bounds cells', () => {
    for (const p of PIECES) {
      const plan = planObservedInitialPiece(snapshotAt(p, 4))!
      expect(plan).toBeDefined()
      expect(plan.pieceType).toBe(p)
      expect(plan.projectedLandingBottomRow).toBe(39)
      expect(plan.projectedFullRows).toBe(0)
      // Holes depend on the footprint: most shapes rest flush (0), but the s
      // knob overhangs an empty cell below it on an empty board (1). Compare
      // against the independent brute best instead of hard-coding 0.
      expect(plan.projectedHoles).toBe(bruteBestFor(emptyBoard(), p, plan.targetX)!.holes)
      const cells = observedInitialPieceCells(p, plan.targetX, plan.projectedLandingBottomRow)!
      expect(cells).toHaveLength(4)
      const uniq = new Set(cells.map(([r, c]) => `${r},${c}`))
      expect(uniq.size).toBe(4)
      for (const [r, c] of cells) {
        expect(r).toBeGreaterThanOrEqual(0)
        expect(r).toBeLessThan(40)
        expect(c).toBeGreaterThanOrEqual(0)
        expect(c).toBeLessThan(10)
      }
      // Stamped cells equal the independent brute footprint at row 39.
      const brute = bruteCells(p, plan.targetX, 39)
        .map(([r, c]) => `${r},${c}`)
        .sort()
      expect([...cells].map(([r, c]) => `${r},${c}`).sort()).toEqual(brute)
    }
  })

  test('helper round-trips the seven footprints at the observed x=4 row 39', () => {
    const at = (p: ObservedInitialPieceType) =>
      [...observedInitialPieceCells(p, 4, 39)!].map(([r, c]) => `${r},${c}`).sort()
    expect(at('j')).toEqual(['38,3', '39,3', '39,4', '39,5'])
    expect(at('l')).toEqual(['38,5', '39,3', '39,4', '39,5'])
    expect(at('s')).toEqual(['38,4', '38,5', '39,3', '39,4'])
    expect(at('i')).toEqual(['39,3', '39,4', '39,5', '39,6'])
    expect(at('t')).toEqual(['38,4', '39,3', '39,4', '39,5'])
    expect(at('o')).toEqual(['38,4', '38,5', '39,4', '39,5'])
    expect(at('z')).toEqual(['38,3', '38,4', '39,4', '39,5'])
  })
})

// ---------- L parity ----------

describe('bot-piece-planner L parity with planObservedL', () => {
  test('L results match the L-only planner on representative inputs', () => {
    const boards: (string | null)[][][] = [emptyBoard()]
    const blocked = emptyBoard()
    blocked[39]![4] = 'o'
    boards.push(blocked)
    const rand = mulberry32(20240)
    for (let i = 0; i < 5; i += 1) {
      const b = emptyBoard()
      for (let k = 0; k < 20; k += 1) {
        b[Math.floor(rand() * 40)]![Math.floor(rand() * 10)] = 'o'
      }
      boards.push(b)
    }
    for (const board of boards) {
      for (const x of [1, 4, 8]) {
        const input = {
          board: board.map((r) => [...r]),
          falling: { type: 'l', r: 0, x, y: 26, hy: 26 },
          piecesPlaced: 0,
        }
        const general = planObservedInitialPiece(structuredClone(input))
        const specific = planObservedL(structuredClone(input))
        expect(general?.targetX).toBe(specific?.targetX)
        expect(general?.projectedLandingBottomRow).toBe(specific?.projectedLandingBottomRow)
        expect(general?.projectedFullRows).toBe(specific?.projectedFullRows)
        expect(general?.projectedHoles).toBe(specific?.projectedHoles)
        expect(general?.projectedHeightSum).toBe(specific?.projectedHeightSum)
        expect(general?.horizontalDelta).toBe(specific?.horizontalDelta)
        if (general) expect(general.pieceType).toBe('l')
      }
    }
  })
})

// ---------- randomized brute force ----------

describe('bot-piece-planner randomized sparse boards (seeded, deterministic)', () => {
  test('plans match an independent brute loop + ranking', () => {
    const rand = mulberry32(0x516e65)
    let checked = 0
    let definedCount = 0
    for (let i = 0; i < 48; i += 1) {
      const board = emptyBoard()
      const fills = 5 + Math.floor(rand() * 25)
      for (let k = 0; k < fills; k += 1) {
        board[Math.floor(rand() * 40)]![Math.floor(rand() * 10)] = 'o'
      }
      for (const piece of PIECES) {
        const { minX, maxX } = bruteRange(piece)
        const actualX = minX + Math.floor(rand() * (maxX - minX + 1))
        const input = {
          board: board.map((r) => [...r]),
          falling: { type: piece, r: 0, x: actualX, y: 26, hy: 26 },
          piecesPlaced: i % 7,
        }
        const plan = planObservedInitialPiece(structuredClone(input))
        const expected = bruteBestFor(board, piece, actualX)
        if (expected === undefined) {
          expect(plan).toBeUndefined()
        } else {
          expect(plan).toBeDefined()
          definedCount += 1
          expect(plan!.pieceType).toBe(piece)
          expect(plan!.targetX).toBe(expected.targetX)
          expect(plan!.projectedLandingBottomRow).toBe(expected.bottom)
          expect(plan!.projectedFullRows).toBe(expected.fullRows)
          expect(plan!.projectedHoles).toBe(expected.holes)
          expect(plan!.projectedHeightSum).toBe(expected.heightSum)
          expect(plan!.horizontalDelta).toBe(expected.targetX - actualX)
          const atCells = bruteCells(piece, plan!.targetX, plan!.projectedLandingBottomRow)
          expect(bruteFree(board, atCells)).toBe(true)
          const below = plan!.projectedLandingBottomRow + 1
          if (below < 40) {
            expect(bruteFree(board, bruteCells(piece, plan!.targetX, below))).toBe(false)
          } else {
            expect(plan!.projectedLandingBottomRow).toBe(39)
          }
        }
        checked += 1
      }
    }
    expect(checked).toBe(48 * PIECES.length)
    expect(definedCount).toBeGreaterThan(100)
  })
})

// ---------- obstacles / no candidates ----------

describe('bot-piece-planner obstacles and dead boards', () => {
  test('single block forces a higher landing for the covered target', () => {
    const board = emptyBoard()
    board[39]![4] = 'o'
    // Covered centers can no longer rest on row 39.
    expect(bruteLanding(board, 't', 4)).toBe(38)
    expect(bruteLanding(board, 'i', 4)).toBe(38)
    const plan = planObservedInitialPiece(snapshotAt('t', 4, board))!
    expect(plan).toBeDefined()
    expect(plan.projectedLandingBottomRow).toBe(bruteLanding(board, 't', plan.targetX)!)
    expect(plan.targetX).toBe(bruteBestFor(board, 't', 4)!.targetX)
  })

  test('blocked top rows reject all candidates', () => {
    const row1 = emptyBoard()
    for (let c = 0; c < 10; c += 1) row1[1]![c] = 'z'
    // Row 1 full blocks every b=1 start; the flat I footprint starts at b=0
    // on the still-empty row 0, so I alone survives (landing row 0). This
    // documents the I bottom-row-0 distinction, not a game rule.
    for (const p of ['j', 'l', 's', 't', 'o', 'z'] as const) {
      expect(planObservedInitialPiece(snapshotAt(p, 4, row1))).toBeUndefined()
    }
    const iPlan = planObservedInitialPiece(snapshotAt('i', 4, row1))!
    expect(iPlan).toBeDefined()
    expect(iPlan.projectedLandingBottomRow).toBe(0)
    const full = Array.from({ length: 40 }, () => Array<string | null>(10).fill('q'))
    for (const p of PIECES) expect(planObservedInitialPiece(snapshotAt(p, 4, full))).toBeUndefined()
    // Row 0 full blocks every b=1 start's upper cell, and also the flat I
    // row at b=0 itself, so nothing survives.
    const top = emptyBoard()
    for (let c = 0; c < 10; c += 1) top[0]![c] = 'z'
    for (const p of PIECES) {
      expect(planObservedInitialPiece(snapshotAt(p, 4, top))).toBeUndefined()
    }
  })
})

// ---------- ties / determinism / freeze ----------

describe('bot-piece-planner ties, determinism and freezing', () => {
  test('does not mutate input and returns a frozen small plan', () => {
    for (const p of PIECES) {
      const input = snapshotAt(p, 4)
      const before = structuredClone(input)
      const plan = planObservedInitialPiece(input)!
      expect(plan).toBeDefined()
      expect(input).toEqual(before)
      expect(Object.isFrozen(plan)).toBe(true)
      expect(Object.keys(plan).sort()).toEqual(
        [
          'horizontalDelta',
          'pieceType',
          'projectedFullRows',
          'projectedHeightSum',
          'projectedHoles',
          'projectedLandingBottomRow',
          'reason',
          'targetX',
        ].sort(),
      )
      expect((plan as unknown as Record<string, unknown>)['board']).toBeUndefined()
      expect(JSON.stringify(plan)).not.toContain('"board"')
      ;(input.board as (string | null)[][])[39]![0] = 'z'
      expect(plan.pieceType).toBe(p)
      const again = planObservedInitialPiece(before)!
      expect(again).toEqual(plan)
      expect(again).not.toBe(plan)
    }
  })

  test('empty board is deterministic and tail-breaks match brute force', () => {
    for (const p of PIECES) {
      const { minX } = bruteRange(p)
      const first = planObservedInitialPiece(snapshotAt(p, 4))!
      const second = planObservedInitialPiece(snapshotAt(p, 4))!
      expect(second).toEqual(first)
      expect(first.targetX).toBe(bruteBestFor(emptyBoard(), p, 4)!.targetX)
      const edge = planObservedInitialPiece(snapshotAt(p, minX, emptyBoard()))!
      expect(edge.targetX).toBe(bruteBestFor(emptyBoard(), p, minX)!.targetX)
      expect(edge.horizontalDelta).toBe(edge.targetX - minX)
    }
  })

  test('getters and proxies never invoked (fail closed via parser)', () => {
    let calls = 0
    const input: Record<string, unknown> = {}
    Object.defineProperty(input, 'board', {
      enumerable: true,
      configurable: true,
      get() {
        calls += 1
        return emptyBoard()
      },
    })
    Object.defineProperty(input, 'falling', {
      enumerable: true,
      configurable: true,
      value: { type: 't', r: 0, x: 4, y: 26, hy: 26 },
    })
    Object.defineProperty(input, 'piecesPlaced', {
      enumerable: true,
      configurable: true,
      value: 0,
    })
    expect(planObservedInitialPiece(input)).toBeUndefined()
    expect(calls).toBe(0)

    let cellCalls = 0
    const board = emptyBoard()
    Object.defineProperty(board[5]!, '3', {
      enumerable: true,
      configurable: true,
      get() {
        cellCalls += 1
        return null
      },
    })
    expect(
      planObservedInitialPiece({
        board,
        falling: { type: 't', r: 0, x: 4, y: 26, hy: 26 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()
    expect(cellCalls).toBe(0)
  })

  test('no I/O, no globals, no randomness in source', async () => {
    const text = await Bun.file(new URL('./bot-piece-planner.ts', import.meta.url)).text()
    expect(text).not.toMatch(/fetch\s*\(/)
    expect(text).not.toMatch(/WebSocket/)
    expect(text).not.toMatch(/process\./)
    expect(text).not.toMatch(/Math\.random/)
    expect(text).not.toMatch(/Date\.now/)
    expect(text).not.toMatch(/setTimeout/)
    expect(text).not.toMatch(/Input\.dispatch/)
    expect(text).not.toMatch(/new Function\(/)
    expect(text).not.toMatch(/console\./)
    expect(text).toMatch(/VERTICAL DROP APPROXIMATION/)
    expect(text).toMatch(/5\.2.*7\.2|row-association/i)
    expect(text).toMatch(/5-7s/)
    expect(text).toMatch(/seven/)
    expect(text).toMatch(/one-match|one isolated|one observation each/i)
    expect(text).toMatch(/nonauthoritative/i)
    expect(text).toMatch(/no physics/i)
    expect(text).toMatch(/no.*line-clear/i)
    expect(text).toMatch(/reachability/i)
    expect(text).toMatch(/no keys/i)
    expect(text).toMatch(/r=0.*only|only r=0/i)
    expect(text).toMatch(/parseObservedBotBoard/)
    expect(text).toMatch(/measureObservedBoard/)
    const testText = await Bun.file(new URL('./bot-piece-planner.test.ts', import.meta.url)).text()
    expect(testText.length).toBeGreaterThan(1000)
  })
})
