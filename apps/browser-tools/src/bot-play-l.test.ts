import { describe, expect, test } from 'bun:test'
import { BOT_BOARD_COLS, BOT_BOARD_ROWS } from '@tetrio-selfhost/board-planner/bot-board'
import { planObservedL } from '@tetrio-selfhost/board-planner/bot-l-planner'
import {
  type PlayLAbortReason,
  type PlayLStaticReason,
  PlayLStaticError,
  playOneObservedL,
} from './bot-play-l'

function emptyBoard(): (string | null)[][] {
  return Array.from({ length: BOT_BOARD_ROWS }, () =>
    Array<string | null>(BOT_BOARD_COLS).fill(null),
  )
}

function lSnapshot(
  x: number,
  patch: {
    board?: (string | null)[][]
    type?: string
    r?: number
    y?: number
    hy?: number
    piecesPlaced?: number
  } = {},
) {
  return {
    board: patch.board ?? emptyBoard(),
    falling: {
      type: patch.type ?? 'l',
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

function dispatchKeys(calls: DispatchCall[]): string[] {
  return calls
    .filter((c) => c.method === 'Input.dispatchKeyEvent')
    .map((c) => String(c.params['type']))
}

function spacePairs(calls: DispatchCall[]): number {
  return calls.filter((c) => c.method === 'Input.dispatchKeyEvent' && c.params['code'] === 'Space')
    .length
}

describe('bot-play-l zero delta happy path (empty L, real planner)', () => {
  test('empty board uses real planObservedL, sends one balanced Space pair, placed', async () => {
    const vt = virtualTime()
    const base = lSnapshot(8)
    let placed = 0
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown') {
          if (call.params['code'] === 'Space') placed += 1
        }
        return {}
      },
    })
    let reads = 0
    const reader = async () => {
      reads += 1
      if (placed > 0) return lSnapshot(8, { type: 't', piecesPlaced: 1 }) as never
      return structuredClone(base) as never
    }
    const plan = planObservedL(structuredClone(base))!
    expect(plan).toBeDefined()
    const out = await playOneObservedL(cdp, 3000, {
      readBoard: reader,
      now: vt.now,
      delay: vt.delay,
      stepTimeoutMs: 200,
      confirmTimeoutMs: 200,
    })
    expect(out.outcome).toBe('placed')
    if (out.outcome === 'placed') {
      expect(out.moves).toBe(Math.abs(plan.horizontalDelta))
      expect(out.targetX).toBe(plan.targetX)
      expect(out.startX).toBe(8)
    }
    // Exactly one Space down/up pair, balanced, spaces sent at most once.
    const keys = calls.filter((c) => c.method === 'Input.dispatchKeyEvent')
    expect(keys.length).toBe(2)
    expect(keys[0]!.params).toMatchObject({
      type: 'keyDown',
      key: ' ',
      code: 'Space',
      windowsVirtualKeyCode: 32,
    })
    expect(keys[1]!.params).toMatchObject({
      type: 'keyUp',
      key: ' ',
      code: 'Space',
      windowsVirtualKeyCode: 32,
    })
    expect(spacePairs(calls)).toBe(2) // down+up events, i.e. one pair
    expect(reads).toBeGreaterThanOrEqual(2) // initial + pre-drop guard at minimum
  })
})

describe('bot-play-l multi delta balanced order with guarded reads', () => {
  test('3 right moves then drop: order, VK mapping, guarded read before each keydown', async () => {
    const vt = virtualTime()
    let fakeX = 2
    let fakePlaced = 0
    let readCalls = 0
    const dispatchOrder: string[] = []
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method !== 'Input.dispatchKeyEvent') return {}
        const t = String(call.params['type'])
        const code = String(call.params['code'])
        dispatchOrder.push(`${t}:${code}`)
        if (t === 'keyDown') {
          if (code === 'ArrowRight') fakeX += 1
          else if (code === 'ArrowLeft') fakeX -= 1
          else if (code === 'Space') fakePlaced += 1
        }
        return {}
      },
    })
    const reader = async () => {
      readCalls += 1
      return lSnapshot(fakeX, { piecesPlaced: fakePlaced }) as never
    }
    const out = await playOneObservedL(cdp, 3000, {
      readBoard: reader,
      planL: () => ({ targetX: 5, horizontalDelta: 3 }),
      now: vt.now,
      delay: vt.delay,
      stepTimeoutMs: 500,
      confirmTimeoutMs: 200,
    })
    expect(out.outcome).toBe('placed')
    // 3 move pairs (6 events) + 1 drop pair (2 events) = 8 events.
    const keys = calls.filter((c) => c.method === 'Input.dispatchKeyEvent')
    expect(keys.length).toBe(8)
    // Balanced down/up alternation, same physical key per pair.
    for (let i = 0; i < keys.length; i += 2) {
      expect(keys[i]!.params['type']).toBe('keyDown')
      expect(keys[i + 1]!.params['type']).toBe('keyUp')
      expect(keys[i + 1]!.params['code']).toBe(keys[i]!.params['code'])
      expect(keys[i + 1]!.params['key']).toBe(keys[i]!.params['key'])
      expect(keys[i + 1]!.params['windowsVirtualKeyCode']).toBe(
        keys[i]!.params['windowsVirtualKeyCode'],
      )
    }
    // Command order: moves then exactly one trailing hard drop.
    expect(dispatchOrder).toEqual([
      'keyDown:ArrowRight',
      'keyUp:ArrowRight',
      'keyDown:ArrowRight',
      'keyUp:ArrowRight',
      'keyDown:ArrowRight',
      'keyUp:ArrowRight',
      'keyDown:Space',
      'keyUp:Space',
    ])
    // CDP keys match src/bot-input.ts VK mapping.
    for (const k of keys) {
      if (k.params['code'] === 'ArrowRight') {
        expect(k.params).toMatchObject({ key: 'ArrowRight', windowsVirtualKeyCode: 39 })
      }
      if (k.params['code'] === 'Space') {
        expect(k.params).toMatchObject({ key: ' ', windowsVirtualKeyCode: 32 })
      }
    }
    // Guarded read before each keyDown: at least initial + 3 guards + polls + pre-drop.
    expect(readCalls).toBeGreaterThanOrEqual(1 + 3 + 1)
    expect(fakeX).toBe(5)
  })

  test('left moves use ArrowLeft VK37 and y/hy evolution is ignored', async () => {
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
      // Gravity evolves y/hy; x tracks fakeX. Must still proceed.
      return lSnapshot(fakeX, { y: 10 + n, hy: 11 + n }) as never
    }
    const out = await playOneObservedL(cdp, 3000, {
      readBoard: reader,
      planL: () => ({ targetX: 3, horizontalDelta: -2 }),
      now: vt.now,
      delay: vt.delay,
      stepTimeoutMs: 500,
      confirmTimeoutMs: 0,
    })
    expect(out.outcome).toBe('sent-unconfirmed')
    const lefts = calls.filter((c) => c.params['code'] === 'ArrowLeft')
    expect(lefts.length).toBe(4) // 2 pairs
    expect(lefts[0]!.params).toMatchObject({ key: 'ArrowLeft', windowsVirtualKeyCode: 37 })
  })

  test('max 7-move bound sends at most 16 events', async () => {
    const vt = virtualTime()
    let fakeX = 1
    const { cdp, calls } = makeCdp({
      onSend: (call) => {
        if (call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown') {
          if (call.params['code'] === 'ArrowRight') fakeX += 1
        }
        return {}
      },
    })
    let placed = false
    const reader = async () => {
      if (placed) return lSnapshot(8, { type: 'i', piecesPlaced: 7 }) as never
      return lSnapshot(fakeX, { piecesPlaced: 6 }) as never
    }
    const { cdp: cdp2, calls: calls2 } = makeCdp({
      onSend: (call) => {
        if (call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown') {
          if (call.params['code'] === 'ArrowRight') fakeX += 1
          if (call.params['code'] === 'Space') placed = true
        }
        return {}
      },
    })
    void cdp
    void calls
    fakeX = 1
    const out = await playOneObservedL(cdp2, 3000, {
      readBoard: reader,
      planL: () => ({ targetX: 8, horizontalDelta: 7 }),
      now: vt.now,
      delay: vt.delay,
      stepTimeoutMs: 500,
      confirmTimeoutMs: 200,
    })
    expect(out.outcome).toBe('placed')
    const keys = calls2.filter((c) => c.method === 'Input.dispatchKeyEvent')
    expect(keys.length).toBe(16)
  })
})

describe('bot-play-l static rejections send zero keys', () => {
  async function expectStatic(
    snapshot: unknown,
    plan: unknown,
    reason: PlayLStaticReason,
    port: unknown = 3000,
    cdpValue?: unknown,
  ) {
    const vt = virtualTime()
    const { cdp, calls } = makeCdp()
    const reader = async () => snapshot as never
    let thrown: unknown
    try {
      await playOneObservedL(cdpValue ?? cdp, port, {
        readBoard: reader,
        planL: plan === 'real' ? undefined : () => plan as never,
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

  test('undefined read maps to unavailable-snapshot', async () => {
    await expectStatic(undefined, { targetX: 4, horizontalDelta: 0 }, 'unavailable-snapshot')
  })
  test('throwing reader maps to unavailable-snapshot', async () => {
    const vt = virtualTime()
    const { cdp, calls } = makeCdp()
    let thrown: unknown
    try {
      await playOneObservedL(cdp, 3000, {
        readBoard: async () => {
          throw new Error('evil reader')
        },
        now: vt.now,
        delay: vt.delay,
      })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(PlayLStaticError)
    expect((thrown as PlayLStaticError).reason).toBe('unavailable-snapshot')
    expect(calls).toHaveLength(0)
  })
  test('wrong piece rejected (uppercase L, t, i)', async () => {
    for (const t of ['L', 't', 'i', 'o']) {
      await expectStatic(lSnapshot(4, { type: t }), { targetX: 4, horizontalDelta: 0 }, 'not-l')
    }
  })
  test('bad rotation rejected', async () => {
    await expectStatic(lSnapshot(4, { r: 1 }), { targetX: 4, horizontalDelta: 0 }, 'bad-rotation')
  })
  test('bad x rejected (0, 9, fractional)', async () => {
    for (const x of [0, 9, 4.5, -1]) {
      await expectStatic(lSnapshot(x), { targetX: 4, horizontalDelta: 0 }, 'bad-x')
    }
  })
  test('no plan from real planner on fully blocked board', async () => {
    const full = Array.from({ length: BOT_BOARD_ROWS }, () => Array<string | null>(10).fill('q'))
    await expectStatic(lSnapshot(4, { board: full }), 'real', 'no-plan')
  })
  test('injected plan invalid rejected: shapes, bounds, delta mismatch, delta>7', async () => {
    const base = lSnapshot(4)
    const badPlans: unknown[] = [
      undefined,
      null,
      42,
      {},
      { targetX: 0, horizontalDelta: -4 },
      { targetX: 9, horizontalDelta: 5 },
      { targetX: 4.5, horizontalDelta: 0.5 },
      { targetX: '4', horizontalDelta: 0 },
      { targetX: 5, horizontalDelta: 2 }, // mismatch: 5-4=1
      { targetX: 4, horizontalDelta: 1 }, // mismatch
      { targetX: 8, horizontalDelta: 8 }, // |delta|>7 and mismatch
    ]
    for (const p of badPlans) {
      if (p === undefined) {
        await expectStatic(base, undefined, 'no-plan')
      } else {
        await expectStatic(base, p, 'invalid-plan')
      }
    }
  })
  test('bad cdp / port / options throw before any read', async () => {
    const vt = virtualTime()
    for (const badCdp of [null, undefined, {}, { send: 'x' }]) {
      let thrown: unknown
      try {
        await playOneObservedL(badCdp, 3000, { now: vt.now, delay: vt.delay })
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-cdp')
    }
    for (const badPort of [0, 65536, '3000', NaN]) {
      const { cdp, calls } = makeCdp()
      let sends = 0
      const counting = {
        send: async (...args: unknown[]) => {
          sends += 1
          return (cdp.send as (...a: unknown[]) => Promise<unknown>)(...(args as []))
        },
      }
      void calls
      let thrown: unknown
      try {
        await playOneObservedL(counting, badPort, { now: vt.now, delay: vt.delay })
      } catch (error) {
        thrown = error
      }
      expect((thrown as PlayLStaticError).reason).toBe('bad-port')
      expect(sends).toBe(0)
    }
  })
})

describe('bot-play-l mid-run aborts without further down', () => {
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
      // After the first move, simulate garbage: extra block appears.
      if (step >= 1) {
        const dirty = baseBoard.map((r) => [...r])
        dirty[39]![0] = 'g'
        return lSnapshot(fakeX, { board: dirty }) as never
      }
      return lSnapshot(fakeX, { board: baseBoard.map((r) => [...r]) }) as never
    }
    const out = await playOneObservedL(cdp, 3000, {
      readBoard: reader,
      planL: () => ({ targetX: 5, horizontalDelta: 3 }),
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
    // One pair was attempted (up already tried), but no Space and no further down.
    const downs = calls.filter(
      (c) => c.method === 'Input.dispatchKeyEvent' && c.params['type'] === 'keyDown',
    )
    expect(downs.length).toBe(1)
    expect(spacePairs(calls)).toBe(0)
  })

  test('piece change, count change, unexpected x, and timeout abort', async () => {
    const cases: Array<{
      name: string
      mutate: (snap: ReturnType<typeof lSnapshot>) => unknown
      reason: PlayLAbortReason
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
        if (!moved) return lSnapshot(4) as never
        return c.mutate(lSnapshot(5)) as never
      }
      const out = await playOneObservedL(cdp, 3000, {
        readBoard: reader,
        planL: () => ({ targetX: 5, horizontalDelta: 1 }),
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
      const reader = async () => lSnapshot(4) as never
      const out = await playOneObservedL(cdp, 3000, {
        readBoard: reader,
        planL: () => ({ targetX: 5, horizontalDelta: 1 }),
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

  test('fixed, backwards, and non-finite clocks cannot poll forever', async () => {
    let backwards = 1000
    for (const now of [() => 1000, () => --backwards, () => Number.NaN]) {
      const { cdp, calls } = makeCdp()
      let reads = 0
      const result = await playOneObservedL(cdp, 3000, {
        readBoard: async () => {
          reads++
          return lSnapshot(4) as never
        },
        planL: () => ({ targetX: 5, horizontalDelta: 1 }),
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

  test('a late x confirmation cannot authorize a later keydown', async () => {
    const { cdp, calls } = makeCdp()
    let now = 1000
    let reads = 0
    const result = await playOneObservedL(cdp, 3000, {
      readBoard: async () => {
        reads++
        if (reads >= 3) {
          now = 1100
          return lSnapshot(5) as never
        }
        return lSnapshot(4) as never
      },
      planL: () => ({ targetX: 5, horizontalDelta: 1 }),
      now: () => now,
      delay: async () => {
        now += 10
      },
      stepPollIntervalMs: 10,
      stepTimeoutMs: 50,
    })
    expect(result).toMatchObject({ outcome: 'aborted', reason: 'timeout' })
    expect(spacePairs(calls)).toBe(0)
    expect(dispatchKeys(calls)).toEqual(['keyDown', 'keyUp'])
  })

  test('reader undefined mid-run (foreign/dialog/focus loss) aborts', async () => {
    const vt = virtualTime()
    let polls = 0
    const { cdp } = makeCdp()
    const reader = async () => {
      polls += 1
      if (polls === 1) return lSnapshot(4) as never
      return undefined as never
    }
    const out = await playOneObservedL(cdp, 3000, {
      readBoard: reader,
      planL: () => ({ targetX: 4, horizontalDelta: 0 }),
      now: vt.now,
      delay: vt.delay,
    })
    expect(out.outcome).toBe('aborted')
    if (out.outcome === 'aborted') expect(out.reason).toBe('unavailable-read')
  })
})

describe('bot-play-l dispatch failures and hold cleanup', () => {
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
    const reader = async () => lSnapshot(4) as never
    let thrown: unknown
    try {
      await playOneObservedL(cdp, 3000, {
        readBoard: reader,
        planL: () => ({ targetX: 4, horizontalDelta: 0 }),
        now: vt.now,
        delay: vt.delay,
        confirmTimeoutMs: 0,
      })
    } catch (error) {
      thrown = error
    }
    expect((thrown as Error).message).toBe('down boom')
    // Up was still attempted (hold cleanup) despite the down failure.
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
    const reader = async () => lSnapshot(4) as never
    let thrown: unknown
    try {
      await playOneObservedL(cdp, 3000, {
        readBoard: reader,
        planL: () => ({ targetX: 4, horizontalDelta: 0 }),
        now: vt.now,
        delay: vt.delay,
        confirmTimeoutMs: 0,
      })
    } catch (error) {
      thrown = error
    }
    expect((thrown as Error).message).toBe('up boom')
    expect(upAttempts).toBe(2) // initial + one best-effort retry
    expect(spacePairs(calls)).toBe(3) // 1 down + 2 up attempts, still one logical pair
  })

  test('down+up both fail preserves down error', async () => {
    const vt = virtualTime()
    const { cdp } = makeCdp({
      onSend: (call) => {
        if (call.method === 'Input.dispatchKeyEvent' && call.params['type'] === 'keyDown') {
          throw new Error('down first')
        }
        throw new Error('up second')
      },
    })
    const reader = async () => lSnapshot(4) as never
    let thrown: unknown
    try {
      await playOneObservedL(cdp, 3000, {
        readBoard: reader,
        planL: () => ({ targetX: 4, horizontalDelta: 0 }),
        now: vt.now,
        delay: vt.delay,
        confirmTimeoutMs: 0,
      })
    } catch (error) {
      thrown = error
    }
    expect((thrown as Error).message).toBe('down first')
  })
})

describe('bot-play-l placement confirmation', () => {
  test('late placement response stays unconfirmed without repeating Space', async () => {
    const { cdp, calls } = makeCdp()
    let now = 1000
    let reads = 0
    const result = await playOneObservedL(cdp, 3000, {
      readBoard: async () => {
        reads++
        if (reads >= 3) {
          now = 1100
          return lSnapshot(4, { piecesPlaced: 1 }) as never
        }
        return lSnapshot(4) as never
      },
      planL: () => ({ targetX: 4, horizontalDelta: 0 }),
      now: () => now,
      delay: async () => {
        now += 10
      },
      confirmPollIntervalMs: 10,
      confirmTimeoutMs: 50,
    })
    expect(result.outcome).toBe('sent-unconfirmed')
    expect(spacePairs(calls)).toBe(2)
  })

  test('stale confirm window yields sent-unconfirmed, never repeats drop', async () => {
    const vt = virtualTime()
    const { cdp, calls } = makeCdp()
    const reader = async () => lSnapshot(4) as never
    const out = await playOneObservedL(cdp, 3000, {
      readBoard: reader,
      planL: () => ({ targetX: 4, horizontalDelta: 0 }),
      now: vt.now,
      delay: vt.delay,
      confirmPollIntervalMs: 10,
      confirmTimeoutMs: 60,
    })
    expect(out.outcome).toBe('sent-unconfirmed')
    expect(spacePairs(calls)).toBe(2) // exactly one pair
  })

  test('non-L next piece with count+1 counts as placed (heuristic)', async () => {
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
      if (dropped) return lSnapshot(2, { type: 'z', r: 0, piecesPlaced: 1 }) as never
      return lSnapshot(4) as never
    }
    const out = await playOneObservedL(cdp, 3000, {
      readBoard: reader,
      planL: () => ({ targetX: 4, horizontalDelta: 0 }),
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
      if (!dropped) return lSnapshot(4) as never
      const dirty = emptyBoard()
      dirty[39]![0] = 'x'
      return lSnapshot(4, { board: dirty }) as never
    }
    const out = await playOneObservedL(cdp, 3000, {
      readBoard: reader,
      planL: () => ({ targetX: 4, horizontalDelta: 0 }),
      now: vt.now,
      delay: vt.delay,
      confirmTimeoutMs: 300,
    })
    expect(out.outcome).toBe('sent-unconfirmed')
  })
})

describe('bot-play-l source honesty (no network, no engine, stated limits)', () => {
  test('module never opens connections, never logs, no gameplay engine', async () => {
    const text = await Bun.file(new URL('./bot-play-l.ts', import.meta.url)).text()
    expect(text).not.toMatch(/connectLocalCdp\s*\(/)
    expect(text).not.toMatch(/from '\.\/local-cdp'/)
    expect(text).not.toMatch(/fetch\s*\(/)
    expect(text).not.toMatch(/new\s+(globalThis\.)?WebSocket\s*\(/)
    expect(text).not.toMatch(/XMLHttpRequest/)
    expect(text).not.toMatch(/console\.(log|warn|error)/)
    expect(text).not.toMatch(/setInterval/)
    expect(text).not.toMatch(/Math\.random/)
    expect(text).not.toMatch(/process\./)
    expect(text).toMatch(/already-connected/)
    expect(text).toMatch(/never opens/i)
    expect(text).toMatch(/never logs/i)
    expect(text).toMatch(/cleanup is the[\s\S]*caller's responsibility/i)
  })

  test('module states heuristic guards, isolation, and exact limitations', async () => {
    const text = await Bun.file(new URL('./bot-play-l.ts', import.meta.url)).text()
    expect(text).toMatch(/heuristic/i)
    expect(text).toMatch(/not egress/i)
    expect(text).toMatch(/network-isolated/i)
    expect(text).toMatch(/disposable/i)
    expect(text).toMatch(/never official/i)
    expect(text).toMatch(/stale/i)
    expect(text).toMatch(/TOCTOU/)
    expect(text).toMatch(/L r=0 only/)
    expect(text).toMatch(/NO non-L fallback/i)
    expect(text).toMatch(/no line-clear simulation/i)
    expect(text).toMatch(/not authoritative/i)
    expect(text).toMatch(/confounded by gravity/i)
    expect(text).toMatch(/Input\.dispatchKeyEvent/)
    expect(text).toMatch(/windowsVirtualKeyCode/)
    expect(text).toMatch(/readObservedBotBoard/)
    expect(text).toMatch(/planObservedL/)
    expect(text).toMatch(/parseObservedBotBoard/)
    expect(text).toMatch(/piecesPlaced/)
  })
})
