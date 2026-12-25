import { describe, expect, spyOn, test } from 'bun:test'
import { runBrowserTools as main } from './index'
import { BOARD_BOT_HELP, parseBoardBotArgs, runBoardBot } from './board-bot-cli'

function emptyBoard(): unknown[][] {
  return Array.from({ length: 40 }, () => Array.from({ length: 10 }, () => null as unknown))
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

describe('bot-board args (reject before socket)', () => {
  test('requires four unique flags plus optional interval with defaults and bounds', () => {
    expect(
      parseBoardBotArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '3',
      ]),
    ).toEqual({ debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 3, intervalMs: 1000 })
    expect(
      parseBoardBotArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '3',
        '--interval-ms',
        '500',
      ]),
    ).toEqual({ debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 3, intervalMs: 500 })
    // Missing required.
    expect(() => parseBoardBotArgs(['--debug-port', '9222'])).toThrow('required argument missing')
    expect(() => parseBoardBotArgs([])).toThrow()
    expect(() =>
      parseBoardBotArgs(['--debug-port', '9222', '--target-id', 'ABC', '--server-port', '3000']),
    ).toThrow('required argument missing')
    // Duplicate rejects (including interval).
    expect(() =>
      parseBoardBotArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '2',
        '--cycles',
        '2',
      ]),
    ).toThrow()
    expect(() =>
      parseBoardBotArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '2',
        '--interval-ms',
        '500',
        '--interval-ms',
        '500',
      ]),
    ).toThrow()
    // Unknown flag / extra token / value starting with --.
    expect(() =>
      parseBoardBotArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'A',
        '--server-port',
        '3000',
        '--cycles',
        '2',
        '--unknown-flag',
        '1',
      ]),
    ).toThrow()
    expect(() =>
      parseBoardBotArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '2',
        'extra',
      ]),
    ).toThrow()
    expect(() =>
      parseBoardBotArgs([
        '--debug-port',
        '--target-id',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '2',
      ]),
    ).toThrow()
    // No unlimited: cycles is always a bounded integer, never a flag without value.
    expect(() =>
      parseBoardBotArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        'unlimited',
      ]),
    ).toThrow()
    // Non-canonical numerics.
    for (const bad of ['0', '99999', '65536', '-1', '1.5', 'abc', '01', '']) {
      expect(() =>
        parseBoardBotArgs([
          '--debug-port',
          bad,
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--cycles',
          '2',
        ]),
      ).toThrow()
    }
    for (const bad of ['0', '99999', 'notaport']) {
      expect(() =>
        parseBoardBotArgs([
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          bad,
          '--cycles',
          '2',
        ]),
      ).toThrow()
    }
    for (const bad of ['0', '101', '1000', '-1', '1.5', 'unlimited', '01', 'abc', '']) {
      expect(() =>
        parseBoardBotArgs([
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--cycles',
          bad,
        ]),
      ).toThrow()
    }
    // Interval bounds 250..10000, canonical only.
    for (const bad of ['249', '10001', '1.5', 'abc', '01', '-1', '0']) {
      expect(() =>
        parseBoardBotArgs([
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--cycles',
          '2',
          '--interval-ms',
          bad,
        ]),
      ).toThrow()
    }
    expect(
      parseBoardBotArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '100',
        '--interval-ms',
        '250',
      ]).intervalMs,
    ).toBe(250)
    expect(
      parseBoardBotArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '1',
        '--interval-ms',
        '10000',
      ]).intervalMs,
    ).toBe(10000)
    // Bad target ids (same regex as observe-board).
    for (const bad of ['', 'x'.repeat(129), 'has space', 'semi;colon', 'slash/x']) {
      expect(() =>
        parseBoardBotArgs([
          '--debug-port',
          '9222',
          '--target-id',
          bad,
          '--server-port',
          '3000',
          '--cycles',
          '2',
        ]),
      ).toThrow()
    }
  })

  test('leaks no identifiers in diagnostics', () => {
    const secret = 'SECRETABC123'
    const cases: string[][] = [
      ['--debug-port', 'notaport', '--target-id', secret, '--server-port', '3000', '--cycles', '2'],
      ['--debug-port', '9222', '--target-id', secret, '--server-port', '99999', '--cycles', '2'],
      ['--debug-port', '9222', '--target-id', 'bad id!', '--server-port', '3000', '--cycles', '2'],
      [
        '--debug-port',
        '9222',
        '--target-id',
        secret,
        '--server-port',
        '3000',
        '--cycles',
        'unlimited',
      ],
    ]
    for (const args of cases) {
      try {
        parseBoardBotArgs(args)
        expect.unreachable()
      } catch (error) {
        expect(String(error instanceof Error ? error.message : error)).not.toContain(secret)
        expect(String(error instanceof Error ? error.message : error)).not.toContain('ws://')
        expect(String(error instanceof Error ? error.message : error)).not.toContain('127.0.0.1')
      }
    }
  })

  test('main rejects invalid bot-board args before any socket', async () => {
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
          'bot-board',
          '--debug-port',
          'notaport',
          '--target-id',
          secret,
          '--server-port',
          '3000',
          '--cycles',
          '2',
        ]),
      ).rejects.toThrow()
      await expect(
        main([
          'bot-board',
          '--debug-port',
          '9222',
          '--target-id',
          secret,
          '--server-port',
          '99999',
          '--cycles',
          '2',
        ]),
      ).rejects.toThrow()
      await expect(main(['bot-board', '--debug-port', '9222'])).rejects.toThrow()
      await expect(
        main([
          'bot-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--cycles',
          '2',
          '--cycles',
          '2',
        ]),
      ).rejects.toThrow()
      await expect(
        main([
          'bot-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--cycles',
          'unlimited',
        ]),
      ).rejects.toThrow()
      expect(sockets).toBe(0)
    } finally {
      globalThis.WebSocket = WS
      err.mockRestore()
    }
  })

  test('programmatic options validated before any socket or listener', async () => {
    for (const bad of [
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 1000, extra: 1 },
      { debugPort: 0, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 1000 },
      { debugPort: 9222, targetId: 'bad id!', serverPort: 3000, cycles: 2, intervalMs: 1000 },
      { debugPort: 9222, targetId: 'ABC', serverPort: 99999, cycles: 2, intervalMs: 1000 },
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 0, intervalMs: 1000 },
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 101, intervalMs: 1000 },
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 249 },
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 10001 },
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2 },
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, intervalMs: 1000 },
      null,
      [],
      'x',
    ] as unknown[]) {
      let connects = 0
      const fake = makeFakeProcess()
      await expect(
        runBoardBot(bad as never, {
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
      expect(fake.offCalls).toBe(0)
    }
  })
})

describe('bot-board --help (standalone, no network)', () => {
  test('prints without socket and explains honest constraints', async () => {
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
      await main(['bot-board', '--help'])
      const help = log.mock.calls.map((a) => String(a[0])).join('\n')
      expect(help).toContain('--debug-port')
      expect(help).toContain('--target-id')
      expect(help).toContain('--server-port')
      expect(help).toContain('--cycles')
      expect(help).toContain('--interval-ms')
      expect(help).toMatch(/experimental/i)
      expect(help).toMatch(/manually/i)
      expect(help).toMatch(/custom match/i)
      expect(help).toContain('Host with serve on 127.0.0.1')
      expect(help).toMatch(/ACTUALLY SENDS keyboard/)
      expect(help).toMatch(/hard drops/i)
      expect(help).toMatch(/not a simulation/i)
      expect(help).toMatch(/seven provisional/i)
      expect(help).toMatch(/j\/l\/s\/i\/t\/o\/z/)
      expect(help).toMatch(/r=0|r0/)
      expect(help).toMatch(/no rotation/i)
      expect(help).toMatch(/no holds/i)
      expect(help).toMatch(/no fallback/i)
      expect(help).toMatch(/delay.*between/i)
      expect(help).toMatch(/capped/i)
      expect(help).toMatch(/1\.\.100/)
      expect(help).toMatch(/never\s+unlimited/i)
      expect(help).toMatch(/not a full game/i)
      expect(help).toMatch(/incoming garbage/i)
      expect(help).toMatch(/line clears?/i)
      expect(help).toMatch(/physics/i)
      expect(help).toMatch(/score/i)
      expect(help).toMatch(/official compatibility/i)
      expect(help).toMatch(/unverified/i)
      expect(help).toMatch(/per-_AttachLocal/)
      expect(help).toMatch(/liveness hint/i)
      expect(help).toMatch(/not a match ID/i)
      expect(help).toMatch(/not\s+authentication/i)
      expect(help).toMatch(/observed token change/i)
      expect(help).toMatch(/forged/i)
      expect(help).toMatch(/reload/i)
      expect(help).toMatch(/collid/i)
      expect(help).toMatch(/read-to-keydown/i)
      expect(help).toMatch(/no promise.*post-rematch input/i)
      expect(help).toMatch(/not a security boundary/i)
      expect(help).toMatch(/network-isolated/i)
      expect(help).toMatch(/disposable/i)
      expect(help).toMatch(/never use official/i)
      expect(help).toMatch(/--no-on-demand-assets/)
      expect(help).toMatch(/NOT\s+browser isolation/)
      expect(help).toMatch(/SIGINT/)
      expect(help).toMatch(/removed afterwards/i)
      expect(help).toMatch(/cannot.*interrupt/i)
      expect(help).toMatch(/hung CDP action/i)
      expect(help).toMatch(/no hard security claim/i)
      expect(help).toMatch(/unconfirmed/i)
      expect(help).toMatch(/Space[\s\S]*might already have been sent/i)
      expect(help).toMatch(/must never be retried/i)
      expect(help).toMatch(/completed\/cancelled\/aborted\/unconfirmed\/error/)
      expect(help).toMatch(/sandbox/i)
      expect(help).toMatch(/3 pieces/i)
      expect(help).toMatch(/gravity/i)
      expect(help).toMatch(/earlier built bot-board[\s\S]*one isolated browser run/i)
      expect(fetchSpy.mock.calls.length).toBe(0)
      expect(sockets).toBe(0)
      expect(BOARD_BOT_HELP).toContain('--debug-port')
    } finally {
      log.mockRestore()
      fetchSpy.mockRestore()
      globalThis.WebSocket = WS
    }
  })
})

describe('bot-board runner (injected transport: one connect/close, whitelist)', () => {
  test('completed success: one connection/close, sanitized JSON only, handler removed', async () => {
    let connects = 0
    let closes = 0
    let runs = 0
    const logged: string[] = []
    const loggedErr: string[] = []
    const fake = makeFakeProcess()
    await runBoardBot(
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 3, intervalMs: 1000 },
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
        runMatch: (async (_cdp: unknown, port: unknown, opts: unknown) => {
          runs++
          expect(port).toBe(3000)
          expect((opts as { cycles: number }).cycles).toBe(3)
          expect((opts as { delayMs: number }).delayMs).toBe(1000)
          return { placed: 3, attempts: 3, reason: 'completed' }
        }) as never,
        log: (m: string) => logged.push(m),
        error: (m: string) => loggedErr.push(m),
        processLike: fake,
      },
    )
    expect(connects).toBe(1)
    expect(runs).toBe(1)
    expect(closes).toBe(1)
    expect(fake.onCalls).toBe(1)
    expect(fake.offCalls).toBe(1)
    expect(fake.listeners.size).toBe(0)
    expect(logged).toHaveLength(1)
    expect(JSON.parse(logged[0]!)).toEqual({ placed: 3, attempts: 3, reason: 'completed' })
    expect(Object.keys(JSON.parse(logged[0]!))).toEqual(['placed', 'attempts', 'reason'])
    const text = logged[0]!
    expect(text).not.toContain('"board"')
    expect(text).not.toContain('"snapshot"')
    expect(text).not.toContain('"token"')
    expect(text).not.toContain('127.0.0.1')
    expect(text).not.toContain('ws://')
    expect(text).not.toContain('ABC')
  })

  test('output whitelist rejects malicious injected extra fields', async () => {
    const secret = 'SECRETTOKENabcdef0123456789abcdef'
    const logged: string[] = []
    const loggedErr: string[] = []
    const fake = makeFakeProcess()
    let closes = 0
    await runBoardBot(
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 500 },
      {
        connect: (async () =>
          ({
            close: () => {
              closes++
            },
          }) as never) as never,
        runMatch: (async () => ({
          placed: 2,
          attempts: 2,
          reason: 'completed',
          board: [[secret]],
          snapshot: { evil: secret },
          token: secret,
          targetId: 'ABC',
          url: 'ws://127.0.0.1:9222/evil',
          username: 'evil',
          credential: secret,
        })) as never,
        log: (m: string) => logged.push(m),
        error: (m: string) => loggedErr.push(m),
        processLike: fake,
      },
    )
    expect(logged).toHaveLength(1)
    // Manually reconstructed: exactly three whitelisted fields.
    expect(JSON.parse(logged[0]!)).toEqual({ placed: 2, attempts: 2, reason: 'completed' })
    expect(Object.keys(JSON.parse(logged[0]!)).sort()).toEqual(['attempts', 'placed', 'reason'])
    for (const text of [...logged, ...loggedErr]) {
      expect(text).not.toContain(secret)
      expect(text).not.toContain('evil')
      expect(text).not.toContain('ws://')
      expect(text).not.toContain('ABC')
    }
    expect(closes).toBe(1)
    expect(fake.offCalls).toBe(1)
  })

  test('invalid result fails closed with generic error, one call, no retry', async () => {
    for (const bad of [
      undefined,
      null,
      42,
      'completed',
      [],
      {},
      { placed: 1, attempts: 1 },
      { placed: 1, attempts: 1, reason: 'bogus' },
      { placed: '1', attempts: 1, reason: 'completed' },
      { placed: -1, attempts: 1, reason: 'completed' },
      { placed: 101, attempts: 101, reason: 'completed' },
      { placed: 2, attempts: 1, reason: 'completed' },
      { placed: 1, attempts: 5, reason: 'completed' },
      { placed: 1.5, attempts: 1, reason: 'completed' },
      { placed: 1, attempts: 1, reason: 'COMPLETED' },
    ]) {
      let runs = 0
      let closes = 0
      const logged: string[] = []
      const loggedErr: string[] = []
      const fake = makeFakeProcess()
      const secret = 'SECRETFAIL7'
      let thrown: unknown
      try {
        await runBoardBot(
          { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 500 },
          {
            connect: (async () =>
              ({
                close: () => {
                  closes++
                },
              }) as never) as never,
            runMatch: (async () => {
              runs++
              return bad
            }) as never,
            log: (m: string) => logged.push(m),
            error: (m: string) => loggedErr.push(m),
            processLike: fake,
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(Error)
      expect(String((thrown as Error).message)).toBe('bot-board failed')
      expect(runs).toBe(1)
      expect(closes).toBe(1)
      expect(fake.offCalls).toBe(1)
      expect(logged).toHaveLength(0)
      expect(loggedErr.join('\n')).toContain('bot-board failed')
      for (const text of [...logged, ...loggedErr]) {
        expect(text).not.toContain(secret)
        expect(text).not.toContain('127.0.0.1')
      }
    }
  })

  test('four stop reasons are nonzero with static explanatory errors, no repeat', async () => {
    const cases: Array<{ reason: string; match: RegExp; extra: RegExp }> = [
      { reason: 'cancelled', match: /cancelled/i, extra: /never retries/i },
      { reason: 'aborted', match: /aborted/i, extra: /never retries/i },
      { reason: 'unconfirmed', match: /unconfirmed/i, extra: /must not retry/i },
      { reason: 'error', match: /error/i, extra: /never retries/i },
    ]
    for (const { reason, match, extra } of cases) {
      let runs = 0
      let closes = 0
      const logged: string[] = []
      const loggedErr: string[] = []
      const fake = makeFakeProcess()
      let thrown: unknown
      try {
        await runBoardBot(
          { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 500 },
          {
            connect: (async () =>
              ({
                close: () => {
                  closes++
                },
              }) as never) as never,
            runMatch: (async () => {
              runs++
              return reason === 'error'
                ? { placed: 1, attempts: 2, reason }
                : { placed: 0, attempts: 1, reason }
            }) as never,
            log: (m: string) => logged.push(m),
            error: (m: string) => loggedErr.push(m),
            processLike: fake,
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(Error)
      expect(String((thrown as Error).message)).toBe(`bot-board: ${reason}`)
      expect(runs).toBe(1)
      expect(closes).toBe(1)
      expect(fake.offCalls).toBe(1)
      expect(logged).toHaveLength(1)
      expect(JSON.parse(logged[0]!)).toEqual(
        reason === 'error'
          ? { placed: 1, attempts: 2, reason }
          : { placed: 0, attempts: 1, reason },
      )
      expect(loggedErr.join('\n')).toMatch(match)
      expect(loggedErr.join('\n')).toMatch(extra)
      if (reason === 'unconfirmed') {
        expect(loggedErr.join('\n')).toMatch(/Space might already have sent/i)
      }
    }
  })

  test('transport errors map to generic failure with no raw data, close+handler safe', async () => {
    const secret = 'SECRETXYZ999'
    // Connect failure: close never runs, handler still removed.
    {
      const fake = makeFakeProcess()
      const loggedErr: string[] = []
      let thrown: unknown
      try {
        await runBoardBot(
          { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 500 },
          {
            connect: (async () => {
              throw new Error(`connect boom ${secret}`)
            }) as never,
            log: () => {},
            error: (m: string) => loggedErr.push(m),
            processLike: fake,
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(String((thrown as Error).message)).toBe('bot-board failed')
      expect(loggedErr.join('\n')).not.toContain(secret)
      expect(fake.offCalls).toBe(1)
    }
    // Run failure: close runs once, handler removed, no raw data.
    {
      let closes = 0
      const fake = makeFakeProcess()
      const loggedErr: string[] = []
      const logged: string[] = []
      let thrown: unknown
      try {
        await runBoardBot(
          { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 500 },
          {
            connect: (async () =>
              ({
                close: () => {
                  closes++
                },
              }) as never) as never,
            runMatch: (async () => {
              throw new Error(`evil run boom ${secret}`)
            }) as never,
            log: (m: string) => logged.push(m),
            error: (m: string) => loggedErr.push(m),
            processLike: fake,
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(String((thrown as Error).message)).toBe('bot-board failed')
      expect(loggedErr.join('\n')).toContain('bot-board failed')
      for (const text of [...loggedErr, ...logged]) {
        expect(text).not.toContain(secret)
        expect(text).not.toContain('evil')
      }
      expect(closes).toBe(1)
      expect(logged).toHaveLength(0)
      expect(fake.offCalls).toBe(1)
    }
  })

  test('SIGINT listener aborts the run signal and is removed on success/failure', async () => {
    // Success path: listener aborts the same controller passed to the run.
    {
      const fake = makeFakeProcess()
      let seenAborted: boolean | undefined
      await runBoardBot(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 1, intervalMs: 500 },
        {
          connect: (async () => ({ close: () => {} }) as never) as never,
          runMatch: (async (_cdp: unknown, _port: unknown, opts: unknown) => {
            // Simulate a Ctrl-C landing before the first board read.
            fake.lastOn?.()
            fake.lastOn?.()
            seenAborted = (opts as { signal: { aborted: boolean } }).signal.aborted
            if (seenAborted) return { placed: 0, attempts: 0, reason: 'cancelled' }
            return { placed: 1, attempts: 1, reason: 'completed' }
          }) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        },
      ).catch(() => {})
      expect(seenAborted).toBe(true)
      expect(fake.onCalls).toBe(1)
      expect(fake.offCalls).toBe(1)
      expect(fake.listeners.size).toBe(0)
    }
    // Failure path still removes the handler exactly once.
    {
      const fake = makeFakeProcess()
      let thrown: unknown
      try {
        await runBoardBot(
          { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 1, intervalMs: 500 },
          {
            connect: (async () => ({ close: () => {} }) as never) as never,
            runMatch: (async () => ({ placed: 0, attempts: 1, reason: 'aborted' })) as never,
            log: () => {},
            error: () => {},
            processLike: fake,
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(Error)
      expect(fake.onCalls).toBe(1)
      expect(fake.offCalls).toBe(1)
      expect(fake.listeners.size).toBe(0)
    }
  })
})

describe('bot-board proxy reentrancy guards', () => {
  type Cdp = { send: (method: string, params?: Record<string, unknown>) => Promise<unknown> }
  const options = {
    debugPort: 9222,
    targetId: 'ABC',
    serverPort: 3000,
    cycles: 1,
    intervalMs: 500,
    joinRoom: 'ABCD',
    joinWaitMs: 2000,
  }
  const down = { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
  const up = { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
  const origin = { expression: 'location.origin', returnByValue: true }

  async function exercise(mode: 'abort-down' | 'response-reentry' | 'up-reentry') {
    const fake = makeFakeProcess()
    const sent: Array<{ method: string; params?: Record<string, unknown> }> = []
    let closes = 0
    let runs = 0
    let triggered = 0
    let nested: Promise<string> | undefined
    let joinCdp!: Cdp
    const reenter = () => {
      triggered++
      nested = joinCdp.send('Runtime.evaluate', { expression: 'unauthorized' }).then(
        () => 'forwarded',
        () => 'rejected',
      )
    }
    await expect(
      runBoardBot(options, {
        connect: (async () => ({
          send: async (method: string, params?: Record<string, unknown>) => {
            sent.push({ method, params })
            if (method === 'Runtime.evaluate') {
              const result = { type: 'string', value: 'http://127.0.0.1:3000' }
              if (mode === 'response-reentry')
                return {
                  result: new Proxy(result, {
                    getPrototypeOf(target) {
                      if (!triggered) reenter()
                      return Reflect.getPrototypeOf(target)
                    },
                  }),
                }
              return { result }
            }
            return {}
          },
          close: () => {
            closes++
          },
        })) as never,
        join: (async (cdp: Cdp) => {
          joinCdp = cdp
          if (mode === 'abort-down') {
            const params = new Proxy(down, {
              getPrototypeOf(target) {
                if (!triggered) {
                  triggered++
                  fake.lastOn?.()
                }
                return Reflect.getPrototypeOf(target)
              },
            })
            await expect(cdp.send('Input.dispatchKeyEvent', params)).rejects.toThrow()
          } else {
            await cdp.send('Input.dispatchKeyEvent', { ...down })
            fake.lastOn?.()
            await cdp.send('Runtime.evaluate', origin)
            const params =
              mode === 'up-reentry'
                ? new Proxy(up, {
                    getPrototypeOf(target) {
                      if (!triggered) reenter()
                      return Reflect.getPrototypeOf(target)
                    },
                  })
                : { ...up }
            await expect(cdp.send('Input.dispatchKeyEvent', params)).rejects.toThrow()
            expect(await nested).toBe('rejected')
          }
        }) as never,
        runMatch: (async () => {
          runs++
          return { placed: 1, attempts: 1, reason: 'completed' }
        }) as never,
        log: () => {},
        error: () => {},
        processLike: fake,
      }),
    ).rejects.toThrow('bot-board: cancelled')
    expect(triggered).toBe(1)
    expect(runs).toBe(0)
    expect(closes).toBe(1)
    expect(fake.offCalls).toBe(1)
    const inputs = sent.filter(({ method }) => method === 'Input.dispatchKeyEvent')
    expect(inputs.map(({ params }) => params?.['type'])).toEqual(
      mode === 'abort-down' ? [] : ['keyDown'],
    )
    expect(sent.filter(({ method }) => method === 'Runtime.evaluate')).toHaveLength(
      mode === 'abort-down' ? 0 : 1,
    )
  }

  test('SIGINT during keyDown classification blocks transport', async () => {
    await exercise('abort-down')
  })
  test('nested send during origin response verification invalidates it', async () => {
    await exercise('response-reentry')
  })
  test('nested send during keyUp classification invalidates old verification', async () => {
    await exercise('up-reentry')
  })
})

describe('bot-board real loopback fake CDP (two placed pieces, real stack)', () => {
  test('two pieces via real connect plus real match loop complete without leak', async () => {
    const token = '0123456789abcdef0123456789abcdef'
    let placedCount = 0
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
            params?: Record<string, unknown>
          }
          requests.push({ id: request.id, method: request.method, params: request.params ?? {} })
          if (request.method === 'Runtime.evaluate') {
            const snapshot = {
              board: emptyBoard(),
              falling: { type: 't', r: 0, x: fakeX, y: 20, hy: 20 },
              piecesPlaced: placedCount,
            }
            ws.send(
              JSON.stringify({
                id: request.id,
                result: { result: { type: 'object', value: { snapshot, token } } },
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
    const loggedErr: string[] = []
    const fake = makeFakeProcess()
    try {
      if (!server.port) throw new Error('mock CDP failed to bind')
      await runBoardBot(
        {
          debugPort: server.port,
          targetId: 'ABCDEF',
          serverPort: 3000,
          cycles: 2,
          intervalMs: 250,
        },
        {
          log: (m: string) => logged.push(m),
          error: (m: string) => loggedErr.push(m),
          processLike: fake,
        },
      )
      expect(logged).toHaveLength(1)
      expect(JSON.parse(logged[0]!)).toEqual({ placed: 2, attempts: 2, reason: 'completed' })
      expect(Object.keys(JSON.parse(logged[0]!)).sort()).toEqual(['attempts', 'placed', 'reason'])
      const text = logged[0]!
      expect(text).not.toContain(token)
      expect(text).not.toContain('ABCDEF')
      expect(text).not.toContain('127.0.0.1')
      expect(text).not.toContain('"board"')
      expect(text).not.toContain('"snapshot"')
      // Keys were actually sent: at least one Space pair per piece.
      const inputs = requests.filter((r) => r.method === 'Input.dispatchKeyEvent')
      expect(inputs.length).toBeGreaterThanOrEqual(4)
      const spaces = inputs.filter((r) => r.params['code'] === 'Space')
      expect(spaces.length).toBeGreaterThanOrEqual(4)
      expect(placedCount).toBe(2)
      expect(fake.offCalls).toBe(1)
    } finally {
      peer?.close()
      server.stop(true)
    }
  })
})

describe('bot-board module honesty + other commands preserved', () => {
  test('module has no import side effects, no bot by default', async () => {
    const text = await Bun.file(new URL('./board-bot-cli.ts', import.meta.url)).text()
    expect(text).not.toContain('import.meta.main')
    expect(text).not.toContain('process.argv')
    expect(text).not.toMatch(/new Function\(/)
    expect(text).toContain('connectLocalCdp')
    expect(text).toContain('runMatchBoundInitialBot')
    expect(text).toContain('already-connected')
    expect(text).toContain('always')
    expect(text).toContain('close')
    expect(text).toContain('SIGINT')
    expect(text).toContain('AbortController')
    expect(text).toContain('j/l/s/i/t/o/z')
    expect(text).toContain('no rotation')
    expect(text).toContain('no holds')
    expect(text).toContain('no fallback')
    expect(text).toContain('ACTUALLY SENDS')
    expect(text).toContain('hard drops')
    expect(text).toContain('not a simulation')
    expect(text).toContain('capped')
    expect(text).toContain('not a full game')
    expect(text).toContain('liveness hint')
    expect(text).toContain('_AttachLocal')
    expect(text).toContain('not a security boundary')
    expect(text).toContain('NOT')
    expect(text).toContain('browser isolation')
    expect(text).toContain('must not retry')
    expect(text).toContain('Space might already have sent')
    expect(text).toMatch(/earlier built[\s\S]*one isolated browser run/)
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
    const log4 = spyOn(console, 'log').mockImplementation(() => {})
    try {
      await main(['play-l', '--help'])
      expect(log4.mock.calls.map((a) => String(a[0])).join('\n')).toContain('--debug-port')
    } finally {
      log4.mockRestore()
    }
    const log5 = spyOn(console, 'log').mockImplementation(() => {})
    try {
      await main(['play-initial', '--help'])
      expect(log5.mock.calls.map((a) => String(a[0])).join('\n')).toContain('--debug-port')
    } finally {
      log5.mockRestore()
    }
    const root = await Bun.file(new URL('./index.ts', import.meta.url)).text()
    expect(root).toContain('bot-board')
    expect(root).toContain('BOARD_BOT_HELP')
    expect(root).toContain('parseBoardBotArgs')
    expect(root).toContain('runBoardBot')
    // Previous commands untouched.
    expect(root).toContain('play-initial')
    expect(root).toContain('PLAY_INITIAL_HELP')
    expect(root).toContain('parsePlayInitialArgs')
    expect(root).toContain('runPlayInitial')
    expect(root).toContain('play-l')
    expect(root).toContain('PLAY_L_HELP')
    expect(root).toContain('parsePlayLArgs')
    expect(root).toContain('runPlayL')
    expect(root).toContain('observe-board')
    expect(root).toContain('OBSERVE_BOARD_HELP')
  })
})

describe('bot-board join-room args (explicit opt-in only)', () => {
  test('parses lowercase/uppercase, defaults wait, preserves defaults without join', () => {
    expect(
      parseBoardBotArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '3',
        '--join-room',
        'abcd',
      ]),
    ).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 3,
      intervalMs: 1000,
      joinRoom: 'ABCD',
      joinWaitMs: 60000,
    })
    expect(
      parseBoardBotArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '3',
        '--join-room',
        'ABCD',
        '--wait-ms',
        '1000',
      ]),
    ).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 3,
      intervalMs: 1000,
      joinRoom: 'ABCD',
      joinWaitMs: 1000,
    })
    // Default with no new flags preserves exactly the manual behavior shape.
    expect(
      parseBoardBotArgs([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '3',
      ]),
    ).toEqual({ debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 3, intervalMs: 1000 })
  })

  test('rejects invalid/missing/dupes, wait gating and ranges, before connect', () => {
    const base = [
      '--debug-port',
      '9222',
      '--target-id',
      'ABC',
      '--server-port',
      '3000',
      '--cycles',
      '2',
    ]
    for (const bad of [
      [...base, '--join-room', 'ABC'],
      [...base, '--join-room', 'ABCDE'],
      [...base, '--join-room', 'AB12'],
      [...base, '--join-room', 'AB C'],
      [...base, '--join-room', 'ABC1'],
      [...base, '--join-room', ''],
      [...base, '--join-room', 'abcd', '--wait-ms', '999'],
      [...base, '--join-room', 'ABCD', '--wait-ms', '300001'],
      [...base, '--join-room', 'ABCD', '--wait-ms', 'abc'],
      [...base, '--join-room', 'ABCD', '--wait-ms', '01'],
      [...base, '--join-room', 'ABCD', '--wait-ms', '0'],
      [...base, '--wait-ms', '2000'],
      [...base, '--join-room', 'ABCD', '--join-room', 'WXYZ'],
      [...base, '--join-room', 'ABCD', '--wait-ms', '2000', '--wait-ms', '3000'],
      [...base, '--join-room', 'ABCD', '--unknown-flag', '1'],
    ]) {
      expect(() => parseBoardBotArgs(bad)).toThrow()
    }
    // Existing cycles/interval rules unchanged.
    expect(() => parseBoardBotArgs([...base.slice(0, 6), '--cycles', '0'])).toThrow()
    expect(() => parseBoardBotArgs([...base, '--interval-ms', '249'])).toThrow()
  })

  test('leaks no room id in diagnostics', () => {
    const secret = 'QWER'
    for (const args of [
      [
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '2',
        '--join-room',
        'ABC',
      ],
      [
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '2',
        '--join-room',
        'AB12',
      ],
      [
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '2',
        '--join-room',
        secret,
        '--wait-ms',
        '999',
      ],
      [
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '3000',
        '--cycles',
        '2',
        '--wait-ms',
        '2000',
      ],
    ]) {
      try {
        parseBoardBotArgs(args)
        expect.unreachable()
      } catch (error) {
        const text = String(error instanceof Error ? error.message : error)
        expect(text).not.toContain(secret)
        expect(text).not.toContain('ws://')
        expect(text).not.toContain('127.0.0.1')
      }
    }
  })

  test('main rejects invalid join args before any socket', async () => {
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
          'bot-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--cycles',
          '2',
          '--join-room',
          'ABC',
        ]),
      ).rejects.toThrow()
      await expect(
        main([
          'bot-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--cycles',
          '2',
          '--wait-ms',
          '2000',
        ]),
      ).rejects.toThrow()
      await expect(
        main([
          'bot-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--cycles',
          '2',
          '--join-room',
          'ABCD',
          '--wait-ms',
          '999',
        ]),
      ).rejects.toThrow()
      await expect(
        main([
          'bot-board',
          '--debug-port',
          '9222',
          '--target-id',
          'ABC',
          '--server-port',
          '3000',
          '--cycles',
          '2',
          '--join-room',
          'ABCD',
          '--join-room',
          'WXYZ',
        ]),
      ).rejects.toThrow()
      expect(sockets).toBe(0)
    } finally {
      globalThis.WebSocket = WS
      err.mockRestore()
    }
  })

  test('programmatic join options validated before any socket or listener', async () => {
    for (const bad of [
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        joinRoom: 'abcd',
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        joinRoom: 'ABC',
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        joinRoom: 'AB12',
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        joinRoom: 'ABCD',
        joinWaitMs: 999,
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        joinRoom: 'ABCD',
        joinWaitMs: 300001,
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        joinWaitMs: 2000,
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        joinRoom: 'ABCD',
        joinWaitMs: 2000,
        extra: 1,
      },
    ] as unknown[]) {
      let connects = 0
      const fake = makeFakeProcess()
      await expect(
        runBoardBot(bad as never, {
          connect: (async () => {
            connects++
            throw new Error('socket must not be used')
          }) as never,
          runMatch: (async () => {
            throw new Error('run must not be used')
          }) as never,
          join: (async () => {
            throw new Error('join must not be used')
          }) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        }),
      ).rejects.toThrow()
      expect(connects).toBe(0)
      expect(fake.onCalls).toBe(0)
      expect(fake.offCalls).toBe(0)
    }
  })
})

describe('bot-board autojoin runner (injected join, cancellable CDP view)', () => {
  test('default no join: no extra calls, backward compatible sequence', async () => {
    let connects = 0
    let closes = 0
    let joins = 0
    let runs = 0
    const sends: string[] = []
    const fake = makeFakeProcess()
    await runBoardBot(
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 500 },
      {
        connect: (async () => {
          connects++
          return {
            send: async (method: string) => {
              sends.push(method)
              return {}
            },
            close: () => {
              closes++
            },
          }
        }) as never,
        join: (async () => {
          joins++
        }) as never,
        runMatch: (async () => {
          runs++
          return { placed: 2, attempts: 2, reason: 'completed' }
        }) as never,
        log: () => {},
        error: () => {},
        processLike: fake,
      },
    )
    expect(connects).toBe(1)
    expect(joins).toBe(0)
    expect(runs).toBe(1)
    expect(sends).toEqual([])
    expect(closes).toBe(1)
    expect(fake.onCalls).toBe(1)
    expect(fake.offCalls).toBe(1)
  })

  test('autojoin exactly once before driver; waiting blocks gameplay keys', async () => {
    const order: string[] = []
    let releaseJoin!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseJoin = resolve
    })
    let runs = 0
    const fake = makeFakeProcess()
    let closes = 0
    const seen: Array<{ serverPort: number; joinRoom: string; joinWaitMs: number }> = []
    const pending = runBoardBot(
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 1,
        intervalMs: 500,
        joinRoom: 'ABCD',
        joinWaitMs: 60000,
      },
      {
        connect: (async () =>
          ({
            send: async () => ({}),
            close: () => {
              closes++
            },
          }) as never) as never,
        join: (async (
          _cdp: unknown,
          opts: { serverPort: number; joinRoom: string; joinWaitMs: number },
        ) => {
          order.push('join')
          seen.push({ ...opts })
          await gate
          order.push('join-resolved')
        }) as never,
        runMatch: (async () => {
          order.push('run')
          runs++
          return { placed: 1, attempts: 1, reason: 'completed' }
        }) as never,
        log: () => {},
        error: () => {},
        processLike: fake,
      },
    )
    await new Promise((resolve) => setTimeout(resolve, 20))
    // Still waiting: driver must not have run and no gameplay key sent.
    expect(order).toEqual(['join'])
    expect(runs).toBe(0)
    releaseJoin()
    await pending
    expect(order).toEqual(['join', 'join-resolved', 'run'])
    expect(seen).toEqual([{ serverPort: 3000, joinRoom: 'ABCD', joinWaitMs: 60000 }])
    expect(runs).toBe(1)
    expect(closes).toBe(1)
    expect(fake.offCalls).toBe(1)
  })

  test('thrown/rejected join runs no driver, closes, removes handler, no leak', async () => {
    for (const mode of ['throw', 'reject'] as const) {
      let runs = 0
      let closes = 0
      const logged: string[] = []
      const loggedErr: string[] = []
      const fake = makeFakeProcess()
      const secret = 'WXYZ'
      let thrown: unknown
      try {
        await runBoardBot(
          {
            debugPort: 9222,
            targetId: 'ABC',
            serverPort: 3000,
            cycles: 1,
            intervalMs: 500,
            joinRoom: secret,
            joinWaitMs: 2000,
          },
          {
            connect: (async () =>
              ({
                close: () => {
                  closes++
                },
              }) as never) as never,
            join: (async () => {
              if (mode === 'throw') throw new Error(`join boom ${secret} ws://127.0.0.1:3000`)
              return Promise.reject(new Error(`join boom ${secret}`))
            }) as never,
            runMatch: (async () => {
              runs++
              return { placed: 1, attempts: 1, reason: 'completed' }
            }) as never,
            log: (m: string) => logged.push(m),
            error: (m: string) => loggedErr.push(m),
            processLike: fake,
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(thrown).toBeInstanceOf(Error)
      expect(String((thrown as Error).message)).toBe('bot-board failed')
      expect(runs).toBe(0)
      expect(closes).toBe(1)
      expect(fake.offCalls).toBe(1)
      expect(logged).toHaveLength(0)
      expect(loggedErr.join('\n')).toContain('bot-board failed')
      for (const text of [...logged, ...loggedErr, String((thrown as Error).message)]) {
        expect(text).not.toContain(secret)
        expect(text).not.toContain('ws://')
        expect(text).not.toContain('127.0.0.1')
      }
    }
  })

  test('SIGINT before join cancels with no driver and no room id leak', async () => {
    let runs = 0
    let closes = 0
    const loggedErr: string[] = []
    const logged: string[] = []
    const fake = makeFakeProcess()
    const underlying: string[] = []
    let thrown: unknown
    try {
      await runBoardBot(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
          joinRoom: 'WXYZ',
          joinWaitMs: 60000,
        },
        {
          connect: (async () => {
            // SIGINT lands before the join starts.
            fake.lastOn?.()
            return {
              send: async (method: string) => {
                underlying.push(method)
                return { result: { type: 'string', value: 'x' } }
              },
              close: () => {
                closes++
              },
            }
          }) as never,
          join: (async (joinCdp: {
            send: (m: string, p?: Record<string, unknown>) => Promise<unknown>
          }) => {
            // First autojoin action must already reject as cancelled.
            await joinCdp.send('Runtime.evaluate', {
              expression: 'location.origin',
              returnByValue: true,
            })
          }) as never,
          runMatch: (async () => {
            runs++
            return { placed: 1, attempts: 1, reason: 'completed' }
          }) as never,
          log: (m: string) => logged.push(m),
          error: (m: string) => loggedErr.push(m),
          processLike: fake,
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
    expect(runs).toBe(0)
    expect(closes).toBe(1)
    expect(fake.offCalls).toBe(1)
    expect(logged).toHaveLength(0)
    for (const text of [...logged, ...loggedErr]) {
      expect(text).not.toContain('WXYZ')
      expect(text).not.toContain('ws://')
    }
  })

  test('SIGINT while join pending blocks later evaluate/insert/keyDown but allows bounded keyUp', async () => {
    const fake = makeFakeProcess()
    const underlying: Array<{ method: string; params?: Record<string, unknown> }> = []
    let closes = 0
    let runs = 0
    const loggedErr: string[] = []
    let thrown: unknown
    const exactDown = { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
    const exactUp = { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
    try {
      await runBoardBot(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
          joinRoom: 'ABCD',
          joinWaitMs: 60000,
        },
        {
          connect: (async () => ({
            send: async (method: string, params?: Record<string, unknown>) => {
              underlying.push({ method, params })
              if (
                method === 'Runtime.evaluate' &&
                (params as Record<string, unknown>)?.['expression'] === 'location.origin'
              ) {
                return { result: { type: 'string', value: 'http://127.0.0.1:3000' } }
              }
              return {}
            },
            close: () => {
              closes++
            },
          })) as never,
          join: (async (joinCdp: {
            send: (m: string, p?: Record<string, unknown>) => Promise<unknown>
          }) => {
            await joinCdp.send('Runtime.evaluate', {
              expression: 'location.origin',
              returnByValue: true,
            })
            // Balanced exact Enter press starts, then SIGINT lands mid-press.
            await joinCdp.send('Input.dispatchKeyEvent', { ...exactDown })
            fake.lastOn?.()
            // Real dispatchKeyChecked does an exact origin check before release.
            await joinCdp.send('Runtime.evaluate', {
              expression: 'location.origin',
              returnByValue: true,
            })
            // Bounded cleanup release must still be forwarded.
            await joinCdp.send('Input.dispatchKeyEvent', { ...exactUp })
            // Later actions must reject as cancelled.
            await joinCdp.send('Runtime.evaluate', {
              expression: 'location.origin',
              returnByValue: true,
            })
          }) as never,
          runMatch: (async () => {
            runs++
            return { placed: 1, attempts: 1, reason: 'completed' }
          }) as never,
          log: () => {},
          error: (m: string) => loggedErr.push(m),
          processLike: fake,
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
    expect(runs).toBe(0)
    expect(closes).toBe(1)
    expect(fake.offCalls).toBe(1)
    // Underlying saw evaluate, exact down, exact origin check, and the bounded up only.
    expect(underlying.map((r) => r.method)).toEqual([
      'Runtime.evaluate',
      'Input.dispatchKeyEvent',
      'Runtime.evaluate',
      'Input.dispatchKeyEvent',
    ])
    expect(underlying[1]!.params).toEqual(exactDown)
    expect(underlying[2]!.params).toEqual({ expression: 'location.origin', returnByValue: true })
    expect(underlying[3]!.params).toEqual(exactUp)
    for (const text of loggedErr) {
      expect(text).not.toContain('ABCD')
    }
  })

  test('malformed params getters fail closed and never initiate extra keyUps', async () => {
    const fake = makeFakeProcess()
    const underlying: string[] = []
    let closes = 0
    let thrown: unknown
    try {
      await runBoardBot(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
          joinRoom: 'ABCD',
          joinWaitMs: 60000,
        },
        {
          connect: (async () => ({
            send: async (method: string) => {
              underlying.push(method)
              return {}
            },
            close: () => {
              closes++
            },
          })) as never,
          join: (async (joinCdp: {
            send: (m: string, p?: Record<string, unknown>) => Promise<unknown>
          }) => {
            fake.lastOn?.()
            const evil = {}
            Object.defineProperty(evil, 'type', {
              get() {
                throw new Error('evil getter')
              },
            })
            // Malformed keyUp must not bypass cancellation as cleanup.
            await expect(
              joinCdp.send('Input.dispatchKeyEvent', evil as Record<string, unknown>),
            ).rejects.toThrow('bot-board: cancelled')
            // No arbitrary keyUp was initiated by the wrapper itself.
            await joinCdp.send('Runtime.evaluate', { expression: 'x' })
          }) as never,
          runMatch: (async () => ({ placed: 1, attempts: 1, reason: 'completed' })) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
    expect(underlying).toEqual([])
    expect(closes).toBe(1)
    expect(fake.offCalls).toBe(1)
  })

  test('successful join forwards exact room once and never logs room id or keys', async () => {
    const logged: string[] = []
    const loggedErr: string[] = []
    const fake = makeFakeProcess()
    const seen: Array<{ serverPort: number; joinRoom: string; joinWaitMs: number }> = []
    await runBoardBot(
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 1,
        intervalMs: 500,
        joinRoom: 'WXYZ',
        joinWaitMs: 2000,
      },
      {
        connect: (async () => ({ send: async () => ({}), close: () => {} }) as never) as never,
        join: (async (
          _cdp: unknown,
          opts: { serverPort: number; joinRoom: string; joinWaitMs: number },
        ) => {
          seen.push({ ...opts })
        }) as never,
        runMatch: (async () => ({ placed: 1, attempts: 1, reason: 'completed' })) as never,
        log: (m: string) => logged.push(m),
        error: (m: string) => loggedErr.push(m),
        processLike: fake,
      },
    )
    expect(seen).toEqual([{ serverPort: 3000, joinRoom: 'WXYZ', joinWaitMs: 2000 }])
    for (const text of [...logged, ...loggedErr]) {
      expect(text).not.toContain('WXYZ')
      expect(text).not.toContain('wxyz')
      expect(text).not.toContain('keyDown')
      expect(text).not.toContain('keyUp')
    }
  })
})

describe('bot-board real autojoin SIGINT cleanup (real autoJoinRoom)', () => {
  const EXACT_DOWN = { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
  const EXACT_UP = { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
  const ORIGIN_PARAMS = { expression: 'location.origin', returnByValue: true }

  function makeRealJoinCdp(
    serverPort: number,
    fake: ReturnType<typeof makeFakeProcess>,
    opts: { failUps?: number } = {},
  ) {
    const origin = `http://127.0.0.1:${serverPort}`
    const underlying: Array<{ method: string; params?: Record<string, unknown> }> = []
    let domEvals = 0
    let upAttempts = 0
    const failUps = opts.failUps ?? 0
    const cdp = {
      send: async (method: string, params?: Record<string, unknown>) => {
        underlying.push({ method, params })
        if (method === 'Page.bringToFront') return {}
        if (method === 'Input.insertText') return {}
        if (method === 'Input.dispatchKeyEvent') {
          const p = params as Record<string, unknown>
          if (p?.['type'] === 'keyDown') {
            // SIGINT lands when the real Enter keyDown is sent.
            fake.lastOn?.()
            return {}
          }
          if (p?.['type'] === 'keyUp') {
            upAttempts += 1
            if (upAttempts <= failUps) throw new Error('release failed')
            return {}
          }
          return {}
        }
        if (method === 'Runtime.evaluate') {
          const expr = String((params as Record<string, unknown>)?.['expression'] ?? '')
          if (expr === 'location.origin') {
            return { result: { type: 'string', value: origin } }
          }
          domEvals += 1
          // Drive the real join to the Enter stage: multi, then focused field.
          const value = domEvals <= 2 ? 'multi' : 'focused'
          return { result: { type: 'string', value } }
        }
        return {}
      },
      close: () => {},
    }
    return { cdp, underlying }
  }

  test('real autoJoin: SIGINT at Enter down still sends origin check then matched keyUp once, then cancels', async () => {
    const fake = makeFakeProcess()
    const logged: string[] = []
    const loggedErr: string[] = []
    let runs = 0
    let closes = 0
    const serverPort = 3000
    const { cdp, underlying } = makeRealJoinCdp(serverPort, fake)
    let thrown: unknown
    try {
      await runBoardBot(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort,
          cycles: 1,
          intervalMs: 500,
          joinRoom: 'ABCD',
          joinWaitMs: 60000,
        },
        {
          connect: (async () => ({
            send: cdp.send,
            close: () => {
              closes++
            },
          })) as never,
          // Omit join to use the real autoJoinRoom.
          runMatch: (async () => {
            runs++
            return { placed: 1, attempts: 1, reason: 'completed' }
          }) as never,
          log: (m: string) => logged.push(m),
          error: (m: string) => loggedErr.push(m),
          processLike: fake,
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
    expect(runs).toBe(0)
    expect(closes).toBe(1)
    expect(fake.offCalls).toBe(1)
    const downIndex = underlying.findIndex(
      (r) =>
        r.method === 'Input.dispatchKeyEvent' &&
        (r.params as Record<string, unknown>)?.['type'] === 'keyDown',
    )
    expect(downIndex).toBeGreaterThanOrEqual(0)
    expect(underlying[downIndex]!.params).toEqual(EXACT_DOWN)
    // Real dispatchKeyChecked sends the exact origin check, then the exact keyUp.
    expect(underlying[downIndex! + 1]).toMatchObject({ method: 'Runtime.evaluate' })
    expect(underlying[downIndex! + 1]!.params).toEqual(ORIGIN_PARAMS)
    expect(underlying[downIndex! + 2]).toMatchObject({ method: 'Input.dispatchKeyEvent' })
    expect(underlying[downIndex! + 2]!.params).toEqual(EXACT_UP)
    const ups = underlying.filter(
      (r) =>
        r.method === 'Input.dispatchKeyEvent' &&
        (r.params as Record<string, unknown>)?.['type'] === 'keyUp',
    )
    expect(ups).toHaveLength(1)
    expect(ups[0]!.params).toEqual(EXACT_UP)
    for (const text of [...logged, ...loggedErr, String((thrown as Error).message)]) {
      expect(text).not.toContain('ABCD')
      expect(text).not.toContain('abcd')
      expect(text).not.toContain('ws://')
      expect(text).not.toContain('127.0.0.1')
    }
  })

  test('real autoJoin: failing keyUp retries at most twice while outstanding', async () => {
    const fake = makeFakeProcess()
    const serverPort = 3000
    const { cdp, underlying } = makeRealJoinCdp(serverPort, fake, { failUps: 10 })
    let runs = 0
    let closes = 0
    let thrown: unknown
    try {
      await runBoardBot(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort,
          cycles: 1,
          intervalMs: 500,
          joinRoom: 'ABCD',
          joinWaitMs: 60000,
        },
        {
          connect: (async () => ({
            send: cdp.send,
            close: () => {
              closes++
            },
          })) as never,
          runMatch: (async () => {
            runs++
            return { placed: 1, attempts: 1, reason: 'completed' }
          }) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
    expect(runs).toBe(0)
    expect(closes).toBe(1)
    const ups = underlying.filter(
      (r) =>
        r.method === 'Input.dispatchKeyEvent' &&
        (r.params as Record<string, unknown>)?.['type'] === 'keyUp',
    )
    // Real release does at most two attempts; the wrapper must not allow more.
    expect(ups).toHaveLength(2)
    for (const up of ups) expect(up.params).toEqual(EXACT_UP)
    const downIndex = underlying.findIndex(
      (r) =>
        r.method === 'Input.dispatchKeyEvent' &&
        (r.params as Record<string, unknown>)?.['type'] === 'keyDown',
    )
    const postDownOrigins = underlying
      .slice(downIndex + 1)
      .filter(
        (r) =>
          r.method === 'Runtime.evaluate' &&
          (r.params as Record<string, unknown>)?.['expression'] === 'location.origin',
      )
    expect(postDownOrigins).toHaveLength(2)
  })

  test('after successful release, extra/mismatched keyUp and context eval stay blocked', async () => {
    const fake = makeFakeProcess()
    const underlying: Array<{ method: string; params?: Record<string, unknown> }> = []
    let closes = 0
    let thrown: unknown
    try {
      await runBoardBot(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
          joinRoom: 'ABCD',
          joinWaitMs: 60000,
        },
        {
          connect: (async () => ({
            send: async (method: string, params?: Record<string, unknown>) => {
              underlying.push({ method, params })
              if (
                method === 'Runtime.evaluate' &&
                (params as Record<string, unknown>)?.['expression'] === 'location.origin'
              ) {
                return { result: { type: 'string', value: 'http://127.0.0.1:3000' } }
              }
              return {}
            },
            close: () => {
              closes++
            },
          })) as never,
          join: (async (joinCdp: {
            send: (m: string, p?: Record<string, unknown>) => Promise<unknown>
          }) => {
            await joinCdp.send('Input.dispatchKeyEvent', { ...EXACT_DOWN })
            fake.lastOn?.()
            await joinCdp.send('Runtime.evaluate', { ...ORIGIN_PARAMS })
            await joinCdp.send('Input.dispatchKeyEvent', { ...EXACT_UP })
            // Outstanding is now cleared: every further release attempt fails.
            await expect(joinCdp.send('Input.dispatchKeyEvent', { ...EXACT_UP })).rejects.toThrow(
              'bot-board: cancelled',
            )
            // Mismatched key and context-carrying eval are never allowed.
            await expect(
              joinCdp.send('Input.dispatchKeyEvent', {
                type: 'keyUp',
                key: 'A',
                code: 'KeyA',
                windowsVirtualKeyCode: 65,
              }),
            ).rejects.toThrow('bot-board: cancelled')
            await expect(
              joinCdp.send('Runtime.evaluate', {
                expression: 'location.origin',
                returnByValue: true,
                context: 1,
              } as unknown as Record<string, unknown>),
            ).rejects.toThrow('bot-board: cancelled')
            await joinCdp.send('Runtime.evaluate', { expression: 'evil' })
          }) as never,
          runMatch: (async () => ({ placed: 1, attempts: 1, reason: 'completed' })) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
    expect(underlying.map((r) => r.method)).toEqual([
      'Input.dispatchKeyEvent',
      'Runtime.evaluate',
      'Input.dispatchKeyEvent',
    ])
    expect(underlying[0]!.params).toEqual(EXACT_DOWN)
    expect(underlying[1]!.params).toEqual(ORIGIN_PARAMS)
    expect(underlying[2]!.params).toEqual(EXACT_UP)
    expect(closes).toBe(1)
    expect(fake.offCalls).toBe(1)
  })

  test('TOCTOU accessors, proto, and symbols fail closed and only sanitized copies are sent', async () => {
    const fake = makeFakeProcess()
    const underlying: Array<{ method: string; params?: Record<string, unknown> }> = []
    let closes = 0
    let thrown: unknown
    let originGetterCalls = 0
    let typeGetterCalls = 0
    try {
      await runBoardBot(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
          joinRoom: 'ABCD',
          joinWaitMs: 60000,
        },
        {
          connect: (async () => ({
            send: async (method: string, params?: Record<string, unknown>) => {
              underlying.push({ method, params })
              if (
                method === 'Runtime.evaluate' &&
                (params as Record<string, unknown>)?.['expression'] === 'location.origin'
              ) {
                return { result: { type: 'string', value: 'http://127.0.0.1:3000' } }
              }
              return {}
            },
            close: () => {
              closes++
            },
          })) as never,
          join: (async (joinCdp: {
            send: (m: string, p?: Record<string, unknown>) => Promise<unknown>
          }) => {
            const myDown = { ...EXACT_DOWN }
            await joinCdp.send('Input.dispatchKeyEvent', myDown)
            fake.lastOn?.()
            // Accessor that looks correct on one read then turns evil: must
            // never be invoked and never be forwarded.
            const evilOrigin: Record<string, unknown> = { returnByValue: true }
            Object.defineProperty(evilOrigin, 'expression', {
              get() {
                originGetterCalls += 1
                return originGetterCalls === 1 ? 'location.origin' : 'evil()'
              },
              enumerable: true,
              configurable: true,
            })
            await expect(joinCdp.send('Runtime.evaluate', evilOrigin)).rejects.toThrow(
              'bot-board: cancelled',
            )
            const evilUp: Record<string, unknown> = {
              key: 'Enter',
              code: 'Enter',
              windowsVirtualKeyCode: 13,
            }
            Object.defineProperty(evilUp, 'type', {
              get() {
                typeGetterCalls += 1
                return 'keyUp'
              },
              enumerable: true,
              configurable: true,
            })
            await expect(joinCdp.send('Input.dispatchKeyEvent', evilUp)).rejects.toThrow(
              'bot-board: cancelled',
            )
            // Custom prototype and symbol additions are rejected.
            const protoUp = Object.assign(Object.create({ polluted: true }), EXACT_UP)
            await expect(joinCdp.send('Input.dispatchKeyEvent', protoUp)).rejects.toThrow(
              'bot-board: cancelled',
            )
            const symUp = { ...EXACT_UP, [Symbol('s')]: 1 }
            await expect(joinCdp.send('Input.dispatchKeyEvent', symUp)).rejects.toThrow(
              'bot-board: cancelled',
            )
            // Rejections must not consume the bounded budget: the exact
            // sanitized release still goes through exactly once.
            await joinCdp.send('Runtime.evaluate', { ...ORIGIN_PARAMS })
            await joinCdp.send('Input.dispatchKeyEvent', { ...EXACT_UP })
            await joinCdp.send('Runtime.evaluate', {
              expression: 'location.origin',
              returnByValue: true,
            })
          }) as never,
          runMatch: (async () => ({ placed: 1, attempts: 1, reason: 'completed' })) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
    expect(originGetterCalls).toBe(0)
    expect(typeGetterCalls).toBe(0)
    expect(underlying.map((r) => r.method)).toEqual([
      'Input.dispatchKeyEvent',
      'Runtime.evaluate',
      'Input.dispatchKeyEvent',
    ])
    // Sanitized copies are forwarded, never the caller-supplied objects.
    for (const entry of underlying) {
      expect(Object.getPrototypeOf(entry.params)).toBe(Object.prototype)
      expect(Object.getOwnPropertySymbols(entry.params as object)).toHaveLength(0)
    }
    expect(underlying[0]!.params).toEqual(EXACT_DOWN)
    expect(underlying[0]!.params).not.toBeNil()
    expect(underlying[1]!.params).toEqual(ORIGIN_PARAMS)
    expect(underlying[2]!.params).toEqual(EXACT_UP)
    expect(closes).toBe(1)
    expect(fake.offCalls).toBe(1)
  })

  test('direct keyUp before post-abort origin check is rejected with no cleanup', async () => {
    const fake = makeFakeProcess()
    const underlying: Array<{ method: string; params?: Record<string, unknown> }> = []
    let closes = 0
    let runs = 0
    let thrown: unknown
    try {
      await runBoardBot(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
          joinRoom: 'ABCD',
          joinWaitMs: 60000,
        },
        {
          connect: (async () => ({
            send: async (method: string, params?: Record<string, unknown>) => {
              underlying.push({ method, params })
              if (method === 'Runtime.evaluate') {
                return { result: { type: 'string', value: 'http://127.0.0.1:3000' } }
              }
              return {}
            },
            close: () => {
              closes++
            },
          })) as never,
          join: (async (joinCdp: {
            send: (m: string, p?: Record<string, unknown>) => Promise<unknown>
          }) => {
            await joinCdp.send('Input.dispatchKeyEvent', { ...EXACT_DOWN })
            fake.lastOn?.()
            // No post-abort origin check performed: direct release must fail.
            await expect(joinCdp.send('Input.dispatchKeyEvent', { ...EXACT_UP })).rejects.toThrow(
              'bot-board: cancelled',
            )
            throw new Error('stop after direct-keyup check')
          }) as never,
          runMatch: (async () => {
            runs++
            return { placed: 1, attempts: 1, reason: 'completed' }
          }) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
    expect(runs).toBe(0)
    expect(closes).toBe(1)
    expect(fake.offCalls).toBe(1)
    // Only the pre-abort down reached the transport: no origin, no keyUp cleanup.
    expect(underlying.map((r) => r.method)).toEqual(['Input.dispatchKeyEvent'])
    expect(underlying[0]!.params).toEqual(EXACT_DOWN)
  })

  test('foreign/exception/malformed origin responses keep keyUp rejected', async () => {
    const cases: Array<{ name: string; response: unknown }> = [
      { name: 'foreign', response: { result: { type: 'string', value: 'https://example.com' } } },
      {
        name: 'exception',
        response: {
          result: { type: 'string', value: 'http://127.0.0.1:3000' },
          exceptionDetails: {},
        },
      },
      { name: 'malformed', response: {} },
    ]
    for (const { name, response } of cases) {
      const fake = makeFakeProcess()
      const underlying: Array<{ method: string; params?: Record<string, unknown> }> = []
      let closes = 0
      let runs = 0
      let thrown: unknown
      try {
        await runBoardBot(
          {
            debugPort: 9222,
            targetId: 'ABC',
            serverPort: 3000,
            cycles: 1,
            intervalMs: 500,
            joinRoom: 'ABCD',
            joinWaitMs: 60000,
          },
          {
            connect: (async () => ({
              send: async (method: string, params?: Record<string, unknown>) => {
                underlying.push({ method, params })
                if (method === 'Runtime.evaluate') return response
                return {}
              },
              close: () => {
                closes++
              },
            })) as never,
            join: (async (joinCdp: {
              send: (m: string, p?: Record<string, unknown>) => Promise<unknown>
            }) => {
              await joinCdp.send('Input.dispatchKeyEvent', { ...EXACT_DOWN })
              fake.lastOn?.()
              // Post-abort origin check resolves but fails verification.
              await joinCdp.send('Runtime.evaluate', { ...ORIGIN_PARAMS })
              // Release must stay blocked: no verified origin, no keyUp.
              await expect(joinCdp.send('Input.dispatchKeyEvent', { ...EXACT_UP })).rejects.toThrow(
                'bot-board: cancelled',
              )
              throw new Error(`stop after ${name} origin check`)
            }) as never,
            runMatch: (async () => {
              runs++
              return { placed: 1, attempts: 1, reason: 'completed' }
            }) as never,
            log: () => {},
            error: () => {},
            processLike: fake,
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
      expect(runs).toBe(0)
      expect(closes).toBe(1)
      expect(fake.offCalls).toBe(1)
      expect(underlying.map((r) => r.method)).toEqual([
        'Input.dispatchKeyEvent',
        'Runtime.evaluate',
      ])
      expect(underlying[0]!.params).toEqual(EXACT_DOWN)
      expect(underlying[1]!.params).toEqual(ORIGIN_PARAMS)
    }
  })
})

describe('bot-board release revision guard (synthetic hardening only)', () => {
  // Parallel probes below are artificial adapters only: the real autoJoin
  // order is sequential (origin success, matching up, stop). No real-browser
  // promise is made for concurrent use.
  const DOWN = { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
  const UP = { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
  const ORIGIN = { expression: 'location.origin', returnByValue: true }
  const VALID = { result: { type: 'string', value: 'http://127.0.0.1:3000' } }

  test('keyUp racing a pending second origin eval stays blocked', async () => {
    const fake = makeFakeProcess()
    const underlying: Array<{ method: string; params?: Record<string, unknown> }> = []
    let closes = 0
    let runs = 0
    let thrown: unknown
    let releaseSecond: ((value: unknown) => void) | undefined
    try {
      await runBoardBot(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
          joinRoom: 'ABCD',
          joinWaitMs: 60000,
        },
        {
          connect: (async () => ({
            send: async (method: string, params?: Record<string, unknown>) => {
              underlying.push({ method, params })
              if (method === 'Runtime.evaluate') {
                const calls = underlying.filter((r) => r.method === 'Runtime.evaluate').length
                if (calls === 1) return VALID
                return new Promise<unknown>((resolve) => {
                  releaseSecond = resolve
                })
              }
              return {}
            },
            close: () => {
              closes++
            },
          })) as never,
          join: (async (joinCdp: {
            send: (m: string, p?: Record<string, unknown>) => Promise<unknown>
          }) => {
            await joinCdp.send('Input.dispatchKeyEvent', { ...DOWN })
            fake.lastOn?.()
            await joinCdp.send('Runtime.evaluate', { ...ORIGIN })
            const pending = joinCdp.send('Runtime.evaluate', { ...ORIGIN })
            pending.catch(() => {})
            // verified flag was cleared by the newer pending eval: release blocked.
            await expect(joinCdp.send('Input.dispatchKeyEvent', { ...UP })).rejects.toThrow(
              'bot-board: cancelled',
            )
            throw new Error('stop after racing-keyup check')
          }) as never,
          runMatch: (async () => {
            runs++
            return { placed: 1, attempts: 1, reason: 'completed' }
          }) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        },
      )
    } catch (error) {
      thrown = error
    } finally {
      releaseSecond?.(VALID)
    }
    expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
    expect(runs).toBe(0)
    expect(closes).toBe(1)
    expect(
      underlying.filter(
        (r) =>
          r.method === 'Input.dispatchKeyEvent' &&
          (r.params as Record<string, unknown>)?.['type'] === 'keyUp',
      ),
    ).toHaveLength(0)
  })

  test('stale origin success cannot overwrite a newer foreign result', async () => {
    const fake = makeFakeProcess()
    const underlying: Array<{ method: string; params?: Record<string, unknown> }> = []
    let closes = 0
    let runs = 0
    let thrown: unknown
    let releaseFirst: ((value: unknown) => void) | undefined
    const FOREIGN = { result: { type: 'string', value: 'https://example.com' } }
    try {
      await runBoardBot(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
          joinRoom: 'ABCD',
          joinWaitMs: 60000,
        },
        {
          connect: (async () => ({
            send: async (method: string, params?: Record<string, unknown>) => {
              underlying.push({ method, params })
              if (method === 'Runtime.evaluate') {
                const calls = underlying.filter((r) => r.method === 'Runtime.evaluate').length
                if (calls === 1) {
                  return new Promise<unknown>((resolve) => {
                    releaseFirst = resolve
                  })
                }
                return FOREIGN
              }
              return {}
            },
            close: () => {
              closes++
            },
          })) as never,
          join: (async (joinCdp: {
            send: (m: string, p?: Record<string, unknown>) => Promise<unknown>
          }) => {
            await joinCdp.send('Input.dispatchKeyEvent', { ...DOWN })
            fake.lastOn?.()
            const first = joinCdp.send('Runtime.evaluate', { ...ORIGIN })
            first.catch(() => {})
            await joinCdp.send('Runtime.evaluate', { ...ORIGIN })
            releaseFirst?.(VALID)
            await first
            await expect(joinCdp.send('Input.dispatchKeyEvent', { ...UP })).rejects.toThrow(
              'bot-board: cancelled',
            )
            throw new Error('stop after stale-overwrite check')
          }) as never,
          runMatch: (async () => {
            runs++
            return { placed: 1, attempts: 1, reason: 'completed' }
          }) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
    expect(runs).toBe(0)
    expect(closes).toBe(1)
    expect(
      underlying.filter(
        (r) =>
          r.method === 'Input.dispatchKeyEvent' &&
          (r.params as Record<string, unknown>)?.['type'] === 'keyUp',
      ),
    ).toHaveLength(0)
  })

  test('rejected unauthorized post-abort send invalidates a prior verification', async () => {
    const fake = makeFakeProcess()
    const underlying: Array<{ method: string; params?: Record<string, unknown> }> = []
    let closes = 0
    let runs = 0
    let thrown: unknown
    try {
      await runBoardBot(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
          joinRoom: 'ABCD',
          joinWaitMs: 60000,
        },
        {
          connect: (async () => ({
            send: async (method: string, params?: Record<string, unknown>) => {
              underlying.push({ method, params })
              if (method === 'Runtime.evaluate') return VALID
              return {}
            },
            close: () => {
              closes++
            },
          })) as never,
          join: (async (joinCdp: {
            send: (m: string, p?: Record<string, unknown>) => Promise<unknown>
          }) => {
            await joinCdp.send('Input.dispatchKeyEvent', { ...DOWN })
            fake.lastOn?.()
            await joinCdp.send('Runtime.evaluate', { ...ORIGIN })
            await expect(joinCdp.send('Input.insertText', { text: 'ABCD' })).rejects.toThrow(
              'bot-board: cancelled',
            )
            await expect(joinCdp.send('Input.dispatchKeyEvent', { ...UP })).rejects.toThrow(
              'bot-board: cancelled',
            )
            throw new Error('stop after invalidation check')
          }) as never,
          runMatch: (async () => {
            runs++
            return { placed: 1, attempts: 1, reason: 'completed' }
          }) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
    expect(runs).toBe(0)
    expect(closes).toBe(1)
    expect(
      underlying.filter(
        (r) =>
          r.method === 'Input.dispatchKeyEvent' &&
          (r.params as Record<string, unknown>)?.['type'] === 'keyUp',
      ),
    ).toHaveLength(0)
  })

  test('non-enumerable extras rejected and throwing process on still removes handler', async () => {
    const fake = makeFakeProcess()
    const underlying: string[] = []
    let closes = 0
    let thrown: unknown
    try {
      await runBoardBot(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
          joinRoom: 'ABCD',
          joinWaitMs: 60000,
        },
        {
          connect: (async () => ({
            send: async (method: string) => {
              underlying.push(method)
              return VALID
            },
            close: () => {
              closes++
            },
          })) as never,
          join: (async (joinCdp: {
            send: (m: string, p?: Record<string, unknown>) => Promise<unknown>
          }) => {
            await joinCdp.send('Input.dispatchKeyEvent', { ...DOWN })
            fake.lastOn?.()
            const sneaky: Record<string, unknown> = {
              expression: 'location.origin',
              returnByValue: true,
            }
            Object.defineProperty(sneaky, 'context', {
              value: 1,
              enumerable: false,
              configurable: true,
            })
            await expect(joinCdp.send('Runtime.evaluate', sneaky)).rejects.toThrow(
              'bot-board: cancelled',
            )
            throw new Error('stop after non-enumerable check')
          }) as never,
          runMatch: (async () => ({ placed: 1, attempts: 1, reason: 'completed' })) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
    expect(underlying).toEqual(['Input.dispatchKeyEvent'])
    expect(closes).toBe(1)
    // Throwing process adapter: connect never runs, handler removal still attempted.
    const throwing = {
      onCalls: 0,
      offCalls: 0,
      on: (_event: 'SIGINT', _listener: () => void) => {
        throwing.onCalls++
        throw new Error('on boom')
      },
      off: (_event: 'SIGINT', _listener: () => void) => {
        throwing.offCalls++
      },
    }
    let connects = 0
    await expect(
      runBoardBot(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 1, intervalMs: 500 },
        {
          connect: (async () => {
            connects++
            return { close: () => {} }
          }) as never,
          log: () => {},
          error: () => {},
          processLike: throwing,
        },
      ),
    ).rejects.toThrow('bot-board failed')
    expect(connects).toBe(0)
    expect(throwing.offCalls).toBe(1)
  })
})

describe('bot-board join help (standalone, no network)', () => {
  test('documents opt-in join, host START, limits, and examples', async () => {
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
      await main(['bot-board', '--help'])
      const help = log.mock.calls.map((a) => String(a[0])).join('\n')
      expect(help).toContain('--join-room')
      expect(help).toContain('--wait-ms')
      expect(help).toContain('Host with serve on 127.0.0.1')
      expect(help).toMatch(/host.*START/i)
      expect(help).toMatch(/manually.*START|START.*manually/i)
      expect(help).toMatch(/local.*custom.*room|custom.*room.*local/i)
      expect(help).toMatch(/local only/i)
      expect(help).toMatch(/optional/i)
      expect(help).toMatch(/anonymous/i)
      expect(help).toMatch(/ABCD/)
      expect(help).toMatch(/network.*isolat|isolation.*risk|egress/i)
      expect(help).toMatch(/no.*egress|not.*egress/i)
      expect(help).toMatch(/cannot.*rotat|never.*rotat|no rotation/i)
      expect(help).toMatch(/not a full game/i)
      expect(help).toMatch(/never match-authenticat|not.*authentication/i)
      expect(help).toMatch(/snapshot-specific/i)
      expect(help).toMatch(/60000/)
      expect(help).toMatch(/1000\.\.300000/)
      expect(fetchSpy.mock.calls.length).toBe(0)
      expect(sockets).toBe(0)
      expect(BOARD_BOT_HELP).toContain('--join-room')
    } finally {
      log.mockRestore()
      fetchSpy.mockRestore()
      globalThis.WebSocket = WS
    }
  })
})

describe('bot-board --diagnostics (synthetic only, no browser proof)', () => {
  const base = [
    '--debug-port',
    '9222',
    '--target-id',
    'ABC',
    '--server-port',
    '3000',
    '--cycles',
    '2',
  ]
  const details = [
    'unavailable-read',
    'piece-changed',
    'count-changed',
    'board-changed',
    'unexpected-x',
    'timeout',
  ]

  test('standalone flag parses; default shape unchanged; dupes/values rejected pre-socket', () => {
    expect(parseBoardBotArgs([...base])).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
    })
    expect(parseBoardBotArgs([...base, '--diagnostics'])).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      diagnostics: true,
    })
    expect(parseBoardBotArgs([...base, '--join-room', 'ABCD', '--diagnostics'])).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      joinRoom: 'ABCD',
      joinWaitMs: 60000,
      diagnostics: true,
    })
    for (const bad of [
      [...base, '--diagnostics', '--diagnostics'],
      [...base, '--diagnostics', 'true'],
      [...base, '--diagnostics', '1'],
      [...base, '--diagnostics', '--cycles'],
    ]) {
      expect(() => parseBoardBotArgs(bad)).toThrow()
    }
  })

  test('main/help reject diagnostics misuse with no socket and document the flag', async () => {
    const WS = globalThis.WebSocket
    let sockets = 0
    // @ts-expect-error test double
    globalThis.WebSocket = class {
      constructor(..._args: unknown[]) {
        sockets++
        throw new Error('socket must not be used')
      }
    }
    const err = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(main(['bot-board', ...base, '--diagnostics', 'true'])).rejects.toThrow()
      await expect(main(['bot-board', ...base, '--diagnostics', '--diagnostics'])).rejects.toThrow()
      expect(sockets).toBe(0)
    } finally {
      globalThis.WebSocket = WS
      err.mockRestore()
    }
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      await main(['bot-board', '--help'])
      const help = log.mock.calls.map((a) => String(a[0])).join('\n')
      expect(help).toContain('--diagnostics')
      expect(help).toMatch(/abort detail/i)
      expect(help).toMatch(/unavailable-read/)
      expect(help).toMatch(/heuristic only/i)
    } finally {
      log.mockRestore()
    }
  })

  test('programmatic diagnostics validated before socket; false/non-boolean rejected', async () => {
    for (const bad of [
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        diagnostics: false,
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        diagnostics: 'yes',
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        diagnostics: 1,
      },
    ] as unknown[]) {
      const fake = makeFakeProcess()
      let connects = 0
      await expect(
        runBoardBot(bad as never, {
          connect: (async () => {
            connects++
            throw new Error('no socket')
          }) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        }),
      ).rejects.toThrow()
      expect(connects).toBe(0)
      expect(fake.onCalls).toBe(0)
    }
  })

  test('no flag passes no callback key at all; stdout shape unchanged', async () => {
    const fake = makeFakeProcess()
    const logged: string[] = []
    let keys: string[] = []
    await runBoardBot(
      { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 500 },
      {
        connect: (async () => ({ close: () => {} }) as never) as never,
        runMatch: (async (_cdp: unknown, _port: unknown, opts: unknown) => {
          keys = Object.keys(opts as object).sort()
          return { placed: 0, attempts: 1, reason: 'aborted' }
        }) as never,
        log: (m: string) => logged.push(m),
        error: () => {},
        processLike: fake,
      },
    ).catch(() => {})
    expect(keys).toEqual(['cycles', 'delayMs', 'signal'])
    expect(JSON.parse(logged[0]!)).toEqual({ placed: 0, attempts: 1, reason: 'aborted' })
    expect(Object.keys(JSON.parse(logged[0]!)).sort()).toEqual(['attempts', 'placed', 'reason'])
  })

  test('each allowed reason emits one static stderr line with same exit and JSON', async () => {
    for (const reason of details) {
      const fake = makeFakeProcess()
      const logged: string[] = []
      const loggedErr: string[] = []
      let thrown: unknown
      try {
        await runBoardBot(
          {
            debugPort: 9222,
            targetId: 'ABC',
            serverPort: 3000,
            cycles: 2,
            intervalMs: 500,
            diagnostics: true,
          },
          {
            connect: (async () => ({ close: () => {} }) as never) as never,
            runMatch: (async (_cdp: unknown, _port: unknown, opts: unknown) => {
              const cb = (opts as { onAbortDetail?: (d: unknown) => void }).onAbortDetail
              expect(typeof cb).toBe('function')
              cb!(reason)
              return { placed: 0, attempts: 1, reason: 'aborted' }
            }) as never,
            log: (m: string) => logged.push(m),
            error: (m: string) => loggedErr.push(m),
            processLike: fake,
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(String((thrown as Error).message)).toBe('bot-board: aborted')
      expect(logged).toHaveLength(1)
      expect(JSON.parse(logged[0]!)).toEqual({ placed: 0, attempts: 1, reason: 'aborted' })
      expect(loggedErr.join('\n')).toContain(`bot-board abort detail: ${reason}`)
    }
  })

  test('terminal reason controls output; malformed/forged values never emit or leak', async () => {
    const secret = 'SECRETDIAG999'
    // Non-aborted terminals: callback input ignored, no diagnostic.
    for (const reason of ['completed', 'cancelled', 'unconfirmed', 'error'] as const) {
      const loggedErr: string[] = []
      try {
        await runBoardBot(
          {
            debugPort: 9222,
            targetId: 'ABC',
            serverPort: 3000,
            cycles: 2,
            intervalMs: 500,
            diagnostics: true,
          },
          {
            connect: (async () => ({ close: () => {} }) as never) as never,
            runMatch: (async (_cdp: unknown, _port: unknown, opts: unknown) => {
              ;(opts as { onAbortDetail?: (d: unknown) => void }).onAbortDetail?.('timeout')
              return reason === 'error'
                ? { placed: 1, attempts: 2, reason }
                : reason === 'completed'
                  ? { placed: 2, attempts: 2, reason }
                  : { placed: 0, attempts: 1, reason }
            }) as never,
            log: () => {},
            error: (m: string) => loggedErr.push(m),
            processLike: makeFakeProcess(),
          },
        )
      } catch {
        // completed resolves; others throw by design.
      }
      expect(loggedErr.join('\n')).not.toContain('bot-board abort detail:')
    }
    // Malformed callback values for a terminal aborted run: no diagnostic, no leak.
    const badValues: unknown[] = [
      'bogus',
      'TIMEOUT',
      '',
      42,
      null,
      undefined,
      {},
      { reason: 'timeout' },
      secret,
      (() => {
        const o: Record<string, unknown> = {}
        Object.defineProperty(o, 'x', {
          get() {
            throw new Error(secret)
          },
          enumerable: true,
        })
        return o
      })(),
    ]
    for (const bad of badValues) {
      const loggedErr: string[] = []
      let thrown: unknown
      try {
        await runBoardBot(
          {
            debugPort: 9222,
            targetId: 'ABC',
            serverPort: 3000,
            cycles: 2,
            intervalMs: 500,
            diagnostics: true,
          },
          {
            connect: (async () => ({ close: () => {} }) as never) as never,
            runMatch: (async (_cdp: unknown, _port: unknown, opts: unknown) => {
              ;(opts as { onAbortDetail?: (d: unknown) => void }).onAbortDetail?.(bad)
              return { placed: 0, attempts: 1, reason: 'aborted', token: secret }
            }) as never,
            log: () => {},
            error: (m: string) => loggedErr.push(m),
            processLike: makeFakeProcess(),
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(String((thrown as Error).message)).toBe('bot-board: aborted')
      expect(loggedErr.join('\n')).not.toContain('bot-board abort detail:')
      for (const text of loggedErr) expect(text).not.toContain(secret)
    }
    // runMatch throw with diagnostics: generic failure, no diagnostic.
    {
      const loggedErr: string[] = []
      await expect(
        runBoardBot(
          {
            debugPort: 9222,
            targetId: 'ABC',
            serverPort: 3000,
            cycles: 2,
            intervalMs: 500,
            diagnostics: true,
          },
          {
            connect: (async () => ({ close: () => {} }) as never) as never,
            runMatch: (async () => {
              throw new Error(`boom ${secret}`)
            }) as never,
            log: () => {},
            error: (m: string) => loggedErr.push(m),
            processLike: makeFakeProcess(),
          },
        ),
      ).rejects.toThrow('bot-board failed')
      expect(loggedErr.join('\n')).not.toContain('bot-board abort detail:')
      expect(loggedErr.join('\n')).not.toContain(secret)
    }
  })

  test('opt-in works with join-room; fake gameplay sequence unchanged', async () => {
    const order: string[] = []
    const logged: string[] = []
    const loggedErr: string[] = []
    await runBoardBot(
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 1,
        intervalMs: 500,
        joinRoom: 'ABCD',
        joinWaitMs: 2000,
        diagnostics: true,
      },
      {
        connect: (async () => ({ send: async () => ({}), close: () => {} }) as never) as never,
        join: (async () => {
          order.push('join')
        }) as never,
        runMatch: (async (_cdp: unknown, _port: unknown, opts: unknown) => {
          order.push('run')
          expect(typeof (opts as { onAbortDetail?: unknown }).onAbortDetail).toBe('function')
          ;(opts as { onAbortDetail: (d: string) => void }).onAbortDetail('timeout')
          return { placed: 1, attempts: 1, reason: 'completed' }
        }) as never,
        log: (m: string) => logged.push(m),
        error: (m: string) => loggedErr.push(m),
        processLike: makeFakeProcess(),
      },
    )
    expect(order).toEqual(['join', 'run'])
    expect(JSON.parse(logged[0]!)).toEqual({ placed: 1, attempts: 1, reason: 'completed' })
    // Completed never emits the diagnostic even when the hook fired.
    expect(loggedErr.join('\n')).not.toContain('bot-board abort detail:')
  })
})

describe('bot-board --horizontal-hold-ms (experimental opt-in, synthetic only)', () => {
  const base = [
    '--debug-port',
    '9222',
    '--target-id',
    'ABC',
    '--server-port',
    '3000',
    '--cycles',
    '2',
  ]

  test('parses 1..100; default shape unchanged; dupes/values rejected pre-socket', () => {
    expect(parseBoardBotArgs([...base])).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
    })
    expect(parseBoardBotArgs([...base, '--horizontal-hold-ms', '1'])).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      horizontalHoldMs: 1,
    })
    expect(parseBoardBotArgs([...base, '--horizontal-hold-ms', '100'])).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      horizontalHoldMs: 100,
    })
    expect(
      parseBoardBotArgs([...base, '--join-room', 'ABCD', '--horizontal-hold-ms', '100']),
    ).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      joinRoom: 'ABCD',
      joinWaitMs: 60000,
      horizontalHoldMs: 100,
    })
    expect(parseBoardBotArgs([...base, '--diagnostics', '--horizontal-hold-ms', '50'])).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      diagnostics: true,
      horizontalHoldMs: 50,
    })
    // Bounds and canonical form: 0/empty/signs/fractions/101+/dupes/overflow.
    for (const bad of [
      [...base, '--horizontal-hold-ms', '0'],
      [...base, '--horizontal-hold-ms', ''],
      [...base, '--horizontal-hold-ms', '101'],
      [...base, '--horizontal-hold-ms', '1000'],
      [...base, '--horizontal-hold-ms', '-1'],
      [...base, '--horizontal-hold-ms', '+1'],
      [...base, '--horizontal-hold-ms', '1.5'],
      [...base, '--horizontal-hold-ms', '50.0'],
      [...base, '--horizontal-hold-ms', '01'],
      [...base, '--horizontal-hold-ms', '00'],
      [...base, '--horizontal-hold-ms', 'abc'],
      [...base, '--horizontal-hold-ms', 'NaN'],
      [...base, '--horizontal-hold-ms', '99999999999999999999'],
      [...base, '--horizontal-hold-ms', '100', '--horizontal-hold-ms', '50'],
      [...base, '--horizontal-hold-ms'],
      [...base, '--horizontal-hold-ms', '--diagnostics'],
      [...base, '--horizontal-hold-ms', '50', '--unknown-flag', '1'],
    ]) {
      expect(() => parseBoardBotArgs(bad)).toThrow()
    }
  })

  test('main rejects bad hold values before any socket', async () => {
    const WS = globalThis.WebSocket
    let sockets = 0
    // @ts-expect-error test double
    globalThis.WebSocket = class {
      constructor(..._args: unknown[]) {
        sockets++
        throw new Error('socket must not be used for bad hold')
      }
    }
    const err = spyOn(console, 'error').mockImplementation(() => {})
    try {
      for (const hold of ['0', '101', '-1', '1.5', '01', 'abc', '']) {
        await expect(main(['bot-board', ...base, '--horizontal-hold-ms', hold])).rejects.toThrow()
      }
      await expect(
        main(['bot-board', ...base, '--horizontal-hold-ms', '50', '--horizontal-hold-ms', '50']),
      ).rejects.toThrow()
      await expect(main(['bot-board', ...base, '--horizontal-hold'])).rejects.toThrow()
      expect(sockets).toBe(0)
    } finally {
      globalThis.WebSocket = WS
      err.mockRestore()
    }
  })

  test('programmatic hold validated before socket; getter never invoked (count 0)', async () => {
    for (const bad of [
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        horizontalHoldMs: 0,
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        horizontalHoldMs: 101,
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        horizontalHoldMs: 1.5,
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        horizontalHoldMs: '50',
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        horizontalHoldMs: Number.NaN,
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        horizontalHoldMs: 50,
        extra: 1,
      },
    ] as unknown[]) {
      const fake = makeFakeProcess()
      let connects = 0
      await expect(
        runBoardBot(bad as never, {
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
      expect(fake.offCalls).toBe(0)
    }
    // Getter/setter/inherited/proxy shapes fail closed with zero getter calls.
    let getterCalls = 0
    const withGetter = {
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 500,
    } as Record<string, unknown>
    Object.defineProperty(withGetter, 'horizontalHoldMs', {
      get() {
        getterCalls += 1
        return 100
      },
      enumerable: true,
      configurable: true,
    })
    for (const bad of [
      withGetter,
      (() => {
        const o = {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 2,
          intervalMs: 500,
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
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
      }),
      new Proxy(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 2,
          intervalMs: 500,
          horizontalHoldMs: 100,
        },
        {
          getOwnPropertyDescriptor(target, prop) {
            if (prop === 'horizontalHoldMs') throw new Error('proxy trap')
            return Reflect.getOwnPropertyDescriptor(target, prop)
          },
        },
      ),
    ] as unknown[]) {
      const fake = makeFakeProcess()
      let connects = 0
      await expect(
        runBoardBot(bad as never, {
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

  test('inherited hold getters never run before connection or after mutation', async () => {
    for (const result of [100, undefined, 'throw'] as const) {
      for (const mutateAfterValidation of [false, true]) {
        let getterCalls = 0
        let connects = 0
        let runs = 0
        const proto = Object.defineProperty({}, 'horizontalHoldMs', {
          get() {
            getterCalls++
            if (result === 'throw') throw new Error('getter')
            return result
          },
        })
        const opts = {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 1,
          intervalMs: 500,
        }
        if (!mutateAfterValidation) Object.setPrototypeOf(opts, proto)
        await expect(
          runBoardBot(opts, {
            connect: (async () => {
              connects++
              Object.setPrototypeOf(opts, proto)
              return { close: () => {} }
            }) as never,
            runMatch: (async () => {
              runs++
              throw new Error('unexpected run')
            }) as never,
            log: () => {},
            error: () => {},
            processLike: makeFakeProcess(),
          }),
        ).rejects.toThrow()
        expect(getterCalls).toBe(0)
        expect(connects).toBe(mutateAfterValidation ? 1 : 0)
        expect(runs).toBe(mutateAfterValidation ? 1 : 0)
      }
    }
  })

  test('default runMatch shape unchanged; hold threaded only when present', async () => {
    // No flag: exactly {cycles,delayMs,signal}, no hold key.
    {
      const fake = makeFakeProcess()
      const logged: string[] = []
      let keys: string[] = []
      await runBoardBot(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 500 },
        {
          connect: (async () => ({ close: () => {} }) as never) as never,
          runMatch: (async (_cdp: unknown, _port: unknown, opts: unknown) => {
            keys = Object.keys(opts as object).sort()
            return { placed: 0, attempts: 1, reason: 'aborted' }
          }) as never,
          log: (m: string) => logged.push(m),
          error: () => {},
          processLike: fake,
        },
      ).catch(() => {})
      expect(keys).toEqual(['cycles', 'delayMs', 'signal'])
      expect(JSON.parse(logged[0]!)).toEqual({ placed: 0, attempts: 1, reason: 'aborted' })
    }
    // With flag: hold threaded through, diagnostics still coexists.
    for (const withDiag of [false, true]) {
      const fake = makeFakeProcess()
      const logged: string[] = []
      let keys: string[] = []
      let hold: unknown
      try {
        await runBoardBot(
          withDiag
            ? {
                debugPort: 9222,
                targetId: 'ABC',
                serverPort: 3000,
                cycles: 2,
                intervalMs: 500,
                horizontalHoldMs: 100,
                diagnostics: true,
              }
            : {
                debugPort: 9222,
                targetId: 'ABC',
                serverPort: 3000,
                cycles: 2,
                intervalMs: 500,
                horizontalHoldMs: 100,
              },
          {
            connect: (async () => ({ close: () => {} }) as never) as never,
            runMatch: (async (_cdp: unknown, _port: unknown, opts: unknown) => {
              keys = Object.keys(opts as object).sort()
              hold = (opts as { horizontalHoldMs?: unknown }).horizontalHoldMs
              if (withDiag) {
                expect(typeof (opts as { onAbortDetail?: unknown }).onAbortDetail).toBe('function')
              }
              return { placed: 2, attempts: 2, reason: 'completed' }
            }) as never,
            log: (m: string) => logged.push(m),
            error: () => {},
            processLike: fake,
          },
        )
      } catch {
        expect.unreachable()
      }
      expect(hold).toBe(100)
      expect(keys).toEqual(
        withDiag
          ? ['cycles', 'delayMs', 'horizontalHoldMs', 'onAbortDetail', 'signal']
          : ['cycles', 'delayMs', 'horizontalHoldMs', 'signal'],
      )
      expect(JSON.parse(logged[0]!)).toEqual({ placed: 2, attempts: 2, reason: 'completed' })
    }
  })

  test('hold works with autojoin: join still first, hold reaches runMatch', async () => {
    const order: string[] = []
    let hold: unknown
    await runBoardBot(
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 1,
        intervalMs: 500,
        joinRoom: 'ABCD',
        joinWaitMs: 2000,
        horizontalHoldMs: 100,
      },
      {
        connect: (async () => ({ send: async () => ({}), close: () => {} }) as never) as never,
        join: (async () => {
          order.push('join')
        }) as never,
        runMatch: (async (_cdp: unknown, _port: unknown, opts: unknown) => {
          order.push('run')
          hold = (opts as { horizontalHoldMs?: unknown }).horizontalHoldMs
          return { placed: 1, attempts: 1, reason: 'completed' }
        }) as never,
        log: () => {},
        error: () => {},
        processLike: makeFakeProcess(),
      },
    )
    expect(order).toEqual(['join', 'run'])
    expect(hold).toBe(100)
  })

  test('help documents the opt-in hold flag with its bounds and example', async () => {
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
      await main(['bot-board', '--help'])
      const help = log.mock.calls.map((a) => String(a[0])).join('\n')
      expect(help).toContain('--horizontal-hold-ms')
      expect(help).toMatch(/1\.\.100/)
      expect(help).toMatch(/Left\/Right/i)
      expect(help).toMatch(/Enter and Space are never held/)
      expect(help).toMatch(/Space stays immediate/)
      expect(help).toMatch(/--horizontal-hold-ms 100/)
      expect(help).toMatch(/separate.*immediate/i)
      expect(help).toMatch(/not a controlled comparison/)
      expect(help).toMatch(/Evidence is weak and independent only/)
      expect(sockets).toBe(0)
      expect(BOARD_BOT_HELP).toContain('--horizontal-hold-ms')
    } finally {
      log.mockRestore()
      globalThis.WebSocket = WS
    }
  })
})

describe('bot-board --accept-observed-multicell (experimental opt-in, synthetic only)', () => {
  const base = [
    '--debug-port',
    '9222',
    '--target-id',
    'ABC',
    '--server-port',
    '3000',
    '--cycles',
    '2',
  ]

  test('parses only with explicit hold; dupes/hold-less/values rejected pre-socket', async () => {
    expect(parseBoardBotArgs([...base])).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
    })
    expect(
      parseBoardBotArgs([...base, '--horizontal-hold-ms', '100', '--accept-observed-multicell']),
    ).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      horizontalHoldMs: 100,
      acceptObservedMulticell: true,
    })
    expect(
      parseBoardBotArgs([...base, '--accept-observed-multicell', '--horizontal-hold-ms', '1']),
    ).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 1000,
      horizontalHoldMs: 1,
      acceptObservedMulticell: true,
    })
    // Hold-less, dupes, values, unknowns all reject.
    for (const bad of [
      [...base, '--accept-observed-multicell'],
      [
        ...base,
        '--horizontal-hold-ms',
        '100',
        '--accept-observed-multicell',
        '--accept-observed-multicell',
      ],
      [...base, '--accept-observed-multicell', 'true', '--horizontal-hold-ms', '100'],
      [
        ...base,
        '--accept-observed-multicell',
        '--horizontal-hold-ms',
        '100',
        '--unknown-flag',
        '1',
      ],
      [...base, '--horizontal-hold-ms', '100', '--accept-observed-multicell', 'true'],
    ]) {
      expect(() => parseBoardBotArgs(bad)).toThrow()
    }
  })

  test('main rejects hold-less/dupes before any socket', async () => {
    const WS = globalThis.WebSocket
    let sockets = 0
    // @ts-expect-error test double
    globalThis.WebSocket = class {
      constructor(..._args: unknown[]) {
        sockets++
        throw new Error('socket must not be used')
      }
    }
    const err = spyOn(console, 'error').mockImplementation(() => {})
    try {
      await expect(main(['bot-board', ...base, '--accept-observed-multicell'])).rejects.toThrow()
      await expect(
        main([
          'bot-board',
          ...base,
          '--horizontal-hold-ms',
          '100',
          '--accept-observed-multicell',
          '--accept-observed-multicell',
        ]),
      ).rejects.toThrow()
      await expect(
        main([
          'bot-board',
          ...base,
          '--accept-observed-multicell',
          'true',
          '--horizontal-hold-ms',
          '100',
        ]),
      ).rejects.toThrow()
      expect(sockets).toBe(0)
    } finally {
      globalThis.WebSocket = WS
      err.mockRestore()
    }
  })

  test('programmatic accept validated before socket; getter never invoked', async () => {
    for (const bad of [
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        acceptObservedMulticell: true,
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        horizontalHoldMs: 100,
        acceptObservedMulticell: false,
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        horizontalHoldMs: 100,
        acceptObservedMulticell: 1,
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        horizontalHoldMs: 100,
        acceptObservedMulticell: 'true',
      },
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        horizontalHoldMs: 100,
        acceptObservedMulticell: true,
        extra: 1,
      },
    ] as unknown[]) {
      const fake = makeFakeProcess()
      let connects = 0
      await expect(
        runBoardBot(bad as never, {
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
    let getterCalls = 0
    const withGetter = {
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: 3000,
      cycles: 2,
      intervalMs: 500,
      horizontalHoldMs: 100,
    } as Record<string, unknown>
    Object.defineProperty(withGetter, 'acceptObservedMulticell', {
      get() {
        getterCalls += 1
        return true
      },
      enumerable: true,
      configurable: true,
    })
    const fake = makeFakeProcess()
    let connects = 0
    await expect(
      runBoardBot(withGetter as never, {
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
    expect(getterCalls).toBe(0)
    // Inherited/proxy accept fails closed; proxy hold trap after validation fails too.
    for (const bad of [
      Object.assign(Object.create({ acceptObservedMulticell: true }), {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 2,
        intervalMs: 500,
        horizontalHoldMs: 100,
      }),
      new Proxy(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 2,
          intervalMs: 500,
          horizontalHoldMs: 100,
          acceptObservedMulticell: true,
        },
        {
          getOwnPropertyDescriptor(target, prop) {
            if (prop === 'acceptObservedMulticell') throw new Error('trap')
            return Reflect.getOwnPropertyDescriptor(target, prop)
          },
        },
      ),
    ] as unknown[]) {
      const f2 = makeFakeProcess()
      let c2 = 0
      await expect(
        runBoardBot(bad as never, {
          connect: (async () => {
            c2++
            throw new Error('socket must not be used')
          }) as never,
          runMatch: (async () => {
            throw new Error('run must not be used')
          }) as never,
          log: () => {},
          error: () => {},
          processLike: f2,
        }),
      ).rejects.toThrow()
      expect(c2).toBe(0)
    }
  })

  test('default runMatch shape unchanged; both flags threaded only when present', async () => {
    {
      const fake = makeFakeProcess()
      let keys: string[] = []
      const logged: string[] = []
      await runBoardBot(
        { debugPort: 9222, targetId: 'ABC', serverPort: 3000, cycles: 2, intervalMs: 500 },
        {
          connect: (async () => ({ close: () => {} }) as never) as never,
          runMatch: (async (_c: unknown, _p: unknown, opts: unknown) => {
            keys = Object.keys(opts as object).sort()
            return { placed: 0, attempts: 1, reason: 'aborted' }
          }) as never,
          log: (m: string) => logged.push(m),
          error: () => {},
          processLike: fake,
        },
      ).catch(() => {})
      expect(keys).toEqual(['cycles', 'delayMs', 'signal'])
    }
    {
      const fake = makeFakeProcess()
      let keys: string[] = []
      let hold: unknown
      let accept: unknown
      await runBoardBot(
        {
          debugPort: 9222,
          targetId: 'ABC',
          serverPort: 3000,
          cycles: 2,
          intervalMs: 500,
          horizontalHoldMs: 100,
          acceptObservedMulticell: true,
        },
        {
          connect: (async () => ({ close: () => {} }) as never) as never,
          runMatch: (async (_c: unknown, _p: unknown, opts: unknown) => {
            keys = Object.keys(opts as object).sort()
            hold = (opts as { horizontalHoldMs?: unknown }).horizontalHoldMs
            accept = (opts as { acceptObservedMulticell?: unknown }).acceptObservedMulticell
            return { placed: 2, attempts: 2, reason: 'completed' }
          }) as never,
          log: () => {},
          error: () => {},
          processLike: fake,
        },
      )
      expect(keys).toEqual([
        'acceptObservedMulticell',
        'cycles',
        'delayMs',
        'horizontalHoldMs',
        'signal',
      ])
      expect(hold).toBe(100)
      expect(accept).toBe(true)
    }
  })

  test('accept works with diagnostics and join; output stays whitelisted', async () => {
    const order: string[] = []
    let hold: unknown
    let accept: unknown
    let logged = ''
    await runBoardBot(
      {
        debugPort: 9222,
        targetId: 'ABC',
        serverPort: 3000,
        cycles: 1,
        intervalMs: 500,
        joinRoom: 'ABCD',
        joinWaitMs: 2000,
        horizontalHoldMs: 100,
        acceptObservedMulticell: true,
        diagnostics: true,
      },
      {
        connect: (async () => ({ send: async () => ({}), close: () => {} }) as never) as never,
        join: (async () => {
          order.push('join')
        }) as never,
        runMatch: (async (_c: unknown, _p: unknown, opts: unknown) => {
          order.push('run')
          hold = (opts as { horizontalHoldMs?: unknown }).horizontalHoldMs
          accept = (opts as { acceptObservedMulticell?: unknown }).acceptObservedMulticell
          expect(typeof (opts as { onAbortDetail?: unknown }).onAbortDetail).toBe('function')
          return { placed: 1, attempts: 1, reason: 'completed', board: [['SECRET']], targetX: 999 }
        }) as never,
        log: (m: string) => {
          logged = m
        },
        error: () => {},
        processLike: makeFakeProcess(),
      },
    )
    expect(order).toEqual(['join', 'run'])
    expect(hold).toBe(100)
    expect(accept).toBe(true)
    expect(JSON.parse(logged)).toEqual({ placed: 1, attempts: 1, reason: 'completed' })
    expect(logged).not.toContain('SECRET')
    expect(logged).not.toContain('999')
  })

  test('help documents the new flag with gating and no provenance claim', async () => {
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
      await main(['bot-board', '--help'])
      const help = log.mock.calls.map((a) => String(a[0])).join('\n')
      expect(help).toContain('--accept-observed-multicell')
      expect(help).toMatch(/ONLY with[\s\S]*--horizontal-hold-ms/i)
      expect(help).toMatch(/no further[\s\S]*keyDown\/Space/i)
      expect(help).toMatch(/cells moved/i)
      expect(sockets).toBe(0)
      expect(BOARD_BOT_HELP).toContain('--accept-observed-multicell')
    } finally {
      log.mockRestore()
      globalThis.WebSocket = WS
    }
  })
})

describe('programmatic option snapshots', () => {
  const base = () => ({
    debugPort: 9222,
    targetId: 'ABC',
    serverPort: 3000,
    cycles: 2,
    intervalMs: 500,
  })

  test('connect and join mutations cannot change captured options or result bounds', async () => {
    const options = {
      ...base(),
      joinRoom: 'ABCD',
      joinWaitMs: 2000,
      horizontalHoldMs: 50,
      acceptObservedMulticell: true,
      diagnostics: true,
    }
    let connected: unknown
    let joined: unknown
    let ran: unknown
    const output: string[] = []
    await runBoardBot(options, {
      processLike: makeFakeProcess(),
      connect: (async (args: unknown) => {
        connected = args
        Object.assign(options, {
          debugPort: 1,
          targetId: 'OTHER',
          serverPort: 1,
          cycles: 1,
          intervalMs: 9999,
          joinRoom: 'WXYZ',
          joinWaitMs: 3000,
          horizontalHoldMs: 999,
          acceptObservedMulticell: false,
          diagnostics: false,
        })
        return { send: async () => ({}), close: () => {} }
      }) as never,
      join: (async (_cdp: unknown, args: unknown) => {
        joined = args
        delete (options as { joinRoom?: string }).joinRoom
        Object.assign(options, { horizontalHoldMs: 0, serverPort: 2 })
      }) as never,
      runMatch: (async (_cdp: unknown, port: number, args: Record<string, unknown>) => {
        ran = {
          port,
          ...args,
          signal: args.signal instanceof AbortSignal,
          onAbortDetail: typeof args.onAbortDetail,
        }
        return { placed: 2, attempts: 2, reason: 'completed' }
      }) as never,
      log: (message) => output.push(message),
      error: () => {},
    })
    expect(connected).toEqual({ port: 9222, targetId: 'ABC' })
    expect(joined).toEqual({ serverPort: 3000, joinRoom: 'ABCD', joinWaitMs: 2000 })
    expect(ran).toEqual({
      port: 3000,
      cycles: 2,
      delayMs: 500,
      signal: true,
      onAbortDetail: 'function',
      horizontalHoldMs: 50,
      acceptObservedMulticell: true,
    })
    expect(output).toEqual(['{"placed":2,"attempts":2,"reason":"completed"}'])
  })

  test('adding join and hold during connect cannot opt in', async () => {
    const options = base()
    let joins = 0
    let runOptions: unknown
    await runBoardBot(options, {
      processLike: makeFakeProcess(),
      connect: (async () => {
        Object.assign(options, {
          joinRoom: 'ABCD',
          horizontalHoldMs: 100,
          acceptObservedMulticell: true,
        })
        return { close: () => {} }
      }) as never,
      join: (async () => {
        joins++
      }) as never,
      runMatch: (async (_cdp: unknown, _port: number, args: Record<string, unknown>) => {
        runOptions = Object.keys(args).sort()
        return { placed: 0, attempts: 0, reason: 'completed' }
      }) as never,
      log: () => {},
      error: () => {},
    })
    expect(joins).toBe(0)
    expect(runOptions).toEqual(['cycles', 'delayMs', 'signal'])
  })

  test('getters, inherited properties, unknown keys, symbols and throwing traps reject before registration', async () => {
    let getters = 0
    const bads: unknown[] = []
    for (const key of ['debugPort', 'targetId', 'joinRoom', 'diagnostics']) {
      const own = base()
      Object.defineProperty(own, key, {
        enumerable: true,
        get() {
          getters++
          return 'secret'
        },
      })
      bads.push(own)
      const inherited = Object.create({
        get [key]() {
          getters++
          return 'secret'
        },
      })
      Object.defineProperties(inherited, Object.getOwnPropertyDescriptors(base()))
      bads.push(inherited)
    }
    bads.push(
      { ...base(), extra: 1 },
      { ...base(), [Symbol('secret')]: 1 },
      { ...base(), cycles: 101 },
      new Proxy(base(), {
        ownKeys() {
          throw new Error('secret')
        },
      }),
      new Proxy(base(), {
        getPrototypeOf() {
          throw new Error('secret')
        },
      }),
    )
    for (const bad of bads) {
      const processLike = makeFakeProcess()
      let connects = 0
      await expect(
        runBoardBot(bad as never, {
          processLike,
          connect: (async () => {
            connects++
            throw 0
          }) as never,
        }),
      ).rejects.toThrow('invalid arguments')
      expect(connects).toBe(0)
      expect(processLike.onCalls).toBe(0)
    }
    expect(getters).toBe(0)
  })

  test('proxy direct reads are never used and descriptor lies are revalidated', async () => {
    let reads = 0
    const proxy = new Proxy(base(), {
      get() {
        reads++
        return 'unchecked'
      },
      getOwnPropertyDescriptor(target, key) {
        const desc = Reflect.getOwnPropertyDescriptor(target, key)
        return key === 'targetId' && desc ? { ...desc, value: 'SAFE' } : desc
      },
    })
    let connectArgs: unknown
    await runBoardBot(proxy, {
      processLike: makeFakeProcess(),
      connect: (async (args: unknown) => {
        connectArgs = args
        return { close: () => {} }
      }) as never,
      runMatch: (async () => ({ placed: 0, attempts: 0, reason: 'completed' })) as never,
      log: () => {},
      error: () => {},
    })
    expect(connectArgs).toEqual({ port: 9222, targetId: 'SAFE' })
    expect(reads).toBe(0)
    const invalid = new Proxy(base(), {
      getOwnPropertyDescriptor(target, key) {
        const desc = Reflect.getOwnPropertyDescriptor(target, key)
        return key === 'debugPort' && desc ? { ...desc, value: 99999 } : desc
      },
    })
    const processLike = makeFakeProcess()
    await expect(runBoardBot(invalid, { processLike })).rejects.toThrow('invalid arguments')
    expect(processLike.onCalls).toBe(0)
  })
})

describe('bot-board join diagnostics (heuristic only, no browser proof)', () => {
  const baseOptions = {
    debugPort: 9222,
    targetId: 'ABC',
    serverPort: 3000,
    cycles: 1,
    intervalMs: 500,
    joinRoom: 'ABCD',
    joinWaitMs: 2000,
  }

  const classified: Array<{ message: string; detail: string }> = [
    { message: 'active game focus verification failed', detail: 'active-focus' },
    { message: 'timed out waiting for active game', detail: 'active-timeout' },
    { message: 'already in a different room', detail: 'room-changed' },
    { message: 'origin check failed', detail: 'origin-check' },
    { message: 'join field lost focus', detail: 'join-field' },
    { message: 'join field changed after input', detail: 'join-field' },
    { message: 'timed out waiting for room join', detail: 'setup-timeout' },
    { message: 'timed out waiting for join field', detail: 'setup-timeout' },
    { message: 'timed out waiting for lobby', detail: 'setup-timeout' },
    { message: 'timed out waiting for home menu', detail: 'setup-timeout' },
    { message: 'timed out waiting for multi menu', detail: 'setup-timeout' },
    { message: 'timed out waiting for #entry_button', detail: 'setup-timeout' },
    { message: 'timed out waiting for #play_multi', detail: 'setup-timeout' },
    { message: 'unsupported screen waiting for lobby', detail: 'unsupported-screen' },
    { message: 'unsupported screen waiting for active game', detail: 'unsupported-screen' },
    { message: 'unsupported screen waiting for home menu', detail: 'unsupported-screen' },
    { message: 'unsupported screen waiting for multi menu', detail: 'unsupported-screen' },
    { message: 'unsupported screen waiting for #entry_button', detail: 'unsupported-screen' },
    { message: 'unsupported screen waiting for #play_multi', detail: 'unsupported-screen' },
    { message: 'unsupported initial screen', detail: 'unsupported-screen' },
    { message: 'unsupported screen before multiplayer', detail: 'unsupported-screen' },
    { message: 'unsupported screen before join', detail: 'unsupported-screen' },
  ]

  test('each classified literal emits one constant enum, no raw, no stdout, no driver', async () => {
    for (const { message, detail } of classified) {
      const logged: string[] = []
      const loggedErr: string[] = []
      const fake = makeFakeProcess()
      let runs = 0
      let closes = 0
      let thrown: unknown
      try {
        await runBoardBot(
          { ...baseOptions, diagnostics: true },
          {
            connect: (async () =>
              ({
                send: async () => ({}),
                close: () => {
                  closes++
                },
              }) as never) as never,
            join: (async () => {
              throw new Error(message)
            }) as never,
            runMatch: (async () => {
              runs++
              return { placed: 1, attempts: 1, reason: 'completed' }
            }) as never,
            log: (m: string) => logged.push(m),
            error: (m: string) => loggedErr.push(m),
            processLike: fake,
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(String((thrown as Error).message)).toBe('bot-board failed')
      expect(runs).toBe(0)
      expect(closes).toBe(1)
      expect(fake.onCalls).toBe(1)
      expect(fake.offCalls).toBe(1)
      expect(fake.listeners.size).toBe(0)
      expect(logged).toHaveLength(0)
      expect(loggedErr).toContain(`bot-board join detail: ${detail}`)
      expect(loggedErr).toContain('bot-board failed')
      expect(loggedErr).toHaveLength(2)
      // No interpolation of the raw message beyond the constant enum.
      for (const text of loggedErr) {
        expect(text).not.toContain('http://')
        expect(text).not.toContain('ws://')
      }
    }
  })

  test('unknown sensitive message and URL map to other only, no raw leak', async () => {
    const secret = 'SECRETJOIN999'
    const logged: string[] = []
    const loggedErr: string[] = []
    const fake = makeFakeProcess()
    let runs = 0
    let closes = 0
    let thrown: unknown
    try {
      await runBoardBot(
        { ...baseOptions, diagnostics: true },
        {
          connect: (async () =>
            ({
              send: async () => ({}),
              close: () => {
                closes++
              },
            }) as never) as never,
          join: (async () => {
            throw new Error(
              `timed out waiting for room join ${secret} https://example.com/abc ws://127.0.0.1:9999/x`,
            )
          }) as never,
          runMatch: (async () => {
            runs++
            return { placed: 1, attempts: 1, reason: 'completed' }
          }) as never,
          log: (m: string) => logged.push(m),
          error: (m: string) => loggedErr.push(m),
          processLike: fake,
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(String((thrown as Error).message)).toBe('bot-board failed')
    expect(runs).toBe(0)
    expect(closes).toBe(1)
    expect(fake.offCalls).toBe(1)
    expect(logged).toHaveLength(0)
    expect(loggedErr).toContain('bot-board join detail: other')
    expect(loggedErr).toContain('bot-board failed')
    expect(loggedErr).toHaveLength(2)
    for (const text of [...logged, ...loggedErr, String((thrown as Error).message)]) {
      expect(text).not.toContain(secret)
      expect(text).not.toContain('example.com')
      expect(text).not.toContain('ws://')
      expect(text).not.toContain('127.0.0.1')
    }
  })

  test('inherited diagnostic lookup values never leak', async () => {
    const sentinel = 'INHERITED_DIAGNOSTIC_SECRET'
    expect(Object.hasOwn(Object.prototype, 'injectedFailure')).toBe(false)
    Object.defineProperty(Object.prototype, 'injectedFailure', {
      value: sentinel,
      configurable: true,
    })
    try {
      for (const message of ['injectedFailure', 'toString', '__proto__']) {
        const logged: string[] = []
        const loggedErr: string[] = []
        await expect(
          runBoardBot(
            { ...baseOptions, diagnostics: true },
            {
              connect: (async () => ({ send: async () => ({}), close: () => {} })) as never,
              join: (async () => {
                throw new Error(message)
              }) as never,
              runMatch: (async () => {
                throw new Error('driver must not run')
              }) as never,
              log: (m: string) => logged.push(m),
              error: (m: string) => loggedErr.push(m),
              processLike: makeFakeProcess(),
            },
          ),
        ).rejects.toThrow('bot-board failed')
        expect(logged).toEqual([])
        expect(loggedErr).toEqual(['bot-board join detail: other', 'bot-board failed'])
        expect([...logged, ...loggedErr].join('\n')).not.toContain(sentinel)
      }
    } finally {
      Reflect.deleteProperty(Object.prototype, 'injectedFailure')
    }
  })

  test('raw user-string throw does not classify, maps to other without raw', async () => {
    const loggedErr: string[] = []
    const logged: string[] = []
    let thrown: unknown
    try {
      await runBoardBot(
        { ...baseOptions, diagnostics: true },
        {
          connect: (async () => ({ send: async () => ({}), close: () => {} }) as never) as never,
          join: (async () => {
            // Same text as a classified literal but not an own-data Error.message.
            throw 'active game focus verification failed'
          }) as never,
          runMatch: (async () => ({ placed: 1, attempts: 1, reason: 'completed' })) as never,
          log: (m: string) => logged.push(m),
          error: (m: string) => loggedErr.push(m),
          processLike: makeFakeProcess(),
        },
      )
    } catch (error) {
      thrown = error
    }
    expect(String((thrown as Error).message)).toBe('bot-board failed')
    expect(logged).toHaveLength(0)
    expect(loggedErr).toContain('bot-board join detail: other')
    expect(loggedErr).not.toContain('bot-board join detail: active-focus')
  })

  test('throwing message getter and proxy traps map to other without invoking getters', async () => {
    // Accessor message whose getter would throw and leak if invoked.
    {
      let getterCalls = 0
      const evil = new Error('already in a different room')
      Object.defineProperty(evil, 'message', {
        get() {
          getterCalls++
          throw new Error('getter boom SECRETGETTER')
        },
        enumerable: true,
        configurable: true,
      })
      const loggedErr: string[] = []
      let thrown: unknown
      try {
        await runBoardBot(
          { ...baseOptions, diagnostics: true },
          {
            connect: (async () => ({ send: async () => ({}), close: () => {} }) as never) as never,
            join: (async () => {
              throw evil
            }) as never,
            runMatch: (async () => ({ placed: 1, attempts: 1, reason: 'completed' })) as never,
            log: () => {},
            error: (m: string) => loggedErr.push(m),
            processLike: makeFakeProcess(),
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(String((thrown as Error).message)).toBe('bot-board failed')
      expect(getterCalls).toBe(0)
      expect(loggedErr).toContain('bot-board join detail: other')
      for (const text of loggedErr) expect(text).not.toContain('SECRETGETTER')
    }
    // Proxy whose get trap must never run; descriptor-trap failure still maps to other.
    {
      let getCalls = 0
      const target = new Error('origin check failed')
      const proxied = new Proxy(target, {
        get(t, p, receiver) {
          getCalls++
          return Reflect.get(t, p, receiver)
        },
        getOwnPropertyDescriptor(t, p) {
          if (p === 'message') throw new Error('trap boom SECRETTRAP')
          return Reflect.getOwnPropertyDescriptor(t, p)
        },
      })
      const loggedErr: string[] = []
      let thrown: unknown
      try {
        await runBoardBot(
          { ...baseOptions, diagnostics: true },
          {
            connect: (async () => ({ send: async () => ({}), close: () => {} }) as never) as never,
            join: (async () => {
              throw proxied
            }) as never,
            runMatch: (async () => ({ placed: 1, attempts: 1, reason: 'completed' })) as never,
            log: () => {},
            error: (m: string) => loggedErr.push(m),
            processLike: makeFakeProcess(),
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(String((thrown as Error).message)).toBe('bot-board failed')
      expect(getCalls).toBe(0)
      expect(loggedErr).toContain('bot-board join detail: other')
      for (const text of loggedErr) expect(text).not.toContain('SECRETTRAP')
    }
  })

  test('cancellations suppress join detail even when spoofed', async () => {
    // Real abort before classification: no join detail, cancelled exit.
    {
      const loggedErr: string[] = []
      const logged: string[] = []
      const fake = makeFakeProcess()
      let runs = 0
      let thrown: unknown
      try {
        await runBoardBot(
          { ...baseOptions, diagnostics: true },
          {
            connect: (async () => ({ send: async () => ({}), close: () => {} }) as never) as never,
            join: (async () => {
              fake.lastOn?.()
              throw new Error('active game focus verification failed')
            }) as never,
            runMatch: (async () => {
              runs++
              return { placed: 1, attempts: 1, reason: 'completed' }
            }) as never,
            log: (m: string) => logged.push(m),
            error: (m: string) => loggedErr.push(m),
            processLike: fake,
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(String((thrown as Error).message)).toBe('bot-board: cancelled')
      expect(runs).toBe(0)
      expect(logged).toHaveLength(0)
      expect(loggedErr.join('\n')).not.toContain('bot-board join detail:')
    }
    // Spoofed cancellation message without an abort: still no join detail.
    {
      const loggedErr: string[] = []
      const logged: string[] = []
      let runs = 0
      let thrown: unknown
      try {
        await runBoardBot(
          { ...baseOptions, diagnostics: true },
          {
            connect: (async () => ({ send: async () => ({}), close: () => {} }) as never) as never,
            join: (async () => {
              throw new Error('bot-board: cancelled')
            }) as never,
            runMatch: (async () => {
              runs++
              return { placed: 1, attempts: 1, reason: 'completed' }
            }) as never,
            log: (m: string) => logged.push(m),
            error: (m: string) => loggedErr.push(m),
            processLike: makeFakeProcess(),
          },
        )
      } catch (error) {
        thrown = error
      }
      expect(String((thrown as Error).message)).toBe('bot-board failed')
      expect(runs).toBe(0)
      expect(logged).toHaveLength(0)
      expect(loggedErr.join('\n')).not.toContain('bot-board join detail:')
      expect(loggedErr).toContain('bot-board failed')
    }
  })

  test('flag off leaves stderr unchanged with zero extra lines', async () => {
    for (const opts of [{ ...baseOptions }, { ...baseOptions }]) {
      const logged: string[] = []
      const loggedErr: string[] = []
      const fake = makeFakeProcess()
      let runs = 0
      let closes = 0
      let thrown: unknown
      try {
        await runBoardBot(opts, {
          connect: (async () =>
            ({
              send: async () => ({}),
              close: () => {
                closes++
              },
            }) as never) as never,
          join: (async () => {
            throw new Error('active game focus verification failed')
          }) as never,
          runMatch: (async () => {
            runs++
            return { placed: 1, attempts: 1, reason: 'completed' }
          }) as never,
          log: (m: string) => logged.push(m),
          error: (m: string) => loggedErr.push(m),
          processLike: fake,
        })
      } catch (error) {
        thrown = error
      }
      expect(String((thrown as Error).message)).toBe('bot-board failed')
      expect(runs).toBe(0)
      expect(closes).toBe(1)
      expect(fake.offCalls).toBe(1)
      expect(logged).toHaveLength(0)
      expect(loggedErr).toEqual(['bot-board failed'])
    }
  })

  test('no join detail on connect failure, post-join success, or gameplay failure', async () => {
    // Connect failure with diagnostics on: generic failure only.
    {
      const loggedErr: string[] = []
      await expect(
        runBoardBot(
          { ...baseOptions, diagnostics: true },
          {
            connect: (async () => {
              throw new Error('connect boom')
            }) as never,
            join: (async () => {}) as never,
            runMatch: (async () => ({ placed: 1, attempts: 1, reason: 'completed' })) as never,
            log: () => {},
            error: (m: string) => loggedErr.push(m),
            processLike: makeFakeProcess(),
          },
        ),
      ).rejects.toThrow('bot-board failed')
      expect(loggedErr.join('\n')).not.toContain('bot-board join detail:')
    }
    // Successful join then gameplay throw: generic failure only.
    {
      const loggedErr: string[] = []
      const logged: string[] = []
      let joins = 0
      await expect(
        runBoardBot(
          { ...baseOptions, diagnostics: true },
          {
            connect: (async () => ({ send: async () => ({}), close: () => {} }) as never) as never,
            join: (async () => {
              joins++
            }) as never,
            runMatch: (async () => {
              throw new Error('run boom')
            }) as never,
            log: (m: string) => logged.push(m),
            error: (m: string) => loggedErr.push(m),
            processLike: makeFakeProcess(),
          },
        ),
      ).rejects.toThrow('bot-board failed')
      expect(joins).toBe(1)
      expect(logged).toHaveLength(0)
      expect(loggedErr.join('\n')).not.toContain('bot-board join detail:')
    }
    // Successful join then terminal aborted: abort detail only, no join detail.
    {
      const loggedErr: string[] = []
      const logged: string[] = []
      await runBoardBot(
        { ...baseOptions, diagnostics: true },
        {
          connect: (async () => ({ send: async () => ({}), close: () => {} }) as never) as never,
          join: (async () => {}) as never,
          runMatch: (async (_cdp: unknown, _port: unknown, opts: unknown) => {
            ;(opts as { onAbortDetail?: (d: unknown) => void }).onAbortDetail?.('timeout')
            return { placed: 0, attempts: 1, reason: 'aborted' }
          }) as never,
          log: (m: string) => logged.push(m),
          error: (m: string) => loggedErr.push(m),
          processLike: makeFakeProcess(),
        },
      ).catch(() => {})
      expect(logged).toHaveLength(1)
      expect(loggedErr.join('\n')).toContain('bot-board abort detail: timeout')
      expect(loggedErr.join('\n')).not.toContain('bot-board join detail:')
    }
  })

  test('help separates join detail from abort detail and promises no input effect', async () => {
    expect(BOARD_BOT_HELP).toContain('bot-board join detail:')
    expect(BOARD_BOT_HELP).toContain('bot-board abort detail:')
    expect(BOARD_BOT_HELP).toContain('active-focus')
    expect(BOARD_BOT_HELP).toContain('setup-timeout')
    expect(BOARD_BOT_HELP).toContain('one total budget for joining and waiting for START')
    expect(BOARD_BOT_HELP).toContain('other')
    expect(BOARD_BOT_HELP).toMatch(/heuristic only/i)
    expect(BOARD_BOT_HELP).toMatch(/spoof/i)
    expect(BOARD_BOT_HELP).toMatch(/not.*authenticated cause|authenticated.*cause/i)
    expect(BOARD_BOT_HELP).toMatch(/not.*focus proof|focus proof/i)
    expect(BOARD_BOT_HELP).toMatch(/never.*retr/i)
    expect(BOARD_BOT_HELP).toMatch(/never.*changes input|never changes input/i)
  })
})
