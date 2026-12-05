import { describe, expect, spyOn, test } from 'bun:test'
import { runBrowserTools as main } from './index'
import { PLAY_INITIAL_HELP } from './play-initial-cli'
import { OBSERVE_BOARD_HELP, parseObserveBoardArgs, runObserveBoard } from './observe-board'
import { planObservedL } from '@tetrio-selfhost/board-planner/bot-l-planner'
import { planObservedInitialPiece } from '@tetrio-selfhost/board-planner/bot-piece-planner'
import { planEstimatedPostClearPiece } from '@tetrio-selfhost/board-planner/bot-post-clear-planner'

function emptyBoard(): unknown[][] {
  return Array.from({ length: 40 }, () => Array.from({ length: 10 }, () => null as unknown))
}

function lSnapshot() {
  const board = emptyBoard()
  board[38]![5] = 'l'
  board[39]![3] = 'l'
  board[39]![4] = 'l'
  board[39]![5] = 'l'
  return {
    board,
    falling: { type: 't', r: 0, x: 4, y: 24.5, hy: 25 },
    piecesPlaced: 1,
  }
}

describe('observe-board args (reject before socket)', () => {
  test('rejects duplicates, missing, unsafe ports, and bad ids', async () => {
    expect(() =>
      parseObserveBoardArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--server-port',
        '3000',
      ]),
    ).toThrow()
    expect(() => parseObserveBoardArgs(['--debug-port', '9222'])).toThrow(
      'required argument missing',
    )
    expect(() => parseObserveBoardArgs([])).toThrow()
    for (const bad of ['0', '99999', '65536', '-1', '1.5', 'abc', '01', '']) {
      expect(() =>
        parseObserveBoardArgs(['--debug-port', bad, '--target-id', 'ABC', '--server-port', '3000']),
      ).toThrow()
    }
    for (const bad of ['0', '99999', 'notaport']) {
      expect(() =>
        parseObserveBoardArgs(['--debug-port', '9222', '--target-id', 'ABC', '--server-port', bad]),
      ).toThrow()
    }
    for (const bad of ['', 'x'.repeat(129), 'has space', 'semi;colon', 'slash/x']) {
      expect(() =>
        parseObserveBoardArgs([
          '--debug-port',
          '9222',
          '--target-id',
          bad,
          '--server-port',
          '3000',
        ]),
      ).toThrow()
    }
    expect(() =>
      parseObserveBoardArgs(['--unknown-flag', '1', '--target-id', 'A', '--server-port', '1']),
    ).toThrow()
  })

  test('leaks no identifiers in diagnostics', async () => {
    const secret = 'SECRETABC123'
    const cases: string[][] = [
      ['--debug-port', 'notaport', '--target-id', secret, '--server-port', '3000'],
      ['--debug-port', '9222', '--target-id', secret, '--server-port', '99999'],
      ['--debug-port', '9222', '--target-id', 'bad id!', '--server-port', '3000'],
    ]
    for (const args of cases) {
      try {
        parseObserveBoardArgs(args)
        expect.unreachable()
      } catch (error) {
        expect(String(error instanceof Error ? error.message : error)).not.toContain(secret)
      }
    }
  })

  test('main rejects invalid observe-board args before any socket', async () => {
    // No mock CDP is started: any socket attempt would fail. Validation must
    // throw first without network. Use an unroutable debug port + secret id.
    const secret = 'SECRETXYZ999'
    const err = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(
        main([
          'observe-board',
          '--debug-port',
          'notaport',
          '--target-id',
          secret,
          '--server-port',
          '3000',
        ]),
      ).rejects.toThrow()
      await expect(
        main([
          'observe-board',
          '--debug-port',
          '9222',
          '--target-id',
          secret,
          '--server-port',
          '99999',
        ]),
      ).rejects.toThrow()
      await expect(main(['observe-board', '--debug-port', '9222'])).rejects.toThrow()
      await expect(
        main([
          'observe-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--server-port',
          '3000',
        ]),
      ).rejects.toThrow()
    } finally {
      err.mockRestore()
    }
  })

  test('observe-board --help prints without socket and explains constraints', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        async () => {
          throw new Error('network must not be used for --help')
        },
        { preconnect: fetch.preconnect },
      ),
    )
    const log = spyOn(console, 'log').mockImplementation(() => {})
    // Guard WebSocket construction too: --help must not open any socket.
    const WS = globalThis.WebSocket
    let sockets = 0
    // @ts-expect-error test double
    globalThis.WebSocket = class {
      constructor(..._args: unknown[]) {
        sockets++
        throw new Error('socket must not be used for --help')
      }
    }
    try {
      await main(['observe-board', '--help'])
      const help = log.mock.calls.map((a) => String(a[0])).join('\n')
      expect(help).toContain('--debug-port')
      expect(help).toContain('--target-id')
      expect(help).toContain('--server-port')
      expect(help).toMatch(/experimental/i)
      expect(help).toMatch(/manually/i)
      expect(help).toMatch(/read-only/i)
      expect(help).toMatch(/disposable/i)
      expect(help).toMatch(/isolated/i)
      expect(help).toMatch(/no autonomous bot/i)
      expect(help).toMatch(/scoring/i)
      expect(help).toMatch(/official/i)
      expect(fetchSpy.mock.calls.length).toBe(0)
      expect(sockets).toBe(0)
      expect(OBSERVE_BOARD_HELP).toContain('--debug-port')
    } finally {
      log.mockRestore()
      fetchSpy.mockRestore()
      globalThis.WebSocket = WS
    }
  })
})

describe('observe-board runner (sanitized, one read + close)', () => {
  test('captures all options before connect can mutate them', async () => {
    for (const initial of [false, true]) {
      const options = {
        debugPort: 9222,
        targetId: 'ORIGINAL_SECRET_ID',
        serverPort: 3000,
        planL: !initial,
        planInitial: initial,
        estimateLineClears: initial,
      }
      const snapshot = lSnapshot()
      const seen: unknown[] = []
      const logged: string[] = []
      const errors: string[] = []
      let reads = 0
      let closes = 0
      await runObserveBoard(options, {
        connect: async (args) => {
          expect(args).toEqual({ port: 9222, targetId: 'ORIGINAL_SECRET_ID' })
          await Promise.resolve()
          Object.assign(options, {
            debugPort: 9333,
            targetId: 'MUTATED_SECRET_ID',
            serverPort: 4000,
            planL: initial,
            planInitial: !initial,
            estimateLineClears: false,
          })
          return {
            close: () => {
              closes++
            },
          } as never
        },
        read: async (_cdp, port) => {
          reads++
          expect(port).toBe(3000)
          return snapshot as never
        },
        plan: ((s: unknown) => {
          seen.push(s)
          return undefined
        }) as never,
        planInitial: ((s: unknown) => {
          seen.push(s)
          return undefined
        }) as never,
        estimateAfterClear: ((s: unknown) => {
          seen.push(s)
          return undefined
        }) as never,
        log: (message) => logged.push(message),
        error: (message) => errors.push(message),
      })
      expect(reads).toBe(1)
      expect(closes).toBe(1)
      expect(seen).toEqual(initial ? [snapshot, snapshot] : [snapshot])
      expect(seen.every((s) => s === snapshot)).toBe(true)
      expect(logged).toHaveLength(1)
      expect(errors).toEqual([])
      const output = JSON.parse(logged[0]!) as Record<string, unknown>
      expect('lPlan' in output).toBe(!initial)
      expect('initialPlan' in output).toBe(initial)
      expect('initialPlanAfterClear' in output).toBe(initial)
      for (const secret of ['ORIGINAL_SECRET_ID', 'MUTATED_SECRET_ID', '"board"', '3000', '4000']) {
        expect(logged[0]).not.toContain(secret)
      }
    }
  })

  test('invalid or throwing option captures reject before connecting without leaks', async () => {
    const secret = 'SENSITIVE_GETTER_ERROR'
    const throwing = {
      debugPort: 9222,
      targetId: 'ABC',
      get serverPort(): number {
        throw new Error(secret)
      },
    }
    const cases: unknown[] = [
      null,
      [],
      { debugPort: 0, targetId: 'ABC', serverPort: 3000 },
      { debugPort: 9222, targetId: 'bad id', serverPort: 3000 },
      { debugPort: 9222, targetId: 'ABC', serverPort: 65536 },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        planInitial: false,
        estimateLineClears: true,
      },
      throwing,
    ]
    for (const options of cases) {
      let connects = 0
      const logs: string[] = []
      await expect(
        runObserveBoard(options as never, {
          connect: (async () => {
            connects++
            throw new Error('unexpected connect')
          }) as never,
          log: (message) => logs.push(message),
          error: (message) => logs.push(message),
        }),
      ).rejects.toThrow('invalid arguments')
      expect(connects).toBe(0)
      expect(logs).toEqual([])
    }
  })

  test('injected transport confirms one read, one close, exact sanitized metrics', async () => {
    const snapshot = lSnapshot()
    let reads = 0
    let closes = 0
    let methods: string[] = []
    const fakeCdp = {
      send: async (method: string) => {
        methods.push(method)
        reads++
        return { result: { type: 'object', value: structuredClone(snapshot) } }
      },
      close: () => {
        closes++
      },
    }
    const logged: string[] = []
    await runObserveBoard(
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000 },
      {
        connect: async () => fakeCdp as never,
        read: async (cdp: any, port: number) => {
          expect(port).toBe(3000)
          const { readObservedBotBoard } = await import('./bot-board-reader')
          return readObservedBotBoard(cdp, port)
        },
        log: (message: string) => logged.push(message),
        error: () => {},
      },
    )
    expect(reads).toBe(1)
    expect(closes).toBe(1)
    expect(methods).toEqual(['Runtime.evaluate'])
    expect(logged).toHaveLength(1)
    const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual(
      ['columnHeights', 'fallingType', 'fullRows', 'holes', 'occupied', 'piecesPlaced'].sort(),
    )
    expect(parsed).toEqual({
      piecesPlaced: 1,
      fallingType: 't',
      occupied: 4,
      fullRows: 0,
      holes: 0,
      columnHeights: [0, 0, 0, 1, 1, 2, 0, 0, 0, 0],
    })
    const text = logged[0]!
    expect(text).not.toContain('"board"')
    expect(text).not.toContain('"targetId"')
    expect(text).not.toContain('target-id')
    expect(text).not.toContain('127.0.0.1')
    expect(text).not.toContain('ws://')
    expect(text).not.toContain('token')
    expect(text).not.toContain('credential')
    expect(methods.some((m) => m.startsWith('Input.'))).toBe(false)
  })

  test('fake loopback CDP confirms one evaluate and close with exact output', async () => {
    const snapshot = lSnapshot()
    const requests: Array<{ id: number; method: string; params: Record<string, unknown> }> = []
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
            params: Record<string, unknown>
          }
          requests.push(request)
          if (request.method === 'Runtime.evaluate') {
            ws.send(
              JSON.stringify({
                id: request.id,
                result: { result: { type: 'object', value: snapshot } },
              }),
            )
          } else {
            ws.send(JSON.stringify({ id: request.id, result: {} }))
          }
        },
      },
    })
    const logged: string[] = []
    try {
      if (!server.port) throw new Error('mock CDP failed to bind')
      await runObserveBoard(
        { debugPort: server.port, targetId: 'ABCDEF', serverPort: 3000 },
        { log: (message: string) => logged.push(message), error: () => {} },
      )
      expect(requests).toHaveLength(1)
      expect(requests[0]!.method).toBe('Runtime.evaluate')
      expect(logged).toHaveLength(1)
      expect(JSON.parse(logged[0]!)).toEqual({
        piecesPlaced: 1,
        fallingType: 't',
        occupied: 4,
        fullRows: 0,
        holes: 0,
        columnHeights: [0, 0, 0, 1, 1, 2, 0, 0, 0, 0],
      })
    } finally {
      peer?.close()
      server.stop(true)
    }
  })

  test('missing snapshot prints generic failure, closes, and throws static error', async () => {
    let closes = 0
    const loggedErr: string[] = []
    const loggedOut: string[] = []
    try {
      await runObserveBoard(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000 },
        {
          connect: async () =>
            ({
              send: async () => ({}),
              close: () => {
                closes++
              },
            }) as never,
          read: async () => undefined,
          log: (message: string) => loggedOut.push(message),
          error: (message: string) => loggedErr.push(message),
        },
      )
      expect.unreachable()
    } catch (error) {
      expect(String(error instanceof Error ? error.message : error)).toBe(
        'observe-board: no board snapshot available',
      )
      // No sensitive data in either channel.
      for (const text of [...loggedErr, ...loggedOut]) {
        expect(text).not.toContain('9222')
        expect(text).not.toContain('ABC')
        expect(text).not.toContain('127.0.0.1')
      }
      expect(loggedErr.join('\n')).toContain('observe-board: no board snapshot available')
      expect(loggedOut).toHaveLength(0)
      expect(closes).toBe(1)
    }
    // Invalid metrics also fail closed the same way.
    let closes2 = 0
    await expect(
      runObserveBoard(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000 },
        {
          connect: async () =>
            ({
              send: async () => ({}),
              close: () => {
                closes2++
              },
            }) as never,
          read: async () => lSnapshot() as never,
          measure: () => undefined,
          log: () => {},
          error: () => {},
        },
      ),
    ).rejects.toThrow('observe-board: no board snapshot available')
    expect(closes2).toBe(1)
  })

  test('module has no import side effects or key/network behavior', async () => {
    const text = await Bun.file(new URL('./observe-board.ts', import.meta.url)).text()
    expect(text).not.toContain('import.meta.main')
    expect(text).not.toContain('process.argv')
    expect(text).not.toMatch(/Input\.dispatchKeyEvent/)
    expect(text).not.toMatch(/Input\.insertText/)
    expect(text).not.toMatch(/new Function\(/)
    expect(text).toContain('arbitrary eval')
    expect(text).toContain('connectLocalCdp')
    expect(text).toContain('readObservedBotBoard')
    expect(text).toContain('measureObservedBoard')
    const root = await Bun.file(new URL('./index.ts', import.meta.url)).text()
    expect(root).toContain('import.meta.main')
    expect(root).toContain('observe-board')
  })
})

describe('observe-board --plan-l (optional read-only L plan)', () => {
  function lFallingSnapshot() {
    return {
      board: emptyBoard(),
      falling: { type: 'l', r: 0, x: 4, y: 24.5, hy: 25 },
      piecesPlaced: 0,
    }
  }

  test('no-flag parsed object and JSON output unchanged', () => {
    expect(
      parseObserveBoardArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
      ]),
    ).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
    })
  })

  test('accepts standalone --plan-l once anywhere, rejects duplicates/values', () => {
    const base = ['--debug-port', '9222', '--target-id', 'ABC', '--server-port', '3000']
    const withFlag = parseObserveBoardArgs([...base, '--plan-l'])
    expect(withFlag).toEqual({ debugPort: 9222, targetId: 'ABC', serverPort: 3000, planL: true })
    expect(parseObserveBoardArgs(['--plan-l', ...base])).toEqual(withFlag)
    expect(
      parseObserveBoardArgs([
        '--debug-port',
        '9222',
        '--plan-l',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
      ]),
    ).toEqual(withFlag)
    expect(() => parseObserveBoardArgs([...base, '--plan-l', '--plan-l'])).toThrow(
      'invalid arguments',
    )
    expect(() => parseObserveBoardArgs(['--plan-l', '--plan-l', ...base])).toThrow(
      'invalid arguments',
    )
    expect(() => parseObserveBoardArgs([...base, '--plan-l', 'foo'])).toThrow()
    expect(() => parseObserveBoardArgs(['--plan-l', 'foo', ...base])).toThrow()
    expect(() => parseObserveBoardArgs([...base, '--plan-l=true'])).toThrow()
  })

  test('main rejects duplicate --plan-l before any socket', async () => {
    const err = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(
        main([
          'observe-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--plan-l',
          '--plan-l',
        ]),
      ).rejects.toThrow()
      await expect(
        main([
          'observe-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--plan-l',
          'foo',
        ]),
      ).rejects.toThrow()
    } finally {
      err.mockRestore()
    }
  })

  test('programmatic planL types validated before any socket', async () => {
    for (const bad of ['yes', 1, 0, null, {}, []] as unknown[]) {
      let connects = 0
      await expect(
        runObserveBoard(
          { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planL: bad as never },
          {
            connect: (async () => {
              connects++
              throw new Error('socket must not be used')
            }) as never,
            log: () => {},
            error: () => {},
          },
        ),
      ).rejects.toThrow('invalid arguments')
      expect(connects).toBe(0)
    }
    // false/undefined/absent are accepted (validated later by runner behavior tests).
    for (const ok of [undefined, false, true] as const) {
      let connects = 0
      const opts =
        ok === undefined
          ? { debugPort: 9222, targetId: 'ABC', serverPort: 3000 }
          : { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planL: ok }
      const logged: string[] = []
      await runObserveBoard(opts, {
        connect: (async () => {
          connects++
          return { close: () => {} }
        }) as never,
        read: (async () => lSnapshot()) as never,
        log: (m: string) => logged.push(m),
        error: () => {},
      })
      expect(connects).toBe(1)
      expect(logged).toHaveLength(1)
    }
  })

  test('injected L snapshot output equals direct planner, one read+close, no keys', async () => {
    const snapshot = lFallingSnapshot()
    const direct = planObservedL(structuredClone(snapshot))
    expect(direct).not.toBeUndefined()
    let reads = 0
    let closes = 0
    const methods: string[] = []
    const fakeCdp = {
      send: async (method: string) => {
        methods.push(method)
        reads++
        return { result: { type: 'object', value: structuredClone(snapshot) } }
      },
      close: () => {
        closes++
      },
    }
    const logged: string[] = []
    await runObserveBoard(
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planL: true },
      {
        connect: async () => fakeCdp as never,
        read: async (cdp: unknown, port: number) => {
          expect(port).toBe(3000)
          const { readObservedBotBoard } = await import('./bot-board-reader')
          return readObservedBotBoard(cdp as never, port)
        },
        log: (m: string) => logged.push(m),
        error: () => {},
      },
    )
    expect(reads).toBe(1)
    expect(closes).toBe(1)
    expect(methods).toEqual(['Runtime.evaluate'])
    expect(logged).toHaveLength(1)
    const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual(
      [
        'columnHeights',
        'fallingType',
        'fullRows',
        'holes',
        'lPlan',
        'occupied',
        'piecesPlaced',
      ].sort(),
    )
    expect(parsed['lPlan']).toEqual(direct)
    const text = logged[0]!
    expect(text).not.toContain('"board"')
    expect(text).not.toContain('"targetId"')
    expect(text).not.toContain('127.0.0.1')
    expect(text).not.toContain('ws://')
    expect(methods.some((m) => m.startsWith('Input.'))).toBe(false)
  })

  test('non-L snapshot yields lPlan null, not failure', async () => {
    const snapshot = lSnapshot() // falling 't'
    expect(planObservedL(structuredClone(snapshot))).toBeUndefined()
    let closes = 0
    const logged: string[] = []
    await runObserveBoard(
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planL: true },
      {
        connect: async () =>
          ({
            close: () => {
              closes++
            },
          }) as never,
        read: async () => structuredClone(snapshot) as never,
        log: (m: string) => logged.push(m),
        error: () => {},
      },
    )
    expect(closes).toBe(1)
    expect(logged).toHaveLength(1)
    const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
    expect(parsed['lPlan']).toBeNull()
    expect(parsed['fallingType']).toBe('t')
  })

  test('disabled plan does not call planner and omits lPlan', async () => {
    let calls = 0
    const logged: string[] = []
    let closes = 0
    await runObserveBoard(
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000 },
      {
        connect: async () =>
          ({
            close: () => {
              closes++
            },
          }) as never,
        read: async () => lFallingSnapshot() as never,
        plan: (() => {
          calls++
          throw new Error('planner must not be called when disabled')
        }) as never,
        log: (m: string) => logged.push(m),
        error: () => {},
      },
    )
    expect(calls).toBe(0)
    expect(closes).toBe(1)
    const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
    expect('lPlan' in parsed).toBe(false)
    expect(Object.keys(parsed).sort()).toEqual(
      ['columnHeights', 'fallingType', 'fullRows', 'holes', 'occupied', 'piecesPlaced'].sort(),
    )
  })

  test('fake loopback CDP with --plan-l confirms tiny plan and no raw board', async () => {
    const snapshot = lFallingSnapshot()
    const direct = planObservedL(structuredClone(snapshot))
    const requests: Array<{ id: number; method: string }> = []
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
          const request = JSON.parse(String(message)) as { id: number; method: string }
          requests.push(request)
          if (request.method === 'Runtime.evaluate') {
            ws.send(
              JSON.stringify({
                id: request.id,
                result: { result: { type: 'object', value: snapshot } },
              }),
            )
          } else {
            ws.send(JSON.stringify({ id: request.id, result: {} }))
          }
        },
      },
    })
    const logged: string[] = []
    try {
      if (!server.port) throw new Error('mock CDP failed to bind')
      await runObserveBoard(
        { debugPort: server.port, targetId: 'ABCDEF', serverPort: 3000, planL: true },
        { log: (m: string) => logged.push(m), error: () => {} },
      )
      expect(requests).toHaveLength(1)
      expect(requests[0]!.method).toBe('Runtime.evaluate')
      const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
      expect(parsed['lPlan']).toEqual(direct)
      expect(logged[0]).not.toContain('"board"')
    } finally {
      peer?.close()
      server.stop(true)
    }
  })

  test('doc and help describe ONLY L r=0 limits', async () => {
    expect(OBSERVE_BOARD_HELP).toContain('--plan-l')
    expect(OBSERVE_BOARD_HELP).toMatch(/ONLY L r=0/)
    expect(OBSERVE_BOARD_HELP).toMatch(/vertical-drop approximation/)
    expect(OBSERVE_BOARD_HELP).toMatch(/static-board/)
    expect(OBSERVE_BOARD_HELP).toMatch(/not\s*\n?movement\/rotation reachability/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/no line-clear simulation/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/no game physics/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/official compatibility/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/no automatic keys/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/Stale state/)
    expect(OBSERVE_BOARD_HELP).toMatch(/null.*no plan/i)
    const source = await Bun.file(new URL('./observe-board.ts', import.meta.url)).text()
    expect(source).toMatch(/ONLY.*L.*r=0/)
    expect(source).toMatch(/vertical-drop/i)
    expect(source).toMatch(/not movement\/rotation reachability/i)
    expect(source).toMatch(/no line-clear simulation/i)
    expect(source).toContain('planObservedL')
  })
})

describe('observe-board --plan-initial (optional read-only estimated plan)', () => {
  function initialSnapshot(type: string, r = 0, x = 4) {
    return {
      board: emptyBoard(),
      falling: { type, r, x, y: 24.5, hy: 25 },
      piecesPlaced: 0,
    }
  }

  test('accepts standalone --plan-initial once anywhere, rejects duplicates/values', () => {
    const base = ['--debug-port', '9222', '--target-id', 'ABC', '--server-port', '3000']
    const withFlag = parseObserveBoardArgs([...base, '--plan-initial'])
    expect(withFlag).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      planInitial: true,
    })
    expect(parseObserveBoardArgs(['--plan-initial', ...base])).toEqual(withFlag)
    expect(
      parseObserveBoardArgs([
        '--debug-port',
        '9222',
        '--plan-initial',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
      ]),
    ).toEqual(withFlag)
    expect(() => parseObserveBoardArgs([...base, '--plan-initial', '--plan-initial'])).toThrow(
      'invalid arguments',
    )
    expect(() => parseObserveBoardArgs(['--plan-initial', '--plan-initial', ...base])).toThrow(
      'invalid arguments',
    )
    expect(() => parseObserveBoardArgs([...base, '--plan-initial', 'foo'])).toThrow()
    expect(() => parseObserveBoardArgs(['--plan-initial', 'foo', ...base])).toThrow()
    expect(() => parseObserveBoardArgs([...base, '--plan-initial=true'])).toThrow()
    expect(() => parseObserveBoardArgs([...base, '--plan-initial', '--plan-initial'])).toThrow()
  })

  test('rejects simultaneous --plan-l and --plan-initial before any socket', async () => {
    const base = ['--debug-port', '9222', '--target-id', 'ABC', '--server-port', '3000']
    expect(() => parseObserveBoardArgs([...base, '--plan-l', '--plan-initial'])).toThrow(
      'invalid arguments',
    )
    expect(() => parseObserveBoardArgs(['--plan-l', '--plan-initial', ...base])).toThrow(
      'invalid arguments',
    )
    expect(() => parseObserveBoardArgs([...base, '--plan-initial', '--plan-l'])).toThrow(
      'invalid arguments',
    )
    expect(() => parseObserveBoardArgs(['--plan-initial', ...base, '--plan-l'])).toThrow(
      'invalid arguments',
    )
    const err = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(
        main([
          'observe-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--plan-l',
          '--plan-initial',
        ]),
      ).rejects.toThrow()
      await expect(
        main([
          'observe-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--plan-initial',
          'foo',
        ]),
      ).rejects.toThrow()
      await expect(
        main([
          'observe-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--plan-initial',
          '--plan-initial',
        ]),
      ).rejects.toThrow()
    } finally {
      err.mockRestore()
    }
  })

  test('programmatic planInitial types validated before any socket, false omits', async () => {
    for (const bad of ['yes', 1, 0, null, {}, []] as unknown[]) {
      let connects = 0
      await expect(
        runObserveBoard(
          { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planInitial: bad as never },
          {
            connect: (async () => {
              connects++
              throw new Error('socket must not be used')
            }) as never,
            log: () => {},
            error: () => {},
          },
        ),
      ).rejects.toThrow('invalid arguments')
      expect(connects).toBe(0)
    }
    // false/undefined/absent connect and omit initialPlan without calling planner.
    for (const ok of [undefined, false] as const) {
      let connects = 0
      let calls = 0
      const opts =
        ok === undefined
          ? { debugPort: 9222, targetId: 'ABC', serverPort: 3000 }
          : { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planInitial: ok }
      const logged: string[] = []
      let closes = 0
      await runObserveBoard(opts, {
        connect: (async () => {
          connects++
          return {
            close: () => {
              closes++
            },
          }
        }) as never,
        read: (async () => initialSnapshot('j')) as never,
        planInitial: (() => {
          calls++
          throw new Error('planner must not be called when disabled')
        }) as never as typeof planObservedInitialPiece,
        log: (m: string) => logged.push(m),
        error: () => {},
      })
      expect(connects).toBe(1)
      expect(closes).toBe(1)
      expect(calls).toBe(0)
      expect(logged).toHaveLength(1)
      const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
      expect('initialPlan' in parsed).toBe(false)
      expect('lPlan' in parsed).toBe(false)
    }
    // true connects once.
    {
      let connects = 0
      const logged: string[] = []
      await runObserveBoard(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planInitial: true },
        {
          connect: (async () => {
            connects++
            return { close: () => {} }
          }) as never,
          read: (async () => initialSnapshot('j')) as never,
          log: (m: string) => logged.push(m),
          error: () => {},
        },
      )
      expect(connects).toBe(1)
      expect(logged).toHaveLength(1)
    }
  })

  test('seven observed shapes equal direct planner, one read+close, no keys/leaks', async () => {
    for (const type of ['j', 'l', 's', 'i', 't', 'o', 'z'] as const) {
      const snapshot = initialSnapshot(type)
      const direct = planObservedInitialPiece(structuredClone(snapshot))
      expect(direct).not.toBeUndefined()
      expect(Object.isFrozen(direct)).toBe(true)
      let reads = 0
      let closes = 0
      const methods: string[] = []
      const fakeCdp = {
        send: async (method: string) => {
          methods.push(method)
          reads++
          return { result: { type: 'object', value: structuredClone(snapshot) } }
        },
        close: () => {
          closes++
        },
      }
      const logged: string[] = []
      await runObserveBoard(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planInitial: true },
        {
          connect: async () => fakeCdp as never,
          read: async (cdp: unknown, port: number) => {
            expect(port).toBe(3000)
            const { readObservedBotBoard } = await import('./bot-board-reader')
            return readObservedBotBoard(cdp as never, port)
          },
          log: (m: string) => logged.push(m),
          error: () => {},
        },
      )
      expect(reads).toBe(1)
      expect(closes).toBe(1)
      expect(methods).toEqual(['Runtime.evaluate'])
      expect(methods.some((m) => m.startsWith('Input.'))).toBe(false)
      expect(logged).toHaveLength(1)
      const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
      expect(Object.keys(parsed).sort()).toEqual(
        [
          'columnHeights',
          'fallingType',
          'fullRows',
          'holes',
          'initialPlan',
          'occupied',
          'piecesPlaced',
        ].sort(),
      )
      expect(parsed['initialPlan']).toEqual(direct)
      expect('lPlan' in parsed).toBe(false)
      const text = logged[0]!
      expect(text).not.toContain('"board"')
      expect(text).not.toContain('"targetId"')
      expect(text).not.toContain('127.0.0.1')
      expect(text).not.toContain('ws://')
      expect(text).not.toContain('token')
      expect(text).not.toContain('credential')
    }
  })

  test('q, rotated, and unsupported yield initialPlan null, not failure', async () => {
    const cases = [
      initialSnapshot('q'),
      initialSnapshot('Q'),
      initialSnapshot('j', 1),
      initialSnapshot('t', 2),
      initialSnapshot('z', 1),
      { board: emptyBoard(), falling: { type: 'X', r: 0, x: 4, y: 24.5, hy: 25 }, piecesPlaced: 0 },
    ]
    for (const snapshot of cases) {
      expect(planObservedInitialPiece(structuredClone(snapshot))).toBeUndefined()
      let closes = 0
      const logged: string[] = []
      await runObserveBoard(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planInitial: true },
        {
          connect: async () =>
            ({
              close: () => {
                closes++
              },
            }) as never,
          read: async () => structuredClone(snapshot) as never,
          log: (m: string) => logged.push(m),
          error: () => {},
        },
      )
      expect(closes).toBe(1)
      expect(logged).toHaveLength(1)
      const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
      expect(parsed['initialPlan']).toBeNull()
    }
    // Explicit unknown-lowercase and uppercase direct checks.
    expect(planObservedInitialPiece(initialSnapshot('q'))).toBeUndefined()
    expect(planObservedInitialPiece(initialSnapshot('Q'))).toBeUndefined()
  })

  test('z yields a real initialPlan (not null) via --plan-initial', async () => {
    const snapshot = initialSnapshot('z')
    const direct = planObservedInitialPiece(structuredClone(snapshot))
    expect(direct).toBeDefined()
    expect(direct!.pieceType).toBe('z')
    expect(Object.isFrozen(direct)).toBe(true)
    const logged: string[] = []
    let closes = 0
    await runObserveBoard(
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planInitial: true },
      {
        connect: async () =>
          ({
            close: () => {
              closes++
            },
          }) as never,
        read: async () => structuredClone(snapshot) as never,
        log: (m: string) => logged.push(m),
        error: () => {},
      },
    )
    expect(closes).toBe(1)
    const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
    expect(parsed['initialPlan']).toEqual(direct)
    expect(parsed['fallingType']).toBe('z')
  })

  test('default and --plan-l snapshots unchanged (no initialPlan)', async () => {
    expect(
      parseObserveBoardArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
      ]),
    ).toEqual({ debugPort: 9222, targetId: 'ABC', serverPort: 3000 })
    const lOnly = parseObserveBoardArgs([
      '--debug-port',
      '9222',
      '--target-id',
      'ABC',
      '--server-port',
      '3000',
      '--plan-l',
    ])
    expect(lOnly).toEqual({ debugPort: 9222, targetId: 'ABC', serverPort: 3000, planL: true })
    expect('planInitial' in lOnly).toBe(false)
    // Default output keys unchanged.
    {
      const logged: string[] = []
      let closes = 0
      await runObserveBoard(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000 },
        {
          connect: async () =>
            ({
              close: () => {
                closes++
              },
            }) as never,
          read: async () => initialSnapshot('j') as never,
          planInitial: (() => {
            throw new Error('planInitial planner must not be called by default')
          }) as never,
          log: (m: string) => logged.push(m),
          error: () => {},
        },
      )
      expect(closes).toBe(1)
      const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
      expect(Object.keys(parsed).sort()).toEqual(
        ['columnHeights', 'fallingType', 'fullRows', 'holes', 'occupied', 'piecesPlaced'].sort(),
      )
      expect('initialPlan' in parsed).toBe(false)
      expect('lPlan' in parsed).toBe(false)
    }
    // --plan-l output unchanged: lPlan present, initialPlan absent, equals direct.
    {
      const snapshot = {
        board: emptyBoard(),
        falling: { type: 'l', r: 0, x: 4, y: 24.5, hy: 25 },
        piecesPlaced: 0,
      }
      const direct = planObservedL(structuredClone(snapshot))
      const logged: string[] = []
      await runObserveBoard(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planL: true },
        {
          connect: async () => ({ close: () => {} }) as never,
          read: async () => structuredClone(snapshot) as never,
          planInitial: (() => {
            throw new Error('planInitial planner must not be called for --plan-l')
          }) as never,
          log: (m: string) => logged.push(m),
          error: () => {},
        },
      )
      const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
      expect(parsed['lPlan']).toEqual(direct)
      expect('initialPlan' in parsed).toBe(false)
    }
  })

  test('help and docs distinguish seven shapes incl z with provisional disclaimers', async () => {
    expect(OBSERVE_BOARD_HELP).toContain('--plan-initial')
    expect(OBSERVE_BOARD_HELP).toContain('--plan-l')
    expect(OBSERVE_BOARD_HELP).toMatch(/seven observed/)
    expect(OBSERVE_BOARD_HELP).toMatch(/j\/l\/s\/i\/t\/o\/z/)
    expect(OBSERVE_BOARD_HELP).not.toMatch(/z is\s+explicitly unsupported/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/one-match-per-shape|one observation each/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/5-7s/)
    expect(OBSERVE_BOARD_HELP).toMatch(/6\.6s/)
    expect(OBSERVE_BOARD_HELP).toMatch(/nonauthoritative|approximate/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/r0 only/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/immutable/)
    expect(OBSERVE_BOARD_HELP).toMatch(/estimated/)
    expect(OBSERVE_BOARD_HELP).toMatch(/provisional/)
    expect(OBSERVE_BOARD_HELP).toMatch(/gravity/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/no SRS\/rotation/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/lateral reachability/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/no line-clear simulation/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/no actual scoring/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/diagnostic only/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/no automatic input/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/Stale state/)
    expect(OBSERVE_BOARD_HELP).toMatch(/never.*sends keys|never sends keys/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/no guarantee of privacy\/authenticity\/network isolation/)
    expect(OBSERVE_BOARD_HELP).toMatch(/Never use official/)
    expect(OBSERVE_BOARD_HELP).toMatch(/mutually exclusive/)
    expect(OBSERVE_BOARD_HELP).toMatch(/null.*no plan/i)
    // --plan-l help preserved byte-for-byte semantics.
    expect(OBSERVE_BOARD_HELP).toMatch(/ONLY L r=0/)
    expect(OBSERVE_BOARD_HELP).toMatch(/vertical-drop approximation/)
    const source = await Bun.file(new URL('./observe-board.ts', import.meta.url)).text()
    expect(source).toContain('planObservedInitialPiece')
    expect(source).toContain('planInitial')
    expect(source).toMatch(/provisional/i)
    expect(source).toMatch(/no lateral reachability/i)
    expect(source).not.toContain('Input.dispatchKeyEvent') // must remain absent
    expect(source).not.toMatch(/Input\.insertText/)
    // The explicit one-piece action accepts the same seven initial shapes.
    expect(PLAY_INITIAL_HELP).toMatch(/j\/l\/s\/i\/t\/o\/z r0/)
    expect(PLAY_INITIAL_HELP).toMatch(/including q\s+and uppercase yield a static error/)
  })
})

describe('observe-board --estimate-line-clears (read-only post-clear estimate)', () => {
  function estimateSnapshot(type: string, r = 0, x = 4) {
    return {
      board: emptyBoard(),
      falling: { type, r, x, y: 24.5, hy: 25 },
      piecesPlaced: 0,
    }
  }

  test('parser requires --plan-initial, rejects duplicates/values/--plan-l combos', () => {
    const base = ['--debug-port', '9222', '--target-id', 'ABC', '--server-port', '3000']
    const withBoth = parseObserveBoardArgs([...base, '--plan-initial', '--estimate-line-clears'])
    expect(withBoth).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      planInitial: true,
      estimateLineClears: true,
    })
    expect(parseObserveBoardArgs(['--estimate-line-clears', '--plan-initial', ...base])).toEqual(
      withBoth,
    )
    expect(
      parseObserveBoardArgs([
        '--debug-port',
        '9222',
        '--plan-initial',
        '--target-id',
        'ABC',
        '--estimate-line-clears',
        '--server-port',
        '3000',
      ]),
    ).toEqual(withBoth)
    // Missing --plan-initial rejects.
    expect(() => parseObserveBoardArgs([...base, '--estimate-line-clears'])).toThrow(
      'invalid arguments',
    )
    expect(() => parseObserveBoardArgs(['--estimate-line-clears', ...base])).toThrow(
      'invalid arguments',
    )
    // --plan-l combinations reject (with or without --plan-initial).
    expect(() => parseObserveBoardArgs([...base, '--plan-l', '--estimate-line-clears'])).toThrow(
      'invalid arguments',
    )
    expect(() =>
      parseObserveBoardArgs([...base, '--plan-l', '--plan-initial', '--estimate-line-clears']),
    ).toThrow('invalid arguments')
    expect(() =>
      parseObserveBoardArgs(['--plan-l', '--estimate-line-clears', '--plan-initial', ...base]),
    ).toThrow('invalid arguments')
    // Duplicates and values reject.
    expect(() =>
      parseObserveBoardArgs([
        ...base,
        '--plan-initial',
        '--estimate-line-clears',
        '--estimate-line-clears',
      ]),
    ).toThrow('invalid arguments')
    expect(() =>
      parseObserveBoardArgs([
        '--estimate-line-clears',
        '--estimate-line-clears',
        '--plan-initial',
        ...base,
      ]),
    ).toThrow('invalid arguments')
    expect(() =>
      parseObserveBoardArgs([...base, '--plan-initial', '--estimate-line-clears', 'foo']),
    ).toThrow()
    expect(() =>
      parseObserveBoardArgs(['--estimate-line-clears', 'foo', '--plan-initial', ...base]),
    ).toThrow()
    expect(() =>
      parseObserveBoardArgs([...base, '--plan-initial', '--estimate-line-clears=true']),
    ).toThrow()
    expect(() =>
      parseObserveBoardArgs([...base, '--estimate-line-clears=true', '--plan-initial']),
    ).toThrow()
  })

  test('main rejects bad --estimate-line-clears before any socket', async () => {
    const err = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(
        main([
          'observe-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--estimate-line-clears',
        ]),
      ).rejects.toThrow()
      await expect(
        main([
          'observe-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--plan-l',
          '--estimate-line-clears',
        ]),
      ).rejects.toThrow()
      await expect(
        main([
          'observe-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--plan-initial',
          '--estimate-line-clears',
          '--estimate-line-clears',
        ]),
      ).rejects.toThrow()
      await expect(
        main([
          'observe-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--plan-initial',
          '--estimate-line-clears',
          'foo',
        ]),
      ).rejects.toThrow()
    } finally {
      err.mockRestore()
    }
  })

  test('programmatic estimateLineClears types and missing initial reject before any connect', async () => {
    for (const bad of ['yes', 1, 0, null, {}, []] as unknown[]) {
      let connects = 0
      await expect(
        runObserveBoard(
          {
            debugPort: 9222,
            targetId: 'ABC',
            serverPort: 3000,
            planInitial: true,
            estimateLineClears: bad as never,
          },
          {
            connect: (async () => {
              connects++
              throw new Error('socket must not be used')
            }) as never,
            log: () => {},
            error: () => {},
          },
        ),
      ).rejects.toThrow('invalid arguments')
      expect(connects).toBe(0)
    }
    // estimate true without planInitial, or with planL, rejects before socket.
    for (const opts of [
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, estimateLineClears: true },
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planL: true, estimateLineClears: true },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        planL: true,
        planInitial: true,
        estimateLineClears: true,
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        planInitial: false,
        estimateLineClears: true,
      },
    ] as never[]) {
      let connects = 0
      await expect(
        runObserveBoard(opts, {
          connect: (async () => {
            connects++
            throw new Error('socket must not be used')
          }) as never,
          log: () => {},
          error: () => {},
        }),
      ).rejects.toThrow('invalid arguments')
      expect(connects).toBe(0)
    }
    // false/undefined/absent connect and omit the extra key.
    for (const ok of [undefined, false] as const) {
      const opts =
        ok === undefined
          ? { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planInitial: true as const }
          : {
              debugPort: 9222,
              targetId: 'ABC',
              serverPort: 3000,
              planInitial: true as const,
              estimateLineClears: ok,
            }
      let connects = 0
      let closes = 0
      let estimateCalls = 0
      const logged: string[] = []
      await runObserveBoard(opts, {
        connect: (async () => {
          connects++
          return {
            close: () => {
              closes++
            },
          }
        }) as never,
        read: (async () => estimateSnapshot('t')) as never,
        estimateAfterClear: (() => {
          estimateCalls++
          throw new Error('estimate must not be called when disabled')
        }) as never,
        log: (m: string) => logged.push(m),
        error: () => {},
      })
      expect(connects).toBe(1)
      expect(closes).toBe(1)
      expect(estimateCalls).toBe(0)
      const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
      expect('initialPlanAfterClear' in parsed).toBe(false)
      expect('initialPlan' in parsed).toBe(true)
    }
  })

  test('one snapshot drives both plans from the same capture, one connect/close, no keys', async () => {
    const snapshot = estimateSnapshot('t')
    const directInitial = planObservedInitialPiece(structuredClone(snapshot))
    const directAfter = planEstimatedPostClearPiece(structuredClone(snapshot))
    expect(directInitial).toBeDefined()
    expect(directAfter).toBeDefined()
    expect(Object.isFrozen(directInitial)).toBe(true)
    expect(Object.isFrozen(directAfter)).toBe(true)
    let reads = 0
    let closes = 0
    const methods: string[] = []
    const fakeCdp = {
      send: async (method: string) => {
        methods.push(method)
        reads++
        return { result: { type: 'object', value: structuredClone(snapshot) } }
      },
      close: () => {
        closes++
      },
    }
    const logged: string[] = []
    await runObserveBoard(
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        planInitial: true,
        estimateLineClears: true,
      },
      {
        connect: async () => fakeCdp as never,
        read: async (cdp: unknown, port: number) => {
          expect(port).toBe(3000)
          const { readObservedBotBoard } = await import('./bot-board-reader')
          return readObservedBotBoard(cdp as never, port)
        },
        log: (m: string) => logged.push(m),
        error: () => {},
      },
    )
    expect(reads).toBe(1)
    expect(closes).toBe(1)
    expect(methods).toEqual(['Runtime.evaluate'])
    expect(methods.some((m) => m.startsWith('Input.'))).toBe(false)
    expect(logged).toHaveLength(1)
    const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
    expect(Object.keys(parsed).sort()).toEqual(
      [
        'columnHeights',
        'fallingType',
        'fullRows',
        'holes',
        'initialPlan',
        'initialPlanAfterClear',
        'occupied',
        'piecesPlaced',
      ].sort(),
    )
    expect(parsed['initialPlan']).toEqual(directInitial)
    expect(parsed['initialPlanAfterClear']).toEqual(directAfter)
    expect('lPlan' in parsed).toBe(false)
    // Only finite scalars/strings in the frozen plans, no board leakage.
    for (const key of ['initialPlan', 'initialPlanAfterClear'] as const) {
      const plan = parsed[key] as Record<string, unknown>
      expect(plan).toBeDefined()
      for (const [k, v] of Object.entries(plan)) {
        if (typeof v === 'number') expect(Number.isFinite(v)).toBe(true)
        else expect(typeof v === 'string').toBe(true)
        expect(k).not.toMatch(/board/i)
      }
      expect(JSON.stringify(plan)).not.toContain('"board"')
    }
    const text = logged[0]!
    expect(text).not.toContain('"board"')
    expect(text).not.toContain('"targetId"')
    expect(text).not.toContain('127.0.0.1')
    expect(text).not.toContain('ws://')
    expect(text).not.toContain('token')
    expect(text).not.toContain('credential')
  })

  test('both planners observe the same captured snapshot object', async () => {
    const snapshot = estimateSnapshot('j')
    const seen: unknown[] = []
    const logged: string[] = []
    let closes = 0
    await runObserveBoard(
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        planInitial: true,
        estimateLineClears: true,
      },
      {
        connect: async () =>
          ({
            close: () => {
              closes++
            },
          }) as never,
        read: async () => snapshot as never,
        planInitial: ((s: unknown) => {
          seen.push(s)
          return Object.freeze({ pieceType: 'j', targetX: 1 })
        }) as never,
        estimateAfterClear: ((s: unknown) => {
          seen.push(s)
          return Object.freeze({ pieceType: 'j', targetX: 2 })
        }) as never,
        log: (m: string) => logged.push(m),
        error: () => {},
      },
    )
    expect(closes).toBe(1)
    expect(seen).toHaveLength(2)
    expect(seen[0]).toBe(seen[1])
    expect(seen[0]).toBe(snapshot)
    const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
    expect(parsed['initialPlan']).toEqual({ pieceType: 'j', targetX: 1 })
    expect(parsed['initialPlanAfterClear']).toEqual({ pieceType: 'j', targetX: 2 })
  })

  test('closes without logging a snapshot when the injected estimator throws', async () => {
    const snapshot = estimateSnapshot('j')
    const logged: string[] = []
    const errors: string[] = []
    let closes = 0
    await expect(
      runObserveBoard(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          planInitial: true,
          estimateLineClears: true,
        },
        {
          connect: async () =>
            ({
              close: () => {
                closes++
              },
            }) as never,
          read: async () => snapshot as never,
          estimateAfterClear: (() => {
            throw new Error('synthetic failure')
          }) as never,
          log: (message: string) => logged.push(message),
          error: (message: string) => errors.push(message),
        },
      ),
    ).rejects.toThrow('synthetic failure')
    expect(closes).toBe(1)
    expect(logged).toEqual([])
    expect(errors).toEqual([])
  })

  test('unsupported snapshots yield null for both plans, not failure', async () => {
    const cases = [
      estimateSnapshot('q'),
      estimateSnapshot('Q'),
      estimateSnapshot('j', 1),
      estimateSnapshot('t', 2),
      { board: emptyBoard(), falling: { type: 'X', r: 0, x: 4, y: 24.5, hy: 25 }, piecesPlaced: 0 },
    ]
    for (const snapshot of cases) {
      expect(planObservedInitialPiece(structuredClone(snapshot))).toBeUndefined()
      expect(planEstimatedPostClearPiece(structuredClone(snapshot))).toBeUndefined()
      let closes = 0
      const logged: string[] = []
      await runObserveBoard(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          planInitial: true,
          estimateLineClears: true,
        },
        {
          connect: async () =>
            ({
              close: () => {
                closes++
              },
            }) as never,
          read: async () => structuredClone(snapshot) as never,
          log: (m: string) => logged.push(m),
          error: () => {},
        },
      )
      expect(closes).toBe(1)
      expect(logged).toHaveLength(1)
      const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
      expect(parsed['initialPlan']).toBeNull()
      expect(parsed['initialPlanAfterClear']).toBeNull()
    }
  })

  test('default and old --plan-initial outputs unchanged (no after-clear key)', async () => {
    // Default omits both keys and never calls the post-clear planner.
    {
      const logged: string[] = []
      let closes = 0
      await runObserveBoard(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000 },
        {
          connect: async () =>
            ({
              close: () => {
                closes++
              },
            }) as never,
          read: async () => estimateSnapshot('j') as never,
          planInitial: (() => {
            throw new Error('planInitial must not be called by default')
          }) as never,
          estimateAfterClear: (() => {
            throw new Error('estimate must not be called by default')
          }) as never,
          log: (m: string) => logged.push(m),
          error: () => {},
        },
      )
      expect(closes).toBe(1)
      const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
      expect(Object.keys(parsed).sort()).toEqual(
        ['columnHeights', 'fallingType', 'fullRows', 'holes', 'occupied', 'piecesPlaced'].sort(),
      )
      expect('initialPlan' in parsed).toBe(false)
      expect('initialPlanAfterClear' in parsed).toBe(false)
      expect('lPlan' in parsed).toBe(false)
    }
    // Old --plan-initial without the new flag omits only the after-clear key.
    {
      const snapshot = estimateSnapshot('j')
      const direct = planObservedInitialPiece(structuredClone(snapshot))
      const logged: string[] = []
      await runObserveBoard(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000, planInitial: true },
        {
          connect: async () => ({ close: () => {} }) as never,
          read: async () => structuredClone(snapshot) as never,
          estimateAfterClear: (() => {
            throw new Error('estimate must not be called without the flag')
          }) as never,
          log: (m: string) => logged.push(m),
          error: () => {},
        },
      )
      const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
      expect(parsed['initialPlan']).toEqual(direct)
      expect('initialPlanAfterClear' in parsed).toBe(false)
      expect('lPlan' in parsed).toBe(false)
    }
  })

  test('help and source describe the post-clear estimate limits', async () => {
    expect(OBSERVE_BOARD_HELP).toContain('--estimate-line-clears')
    expect(OBSERVE_BOARD_HELP).toContain('--plan-initial')
    expect(OBSERVE_BOARD_HELP).toMatch(/40x10/)
    expect(OBSERVE_BOARD_HELP).toMatch(/full-row removal/)
    expect(OBSERVE_BOARD_HELP).toMatch(/initialPlanAfterClear/)
    expect(OBSERVE_BOARD_HELP).toMatch(/initialPlan and\s*\n?initialPlanAfterClear can differ/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/read-only/i)
    expect(OBSERVE_BOARD_HELP).toMatch(
      /no\s*\n?scoring\/physics\/timing\/reachability\/garbage\/rank/i,
    )
    expect(OBSERVE_BOARD_HELP).toMatch(/seven observed/)
    expect(OBSERVE_BOARD_HELP).toMatch(/j\/l\/s\/i\/t\/o\/z/)
    expect(OBSERVE_BOARD_HELP).toMatch(/r=0/)
    expect(OBSERVE_BOARD_HELP).toMatch(/null.*no plan/i)
    expect(OBSERVE_BOARD_HELP).toMatch(/same[\s\S]*captured snapshot/i)
    // Old help preserved.
    expect(OBSERVE_BOARD_HELP).toMatch(/ONLY L r=0/)
    expect(OBSERVE_BOARD_HELP).toMatch(/mutually exclusive/)
    const source = await Bun.file(new URL('./observe-board.ts', import.meta.url)).text()
    expect(source).toContain('planEstimatedPostClearPiece')
    expect(source).toContain('estimateLineClears')
    expect(source).toContain('initialPlanAfterClear')
    expect(source).toMatch(/40x10/)
    expect(source).toMatch(/full-row/)
    expect(source).not.toContain('Input.dispatchKeyEvent')
    expect(source).not.toMatch(/Input\.insertText/)
    expect(source).not.toMatch(/new Function\(/)
  })
})
