import { describe, expect, spyOn, test } from 'bun:test'
import { runBrowserTools as main } from './index'
import { PLAY_L_HELP, parsePlayLArgs, runPlayL } from './play-l-cli'
import { PlayLStaticError } from './bot-play-l'

function emptyBoard(): unknown[][] {
  return Array.from({ length: 40 }, () => Array.from({ length: 10 }, () => null as unknown))
}

function lSnapshot(x = 4, piecesPlaced = 0) {
  return {
    board: emptyBoard(),
    falling: { type: 'l', r: 0, x, y: 20, hy: 20 },
    piecesPlaced,
  }
}

describe('play-l args (reject before socket)', () => {
  test('requires exactly three unique flags', () => {
    expect(
      parsePlayLArgs(['--debug-port', '9222', '--target-id', 'ABC', '--server-port', '3000']),
    ).toEqual({ debugPort: 9222, targetId: 'ABC', serverPort: 3000 })
    // Missing.
    expect(() => parsePlayLArgs(['--debug-port', '9222'])).toThrow('required argument missing')
    expect(() => parsePlayLArgs([])).toThrow()
    // Duplicate.
    expect(() =>
      parsePlayLArgs([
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
    // Unknown flag.
    expect(() =>
      parsePlayLArgs(['--unknown-flag', '1', '--target-id', 'A', '--server-port', '1']),
    ).toThrow()
    // Extra token / value starting with --.
    expect(() =>
      parsePlayLArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        'extra',
      ]),
    ).toThrow()
    // Unsafe ports.
    for (const bad of ['0', '99999', '65536', '-1', '1.5', 'abc', '01', '']) {
      expect(() =>
        parsePlayLArgs(['--debug-port', bad, '--target-id', 'ABC', '--server-port', '3000']),
      ).toThrow()
    }
    for (const bad of ['0', '99999', 'notaport']) {
      expect(() =>
        parsePlayLArgs(['--debug-port', '9222', '--target-id', 'ABC', '--server-port', bad]),
      ).toThrow()
    }
    // Bad target ids (same regex as observe-board).
    for (const bad of ['', 'x'.repeat(129), 'has space', 'semi;colon', 'slash/x']) {
      expect(() =>
        parsePlayLArgs(['--debug-port', '9222', '--target-id', bad, '--server-port', '3000']),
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
        parsePlayLArgs(args)
        expect.unreachable()
      } catch (error) {
        expect(String(error instanceof Error ? error.message : error)).not.toContain(secret)
        expect(String(error instanceof Error ? error.message : error)).not.toContain('ws://')
        expect(String(error instanceof Error ? error.message : error)).not.toContain('127.0.0.1')
      }
    }
  })

  test('main rejects invalid play-l args before any socket', async () => {
    const secret = 'SECRETXYZ999'
    const err = spyOn(console, 'error').mockImplementation(() => {})
    // Guard sockets: validation must throw first without network.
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
          'play-l',
          '--debug-port',
          'notaport',
          '--target-id',
          secret,
          '--server-port',
          '3000',
        ]),
      ).rejects.toThrow()
      await expect(
        main(['play-l', '--debug-port', '9222', '--target-id', secret, '--server-port', '99999']),
      ).rejects.toThrow()
      await expect(main(['play-l', '--debug-port', '9222'])).rejects.toThrow()
      await expect(
        main([
          'play-l',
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
        runPlayL(bad as never, {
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

describe('play-l --help (standalone, no network)', () => {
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
      await main(['play-l', '--help'])
      const help = log.mock.calls.map((a) => String(a[0])).join('\n')
      expect(help).toContain('--debug-port')
      expect(help).toContain('--target-id')
      expect(help).toContain('--server-port')
      expect(help).toMatch(/experimental/i)
      expect(help).toMatch(/manually/i)
      expect(help).toMatch(/custom match/i)
      expect(help).toMatch(/ONE falling L r0/i)
      expect(help).toMatch(/no keys/i)
      expect(help).toMatch(/no rotate/i)
      expect(help).toMatch(/no other\s+piece/i)
      expect(help).toMatch(/no fallback/i)
      expect(help).toMatch(/Keys ARE sent/i)
      expect(help).toMatch(/seven/i)
      expect(help).toMatch(/Space/i)
      expect(help).toMatch(/approximate/i)
      expect(help).toMatch(/static/i)
      expect(help).toMatch(/confirmation timing/i)
      expect(help).toMatch(/gravity/i)
      expect(help).toMatch(/heuristic/i)
      expect(help).toMatch(/disposable/i)
      expect(help).toMatch(/isolated/i)
      expect(help).toMatch(/official/i)
      expect(help).toMatch(/unauthenticated/i)
      expect(help).toMatch(/race/i)
      expect(help).toMatch(/manipulated/i)
      expect(help).toMatch(/no guarantee of isolation\/authenticity\/physics/i)
      expect(help).toContain('Host with serve on 127.0.0.1')
      expect(fetchSpy.mock.calls.length).toBe(0)
      expect(sockets).toBe(0)
      expect(PLAY_L_HELP).toContain('--debug-port')
    } finally {
      log.mockRestore()
      fetchSpy.mockRestore()
      globalThis.WebSocket = WS
    }
  })
})

describe('play-l runner (injected transport: one connect/close)', () => {
  test('placed success: one connection/close, sanitized JSON only', async () => {
    let connects = 0
    let closes = 0
    const logged: string[] = []
    const loggedErr: string[] = []
    const result = { outcome: 'placed', moves: 2, targetX: 6, startX: 4 } as const
    await runPlayL(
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
    await runPlayL(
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
    expect(calls).toBe(1) // never retries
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
      await runPlayL(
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

  test('static error prints whitelisted reason, no identifiers, nonzero via static throw', async () => {
    const secret = 'SECRETABC123'
    let closes = 0
    const logged: string[] = []
    const loggedErr: string[] = []
    let thrown: unknown
    try {
      await runPlayL(
        { debugPort: 9222, targetId: secret, serverPort: 3000 },
        {
          connect: (async () =>
            ({
              close: () => {
                closes++
              },
            }) as never) as never,
          play: (async () => {
            throw new PlayLStaticError('not-l', `private detail ${secret}`)
          }) as never,
          log: (m: string) => logged.push(m),
          error: (m: string) => loggedErr.push(m),
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(PlayLStaticError)
    expect((thrown as PlayLStaticError).reason).toBe('not-l')
    expect((thrown as Error).message).not.toContain(secret)
    expect(closes).toBe(1)
    expect(logged).toHaveLength(0)
    expect(loggedErr.join('\n')).toContain('not-l')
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
        await runPlayL(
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
      expect(String((thrown as Error).message)).toBe('play-l failed')
      expect(loggedErr.join('\n')).toContain('play-l failed')
      for (const text of [...loggedErr, ...logged]) {
        expect(text).not.toContain(secret)
        expect(text).not.toContain('evil')
      }
      expect(closes).toBe(1)
      expect(logged).toHaveLength(0)
    }
    // Connect failure also maps generic and never leaks.
    {
      const loggedErr: string[] = []
      let thrown: unknown
      try {
        await runPlayL(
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
      expect(String((thrown as Error).message)).toBe('play-l failed')
      expect(loggedErr.join('\n')).not.toContain(secret)
    }
  })

  test('non-L with real play sends zero keys, closes once, static nonzero', async () => {
    const methods: string[] = []
    let closes = 0
    const snapshot = {
      board: emptyBoard(),
      falling: { type: 't', r: 0, x: 4, y: 20, hy: 20 },
      piecesPlaced: 0,
    }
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
      await runPlayL(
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
    expect((thrown as PlayLStaticError).reason).toBe('not-l')
    expect(methods.some((m) => m.startsWith('Input.'))).toBe(false)
    expect(closes).toBe(1)
    expect(logged).toHaveLength(0)
    expect(loggedErr.join('\n')).toContain('not-l')
  })
})

describe('play-l real loopback fake CDP mock (real connect + real play)', () => {
  test('zero-move L on real stack sends one Space pair and reports placed', async () => {
    const base = lSnapshot(8, 0)
    let placed = false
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
                  falling: { type: 't', r: 0, x: 4, y: 20, hy: 20 },
                }
              : structuredClone(base)
            ws.send(
              JSON.stringify({ id: request.id, result: { result: { type: 'object', value } } }),
            )
          } else {
            const params = (request.params ?? {}) as Record<string, unknown>
            if (params['code'] === 'Space' && params['type'] === 'keyDown') placed = true
            ws.send(JSON.stringify({ id: request.id, result: {} }))
          }
        },
      },
    })
    const logged: string[] = []
    const loggedErr: string[] = []
    try {
      if (!server.port) throw new Error('mock CDP failed to bind')
      await runPlayL(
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
        startX: 8,
      })
      const text = logged[0]!
      expect(text).not.toContain('"board"')
      expect(text).not.toContain('ABCDEF')
      expect(text).not.toContain('127.0.0.1')
      // Static not-L would have zero keys; here exactly one Space pair is sent.
      const inputs = requests.filter((r) => r.method === 'Input.dispatchKeyEvent')
      expect(inputs.length).toBe(2)
      expect(inputs[0]!.params['type']).toBe('keyDown')
      expect(inputs[1]!.params['type']).toBe('keyUp')
      expect(inputs[0]!.params['code']).toBe('Space')
    } finally {
      peer?.close()
      server.stop(true)
    }
  })
})

describe('play-l module honesty + old behavior preserved', () => {
  test('module has no import side effects, no bot by default', async () => {
    const text = await Bun.file(new URL('./play-l-cli.ts', import.meta.url)).text()
    expect(text).not.toContain('import.meta.main')
    expect(text).not.toContain('process.argv')
    expect(text).not.toMatch(/new Function\(/)
    expect(text).toContain('connectLocalCdp')
    expect(text).toContain('playOneObservedL')
    expect(text).toContain('already-connected')
    expect(text).toContain('always')
    expect(text).toContain('close')
    expect(text).toContain('PlayLStaticError')
    expect(text).not.toContain('examples/drive-bot')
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
    const root = await Bun.file(new URL('./index.ts', import.meta.url)).text()
    expect(root).toContain('play-l')
    expect(root).toContain('PLAY_L_HELP')
    expect(root).toContain('parsePlayLArgs')
    expect(root).toContain('runPlayL')
  })
})
