/** Synthetic orchestration tests only; the bot-board CLI remains experimental. */
import { describe, expect, test } from 'bun:test'
import { runMatchBoundInitialBot } from './match-bound-bot'
import type { PlayInitialOptions, PlayLActionCdp } from './bot-play-l'
import type { TokenizedBoardReader } from './match-bound-board'

const token = '0123456789abcdef0123456789abcdef'
const other = 'fedcba9876543210fedcba9876543210'
const port = 3000
const cdp: PlayLActionCdp = {
  send: async () => {
    throw new Error('unexpected transport')
  },
}
const board = () => ({
  board: Array.from({ length: 40 }, () => Array(10).fill(null)),
  falling: { type: 'l', r: 0, x: 4, y: 20, hy: 21 },
  piecesPlaced: 0,
})

function simulation(source: (n: number) => unknown, outcome = 'placed') {
  let reads = 0
  let actions = 0
  const keys: number[] = []
  const readers: unknown[] = []
  const delays: number[] = []
  let clock = 0
  const tokenReader: TokenizedBoardReader = async (c, p) => {
    expect(c).toBe(cdp)
    expect(p).toBe(port)
    return source(++reads) as never
  }
  const playOne = async (c: unknown, p: number, opts: PlayInitialOptions) => {
    actions++
    readers.push(opts.readBoard)
    const read = () => opts.readBoard!(c as PlayLActionCdp, p)
    if (!(await read())) {
      // Even another attempted read cannot escape the latched fence.
      expect(await read()).toBeUndefined()
      throw new Error(token)
    }
    if (!(await read())) return { outcome: 'aborted' }
    keys.push(actions)
    if (!(await read())) {
      expect(await read()).toBeUndefined()
      return { outcome: 'aborted' }
    }
    return { outcome }
  }
  return {
    hooks: {
      tokenReader,
      playOne,
      delay: async (ms: number) => {
        delays.push(ms)
        clock += ms
      },
      now: () => clock,
    },
    keys,
    readers,
    delays,
    get reads() {
      return reads
    },
    get actions() {
      return actions
    },
  }
}
const good = (t = token) => ({ snapshot: board(), token: t })

describe('match-bound orchestration: synthetic actions only', () => {
  test('three pieces use one reader and inter-piece delays', async () => {
    const s = simulation(() => good())
    const result = await runMatchBoundInitialBot(cdp, port, { cycles: 3, delayMs: 500 }, s.hooks)
    expect(result).toEqual({ placed: 3, attempts: 3, reason: 'completed' })
    expect(Object.isFrozen(result)).toBe(true)
    expect(s.keys).toEqual([1, 2, 3])
    expect(s.reads).toBe(9)
    expect(s.delays).toEqual([500, 500])
    expect(new Set(s.readers).size).toBe(1)
    expect(JSON.stringify(result)).not.toContain(token)
  })
  test('change between pieces permanently stops before second key', async () => {
    const s = simulation((n) => good(n <= 3 ? token : other))
    const result = await runMatchBoundInitialBot(cdp, port, { cycles: 3 }, s.hooks)
    expect(result).toEqual({ placed: 1, attempts: 2, reason: 'error' })
    expect(s.keys).toEqual([1])
    expect(s.reads).toBe(4)
    expect(s.actions).toBe(2)
    expect(JSON.stringify(result)).not.toContain(other)
  })
  test('change mid-piece aborts with no subsequent key or read', async () => {
    const s = simulation((n) => good(n <= 2 ? token : other))
    const result = await runMatchBoundInitialBot(cdp, port, { cycles: 3 }, s.hooks)
    expect(result.reason).toBe('aborted')
    expect(s.keys).toEqual([1])
    expect(s.reads).toBe(3)
  })
  test('unavailable, throws, malformed tokens and snapshots stop without fallback', async () => {
    for (const bad of [
      undefined,
      null,
      {},
      { snapshot: board(), token: 'bad' },
      { snapshot: {}, token },
      'throw',
    ]) {
      const s = simulation((n) => {
        if (n === 1) return good()
        if (bad === 'throw') throw new Error(token)
        return bad
      })
      const result = await runMatchBoundInitialBot(cdp, port, { cycles: 3 }, s.hooks)
      expect(result.reason).toBe('aborted')
      expect(s.reads).toBe(2)
      expect(s.keys).toEqual([])
      expect(JSON.stringify(result)).not.toContain(token)
    }
  })
  test('unconfirmed never repeats', async () => {
    const s = simulation(() => good(), 'sent-unconfirmed')
    expect(await runMatchBoundInitialBot(cdp, port, { cycles: 3 }, s.hooks)).toEqual({
      placed: 0,
      attempts: 1,
      reason: 'unconfirmed',
    })
    expect(s.actions).toBe(1)
    expect(s.keys).toEqual([1])
    expect(s.delays).toEqual([])
  })
  test('cancellation before or between pieces prevents later actions', async () => {
    const controller = new AbortController()
    controller.abort()
    const s = simulation(() => good())
    expect(
      (await runMatchBoundInitialBot(cdp, port, { cycles: 3, signal: controller.signal }, s.hooks))
        .reason,
    ).toBe('cancelled')
    expect(s.reads).toBe(0)
    const next = new AbortController()
    const hooks = {
      ...s.hooks,
      delay: async () => {
        next.abort()
      },
    }
    expect(
      (await runMatchBoundInitialBot(cdp, port, { cycles: 3, signal: next.signal }, hooks)).reason,
    ).toBe('cancelled')
    expect(s.keys).toEqual([1])
  })
  test('cancellation during a board read prevents the subsequent key', async () => {
    const controller = new AbortController()
    const s = simulation(() => {
      controller.abort()
      return good()
    })
    const result = await runMatchBoundInitialBot(
      cdp,
      port,
      { cycles: 3, signal: controller.signal },
      s.hooks,
    )
    expect(result.reason).toBe('cancelled')
    expect(s.keys).toEqual([])
    expect(s.actions).toBe(1)
  })
  test('invalid or throwing signal and malformed options fail before reads', async () => {
    const s = simulation(() => good())
    for (const options of [
      null,
      {},
      { cycles: 0 },
      { cycles: 1001 },
      { cycles: NaN },
      { cycles: Infinity },
      { cycles: 1.5 },
      { cycles: 1, delayMs: 249 },
      { cycles: 1, delayMs: 10001 },
      { cycles: 1, delayMs: NaN },
      { cycles: 1, signal: {} },
      {
        cycles: 1,
        signal: {
          get aborted() {
            throw new Error(token)
          },
        },
      },
    ]) {
      let caught: unknown
      try {
        await runMatchBoundInitialBot(cdp, port, options as never, s.hooks)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(TypeError)
      expect(String(caught)).not.toContain(token)
    }
    expect(s.reads).toBe(0)
    expect(s.actions).toBe(0)
  })
  test('production token reader is used with real readBoard interface', async () => {
    const calls: string[] = []
    const fake = {
      send: async (method: string) => {
        calls.push(method)
        return { result: { type: 'object', value: good() } }
      },
    }
    const result = await runMatchBoundInitialBot(
      fake,
      port,
      { cycles: 1 },
      {
        playOne: async (c, p, opts) => {
          expect(await opts.readBoard!(c as PlayLActionCdp, p)).toBeDefined()
          expect(await opts.readBoard!(c as PlayLActionCdp, p)).toBeDefined()
          return { outcome: 'placed' }
        },
      },
    )
    expect(result.reason).toBe('completed')
    expect(calls).toEqual(['Runtime.evaluate', 'Runtime.evaluate'])
  })
  test('module has no direct input, network or import-time actions', async () => {
    const text = await Bun.file(new URL('./match-bound-bot.ts', import.meta.url)).text()
    expect(text).not.toMatch(
      /\.send\s*\(|Input\.dispatch|fetch\s*\(|WebSocket|console\.|setInterval|Math\.random/,
    )
    expect(text).toMatch(/opt-in bot-board CLI/)
    expect(text).toMatch(/not a full bot/)
  })
})

describe('abort detail diagnostics: synthetic only, no browser proof', () => {
  const details = [
    'unavailable-read',
    'piece-changed',
    'count-changed',
    'board-changed',
    'unexpected-x',
    'timeout',
  ] as const

  test('default omits callback: sequence and frozen result unchanged', async () => {
    const s = simulation(() => good())
    let seenOpts: unknown
    const playOne = async (c: unknown, p: number, opts: PlayInitialOptions) => {
      seenOpts = opts
      return s.hooks.playOne!(c, p, opts)
    }
    const result = await runMatchBoundInitialBot(
      cdp,
      port,
      { cycles: 3, delayMs: 500 },
      {
        ...s.hooks,
        playOne,
      },
    )
    expect(result).toEqual({ placed: 3, attempts: 3, reason: 'completed' })
    expect(Object.keys(result).sort()).toEqual(['attempts', 'placed', 'reason'])
    expect(Object.keys((seenOpts as object) ?? {}).sort()).toEqual(['readBoard'])
    expect(s.keys).toEqual([1, 2, 3])
    expect(s.delays).toEqual([500, 500])
  })

  test('invalid onAbortDetail fails closed before reads', async () => {
    const s = simulation(() => good())
    for (const bad of ['x', 1, {}, null]) {
      let caught: unknown
      try {
        await runMatchBoundInitialBot(
          cdp,
          port,
          { cycles: 1, onAbortDetail: bad as never },
          s.hooks,
        )
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(TypeError)
      expect(String(caught)).not.toContain(token)
    }
    expect(s.reads).toBe(0)
  })

  test('each allowed reason is reported once with unchanged loop result', async () => {
    for (const reason of details) {
      const seen: unknown[] = []
      const evil = 'SECRETABORTDETAIL'
      const playOne = async () => ({
        outcome: 'aborted',
        reason,
        movesCompleted: 0,
        targetX: 4,
        startX: 4,
        board: [[evil]],
        token: evil,
      })
      const result = await runMatchBoundInitialBot(
        cdp,
        port,
        { cycles: 3, onAbortDetail: (d: unknown) => void seen.push(d) },
        { playOne: playOne as never, delay: async () => {}, now: () => 0 },
      )
      expect(result).toEqual({ placed: 0, attempts: 1, reason: 'aborted' })
      expect(Object.keys(result).sort()).toEqual(['attempts', 'placed', 'reason'])
      expect(seen).toEqual([reason])
      expect(JSON.stringify(result)).not.toContain(evil)
    }
  })

  test('malformed/forged results never invoke the hook and never leak', async () => {
    const secret = 'SECRETABORT9'
    const badResults: unknown[] = [
      { outcome: 'aborted', reason: 'bogus' },
      { outcome: 'aborted', reason: 'COMPLETED' },
      { outcome: 'aborted' },
      { outcome: 'placed' },
      { outcome: 'sent-unconfirmed' },
      null,
      42,
      'aborted',
      (() => {
        const o: Record<string, unknown> = {}
        Object.defineProperty(o, 'outcome', {
          get() {
            throw new Error(secret)
          },
          enumerable: true,
        })
        o['reason'] = 'timeout'
        return o
      })(),
      (() => {
        const o: Record<string, unknown> = { outcome: 'aborted' }
        Object.defineProperty(o, 'reason', {
          get() {
            return 'timeout'
          },
          enumerable: true,
        })
        return o
      })(),
      new Proxy(
        { outcome: 'aborted', reason: 'timeout', board: [[secret]], token: secret },
        {
          get() {
            throw new Error(secret)
          },
        },
      ),
    ]
    for (const bad of badResults) {
      const seen: unknown[] = []
      const result = await runMatchBoundInitialBot(
        cdp,
        port,
        { cycles: 1, onAbortDetail: (d: unknown) => void seen.push(d) },
        { playOne: (async () => bad) as never, delay: async () => {}, now: () => 0 },
      )
      expect(seen).toEqual([])
      expect(JSON.stringify(result)).not.toContain(secret)
      expect(Object.keys(result).sort()).toEqual(['attempts', 'placed', 'reason'])
    }
  })

  test('throwing hook is swallowed and gameplay sequence is unchanged', async () => {
    const s = simulation(() => good())
    const throwing = () => {
      throw new Error('hook boom')
    }
    const result = await runMatchBoundInitialBot(
      cdp,
      port,
      { cycles: 3, delayMs: 500, onAbortDetail: throwing as never },
      {
        ...s.hooks,
        playOne: (async () => ({ outcome: 'aborted', reason: 'timeout' })) as never,
      },
    )
    expect(result).toEqual({ placed: 0, attempts: 1, reason: 'aborted' })
    // A completed run with a throwing hook sees the same key/delay cadence.
    const s2 = simulation(() => good())
    const r2 = await runMatchBoundInitialBot(
      cdp,
      port,
      { cycles: 3, delayMs: 500, onAbortDetail: throwing as never },
      s2.hooks,
    )
    expect(r2).toEqual({ placed: 3, attempts: 3, reason: 'completed' })
    expect(s2.keys).toEqual([1, 2, 3])
    expect(s2.delays).toEqual([500, 500])
  })
})

describe('experimental horizontal hold threading (synthetic only)', () => {
  test('default omits the hold key: injected playOne sees readBoard only', async () => {
    const s = simulation(() => good())
    let seenKeys: string[] = []
    const result = await runMatchBoundInitialBot(
      cdp,
      port,
      { cycles: 2, delayMs: 500 },
      {
        ...s.hooks,
        playOne: (async (c: unknown, p: number, opts: PlayInitialOptions) => {
          seenKeys = Object.keys(opts as object).sort()
          return s.hooks.playOne!(c, p, opts)
        }) as never,
      },
    )
    expect(result).toEqual({ placed: 2, attempts: 2, reason: 'completed' })
    expect(seenKeys).toEqual(['readBoard'])
  })

  test('explicit hold is threaded to playOne with no other shape change', async () => {
    const s = simulation(() => good())
    const seen: Array<{ keys: string[]; hold: unknown }> = []
    const result = await runMatchBoundInitialBot(
      cdp,
      port,
      { cycles: 2, delayMs: 500, horizontalHoldMs: 100 },
      {
        ...s.hooks,
        playOne: (async (c: unknown, p: number, opts: PlayInitialOptions) => {
          seen.push({
            keys: Object.keys(opts as object).sort(),
            hold: (opts as { horizontalHoldMs?: unknown }).horizontalHoldMs,
          })
          return s.hooks.playOne!(c, p, opts)
        }) as never,
      },
    )
    expect(result).toEqual({ placed: 2, attempts: 2, reason: 'completed' })
    expect(seen).toHaveLength(2)
    for (const entry of seen) {
      expect(entry.keys).toEqual(['horizontalHoldMs', 'readBoard'])
      expect(entry.hold).toBe(100)
    }
  })

  test('hold 1 and 100 accepted; everything else fails closed before reads', async () => {
    for (const holdMs of [1, 100]) {
      const s = simulation(() => good())
      const result = await runMatchBoundInitialBot(
        cdp,
        port,
        { cycles: 1, horizontalHoldMs: holdMs },
        s.hooks,
      )
      expect(result.reason).toBe('completed')
      expect(s.actions).toBe(1)
    }
    const badHolds: unknown[] = [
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
    for (const bad of badHolds) {
      const s = simulation(() => good())
      let caught: unknown
      try {
        await runMatchBoundInitialBot(
          cdp,
          port,
          { cycles: 1, horizontalHoldMs: bad as never },
          s.hooks,
        )
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(TypeError)
      expect(String(caught)).not.toContain(token)
      expect(s.reads).toBe(0)
      expect(s.actions).toBe(0)
    }
    // Getters, setters, inherited values, and throwing proxies fail closed.
    const sneaky: unknown[] = [
      (() => {
        const o = { cycles: 1 } as Record<string, unknown>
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
        const o = { cycles: 1, horizontalHoldMs: 1 } as Record<string, unknown>
        Object.defineProperty(o, 'horizontalHoldMs', {
          set(_v: unknown) {},
          enumerable: true,
          configurable: true,
        })
        return o
      })(),
      Object.assign(Object.create({ horizontalHoldMs: 100 }), { cycles: 1 }),
      new Proxy(
        { cycles: 1, horizontalHoldMs: 100 },
        {
          get(target, prop, receiver) {
            if (prop === 'horizontalHoldMs') throw new Error('proxy trap')
            return Reflect.get(target, prop, receiver)
          },
        },
      ),
    ]
    for (const opts of sneaky) {
      const s = simulation(() => good())
      let caught: unknown
      try {
        await runMatchBoundInitialBot(cdp, port, opts as never, s.hooks)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(TypeError)
      expect(s.reads).toBe(0)
      expect(s.actions).toBe(0)
    }
  })

  test('accessor hold is rejected without invoking the getter (invocation count 0)', async () => {
    const s = simulation(() => good())
    let getterCalls = 0
    const opts = { cycles: 1 } as Record<string, unknown>
    Object.defineProperty(opts, 'horizontalHoldMs', {
      get() {
        getterCalls += 1
        return 100
      },
      enumerable: true,
      configurable: true,
    })
    let caught: unknown
    try {
      await runMatchBoundInitialBot(cdp, port, opts as never, s.hooks)
    } catch (error) {
      caught = error
    }
    expect(caught).toBeInstanceOf(TypeError)
    expect(s.reads).toBe(0)
    expect(s.actions).toBe(0)
    expect(getterCalls).toBe(0)
  })

  test('inherited hold getters are rejected without reads or actions', async () => {
    for (const result of [100, undefined, 'throw'] as const) {
      let getterCalls = 0
      const proto = Object.defineProperty({}, 'horizontalHoldMs', {
        get() {
          getterCalls++
          if (result === 'throw') throw new Error('getter')
          return result
        },
      })
      const opts = Object.assign(Object.create(proto), { cycles: 1 })
      const s = simulation(() => good())
      await expect(runMatchBoundInitialBot(cdp, port, opts, s.hooks)).rejects.toBeInstanceOf(
        TypeError,
      )
      expect(getterCalls).toBe(0)
      expect(s.reads).toBe(0)
      expect(s.actions).toBe(0)
    }
  })

  test('hold works with diagnostics: detail still reported once, loop unchanged', async () => {
    const seen: unknown[] = []
    const result = await runMatchBoundInitialBot(
      cdp,
      port,
      {
        cycles: 2,
        horizontalHoldMs: 50,
        onAbortDetail: ((d: unknown) => void seen.push(d)) as never,
      },
      {
        playOne: (async (_c: unknown, _p: number, opts: PlayInitialOptions) => {
          expect(Object.keys(opts as object).sort()).toEqual(['horizontalHoldMs', 'readBoard'])
          expect((opts as { horizontalHoldMs?: unknown }).horizontalHoldMs).toBe(50)
          return { outcome: 'aborted', reason: 'timeout' }
        }) as never,
        delay: async () => {},
        now: () => 0,
      },
    )
    expect(result).toEqual({ placed: 0, attempts: 1, reason: 'aborted' })
    expect(seen).toEqual(['timeout'])
  })

  test('hold timer rejection while aborted reports cancelled, never Space', async () => {
    const controller = new AbortController()
    const holdError = new Error('hold timer boom')
    const result = await runMatchBoundInitialBot(
      cdp,
      port,
      { cycles: 2, signal: controller.signal, horizontalHoldMs: 100 },
      {
        playOne: (async () => {
          controller.abort() // SIGINT lands while holding; up released, throw.
          throw holdError
        }) as never,
        delay: async () => {},
        now: () => 0,
      },
    )
    // The in-flight throw under an aborted signal is cancellation, not error.
    expect(result).toEqual({ placed: 0, attempts: 1, reason: 'cancelled' })
  })
})

describe('observed-multicell threading (synthetic only, no browser proof)', () => {
  test('default omits both keys; hold alone omits accept; both threaded together', async () => {
    const s = simulation(() => good())
    let seen: string[] = []
    await runMatchBoundInitialBot(
      cdp,
      port,
      { cycles: 1 },
      {
        ...s.hooks,
        playOne: (async (c: unknown, p: number, opts: PlayInitialOptions) => {
          seen = Object.keys(opts as object).sort()
          return s.hooks.playOne!(c, p, opts)
        }) as never,
      },
    )
    expect(seen).toEqual(['readBoard'])
    const s2 = simulation(() => good())
    let seen2: string[] = []
    await runMatchBoundInitialBot(
      cdp,
      port,
      { cycles: 1, horizontalHoldMs: 100 },
      {
        ...s2.hooks,
        playOne: (async (c: unknown, p: number, opts: PlayInitialOptions) => {
          seen2 = Object.keys(opts as object).sort()
          return s2.hooks.playOne!(c, p, opts)
        }) as never,
      },
    )
    expect(seen2).toEqual(['horizontalHoldMs', 'readBoard'])
    const s3 = simulation(() => good())
    let seen3: string[] = []
    let hold3: unknown
    let accept3: unknown
    await runMatchBoundInitialBot(
      cdp,
      port,
      { cycles: 1, horizontalHoldMs: 100, acceptObservedMulticell: true },
      {
        ...s3.hooks,
        playOne: (async (c: unknown, p: number, opts: PlayInitialOptions) => {
          seen3 = Object.keys(opts as object).sort()
          hold3 = (opts as { horizontalHoldMs?: unknown }).horizontalHoldMs
          accept3 = (opts as { acceptObservedMulticell?: unknown }).acceptObservedMulticell
          return s3.hooks.playOne!(c, p, opts)
        }) as never,
      },
    )
    expect(seen3).toEqual(['acceptObservedMulticell', 'horizontalHoldMs', 'readBoard'])
    expect(hold3).toBe(100)
    expect(accept3).toBe(true)
  })

  test('accept without hold, or invalid accept, fails closed before reads', async () => {
    for (const opts of [
      { cycles: 1, acceptObservedMulticell: true },
      { cycles: 1, horizontalHoldMs: 100, acceptObservedMulticell: false },
      { cycles: 1, horizontalHoldMs: 100, acceptObservedMulticell: 1 },
      { cycles: 1, horizontalHoldMs: 100, acceptObservedMulticell: 'true' },
      { cycles: 1, horizontalHoldMs: 100, acceptObservedMulticell: 0 },
    ] as never[]) {
      const s = simulation(() => good())
      let caught: unknown
      try {
        await runMatchBoundInitialBot(cdp, port, opts, s.hooks)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(TypeError)
      expect(String(caught)).not.toContain(token)
      expect(s.reads).toBe(0)
      expect(s.actions).toBe(0)
    }
    // Getters, setters, inherited, proxies fail closed without invocation.
    let getterCalls = 0
    const sneaky: unknown[] = [
      (() => {
        const o = { cycles: 1, horizontalHoldMs: 100 } as Record<string, unknown>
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
        cycles: 1,
        horizontalHoldMs: 100,
      }),
      new Proxy(
        { cycles: 1, horizontalHoldMs: 100, acceptObservedMulticell: true },
        {
          get(target, prop, receiver) {
            if (prop === 'acceptObservedMulticell') throw new Error('trap')
            return Reflect.get(target, prop, receiver)
          },
        },
      ),
    ]
    for (const opts of sneaky) {
      const s = simulation(() => good())
      let caught: unknown
      try {
        await runMatchBoundInitialBot(cdp, port, opts as never, s.hooks)
      } catch (error) {
        caught = error
      }
      expect(caught).toBeInstanceOf(TypeError)
      expect(s.reads).toBe(0)
      expect(s.actions).toBe(0)
    }
    expect(getterCalls).toBe(0)
  })

  test('accept works with diagnostics: detail still reported once, loop unchanged', async () => {
    const seen: unknown[] = []
    const result = await runMatchBoundInitialBot(
      cdp,
      port,
      {
        cycles: 1,
        horizontalHoldMs: 50,
        acceptObservedMulticell: true,
        onAbortDetail: ((d: unknown) => void seen.push(d)) as never,
      },
      {
        playOne: (async (_c: unknown, _p: number, opts: PlayInitialOptions) => {
          expect(Object.keys(opts as object).sort()).toEqual([
            'acceptObservedMulticell',
            'horizontalHoldMs',
            'readBoard',
          ])
          return { outcome: 'aborted', reason: 'unexpected-x' }
        }) as never,
        delay: async () => {},
        now: () => 0,
      },
    )
    expect(result).toEqual({ placed: 0, attempts: 1, reason: 'aborted' })
    expect(seen).toEqual(['unexpected-x'])
    expect(JSON.stringify(result)).not.toContain(token)
  })
})
