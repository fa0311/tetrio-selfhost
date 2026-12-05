import { describe, expect, test } from 'bun:test'
import { runObservedPieceLoop } from './bot-run-loop'

const cdp = { tag: 'fake-cdp' }
const port = 3000

function placedResult() {
  return { outcome: 'placed' }
}

/** Virtual time where every awaited delay advances the clock by the waited ms. */
function makeVirtualClock() {
  let t = 1000
  const delayCalls: number[] = []
  return {
    now: () => t,
    delay: async (ms: number) => {
      delayCalls.push(ms)
      t += ms
    },
    delayCalls,
  }
}

describe('runObservedPieceLoop single and repeated placed cycles', () => {
  test('one cycle placed completes with a single call and no delay', async () => {
    const vt = makeVirtualClock()
    let calls = 0
    const seen: unknown[][] = []
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 1,
      playOne: (async (c: unknown, p: unknown) => {
        calls += 1
        seen.push([c, p])
        return placedResult()
      }) as never,
      delayMs: 250,
      delay: vt.delay as never,
      now: vt.now as never,
    })
    expect(calls).toBe(1)
    expect(vt.delayCalls).toEqual([])
    expect(seen[0]).toEqual([cdp, port])
    expect(result).toEqual({ placed: 1, attempts: 1, reason: 'completed' })
    expect(Object.isFrozen(result)).toBe(true)
  })

  test('multiple placed pieces delay exactly between cycles', async () => {
    const vt = makeVirtualClock()
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 3,
      playOne: (async () => {
        calls += 1
        return placedResult()
      }) as never,
      delayMs: 500,
      delay: vt.delay as never,
      now: vt.now as never,
    })
    expect(calls).toBe(3)
    expect(vt.delayCalls).toEqual([500, 500])
    expect(result).toEqual({ placed: 3, attempts: 3, reason: 'completed' })
  })

  test('uses the default bounded delay when none is injected', async () => {
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 2,
      playOne: (async () => {
        calls += 1
        return placedResult()
      }) as never,
      delayMs: 250,
    })
    expect(calls).toBe(2)
    expect(result).toEqual({ placed: 2, attempts: 2, reason: 'completed' })
  })

  test('maximum cycles bound is honored without extra calls', async () => {
    const vt = makeVirtualClock()
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 1000,
      playOne: (async () => {
        calls += 1
        return placedResult()
      }) as never,
      delayMs: 250,
      delay: vt.delay as never,
      now: vt.now as never,
    })
    expect(calls).toBe(1000)
    expect(vt.delayCalls).toHaveLength(999)
    expect(result).toEqual({ placed: 1000, attempts: 1000, reason: 'completed' })
  })
})

describe('runObservedPieceLoop terminal stops (no retry, no extra calls)', () => {
  test('stops immediately after undefined without further calls', async () => {
    const vt = makeVirtualClock()
    const script: unknown[] = [placedResult(), undefined, placedResult()]
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 5,
      playOne: (async () => script[calls++]!) as never,
      delayMs: 250,
      delay: vt.delay as never,
      now: vt.now as never,
    })
    expect(calls).toBe(2)
    expect(vt.delayCalls).toEqual([250])
    expect(result).toEqual({ placed: 1, attempts: 2, reason: 'error' })
  })

  test('stops immediately on unknown outcome shapes', async () => {
    for (const bad of [
      null,
      42,
      'placed',
      { outcome: 'unsupported' },
      { outcome: 'no-plan' },
      { outcome: 'PLACED' },
      { outcome: null },
      { noOutcome: true },
      [],
    ]) {
      const vt = makeVirtualClock()
      let calls = 0
      const result = await runObservedPieceLoop(cdp, port, {
        cycles: 3,
        playOne: (async () => {
          calls += 1
          return bad
        }) as never,
        delayMs: 250,
        delay: vt.delay as never,
        now: vt.now as never,
      })
      expect(calls).toBe(1)
      expect(result).toEqual({ placed: 0, attempts: 1, reason: 'error' })
    }
  })

  test('sent-unconfirmed stops with unconfirmed and is never retried', async () => {
    const vt = makeVirtualClock()
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 4,
      playOne: (async () => {
        calls += 1
        if (calls === 1) return placedResult()
        return { outcome: 'sent-unconfirmed' }
      }) as never,
      delayMs: 250,
      delay: vt.delay as never,
      now: vt.now as never,
    })
    expect(calls).toBe(2)
    expect(result).toEqual({ placed: 1, attempts: 2, reason: 'unconfirmed' })
  })

  test('aborted stops with aborted and no further calls', async () => {
    const vt = makeVirtualClock()
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 4,
      playOne: (async () => {
        calls += 1
        return { outcome: 'aborted' }
      }) as never,
      delayMs: 250,
      delay: vt.delay as never,
      now: vt.now as never,
    })
    expect(calls).toBe(1)
    expect(result).toEqual({ placed: 0, attempts: 1, reason: 'aborted' })
  })

  test('throw stops with generic error and no retry or fallback', async () => {
    const vt = makeVirtualClock()
    const secret = 'SECRET-PLAY-FAIL-4821'
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 4,
      playOne: (async () => {
        calls += 1
        if (calls === 1) return placedResult()
        throw new Error(`boom ${secret}`)
      }) as never,
      delayMs: 250,
      delay: vt.delay as never,
      now: vt.now as never,
    })
    expect(calls).toBe(2)
    expect(result).toEqual({ placed: 1, attempts: 2, reason: 'error' })
    expect(JSON.stringify(result)).not.toContain(secret)
    expect(Object.keys(result).sort()).toEqual(['attempts', 'placed', 'reason'])
  })

  test('static unsupported/no-plan rejections stop rather than guessing', async () => {
    for (const staticReason of ['unsupported', 'no-plan', 'not-l', 'invalid-plan']) {
      const vt = makeVirtualClock()
      let calls = 0
      const rejection = Object.assign(new Error('static rejection'), { reason: staticReason })
      const result = await runObservedPieceLoop(cdp, port, {
        cycles: 3,
        playOne: (async () => {
          calls += 1
          throw rejection
        }) as never,
        delayMs: 250,
        delay: vt.delay as never,
        now: vt.now as never,
      })
      expect(calls).toBe(1)
      expect(result).toEqual({ placed: 0, attempts: 1, reason: 'error' })
      expect(JSON.stringify(result)).not.toContain(staticReason)
    }
  })
})

describe('runObservedPieceLoop measured inter-piece wait (finite clock only)', () => {
  test('fixed clock that never advances fails closed with no further piece', async () => {
    let calls = 0
    let delays = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 3,
      playOne: (async () => {
        calls += 1
        return placedResult()
      }) as never,
      delayMs: 250,
      delay: (async () => {
        delays += 1
      }) as never,
      now: (() => 777) as never,
    })
    expect(calls).toBe(1)
    expect(delays).toBe(1)
    expect(result).toEqual({ placed: 1, attempts: 1, reason: 'error' })
  })

  test('backward clock fails closed with no further piece', async () => {
    let t = 5000
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 3,
      playOne: (async () => {
        calls += 1
        return placedResult()
      }) as never,
      delayMs: 250,
      delay: (async () => {}) as never,
      now: (() => {
        t -= 1000
        return t
      }) as never,
    })
    expect(calls).toBe(1)
    expect(result).toEqual({ placed: 1, attempts: 1, reason: 'error' })
  })

  test('immediate delay without clock advance fails closed despite stated wait', async () => {
    let t = 1000
    let calls = 0
    let delays = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 3,
      playOne: (async () => {
        calls += 1
        return placedResult()
      }) as never,
      delayMs: 250,
      delay: (async () => {
        delays += 1
      }) as never,
      now: (() => {
        t += 10
        return t
      }) as never,
    })
    expect(calls).toBe(1)
    expect(delays).toBe(1)
    expect(result).toEqual({ placed: 1, attempts: 1, reason: 'error' })
  })

  test('valid synthetic delays advance the clock by the waited duration', async () => {
    const vt = makeVirtualClock()
    const seen: number[] = []
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 3,
      playOne: (async () => {
        calls += 1
        seen.push(vt.now())
        return placedResult()
      }) as never,
      delayMs: 250,
      delay: vt.delay as never,
      now: vt.now as never,
    })
    expect(result).toEqual({ placed: 3, attempts: 3, reason: 'completed' })
    expect(seen).toEqual([1000, 1250, 1500])
  })
})

describe('runObservedPieceLoop cancellation', () => {
  test('already-aborted signal performs zero calls', async () => {
    const vt = makeVirtualClock()
    const controller = new AbortController()
    controller.abort()
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 3,
      playOne: (async () => {
        calls += 1
        return placedResult()
      }) as never,
      delayMs: 250,
      delay: vt.delay as never,
      now: vt.now as never,
      signal: controller.signal as never,
    })
    expect(calls).toBe(0)
    expect(vt.delayCalls).toEqual([])
    expect(result).toEqual({ placed: 0, attempts: 0, reason: 'cancelled' })
  })

  test('abort during the inter-piece delay stops before the next piece', async () => {
    const vt = makeVirtualClock()
    const controller = new AbortController()
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 3,
      playOne: (async () => {
        calls += 1
        return placedResult()
      }) as never,
      delayMs: 300,
      delay: (async (ms: number) => {
        await vt.delay(ms)
        controller.abort()
      }) as never,
      now: vt.now as never,
      signal: controller.signal as never,
    })
    expect(calls).toBe(1)
    expect(vt.delayCalls).toEqual([300])
    expect(result).toEqual({ placed: 1, attempts: 1, reason: 'cancelled' })
  })

  test('abort landing right after the first action reports cancelled, not error', async () => {
    const vt = makeVirtualClock()
    const controller = new AbortController()
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 3,
      playOne: (async () => {
        calls += 1
        controller.abort()
        return placedResult()
      }) as never,
      delayMs: 250,
      delay: vt.delay as never,
      now: vt.now as never,
      signal: controller.signal as never,
    })
    expect(calls).toBe(1)
    expect(vt.delayCalls).toEqual([])
    expect(result).toEqual({ placed: 1, attempts: 1, reason: 'cancelled' })
  })

  test('abort during the final action reports cancelled with placed preserved', async () => {
    const vt = makeVirtualClock()
    const controller = new AbortController()
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 2,
      playOne: (async () => {
        calls += 1
        if (calls === 2) controller.abort()
        return placedResult()
      }) as never,
      delayMs: 250,
      delay: vt.delay as never,
      now: vt.now as never,
      signal: controller.signal as never,
    })
    expect(calls).toBe(2)
    expect(vt.delayCalls).toEqual([250])
    expect(result).toEqual({ placed: 2, attempts: 2, reason: 'cancelled' })
  })

  test('non-placed outcome with abort during the action reports cancelled', async () => {
    const vt = makeVirtualClock()
    const controller = new AbortController()
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 3,
      playOne: (async () => {
        calls += 1
        controller.abort()
        return { outcome: 'aborted' }
      }) as never,
      delayMs: 250,
      delay: vt.delay as never,
      now: vt.now as never,
      signal: controller.signal as never,
    })
    expect(calls).toBe(1)
    expect(vt.delayCalls).toEqual([])
    expect(result).toEqual({ placed: 0, attempts: 1, reason: 'cancelled' })
  })

  test('thrown action with abort during the read reports cancelled', async () => {
    const vt = makeVirtualClock()
    const controller = new AbortController()
    const secret = 'SECRET-READ-ABORT-551'
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 4,
      playOne: (async () => {
        calls += 1
        if (calls === 1) return placedResult()
        controller.abort()
        throw new Error(`read failed ${secret}`)
      }) as never,
      delayMs: 250,
      delay: vt.delay as never,
      now: vt.now as never,
      signal: controller.signal as never,
    })
    expect(calls).toBe(2)
    expect(vt.delayCalls).toEqual([250])
    expect(result).toEqual({ placed: 1, attempts: 2, reason: 'cancelled' })
    expect(JSON.stringify(result)).not.toContain(secret)
  })

  test('signal that becomes invalid or throws stops before the next piece', async () => {
    for (const throws of [false, true]) {
      const vt = makeVirtualClock()
      let invalid = false
      let calls = 0
      const signal = {
        get aborted(): boolean {
          if (!invalid) return false
          if (throws) throw new Error('invalid signal')
          return undefined as never
        },
      }
      const result = await runObservedPieceLoop(cdp, port, {
        cycles: 3,
        playOne: async () => {
          calls++
          return placedResult()
        },
        delayMs: 250,
        delay: async (ms: number) => {
          invalid = true
          await vt.delay(ms)
        },
        now: vt.now,
        signal,
      })
      expect(calls).toBe(1)
      expect(result).toEqual({ placed: 1, attempts: 1, reason: 'cancelled' })
    }
  })

  test('delay throw without cancellation ends as generic error', async () => {
    const vt = makeVirtualClock()
    let calls = 0
    const result = await runObservedPieceLoop(cdp, port, {
      cycles: 3,
      playOne: (async () => {
        calls += 1
        return placedResult()
      }) as never,
      delayMs: 250,
      delay: (async () => {
        throw new Error('timer exploded SECRET-DELAY-99')
      }) as never,
      now: vt.now as never,
    })
    expect(calls).toBe(1)
    expect(result).toEqual({ placed: 1, attempts: 1, reason: 'error' })
    expect(JSON.stringify(result)).not.toContain('SECRET-DELAY-99')
  })
})

describe('runObservedPieceLoop time guards and malformed dependencies', () => {
  test('broken monotonic clock fails closed to error', async () => {
    for (const now of [
      (() => NaN) as never,
      (() => Number.POSITIVE_INFINITY) as never,
      (() => {
        throw new Error('clock SECRET-CLOCK-7')
      }) as never,
    ]) {
      let calls = 0
      const result = await runObservedPieceLoop(cdp, port, {
        cycles: 3,
        playOne: (async () => {
          calls += 1
          return placedResult()
        }) as never,
        delayMs: 250,
        delay: (async () => {}) as never,
        now,
      })
      expect(calls).toBe(1)
      expect(result.reason).toBe('error')
      expect(JSON.stringify(result)).not.toContain('SECRET-CLOCK-7')
    }
  })

  test('invalid cdp/port/options throw generic errors without sensitive values', async () => {
    const vt = makeVirtualClock()
    const secretPort = 47821
    const secretTarget = 'SECRET-TARGET-9f3a'
    const good = {
      cycles: 1,
      playOne: (async () => placedResult()) as never,
      delayMs: 250,
      delay: vt.delay as never,
      now: vt.now as never,
    }
    for (const badCdp of [null, undefined, 42, 'cdp', [], secretTarget]) {
      try {
        await runObservedPieceLoop(badCdp, port, good)
        expect.unreachable()
      } catch (error) {
        expect(String(error instanceof Error ? error.message : error)).not.toContain(secretTarget)
      }
    }
    for (const badPort of [null, undefined, 0, 70000, 1.5, NaN, '3000', secretPort]) {
      try {
        await runObservedPieceLoop(cdp, badPort, good)
        expect.unreachable()
      } catch (error) {
        expect(String(error instanceof Error ? error.message : error)).not.toContain(
          String(secretPort),
        )
      }
    }
    await expect(runObservedPieceLoop(cdp, port, undefined)).rejects.toThrow()
    await expect(runObservedPieceLoop(cdp, port, null)).rejects.toThrow()
  })

  test('malformed loop dependencies throw before any piece', async () => {
    let calls = 0
    const counting = (async () => {
      calls += 1
      return placedResult()
    }) as never
    await expect(runObservedPieceLoop(cdp, port, { cycles: 1 })).rejects.toThrow()
    await expect(runObservedPieceLoop(cdp, port, { cycles: 1, playOne: 'x' })).rejects.toThrow()
    for (const badCycles of [0, 1001, 1.5, NaN, -1, '3', undefined]) {
      await expect(
        runObservedPieceLoop(cdp, port, { cycles: badCycles, playOne: counting }),
      ).rejects.toThrow()
    }
    for (const badDelayMs of [249, 10001, 1.5, NaN, '500']) {
      await expect(
        runObservedPieceLoop(cdp, port, {
          cycles: 1,
          playOne: counting,
          delayMs: badDelayMs,
        }),
      ).rejects.toThrow()
    }
    await expect(
      runObservedPieceLoop(cdp, port, { cycles: 1, playOne: counting, delay: 7 }),
    ).rejects.toThrow()
    await expect(
      runObservedPieceLoop(cdp, port, { cycles: 1, playOne: counting, now: 7 }),
    ).rejects.toThrow()
    await expect(
      runObservedPieceLoop(cdp, port, { cycles: 1, playOne: counting, signal: {} }),
    ).rejects.toThrow()
    expect(calls).toBe(0)
  })
})

describe('bot-run-loop source honesty (no direct CDP/keys/network)', () => {
  test('production module performs no CDP, key, network, or log behavior', async () => {
    const text = await Bun.file(new URL('./bot-run-loop.ts', import.meta.url)).text()
    expect(text).not.toMatch(/^\s*import\s/m)
    expect(text).not.toMatch(/require\s*\(/)
    expect(text).not.toMatch(/\.send\s*\(/)
    expect(text).not.toMatch(/Input\.dispatchKeyEvent/)
    expect(text).not.toMatch(/Input\.insertText/)
    expect(text).not.toMatch(/dispatchKeyEvent/)
    expect(text).not.toMatch(/fetch\s*\(/)
    expect(text).not.toMatch(/XMLHttpRequest/)
    expect(text).not.toMatch(/WebSocket/)
    expect(text).not.toMatch(/connectLocalCdp/)
    expect(text).not.toMatch(/console\./)
    expect(text).not.toMatch(/process\./)
    expect(text).not.toMatch(/setInterval/)
    expect(text).not.toMatch(/Promise\.all/)
    expect(text).toContain('runObservedPieceLoop')
    expect(text).toContain('playOne')
  })

  test('source disclaims heuristic scope, isolation limits, and no fallback', async () => {
    const text = await Bun.file(new URL('./bot-run-loop.ts', import.meta.url)).text()
    expect(text).toMatch(/already-connected/i)
    expect(text).toMatch(/heuristic/i)
    expect(text).toMatch(/stale or manipulated/i)
    expect(text).toMatch(/network-isolated/i)
    expect(text).toMatch(/disposable/i)
    expect(text).toMatch(/not official/i)
    expect(text).toMatch(/not authoritative/i)
    expect(text).toMatch(/NO fallback/i)
    expect(text).toMatch(/never retried/i)
    expect(text).toMatch(/cannot itself be interrupted/i)
    expect(text).toMatch(/polled only between actions/i)
  })

  test('root delegates instead of directly invoking the loop', async () => {
    const root = await Bun.file(new URL('./index.ts', import.meta.url)).text()
    expect(root).not.toContain('bot-run-loop')
    expect(root).not.toContain('runObservedPieceLoop')
  })
})
