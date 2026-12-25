import { describe, expect, spyOn, test } from 'bun:test'
import { runBrowserTools as main } from './index'
import { PLAY_INITIAL_HELP, parsePlayInitialArgs, runPlayInitial } from './play-initial-cli'
import { PlayLStaticError } from './bot-play-l'

function emptyBoard(): unknown[][] {
  return Array.from({ length: 40 }, () => Array.from({ length: 10 }, () => null as unknown))
}

function initialSnapshot(type = 't', x = 4, piecesPlaced = 0) {
  return {
    board: emptyBoard(),
    falling: { type, r: 0, x, y: 20, hy: 20 },
    piecesPlaced,
  }
}

describe('play-initial args (reject before socket)', () => {
  test('requires exactly three unique flags', () => {
    expect(
      parsePlayInitialArgs(['--debug-port', '9222', '--target-id', 'ABC', '--server-port', '3000']),
    ).toEqual({ debugPort: 9222, targetId: 'ABC', serverPort: 3000 })
    expect(() => parsePlayInitialArgs(['--debug-port', '9222'])).toThrow(
      'required argument missing',
    )
    expect(() => parsePlayInitialArgs([])).toThrow()
    expect(() =>
      parsePlayInitialArgs([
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
    expect(() =>
      parsePlayInitialArgs(['--unknown-flag', '1', '--target-id', 'A', '--server-port', '1']),
    ).toThrow()
    expect(() =>
      parsePlayInitialArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        'extra',
      ]),
    ).toThrow()
    for (const bad of ['0', '99999', '65536', '-1', '1.5', 'abc', '01', '']) {
      expect(() =>
        parsePlayInitialArgs(['--debug-port', bad, '--target-id', 'ABC', '--server-port', '3000']),
      ).toThrow()
    }
    for (const bad of ['0', '99999', 'notaport']) {
      expect(() =>
        parsePlayInitialArgs(['--debug-port', '9222', '--target-id', 'ABC', '--server-port', bad]),
      ).toThrow()
    }
    for (const bad of ['', 'x'.repeat(129), 'has space', 'semi;colon', 'slash/x']) {
      expect(() =>
        parsePlayInitialArgs(['--debug-port', '9222', '--target-id', bad, '--server-port', '3000']),
      ).toThrow()
    }
  })

  test('leaks no identifiers in diagnostics', () => {
    const secret = 'SECRETABC123'
    const cases: string[][] = [
      ['--debug-port', 'notaport', '--target-id', secret, '--server-port', '3000'],
      ['--debug-port', '9222', '--target-id', secret, '--server-port', '99999'],
      ['--debug-port', '9222', '--target-id', 'bad id!', '--server-port', '3000'],
    ]
    for (const args of cases) {
      try {
        parsePlayInitialArgs(args)
        expect.unreachable()
      } catch (error) {
        expect(String(error instanceof Error ? error.message : error)).not.toContain(secret)
        expect(String(error instanceof Error ? error.message : error)).not.toContain('ws://')
        expect(String(error instanceof Error ? error.message : error)).not.toContain('127.0.0.1')
      }
    }
  })

  test('main rejects invalid play-initial args before any socket', async () => {
    const secret = 'SECRETXYZ999'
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
        main([
          'play-initial',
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
          'play-initial',
          '--debug-port',
          '9222',
          '--target-id',
          secret,
          '--server-port',
          '99999',
        ]),
      ).rejects.toThrow()
      await expect(main(['play-initial', '--debug-port', '9222'])).rejects.toThrow()
      await expect(
        main([
          'play-initial',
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
      expect(sockets).toBe(0)
    } finally {
      globalThis.WebSocket = WS
      err.mockRestore()
    }
  })

  test('programmatic options validated before any socket', async () => {
    for (const bad of [
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, extra: 1 },
      { debugPort: 0, targetId: 'ABC', serverPort: 3000 },
      { debugPort: 9222, targetId: 'bad id!', serverPort: 3000 },
      { debugPort: 9222, targetId: 'ABC', serverPort: 99999 },
      null,
      [],
      'x',
    ] as unknown[]) {
      let connects = 0
      await expect(
        runPlayInitial(bad as never, {
          connect: (async () => {
            connects++
            throw new Error('socket must not be used')
          }) as never,
          log: () => {},
          error: () => {},
        }),
      ).rejects.toThrow()
      expect(connects).toBe(0)
    }
  })
})

describe('play-initial --help (standalone, no network)', () => {
  test('prints without socket and explains constraints', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        async () => {
          throw new Error('network must not be used for --help')
        },
        { preconnect: fetch.preconnect },
      ),
    )
    const log = spyOn(console, 'log').mockImplementation(() => {})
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
      await main(['play-initial', '--help'])
      const help = log.mock.calls.map((a) => String(a[0])).join('\n')
      expect(help).toContain('--debug-port')
      expect(help).toContain('--target-id')
      expect(help).toContain('--server-port')
      expect(help).toMatch(/experimental/i)
      expect(help).toMatch(/manually/i)
      expect(help).toMatch(/custom match/i)
      expect(help).toMatch(/ONE falling/i)
      expect(help).toMatch(/j\/l\/s\/i\/t\/o\/z/)
      expect(help).toMatch(/unsupported-piece/)
      expect(help).toMatch(/no keys/i)
      expect(help).toMatch(/no rotate/i)
      expect(help).toMatch(/no other\s+shape/i)
      expect(help).toMatch(/no fallback/i)
      expect(help).toMatch(/no continuous loop/i)
      expect(help).toMatch(/one piece only/i)
      expect(help).toMatch(/no automatic repeats/i)
      expect(help).toMatch(/Keys ARE sent/i)
      expect(help).toMatch(/eight/i)
      expect(help).toMatch(/Space/i)
      expect(help).toMatch(/retried once/i)
      expect(help).toMatch(/approximate/i)
      expect(help).toMatch(/static/i)
      expect(help).toMatch(/per-key/i)
      expect(help).toMatch(/confirmation timing/i)
      expect(help).toMatch(/gravity/i)
      expect(help).toMatch(/heuristic/i)
      expect(help).toMatch(/provisional/i)
      expect(help).toMatch(/observed only once/i)
      expect(help).toMatch(/5-7s/)
      expect(help).toMatch(/~6\.6s/)
      expect(help).toMatch(/uncertain/)
      expect(help).toMatch(/T\/S\/L/)
      expect(help).toMatch(/not yet tested/)
      expect(help).toMatch(/single real tests|one-action tests/i)
      expect(help).toMatch(/physics/i)
      expect(help).toMatch(/line clears/i)
      expect(help).toMatch(/rotation/i)
      expect(help).toMatch(/movement/i)
      expect(help).toMatch(/scoring/i)
      expect(help).toMatch(/disposable/i)
      expect(help).toMatch(/isolated/i)
      expect(help).toMatch(/network isolation/)
      expect(help).toMatch(/not guaranteed/i)
      expect(help).toMatch(/official/i)
      expect(help).toMatch(/unauthenticated/i)
      expect(help).toMatch(/race/i)
      expect(help).toMatch(/stale/i)
      expect(help).toMatch(/manipulated/i)
      expect(help).toMatch(/no guarantee of isolation\/authenticity\/physics/i)
      expect(help).toContain('Host with serve on 127.0.0.1')
      expect(fetchSpy.mock.calls.length).toBe(0)
      expect(sockets).toBe(0)
      expect(PLAY_INITIAL_HELP).toContain('--debug-port')
      // Never print the inaccurate L-only total.
      expect(help).not.toMatch(new RegExp('at most 1' + '6'))
      expect(PLAY_INITIAL_HELP).not.toMatch(new RegExp('at most 1' + '6'))
    } finally {
      log.mockRestore()
      fetchSpy.mockRestore()
      globalThis.WebSocket = WS
    }
  })
})

describe('play-initial runner (injected transport: one connect/close)', () => {
  test('placed success: one connection/close, sanitized JSON only', async () => {
    let connects = 0
    let closes = 0
    const logged: string[] = []
    const loggedErr: string[] = []
    const result = { outcome: 'placed', moves: 2, targetX: 6, startX: 4 } as const
    await runPlayInitial(
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000 },
      {
        connect: (async () => {
          connects++
          return {
            send: async () => ({}),
            close: () => {
              closes++
            },
          }
        }) as never,
        play: (async () => result) as never,
        log: (m: string) => logged.push(m),
        error: (m: string) => loggedErr.push(m),
      },
    )
    expect(connects).toBe(1)
    expect(closes).toBe(1)
    expect(logged).toHaveLength(1)
    expect(JSON.parse(logged[0]!)).toEqual(result)
    const text = logged[0]!
    expect(text).not.toContain('"board"')
    expect(text).not.toContain('"targetId"')
    expect(text).not.toContain('127.0.0.1')
    expect(text).not.toContain('ws://')
    expect(text).not.toContain('token')
    expect(text).not.toContain('credential')
    expect(text).not.toContain('username')
    expect(text).not.toContain('ABC')
  })

  test('sent-unconfirmed exits zero with explicit warning, never retries', async () => {
    let calls = 0
    let closes = 0
    const logged: string[] = []
    const loggedErr: string[] = []
    await runPlayInitial(
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000 },
      {
        connect: (async () =>
          ({
            close: () => {
              closes++
            },
          }) as never) as never,
        play: (async () => {
          calls++
          return { outcome: 'sent-unconfirmed', moves: 0, targetX: 4, startX: 4 }
        }) as never,
        log: (m: string) => logged.push(m),
        error: (m: string) => loggedErr.push(m),
      },
    )
    expect(calls).toBe(1)
    expect(closes).toBe(1)
    expect(logged).toHaveLength(1)
    expect(JSON.parse(logged[0]!)['outcome']).toBe('sent-unconfirmed')
    expect(loggedErr.join('\n')).toMatch(/sent-unconfirmed/i)
  })

  test('aborted is surfaced as nonzero, not success', async () => {
    let closes = 0
    const logged: string[] = []
    const loggedErr: string[] = []
    let thrown: unknown
    try {
      await runPlayInitial(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000 },
        {
          connect: (async () =>
            ({
              close: () => {
                closes++
              },
            }) as never) as never,
          play: (async () => ({
            outcome: 'aborted',
            reason: 'timeout',
            movesCompleted: 0,
            targetX: 5,
            startX: 4,
          })) as never,
          log: (m: string) => logged.push(m),
          error: (m: string) => loggedErr.push(m),
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(Error)
    expect(String((thrown as Error).message)).toMatch(/aborted/)
    expect(closes).toBe(1)
    expect(logged).toHaveLength(1)
    expect(JSON.parse(logged[0]!)['outcome']).toBe('aborted')
    expect(loggedErr.join('\n')).toMatch(/aborted/i)
  })

  test('static unsupported-piece prints whitelisted reason, no identifiers, nonzero via static throw', async () => {
    const secret = 'SECRETABC123'
    let closes = 0
    const logged: string[] = []
    const loggedErr: string[] = []
    let thrown: unknown
    try {
      await runPlayInitial(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000 },
        {
          connect: (async () =>
            ({
              close: () => {
                closes++
              },
            }) as never) as never,
          play: (async () => {
            throw new PlayLStaticError('unsupported-piece', `private detail ${secret}`)
          }) as never,
          log: (m: string) => logged.push(m),
          error: (m: string) => loggedErr.push(m),
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(PlayLStaticError)
    expect((thrown as PlayLStaticError).reason).toBe('unsupported-piece')
    expect((thrown as Error).message).not.toContain(secret)
    expect(closes).toBe(1)
    expect(logged).toHaveLength(0)
    expect(loggedErr.join('\n')).toContain('unsupported-piece')
    for (const text of [...loggedErr, ...logged]) {
      expect(text).not.toContain(secret)
      expect(text).not.toContain('127.0.0.1')
      expect(text).not.toContain('ws://')
    }
    expect(String((thrown as Error).message)).not.toContain(secret)
  })

  test('unexpected CDP/dispatch errors map to generic failure, close safely', async () => {
    const secret = 'SECRETXYZ999'
    for (const failure of [
      async () => {
        throw new Error(`evil dispatch boom ${secret}`)
      },
      async () => {
        throw new Error('evil reader')
      },
    ]) {
      let closes = 0
      const loggedErr: string[] = []
      const logged: string[] = []
      let thrown: unknown
      try {
        await runPlayInitial(
          { debugPort: 9222, targetId: 'ABC', serverPort: 3000 },
          {
            connect: (async () =>
              ({
                close: () => {
                  closes++
                },
              }) as never) as never,
            play: failure as never,
            log: (m: string) => logged.push(m),
            error: (m: string) => loggedErr.push(m),
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(String((thrown as Error).message)).toBe('play-initial failed')
      expect(loggedErr.join('\n')).toContain('play-initial failed')
      for (const text of [...loggedErr, ...logged]) {
        expect(text).not.toContain(secret)
        expect(text).not.toContain('evil')
      }
      expect(closes).toBe(1)
      expect(logged).toHaveLength(0)
    }
    {
      const loggedErr: string[] = []
      let thrown: unknown
      try {
        await runPlayInitial(
          { debugPort: 9222, targetId: 'ABC', serverPort: 3000 },
          {
            connect: (async () => {
              throw new Error(`connect boom ${secret}`)
            }) as never,
            log: () => {},
            error: (m: string) => loggedErr.push(m),
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(String((thrown as Error).message)).toBe('play-initial failed')
      expect(loggedErr.join('\n')).not.toContain(secret)
    }
  })

  test('unknown q (and rotated q) with real play sends zero keys, closes once, static nonzero', async () => {
    for (const r of [0, 1]) {
      const methods: string[] = []
      let closes = 0
      const snapshot = initialSnapshot('q', 4, 0)
      snapshot.falling.r = r
      const fakeCdp = {
        send: async (method: string) => {
          methods.push(method)
          return { result: { type: 'object', value: structuredClone(snapshot) } }
        },
        close: () => {
          closes++
        },
      }
      const logged: string[] = []
      const loggedErr: string[] = []
      let thrown: unknown
      try {
        await runPlayInitial(
          { debugPort: 9222, targetId: 'ABC', serverPort: 3000 },
          {
            connect: (async () => fakeCdp) as never,
            log: (m: string) => logged.push(m),
            error: (m: string) => loggedErr.push(m),
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(PlayLStaticError)
      expect((thrown as PlayLStaticError).reason).toBe('unsupported-piece')
      expect(methods.some((m) => m.startsWith('Input.'))).toBe(false)
      expect(closes).toBe(1)
      expect(logged).toHaveLength(0)
      expect(loggedErr.join('\n')).toContain('unsupported-piece')
    }
  })
})

describe('play-initial real loopback fake CDP mock (real connect + real play)', () => {
  test('t on real stack follows plan moves then one Space pair and reports placed', async () => {
    const base = initialSnapshot('t', 4, 0)
    let placed = false
    let fakeX = 4
    let peer: import('bun').ServerWebSocket<unknown> | undefined
    const requests: Array<{ id: number; method: string; params: Record<string, unknown> }> = []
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
            const value = placed
              ? {
                  ...structuredClone(base),
                  piecesPlaced: 1,
                  falling: { type: 'j', r: 0, x: fakeX, y: 20, hy: 20 },
                }
              : {
                  ...structuredClone(base),
                  falling: { type: 't', r: 0, x: fakeX, y: 20, hy: 20 },
                }
            ws.send(
              JSON.stringify({ id: request.id, result: { result: { type: 'object', value } } }),
            )
          } else {
            const params = (request.params ?? {}) as Record<string, unknown>
            if (params['type'] === 'keyDown') {
              if (params['code'] === 'ArrowRight') fakeX += 1
              else if (params['code'] === 'ArrowLeft') fakeX -= 1
              else if (params['code'] === 'Space') placed = true
            }
            ws.send(JSON.stringify({ id: request.id, result: {} }))
          }
        },
      },
    })
    const logged: string[] = []
    const loggedErr: string[] = []
    try {
      if (!server.port) throw new Error('mock CDP failed to bind')
      await runPlayInitial(
        { debugPort: server.port, targetId: 'ABCDEF', serverPort: 3000 },
        { log: (m: string) => logged.push(m), error: (m: string) => loggedErr.push(m) },
      )
      expect(logged).toHaveLength(1)
      const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
      expect(parsed['outcome']).toBe('placed')
      expect(parsed).toEqual({
        outcome: 'placed',
        moves: expect.any(Number),
        targetX: expect.any(Number),
        startX: 4,
      })
      const text = logged[0]!
      expect(text).not.toContain('"board"')
      expect(text).not.toContain('ABCDEF')
      expect(text).not.toContain('127.0.0.1')
      const inputs = requests.filter((r) => r.method === 'Input.dispatchKeyEvent')
      // Moves (if any) as balanced Arrow pairs plus exactly one trailing Space pair.
      expect(inputs.length % 2).toBe(0)
      expect(inputs.length).toBeGreaterThanOrEqual(2)
      expect(inputs.slice(-2).map((r) => r.params['type'])).toEqual(['keyDown', 'keyUp'])
      expect(inputs.slice(-2).map((r) => r.params['code'])).toEqual(['Space', 'Space'])
      for (let i = 0; i < inputs.length; i += 2) {
        expect(inputs[i]!.params['type']).toBe('keyDown')
        expect(inputs[i + 1]!.params['type']).toBe('keyUp')
        expect(inputs[i + 1]!.params['code']).toBe(inputs[i]!.params['code'])
      }
      expect(fakeX).toBe(parsed['targetX'] as number)
    } finally {
      peer?.close()
      server.stop(true)
    }
  })

  test('z on real stack follows real plan then one Space pair and reports placed', async () => {
    const base = initialSnapshot('z', 4, 0)
    let placed = false
    let fakeX = 4
    let peer: import('bun').ServerWebSocket<unknown> | undefined
    const requests: Array<{ id: number; method: string; params: Record<string, unknown> }> = []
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
            const value = placed
              ? {
                  ...structuredClone(base),
                  piecesPlaced: 1,
                  falling: { type: 't', r: 0, x: fakeX, y: 20, hy: 20 },
                }
              : {
                  ...structuredClone(base),
                  falling: { type: 'z', r: 0, x: fakeX, y: 20, hy: 20 },
                }
            ws.send(
              JSON.stringify({ id: request.id, result: { result: { type: 'object', value } } }),
            )
          } else {
            const params = (request.params ?? {}) as Record<string, unknown>
            if (params['type'] === 'keyDown') {
              if (params['code'] === 'ArrowRight') fakeX += 1
              else if (params['code'] === 'ArrowLeft') fakeX -= 1
              else if (params['code'] === 'Space') placed = true
            }
            ws.send(JSON.stringify({ id: request.id, result: {} }))
          }
        },
      },
    })
    const logged: string[] = []
    const loggedErr: string[] = []
    try {
      if (!server.port) throw new Error('mock CDP failed to bind')
      await runPlayInitial(
        { debugPort: server.port, targetId: 'ABCDEF', serverPort: 3000 },
        { log: (m: string) => logged.push(m), error: (m: string) => loggedErr.push(m) },
      )
      expect(logged).toHaveLength(1)
      const parsed = JSON.parse(logged[0]!) as Record<string, unknown>
      expect(parsed['outcome']).toBe('placed')
      expect(parsed).toEqual({
        outcome: 'placed',
        moves: expect.any(Number),
        targetX: expect.any(Number),
        startX: 4,
      })
      const inputs = requests.filter((r) => r.method === 'Input.dispatchKeyEvent')
      expect(inputs.length % 2).toBe(0)
      expect(inputs.length).toBeGreaterThanOrEqual(2)
      expect(inputs.length).toBeLessThanOrEqual(18)
      expect(inputs.slice(-2).map((r) => r.params['code'])).toEqual(['Space', 'Space'])
      expect(fakeX).toBe(parsed['targetX'] as number)
      // z target stays inside its 1..8 shape range.
      expect(parsed['targetX']).toBeGreaterThanOrEqual(1)
      expect(parsed['targetX']).toBeLessThanOrEqual(8)
    } finally {
      peer?.close()
      server.stop(true)
    }
  })
})

describe('play-initial module honesty + other commands preserved', () => {
  test('module has no import side effects, no bot by default', async () => {
    const text = await Bun.file(new URL('./play-initial-cli.ts', import.meta.url)).text()
    expect(text).not.toContain('import.meta.main')
    expect(text).not.toContain('process.argv')
    expect(text).not.toMatch(/new Function\(/)
    expect(text).toContain('connectLocalCdp')
    expect(text).toContain('playOneObservedInitial')
    expect(text).toContain('already-connected')
    expect(text).toContain('always')
    expect(text).toContain('close')
    expect(text).toContain('PlayLStaticError')
    expect(text).toContain('unsupported-piece')
    expect(text).toContain('j/l/s/i/t/o/z')
    expect(text).not.toContain('examples/drive-bot')
    expect(text).not.toContain('at most 1' + '6')
  })

  test('browser commands expose their own help', async () => {
    const log2 = spyOn(console, 'log').mockImplementation(() => {})
    try {
      await main(['bot', '--help'])
      expect(log2.mock.calls.map((a) => String(a[0])).join('\n')).toMatch(
        /Usage: bun run browser:bot/,
      )
    } finally {
      log2.mockRestore()
    }
    const log3 = spyOn(console, 'log').mockImplementation(() => {})
    try {
      await main(['observe-board', '--help'])
      expect(log3.mock.calls.map((a) => String(a[0])).join('\n')).toContain('--debug-port')
    } finally {
      log3.mockRestore()
    }
    const log4 = spyOn(console, 'log').mockImplementation(() => {})
    try {
      await main(['play-l', '--help'])
      expect(log4.mock.calls.map((a) => String(a[0])).join('\n')).toContain('--debug-port')
    } finally {
      log4.mockRestore()
    }
    const root = await Bun.file(new URL('./index.ts', import.meta.url)).text()
    expect(root).toContain('play-initial')
    expect(root).toContain('PLAY_INITIAL_HELP')
    expect(root).toContain('parsePlayInitialArgs')
    expect(root).toContain('runPlayInitial')
    // play-l wiring untouched.
    expect(root).toContain('play-l')
    expect(root).toContain('PLAY_L_HELP')
    expect(root).toContain('parsePlayLArgs')
    expect(root).toContain('runPlayL')
  })
})
