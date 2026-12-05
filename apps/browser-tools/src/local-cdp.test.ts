/**
 * Transport-only tests for src/local-cdp.ts.
 *
 * All servers are `Bun.serve` bound to 127.0.0.1 with an ephemeral port
 * (port 0); no external network is used. Every server is stopped in a
 * `finally` block so no path leaks a listener. Timers are kept short
 * (<= 300ms) and connections are closed on every path.
 */
import { describe, expect, test } from 'bun:test'
import { connectLocalCdp } from './local-cdp'
import type { Server, ServerWebSocket } from 'bun'

type Ws = ServerWebSocket<unknown>

interface MockContext {
  server: Server<unknown>
  port: number
  received: string[]
  peer: () => Ws | undefined
}

async function withMockServer(
  handlers: {
    onMessage?: (ws: Ws, text: string, ctx: MockContext) => void
    onOpen?: (ws: Ws, ctx: MockContext) => void
  },
  run: (ctx: MockContext) => Promise<void>,
): Promise<void> {
  const received: string[] = []
  let peer: Ws | undefined
  const holder: { ctx?: MockContext } = {}
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, srv) {
      if (srv.upgrade(req)) return undefined
      return new Response('upgrade required', { status: 426 })
    },
    websocket: {
      open(ws) {
        peer = ws as Ws
        if (holder.ctx !== undefined) handlers.onOpen?.(ws as Ws, holder.ctx)
      },
      message(ws, message) {
        const ctx = holder.ctx
        if (ctx === undefined) return
        const text =
          typeof message === 'string'
            ? message
            : Buffer.from(message as Uint8Array).toString('utf8')
        received.push(text)
        handlers.onMessage?.(ws as Ws, text, ctx)
      },
    },
  })
  const actualPort = server.port
  if (actualPort === undefined) {
    server.stop(true)
    throw new Error('mock server did not bind a port')
  }
  const ctx: MockContext = { server, port: actualPort, received, peer: () => peer }
  holder.ctx = ctx
  try {
    await run(ctx)
  } finally {
    try {
      peer?.close()
    } catch {
      // Best-effort peer close during teardown.
    }
    server.stop(true)
  }
}

function parseReceived(received: string[]): Array<{ id: number; method: string }> {
  return received.map((text) => {
    const parsed = JSON.parse(text) as { id: number; method: string }
    return { id: parsed.id, method: parsed.method }
  })
}

describe('local-cdp transport', () => {
  test('a response missing result rejects instead of leaving the request pending', async () => {
    await withMockServer(
      {
        onMessage(ws, text) {
          ws.send(JSON.stringify({ id: JSON.parse(text).id }))
        },
      },
      async (ctx) => {
        const conn = await connectLocalCdp({
          port: ctx.port,
          targetId: 'missing-result',
          timeoutMs: 100,
        })
        try {
          await expect(conn.send('Page.enable')).rejects.toThrow('missing result')
          await expect(conn.send('Page.enable')).rejects.toThrow('closed')
        } finally {
          conn.close()
        }
      },
    )
  })

  test('enforces UTF-8 byte limits rather than string length', async () => {
    await withMockServer(
      {
        onMessage(ws, text) {
          ws.send(JSON.stringify({ id: JSON.parse(text).id, result: { value: 'あ'.repeat(500) } }))
        },
      },
      async (ctx) => {
        const conn = await connectLocalCdp({
          port: ctx.port,
          targetId: 'byte-limit',
          timeoutMs: 100,
          maxMessageBytes: 1024,
        })
        try {
          await expect(conn.send('Page.enable')).rejects.toThrow('exceeds maxMessageBytes')
        } finally {
          conn.close()
        }
      },
    )
  })

  test('sends incrementing ids and routes results', async () => {
    await withMockServer(
      {
        onMessage(ws, text) {
          const msg = JSON.parse(text) as { id: number }
          ws.send(JSON.stringify({ id: msg.id, result: { ok: true } }))
        },
      },
      async (ctx) => {
        const conn = await connectLocalCdp({
          port: ctx.port,
          targetId: 'test-id-1',
          timeoutMs: 300,
        })
        try {
          const first = await conn.send('Page.enable')
          const second = await conn.send('Runtime.evaluate', { expression: '1+1' })
          expect(first).toEqual({ ok: true })
          expect(second).toEqual({ ok: true })
          expect(parseReceived(ctx.received)).toEqual([
            { id: 1, method: 'Page.enable' },
            { id: 2, method: 'Runtime.evaluate' },
          ])
        } finally {
          conn.close()
        }
      },
    )
  })

  test('fresh connections do not retain id state', async () => {
    const seen: number[] = []
    for (let round = 0; round < 2; round += 1) {
      await withMockServer(
        {
          onMessage(ws, text) {
            const msg = JSON.parse(text) as { id: number }
            seen.push(msg.id)
            ws.send(JSON.stringify({ id: msg.id, result: { round } }))
          },
        },
        async (ctx) => {
          const conn = await connectLocalCdp({
            port: ctx.port,
            targetId: 'fresh-id',
            timeoutMs: 300,
          })
          try {
            await conn.send('Page.enable')
          } finally {
            conn.close()
          }
        },
      )
    }
    expect(seen).toEqual([1, 1])
  })

  test('routes concurrent out-of-order responses', async () => {
    await withMockServer(
      {
        onMessage(ws, text, ctx) {
          // Respond only once all three commands arrived, in reverse order.
          if (ctx.received.length === 3) {
            const ids = ctx.received.map((raw) => (JSON.parse(raw) as { id: number }).id)
            for (const id of [...ids].reverse()) {
              ws.send(JSON.stringify({ id, result: { forId: id } }))
            }
          }
        },
      },
      async (ctx) => {
        const conn = await connectLocalCdp({ port: ctx.port, targetId: 'ooo-id', timeoutMs: 300 })
        try {
          const [a, b, c] = await Promise.all([
            conn.send('A.first'),
            conn.send('B.second'),
            conn.send('C.third'),
          ])
          expect(a).toEqual({ forId: 1 })
          expect(b).toEqual({ forId: 2 })
          expect(c).toEqual({ forId: 3 })
        } finally {
          conn.close()
        }
      },
    )
  })

  test('rejects only the command with a CDP error and stays usable', async () => {
    await withMockServer(
      {
        onMessage(ws, text) {
          const msg = JSON.parse(text) as { id: number; method: string }
          if (msg.method === 'Bad.method') {
            ws.send(
              JSON.stringify({ id: msg.id, error: { code: -32601, message: 'No such method' } }),
            )
          } else {
            ws.send(JSON.stringify({ id: msg.id, result: { fine: true } }))
          }
        },
      },
      async (ctx) => {
        const conn = await connectLocalCdp({ port: ctx.port, targetId: 'err-id', timeoutMs: 300 })
        try {
          const [good, bad] = await Promise.allSettled([
            conn.send('Page.enable'),
            conn.send('Bad.method'),
          ])
          expect(good.status).toBe('fulfilled')
          expect(bad.status).toBe('rejected')
          if (bad.status === 'rejected') expect(String(bad.reason)).toMatch(/No such method/)
          // Connection is still usable after an individual error.
          await expect(conn.send('Page.enable')).resolves.toEqual({ fine: true })
        } finally {
          conn.close()
        }
      },
    )
  })

  test('each command times out and frees its slot', async () => {
    await withMockServer({}, async (ctx) => {
      const conn = await connectLocalCdp({ port: ctx.port, targetId: 'timeout-id', timeoutMs: 50 })
      try {
        await expect(conn.send('Page.enable')).rejects.toThrow(/timed out/)
        // Slot was cleaned up, so a second command can be attempted (and times out too).
        await expect(conn.send('Page.enable')).rejects.toThrow(/timed out/)
      } finally {
        conn.close()
      }
    })
  })

  test('close is idempotent and rejects pending and later sends', async () => {
    await withMockServer({}, async (ctx) => {
      const conn = await connectLocalCdp({ port: ctx.port, targetId: 'close-id', timeoutMs: 300 })
      const pending = conn.send('Page.enable')
      conn.close()
      await expect(pending).rejects.toThrow(/closed/)
      expect(() => conn.close()).not.toThrow()
      await expect(conn.send('Page.enable')).rejects.toThrow(/closed/)
    })
  })

  test('remote close rejects pending commands', async () => {
    await withMockServer(
      {
        onMessage(ws) {
          ws.close()
        },
      },
      async (ctx) => {
        const conn = await connectLocalCdp({
          port: ctx.port,
          targetId: 'remote-close',
          timeoutMs: 300,
        })
        try {
          await expect(conn.send('Page.enable')).rejects.toThrow(/closed/)
        } finally {
          conn.close()
        }
      },
    )
  })

  test('ignores spoofed events without an id', async () => {
    await withMockServer(
      {
        onMessage(ws, text) {
          const msg = JSON.parse(text) as { id: number }
          ws.send(JSON.stringify({ method: 'Runtime.consoleAPICalled', params: { fake: true } }))
          ws.send(JSON.stringify({ id: msg.id, result: { real: true } }))
        },
      },
      async (ctx) => {
        const conn = await connectLocalCdp({ port: ctx.port, targetId: 'event-id', timeoutMs: 300 })
        try {
          await expect(conn.send('Page.enable')).resolves.toEqual({ real: true })
        } finally {
          conn.close()
        }
      },
    )
  })

  test('oversized response closes the connection safely', async () => {
    await withMockServer(
      {
        onMessage(ws, text) {
          const msg = JSON.parse(text) as { id: number }
          // Valid JSON framing but larger than the 1KiB test budget.
          ws.send(JSON.stringify({ id: msg.id, result: { blob: 'x'.repeat(2048) } }))
        },
      },
      async (ctx) => {
        const conn = await connectLocalCdp({
          port: ctx.port,
          targetId: 'big-id',
          timeoutMs: 300,
          maxMessageBytes: 1024,
        })
        try {
          await expect(conn.send('Page.enable')).rejects.toThrow(/exceeds maxMessageBytes|closed/)
          // Fail-closed: further sends are rejected.
          await expect(conn.send('Page.enable')).rejects.toThrow(/closed/)
        } finally {
          conn.close()
        }
      },
    )
  })

  test('malformed message closes the connection safely', async () => {
    await withMockServer(
      {
        onMessage(ws) {
          ws.send('not-json{{{')
        },
      },
      async (ctx) => {
        const conn = await connectLocalCdp({
          port: ctx.port,
          targetId: 'malformed-id',
          timeoutMs: 300,
        })
        try {
          await expect(conn.send('Page.enable')).rejects.toThrow(/malformed|closed/)
          await expect(conn.send('Page.enable')).rejects.toThrow(/closed/)
        } finally {
          conn.close()
        }
      },
    )
  })

  test('ignores unknown response ids', async () => {
    await withMockServer(
      {
        onMessage(ws, text) {
          const msg = JSON.parse(text) as { id: number }
          ws.send(JSON.stringify({ id: 999999, result: { spoof: true } }))
          ws.send(JSON.stringify({ id: msg.id, result: { real: true } }))
        },
      },
      async (ctx) => {
        const conn = await connectLocalCdp({
          port: ctx.port,
          targetId: 'unknown-id',
          timeoutMs: 300,
        })
        try {
          await expect(conn.send('Page.enable')).resolves.toEqual({ real: true })
        } finally {
          conn.close()
        }
      },
    )
  })

  test('rejects non-loopback shapes, bad ports, ids, and bounds without network', async () => {
    // No server is started here; all of these must fail on validation alone.
    const badPorts: unknown[] = [
      0,
      -1,
      65536,
      1.5,
      Number.NaN,
      Number.MAX_SAFE_INTEGER + 1,
      '8080',
      undefined,
    ]
    for (const port of badPorts) {
      await expect(
        connectLocalCdp({ port: port as number, targetId: 'valid-id' }),
      ).rejects.toThrow()
    }
    const badIds: unknown[] = [
      '',
      'a/b',
      '../x',
      'http://127.0.0.1:1',
      'ws://127.0.0.1:1/devtools/page/x',
      'id with space',
      'a:b',
      'user:pass@host',
      '::1',
      'a'.repeat(129),
      'é',
      'a@b',
    ]
    for (const targetId of badIds) {
      await expect(connectLocalCdp({ port: 1, targetId: targetId as string })).rejects.toThrow()
    }
    await expect(connectLocalCdp({ port: 1, targetId: 'ok', timeoutMs: 0 })).rejects.toThrow()
    await expect(connectLocalCdp({ port: 1, targetId: 'ok', timeoutMs: 100_000 })).rejects.toThrow()
    await expect(
      connectLocalCdp({ port: 1, targetId: 'ok', maxMessageBytes: 100 }),
    ).rejects.toThrow()
    await expect(
      connectLocalCdp({ port: 1, targetId: 'ok', maxMessageBytes: 8 * 1024 * 1024 }),
    ).rejects.toThrow()
    await expect(connectLocalCdp(null as never)).rejects.toThrow()
  })

  test('ignores caller-supplied url/hostname fields and stays on loopback', async () => {
    await withMockServer(
      {
        onMessage(ws, text) {
          const msg = JSON.parse(text) as { id: number }
          ws.send(JSON.stringify({ id: msg.id, result: { loopback: true } }))
        },
      },
      async (ctx) => {
        const conn = await connectLocalCdp({
          port: ctx.port,
          targetId: 'loopback-id',
          timeoutMs: 300,
          url: 'ws://evil.example:9/',
          hostname: 'evil.example',
        } as never)
        try {
          // Extra fields are not honored: the mock on 127.0.0.1 still answers.
          await expect(conn.send('Page.enable')).resolves.toEqual({ loopback: true })
        } finally {
          conn.close()
        }
      },
    )
  })

  test('validates send arguments without leaking pending slots', async () => {
    await withMockServer(
      {
        onMessage(ws, text) {
          const msg = JSON.parse(text) as { id: number }
          ws.send(JSON.stringify({ id: msg.id, result: { ok: true } }))
        },
      },
      async (ctx) => {
        const conn = await connectLocalCdp({
          port: ctx.port,
          targetId: 'send-args',
          timeoutMs: 300,
        })
        try {
          await expect(conn.send('')).rejects.toThrow()
          await expect(conn.send('Bad Method!')).rejects.toThrow()
          await expect(conn.send('Page.enable', null as never)).rejects.toThrow()
          // Invalid sends never consumed ids or slots: next valid send uses id 1.
          await expect(conn.send('Page.enable')).resolves.toEqual({ ok: true })
          expect(parseReceived(ctx.received)).toEqual([{ id: 1, method: 'Page.enable' }])
        } finally {
          conn.close()
        }
      },
    )
  })
})
