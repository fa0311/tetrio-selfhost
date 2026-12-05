import { describe, expect, test } from 'bun:test'
import { measureObservedBoard } from './bot-board-metrics'
import { BOT_BOARD_COLS, BOT_BOARD_ROWS } from './bot-board'
import { observedLCells, planObservedL } from './bot-l-planner'

// ---------- helpers ----------

function emptyBoard(): (string | null)[][] {
  return Array.from({ length: BOT_BOARD_ROWS }, () =>
    Array<string | null>(BOT_BOARD_COLS).fill(null),
  )
}

function lSnapshotAt(x: number, board?: (string | null)[][]) {
  return {
    board: board ?? emptyBoard(),
    falling: { type: 'l', r: 0, x, y: 26, hy: 26 },
    piecesPlaced: 0,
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

// Independent oracle: direct cell computation without using planner internals.
function bruteCells(x: number, b: number): [number, number][] {
  return [
    [b - 1, x + 1],
    [b, x - 1],
    [b, x],
    [b, x + 1],
  ]
}

function bruteFree(board: (string | null)[][], cells: [number, number][]): boolean {
  for (const [r, c] of cells) {
    if (r < 0 || r >= 40 || c < 0 || c >= 10) return false
    if (board[r]![c]! !== null) return false
  }
  return true
}

function bruteLanding(board: (string | null)[][], x: number): number | undefined {
  if (!Number.isInteger(x) || x < 1 || x > 8) return undefined
  if (!bruteFree(board, bruteCells(x, 1))) return undefined
  let b = 1
  while (b + 1 < 40) {
    if (!bruteFree(board, bruteCells(x, b + 1))) break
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

function bruteBestFor(board: (string | null)[][], actualX: number): BruteBest | undefined {
  let best: BruteBest | undefined
  for (let x = 1; x <= 8; x += 1) {
    const b = bruteLanding(board, x)
    if (b === undefined) continue
    const copy = board.map((row) => [...row])
    for (const [r, c] of bruteCells(x, b)) copy[r]![c] = 'l'
    const m = measureObservedBoard({
      board: copy,
      falling: { type: 'l', r: 0, x, y: b, hy: b },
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

// ---------- empty board ----------

describe('bot-l-planner empty board', () => {
  test('original empty L at x4 yields valid 4-cell candidate', () => {
    const plan = planObservedL(lSnapshotAt(4))!
    expect(plan).toBeDefined()
    expect(Number.isInteger(plan.targetX)).toBe(true)
    expect(plan.targetX).toBeGreaterThanOrEqual(1)
    expect(plan.targetX).toBeLessThanOrEqual(8)
    expect(plan.horizontalDelta).toBe(plan.targetX - 4)
    expect(plan.projectedLandingBottomRow).toBe(39)
    expect(plan.projectedFullRows).toBe(0)
    expect(plan.projectedHoles).toBe(0)
    expect(plan.projectedHeightSum).toBe(4)
    expect(typeof plan.reason).toBe('string')
    // Valid 4-cell location via helper.
    const cells = observedLCells(plan.targetX, plan.projectedLandingBottomRow)!
    expect(cells).toHaveLength(4)
    const uniq = new Set(cells.map(([r, c]) => `${r},${c}`))
    expect(uniq.size).toBe(4)
    for (const [r, c] of cells) {
      expect(r).toBeGreaterThanOrEqual(0)
      expect(r).toBeLessThan(40)
      expect(c).toBeGreaterThanOrEqual(0)
      expect(c).toBeLessThan(10)
    }
    expect(Object.isFrozen(plan)).toBe(true)
  })

  test('observed L real placement matches predicted cells for empty x4', () => {
    // Browser evidence: empty board x=4 hard drop locked
    // (38,5),(39,3),(39,4),(39,5). No game-runtime claim; pure structural check.
    const cells = observedLCells(4, 39)!
    const sorted = [...cells].map(([r, c]) => `${r},${c}`).sort()
    expect(sorted).toEqual(['38,5', '39,3', '39,4', '39,5'])
  })

  test('observed shifted L placement matches the structural footprint', () => {
    // Second sandbox observation: x=3 on an existing stack; gravity also ran.
    const cells = observedLCells(3, 28)!
    expect([...cells].map(([r, c]) => `${r},${c}`).sort()).toEqual(['27,4', '28,2', '28,3', '28,4'])
  })

  test('helper bounds', () => {
    expect(observedLCells(0, 39)).toBeUndefined()
    expect(observedLCells(9, 39)).toBeUndefined()
    expect(observedLCells(4.5, 39)).toBeUndefined()
    expect(observedLCells(4, 0)).toBeUndefined()
    expect(observedLCells(4, 40)).toBeUndefined()
    expect(observedLCells(1, 1)).toBeDefined()
    expect(observedLCells(8, 39)).toBeDefined()
    const a = observedLCells(4, 39)!
    const b = observedLCells(4, 39)!
    expect(a).toEqual(b)
    expect(a).not.toBe(b)
  })
})

// ---------- randomized brute force ----------

describe('bot-l-planner randomized sparse boards (seeded, deterministic)', () => {
  test('1000 cases: landing + ranking match independent brute force', () => {
    const rand = mulberry32(0x1a2b3c4d)
    let checked = 0
    let definedCount = 0
    for (let i = 0; i < 1000; i += 1) {
      const board = emptyBoard()
      // Sparse: ~20 random single blocks ('o'), deterministic positions.
      const fills = 5 + Math.floor(rand() * 25)
      for (let k = 0; k < fills; k += 1) {
        const r = Math.floor(rand() * 40)
        const c = Math.floor(rand() * 10)
        board[r]![c] = 'o'
      }
      const actualX = 1 + Math.floor(rand() * 8)
      const input = {
        board,
        falling: { type: 'l', r: 0, x: actualX, y: 26, hy: 26 },
        piecesPlaced: i % 7,
      }
      const plan = planObservedL(structuredClone(input))
      const expected = bruteBestFor(board, actualX)
      if (expected === undefined) {
        expect(plan).toBeUndefined()
      } else {
        expect(plan).toBeDefined()
        definedCount += 1
        expect(plan!.targetX).toBe(expected.targetX)
        expect(plan!.projectedLandingBottomRow).toBe(expected.bottom)
        expect(plan!.projectedFullRows).toBe(expected.fullRows)
        expect(plan!.projectedHoles).toBe(expected.holes)
        expect(plan!.projectedHeightSum).toBe(expected.heightSum)
        expect(plan!.horizontalDelta).toBe(expected.targetX - actualX)
        // Cell collision: predicted cells free, one step down blocked/floor.
        const cells = bruteCells(plan!.targetX, plan!.projectedLandingBottomRow)
        expect(bruteFree(board, cells)).toBe(true)
        const below = plan!.projectedLandingBottomRow + 1
        if (below < 40) {
          expect(bruteFree(board, bruteCells(plan!.targetX, below))).toBe(false)
        } else {
          expect(plan!.projectedLandingBottomRow).toBe(39)
        }
      }
      checked += 1
    }
    expect(checked).toBe(1000)
    // Sanity: mix of defined/undefined across sparse boards.
    expect(definedCount).toBeGreaterThan(500)
  })
})

// ---------- obstacles / height ----------

describe('bot-l-planner obstacles and height', () => {
  test('single block forces a higher landing for the covered target', () => {
    const board = emptyBoard()
    board[39]![4] = 'o'
    // The covered center x=4 can no longer land on row 39; it stops above.
    expect(bruteLanding(board, 4)).toBe(38)
    const plan = planObservedL(lSnapshotAt(4, board))!
    expect(plan).toBeDefined()
    // Independent brute agreement for the plan's chosen target.
    const b = bruteLanding(board, plan!.targetX)!
    expect(plan!.projectedLandingBottomRow).toBe(b)
    // And the plan equals the independent best overall (it may dodge via x).
    expect(plan!.targetX).toBe(bruteBestFor(board, 4)!.targetX)
  })

  test('full-height / fully blocked top rejects all candidates', () => {
    const board = emptyBoard()
    for (let c = 0; c < 10; c += 1) board[1]![c] = 'z'
    expect(planObservedL(lSnapshotAt(4, board))).toBeUndefined()
    const full = Array.from({ length: 40 }, () => Array<string | null>(10).fill('q'))
    expect(planObservedL(lSnapshotAt(4, full))).toBeUndefined()
    // Row 0 blocked also rejects: every start at b=1 needs (0,x+1) etc?
    // Row 1 full already covers all starts; also test row 0 full blocks b=1 knob.
    const top = emptyBoard()
    for (let c = 0; c < 10; c += 1) top[0]![c] = 'z'
    // Starts at b=1 need (0,x+1); all x have x+1 in 2..9 -> blocked.
    expect(planObservedL(lSnapshotAt(4, top))).toBeUndefined()
  })
})

// ---------- metrics / tie-breaks ----------

describe('bot-l-planner metrics and tie-breaks', () => {
  test('full row wins (rows still in place, no clearing)', () => {
    const board = emptyBoard()
    // Leave exactly 3,4,5 open on bottom row; L at x=4 completes it.
    for (const c of [0, 1, 2, 6, 7, 8, 9]) board[39]![c] = 'o'
    const plan = planObservedL(lSnapshotAt(4, board))!
    expect(plan!.projectedFullRows).toBe(1)
    expect(plan!.targetX).toBe(4)
    expect(plan!.horizontalDelta).toBe(0)
    expect(plan!.projectedLandingBottomRow).toBe(39)
    // Documented: full rows remain in place (no line-clear simulation).
    const copy = board.map((r) => [...r])
    for (const [r, c] of bruteCells(4, 39)) copy[r]![c] = 'l'
    const m = measureObservedBoard({
      board: copy,
      falling: { type: 'l', r: 0, x: 4, y: 39, hy: 39 },
      piecesPlaced: 0,
    })!
    expect(m.fullRows).toBe(1)
    expect(plan!.projectedFullRows).toBe(m.fullRows)
  })

  test('no-row empty board reports zero rows/holes', () => {
    const plan = planObservedL(lSnapshotAt(4))!
    expect(plan!.projectedFullRows).toBe(0)
    expect(plan!.projectedHoles).toBe(0)
  })

  test('lexicographic order holds on seeded search (holes/deciders)', () => {
    // Verify the plan always equals the independent brute best on boards
    // where later keys vary. This covers holes/height/bumpiness/movement/
    // lower-x tie-breaks without hand-fitting exact values.
    const rand = mulberry32(999)
    let holesCase: { board: (string | null)[][]; x: number } | undefined
    let heightCase: { board: (string | null)[][]; x: number } | undefined
    let bumpCase: { board: (string | null)[][]; x: number } | undefined
    for (let i = 0; i < 2000 && (!holesCase || !heightCase || !bumpCase); i += 1) {
      const board = emptyBoard()
      const fills = 10 + Math.floor(rand() * 20)
      for (let k = 0; k < fills; k += 1) {
        board[Math.floor(rand() * 40)]![Math.floor(rand() * 10)] = 't'
      }
      const x = 1 + Math.floor(rand() * 8)
      // Collect per-candidate metrics to see which keys vary.
      const cands: BruteBest[] = []
      for (let tx = 1; tx <= 8; tx += 1) {
        const b = bruteLanding(board, tx)
        if (b === undefined) continue
        const copy = board.map((r) => [...r])
        for (const [r, c] of bruteCells(tx, b)) copy[r]![c] = 'l'
        const m = measureObservedBoard({
          board: copy,
          falling: { type: 'l', r: 0, x: tx, y: b, hy: b },
          piecesPlaced: 0,
        })
        if (m)
          cands.push({
            targetX: tx,
            bottom: b,
            fullRows: m.fullRows,
            holes: m.holes,
            heightSum: heightSum(m.columnHeights),
            bumpiness: bumpiness(m.columnHeights),
          })
      }
      if (cands.length < 2) continue
      const rows = new Set(cands.map((c) => c.fullRows))
      if (rows.size !== 1) continue // keep fullRows tied so later keys decide
      const holes = new Set(cands.map((c) => c.holes))
      const hs = new Set(cands.map((c) => c.heightSum))
      const bs = new Set(cands.map((c) => c.bumpiness))
      if (!holesCase && holes.size > 1) holesCase = { board, x }
      if (!heightCase && hs.size > 1) heightCase = { board, x }
      if (!bumpCase && bs.size > 1) bumpCase = { board, x }
    }
    expect(holesCase).toBeDefined()
    expect(heightCase).toBeDefined()
    expect(bumpCase).toBeDefined()
    for (const c of [holesCase!, heightCase!, bumpCase!]) {
      const plan = planObservedL(
        lSnapshotAt(
          c.x,
          c.board.map((r) => [...r]),
        ),
      )
      const expected = bruteBestFor(c.board, c.x)
      expect(plan?.targetX).toBe(expected?.targetX)
      expect(plan?.projectedLandingBottomRow).toBe(expected?.bottom)
      expect(plan?.projectedHoles).toBe(expected?.holes)
      expect(plan?.projectedHeightSum).toBe(expected?.heightSum)
    }
  })

  test('closer horizontal move wins on full tie, then lower x', () => {
    // Empty board from x=4: verify winner equals brute best (movement/lower-x
    // tail of the ordering) rather than hard-coding a center pick.
    const board = emptyBoard()
    const expected = bruteBestFor(board, 4)!
    const plan = planObservedL(lSnapshotAt(4, board))!
    expect(plan.targetX).toBe(expected.targetX)
    // And from the mirror side the tail still matches brute force.
    const plan1 = planObservedL(lSnapshotAt(1, emptyBoard()))!
    expect(plan1.targetX).toBe(bruteBestFor(emptyBoard(), 1)!.targetX)
  })
})

// ---------- immutability / bounds ----------

describe('bot-l-planner immutability and bounds', () => {
  test('does not mutate input and returns frozen small plan', () => {
    const input = lSnapshotAt(4)
    const before = structuredClone(input)
    const plan = planObservedL(input)!
    expect(input).toEqual(before)
    expect(Object.isFrozen(plan)).toBe(true)
    expect(Object.keys(plan).sort()).toEqual(
      [
        'horizontalDelta',
        'projectedFullRows',
        'projectedHeightSum',
        'projectedHoles',
        'projectedLandingBottomRow',
        'reason',
        'targetX',
      ].sort(),
    )
    // No board or refs.
    expect((plan as unknown as Record<string, unknown>)['board']).toBeUndefined()
    expect(JSON.stringify(plan)).not.toContain('"board"')
    // Mutating input afterwards does not affect the frozen plan.
    ;(input.board as (string | null)[][])[39]![0] = 'z'
    expect(plan.projectedFullRows).toBe(0)
    // Deterministic: repeated calls equal but detached.
    const again = planObservedL(before)!
    expect(again).toEqual(plan)
    expect(again).not.toBe(plan)
  })

  test('output bounds are structural', () => {
    const rand = mulberry32(42)
    for (let i = 0; i < 50; i += 1) {
      const board = emptyBoard()
      for (let k = 0; k < 15; k += 1) {
        board[Math.floor(rand() * 40)]![Math.floor(rand() * 10)] = 'i'
      }
      const x = 1 + Math.floor(rand() * 8)
      const plan = planObservedL(lSnapshotAt(x, board))
      if (!plan) continue
      expect(plan.targetX).toBeGreaterThanOrEqual(1)
      expect(plan.targetX).toBeLessThanOrEqual(8)
      expect(plan.horizontalDelta).toBe(plan.targetX - x)
      expect(plan.projectedLandingBottomRow).toBeGreaterThanOrEqual(1)
      expect(plan.projectedLandingBottomRow).toBeLessThanOrEqual(39)
      expect(plan.projectedFullRows).toBeGreaterThanOrEqual(0)
      expect(plan.projectedHoles).toBeGreaterThanOrEqual(0)
      expect(plan.projectedHeightSum).toBeGreaterThanOrEqual(0)
      const cells = observedLCells(plan.targetX, plan.projectedLandingBottomRow)!
      expect(cells).toHaveLength(4)
    }
  })
})

// ---------- invalid ----------

describe('bot-l-planner invalid inputs fail closed', () => {
  test('rejects wrong shape/rotation/position', () => {
    const base = () => lSnapshotAt(4)
    // Uppercase and other types.
    for (const t of ['L', 't', 'i', 'o', 'j', 's', 'z', 'T']) {
      const s = base()
      s.falling.type = t
      expect(planObservedL(s)).toBeUndefined()
    }
    // Rotations.
    for (const r of [1, 2, 3]) {
      const s = base()
      s.falling.r = r
      expect(planObservedL(s)).toBeUndefined()
    }
    // Out-of-range / non-integer x.
    for (const x of [0, 9, -1, 10, 4.5, NaN, Infinity, '4' as unknown, null as unknown]) {
      const s = base()
      ;(s.falling as Record<string, unknown>)['x'] = x
      expect(planObservedL(s)).toBeUndefined()
    }
  })

  test('rejects malformed snapshots', () => {
    expect(planObservedL(null)).toBeUndefined()
    expect(planObservedL(undefined)).toBeUndefined()
    expect(planObservedL([])).toBeUndefined()
    expect(planObservedL({})).toBeUndefined()
    expect(planObservedL({ board: emptyBoard() })).toBeUndefined()
    const badBoard = lSnapshotAt(4)
    badBoard.board[0]!.length = 9 as never
    expect(planObservedL(badBoard)).toBeUndefined()
    const badCell = lSnapshotAt(4)
    badCell.board[10]![10 - 10] = 'xx'
    expect(planObservedL(badCell)).toBeUndefined()
    const extra = { ...lSnapshotAt(4), junk: 1 }
    expect(planObservedL(extra)).toBeUndefined()
  })

  test('getters/proxies never invoked (fail closed via parser)', () => {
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
      value: { type: 'l', r: 0, x: 4, y: 26, hy: 26 },
    })
    Object.defineProperty(input, 'piecesPlaced', {
      enumerable: true,
      configurable: true,
      value: 0,
    })
    expect(planObservedL(input)).toBeUndefined()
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
      planObservedL({ board, falling: { type: 'l', r: 0, x: 4, y: 26, hy: 26 }, piecesPlaced: 0 }),
    ).toBeUndefined()
    expect(cellCalls).toBe(0)
  })

  test('no I/O, no globals, no randomness in source', async () => {
    const text = await Bun.file(new URL('./bot-l-planner.ts', import.meta.url)).text()
    expect(text).not.toMatch(/fetch\s*\(/)
    expect(text).not.toMatch(/WebSocket/)
    expect(text).not.toMatch(/process\./)
    expect(text).not.toMatch(/Math\.random/)
    expect(text).not.toMatch(/Date\.now/)
    expect(text).not.toMatch(/setTimeout/)
    expect(text).not.toMatch(/Input\.dispatch/)
    expect(text).not.toMatch(/new Function\(/)
    expect(text).toMatch(/VERTICAL DROP APPROXIMATION/)
    expect(text).toMatch(/full rows still in place/i)
    expect(text).toMatch(/parseObservedBotBoard/)
    expect(text).toMatch(/measureObservedBoard/)
    const testText = await Bun.file(new URL('./bot-l-planner.test.ts', import.meta.url)).text()
    expect(testText.length).toBeGreaterThan(1000)
  })
})
