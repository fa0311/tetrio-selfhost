import { describe, expect, spyOn, test } from 'bun:test'
import { runBrowserTools as main } from './index'
import { planBotPiece } from './bot-input'
import { parseBotArgs as keyboardParse, runBot as keyboardRun } from './keyboard-bot'
import { parseBotArgs as exampleParse, runBot as exampleRun } from '../../../examples/drive-bot'
import type { ServerWebSocket } from 'bun'

type Request = { id: number; method: string; params: Record<string, unknown> }

async function withMockCdp(
  run: (debugPort: number, requests: Request[]) => Promise<void>,
  serverPort = 43893,
) {
  const requests: Request[] = []
  let peer: ServerWebSocket<unknown> | undefined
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
        const request = JSON.parse(String(message)) as Request
        requests.push(request)
        if (request.method === 'Runtime.evaluate') {
          ws.send(
            JSON.stringify({
              id: request.id,
              result: { result: { type: 'string', value: `http://127.0.0.1:${serverPort}` } },
            }),
          )
        } else {
          ws.send(JSON.stringify({ id: request.id, result: {} }))
        }
      },
    },
  })
  try {
    if (!server.port) throw new Error('mock CDP failed to bind')
    await run(server.port, requests)
  } finally {
    peer?.close()
    server.stop(true)
  }
}

describe('bot CLI (root main)', () => {
  test('root main bot dispatches actual matching input', async () => {
    await withMockCdp(async (debugPort, requests) => {
      const err = spyOn(console, 'error').mockImplementation(() => {})
      try {
        await main([
          'bot',
          '--debug-port',
          String(debugPort),
          '--target-id',
          'ABC',
          '--server-port',
          '43893',
          '--interval-ms',
          '250',
          '--seed',
          '1',
        ])
        const warning = err.mock.calls.map((a) => String(a[0])).join('\n')
        expect(warning).toMatch(/manually started/i)
      } finally {
        err.mockRestore()
      }
      const expected = planBotPiece(1, 0).flatMap((event) =>
        event.type === 'keyDown'
          ? [
              {
                method: 'Runtime.evaluate',
                params: { expression: 'location.origin', returnByValue: true },
              },
              { method: 'Input.dispatchKeyEvent', params: { ...event } },
            ]
          : [{ method: 'Input.dispatchKeyEvent', params: { ...event } }],
      )
      expect(requests.map(({ method, params }) => ({ method, params }))).toEqual(expected)
    })
  })

  test('bot --help prints usage without network', async () => {
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        async () => {
          throw new Error('network must not be used for --help')
        },
        { preconnect: fetch.preconnect },
      ),
    )
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      await main(['bot', '--help'])
      const help = log.mock.calls.map((a) => String(a[0])).join('\n')
      expect(help).toMatch(/Usage: bun run browser:bot/)
      expect(help).toMatch(/--debug-port/)
      expect(help).toMatch(/manually/i)
      expect(help).toMatch(/weak/i)
      expect(help).toMatch(/--join-room/)
      expect(help).toMatch(/no\s+authoritative end detection/i)
      expect(help).toContain('--require-custom-game')
      expect(fetchSpy.mock.calls.length).toBe(0)
    } finally {
      log.mockRestore()
      fetchSpy.mockRestore()
    }
  })

  test('invalid bot args reject before any socket and leak no credentials', async () => {
    await withMockCdp(async (debugPort, requests) => {
      const err = spyOn(console, 'error').mockImplementation(() => {})
      try {
        const secret = 'SECRETABC123'
        const good = [
          'bot',
          '--debug-port',
          String(debugPort),
          '--target-id',
          'ABC',
          '--server-port',
          '43893',
          '--interval-ms',
          '250',
          '--seed',
          '1',
        ]
        // Missing required arg.
        await expect(main(['bot', '--debug-port', String(debugPort)])).rejects.toThrow()
        // Wrong flag value type.
        await expect(
          main([
            'bot',
            '--debug-port',
            'notaport',
            '--target-id',
            secret,
            '--server-port',
            '43893',
            '--interval-ms',
            '250',
            '--seed',
            '1',
          ]),
        ).rejects.toThrow()
        // Out-of-range server port.
        await expect(
          main([
            'bot',
            '--debug-port',
            String(debugPort),
            '--target-id',
            secret,
            '--server-port',
            '99999',
            '--interval-ms',
            '250',
            '--seed',
            '1',
          ]),
        ).rejects.toThrow()
        // Duplicate flag.
        await expect(main([...good, '--seed', '1'])).rejects.toThrow()
        expect(requests.length).toBe(0)
        // No credentials in diagnostics.
        for (const args of [
          [
            'bot',
            '--debug-port',
            'notaport',
            '--target-id',
            secret,
            '--server-port',
            '43893',
            '--interval-ms',
            '250',
            '--seed',
            '1',
          ],
          [
            'bot',
            '--debug-port',
            String(debugPort),
            '--target-id',
            secret,
            '--server-port',
            '99999',
            '--interval-ms',
            '250',
            '--seed',
            '1',
          ],
        ]) {
          try {
            await main(args)
            expect.unreachable()
          } catch (error) {
            expect(String(error instanceof Error ? error.message : error)).not.toContain(secret)
          }
        }
        expect(requests.length).toBe(0)
      } finally {
        err.mockRestore()
      }
    })
  })

  test('example wrapper re-exports the same bot functions', async () => {
    expect(exampleParse).toBe(keyboardParse)
    expect(exampleRun).toBe(keyboardRun)
    // Wrapper still validates identically.
    expect(() =>
      exampleParse([
        '--debug-port',
        '9222',
        '--target-id',
        'ABC',
        '--server-port',
        '1',
        '--interval-ms',
        '250',
        '--seed',
        '1',
      ]),
    ).not.toThrow()
    expect(() => keyboardParse([])).toThrow()
    expect(() => exampleParse([])).toThrow()
    const wrapper = await Bun.file(
      new URL('../../../examples/drive-bot.ts', import.meta.url),
    ).text()
    expect(wrapper).toContain('keyboard-bot')
    expect(wrapper).toContain('import.meta.main')
    expect(wrapper).toContain('--help')
    const core = await Bun.file(new URL('./keyboard-bot.ts', import.meta.url)).text()
    expect(core).not.toContain('import.meta.main')
    expect(core).not.toContain('process.argv')
    expect(core).toContain('checkOrigin')
    const root = await Bun.file(new URL('./index.ts', import.meta.url)).text()
    expect(root).toContain('keyboard-bot')
    expect(root).not.toContain('examples/drive-bot')
  })

  test('rejects unknown browser commands', async () => {
    await expect(main(['frobnicate'])).rejects.toThrow('Unknown command')
  })
})
