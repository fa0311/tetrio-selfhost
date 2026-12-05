/**
 * board-bot-post-clear.test.ts — opt-in `--estimate-line-clears` for `bot-board` only.
 *
 * Provisional scope (synthetic unit only, no physical game claim): the pure
 * model is a provisional vertical-drop of the seven observed initial r0 shapes
 * (`j/l/s/i/t/o/z`, `r=0` only) with simultaneous row removal (every
 * all-occupied row removed at once, order preserved, fresh empty rows
 * prepended, single pass, no cascade), then holes/height-sum/bumpiness ranking.
 * No rotation/hold/reachability/game physics/scoring/garbage, no reliability or
 * official claim. Real keyboard inputs may still be sent by the bot, so the
 * explicit flag is required for any post-clear estimate use. Read-only
 * diagnostic `observe-board --estimate-line-clears` shares the name; this
 * command actually drives guarded one-piece input when enabled.
 *
 * Tests use fake/injected dependencies and loopback mocks only (no browser, no
 * network except `Bun.serve` on `127.0.0.1`): fake CDP objects, injected
 * `connect`/`runMatch`/`tokenReader`/`playOne`, virtual time, and one
 * loopback WebSocket CDP mock. The crafted divergence board mirrors
 * `bot-post-clear-planner.test.ts` (`t` r0, row 38 full `o`, row 39
 * `o o o null null o o o o o`, plus isolated blocks): the old planner picks
 * target 2 while the post-clear estimator picks target 1 by design.
 */

import { describe, expect, spyOn, test } from 'bun:test'
import { BOT_BOARD_COLS, BOT_BOARD_ROWS } from '@tetrio-selfhost/board-planner/bot-board'
import { BOARD_BOT_HELP, parseBoardBotArgs, runBoardBot } from './board-bot-cli'
import { planEstimatedPostClearPiece } from '@tetrio-selfhost/board-planner/bot-post-clear-planner'
import { planObservedInitialPiece } from '@tetrio-selfhost/board-planner/bot-piece-planner'
import { runMatchBoundInitialBot } from './match-bound-bot'
import { runBrowserTools as main } from './index'

function emptyBoard(): (string | null)[][] {
  return Array.from({ length: BOT_BOARD_ROWS }, () =>
    Array<string | null>(BOT_BOARD_COLS).fill(null),
  )
}

function divergenceBoard(): (string | null)[][] {
  const board = emptyBoard()
  board[38] = Array<string | null>(10).fill('o')
  board[39] = ['o', 'o', 'o', null, null, 'o', 'o', 'o', 'o', 'o']
  board[14]![4] = 'o'
  board[22]![7] = 'o'
  return board
}

function snapshotAt(type: string, x: number, board?: (string | null)[][], piecesPlaced = 0) {
  return {
    board: board ?? emptyBoard(),
    falling: { type, r: 0, x, y: 26, hy: 26 },
    piecesPlaced,
  }
}

function makeFakeProcess() {
  const listeners = new Set<() => void>()
  let onCalls = 0
  let offCalls = 0
  let lastOn: (() => void) | undefined
  return {
    get onCalls() {
      return onCalls
    },
    get offCalls() {
      return offCalls
    },
    get listeners() {
      return listeners
    },
    get lastOn() {
      return lastOn
    },
    on: (_event: 'SIGINT', listener: () => void) => {
      onCalls++
      lastOn = listener
      listeners.add(listener)
    },
    off: (_event: 'SIGINT', listener: () => void) => {
      offCalls++
      listeners.delete(listener)
    },
  }
}

function baseArgs(): string[] {
  return ['--debug-port', '9222', '--target-id', 'ABC', '--server-port', '3000', '--cycles', '2']
}

describe('bot-board --estimate-line-clears parsing (reject before socket)', () => {
  test('accepted once in any position, default shape unchanged without flag', () => {
    expect(parseBoardBotArgs([...baseArgs()])).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
    })
    expect(parseBoardBotArgs([...baseArgs(), '--estimate-line-clears'])).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      estimateLineClears: true,
    })
    expect(parseBoardBotArgs(['--estimate-line-clears', ...baseArgs()])).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      estimateLineClears: true,
    })
    // Combines with existing opt-ins without changing their values.
    expect(
      parseBoardBotArgs([...baseArgs(), '--horizontal-hold-ms', '100', '--estimate-line-clears']),
    ).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      horizontalHoldMs: 100,
      estimateLineClears: true,
    })
    expect(
      parseBoardBotArgs([
        ...baseArgs(),
        '--diagnostics',
        '--horizontal-hold-ms',
        '50',
        '--accept-observed-multicell',
        '--estimate-line-clears',
      ]),
    ).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      diagnostics: true,
      horizontalHoldMs: 50,
      acceptObservedMulticell: true,
      estimateLineClears: true,
    })
    expect(
      parseBoardBotArgs([...baseArgs(), '--join-room', 'ABCD', '--estimate-line-clears']),
    ).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      joinRoom: 'ABCD',
      joinWaitMs: 60000,
      estimateLineClears: true,
    })
  })

  test('duplicate or valued flag rejected before any socket', () => {
    for (const bad of [
      [...baseArgs(), '--estimate-line-clears', '--estimate-line-clears'],
      ['--estimate-line-clears', '--estimate-line-clears', ...baseArgs()],
      [...baseArgs(), '--estimate-line-clears', 'foo'],
      ['--estimate-line-clears', 'foo', ...baseArgs()],
      [...baseArgs(), '--estimate-line-clears=true'],
      [...baseArgs(), '--estimate-line-clears', '--estimate-line-clears=true'],
    ]) {
      expect(() => parseBoardBotArgs(bad)).toThrow()
    }
    // Two distinct standalone flags together remain valid (not a value).
    expect(parseBoardBotArgs([...baseArgs(), '--estimate-line-clears', '--diagnostics'])).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      diagnostics: true,
      estimateLineClears: true,
    })
    // Unknown flags still rejected; existing hold/multicell rules unchanged.
    expect(() => parseBoardBotArgs([...baseArgs(), '--unknown-flag', '1'])).toThrow()
    expect(() => parseBoardBotArgs([...baseArgs(), '--accept-observed-multicell'])).toThrow(
      'invalid arguments',
    )
  })

  test('main rejects bad estimate flag before any socket', async () => {
    const err = spyOn(console, 'error').mockImplementation(() => {})
    const WS = globalThis.WebSocket
    let sockets = 0
    // @ts-expect-error test double
    globalThis.WebSocket = class {
      constructor(..._args: unknown[]) {
        sockets++
        throw new Error('socket must not be used for invalid args')
      }
    }
    try {
      await expect(
        main(['bot-board', ...baseArgs(), '--estimate-line-clears', '--estimate-line-clears']),
      ).rejects.toThrow()
      await expect(
        main(['bot-board', ...baseArgs(), '--estimate-line-clears', 'foo']),
      ).rejects.toThrow()
      await expect(
        main(['bot-board', ...baseArgs(), '--estimate-line-clears=true']),
      ).rejects.toThrow()
      expect(sockets).toBe(0)
    } finally {
      globalThis.WebSocket = WS
      err.mockRestore()
    }
  })
})

describe('bot-board estimate programmatic validation (own data, before connect)', () => {
  test('unsafe bool types rejected before connect or listener', async () => {
    for (const bad of [false, 0, 1, 'true', '', null, {}, [], 42, Number.NaN] as unknown[]) {
      let connects = 0
      const fake = makeFakeProcess()
      await expect(
        runBoardBot(
          {
            debugPort: 9222,
            targetId: 'ABC',
            serverPort: 3000,
            cycles: 2,
            intervalMs: 500,
            estimateLineClears: bad as never,
          },
          {
            connect: (async () => {
              connects++
              throw new Error('socket must not be used')
            }) as never,
            runMatch: (async () => {
              throw new Error('run must not be used')
            }) as never,
            log: () => {},
            error: () => {},
            processLike: fake,
          },
        ),
      ).rejects.toThrow()
      expect(connects).toBe(0)
      expect(fake.onCalls).toBe(0)
      expect(fake.offCalls).toBe(0)
    }
  })

  test('getter/setter/inherited/proxy estimate rejected without invocation', async () => {
    let getterCalls = 0
    const sneaky: unknown[] = [
      (() => {
        const o = {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
        } as Record<string, unknown>
        Object.defineProperty(o, 'estimateLineClears', {
          get() {
            getterCalls += 1
            return true
          },
          enumerable: true,
          configurable: true,
        })
        return o
      })(),
      (() => {
        const o = {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
          estimateLineClears: false,
        } as Record<string, unknown>
        Object.defineProperty(o, 'estimateLineClears', {
          set(_v: unknown) {},
          enumerable: true,
          configurable: true,
        })
        return o
      })(),
      Object.assign(Object.create({ estimateLineClears: true }), {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 1,
        intervalMs: 500,
      }),
      new Proxy(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
          estimateLineClears: true,
        },
        {
          getOwnPropertyDescriptor(target, prop) {
            if (prop === 'estimateLineClears') throw new Error('proxy trap')
            return Reflect.getOwnPropertyDescriptor(target, prop)
          },
        },
      ),
    ]
    for (const opts of sneaky) {
      let connects = 0
      const fake = makeFakeProcess()
      await expect(
        runBoardBot(opts as never, {
          connect: (async () => {
            connects++
            throw new Error('socket must not be used')
          }) as never,
          runMatch: (async () => {
            throw new Error('run must not be used')
          }) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        }),
      ).rejects.toThrow()
      expect(connects).toBe(0)
      expect(fake.onCalls).toBe(0)
    }
    expect(getterCalls).toBe(0)
  })

  test('snapshot immutable before first await: race mutation cannot flip planner', async () => {
    const seen: unknown[] = []
    const callerOptions = {
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 1,
      intervalMs: 500,
      estimateLineClears: true as const,
    }
    const fake = makeFakeProcess()
    await runBoardBot(callerOptions, {
      connect: (async () => {
        // Race: mutate the caller object while the connection is in flight.
        // The frozen snapshot taken before the first await must win.
        try {
          delete (callerOptions as Record<string, unknown>)['estimateLineClears']
        } catch {
          // Ignore: the point is the snapshot already happened.
        }
        return { close: () => {} }
      }) as never,
      runMatch: (async (_cdp: unknown, _port: unknown, opts: unknown) => {
        seen.push(opts)
        return { placed: 1, attempts: 1, reason: 'completed' }
      }) as never,
      log: () => {},
      error: () => {},
      processLike: fake,
    })
    expect(seen).toHaveLength(1)
    expect((seen[0] as Record<string, unknown>)['estimateLineClears']).toBe(true)
  })
})

describe('bot-board estimate threading (default shape unchanged)', () => {
  test('default omits estimate key; explicit adds only estimateLineClears:true', async () => {
    for (const withFlag of [false, true]) {
      let seen: unknown
      const fake = makeFakeProcess()
      const opts = withFlag
        ? {
            debugPort: 9222,
            targetId: 'ABC',
            serverPort: 3000,
            cycles: 2,
            intervalMs: 500,
            estimateLineClears: true as const,
          }
        : { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 500 }
      await runBoardBot(opts, {
        connect: (async () => ({ close: () => {} })) as never,
        runMatch: (async (_cdp: unknown, port: unknown, o: unknown) => {
          seen = o
          expect(port).toBe(3000)
          return { placed: 2, attempts: 2, reason: 'completed' }
        }) as never,
        log: () => {},
        error: () => {},
        processLike: fake,
      })
      const keys = Object.keys(seen as object).sort()
      if (withFlag) {
        expect(keys).toEqual(['cycles', 'delayMs', 'estimateLineClears', 'signal'])
        expect((seen as Record<string, unknown>)['estimateLineClears']).toBe(true)
      } else {
        expect(keys).toEqual(['cycles', 'delayMs', 'signal'])
        expect('estimateLineClears' in (seen as object)).toBe(false)
      }
    }
  })

  test('existing hold/multicell keys unchanged with estimate', async () => {
    let seen: unknown
    await runBoardBot(
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 1,
        intervalMs: 500,
        horizontalHoldMs: 100,
        acceptObservedMulticell: true,
        estimateLineClears: true,
      },
      {
        connect: (async () => ({ close: () => {} })) as never,
        runMatch: (async (_c: unknown, _p: unknown, o: unknown) => {
          seen = o
          return { placed: 0, attempts: 1, reason: 'aborted' }
        }) as never,
        log: () => {},
        error: () => {
          // Swallow the static aborted error log.
        },
        processLike: makeFakeProcess(),
      },
    ).catch(() => {})
    const record = seen as Record<string, unknown>
    expect(record['horizontalHoldMs']).toBe(100)
    expect(record['acceptObservedMulticell']).toBe(true)
    expect(record['estimateLineClears']).toBe(true)
  })

  test('sanitized output stays exactly {placed,attempts,reason} with estimate', async () => {
    const logged: string[] = []
    await runBoardBot(
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 1,
        intervalMs: 500,
        estimateLineClears: true,
      },
      {
        connect: (async () => ({ close: () => {} })) as never,
        runMatch: (async () => ({
          placed: 1,
          attempts: 1,
          reason: 'completed',
          board: [[['SECRET-BOARD-LEAK']]],
          token: 'SECRET-TOKEN-LEAK',
        })) as never,
        log: (m: string) => logged.push(m),
        error: () => {},
        processLike: makeFakeProcess(),
      },
    )
    expect(logged).toHaveLength(1)
    expect(JSON.parse(logged[0]!)).toEqual({ placed: 1, attempts: 1, reason: 'completed' })
    expect(Object.keys(JSON.parse(logged[0]!)).sort()).toEqual(['attempts', 'placed', 'reason'])
    for (const text of logged) {
      expect(text).not.toContain('SECRET')
      expect(text).not.toContain('"board"')
      expect(text).not.toContain('127.0.0.1')
    }
  })
})

describe('match-bound estimate selection (own data, before reads)', () => {
  const token = '0123456789abcdef0123456789abcdef'
  const cdp = { send: async () => ({}) }
  const port = 3000

  function simGood() {
    let reads = 0
    return {
      hooks: {
        tokenReader: (async () => {
          reads++
          return {
            snapshot: snapshotAt('t', 4),
            token,
          }
        }) as never,
        delay: async () => {},
        now: () => 0,
      },
      get reads() {
        return reads
      },
    }
  }

  test('bad estimate values and traps fail closed before reads', async () => {
    for (const bad of [false, 0, 1, 'true', null, {}, []] as unknown[]) {
      const s = simGood()
      await expect(
        runMatchBoundInitialBot(
          cdp,
          port,
          { cycles: 1, estimateLineClears: bad as never },
          s.hooks,
        ),
      ).rejects.toThrow()
      expect(s.reads).toBe(0)
    }
    let getterCalls = 0
    const sneaky: unknown[] = [
      (() => {
        const o = { cycles: 1 } as Record<string, unknown>
        Object.defineProperty(o, 'estimateLineClears', {
          get() {
            getterCalls += 1
            return true
          },
          enumerable: true,
          configurable: true,
        })
        return o
      })(),
      Object.assign(Object.create({ estimateLineClears: true }), { cycles: 1 }),
      new Proxy(
        { cycles: 1, estimateLineClears: true },
        {
          get(target, prop, receiver) {
            if (prop === 'estimateLineClears') throw new Error('trap')
            return Reflect.get(target, prop, receiver)
          },
        },
      ),
    ]
    for (const opts of sneaky) {
      const s = simGood()
      await expect(runMatchBoundInitialBot(cdp, port, opts as never, s.hooks)).rejects.toThrow()
      expect(s.reads).toBe(0)
    }
    expect(getterCalls).toBe(0)
  })

  test('default omits planInitial; explicit threads post-clear planner (not bypassed)', async () => {
    // Default: old injected planner still works, no planInitial key.
    {
      let seen: string[] = []
      const s = simGood()
      const result = await runMatchBoundInitialBot(
        cdp,
        port,
        { cycles: 1 },
        {
          ...s.hooks,
          playOne: (async (_c: unknown, _p: number, opts: Record<string, unknown>) => {
            seen = Object.keys(opts as object).sort()
            return { outcome: 'placed' }
          }) as never,
        },
      )
      expect(result.reason).toBe('completed')
      expect(seen).toEqual(['readBoard'])
    }
    // Explicit: injected playOne observes the post-clear planner reference.
    {
      let seen: string[] = []
      let captured: unknown
      const s = simGood()
      const result = await runMatchBoundInitialBot(
        cdp,
        port,
        { cycles: 1, estimateLineClears: true },
        {
          ...s.hooks,
          playOne: (async (_c: unknown, _p: number, opts: Record<string, unknown>) => {
            seen = Object.keys(opts as object).sort()
            captured = (opts as Record<string, unknown>)['planInitial']
            return { outcome: 'placed' }
          }) as never,
        },
      )
      expect(result.reason).toBe('completed')
      expect(seen).toEqual(['planInitial', 'readBoard'])
      expect(captured).toBe(planEstimatedPostClearPiece)
    }
  })

  test('race mutation across awaits cannot flip planner', async () => {
    let captured: unknown
    const options = { cycles: 1, estimateLineClears: true as const } as Record<string, unknown>
    const s = simGood()
    const tokenReader = async () => {
      try {
        delete options['estimateLineClears']
      } catch {
        // Ignore: snapshot already happened before this await.
      }
      return { snapshot: snapshotAt('t', 4), token }
    }
    const result = await runMatchBoundInitialBot(cdp, port, options as never, {
      ...s.hooks,
      tokenReader: tokenReader as never,
      playOne: (async (_c: unknown, _p: number, opts: Record<string, unknown>) => {
        captured = (opts as Record<string, unknown>)['planInitial']
        return { outcome: 'placed' }
      }) as never,
    })
    expect(result.reason).toBe('completed')
    expect(captured).toBe(planEstimatedPostClearPiece)
  })
})

describe('divergence board: old picks 2, post-clear picks 1', () => {
  test('planner sanity on crafted board (t r0 x4)', () => {
    const board = divergenceBoard()
    const input = snapshotAt(
      't',
      4,
      board.map((r) => [...r]),
      0,
    )
    const oldPlan = planObservedInitialPiece(structuredClone(input))!
    expect(oldPlan).toBeDefined()
    expect(oldPlan.targetX).toBe(2)
    expect(oldPlan.projectedLandingBottomRow).toBe(37)
    expect(oldPlan.projectedFullRows).toBe(1)
    const plan = planEstimatedPostClearPiece(structuredClone(input))!
    expect(plan).toBeDefined()
    expect(plan.pieceType).toBe('t')
    expect(plan.targetX).toBe(1)
    expect(plan.horizontalDelta).toBe(-3)
    expect(plan.projectedLandingBottomRow).toBe(37)
    expect(plan.estimatedPreClearFullRows).toBe(1)
    expect(plan.estimatedPostClearHoles).toBe(39)
    expect(plan.estimatedPostClearHeightSum).toBe(53)
    expect(plan.estimatedPostClearBumpiness).toBe(85)
  })

  test('match-bound with real executor drives to 2 by default, 1 with flag', async () => {
    async function drive(withFlag: boolean): Promise<{ moves: number; targetX: number }> {
      let fakeX = 4
      let placedCount = 0
      const board = divergenceBoard()
      const token = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
      const cdp = {
        send: async (method: string, params?: Record<string, unknown>) => {
          if (method !== 'Input.dispatchKeyEvent') return {}
          const p = params as Record<string, unknown>
          if (p['type'] === 'keyDown') {
            if (p['code'] === 'ArrowRight') fakeX += 1
            else if (p['code'] === 'ArrowLeft') fakeX -= 1
            else if (p['code'] === 'Space') placedCount += 1
          }
          return {}
        },
      }
      let now = 1000
      const tokenReader = async () => ({
        snapshot: {
          board: board.map((r) => [...r]),
          falling: { type: placedCount > 0 ? 'j' : 't', r: 0, x: fakeX, y: 26, hy: 26 },
          piecesPlaced: placedCount,
        },
        token,
      })
      let observed: { moves: number; targetX: number } | undefined
      // Capture the terminal placed result via a wrapping playOne is not needed:
      // the real playOne returns moves/targetX; run the loop for one cycle and
      // read the placed outcome through a second harness that records it.
      // Instead drive one real piece directly through match-bound and infer the
      // target from the final fakeX after placement.
      const result = await runMatchBoundInitialBot(
        cdp,
        3000,
        withFlag ? { cycles: 1, estimateLineClears: true } : { cycles: 1 },
        {
          tokenReader: tokenReader as never,
          delay: async (ms: number) => {
            now += ms
          },
          now: () => now,
        },
      )
      expect(result.reason).toBe('completed')
      expect(result.placed).toBe(1)
      observed = { moves: Math.abs(fakeX - 4), targetX: fakeX }
      return observed
    }
    const oldDrive = await drive(false)
    expect(oldDrive.targetX).toBe(2)
    expect(oldDrive.moves).toBe(2)
    const newDrive = await drive(true)
    expect(newDrive.targetX).toBe(1)
    expect(newDrive.moves).toBe(3)
  })

  test('full board with flag yields no input (no-plan fails closed)', async () => {
    const full = Array.from({ length: 40 }, () => Array<string | null>(10).fill('q'))
    let inputs = 0
    const cdp = {
      send: async (method: string) => {
        if (method === 'Input.dispatchKeyEvent') inputs++
        return {}
      },
    }
    const token = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'
    const result = await runMatchBoundInitialBot(
      cdp,
      3000,
      { cycles: 1, estimateLineClears: true },
      {
        tokenReader: (async () => ({
          snapshot: snapshotAt(
            't',
            4,
            full.map((r) => [...r]),
          ),
          token,
        })) as never,
        delay: async () => {},
        now: () => 0,
      },
    )
    expect(result.reason).toBe('error')
    expect(inputs).toBe(0)
  })

  test('invalid post-clear result sends no input (mismatch fails closed)', async () => {
    // A forged post-clear-shaped plan with the wrong target still fails closed
    // through the existing guarded executor: zero keys, static rejection.
    const { playOneObservedInitial } = await import('./bot-play-l')
    let inputs = 0
    const cdp = {
      send: async (method: string) => {
        if (method === 'Input.dispatchKeyEvent') inputs++
        return {}
      },
    }
    const board = divergenceBoard()
    const reader = async () =>
      snapshotAt(
        't',
        4,
        board.map((r) => [...r]),
      ) as never
    let thrown: unknown
    try {
      await playOneObservedInitial(cdp, 3000, {
        readBoard: reader,
        planInitial: (() => ({ pieceType: 'j', targetX: 1, horizontalDelta: -3 })) as never,
        now: () => 1000,
        delay: async () => {},
      })
    } catch (error) {
      thrown = error
    }
    expect((thrown as { reason?: unknown }).reason).toBe('invalid-plan')
    expect(inputs).toBe(0)
  })
})

describe('estimate guards, one-shot stop, no raw board in logs', () => {
  const token = 'cccccccccccccccccccccccccccccccc'
  const other = 'dddddddddddddddddddddddddddddddd'

  function sim(source: (n: number) => unknown) {
    let reads = 0
    let actions = 0
    let clock = 0
    const keys: number[] = []
    return {
      hooks: {
        tokenReader: (async () => source(++reads)) as never,
        playOne: (async (c: unknown, p: number, opts: Record<string, unknown>) => {
          actions++
          const read = () =>
            (opts['readBoard'] as (a: unknown, b: number) => Promise<unknown>)(c, p)
          if (!(await read())) return { outcome: 'aborted' }
          keys.push(actions)
          return { outcome: 'placed' }
        }) as never,
        delay: (async (ms: number) => {
          clock += ms
        }) as never,
        now: (() => clock) as never,
      },
      keys,
      get reads() {
        return reads
      },
      get actions() {
        return actions
      },
    }
  }

  test('token change between pieces stops with flag, existing guard preserved', async () => {
    const good = (t = token) => ({ snapshot: snapshotAt('t', 4), token: t })
    const s = sim((n) => good(n <= 1 ? token : other))
    const result = await runMatchBoundInitialBot(
      { send: async () => ({}) },
      3000,
      { cycles: 3, estimateLineClears: true },
      s.hooks as never,
    )
    expect(result.reason).toBe('aborted')
    expect(s.keys).toEqual([1])
    expect(s.reads).toBe(2)
  })

  test('unconfirmed never repeats with flag (one-shot)', async () => {
    const good = () => ({ snapshot: snapshotAt('t', 4), token })
    let actions = 0
    const result = await runMatchBoundInitialBot(
      { send: async () => ({}) },
      3000,
      { cycles: 3, estimateLineClears: true },
      {
        tokenReader: (async () => good()) as never,
        playOne: (async () => {
          actions++
          return { outcome: 'sent-unconfirmed' }
        }) as never,
        delay: async () => {},
        now: () => 0,
      },
    )
    expect(result).toEqual({ placed: 0, attempts: 1, reason: 'unconfirmed' })
    expect(actions).toBe(1)
  })

  test('no raw board in loop output with flag', async () => {
    const logged: string[] = []
    const loggedErr: string[] = []
    await runBoardBot(
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 1,
        intervalMs: 500,
        estimateLineClears: true,
      },
      {
        connect: (async () => ({ close: () => {} })) as never,
        runMatch: (async () => ({
          placed: 1,
          attempts: 1,
          reason: 'completed',
          board: divergenceBoard(),
          token,
        })) as never,
        log: (m: string) => logged.push(m),
        error: (m: string) => loggedErr.push(m),
        processLike: makeFakeProcess(),
      },
    )
    expect(logged).toHaveLength(1)
    expect(JSON.parse(logged[0]!)).toEqual({ placed: 1, attempts: 1, reason: 'completed' })
    for (const text of [...logged, ...loggedErr]) {
      expect(text).not.toContain('"board"')
      expect(text).not.toContain(token)
      expect(text).not.toContain('ABC')
      expect(text).not.toContain('127.0.0.1')
    }
  })

  test('loopback fake CDP with flag completes without leak or raw board', async () => {
    const loopToken = '0123456789abcdef0123456789abcdef'
    let fakeX = 4
    let placedCount = 0
    const board = emptyBoard()
    let peer: import('bun').ServerWebSocket<unknown> | undefined
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, s) {
        return s.upgrade(req) ? undefined : new Response('upgrade required', { status: 426 })
      },
      websocket: {
        open(ws) {
          peer = ws
        },
        message(ws, message) {
          const request = JSON.parse(String(message)) as {
            id: number
            method: string
            params?: Record<string, unknown>
          }
          if (request.method === 'Runtime.evaluate') {
            const snapshot = {
              board: board.map((r) => [...r]),
              falling: { type: 't', r: 0, x: fakeX, y: 20, hy: 20 },
              piecesPlaced: placedCount,
            }
            ws.send(
              JSON.stringify({
                id: request.id,
                result: { result: { type: 'object', value: { snapshot, token: loopToken } } },
              }),
            )
          } else {
            const params = (request.params ?? {}) as Record<string, unknown>
            if (params['type'] === 'keyDown') {
              if (params['code'] === 'ArrowRight') fakeX += 1
              else if (params['code'] === 'ArrowLeft') fakeX -= 1
              else if (params['code'] === 'Space') placedCount += 1
            }
            ws.send(JSON.stringify({ id: request.id, result: {} }))
          }
        },
      },
    })
    const logged: string[] = []
    try {
      if (!server.port) throw new Error('mock CDP failed to bind')
      await runBoardBot(
        {
          debugPort: server.port,
          targetId: 'ABCDEF',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 250,
          estimateLineClears: true,
        },
        {
          log: (m: string) => logged.push(m),
          error: () => {},
          processLike: makeFakeProcess(),
        },
      )
      expect(logged).toHaveLength(1)
      expect(JSON.parse(logged[0]!)).toEqual({ placed: 1, attempts: 1, reason: 'completed' })
      expect(logged[0]).not.toContain(loopToken)
      expect(logged[0]).not.toContain('ABCDEF')
      expect(logged[0]).not.toContain('"board"')
      expect(placedCount).toBe(1)
    } finally {
      peer?.close()
      server.stop(true)
    }
  })
})

describe('bot-board estimate help documents provisional model', () => {
  test('help mentions flag, vertical drop, simultaneous clears, no-physics, real inputs', async () => {
    expect(BOARD_BOT_HELP).toContain('--estimate-line-clears')
    expect(BOARD_BOT_HELP).toMatch(/planEstimatedPostClearPiece/)
    expect(BOARD_BOT_HELP).toMatch(/vertical-drop/i)
    expect(BOARD_BOT_HELP).toMatch(/simultaneous/i)
    expect(BOARD_BOT_HELP).toMatch(/no rotation/i)
    expect(BOARD_BOT_HELP).toMatch(/no.*physics|physics/i)
    expect(BOARD_BOT_HELP).toMatch(/no.*scoring|scoring/i)
    expect(BOARD_BOT_HELP).toMatch(/garbage/i)
    expect(BOARD_BOT_HELP).toMatch(/no reliability|no official/i)
    expect(BOARD_BOT_HELP).toMatch(/ACTUALLY SENDS|real keyboard inputs may still be sent/i)
    // Default behavior preserved: diagnostics/hold sections still present.
    expect(BOARD_BOT_HELP).toContain('--horizontal-hold-ms')
    expect(BOARD_BOT_HELP).toContain('--accept-observed-multicell')
    expect(BOARD_BOT_HELP).toContain('--diagnostics')
  })
})
