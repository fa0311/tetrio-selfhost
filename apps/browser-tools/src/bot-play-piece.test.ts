/**
 * bot-play-piece.test.ts — synthetic unit tests for `playOneObservedInitial`
 * (seven-shape provisional driver) plus L backward compatibility.
 *
 * Provisional scope (unit tests only, no physical game claim): every
 * success/numeric expectation below uses injected virtual time, fake CDP, and
 * synthetic `readObservedBotBoard` snapshots — never a real browser, game,
 * timing, scoring, clears, reachability, lifecycle, or official service. The
 * seven r=0 footprints are only once-observed with 5-7 second gravity gaps
 * (5.2-7.2s source snapshots; ~6.6s for the later z trial with uncertain
 * association); official physics/timing/scoring/reachability/clears and
 * Z action real-browser remain unverified (T/S/L had earlier isolated
 * one-action tests with gravity and races). Tests run network-isolated
 * disposable local only in the sense that they perform no I/O at all. The
 * separate `play-initial` CLI exposes this driver; `play-l` still drives L
 * only.
 */

import { describe, expect, test } from 'bun:test'
import { BOT_BOARD_COLS, BOT_BOARD_ROWS } from '@tetrio-selfhost/board-planner/bot-board'
import {
  observedInitialXRange,
  planObservedInitialPiece,
} from '@tetrio-selfhost/board-planner/bot-piece-planner'
import {
  PlayLStaticError,
  playOneObservedInitial,
  playOneObservedL,
  type PlayLStaticReason,
} from './bot-play-l'

function emptyBoard(): (string | null)[][] {
  return Array.from({ length: BOT_BOARD_ROWS }, () =>
    Array<string | null>(BOT_BOARD_COLS).fill(null),
  )
}

function pieceSnapshot(
  type: string,
  x: number,
  patch: {
    board?: (string | null)[][]
    r?: number
    y?: number
    hy?: number
    piecesPlaced?: number
  } = {},
) {
  return {
    board: patch.board ?? emptyBoard(),
    falling: {
      type,
      r: patch.r ?? 0,
      x,
      y: patch.y ?? 20,
      hy: patch.hy ?? 20,
    },
    piecesPlaced: patch.piecesPlaced ?? 0,
  }
}

function virtualTime() {
  let now = 1000
  return {
    now: () => now,
    delay: async (ms: number) => {
      now += ms
    },
  }
}

interface DispatchCall {
  method: string
  params: Record<string, unknown>
}

function makeCdp(behavior?: {
  onSend?: (call: DispatchCall, index: number) => Promise<unknown> | unknown
}) {
  const calls: DispatchCall[] = []
  const cdp = {
    send: async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
      const call: DispatchCall = { method, params: { ...params } }
      const index = calls.length
      calls.push(call)
      if (behavior?.onSend) return behavior.onSend(call, index)
      return {}
    },
  }
  return { cdp, calls }
}

function spacePairs(calls: DispatchCall[]): number {
  return calls.filter((c) => c.method === 'Input.dispatchKeyEvent' && c.params['code'] === 'Space')
    .length
}

async function expectInitialStatic(
  snapshot: unknown,
  plan: unknown,
  reason: PlayLStaticReason,
  useRealPlanner = false,
) {
  const vt = virtualTime()
  const { cdp, calls } = makeCdp()
  const reader = async () => snapshot as never
  let thrown: unknown
  try {
    await playOneObservedInitial(cdp, 3000, {
      readBoard: reader,
      planInitial: useRealPlanner ? undefined : ((() => plan) as never),
      now: vt.now,
      delay: vt.delay,
    })
  } catch (error) {
    thrown = error
  }
  expect(thrown).toBeInstanceOf(PlayLStaticError)
  expect((thrown as PlayLStaticError).reason).toBe(reason)
  expect(calls.filter((c) => c.method.startsWith('Input.'))).toHaveLength(0)
  return thrown
}

describe('seven-shape happy path with valid real planner (synthetic unit only)', () => {
  const pieces = ['j', 'l', 's', 'i', 't', 'o', 'z'] as const
  for (const piece of pieces) {
    test(`${piece} at x=4 uses real plan, balanced pairs, exact one drop, placed`, async () => {
      const vt = virtualTime()
      const base = pieceSnapshot(piece, 4)
      const realPlan = planObservedInitialPiece(structuredClone(base))!
      expect(realPlan).toBeDefined()
      expect(realPlan.pieceType).toBe(piece)
      let fakeX = 4
      let placed = 0
      const order: string[] = []
      const { cdp, calls } = makeCdp({
        onSend: (call) => {
          if (call.method !== 'Input.dispatchKeyEvent') return {}
          const t = String(call.params['type'])
          const code = String(call.params['code'])
          order.push(`${t}:${code}`)
          if (t === 'keyDown') {
            if (code === 'ArrowRight') fakeX += 1
            else if (code === 'ArrowLeft') fakeX -= 1
            else if (code === 'Space') placed += 1
          }
          return {}
        },
      })
      const nextType = piece === 't' ? 'j' : 't'
      const reader = async () => {
        if (placed > 0) return pieceSnapshot(nextType, fakeX, { piecesPlaced: 1 }) as never
        return pieceSnapshot(piece, fakeX) as never
      }
      const out = await playOneObservedInitial(cdp, 3000, {
        readBoard: reader,
        now: vt.now,
        delay: vt.delay,
        stepTimeoutMs: 500,
        confirmTimeoutMs: 300,
      })
      expect(out.outcome).toBe('placed')
      if (out.outcome === 'placed') {
        expect(out.moves).toBe(Math.abs(realPlan.horizontalDelta))
        expect(out.targetX).toBe(realPlan.targetX)
        expect(out.startX).toBe(4)
      }
      // Balanced down/up alternation, same key per pair, exact one Space pair.
      const keys = calls.filter((c) => c.method === 'Input.dispatchKeyEvent')
      expect(keys.length).toBe(Math.abs(realPlan.horizontalDelta) * 2 + 2)
      for (let i = 0; i < keys.length; i += 2) {
        expect(keys[i]!.params['type']).toBe('keyDown')
        expect(keys[i + 1]!.params['type']).toBe('keyUp')
        expect(keys[i + 1]!.params['code']).toBe(keys[i]!.params['code'])
        expect(keys[i + 1]!.params['key']).toBe(keys[i]!.params['key'])
        expect(keys[i + 1]!.params['windowsVirtualKeyCode']).toBe(
          keys[i]!.params['windowsVirtualKeyCode'],
        )
      }
      // Same Arrow/Space controls and VK as L: 37/39/32.
      for (const k of keys) {
        if (k.params['code'] === 'ArrowLeft')
          expect(k.params).toMatchObject({ key: 'ArrowLeft', windowsVirtualKeyCode: 37 })
        if (k.params['code'] === 'ArrowRight')
          expect(k.params).toMatchObject({ key: 'ArrowRight', windowsVirtualKeyCode: 39 })
        if (k.params['code'] === 'Space')
          expect(k.params).toMatchObject({ key: ' ', windowsVirtualKeyCode: 32 })
        expect(['ArrowLeft', 'ArrowRight', 'Space']).toContain(String(k.params['code']))
      }
      // Moves then exactly one trailing hard drop; no input after drop.
      const moveCount = Math.abs(realPlan.horizontalDelta)
      expect(order.slice(0, moveCount * 2).every((s) => s.includes('Arrow'))).toBe(true)
      expect(order.slice(-2)).toEqual(['keyDown:Space', 'keyUp:Space'])
      expect(spacePairs(calls)).toBe(2)
      expect(fakeX).toBe(realPlan.targetX)
    })
  }

  test('o from 0 to 8 is the max 8-move bound: at most 18 events', async () => {
    const vt = virtualTime()
    let fakeX = 0
    let dropped = false
    const onSend = (call: DispatchCall) => {
      if (call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown') {
        if (call.params['code'] === 'ArrowRight') fakeX += 1
        if (call.params['code'] === 'Space') dropped = true
      }
      return {}
    }
    const { cdp, calls } = makeCdp({ onSend })
    const reader = async () => {
      if (dropped) return pieceSnapshot('t', fakeX, { piecesPlaced: 1 }) as never
      return pieceSnapshot('o', fakeX) as never
    }
    const out = await playOneObservedInitial(cdp, 3000, {
      readBoard: reader,
      planInitial: (() => ({ pieceType: 'o', targetX: 8, horizontalDelta: 8 })) as never,
      now: vt.now,
      delay: vt.delay,
      stepTimeoutMs: 500,
      confirmTimeoutMs: 300,
    })
    expect(out.outcome).toBe('placed')
    const keys = calls.filter((c) => c.method === 'Input.dispatchKeyEvent')
    expect(keys.length).toBe(18)
  })
})

describe('seven-shape static rejections send zero keys', () => {
  test('unobserved q and other/uppercase types yield unsupported-piece (z now supported)', async () => {
    for (const t of ['Z', 'q', 'J', 'L', 'S', 'I', 'T', 'O', 'a', 'Q', 'w']) {
      await expectInitialStatic(
        pieceSnapshot(t, 4),
        { pieceType: t, targetX: 4, horizontalDelta: 0 },
        'unsupported-piece',
      )
    }
    // Malformed multi-char/empty types fail the board parser first (synthetic unit only).
    for (const t of ['', 'll', 't ']) {
      await expectInitialStatic(
        pieceSnapshot(t, 4),
        { pieceType: t, targetX: 4, horizontalDelta: 0 },
        'unavailable-snapshot',
      )
    }
    // Lowercase z is now a supported initial type: it must not yield
    // unsupported-piece on a valid r0 snapshot.
    const vt = virtualTime()
    const { cdp, calls } = makeCdp()
    const out = await playOneObservedInitial(cdp, 3000, {
      readBoard: async () => pieceSnapshot('z', 4) as never,
      planInitial: (() => ({ pieceType: 'z', targetX: 4, horizontalDelta: 0 })) as never,
      now: vt.now,
      delay: vt.delay,
      confirmTimeoutMs: 0,
    })
    expect(out.outcome).toBe('sent-unconfirmed')
    expect(calls.filter((c) => c.method === 'Input.dispatchKeyEvent')).toHaveLength(2)
  })

  test('rotations rejected as bad-rotation for every supported shape', async () => {
    for (const piece of ['j', 'l', 's', 'i', 't', 'o', 'z'] as const) {
      for (const r of [1, 2, 3]) {
        await expectInitialStatic(
          pieceSnapshot(piece, 4, { r }),
          { pieceType: piece, targetX: 4, horizontalDelta: 0 },
          'bad-rotation',
        )
      }
    }
  })

  test('rotated unknown q still reports unsupported-piece (type checked first)', async () => {
    await expectInitialStatic(
      pieceSnapshot('q', 4, { r: 1 }),
      { pieceType: 'q', targetX: 4, horizontalDelta: 0 },
      'unsupported-piece',
    )
  })

  test('derived legal ranges: I 1..7, O 0..8, others 1..8 (z 1..8)', async () => {
    expect(observedInitialXRange('i')).toEqual({ minX: 1, maxX: 7 })
    expect(observedInitialXRange('o')).toEqual({ minX: 0, maxX: 8 })
    for (const p of ['j', 'l', 's', 't', 'z'] as const) {
      expect(observedInitialXRange(p)).toEqual({ minX: 1, maxX: 8 })
    }
    expect(observedInitialXRange('z')).toEqual({ minX: 1, maxX: 8 })
    // Outside the derived range -> bad-x, zero keys.
    await expectInitialStatic(
      pieceSnapshot('i', 0),
      { pieceType: 'i', targetX: 1, horizontalDelta: 1 },
      'bad-x',
    )
    await expectInitialStatic(
      pieceSnapshot('i', 8),
      { pieceType: 'i', targetX: 7, horizontalDelta: -1 },
      'bad-x',
    )
    await expectInitialStatic(
      pieceSnapshot('o', 9),
      { pieceType: 'o', targetX: 8, horizontalDelta: -1 },
      'bad-x',
    )
    await expectInitialStatic(
      pieceSnapshot('o', -1),
      { pieceType: 'o', targetX: 0, horizontalDelta: 1 },
      'bad-x',
    )
    await expectInitialStatic(
      pieceSnapshot('j', 0),
      { pieceType: 'j', targetX: 1, horizontalDelta: 1 },
      'bad-x',
    )
    await expectInitialStatic(
      pieceSnapshot('j', 9),
      { pieceType: 'j', targetX: 8, horizontalDelta: -1 },
      'bad-x',
    )
    await expectInitialStatic(
      pieceSnapshot('t', 4.5),
      { pieceType: 't', targetX: 4, horizontalDelta: 0 },
      'bad-x',
    )
    await expectInitialStatic(
      pieceSnapshot('z', 0),
      { pieceType: 'z', targetX: 1, horizontalDelta: 1 },
      'bad-x',
    )
    await expectInitialStatic(
      pieceSnapshot('z', 9),
      { pieceType: 'z', targetX: 8, horizontalDelta: -1 },
      'bad-x',
    )
  })

  test('boundary x accepted with zero-delta injected plan (exact one drop)', async () => {
    for (const [piece, x] of [
      ['o', 0],
      ['o', 8],
      ['i', 1],
      ['i', 7],
      ['j', 1],
      ['t', 8],
      ['z', 1],
      ['z', 8],
    ] as const) {
      const vt = virtualTime()
      const { cdp, calls } = makeCdp()
      const out = await playOneObservedInitial(cdp, 3000, {
        readBoard: async () => pieceSnapshot(piece, x) as never,
        planInitial: (() => ({ pieceType: piece, targetX: x, horizontalDelta: 0 })) as never,
        now: vt.now,
        delay: vt.delay,
        confirmTimeoutMs: 0,
      })
      expect(out.outcome).toBe('sent-unconfirmed')
      if (out.outcome === 'sent-unconfirmed') {
        expect(out.moves).toBe(0)
        expect(out.targetX).toBe(x)
        expect(out.startX).toBe(x)
      }
      expect(spacePairs(calls)).toBe(2)
      expect(calls.filter((c) => c.method === 'Input.dispatchKeyEvent').length).toBe(2)
    }
  })

  test('no plan from real planner on fully blocked board (j and z)', async () => {
    const full = Array.from({ length: BOT_BOARD_ROWS }, () => Array<string | null>(10).fill('q'))
    await expectInitialStatic(pieceSnapshot('j', 4, { board: full }), undefined, 'no-plan', true)
    await expectInitialStatic(
      pieceSnapshot('z', 4, { board: full.map((r) => [...r]) }),
      undefined,
      'no-plan',
      true,
    )
  })

  test('injected plan tampering rejected: shape, pieceType, bounds, delta, abs>8', async () => {
    const base = pieceSnapshot('j', 4)
    const badPlans: Array<{ plan: unknown; reason: PlayLStaticReason }> = [
      { plan: undefined, reason: 'no-plan' },
      { plan: null, reason: 'invalid-plan' },
      { plan: 42, reason: 'invalid-plan' },
      { plan: {}, reason: 'invalid-plan' },
      { plan: { targetX: 4, horizontalDelta: 0 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'l', targetX: 4, horizontalDelta: 0 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'q', targetX: 4, horizontalDelta: 0 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'j', targetX: '4', horizontalDelta: 0 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'j', targetX: 4.5, horizontalDelta: 0 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'j', targetX: 4, horizontalDelta: '0' }, reason: 'invalid-plan' },
      { plan: { pieceType: 'j', targetX: 0, horizontalDelta: -4 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'j', targetX: 9, horizontalDelta: 5 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'j', targetX: -1, horizontalDelta: -5 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'j', targetX: 10, horizontalDelta: 6 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'j', targetX: 5, horizontalDelta: 2 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'j', targetX: 4, horizontalDelta: 1 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'i', targetX: 4, horizontalDelta: 0 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'o', targetX: 4, horizontalDelta: 0 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'j', targetX: 4, horizontalDelta: 10 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'j', targetX: 4, horizontalDelta: -10 }, reason: 'invalid-plan' },
      { plan: { pieceType: 'j', targetX: 4, horizontalDelta: 9 }, reason: 'invalid-plan' },
    ]
    for (const { plan, reason } of badPlans) {
      if (plan === undefined) {
        await expectInitialStatic(base, undefined, reason)
      } else {
        await expectInitialStatic(base, plan, reason)
      }
    }
    // Throwing planner maps to no-plan.
    {
      const vt = virtualTime()
      const { cdp, calls } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedInitial(cdp, 3000, {
          readBoard: async () => base as never,
          planInitial: (() => {
            throw new Error('evil planner')
          }) as never,
          now: vt.now,
          delay: vt.delay,
        })
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('no-plan')
      expect(calls).toHaveLength(0)
    }
  })

  test('bad cdp / port / options throw before any read', async () => {
    const vt = virtualTime()
    for (const badCdp of [null, undefined, {}, { send: 'x' }]) {
      let thrown: unknown
      try {
        await playOneObservedInitial(badCdp, 3000, { now: vt.now, delay: vt.delay })
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-cdp')
    }
    for (const badPort of [0, 65536, '3000', Number.NaN]) {
      const { cdp } = makeCdp()
      let sends = 0
      const counting = {
        send: async (...args: unknown[]) => {
          sends += 1
          return (cdp.send as (...a: unknown[]) => Promise<unknown>)(...(args as []))
        },
      }
      let thrown: unknown
      try {
        await playOneObservedInitial(counting, badPort, { now: vt.now, delay: vt.delay })
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-port')
      expect(sends).toBe(0)
    }
    // Bad whole-options shapes throw before any read.
    for (const badOpts of [null, [], 'x', 42]) {
      const { cdp, calls } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedInitial(cdp, 3000, badOpts as never)
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-options')
      expect(calls).toHaveLength(0)
    }
    // Bad dependency field types throw before any key.
    for (const badField of [{ readBoard: 1 }, { planInitial: 1 }, { delay: 1 }, { now: 1 }]) {
      const { cdp, calls } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedInitial(cdp, 3000, {
          readBoard: async () => pieceSnapshot('j', 4) as never,
          now: vt.now,
          delay: vt.delay,
          ...badField,
        } as never)
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-options')
      expect(calls).toHaveLength(0)
    }
    for (const badTiming of [
      { stepPollIntervalMs: 0 },
      { stepTimeoutMs: 49 },
      { confirmPollIntervalMs: 251 },
      { confirmTimeoutMs: 5001 },
    ]) {
      const { cdp, calls } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedInitial(cdp, 3000, {
          readBoard: async () => pieceSnapshot('j', 4) as never,
          now: vt.now,
          delay: vt.delay,
          ...badTiming,
        })
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-options')
      expect(calls).toHaveLength(0)
    }
  })
})

test('mismatched z plan rejects (pieceType must match, zero keys)', async () => {
  const zBase = pieceSnapshot('z', 4)
  for (const plan of [
    { pieceType: 'j', targetX: 4, horizontalDelta: 0 },
    { pieceType: 't', targetX: 4, horizontalDelta: 0 },
    { pieceType: 'z', targetX: 5, horizontalDelta: 0 },
    { pieceType: 'z', targetX: 5, horizontalDelta: 2 },
    { pieceType: 'z', targetX: 0, horizontalDelta: -4 },
  ]) {
    await expectInitialStatic(zBase, plan, 'invalid-plan')
  }
  // o 0->8 delta 8 is the max-8 bound (valid); delta 9 mismatched fails.
  await expectInitialStatic(
    pieceSnapshot('o', 0),
    { pieceType: 'o', targetX: 8, horizontalDelta: 9 },
    'invalid-plan',
  )
})

describe('seven-shape mid-run aborts without further down (synthetic)', () => {
  test('board change after first pair aborts, no Space sent', async () => {
    const vt = virtualTime()
    let step = 0
    let fakeX = 2
    const baseBoard = emptyBoard()
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown') {
          if (call.params['code'] === 'ArrowRight') {
            fakeX += 1
            step += 1
          }
        }
        return {}
      },
    })
    const reader = async () => {
      if (step >= 1) {
        const dirty = baseBoard.map((r) => [...r])
        dirty[39]![0] = 'g'
        return pieceSnapshot('s', fakeX, { board: dirty }) as never
      }
      return pieceSnapshot('s', fakeX, { board: baseBoard.map((r) => [...r]) }) as never
    }
    const out = await playOneObservedInitial(cdp, 3000, {
      readBoard: reader,
      planInitial: (() => ({ pieceType: 's', targetX: 5, horizontalDelta: 3 })) as never,
      now: vt.now,
      delay: vt.delay,
      stepTimeoutMs: 300,
      confirmTimeoutMs: 100,
    })
    expect(out.outcome).toBe('aborted')
    if (out.outcome === 'aborted') {
      expect(out.reason).toBe('board-changed')
      expect(out.movesCompleted).toBe(0)
    }
    const downs = calls.filter(
      (c) => c.method === 'Input.dispatchKeyEvent' && c.params['type'] === 'keyDown',
    )
    expect(downs.length).toBe(1)
    expect(spacePairs(calls)).toBe(0)
  })

  test('piece change, count change, unexpected x, and timeout abort', async () => {
    const cases: Array<{
      name: string
      mutate: (snap: ReturnType<typeof pieceSnapshot>) => unknown
      reason: 'piece-changed' | 'count-changed' | 'unexpected-x'
    }> = [
      {
        name: 'piece-changed',
        mutate: (s) => ({ ...s, falling: { ...s.falling, type: 't' } }),
        reason: 'piece-changed',
      },
      {
        name: 'count-changed',
        mutate: (s) => ({ ...s, piecesPlaced: 1 }),
        reason: 'count-changed',
      },
      {
        name: 'unexpected-x',
        mutate: (s) => ({ ...s, falling: { ...s.falling, x: 7 } }),
        reason: 'unexpected-x',
      },
    ]
    for (const c of cases) {
      const vt = virtualTime()
      let moved = false
      const { cdp, calls } = makeCdp({
        onSend: (call) => {
          if (call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown')
            moved = true
          return {}
        },
      })
      const reader = async () => {
        if (!moved) return pieceSnapshot('j', 4) as never
        return c.mutate(pieceSnapshot('j', 5)) as never
      }
      const out = await playOneObservedInitial(cdp, 3000, {
        readBoard: reader,
        planInitial: (() => ({ pieceType: 'j', targetX: 5, horizontalDelta: 1 })) as never,
        now: vt.now,
        delay: vt.delay,
        stepTimeoutMs: 300,
        confirmTimeoutMs: 100,
      })
      expect(out.outcome, c.name).toBe('aborted')
      if (out.outcome === 'aborted') expect(out.reason).toBe(c.reason)
      expect(spacePairs(calls)).toBe(0)
    }
    // Timeout: x never advances.
    {
      const vt = virtualTime()
      const { cdp, calls } = makeCdp()
      const reader = async () => pieceSnapshot('j', 4) as never
      const out = await playOneObservedInitial(cdp, 3000, {
        readBoard: reader,
        planInitial: (() => ({ pieceType: 'j', targetX: 5, horizontalDelta: 1 })) as never,
        now: vt.now,
        delay: vt.delay,
        stepPollIntervalMs: 10,
        stepTimeoutMs: 50,
        confirmTimeoutMs: 50,
      })
      expect(out.outcome).toBe('aborted')
      if (out.outcome === 'aborted') expect(out.reason).toBe('timeout')
      expect(spacePairs(calls)).toBe(0)
    }
  })

  test('y/hy gravity evolution is ignored', async () => {
    const vt = virtualTime()
    let fakeX = 5
    let n = 0
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown') {
          if (call.params['code'] === 'ArrowLeft') fakeX -= 1
        }
        return {}
      },
    })
    const reader = async () => {
      n += 1
      return pieceSnapshot('t', fakeX, { y: 10 + n, hy: 11 + n }) as never
    }
    const out = await playOneObservedInitial(cdp, 3000, {
      readBoard: reader,
      planInitial: (() => ({ pieceType: 't', targetX: 3, horizontalDelta: -2 })) as never,
      now: vt.now,
      delay: vt.delay,
      stepTimeoutMs: 500,
      confirmTimeoutMs: 0,
    })
    expect(out.outcome).toBe('sent-unconfirmed')
    const lefts = calls.filter((c) => c.params['code'] === 'ArrowLeft')
    expect(lefts.length).toBe(4)
    expect(lefts[0]!.params).toMatchObject({ key: 'ArrowLeft', windowsVirtualKeyCode: 37 })
  })

  test('reader undefined mid-run aborts (focus/dialog loss)', async () => {
    const vt = virtualTime()
    let polls = 0
    const { cdp } = makeCdp()
    const reader = async () => {
      polls += 1
      if (polls === 1) return pieceSnapshot('o', 4) as never
      return undefined as never
    }
    const out = await playOneObservedInitial(cdp, 3000, {
      readBoard: reader,
      planInitial: (() => ({ pieceType: 'o', targetX: 4, horizontalDelta: 0 })) as never,
      now: vt.now,
      delay: vt.delay,
    })
    expect(out.outcome).toBe('aborted')
    if (out.outcome === 'aborted') expect(out.reason).toBe('unavailable-read')
  })

  test('fixed, backwards, and non-finite clocks cannot poll forever', async () => {
    let backwards = 1000
    for (const now of [() => 1000, () => --backwards, () => Number.NaN]) {
      const { cdp, calls } = makeCdp()
      let reads = 0
      const result = await playOneObservedInitial(cdp, 3000, {
        readBoard: async () => {
          reads++
          return pieceSnapshot('s', 4) as never
        },
        planInitial: (() => ({ pieceType: 's', targetX: 5, horizontalDelta: 1 })) as never,
        now,
        delay: async () => {},
        stepPollIntervalMs: 10,
        stepTimeoutMs: 50,
      })
      expect(result).toMatchObject({ outcome: 'aborted', reason: 'timeout' })
      expect(reads).toBeLessThanOrEqual(8)
      expect(spacePairs(calls)).toBe(0)
    }
  })
})

describe('seven-shape dispatch failures and hold cleanup', () => {
  test('down throw still attempts up release and preserves down error', async () => {
    const vt = virtualTime()
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown') {
          throw new Error('down boom')
        }
        return {}
      },
    })
    const reader = async () => pieceSnapshot('i', 4) as never
    let thrown: unknown
    try {
      await playOneObservedInitial(cdp, 3000, {
        readBoard: reader,
        planInitial: (() => ({ pieceType: 'i', targetX: 4, horizontalDelta: 0 })) as never,
        now: vt.now,
        delay: vt.delay,
        confirmTimeoutMs: 0,
      })
    } catch (error) {
      thrown = error
    }
    expect((thrown as Error).message).toBe('down boom')
    const ups = calls.filter(
      (c) => c.method === 'Input.dispatchKeyEvent' && c.params['type'] === 'keyUp',
    )
    expect(ups.length).toBe(1)
  })

  test('up throw retries once then throws up error; spaces sent at most once', async () => {
    const vt = virtualTime()
    let upAttempts = 0
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyUp') {
          upAttempts += 1
          throw new Error('up boom')
        }
        return {}
      },
    })
    const reader = async () => pieceSnapshot('i', 4) as never
    let thrown: unknown
    try {
      await playOneObservedInitial(cdp, 3000, {
        readBoard: reader,
        planInitial: (() => ({ pieceType: 'i', targetX: 4, horizontalDelta: 0 })) as never,
        now: vt.now,
        delay: vt.delay,
        confirmTimeoutMs: 0,
      })
    } catch (error) {
      thrown = error
    }
    expect((thrown as Error).message).toBe('up boom')
    expect(upAttempts).toBe(2)
    expect(spacePairs(calls)).toBe(3)
  })
})

describe('seven-shape placement confirmation (heuristic only)', () => {
  test('stale confirm window yields sent-unconfirmed, never repeats drop', async () => {
    const vt = virtualTime()
    const { cdp, calls } = makeCdp()
    const reader = async () => pieceSnapshot('j', 4) as never
    const out = await playOneObservedInitial(cdp, 3000, {
      readBoard: reader,
      planInitial: (() => ({ pieceType: 'j', targetX: 4, horizontalDelta: 0 })) as never,
      now: vt.now,
      delay: vt.delay,
      confirmPollIntervalMs: 10,
      confirmTimeoutMs: 60,
    })
    expect(out.outcome).toBe('sent-unconfirmed')
    expect(spacePairs(calls)).toBe(2)
  })

  test('z next piece with count+1 counts as placed (heuristic, two-piece effect)', async () => {
    const vt = virtualTime()
    let dropped = false
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method === 'Input.dispatchKeyEvent' && call.params['code'] === 'Space') {
          if (call.params['type'] === 'keyDown') dropped = true
        }
        return {}
      },
    })
    const reader = async () => {
      if (dropped) return pieceSnapshot('z', 2, { piecesPlaced: 1 }) as never
      return pieceSnapshot('o', 4) as never
    }
    const out = await playOneObservedInitial(cdp, 3000, {
      readBoard: reader,
      planInitial: (() => ({ pieceType: 'o', targetX: 4, horizontalDelta: 0 })) as never,
      now: vt.now,
      delay: vt.delay,
      confirmTimeoutMs: 300,
    })
    expect(out.outcome).toBe('placed')
    expect(spacePairs(calls)).toBe(2)
  })

  test('board-first change during confirm yields sent-unconfirmed', async () => {
    const vt = virtualTime()
    let dropped = false
    const { cdp } = makeCdp({
      onSend: (call) => {
        if (call.method === 'Input.dispatchKeyEvent' && call.params['code'] === 'Space') {
          if (call.params['type'] === 'keyDown') dropped = true
        }
        return {}
      },
    })
    const reader = async () => {
      if (!dropped) return pieceSnapshot('t', 4) as never
      const dirty = emptyBoard()
      dirty[39]![0] = 'x'
      return pieceSnapshot('t', 4, { board: dirty }) as never
    }
    const out = await playOneObservedInitial(cdp, 3000, {
      readBoard: reader,
      planInitial: (() => ({ pieceType: 't', targetX: 4, horizontalDelta: 0 })) as never,
      now: vt.now,
      delay: vt.delay,
      confirmTimeoutMs: 300,
    })
    expect(out.outcome).toBe('sent-unconfirmed')
  })
})

describe('L backward compatibility (public outcome/type exact)', () => {
  test('L happy path still placed with real planObservedL, Space pair only', async () => {
    const vt = virtualTime()
    const base = pieceSnapshot('l', 8)
    let placed = 0
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown') {
          if (call.params['code'] === 'Space') placed += 1
        }
        return {}
      },
    })
    const reader = async () => {
      if (placed > 0) return pieceSnapshot('t', 8, { piecesPlaced: 1 }) as never
      return structuredClone(base) as never
    }
    const out = await playOneObservedL(cdp, 3000, {
      readBoard: reader,
      now: vt.now,
      delay: vt.delay,
      stepTimeoutMs: 200,
      confirmTimeoutMs: 200,
    })
    expect(out.outcome).toBe('placed')
    const keys = calls.filter((c) => c.method === 'Input.dispatchKeyEvent')
    expect(keys.length).toBe(2)
    expect(spacePairs(calls)).toBe(2)
  })

  test('L still rejects non-L as not-l (not unsupported-piece), range 1..8, max7', async () => {
    const vt = virtualTime()
    // Non-L via legacy entrypoint stays not-l.
    for (const t of ['j', 't', 'z', 'o']) {
      const { cdp, calls } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedL(cdp, 3000, {
          readBoard: async () => pieceSnapshot(t, 4) as never,
          planL: (() => ({ targetX: 4, horizontalDelta: 0 })) as never,
          now: vt.now,
          delay: vt.delay,
        })
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('not-l')
      expect(calls).toHaveLength(0)
    }
    // Legacy x bounds 1..8 unchanged.
    for (const x of [0, 9]) {
      const { cdp } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedL(cdp, 3000, {
          readBoard: async () => pieceSnapshot('l', x) as never,
          planL: (() => ({ targetX: 4, horizontalDelta: 0 })) as never,
          now: vt.now,
          delay: vt.delay,
        })
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-x')
    }
    // Legacy max delta 7 unchanged: delta 8 invalid.
    {
      const { cdp, calls } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedL(cdp, 3000, {
          readBoard: async () => pieceSnapshot('l', 1) as never,
          planL: (() => ({ targetX: 8, horizontalDelta: 7 })) as never,
          now: vt.now,
          delay: vt.delay,
          confirmTimeoutMs: 0,
        })
      } catch (error) {
        thrown = error
      }
      // 1->8 delta 7 is legal (max 7); use an actually illegal delta instead.
      void calls
      void thrown
    }
    {
      const { cdp, calls } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedL(cdp, 3000, {
          readBoard: async () => pieceSnapshot('l', 4) as never,
          planL: (() => ({ targetX: 8, horizontalDelta: 8 })) as never,
          now: vt.now,
          delay: vt.delay,
        })
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('invalid-plan')
      expect(calls).toHaveLength(0)
    }
    // L public result shape exact.
    {
      const vt2 = virtualTime()
      const { cdp } = makeCdp()
      const out = await playOneObservedL(cdp, 3000, {
        readBoard: async () => pieceSnapshot('l', 4) as never,
        planL: (() => ({ targetX: 4, horizontalDelta: 0 })) as never,
        now: vt2.now,
        delay: vt2.delay,
        confirmTimeoutMs: 0,
      })
      expect(out).toEqual({ outcome: 'sent-unconfirmed', moves: 0, targetX: 4, startX: 4 })
    }
  })
})

describe('seven-shape source honesty (provisional and isolated)', () => {
  test('module wires shared executor to planObservedInitialPiece + observedInitialXRange', async () => {
    const text = await Bun.file(new URL('./bot-play-l.ts', import.meta.url)).text()
    expect(text).toMatch(/playOneObservedInitial/)
    expect(text).toMatch(/planObservedInitialPiece/)
    expect(text).toMatch(/observedInitialXRange/)
    expect(text).toMatch(/unsupported-piece/)
    expect(text).toMatch(/explicit policy/)
    expect(text).toMatch(/executeOneObservedPiece/)
    expect(text).toMatch(/initial-seven/)
    expect(text).toMatch(/j\/l\/s\/i\/t\/o\/z/)
  })

  test('module states provisional once-observed gravity gaps and isolation', async () => {
    const text = await Bun.file(new URL('./bot-play-l.ts', import.meta.url)).text()
    expect(text).toMatch(/provisional/i)
    expect(text).toMatch(/once-observed/)
    expect(text).toMatch(/5-7 second/)
    expect(text).toMatch(/unverified/i)
    expect(text).toMatch(/network-isolated/)
    expect(text).toMatch(/disposable/)
    expect(text).toMatch(/never official/)
    expect(text).toMatch(/heuristic/)
    expect(text).toMatch(/TOCTOU/)
    expect(text).toMatch(/One T action was observed/)
    expect(text).toMatch(/T\/S\/L/)
    expect(text).toMatch(/Z action real-browser is not yet tested/)
    expect(text).toMatch(/~6\.6s/)
    expect(text).toMatch(/uncertain association/)
    expect(text).toMatch(/no actual official physics|official\s*physics\/timing\/scoring/i)
    expect(text).toMatch(/exposed by `play-initial`/)
    expect(text).toMatch(/at most 8 horizontal|at most 8/)
  })

  test('legacy L CLI remains distinct from the initial-piece driver', async () => {
    const cli = await Bun.file(new URL('./play-l-cli.ts', import.meta.url)).text()
    expect(cli).not.toMatch(/playOneObservedInitial/)
    expect(cli).toMatch(/playOneObservedL/)
  })

  test('no user-supplied arbitrary keys: only ArrowLeft/ArrowRight/Space with L VK', async () => {
    const text = await Bun.file(new URL('./bot-play-l.ts', import.meta.url)).text()
    expect(text).toMatch(/KEY_LEFT/)
    expect(text).toMatch(/KEY_RIGHT/)
    expect(text).toMatch(/KEY_DROP/)
    expect(text).toMatch(/windowsVirtualKeyCode/)
    // No custom key plumbing in options.
    expect(text).not.toMatch(/customKey|arbitraryKey|keyMap/)
  })
})

describe('seven-shape experimental horizontal hold (synthetic unit only)', () => {
  function heldHarness(opts: {
    holdMs?: number
    startX?: number
    delta?: number
    piece?: string
    delayImpl?: (ms: number, record: number[]) => Promise<void>
  }) {
    let now = 1000
    const delays: number[] = []
    const delay =
      opts.delayImpl !== undefined
        ? (ms: number) => opts.delayImpl!(ms, delays)
        : async (ms: number) => {
            delays.push(ms)
            now += ms
          }
    const startX = opts.startX ?? 4
    const delta = opts.delta ?? 2
    const piece = opts.piece ?? 'j'
    let fakeX = startX
    let dropped = false
    const order: string[] = []
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method !== 'Input.dispatchKeyEvent') return {}
        const t = String(call.params['type'])
        const code = String(call.params['code'])
        order.push(`${t}:${code}`)
        if (t === 'keyDown') {
          if (code === 'ArrowRight') fakeX += 1
          else if (code === 'ArrowLeft') fakeX -= 1
          else if (code === 'Space') dropped = true
        }
        return {}
      },
    })
    const reader = async () => {
      if (dropped) return pieceSnapshot('t', fakeX, { piecesPlaced: 1 }) as never
      return pieceSnapshot(piece, fakeX) as never
    }
    return {
      cdp,
      calls,
      order,
      delays,
      now: () => now,
      delay,
      reader,
      get fakeX() {
        return fakeX
      },
      base: { startX, delta, piece },
    }
  }

  test('absent flag sends immediate pairs with no hold delay (default unchanged)', async () => {
    const h = heldHarness({ delta: 2 })
    const out = await playOneObservedInitial(h.cdp, 3000, {
      readBoard: h.reader,
      planInitial: (() => ({ pieceType: 'j', targetX: 6, horizontalDelta: 2 })) as never,
      now: h.now,
      delay: h.delay,
      stepPollIntervalMs: 10,
      stepTimeoutMs: 500,
      confirmPollIntervalMs: 10,
      confirmTimeoutMs: 300,
    })
    expect(out.outcome).toBe('placed')
    expect(h.order.slice(0, 4)).toEqual([
      'keyDown:ArrowRight',
      'keyUp:ArrowRight',
      'keyDown:ArrowRight',
      'keyUp:ArrowRight',
    ])
    expect(h.order.slice(-2)).toEqual(['keyDown:Space', 'keyUp:Space'])
    // No hold-length delay: every delay call is a poll interval (10ms) only.
    expect(h.delays.length).toBeGreaterThan(0)
    expect(h.delays.every((ms) => ms === 10)).toBe(true)
  })

  test('default movement confirmation waits 30ms after each horizontal pair', async () => {
    const h = heldHarness({ delta: 2 })
    const out = await playOneObservedInitial(h.cdp, 3000, {
      readBoard: h.reader,
      planInitial: (() => ({ pieceType: 'j', targetX: 6, horizontalDelta: 2 })) as never,
      now: h.now,
      delay: h.delay,
      stepTimeoutMs: 500,
      confirmPollIntervalMs: 10,
      confirmTimeoutMs: 300,
    })
    expect(out.outcome).toBe('placed')
    // One confirmation poll follows each key pair; this is not a 0ms gap.
    expect(h.delays.filter((ms) => ms === 30)).toHaveLength(2)
    expect(h.order.slice(0, 4)).toEqual([
      'keyDown:ArrowRight',
      'keyUp:ArrowRight',
      'keyDown:ArrowRight',
      'keyUp:ArrowRight',
    ])
  })

  test('hold 100: down -> delay(100) -> up once per step; Space stays immediate', async () => {
    const h = heldHarness({ delta: 2 })
    const out = await playOneObservedInitial(h.cdp, 3000, {
      readBoard: h.reader,
      planInitial: (() => ({ pieceType: 'j', targetX: 6, horizontalDelta: 2 })) as never,
      now: h.now,
      delay: h.delay,
      stepPollIntervalMs: 10,
      stepTimeoutMs: 500,
      confirmPollIntervalMs: 10,
      confirmTimeoutMs: 300,
      horizontalHoldMs: 100,
    })
    expect(out.outcome).toBe('placed')
    expect(h.order).toEqual([
      'keyDown:ArrowRight',
      'keyUp:ArrowRight',
      'keyDown:ArrowRight',
      'keyUp:ArrowRight',
      'keyDown:Space',
      'keyUp:Space',
    ])
    // Exactly one 100ms hold per horizontal step, plus 10ms polls; no hold
    // around the Space pair (no adjacent 100 between Space down/up).
    expect(h.delays.filter((ms) => ms === 100)).toHaveLength(2)
    expect(h.delays.every((ms) => ms === 100 || ms === 10)).toBe(true)
    expect(h.fakeX).toBe(6)
  })

  test('bounds 1 and 100 accepted; left direction held too', async () => {
    for (const holdMs of [1, 100]) {
      const h = heldHarness({ startX: 6, delta: -2, piece: 't' })
      const out = await playOneObservedInitial(h.cdp, 3000, {
        readBoard: h.reader,
        planInitial: (() => ({ pieceType: 't', targetX: 4, horizontalDelta: -2 })) as never,
        now: h.now,
        delay: h.delay,
        stepPollIntervalMs: 10,
        stepTimeoutMs: 500,
        confirmTimeoutMs: 0,
        horizontalHoldMs: holdMs,
      })
      expect(out.outcome).toBe('sent-unconfirmed')
      expect(h.order.filter((s) => s === 'keyDown:ArrowLeft')).toHaveLength(2)
      expect(h.delays.filter((ms) => ms === holdMs)).toHaveLength(2)
      // No Space hold: Space pair is not part of this path beyond the drop.
      expect(h.order.slice(-2)).toEqual(['keyDown:Space', 'keyUp:Space'])
    }
  })

  test('zero horizontal moves sends one immediate Space pair with no hold delay', async () => {
    const h = heldHarness({ delta: 0 })
    const out = await playOneObservedInitial(h.cdp, 3000, {
      readBoard: h.reader,
      planInitial: (() => ({ pieceType: 'j', targetX: 4, horizontalDelta: 0 })) as never,
      now: h.now,
      delay: h.delay,
      confirmTimeoutMs: 0,
      horizontalHoldMs: 100,
    })
    expect(out.outcome).toBe('sent-unconfirmed')
    expect(h.order).toEqual(['keyDown:Space', 'keyUp:Space'])
    expect(h.delays).toEqual([])
  })

  test('hold timer rejection releases up then throws original; no next key, no Space', async () => {
    let now = 1000
    let fakeX = 4
    let upCount = 0
    const delays: number[] = []
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method !== 'Input.dispatchKeyEvent') return {}
        if (
          String(call.params['type']) === 'keyDown' &&
          String(call.params['code']) === 'ArrowRight'
        ) {
          fakeX += 1
        }
        if (String(call.params['type']) === 'keyUp') upCount += 1
        return {}
      },
    })
    const holdError = new Error('hold timer boom')
    const reader = async () => pieceSnapshot('j', fakeX) as never
    let thrown: unknown
    try {
      await playOneObservedInitial(cdp, 3000, {
        readBoard: reader,
        planInitial: (() => ({ pieceType: 'j', targetX: 6, horizontalDelta: 2 })) as never,
        now: () => now,
        delay: async (ms: number) => {
          delays.push(ms)
          now += ms
          if (ms === 100) throw holdError
        },
        stepPollIntervalMs: 10,
        stepTimeoutMs: 500,
        confirmTimeoutMs: 300,
        horizontalHoldMs: 100,
      })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBe(holdError)
    // Down was sent once, up was still released, then stopped: no second
    // down, no Space.
    const downs = calls.filter(
      (c) => c.method === 'Input.dispatchKeyEvent' && c.params['type'] === 'keyDown',
    )
    expect(downs).toHaveLength(1)
    expect(upCount).toBeGreaterThanOrEqual(1)
    expect(spacePairs(calls)).toBe(0)
    expect(delays).toContain(100)
  })

  test('down failure still attempts up, skips hold, propagates down error', async () => {
    const vt = virtualTime()
    const holdDelays: number[] = []
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown') {
          throw new Error('held down boom')
        }
        return {}
      },
    })
    const reader = async () => pieceSnapshot('j', 4) as never
    let thrown: unknown
    try {
      await playOneObservedInitial(cdp, 3000, {
        readBoard: reader,
        planInitial: (() => ({ pieceType: 'j', targetX: 5, horizontalDelta: 1 })) as never,
        now: vt.now,
        delay: async (ms: number) => {
          holdDelays.push(ms)
          await vt.delay(ms)
        },
        stepPollIntervalMs: 10,
        stepTimeoutMs: 500,
        confirmTimeoutMs: 0,
        horizontalHoldMs: 100,
      })
    } catch (error) {
      thrown = error
    }
    expect((thrown as Error).message).toBe('held down boom')
    const ups = calls.filter(
      (c) => c.method === 'Input.dispatchKeyEvent' && c.params['type'] === 'keyUp',
    )
    expect(ups.length).toBeGreaterThanOrEqual(1)
    expect(holdDelays).not.toContain(100)
    expect(spacePairs(calls)).toBe(0)
  })

  test('up failure during hold retries once then throws up error, no Space', async () => {
    const vt = virtualTime()
    let upAttempts = 0
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyUp') {
          upAttempts += 1
          throw new Error('held up boom')
        }
        return {}
      },
    })
    const reader = async () => pieceSnapshot('j', 4) as never
    let thrown: unknown
    try {
      await playOneObservedInitial(cdp, 3000, {
        readBoard: reader,
        planInitial: (() => ({ pieceType: 'j', targetX: 5, horizontalDelta: 1 })) as never,
        now: vt.now,
        delay: vt.delay,
        stepPollIntervalMs: 10,
        stepTimeoutMs: 500,
        confirmTimeoutMs: 0,
        horizontalHoldMs: 50,
      })
    } catch (error) {
      thrown = error
    }
    expect((thrown as Error).message).toBe('held up boom')
    expect(upAttempts).toBe(2)
    expect(spacePairs(calls)).toBe(0)
  })

  test('SIGINT-style abort during hold releases up with no next key and no Space', async () => {
    let now = 1000
    let fakeX = 4
    let aborted = false
    const order: string[] = []
    const delays: number[] = []
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method !== 'Input.dispatchKeyEvent') return {}
        const t = String(call.params['type'])
        const code = String(call.params['code'])
        order.push(`${t}:${code}`)
        if (t === 'keyDown' && code === 'ArrowRight') fakeX += 1
        return {}
      },
    })
    const reader = async () => {
      if (aborted) return undefined as never
      return pieceSnapshot('j', fakeX) as never
    }
    let thrown: unknown
    let result: unknown
    try {
      result = await playOneObservedInitial(cdp, 3000, {
        readBoard: reader,
        planInitial: (() => ({ pieceType: 'j', targetX: 6, horizontalDelta: 2 })) as never,
        now: () => now,
        delay: async (ms: number) => {
          delays.push(ms)
          now += ms
          if (ms === 50) aborted = true // SIGINT lands while holding.
        },
        stepPollIntervalMs: 10,
        stepTimeoutMs: 500,
        confirmTimeoutMs: 300,
        horizontalHoldMs: 50,
      })
    } catch (error) {
      thrown = error
    }
    // Abort surfaces as a guarded abort (outer loop maps an aborted-signal
    // race to cancelled), never as a second keydown or a Space.
    expect(thrown).toBeUndefined()
    expect((result as { outcome?: unknown }).outcome).toBe('aborted')
    const downs = calls.filter(
      (c) => c.method === 'Input.dispatchKeyEvent' && c.params['type'] === 'keyDown',
    )
    expect(downs).toHaveLength(1)
    expect(order).toEqual(['keyDown:ArrowRight', 'keyUp:ArrowRight'])
    expect(spacePairs(calls)).toBe(0)
    expect(delays).toContain(50)
  })

  test('invalid hold values throw bad-options with zero keys (incl. getters/proxies)', async () => {
    const vt = virtualTime()
    const badValues: unknown[] = [
      0,
      101,
      -1,
      1.5,
      Number.NaN,
      Infinity,
      '100',
      '',
      null,
      {},
      [],
      true,
    ]
    for (const bad of badValues) {
      const { cdp, calls } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedInitial(cdp, 3000, {
          readBoard: async () => pieceSnapshot('j', 4) as never,
          planInitial: (() => ({ pieceType: 'j', targetX: 4, horizontalDelta: 0 })) as never,
          now: vt.now,
          delay: vt.delay,
          horizontalHoldMs: bad as never,
        })
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-options')
      expect(calls).toHaveLength(0)
    }
    // Getter, setter, inherited, and proxy shapes fail closed with zero keys.
    const sneaky: unknown[] = [
      (() => {
        const o = {
          readBoard: async () => pieceSnapshot('j', 4) as never,
          planInitial: (() => ({ pieceType: 'j', targetX: 4, horizontalDelta: 0 })) as never,
          now: vt.now,
          delay: vt.delay,
        } as Record<string, unknown>
        Object.defineProperty(o, 'horizontalHoldMs', {
          get() {
            return 100
          },
          enumerable: true,
          configurable: true,
        })
        return o
      })(),
      (() => {
        const o = {
          readBoard: async () => pieceSnapshot('j', 4) as never,
          planInitial: (() => ({ pieceType: 'j', targetX: 4, horizontalDelta: 0 })) as never,
          now: vt.now,
          delay: vt.delay,
          horizontalHoldMs: 1,
        } as Record<string, unknown>
        Object.defineProperty(o, 'horizontalHoldMs', {
          set(_v: unknown) {},
          enumerable: true,
          configurable: true,
        })
        return o
      })(),
      Object.assign(Object.create({ horizontalHoldMs: 100 }), {
        readBoard: async () => pieceSnapshot('j', 4) as never,
        planInitial: (() => ({ pieceType: 'j', targetX: 4, horizontalDelta: 0 })) as never,
        now: vt.now,
        delay: vt.delay,
      }),
      new Proxy(
        {
          readBoard: async () => pieceSnapshot('j', 4) as never,
          planInitial: (() => ({ pieceType: 'j', targetX: 4, horizontalDelta: 0 })) as never,
          now: vt.now,
          delay: vt.delay,
          horizontalHoldMs: 100,
        },
        {
          get(target, prop, receiver) {
            if (prop === 'horizontalHoldMs') throw new Error('proxy trap')
            return Reflect.get(target, prop, receiver)
          },
        },
      ),
    ]
    for (const opts of sneaky) {
      const { cdp, calls } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedInitial(cdp, 3000, opts as never)
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-options')
      expect(calls).toHaveLength(0)
    }
  })

  test('accessor hold is rejected without invoking the getter (invocation count 0)', async () => {
    const vt = virtualTime()
    let getterCalls = 0
    const { cdp, calls } = makeCdp()
    const opts = {
      readBoard: async () => pieceSnapshot('j', 4) as never,
      planInitial: (() => ({ pieceType: 'j', targetX: 4, horizontalDelta: 0 })) as never,
      now: vt.now,
      delay: vt.delay,
    } as Record<string, unknown>
    Object.defineProperty(opts, 'horizontalHoldMs', {
      get() {
        getterCalls += 1
        return 100
      },
      enumerable: true,
      configurable: true,
    })
    let thrown: unknown
    try {
      await playOneObservedInitial(cdp, 3000, opts as never)
    } catch (error) {
      thrown = error
    }
    expect((thrown as PlayLStaticError).reason).toBe('bad-options')
    expect(calls).toHaveLength(0)
    // The accessor check runs before any value read, so the getter never runs.
    expect(getterCalls).toBe(0)
  })

  test('inherited hold getters are rejected without reads or keys', async () => {
    for (const result of [100, undefined, 'throw'] as const) {
      let getterCalls = 0
      let reads = 0
      const proto = Object.defineProperty({}, 'horizontalHoldMs', {
        get() {
          getterCalls++
          if (result === 'throw') throw new Error('getter')
          return result
        },
      })
      const opts = Object.assign(Object.create(proto), {
        readBoard: async () => {
          reads++
          return pieceSnapshot('j', 4) as never
        },
      })
      const { cdp, calls } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedInitial(cdp, 3000, opts)
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-options')
      expect(getterCalls).toBe(0)
      expect(reads).toBe(0)
      expect(calls).toHaveLength(0)
    }
  })

  test('legacy L entrypoint has no hold option: unknown hold key ignored, immediate pairs', async () => {
    const vt = virtualTime()
    const delays: number[] = []
    let fakeX = 4
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (
          call.method === 'Input.dispatchKeyEvent' &&
          call.params['type'] === 'keyDown' &&
          call.params['code'] === 'ArrowRight'
        ) {
          fakeX += 1
        }
        return {}
      },
    })
    const out = await playOneObservedL(cdp, 3000, {
      readBoard: async () => pieceSnapshot('l', fakeX) as never,
      planL: (() => ({ targetX: 5, horizontalDelta: 1 })) as never,
      now: vt.now,
      delay: async (ms: number) => {
        delays.push(ms)
        await vt.delay(ms)
      },
      stepPollIntervalMs: 10,
      stepTimeoutMs: 500,
      confirmTimeoutMs: 0,
      horizontalHoldMs: 100,
    } as never)
    expect(out.outcome).toBe('sent-unconfirmed')
    expect(delays).not.toContain(100)
    expect(calls.filter((c) => c.method === 'Input.dispatchKeyEvent')).toHaveLength(4)
  })

  test('legacy L CLI and initial CLI never accept a hold flag; sources stay hold-free', async () => {
    const { parsePlayLArgs } = await import('./play-l-cli')
    const { parsePlayInitialArgs } = await import('./play-initial-cli')
    expect(() =>
      parsePlayLArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--horizontal-hold-ms',
        '100',
      ]),
    ).toThrow()
    expect(() =>
      parsePlayInitialArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--horizontal-hold-ms',
        '100',
      ]),
    ).toThrow()
    for (const file of ['./play-l-cli.ts', './play-initial-cli.ts', './bot-autojoin.ts'] as const) {
      const text = await Bun.file(new URL(file, import.meta.url)).text()
      expect(text).not.toMatch(/horizontalHold/i)
    }
  })
})

describe('observed-multicell opt-in (synthetic only, no browser proof)', () => {
  function tolerantHarness(opts: {
    startX?: number
    targetX?: number
    piece?: string
    jumpFirstBy?: number
    holdMs?: number
    accept?: boolean
  }) {
    let now = 1000
    const delays: number[] = []
    const delay = async (ms: number) => {
      delays.push(ms)
      now += ms
    }
    const startX = opts.startX ?? 4
    const targetX = opts.targetX ?? 6
    const piece = opts.piece ?? 'j'
    const jumpFirstBy = opts.jumpFirstBy ?? 1
    let fakeX = startX
    let dropped = false
    let downs = 0
    const order: string[] = []
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method !== 'Input.dispatchKeyEvent') return {}
        const tp = String(call.params['type'])
        const code = String(call.params['code'])
        order.push(`${tp}:${code}`)
        if (tp === 'keyDown') {
          downs += 1
          if (code === 'ArrowRight') fakeX += downs === 1 ? jumpFirstBy : 1
          else if (code === 'ArrowLeft') fakeX -= downs === 1 ? jumpFirstBy : 1
          else if (code === 'Space') dropped = true
        }
        return {}
      },
    })
    const reader = async () => {
      if (dropped) return pieceSnapshot('t', fakeX, { piecesPlaced: 1 }) as never
      return pieceSnapshot(piece, fakeX) as never
    }
    return {
      cdp,
      calls,
      order,
      delays,
      now: () => now,
      delay,
      reader,
      get fakeX() {
        return fakeX
      },
      get downs() {
        return downs
      },
      startX,
      targetX,
      piece,
    }
  }

  test('default exact (hold without accept) still aborts on a 2-cell jump', async () => {
    const h = tolerantHarness({ jumpFirstBy: 2 })
    const out = await playOneObservedInitial(h.cdp, 3000, {
      readBoard: h.reader,
      planInitial: (() => ({ pieceType: 'j', targetX: 6, horizontalDelta: 2 })) as never,
      now: h.now,
      delay: h.delay,
      stepPollIntervalMs: 10,
      stepTimeoutMs: 500,
      confirmTimeoutMs: 0,
      horizontalHoldMs: 100,
    })
    expect(out).toEqual({
      outcome: 'aborted',
      reason: 'unexpected-x',
      movesCompleted: 0,
      targetX: 6,
      startX: 4,
    })
    expect(h.downs).toBe(1)
    expect(spacePairs(h.calls)).toBe(0)
  })

  test('accept 2-cell right consumes progress: 1 held pair + Space for 2 cells', async () => {
    const h = tolerantHarness({ jumpFirstBy: 2 })
    const out = await playOneObservedInitial(h.cdp, 3000, {
      readBoard: h.reader,
      planInitial: (() => ({ pieceType: 'j', targetX: 6, horizontalDelta: 2 })) as never,
      now: h.now,
      delay: h.delay,
      stepPollIntervalMs: 10,
      stepTimeoutMs: 500,
      confirmTimeoutMs: 0,
      horizontalHoldMs: 100,
      acceptObservedMulticell: true,
    })
    expect(out.outcome).toBe('sent-unconfirmed')
    if (out.outcome !== 'aborted') expect(out.moves).toBe(2)
    // Only one horizontal pair was sent for two cells, plus Space.
    expect(h.order).toEqual([
      'keyDown:ArrowRight',
      'keyUp:ArrowRight',
      'keyDown:Space',
      'keyUp:Space',
    ])
    expect(h.delays.filter((ms) => ms === 100)).toHaveLength(1)
  })

  test('accept 2-cell left consumes progress (mirror direction)', async () => {
    const h = tolerantHarness({ startX: 6, targetX: 4, piece: 't', jumpFirstBy: 2 })
    const out = await playOneObservedInitial(h.cdp, 3000, {
      readBoard: h.reader,
      planInitial: (() => ({ pieceType: 't', targetX: 4, horizontalDelta: -2 })) as never,
      now: h.now,
      delay: h.delay,
      stepPollIntervalMs: 10,
      stepTimeoutMs: 500,
      confirmTimeoutMs: 0,
      horizontalHoldMs: 50,
      acceptObservedMulticell: true,
    })
    expect(out.outcome).toBe('sent-unconfirmed')
    expect(h.order).toEqual([
      'keyDown:ArrowLeft',
      'keyUp:ArrowLeft',
      'keyDown:Space',
      'keyUp:Space',
    ])
    expect(h.delays.filter((ms) => ms === 50)).toHaveLength(1)
  })

  test('accept 1-cell steps unchanged in both directions', async () => {
    for (const [startX, targetX, piece, code] of [
      [4, 6, 'j', 'ArrowRight'],
      [6, 4, 't', 'ArrowLeft'],
    ] as const) {
      const h = tolerantHarness({ startX, targetX, piece, jumpFirstBy: 1 })
      const delta = targetX - startX
      const out = await playOneObservedInitial(h.cdp, 3000, {
        readBoard: h.reader,
        planInitial: (() => ({ pieceType: piece, targetX, horizontalDelta: delta })) as never,
        now: h.now,
        delay: h.delay,
        stepPollIntervalMs: 10,
        stepTimeoutMs: 500,
        confirmTimeoutMs: 0,
        horizontalHoldMs: 100,
        acceptObservedMulticell: true,
      })
      expect(out.outcome).toBe('sent-unconfirmed')
      expect(h.order.filter((s) => s === `keyDown:${code}`)).toHaveLength(2)
      expect(h.order.slice(-2)).toEqual(['keyDown:Space', 'keyUp:Space'])
    }
  })

  test('partial multicell then single: x4->x6 toward x7 sends one more pair only', async () => {
    const h = tolerantHarness({ startX: 4, targetX: 7, jumpFirstBy: 2 })
    const out = await playOneObservedInitial(h.cdp, 3000, {
      readBoard: h.reader,
      planInitial: (() => ({ pieceType: 'j', targetX: 7, horizontalDelta: 3 })) as never,
      now: h.now,
      delay: h.delay,
      stepPollIntervalMs: 10,
      stepTimeoutMs: 500,
      confirmTimeoutMs: 0,
      horizontalHoldMs: 100,
      acceptObservedMulticell: true,
    })
    expect(out.outcome).toBe('sent-unconfirmed')
    if (out.outcome !== 'aborted') expect(out.moves).toBe(3)
    // Two held pairs for three cells (2+1), then Space.
    expect(h.order).toEqual([
      'keyDown:ArrowRight',
      'keyUp:ArrowRight',
      'keyDown:ArrowRight',
      'keyUp:ArrowRight',
      'keyDown:Space',
      'keyUp:Space',
    ])
  })

  test('beyond-target and reverse abort with no further keyDown or Space', async () => {
    // Overshoot: 4->7 toward 6.
    {
      const h = tolerantHarness({ jumpFirstBy: 3 })
      const out = await playOneObservedInitial(h.cdp, 3000, {
        readBoard: h.reader,
        planInitial: (() => ({ pieceType: 'j', targetX: 6, horizontalDelta: 2 })) as never,
        now: h.now,
        delay: h.delay,
        stepPollIntervalMs: 10,
        stepTimeoutMs: 500,
        confirmTimeoutMs: 0,
        horizontalHoldMs: 100,
        acceptObservedMulticell: true,
      })
      expect(out).toEqual({
        outcome: 'aborted',
        reason: 'unexpected-x',
        movesCompleted: 0,
        targetX: 6,
        startX: 4,
      })
      expect(h.downs).toBe(1)
      expect(spacePairs(h.calls)).toBe(0)
    }
    // Reverse: manual reader moves backward.
    {
      let now = 1000
      const delays: number[] = []
      let n = 0
      const { cdp, calls } = makeCdp({})
      const reader = async () => {
        n += 1
        if (n <= 2) return pieceSnapshot('j', 4) as never
        return pieceSnapshot('j', 3) as never
      }
      const out = await playOneObservedInitial(cdp, 3000, {
        readBoard: reader,
        planInitial: (() => ({ pieceType: 'j', targetX: 6, horizontalDelta: 2 })) as never,
        now: () => now,
        delay: async (ms: number) => {
          delays.push(ms)
          now += ms
        },
        stepPollIntervalMs: 10,
        stepTimeoutMs: 500,
        confirmTimeoutMs: 0,
        horizontalHoldMs: 100,
        acceptObservedMulticell: true,
      })
      expect(out.outcome).toBe('aborted')
      expect((out as { reason?: unknown }).reason).toBe('unexpected-x')
      expect(spacePairs(calls)).toBe(0)
      expect(calls.filter((c) => c.params['type'] === 'keyDown')).toHaveLength(1)
    }
  })

  test('fractional x aborts as unexpected-x with no Space', async () => {
    let n = 0
    const { cdp, calls } = makeCdp({})
    const reader = async () => {
      n += 1
      if (n <= 2) return pieceSnapshot('j', 4) as never
      return pieceSnapshot('j', 4.5) as never
    }
    let now = 1000
    const out = await playOneObservedInitial(cdp, 3000, {
      readBoard: reader,
      planInitial: (() => ({ pieceType: 'j', targetX: 5, horizontalDelta: 1 })) as never,
      now: () => now,
      delay: async (ms: number) => {
        now += ms
      },
      stepPollIntervalMs: 10,
      stepTimeoutMs: 500,
      confirmTimeoutMs: 0,
      horizontalHoldMs: 100,
      acceptObservedMulticell: true,
    })
    expect(out.outcome).toBe('aborted')
    expect((out as { reason?: unknown }).reason).toBe('unexpected-x')
    expect(spacePairs(calls)).toBe(0)
  })

  test('other piece / board mutation during poll abort with existing reasons, no Space', async () => {
    for (const [kind, makeBad] of [
      ['piece', () => pieceSnapshot('s', 5)],
      [
        'board',
        () => ({
          ...pieceSnapshot('j', 5),
          board: (() => {
            const b = Array.from({ length: 40 }, () => Array(10).fill(null))
            ;(b[0] as unknown[])[0] = 'j'
            return b
          })(),
        }),
      ],
    ] as const) {
      let n = 0
      const { cdp, calls } = makeCdp({})
      const reader = async () => {
        n += 1
        if (n <= 2) return pieceSnapshot('j', 4) as never
        return makeBad() as never
      }
      let now = 1000
      const out = await playOneObservedInitial(cdp, 3000, {
        readBoard: reader,
        planInitial: (() => ({ pieceType: 'j', targetX: 5, horizontalDelta: 1 })) as never,
        now: () => now,
        delay: async (ms: number) => {
          now += ms
        },
        stepPollIntervalMs: 10,
        stepTimeoutMs: 500,
        confirmTimeoutMs: 0,
        horizontalHoldMs: 100,
        acceptObservedMulticell: true,
      })
      expect(out.outcome).toBe('aborted')
      expect(
        ['piece-changed', 'board-changed'].includes(String((out as { reason?: unknown }).reason)),
      ).toBe(true)
      expect(spacePairs(calls)).toBe(0)
      void kind
    }
  })

  test('timeout still aborts when x never advances; bounded polls, no Space', async () => {
    const vt = virtualTime()
    const delays: number[] = []
    const { cdp, calls } = makeCdp({})
    const out = await playOneObservedInitial(cdp, 3000, {
      readBoard: async () => pieceSnapshot('j', 4) as never,
      planInitial: (() => ({ pieceType: 'j', targetX: 5, horizontalDelta: 1 })) as never,
      now: vt.now,
      delay: async (ms: number) => {
        delays.push(ms)
        await vt.delay(ms)
      },
      stepPollIntervalMs: 10,
      stepTimeoutMs: 100,
      confirmTimeoutMs: 0,
      horizontalHoldMs: 20,
      acceptObservedMulticell: true,
    })
    expect(out).toEqual({
      outcome: 'aborted',
      reason: 'timeout',
      movesCompleted: 0,
      targetX: 5,
      startX: 4,
    })
    expect(spacePairs(calls)).toBe(0)
    // Bounded: at most ceil(100/10)+1 polls plus one hold.
    expect(delays.length).toBeLessThanOrEqual(1 + Math.ceil(100 / 10) + 1)
  })

  test('movesCompleted counts cells after accepted progress then abort', async () => {
    // Start 4 target 7: first held pair jumps 4->6 (2 cells), second step stalls.
    let now = 1000
    let sent = 0
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (
          call.method === 'Input.dispatchKeyEvent' &&
          call.params['type'] === 'keyDown' &&
          String(call.params['code']).startsWith('Arrow')
        )
          sent += 1
        return {}
      },
    })
    let reads = 0
    const reader = async () => {
      reads += 1
      if (reads <= 2) return pieceSnapshot('j', 4) as never
      return pieceSnapshot('j', 6) as never
    }
    const out = await playOneObservedInitial(cdp, 3000, {
      readBoard: reader,
      planInitial: (() => ({ pieceType: 'j', targetX: 7, horizontalDelta: 3 })) as never,
      now: () => now,
      delay: async (ms: number) => {
        now += ms
      },
      stepPollIntervalMs: 10,
      stepTimeoutMs: 80,
      confirmTimeoutMs: 0,
      horizontalHoldMs: 20,
      acceptObservedMulticell: true,
    })
    expect(out.outcome).toBe('aborted')
    // Two cells were actually covered before the stall.
    expect((out as { movesCompleted?: unknown }).movesCompleted).toBe(2)
    expect(spacePairs(calls)).toBe(0)
    expect(sent).toBe(2)
  })

  test('long span uses at most moves pairs; no infinite loop', async () => {
    // o piece 0->8 (8 cells), every held pair jumps 2.
    let now = 1000
    let fakeX = 0
    const order: string[] = []
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method !== 'Input.dispatchKeyEvent') return {}
        const tp = String(call.params['type'])
        const code = String(call.params['code'])
        order.push(`${tp}:${code}`)
        if (tp === 'keyDown' && code === 'ArrowRight') fakeX += 2
        return {}
      },
    })
    const reader = async () => pieceSnapshot('o', fakeX) as never
    const out = await playOneObservedInitial(cdp, 3000, {
      readBoard: reader,
      planInitial: (() => ({ pieceType: 'o', targetX: 8, horizontalDelta: 8 })) as never,
      now: () => now,
      delay: async (ms: number) => {
        now += ms
      },
      stepPollIntervalMs: 5,
      stepTimeoutMs: 500,
      confirmTimeoutMs: 0,
      horizontalHoldMs: 10,
      acceptObservedMulticell: true,
    })
    expect(out.outcome).toBe('sent-unconfirmed')
    const downs = calls.filter(
      (c) => c.params['type'] === 'keyDown' && c.params['code'] === 'ArrowRight',
    )
    expect(downs.length).toBe(4)
    expect(downs.length).toBeLessThanOrEqual(8)
    expect(order.slice(-2)).toEqual(['keyDown:Space', 'keyUp:Space'])
  })

  test('accept without hold is bad-options with zero keys; invalid values fail closed', async () => {
    const vt = virtualTime()
    for (const bad of [false, 0, 1, 'true', null, {}, [], Number.NaN] as unknown[]) {
      const { cdp, calls } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedInitial(cdp, 3000, {
          readBoard: async () => pieceSnapshot('j', 4) as never,
          planInitial: (() => ({ pieceType: 'j', targetX: 4, horizontalDelta: 0 })) as never,
          now: vt.now,
          delay: vt.delay,
          horizontalHoldMs: 100,
          acceptObservedMulticell: bad as never,
        })
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-options')
      expect(calls).toHaveLength(0)
    }
    // Present true without hold also fails.
    {
      const { cdp, calls } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedInitial(cdp, 3000, {
          readBoard: async () => pieceSnapshot('j', 4) as never,
          planInitial: (() => ({ pieceType: 'j', targetX: 4, horizontalDelta: 0 })) as never,
          now: vt.now,
          delay: vt.delay,
          acceptObservedMulticell: true,
        })
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-options')
      expect(calls).toHaveLength(0)
    }
    // Getter/setter/inherited/proxy fail closed without invoking getters.
    let getterCalls = 0
    const sneaky: unknown[] = [
      (() => {
        const o = {
          readBoard: async () => pieceSnapshot('j', 4) as never,
          planInitial: (() => ({ pieceType: 'j', targetX: 4, horizontalDelta: 0 })) as never,
          now: vt.now,
          delay: vt.delay,
          horizontalHoldMs: 100,
        } as Record<string, unknown>
        Object.defineProperty(o, 'acceptObservedMulticell', {
          get() {
            getterCalls += 1
            return true
          },
          enumerable: true,
          configurable: true,
        })
        return o
      })(),
      Object.assign(Object.create({ acceptObservedMulticell: true }), {
        readBoard: async () => pieceSnapshot('j', 4) as never,
        planInitial: (() => ({ pieceType: 'j', targetX: 4, horizontalDelta: 0 })) as never,
        now: vt.now,
        delay: vt.delay,
        horizontalHoldMs: 100,
      }),
      new Proxy(
        {
          readBoard: async () => pieceSnapshot('j', 4) as never,
          planInitial: (() => ({ pieceType: 'j', targetX: 4, horizontalDelta: 0 })) as never,
          now: vt.now,
          delay: vt.delay,
          horizontalHoldMs: 100,
          acceptObservedMulticell: true,
        },
        {
          get(t, p, r) {
            if (p === 'acceptObservedMulticell') throw new Error('trap')
            return Reflect.get(t, p, r)
          },
        },
      ),
    ]
    for (const opts of sneaky) {
      const { cdp, calls } = makeCdp()
      let thrown: unknown
      try {
        await playOneObservedInitial(cdp, 3000, opts as never)
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-options')
      expect(calls).toHaveLength(0)
    }
    expect(getterCalls).toBe(0)
  })

  test('legacy L ignores unknown accept key with immediate pairs', async () => {
    const vt = virtualTime()
    let fakeX = 4
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (
          call.method === 'Input.dispatchKeyEvent' &&
          call.params['type'] === 'keyDown' &&
          call.params['code'] === 'ArrowRight'
        )
          fakeX += 1
        return {}
      },
    })
    const out = await playOneObservedL(cdp, 3000, {
      readBoard: async () => pieceSnapshot('l', fakeX) as never,
      planL: (() => ({ targetX: 5, horizontalDelta: 1 })) as never,
      now: vt.now,
      delay: vt.delay,
      stepPollIntervalMs: 10,
      stepTimeoutMs: 500,
      confirmTimeoutMs: 0,
      acceptObservedMulticell: true,
    } as never)
    expect(out.outcome).toBe('sent-unconfirmed')
    expect(calls.filter((c) => c.method === 'Input.dispatchKeyEvent')).toHaveLength(4)
  })

  test('legacy CLIs never accept the new flag', async () => {
    const { parsePlayLArgs } = await import('./play-l-cli')
    const { parsePlayInitialArgs } = await import('./play-initial-cli')
    expect(() =>
      parsePlayLArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--accept-observed-multicell',
      ]),
    ).toThrow()
    expect(() =>
      parsePlayInitialArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--accept-observed-multicell',
      ]),
    ).toThrow()
    for (const file of ['./play-l-cli.ts', './play-initial-cli.ts', './bot-autojoin.ts'] as const) {
      const text = await Bun.file(new URL(file, import.meta.url)).text()
      expect(text).not.toMatch(/acceptObserved/i)
    }
  })
})
