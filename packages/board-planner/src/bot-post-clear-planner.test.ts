/**
 * bot-post-clear-planner.test.ts — structural tests for the experimental
 * offline estimated post-clear planner (`planEstimatedPostClearPiece`).
 *
 * Provisional semantics (mirrors `bot-piece-planner.ts` + `bot-clear-estimate.ts`):
 * seven r=0 footprints from isolated one-match two-browser snapshots with
 * gravity running (5-7s gaps), row association approximate/nonauthoritative,
 * r0 only. Each candidate is a static-board vertical drop approximation; the
 * winner maximizes pre-clear full rows then minimizes POST-clear
 * holes/height/bumpiness (simultaneous single-pass estimate, order preserved,
 * fresh empty rows on top, no cascade), then movement distance, then targetX.
 * No physics, no reachability, no rotation/movement, no Bot control/keys, no
 * scoring/garbage/tower or official claims; opt-in bot-board may use it.
 */

import { describe, expect, test } from 'bun:test'
import { BOT_BOARD_COLS, BOT_BOARD_ROWS } from './bot-board'
import { planObservedInitialPiece, type ObservedInitialPieceType } from './bot-piece-planner'
import { planEstimatedPostClearPiece } from './bot-post-clear-planner'

const PIECES: readonly ObservedInitialPieceType[] = ['j', 'l', 's', 'i', 't', 'o', 'z']

// Independent literal offsets (NOT imported logic under test).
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
  // Strictly bounded independent drop (mirrors the 40-step cap).
  for (let step = 0; step < 40; step += 1) {
    if (b + 1 >= 40) break
    if (!bruteFree(board, bruteCells(piece, x, b + 1))) break
    b += 1
  }
  return b
}

/** Fully independent simultaneous-clear + metrics reference. */
function referencePostClear(board: (string | null)[][]): {
  cleared: number
  holes: number
  heightSum: number
  bumpiness: number
} {
  const kept = board.filter((row) => !row.every((cell) => cell !== null))
  const cleared = board.length - kept.length
  const rows: (string | null)[][] = []
  for (let i = 0; i < cleared; i += 1) rows.push(Array<string | null>(10).fill(null))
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
  const heightSum = heights.reduce((a, v) => a + v, 0)
  let bumpiness = 0
  for (let c = 0; c + 1 < 10; c += 1) bumpiness += Math.abs(heights[c]! - heights[c + 1]!)
  return { cleared, holes, heightSum, bumpiness }
}

interface BrutePostBest {
  targetX: number
  bottom: number
  preFull: number
  postHoles: number
  postHeight: number
  postBump: number
}

function bruteBestPostClear(
  board: (string | null)[][],
  piece: ObservedInitialPieceType,
  actualX: number,
): BrutePostBest | undefined {
  const { minX, maxX } = bruteRange(piece)
  let best: BrutePostBest | undefined
  for (let x = minX; x <= maxX; x += 1) {
    const b = bruteLanding(board, piece, x)
    if (b === undefined) continue
    const copy = board.map((row) => [...row])
    for (const [r, c] of bruteCells(piece, x, b)) copy[r]![c] = piece
    let preFull = 0
    for (const row of copy) if (row.every((cell) => cell !== null)) preFull += 1
    const post = referencePostClear(copy)
    const cand: BrutePostBest = {
      targetX: x,
      bottom: b,
      preFull,
      postHoles: post.holes,
      postHeight: post.heightSum,
      postBump: post.bumpiness,
    }
    if (!best) {
      best = cand
      continue
    }
    const mv = Math.abs(x - actualX)
    const bm = Math.abs(best.targetX - actualX)
    let better = false
    if (cand.preFull !== best.preFull) better = cand.preFull > best.preFull
    else if (cand.postHoles !== best.postHoles) better = cand.postHoles < best.postHoles
    else if (cand.postHeight !== best.postHeight) better = cand.postHeight < best.postHeight
    else if (cand.postBump !== best.postBump) better = cand.postBump < best.postBump
    else if (mv !== bm) better = mv < bm
    else better = cand.targetX < best.targetX
    if (better) best = cand
  }
  return best
}

describe('bot-post-clear-planner empty board', () => {
  test('empty board: t lands row 39, zero pre-clear rows, matches independent reference', () => {
    const plan = planEstimatedPostClearPiece(snapshotAt('t', 4))!
    expect(plan).toBeDefined()
    expect(plan.pieceType).toBe('t')
    expect(plan.projectedLandingBottomRow).toBe(39)
    expect(plan.estimatedPreClearFullRows).toBe(0)
    const expected = bruteBestPostClear(emptyBoard(), 't', 4)!
    expect(plan.targetX).toBe(expected.targetX)
    expect(plan.projectedLandingBottomRow).toBe(expected.bottom)
    expect(plan.estimatedPreClearFullRows).toBe(expected.preFull)
    expect(plan.estimatedPostClearHoles).toBe(expected.postHoles)
    expect(plan.estimatedPostClearHeightSum).toBe(expected.postHeight)
    expect(plan.estimatedPostClearBumpiness).toBe(expected.postBump)
    expect(plan.horizontalDelta).toBe(plan.targetX - 4)
  })

  test('empty board: all seven pieces match independent post-clear ranking', () => {
    for (const p of PIECES) {
      const plan = planEstimatedPostClearPiece(snapshotAt(p, 4))!
      const expected = bruteBestPostClear(emptyBoard(), p, 4)!
      expect(plan.targetX).toBe(expected.targetX)
      expect(plan.projectedLandingBottomRow).toBe(39)
      expect(plan.estimatedPreClearFullRows).toBe(0)
      expect(plan.estimatedPostClearHoles).toBe(expected.postHoles)
      expect(plan.estimatedPostClearHeightSum).toBe(expected.postHeight)
      expect(plan.estimatedPostClearBumpiness).toBe(expected.postBump)
    }
  })
})

describe('bot-post-clear-planner clears', () => {
  test('one simultaneous clear: bottom row full', () => {
    const board = emptyBoard()
    board[39] = Array<string | null>(10).fill('x')
    board[38]![0] = 'a'
    const plan = planEstimatedPostClearPiece(snapshotAt('t', 4, board))!
    expect(plan).toBeDefined()
    expect(plan.estimatedPreClearFullRows).toBeGreaterThanOrEqual(1)
    const expected = bruteBestPostClear(board, 't', 4)!
    expect(plan.targetX).toBe(expected.targetX)
    expect(plan.projectedLandingBottomRow).toBe(expected.bottom)
    expect(plan.estimatedPreClearFullRows).toBe(expected.preFull)
    expect(plan.estimatedPostClearHoles).toBe(expected.postHoles)
    expect(plan.estimatedPostClearHeightSum).toBe(expected.postHeight)
    expect(plan.estimatedPostClearBumpiness).toBe(expected.postBump)
  })

  test('multi simultaneous clears: two full rows', () => {
    const board = emptyBoard()
    board[39] = Array<string | null>(10).fill('x')
    board[37] = Array<string | null>(10).fill('y')
    board[38]![3] = 'k'
    const plan = planEstimatedPostClearPiece(snapshotAt('o', 4, board))!
    expect(plan).toBeDefined()
    expect(plan.estimatedPreClearFullRows).toBeGreaterThanOrEqual(2)
    const expected = bruteBestPostClear(board, 'o', 4)!
    expect(plan.targetX).toBe(expected.targetX)
    expect(plan.estimatedPreClearFullRows).toBe(expected.preFull)
    expect(plan.estimatedPostClearHoles).toBe(expected.postHoles)
    expect(plan.estimatedPostClearHeightSum).toBe(expected.postHeight)
    expect(plan.estimatedPostClearBumpiness).toBe(expected.postBump)
  })

  test('full row removal extremes: full board rejects, single-row clear defined', () => {
    const full = Array.from({ length: 40 }, () => Array<string | null>(10).fill('q'))
    for (const p of PIECES) {
      expect(planEstimatedPostClearPiece(snapshotAt(p, 4, full))).toBeUndefined()
    }
    // One full row still leaves candidates (they stack above it).
    const oneFull = emptyBoard()
    oneFull[39] = Array<string | null>(10).fill('e')
    const plan = planEstimatedPostClearPiece(snapshotAt('t', 4, oneFull))!
    expect(plan.estimatedPreClearFullRows).toBeGreaterThanOrEqual(1)
  })
})

describe('bot-post-clear-planner divergence from pre-clear planner', () => {
  function divergenceBoard(): (string | null)[][] {
    const board = emptyBoard()
    board[38] = Array<string | null>(10).fill('o')
    board[39] = ['o', 'o', 'o', null, null, 'o', 'o', 'o', 'o', 'o']
    board[14]![4] = 'o'
    board[22]![7] = 'o'
    return board
  }

  test('explicit fixture: old picks target 2, new estimator picks target 1', () => {
    const board = divergenceBoard()
    const input = snapshotAt(
      't',
      4,
      board.map((r) => [...r]),
      0,
      0,
    )
    const oldPlan = planObservedInitialPiece(structuredClone(input))!
    expect(oldPlan).toBeDefined()
    expect(oldPlan.targetX).toBe(2)
    expect(oldPlan.projectedLandingBottomRow).toBe(37)
    expect(oldPlan.projectedFullRows).toBe(1)

    const plan = planEstimatedPostClearPiece(structuredClone(input))!
    expect(plan).toBeDefined()
    // Exact independently verified post-clear winner for this fixture.
    expect(plan.pieceType).toBe('t')
    expect(plan.targetX).toBe(1)
    expect(plan.horizontalDelta).toBe(-3)
    expect(plan.projectedLandingBottomRow).toBe(37)
    expect(plan.estimatedPreClearFullRows).toBe(1)
    expect(plan.estimatedPostClearHoles).toBe(39)
    expect(plan.estimatedPostClearHeightSum).toBe(53)
    expect(plan.estimatedPostClearBumpiness).toBe(85)
    // Independent brute ranking agrees (reproducible, no shared planner code).
    const expected = bruteBestPostClear(board, 't', 4)!
    expect(expected.targetX).toBe(1)
    expect(expected.bottom).toBe(37)
    expect(expected.preFull).toBe(1)
    expect(expected.postHoles).toBe(39)
    expect(expected.postHeight).toBe(53)
    expect(expected.postBump).toBe(85)
    expect(plan.targetX).toBe(expected.targetX)
    expect(plan.projectedLandingBottomRow).toBe(expected.bottom)
  })
})

describe('bot-post-clear-planner rejects fail closed', () => {
  test('unknown q / uppercase reject', () => {
    for (const t of ['q', 'Q', 'x', 'Z', 'J', '']) {
      expect(planEstimatedPostClearPiece(snapshotAt(t, 4))).toBeUndefined()
    }
    for (const p of PIECES) {
      expect(planEstimatedPostClearPiece(snapshotAt(p, 4))).toBeDefined()
    }
  })

  test('rotations reject', () => {
    for (const p of PIECES) {
      for (const r of [1, 2, 3]) {
        expect(planEstimatedPostClearPiece(snapshotAt(p, 4, undefined, r))).toBeUndefined()
      }
    }
  })

  test('fractional / out-of-range / non-integer x rejects', () => {
    for (const p of PIECES) {
      const { minX, maxX } = bruteRange(p)
      for (const x of [minX - 1, maxX + 1, 4.5, NaN, Infinity]) {
        const s = snapshotAt(p, 4)
        ;(s.falling as Record<string, unknown>)['x'] = x
        expect(planEstimatedPostClearPiece(s)).toBeUndefined()
      }
      expect(planEstimatedPostClearPiece(snapshotAt(p, minX))).toBeDefined()
      expect(planEstimatedPostClearPiece(snapshotAt(p, maxX))).toBeDefined()
    }
    expect(planEstimatedPostClearPiece(snapshotAt('t', 0))).toBeUndefined()
    expect(planEstimatedPostClearPiece(snapshotAt('t', 9))).toBeUndefined()
  })

  test('malformed, sparse, accessor, proxy fail closed without invoking getters', () => {
    expect(planEstimatedPostClearPiece(null)).toBeUndefined()
    expect(planEstimatedPostClearPiece(undefined)).toBeUndefined()
    expect(planEstimatedPostClearPiece([])).toBeUndefined()
    expect(planEstimatedPostClearPiece({})).toBeUndefined()
    expect(planEstimatedPostClearPiece({ board: emptyBoard() })).toBeUndefined()
    const short = Array.from({ length: 39 }, () => Array<string | null>(10).fill(null))
    expect(
      planEstimatedPostClearPiece(snapshotAt('t', 4, short as (string | null)[][])),
    ).toBeUndefined()
    // Extra key fails closed.
    expect(planEstimatedPostClearPiece({ ...snapshotAt('t', 4), junk: 1 })).toBeUndefined()
    // Throwing accessor is never invoked.
    let calls = 0
    const accessor = snapshotAt('t', 4)
    Object.defineProperty(accessor.board[0]!, '0', {
      get() {
        calls += 1
        throw new Error('must not be invoked')
      },
    })
    expect(planEstimatedPostClearPiece(accessor)).toBeUndefined()
    expect(calls).toBe(0)
    // Throwing proxy fails closed without throwing.
    const proxy = new Proxy(snapshotAt('t', 4), {
      getOwnPropertyDescriptor() {
        throw new Error('proxy trap')
      },
    })
    expect(planEstimatedPostClearPiece(proxy)).toBeUndefined()
  })
})

describe('bot-post-clear-planner purity, determinism, freezing', () => {
  test('does not mutate input and returns frozen scalar-only summary', () => {
    const input = snapshotAt('t', 4)
    const before = structuredClone(input)
    const plan = planEstimatedPostClearPiece(input)!
    expect(plan).toBeDefined()
    expect(input).toEqual(before)
    expect(Object.isFrozen(plan)).toBe(true)
    expect(Object.keys(plan).sort()).toEqual(
      [
        'estimatedPostClearBumpiness',
        'estimatedPostClearHeightSum',
        'estimatedPostClearHoles',
        'estimatedPreClearFullRows',
        'horizontalDelta',
        'pieceType',
        'projectedLandingBottomRow',
        'reason',
        'targetX',
      ].sort(),
    )
    expect((plan as unknown as Record<string, unknown>)['board']).toBeUndefined()
    expect(JSON.stringify(plan)).not.toContain('"board"')
    expect(typeof plan.reason).toBe('string')
    // Mutating input afterwards cannot move the frozen earlier result.
    ;(input.board as (string | null)[][])[39]![0] = 'z'
    expect(plan.pieceType).toBe('t')
    const again = planEstimatedPostClearPiece(before)!
    expect(again).toEqual(plan)
    expect(again).not.toBe(plan)
  })

  test('seeded randomized boards match independent post-clear brute ranking', () => {
    const rand = mulberry32(0x9057ac1e)
    let checked = 0
    let definedCount = 0
    for (let i = 0; i < 24; i += 1) {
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
          piecesPlaced: i % 5,
        }
        const plan = planEstimatedPostClearPiece(structuredClone(input))
        const expected = bruteBestPostClear(board, piece, actualX)
        if (expected === undefined) {
          expect(plan).toBeUndefined()
        } else {
          expect(plan).toBeDefined()
          definedCount += 1
          expect(plan!.pieceType).toBe(piece)
          expect(plan!.targetX).toBe(expected.targetX)
          expect(plan!.projectedLandingBottomRow).toBe(expected.bottom)
          expect(plan!.estimatedPreClearFullRows).toBe(expected.preFull)
          expect(plan!.estimatedPostClearHoles).toBe(expected.postHoles)
          expect(plan!.estimatedPostClearHeightSum).toBe(expected.postHeight)
          expect(plan!.estimatedPostClearBumpiness).toBe(expected.postBump)
          expect(plan!.horizontalDelta).toBe(expected.targetX - actualX)
        }
        checked += 1
      }
    }
    expect(checked).toBe(24 * PIECES.length)
    expect(definedCount).toBeGreaterThan(50)
  })

  test('no I/O, no globals, no randomness in source; remarks present', async () => {
    const text = await Bun.file(new URL('./bot-post-clear-planner.ts', import.meta.url)).text()
    expect(text).not.toMatch(/fetch\s*\(/)
    expect(text).not.toMatch(/WebSocket/)
    expect(text).not.toMatch(/process\./)
    expect(text).not.toMatch(/Math\.random/)
    expect(text).not.toMatch(/Date\.now/)
    expect(text).not.toMatch(/setTimeout/)
    expect(text).not.toMatch(/console\./)
    expect(text).not.toMatch(/Input\.dispatch/)
    expect(text).not.toMatch(/new Function\(/)
    expect(text).toMatch(/parseObservedBotBoard/)
    expect(text).toMatch(/measureObservedBoard/)
    expect(text).toMatch(/estimatePostClearBoard/)
    expect(text).toMatch(/observedInitialPieceCells/)
    expect(text).toMatch(/observedInitialXRange/)
    expect(text).toMatch(/observedInitialStartBottomRow/)
    expect(text).toMatch(/VERTICAL DROP APPROXIMATION/)
    expect(text).toMatch(/simultaneous/i)
    expect(text).toMatch(/no physics/i)
    expect(text).toMatch(/reachability/i)
    expect(text).toMatch(/not wired/i)
    expect(text).toMatch(/no.*scoring|no scoring/i)
    expect(text).toMatch(/garbage/i)
    expect(text).toMatch(/planEstimatedPostClearPiece/)
  })
})
