import { describe, expect, test } from 'bun:test'
import { readdirSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Packr } from 'msgpackr'
import {
  isApiBrowserRequestAllowed,
  isSameOriginWebSocketRequest,
  main,
  startServer,
} from './index'
import { decodeRibbonPacket, encodeRibbonCommand } from '@tetrio-selfhost/compatible-api/ribbon'

const client = {
  html: '<html>local</html>',
  scripts: [
    { url: 'https://example.org/a.js', path: '/a.js?v=1', source: 'const a = 1', replacements: 0 },
    {
      url: 'https://tetr.io/js/tetrio.js',
      path: '/js/tetrio.js',
      source: 'local game',
      replacements: 0,
    },
    {
      url: 'https://tetr.io/bootstrap.js',
      path: '/bootstrap.js?hv=commit123.cycle456.build789',
      source: '',
      replacements: 0,
    },
  ],
  warnings: [],
  resources: [
    {
      url: 'https://tetr.io/icon.png',
      path: '/icon.png?v=1',
      bodyBase64: 'AAEC/w==',
      contentType: 'image/png',
    },
  ],
}

describe('loopback server integration', () => {
  test('rejects invalid allow-origin values before binding', async () => {
    for (const bad of [
      ['serve', '--allow-origin', 'not-a-url'],
      ['serve', '--allow-origin', 'ftp://host.example'],
      ['serve', '--allow-origin', 'https://host.example/path'],
      ['serve', '--allow-origin', 'https://host.example?x=1'],
      ['serve', '--allow-origin', 'https://user@host.example'],
    ]) {
      await expect(main(bad)).rejects.toThrow('--allow-origin')
    }
  })
  test('shares authenticated HTTP users with a real Ribbon websocket', async () => {
    const server = startServer(client, 0, false, { onDemandAssets: false })
    const base = `http://127.0.0.1:${server.port}`
    let socket: WebSocket | undefined
    try {
      const response = await fetch(`${base}/api/users/authenticate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'LocalBot', password: 'local-bot' }),
      })
      expect(response.status).toBe(200)
      const login = (await response.json()) as { token: string }
      const html = await fetch(base)
      expect(html.headers.get('content-security-policy')).toContain("connect-src 'self'")
      expect(await (await fetch(`${base}/a.js?v=1`)).text()).toBe('const a = 1')
      expect(
        await (await fetch(`${base}/js/tetrio.js?hv=commit123.cycle456.build789`)).text(),
      ).toBe('local game')
      expect((await fetch(`${base}/a.js?v=2`)).status).toBe(404)
      const icon = await fetch(`${base}/icon.png?v=1`)
      expect(icon.headers.get('content-type')).toBe('image/png')
      expect(Array.from(new Uint8Array(await icon.arrayBuffer()))).toEqual([0, 1, 2, 255])
      expect((await fetch(`${base}/icon.png?v=2`)).status).toBe(404)
      expect((await fetch(`${base}/missing`)).status).toBe(404)
      const environment = await (await fetch(`${base}/api/server/environment`)).json()
      expect(environment.signature).toMatchObject({
        client: { commit: { id: 'commit123' }, build: { id: 'build789' } },
        serverCycle: 'cycle456',
      })
      const ribbon = (await (await fetch(`${base}/api/server/ribbon`)).json()) as {
        endpoint: string
      }
      expect(ribbon.endpoint).toBe('/ribbon/local')
      expect(
        (
          await fetch(`${base}${ribbon.endpoint}`, {
            headers: { origin: 'https://untrusted.example' },
          })
        ).status,
      ).toBe(403)
      socket = new WebSocket(`ws://127.0.0.1:${server.port}${ribbon.endpoint}`)
      socket.binaryType = 'arraybuffer'
      const packets: Uint8Array[] = []
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('WebSocket handshake timeout')), 3000)
        socket!.onerror = () => {
          clearTimeout(timeout)
          reject(new Error('WebSocket error'))
        }
        socket!.onopen = () => socket!.send(new Uint8Array([25]))
        socket!.onmessage = (event) => {
          const packet = new Uint8Array(event.data as ArrayBuffer)
          packets.push(packet)
          if (packets.length === 1)
            socket!.send(encodeRibbonCommand(210, { token: login.token }, 1))
          else {
            clearTimeout(timeout)
            resolve()
          }
        }
      })
      expect(packets[0]![0]).toBe(7)
      expect(decodeRibbonPacket(packets[1]!)).toMatchObject({
        command: 210,
        data: { success: true },
      })
    } finally {
      socket?.close()
      server.stop(true)
    }
  })
  test('sandboxes all snapshot resources without changing shell or scripts', async () => {
    const assets = [
      {
        path: '/res/disguised.png?v=1',
        contentType: 'text/html; charset=utf-8',
        bytes: Buffer.from('<script>attack()</script>'),
      },
      {
        path: '/res/active.svg',
        contentType: 'image/svg+xml',
        bytes: Buffer.from(
          '<svg xmlns="http://www.w3.org/2000/svg"><script>attack()</script></svg>',
        ),
      },
      { path: '/res/normal.png', contentType: 'image/png', bytes: Buffer.from([0, 1, 2, 255]) },
      {
        path: '/res/style.css',
        contentType: 'text/css; charset=utf-8',
        bytes: Buffer.from('body { color: red; }'),
      },
    ]
    const snapshot = {
      ...client,
      resources: assets.map(({ path, contentType, bytes }) => ({
        path,
        contentType,
        bodyBase64: bytes.toString('base64'),
        url: `https://tetr.io${path}`,
      })),
    }
    const server = startServer(snapshot, 0, false, { onDemandAssets: false })
    const base = `http://127.0.0.1:${server.port}`
    try {
      for (const asset of assets) {
        const response = await fetch(`${base}${asset.path}`)
        expect(response.status).toBe(200)
        expect(response.headers.get('content-security-policy')).toBe('sandbox')
        expect(response.headers.get('x-content-type-options')).toBe('nosniff')
        expect(response.headers.get('content-type')).toBe(asset.contentType)
        expect(Buffer.from(await response.arrayBuffer())).toEqual(asset.bytes)
      }
      expect((await fetch(`${base}/res/disguised.png?v=2`)).status).toBe(404)
      const shell = await fetch(base)
      expect(shell.status).toBe(200)
      expect(shell.headers.get('content-security-policy')).toContain("connect-src 'self'")
      expect(await shell.text()).toBe(client.html)
      const script = await fetch(`${base}/a.js?v=1`)
      expect(script.status).toBe(200)
      expect(script.headers.get('content-security-policy')).toBeNull()
      expect(script.headers.get('content-type')).toBe('application/javascript; charset=utf-8')
      expect(await script.text()).toBe('const a = 1')
    } finally {
      server.stop(true)
    }
  })
  test('serves the local result fallback only with the experimental flag', async () => {
    const source = 'async function er(e,t){return await new Promise((e=>{t._submitResolve=e}))}'
    const snapshot = {
      ...client,
      scripts: [
        { url: 'https://tetr.io/js/tetrio.js', path: '/js/tetrio.js', source, replacements: 0 },
      ],
    }
    const normal = startServer(snapshot, 0, false, { onDemandAssets: false })
    const experimental = startServer(snapshot, 0, true, { onDemandAssets: false })
    try {
      const normalSource = await (
        await fetch(`http://127.0.0.1:${normal.port}/js/tetrio.js`)
      ).text()
      const patchedSource = await (
        await fetch(`http://127.0.0.1:${experimental.port}/js/tetrio.js`)
      ).text()
      expect(normalSource).toBe(source)
      expect(patchedSource).toContain('location.hostname==="127.0.0.1"')
      expect(patchedSource).toContain('submitted:false')
      expect(snapshot.scripts[0]!.source).toBe(source)
    } finally {
      normal.stop(true)
      experimental.stop(true)
    }
  })
  test('fetches snapshot-missing res assets on demand and caches them', async () => {
    let upstreamCalls = 0
    const server = startServer(client, 0, false, {
      upstream: 'https://tetr.io',
      fetch: async (input) => {
        upstreamCalls++
        const url = new URL(String(input))
        if (url.pathname === '/res/dynamic.png')
          return new Response(new Uint8Array([9, 9]), {
            headers: { 'content-type': 'image/png' },
          })
        return new Response('nope', { status: 404 })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      const first = await fetch(`${base}/res/dynamic.png`)
      expect(first.status).toBe(200)
      expect(first.headers.get('content-type')).toBe('image/png')
      expect(Array.from(new Uint8Array(await first.arrayBuffer()))).toEqual([9, 9])
      const second = await fetch(`${base}/res/dynamic.png`)
      expect(second.status).toBe(200)
      expect(upstreamCalls).toBe(1)
      expect((await fetch(`${base}/res/absent.png`)).status).toBe(404)
      expect((await fetch(`${base}/res/../api/x.png`)).status).toBe(404)
      expect((await fetch(`${base}/api/evil.png`)).status).toBe(404)
      const before = upstreamCalls
      expect((await fetch(`${base}/user-content/avatars/x.png`)).status).toBe(404)
      // Avatar misses are proxied upstream too (stub returned 404 above).
      expect(upstreamCalls).toBe(before + 1)
    } finally {
      server.stop(true)
    }
  })
  test('persists on-demand assets to disk across restarts', async () => {
    const cacheDir = await mkdtemp(join(tmpdir(), 'on-demand-cache-'))
    const stubFetch = async (input: string | URL | Request) => {
      const url = new URL(String(input))
      if (url.pathname === '/res/persisted.png')
        return new Response(new Uint8Array([7, 7]), {
          headers: { 'content-type': 'image/png' },
        })
      return new Response('nope', { status: 404 })
    }
    const first = startServer(client, 0, false, {
      upstream: 'https://tetr.io',
      fetch: stubFetch,
      onDemandCacheDir: cacheDir,
    })
    try {
      const response = await fetch(`http://127.0.0.1:${first.port}/res/persisted.png`)
      expect(response.status).toBe(200)
      expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([7, 7])
    } finally {
      first.stop(true)
    }
    // Wait for the best-effort background disk write to settle.
    for (let i = 0; i < 50; i++) {
      try {
        if (readdirSync(cacheDir).length >= 2) break
      } catch {
        /* not yet written */
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    const second = startServer(client, 0, false, {
      upstream: 'https://tetr.io',
      fetch: async () => {
        throw new Error('must not fetch upstream; disk cache should serve')
      },
      onDemandCacheDir: cacheDir,
    })
    try {
      const response = await fetch(`http://127.0.0.1:${second.port}/res/persisted.png`)
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe('image/png')
      expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([7, 7])
    } finally {
      second.stop(true)
      await rm(cacheDir, { recursive: true, force: true })
    }
  })
  test('allows only the observed Zenith RCD descriptor on demand', async () => {
    const calls: string[] = []
    const server = startServer(client, 0, false, {
      fetch: async (input) => {
        calls.push(String(input))
        return new Response(new Uint8Array([0x74, 0x52, 0x43, 0x44]), {
          headers: { 'content-type': 'application/octet-stream' },
        })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      const descriptor = await fetch(`${base}/res/bgm/zenith.rcd`)
      expect(descriptor.status).toBe(200)
      expect(Array.from(new Uint8Array(await descriptor.arrayBuffer()))).toEqual([
        0x74, 0x52, 0x43, 0x44,
      ])
      expect((await fetch(`${base}/res/bgm/other.rcd`)).status).toBe(404)
      expect(calls).toEqual(['https://tetr.io/res/bgm/zenith.rcd'])
    } finally {
      server.stop(true)
    }
  })
  test('serves snapshot 404 without upstream access when on-demand is disabled', async () => {
    const server = startServer(client, 0, false, {
      onDemandAssets: false,
      fetch: async () => {
        throw new Error('must not fetch upstream')
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      expect((await fetch(`${base}/res/dynamic.png`)).status).toBe(404)
    } finally {
      server.stop(true)
    }
  })
  test('serves normal fetched image with sandbox CSP and same-origin fetch options', async () => {
    let seenInit: RequestInit | undefined
    let upstreamCalls = 0
    const server = startServer(client, 0, false, {
      upstream: 'https://tetr.io',
      fetch: async (input, init) => {
        upstreamCalls++
        seenInit = init
        expect(String(input)).toBe('https://tetr.io/res/normal.png')
        return new Response(new Uint8Array([1, 2, 3]), {
          headers: { 'content-type': 'image/png' },
        })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      const first = await fetch(`${base}/res/normal.png`)
      expect(first.status).toBe(200)
      expect(first.headers.get('content-type')).toBe('image/png')
      expect(first.headers.get('content-security-policy')).toContain('sandbox')
      expect(first.headers.get('x-content-type-options')).toBe('nosniff')
      expect(Array.from(new Uint8Array(await first.arrayBuffer()))).toEqual([1, 2, 3])
      expect(seenInit?.redirect).toBe('manual')
      expect(seenInit?.credentials).toBe('omit')
      const second = await fetch(`${base}/res/normal.png`)
      expect(second.status).toBe(200)
      expect(second.headers.get('content-security-policy')).toContain('sandbox')
      expect(upstreamCalls).toBe(1)
    } finally {
      server.stop(true)
    }
  })
  test('on-demand logs omit queries and untrusted errors while preserving query cache keys', async () => {
    const warnings: string[] = []
    const originalWarn = console.warn
    const calls: string[] = []
    const server = startServer(client, 0, false, {
      fetch: async (input) => {
        const url = new URL(input)
        calls.push(url.search)
        const mode = url.searchParams.get('mode')
        if (mode === 'missing') return new Response('missing', { status: 404 })
        if (mode === 'mime')
          return new Response('bad', { headers: { 'content-type': 'text/html; secret=SECRET' } })
        if (mode === 'throw') throw new Error('RAW_INJECTED_ERROR token=SECRET')
        return new Response(new Uint8Array([mode === 'one' ? 1 : 2]), {
          headers: { 'content-type': 'image/png' },
        })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    }
    try {
      for (const [mode, byte] of [
        ['one', 1],
        ['two', 2],
        ['one', 1],
      ] as const) {
        const response = await fetch(`${base}/res/foo.png?token=SECRET&mode=${mode}`)
        expect(response.status).toBe(200)
        expect(response.headers.get('content-security-policy')).toBe('sandbox')
        expect(response.headers.get('x-content-type-options')).toBe('nosniff')
        expect(response.headers.get('content-type')).toBe('image/png')
        expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([byte])
      }
      for (const mode of ['missing', 'mime', 'throw'])
        expect((await fetch(`${base}/res/foo.png?token=SECRET&mode=${mode}`)).status).toBe(404)
      expect((await fetch(`${base}/res/foo.png?token=SECRET&${'a'.repeat(2100)}`)).status).toBe(404)
      expect(calls).toEqual([
        '?token=SECRET&mode=one',
        '?token=SECRET&mode=two',
        '?token=SECRET&mode=missing',
        '?token=SECRET&mode=mime',
        '?token=SECRET&mode=throw',
      ])
      const logs = warnings.join('\n')
      expect(logs).toContain('/res/foo.png')
      expect(logs).not.toContain('SECRET')
      expect(logs).not.toContain('token=')
      expect(logs).not.toContain('RAW_INJECTED_ERROR')
      expect(logs).not.toContain('secret=')
    } finally {
      console.warn = originalWarn
      server.stop(true)
    }
  })
  test('rejects oversized streaming asset without unbounded buffering', async () => {
    let upstreamCalls = 0
    const server = startServer(client, 0, false, {
      upstream: 'https://tetr.io',
      fetch: async () => {
        upstreamCalls++
        const chunk = new Uint8Array(1024 * 1024)
        let emitted = 0
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            emitted++
            if (emitted <= 17) controller.enqueue(chunk)
            else controller.close()
          },
        })
        return new Response(stream, { headers: { 'content-type': 'image/png' } })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      expect((await fetch(`${base}/res/huge.png`)).status).toBe(404)
      // Oversized bodies must not be cached.
      expect((await fetch(`${base}/res/huge.png`)).status).toBe(404)
      expect(upstreamCalls).toBe(2)
    } finally {
      server.stop(true)
    }
  })
  test('bounds endless empty chunks without caching or unhandled rejections', async () => {
    let calls = 0
    let cancels = 0
    const unhandled: unknown[] = []
    const onUnhandled = (error: unknown) => unhandled.push(error)
    process.on('unhandledRejection', onUnhandled)
    const server = startServer(client, 0, false, {
      fetch: async () => {
        calls++
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(0))
            },
            cancel() {
              cancels++
            },
          }),
          { headers: { 'content-type': 'image/png' } },
        )
      },
    })
    try {
      for (let i = 0; i < 2; i++)
        expect((await fetch(`http://127.0.0.1:${server.port}/res/empty.png`)).status).toBe(404)
      expect(calls).toBe(2)
      expect(cancels).toBe(2)
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', onUnhandled)
      server.stop(true)
    }
  }, 10000)
  test('accepts finite empty chunks interspersed with data', async () => {
    const server = startServer(client, 0, false, {
      fetch: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(0))
              controller.enqueue(new Uint8Array([7, 8]))
              controller.enqueue(new Uint8Array(0))
              controller.close()
            },
          }),
          { headers: { 'content-type': 'image/png' } },
        ),
    })
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/res/finite.png`)
      expect(response.status).toBe(200)
      expect(Array.from(new Uint8Array(await response.arrayBuffer()))).toEqual([7, 8])
    } finally {
      server.stop(true)
    }
  })
  test('bounds on-demand cache across arbitrary query variants', async () => {
    let upstreamCalls = 0
    const server = startServer(client, 0, false, {
      upstream: 'https://tetr.io',
      fetch: async () => {
        upstreamCalls++
        return new Response(new Uint8Array([7]), {
          headers: { 'content-type': 'image/png' },
        })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      for (let i = 0; i < 60; i++) {
        const response = await fetch(`${base}/res/bound.png?v=${i}`)
        expect(response.status).toBe(200)
        await response.arrayBuffer()
      }
      const callsAfterFill = upstreamCalls
      expect(callsAfterFill).toBe(60)
      // The earliest query variant should have been evicted by the entry cap.
      expect((await fetch(`${base}/res/bound.png?v=0`)).status).toBe(200)
      expect(upstreamCalls).toBe(callsAfterFill + 1)
    } finally {
      server.stop(true)
    }
  })
  test('rejects active html content with sandbox CSP on assets', async () => {
    let upstreamCalls = 0
    const server = startServer(client, 0, false, {
      upstream: 'https://tetr.io',
      fetch: async (input) => {
        upstreamCalls++
        const url = new URL(String(input))
        if (url.pathname === '/res/page.png')
          return new Response('<html><script>alert(1)</script></html>', {
            headers: { 'content-type': 'text/html; charset=utf-8' },
          })
        return new Response(new Uint8Array([5]), {
          headers: { 'content-type': 'image/png' },
        })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      const evil = await fetch(`${base}/res/page.png`)
      expect(evil.status).toBe(404)
      // Active content must not be cached under the asset key.
      expect((await fetch(`${base}/res/page.png`)).status).toBe(404)
      expect(upstreamCalls).toBe(2)
      const ok = await fetch(`${base}/res/fine.png`)
      expect(ok.status).toBe(200)
      expect(ok.headers.get('content-security-policy')).toContain('sandbox')
    } finally {
      server.stop(true)
    }
  })
  test('rejects mismatched MIME types for .png assets', async () => {
    const calls = new Map<string, number>()
    const server = startServer(client, 0, false, {
      upstream: 'https://tetr.io',
      fetch: async (input) => {
        const url = new URL(String(input))
        calls.set(url.pathname, (calls.get(url.pathname) ?? 0) + 1)
        if (url.pathname === '/res/js.png')
          return new Response(new Uint8Array([1, 2]), {
            headers: { 'content-type': 'application/javascript' },
          })
        if (url.pathname === '/res/vector.png')
          return new Response(new Uint8Array([1, 2]), {
            headers: { 'content-type': 'image/svg+xml' },
          })
        if (url.pathname === '/res/xhtml.png')
          return new Response(new Uint8Array([1, 2]), {
            headers: { 'content-type': 'application/xhtml+xml; charset=utf-8' },
          })
        return new Response(new Uint8Array([1, 2]), {
          headers: { 'content-type': 'image/png' },
        })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      for (const path of ['/res/js.png', '/res/vector.png', '/res/xhtml.png']) {
        expect((await fetch(`${base}${path}`)).status).toBe(404)
        // Mismatched MIME bodies must not be cached.
        expect((await fetch(`${base}${path}`)).status).toBe(404)
      }
      expect(calls.get('/res/js.png')).toBe(2)
      expect(calls.get('/res/vector.png')).toBe(2)
      expect(calls.get('/res/xhtml.png')).toBe(2)
    } finally {
      server.stop(true)
    }
  })
  test('cancels stream reader on fetch timeout', async () => {
    let cancelCalls = 0
    const server = startServer(client, 0, false, {
      upstream: 'https://tetr.io',
      onDemandFetchTimeoutMs: 50,
      fetch: async () => {
        const stream = new ReadableStream<Uint8Array>({
          start() {
            // Never enqueue: the server timeout must win the read race.
          },
          cancel() {
            cancelCalls++
          },
        })
        return new Response(stream, { headers: { 'content-type': 'image/png' } })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      expect((await fetch(`${base}/res/slow.png`)).status).toBe(404)
      expect(cancelCalls).toBeGreaterThanOrEqual(1)
      const before = cancelCalls
      // Timed-out bodies must not be cached.
      expect((await fetch(`${base}/res/slow.png`)).status).toBe(404)
      expect(cancelCalls).toBeGreaterThan(before)
    } finally {
      server.stop(true)
    }
  })
  test('rejects partial RSD when abort synchronously resolves a pending read', async () => {
    let calls = 0
    let cancels = 0
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(' '))
    const server = startServer(client, 0, false, {
      onDemandFetchTimeoutMs: 20,
      fetch: async (_input, init) => {
        calls++
        let controller!: ReadableStreamDefaultController<Uint8Array>
        const stream = new ReadableStream<Uint8Array>({
          start(c) {
            controller = c
            c.enqueue(new Uint8Array([0x74, 0x52, 0x53, 0x44]))
          },
        })
        init!.signal!.addEventListener('abort', () => controller.close(), { once: true })
        const getReader = stream.getReader.bind(stream)
        stream.getReader = (() => {
          const reader = getReader()
          const cancel = reader.cancel.bind(reader)
          reader.cancel = (reason?: unknown) => {
            cancels++
            return cancel(reason)
          }
          return reader
        }) as typeof stream.getReader
        return new Response(stream, { headers: { 'content-type': 'application/rsd+xml' } })
      },
    })
    try {
      for (let i = 0; i < 2; i++)
        expect(
          (await fetch(`http://127.0.0.1:${server.port}/sfx/tetrio.aac.rsd?token=SECRET`)).status,
        ).toBe(404)
      expect(calls).toBe(2)
      expect(cancels).toBe(2)
      expect(warnings.join('\n')).not.toContain('SECRET')
      expect(warnings.join('\n')).not.toContain('token=')
    } finally {
      console.warn = originalWarn
      server.stop(true)
    }
  })
  test('rejects a fetch response resolved synchronously by abort before inspecting it', async () => {
    let calls = 0
    let inspected = 0
    const server = startServer(client, 0, false, {
      onDemandFetchTimeoutMs: 20,
      fetch: async (_input, init) => {
        calls++
        return await new Promise<Response>((resolve) => {
          init!.signal!.addEventListener(
            'abort',
            () =>
              resolve(
                new Proxy(new Response('partial'), {
                  get(target, prop) {
                    if (prop !== 'then') inspected++
                    return Reflect.get(target, prop, target)
                  },
                }),
              ),
            { once: true },
          )
        })
      },
    })
    try {
      for (let i = 0; i < 2; i++)
        expect((await fetch(`http://127.0.0.1:${server.port}/res/fetch-race.png`)).status).toBe(404)
      expect(calls).toBe(2)
      expect(inspected).toBe(0)
    } finally {
      server.stop(true)
    }
  })
  test('rejects fallback arrayBuffer resolved synchronously by abort', async () => {
    let calls = 0
    const server = startServer(client, 0, false, {
      onDemandFetchTimeoutMs: 20,
      fetch: async (_input, init) => {
        calls++
        const response = new Response(null, { headers: { 'content-type': 'image/png' } })
        response.arrayBuffer = () =>
          new Promise<ArrayBuffer>((resolve) => {
            init!.signal!.addEventListener('abort', () => resolve(new Uint8Array([1]).buffer), {
              once: true,
            })
          })
        return response
      },
    })
    try {
      for (let i = 0; i < 2; i++)
        expect((await fetch(`http://127.0.0.1:${server.port}/res/fallback-race.png`)).status).toBe(
          404,
        )
      expect(calls).toBe(2)
    } finally {
      server.stop(true)
    }
  })
  test('serves exact sfx RSD descriptors with rsd+xml, sandbox CSP, and preserved query', async () => {
    const calls: string[] = []
    const server = startServer(client, 0, false, {
      upstream: 'https://tetr.io',
      fetch: async (input, init) => {
        expect(init?.redirect).toBe('manual')
        expect(init?.credentials).toBe('omit')
        calls.push(String(input))
        const url = new URL(String(input))
        if (url.pathname === '/sfx/tetrio.aac.rsd')
          return new Response(new Uint8Array([0x74, 0x52, 0x53, 0x44, 1, 2]), {
            headers: { 'content-type': 'application/rsd+xml' },
          })
        if (url.pathname === '/sfx/tetrio.opus.rsd')
          return new Response(new Uint8Array([0x74, 0x52, 0x53, 0x44, 3, 4]), {
            headers: { 'content-type': 'application/rsd+xml; charset=utf-8' },
          })
        return new Response('nope', { status: 404 })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      const aac = await fetch(`${base}/sfx/tetrio.aac.rsd?hv=v1`)
      expect(aac.status).toBe(200)
      expect(aac.headers.get('content-type')).toBe('application/rsd+xml')
      expect(aac.headers.get('content-security-policy')).toBe('sandbox')
      expect(aac.headers.get('x-content-type-options')).toBe('nosniff')
      expect(Array.from(new Uint8Array(await aac.arrayBuffer()))).toEqual([
        0x74, 0x52, 0x53, 0x44, 1, 2,
      ])
      const opus = await fetch(`${base}/sfx/tetrio.opus.rsd?hv=v1`)
      expect(opus.status).toBe(200)
      expect(opus.headers.get('content-type')).toBe('application/rsd+xml; charset=utf-8')
      expect(opus.headers.get('content-security-policy')).toBe('sandbox')
      expect(Array.from(new Uint8Array(await opus.arrayBuffer()))).toEqual([
        0x74, 0x52, 0x53, 0x44, 3, 4,
      ])
      // Query is preserved upstream and cached per exact key.
      expect(calls).toEqual([
        'https://tetr.io/sfx/tetrio.aac.rsd?hv=v1',
        'https://tetr.io/sfx/tetrio.opus.rsd?hv=v1',
      ])
      expect((await fetch(`${base}/sfx/tetrio.aac.rsd?hv=v1`)).status).toBe(200)
      expect((await fetch(`${base}/sfx/tetrio.opus.rsd?hv=v1`)).status).toBe(200)
      expect(calls.length).toBe(2)
    } finally {
      server.stop(true)
    }
  })
  test('rejects non-exact RSD variants without upstream fetch', async () => {
    let upstreamCalls = 0
    const server = startServer(client, 0, false, {
      fetch: async () => {
        upstreamCalls++
        return new Response(new Uint8Array([0x74, 0x52, 0x53, 0x44]), {
          headers: { 'content-type': 'application/rsd+xml' },
        })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      const forbidden = [
        '/sfx/evil.rsd',
        '/sfx/tetrio.aac.RSD',
        '/sfx/TETRIO.AAC.RSD',
        '/SFX/tetrio.aac.rsd',
        '/sfx/tetrio.aac.rsd.bak',
        '/sfx/tetrio.aac.rsd/',
        '/sfx/tetrio.aac.rsd%00',
        '/sfx/%74etrio.aac.rsd',
        '/sfx/tetrio.opus.rsd%3Fhv%3Dv1',
        '/res/evil.rsd',
        '/res/bgm/other.rcd',
        '/user-content/avatars/x.rsd',
        '/api/secret.rsd',
        '/sfx/../api/x.png',
        '/sfx/tetrio.aac.rsd\\',
      ]
      for (const path of forbidden) expect((await fetch(`${base}${path}`)).status).toBe(404)
      expect(upstreamCalls).toBe(0)
    } finally {
      server.stop(true)
    }
  })
  test('disables exact RSD on demand with --no-on-demand-assets', async () => {
    let upstreamCalls = 0
    const server = startServer(client, 0, false, {
      onDemandAssets: false,
      fetch: async () => {
        upstreamCalls++
        return new Response(new Uint8Array([0x74, 0x52, 0x53, 0x44]), {
          headers: { 'content-type': 'application/rsd+xml' },
        })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      expect((await fetch(`${base}/sfx/tetrio.aac.rsd?hv=v1`)).status).toBe(404)
      expect((await fetch(`${base}/sfx/tetrio.opus.rsd?hv=v1`)).status).toBe(404)
      expect((await fetch(`${base}/res/bgm/zenith.rcd`)).status).toBe(404)
      expect(upstreamCalls).toBe(0)
    } finally {
      server.stop(true)
    }
  })
  test('rejects wrong, missing, or malformed RSD bodies without caching', async () => {
    const calls = new Map<string, number>()
    const server = startServer(client, 0, false, {
      upstream: 'https://tetr.io',
      fetch: async (input) => {
        const url = new URL(String(input))
        calls.set(url.pathname, (calls.get(url.pathname) ?? 0) + 1)
        if (url.pathname === '/sfx/tetrio.aac.rsd')
          return new Response(new Uint8Array([0x74, 0x52, 0x53, 0x44, 9]), {
            headers: { 'content-type': 'application/octet-stream' },
          })
        if (url.pathname === '/sfx/tetrio.opus.rsd')
          return new Response(new Uint8Array([0x3c, 0x78, 0x6d, 0x6c]), {
            headers: { 'content-type': 'application/xml' },
          })
        return new Response('nope', { status: 404 })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      // Wrong MIME (octet-stream/xml) even with plausible bodies stays rejected.
      for (const path of ['/sfx/tetrio.aac.rsd?hv=v1', '/sfx/tetrio.opus.rsd?hv=v1']) {
        expect((await fetch(`${base}${path}`)).status).toBe(404)
        expect((await fetch(`${base}${path}`)).status).toBe(404)
      }
      expect(calls.get('/sfx/tetrio.aac.rsd')).toBe(2)
      expect(calls.get('/sfx/tetrio.opus.rsd')).toBe(2)
    } finally {
      server.stop(true)
    }
    const badBodyCalls = new Map<string, number>()
    const badBody = startServer(client, 0, false, {
      fetch: async (input) => {
        const url = new URL(String(input))
        badBodyCalls.set(url.pathname, (badBodyCalls.get(url.pathname) ?? 0) + 1)
        if (url.pathname === '/sfx/tetrio.aac.rsd')
          return new Response(new Uint8Array([0x3c, 0x68, 0x74, 0x6d, 0x6c]), {
            headers: { 'content-type': 'application/rsd+xml' },
          })
        if (url.pathname === '/sfx/tetrio.opus.rsd')
          return new Response(new Uint8Array([0x74, 0x52]), {
            headers: { 'content-type': 'application/rsd+xml' },
          })
        return new Response('nope', { status: 404 })
      },
    })
    const badBase = `http://127.0.0.1:${badBody.port}`
    try {
      // Exact MIME but non-tRSD magic or undersized bodies stay rejected and uncached.
      for (const path of ['/sfx/tetrio.aac.rsd', '/sfx/tetrio.opus.rsd']) {
        expect((await fetch(`${badBase}${path}`)).status).toBe(404)
        expect((await fetch(`${badBase}${path}`)).status).toBe(404)
      }
      expect(badBodyCalls.get('/sfx/tetrio.aac.rsd')).toBe(2)
      expect(badBodyCalls.get('/sfx/tetrio.opus.rsd')).toBe(2)
    } finally {
      badBody.stop(true)
    }
    // Missing content-type never accepts.
    const missing = startServer(client, 0, false, {
      fetch: async () => new Response(new Uint8Array([0x74, 0x52, 0x53, 0x44, 1])),
    })
    try {
      // Undici synthesizes text/plain for bare Uint8Array bodies; treat as wrong MIME.
      const response = await fetch(`http://127.0.0.1:${missing.port}/sfx/tetrio.aac.rsd`)
      expect(response.status).toBe(404)
    } finally {
      missing.stop(true)
    }
  })
  test('fails closed on unsafe RSD redirect before next hop; follows safe exact RSD redirect bounded', async () => {
    const warnings: string[] = []
    const originalWarn = console.warn
    const calls: string[] = []
    const server = startServer(client, 0, false, {
      fetch: async (input, init) => {
        expect(init?.redirect).toBe('manual')
        expect(init?.credentials).toBe('omit')
        calls.push(String(input))
        const url = new URL(String(input))
        if (url.pathname === '/sfx/tetrio.aac.rsd' && url.search.includes('mode=unsafe-evil'))
          return new Response(null, {
            status: 302,
            headers: { location: '/sfx/evil.rsd?token=SECRET' },
          })
        if (url.pathname === '/sfx/tetrio.aac.rsd' && url.search.includes('mode=unsafe-escape'))
          return new Response(null, {
            status: 302,
            headers: { location: '/sfx/tetrio.opus.rsd%3Fhv%3Dv1' },
          })
        if (url.pathname === '/sfx/tetrio.aac.rsd' && url.search.includes('mode=unsafe-png'))
          return new Response(null, { status: 302, headers: { location: '/res/foo.png' } })
        if (url.pathname === '/sfx/tetrio.aac.rsd' && url.search.includes('mode=safe'))
          return new Response(null, {
            status: 302,
            headers: { location: '/sfx/tetrio.opus.rsd?hv=v1' },
          })
        if (url.href === 'https://tetr.io/sfx/tetrio.opus.rsd?hv=v1')
          return new Response(new Uint8Array([0x74, 0x52, 0x53, 0x44, 7]), {
            headers: { 'content-type': 'application/rsd+xml' },
          })
        return new Response('nope', { status: 404 })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    }
    try {
      for (const mode of ['unsafe-evil', 'unsafe-escape', 'unsafe-png'])
        expect((await fetch(`${base}/sfx/tetrio.aac.rsd?token=SECRET&mode=${mode}`)).status).toBe(
          404,
        )
      // Each unsafe redirect fails before the next upstream hop.
      expect(calls).toEqual([
        'https://tetr.io/sfx/tetrio.aac.rsd?token=SECRET&mode=unsafe-evil',
        'https://tetr.io/sfx/tetrio.aac.rsd?token=SECRET&mode=unsafe-escape',
        'https://tetr.io/sfx/tetrio.aac.rsd?token=SECRET&mode=unsafe-png',
      ])
      const safe = await fetch(`${base}/sfx/tetrio.aac.rsd?token=SECRET&mode=safe`)
      expect(safe.status).toBe(200)
      expect(safe.headers.get('content-security-policy')).toBe('sandbox')
      expect(Array.from(new Uint8Array(await safe.arrayBuffer()))).toEqual([
        0x74, 0x52, 0x53, 0x44, 7,
      ])
      expect(calls.length).toBe(5)
      expect(calls[3]).toBe('https://tetr.io/sfx/tetrio.aac.rsd?token=SECRET&mode=safe')
      expect(calls[4]).toBe('https://tetr.io/sfx/tetrio.opus.rsd?hv=v1')
      // Cached under the original key; no extra upstream hops.
      expect((await fetch(`${base}/sfx/tetrio.aac.rsd?token=SECRET&mode=safe`)).status).toBe(200)
      expect(calls.length).toBe(5)
      const logs = warnings.join('\n')
      expect(logs).toContain('/sfx/tetrio.aac.rsd')
      expect(logs).not.toContain('SECRET')
      expect(logs).not.toContain('token=')
      expect(logs).not.toContain('/sfx/evil.rsd')
    } finally {
      console.warn = originalWarn
      server.stop(true)
    }
  })
  test('rejects oversized RSD streaming body without caching (shared 16MiB cap)', async () => {
    let upstreamCalls = 0
    const server = startServer(client, 0, false, {
      upstream: 'https://tetr.io',
      fetch: async () => {
        upstreamCalls++
        const chunk = new Uint8Array(1024 * 1024)
        chunk[0] = 0x74
        chunk[1] = 0x52
        chunk[2] = 0x53
        chunk[3] = 0x44
        let emitted = 0
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            emitted++
            if (emitted <= 17) controller.enqueue(chunk)
            else controller.close()
          },
        })
        return new Response(stream, { headers: { 'content-type': 'application/rsd+xml' } })
      },
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      expect((await fetch(`${base}/sfx/tetrio.aac.rsd`)).status).toBe(404)
      expect((await fetch(`${base}/sfx/tetrio.aac.rsd`)).status).toBe(404)
      expect(upstreamCalls).toBe(2)
    } finally {
      server.stop(true)
    }
  })
  test('rejects cross-origin text/plain anonymousJoin before state change; same-origin works', async () => {
    const server = startServer(client, 0, false, { onDemandAssets: false })
    const base = `http://127.0.0.1:${server.port}`
    try {
      const evil = await fetch(`${base}/api/users/anonymousJoin`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', origin: 'https://untrusted.example' },
        body: JSON.stringify({ username: 'ApiGuardEvil' }),
      })
      expect(evil.status).toBe(403)
      expect(await evil.text()).toBe('Forbidden')
      expect(evil.headers.get('access-control-allow-origin')).toBeNull()
      const missing = (await (await fetch(`${base}/api/users/ApiGuardEvil/exists`)).json()) as {
        exists: boolean
      }
      expect(missing.exists).toBe(false)
      const sameOrigin = await fetch(`${base}/api/users/anonymousJoin`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', origin: base },
        body: JSON.stringify({ username: 'ApiGuardEvil' }),
      })
      expect(sameOrigin.status).toBe(200)
      const created = (await sameOrigin.json()) as { token: string }
      expect(typeof created.token).toBe('string')
      const present = (await (await fetch(`${base}/api/users/ApiGuardEvil/exists`)).json()) as {
        exists: boolean
      }
      expect(present.exists).toBe(true)
      const jsonOrigin = await fetch(`${base}/api/users/anonymousJoin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: base },
        body: JSON.stringify({ username: 'ApiGuardJson' }),
      })
      expect(jsonOrigin.status).toBe(200)
      const bot = await fetch(`${base}/api/users/anonymousJoin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'ApiGuardBot' }),
      })
      expect(bot.status).toBe(200)
      const packed = new Uint8Array(new Packr().pack({ username: 'ApiGuardPacked' }))
      const deniedPacked = await fetch(`${base}/api/users/anonymousJoin`, {
        method: 'POST',
        headers: {
          'content-type': 'application/vnd.osk.theorypack',
          origin: 'https://untrusted.example',
        },
        body: packed,
      })
      expect(deniedPacked.status).toBe(403)
      const samePacked = await fetch(`${base}/api/users/anonymousJoin`, {
        method: 'POST',
        headers: { 'content-type': 'application/vnd.osk.theorypack', origin: base },
        body: packed,
      })
      expect(samePacked.status).toBe(200)
    } finally {
      server.stop(true)
    }
  })
  test('rejects null/malformed/multiple/localhost/wrong-port origins; helper covers rebinding', async () => {
    const server = startServer(client, 0, false, { onDemandAssets: false })
    const base = `http://127.0.0.1:${server.port}`
    try {
      const badOrigins = [
        'null',
        'not-an-origin',
        `http://localhost:${server.port}`,
        `https://127.0.0.1:${server.port}`,
        'http://127.0.0.1:1',
        `${base}/`,
        `${base}, https://untrusted.example`,
        '',
      ]
      let index = 0
      for (const origin of badOrigins) {
        const response = await fetch(`${base}/api/users/anonymousJoin`, {
          method: 'POST',
          headers: { 'content-type': 'text/plain', origin },
          body: JSON.stringify({ username: `ApiGuardBad${index}` }),
        })
        expect(response.status).toBe(403)
        expect(await response.text()).toBe('Forbidden')
        index++
      }
      // Same Origin header is not enough when the request URL was rebound.
      expect(isApiBrowserRequestAllowed('/api/users/me', base, base)).toBe(true)
      expect(isApiBrowserRequestAllowed('/api/users/me', base, null)).toBe(true)
      expect(isApiBrowserRequestAllowed('/api/users/me', 'http://rebound.invalid', base)).toBe(
        false,
      )
      expect(isApiBrowserRequestAllowed('/api/users/me', base, 'https://untrusted.example')).toBe(
        false,
      )
      expect(isApiBrowserRequestAllowed('/api/users/me', base, 'null')).toBe(false)
      expect(isApiBrowserRequestAllowed('/api', base, 'https://untrusted.example')).toBe(false)
      expect(isApiBrowserRequestAllowed('/api/', base, 'https://untrusted.example')).toBe(false)
      expect(isApiBrowserRequestAllowed('/apix', base, 'https://untrusted.example')).toBe(true)
      // Other loopback hostnames are allowed when same-origin.
      const localhost = `http://localhost:${server.port}`
      expect(isApiBrowserRequestAllowed('/api/users/me', localhost, localhost)).toBe(true)
      expect(isApiBrowserRequestAllowed('/api/users/me', base, localhost)).toBe(false)
      expect(isApiBrowserRequestAllowed('/api/users/me', localhost, base)).toBe(false)
      // Live: same-origin localhost browser POST proceeds (Host localhost,
      // Origin localhost); cross-origin localhost Origin against 127.0.0.1 stays 403.
      const localJoin = await fetch(`${localhost}/api/users/anonymousJoin`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', origin: localhost },
        body: JSON.stringify({ username: 'ApiGuardLocalhost' }),
      })
      expect(localJoin.status).toBe(200)
      const crossJoin = await fetch(`${base}/api/users/anonymousJoin`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', origin: localhost },
        body: JSON.stringify({ username: 'ApiGuardCross' }),
      })
      expect(crossJoin.status).toBe(403)
    } finally {
      server.stop(true)
    }
  })
  test('allow-origin trusts an explicit public origin for api and ribbon', async () => {
    const tunnel = 'https://tunnel-host.example'
    const server = startServer(client, 0, false, {
      onDemandAssets: false,
      allowedOrigins: [tunnel],
    })
    const base = `http://127.0.0.1:${server.port}`
    try {
      // Helper: allowlisted origin proceeds despite scheme/host mismatch from
      // TLS termination; anything else still fails closed.
      expect(isApiBrowserRequestAllowed('/api/users/me', `http://tunnel-host.example`, tunnel, [
        tunnel,
      ])).toBe(true)
      expect(isApiBrowserRequestAllowed('/api/users/me', base, tunnel)).toBe(false)
      expect(
        isApiBrowserRequestAllowed('/api/users/me', `http://tunnel-host.example`, tunnel),
      ).toBe(false)
      expect(
        isApiBrowserRequestAllowed(
          '/api/users/me',
          `http://tunnel-host.example`,
          'https://untrusted.example',
          [tunnel],
        ),
      ).toBe(false)
      // WebSocket helper: same host passes, foreign host fails, allowlist bypasses.
      expect(
        isSameOriginWebSocketRequest('https://tunnel-host.example', 'ws://tunnel-host.example/x'),
      ).toBe(true)
      expect(
        isSameOriginWebSocketRequest('https://evil.example', 'ws://tunnel-host.example/x'),
      ).toBe(false)
      expect(isSameOriginWebSocketRequest('null', 'ws://tunnel-host.example/x')).toBe(false)
      expect(
        isSameOriginWebSocketRequest('https://public.example', 'ws://127.0.0.1:1/x', [
          'https://public.example',
        ]),
      ).toBe(true)
      expect(
        isSameOriginWebSocketRequest('https://evil.example', 'ws://127.0.0.1:1/x', [
          'https://public.example',
        ]),
      ).toBe(false)
      // Live: allowlisted tunnel Origin reaches the API; unlisted stays 403.
      const tunneled = await fetch(`${base}/api/users/anonymousJoin`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', origin: tunnel },
        body: JSON.stringify({ username: 'ApiGuardTunnel' }),
      })
      expect(tunneled.status).toBe(200)
      const evil = await fetch(`${base}/api/users/anonymousJoin`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', origin: 'https://untrusted.example' },
        body: JSON.stringify({ username: 'ApiGuardEvil' }),
      })
      expect(evil.status).toBe(403)
    } finally {
      server.stop(true)
    }
  })
  test('scopes guard to /api paths; protects users/me without leaking; logs nothing', async () => {
    const server = startServer(client, 0, false, { onDemandAssets: false })
    const base = `http://127.0.0.1:${server.port}`
    const warnings: string[] = []
    const errors: string[] = []
    const logs: string[] = []
    const originalWarn = console.warn
    const originalError = console.error
    const originalLog = console.log
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    }
    console.error = (...args: unknown[]) => {
      errors.push(args.map(String).join(' '))
    }
    console.log = (...args: unknown[]) => {
      logs.push(args.map(String).join(' '))
    }
    try {
      const created = await fetch(`${base}/api/users/anonymousJoin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'ApiGuardMe' }),
      })
      expect(created.status).toBe(200)
      const { token } = (await created.json()) as { token: string }
      const denied = await fetch(`${base}/api/users/me`, {
        headers: { authorization: `Bearer ${token}`, origin: 'https://untrusted.example' },
      })
      expect(denied.status).toBe(403)
      const deniedBody = await denied.text()
      expect(deniedBody).toBe('Forbidden')
      expect(deniedBody).not.toContain(token)
      expect(deniedBody).not.toContain('ApiGuardMe')
      const botMe = await fetch(`${base}/api/users/me`, {
        headers: { authorization: `Bearer ${token}` },
      })
      expect(botMe.status).toBe(200)
      const localMe = await fetch(`${base}/api/users/me`, {
        headers: { authorization: `Bearer ${token}`, origin: base },
      })
      expect(localMe.status).toBe(200)
      for (const path of ['/api', '/api/', '/api/definitely-missing']) {
        const blocked = await fetch(`${base}${path}`, {
          headers: { origin: 'https://untrusted.example' },
        })
        expect(blocked.status).toBe(403)
        expect(await blocked.text()).toBe('Forbidden')
        expect((await fetch(`${base}${path}`)).status).not.toBe(403)
      }
      const outside = await fetch(`${base}/apix`, {
        headers: { origin: 'https://untrusted.example' },
      })
      expect(outside.status).not.toBe(403)
      expect(await outside.text()).not.toBe('Forbidden')
      const shell = await fetch(base, { headers: { origin: 'https://untrusted.example' } })
      expect(shell.status).toBe(200)
      const marker = 'ApiGuardLogSecret29371'
      const secretOrigin = `https://${marker}.example`
      const secretBody = JSON.stringify({ username: marker })
      const secretDenied = await fetch(`${base}/api/users/anonymousJoin`, {
        method: 'POST',
        headers: { 'content-type': 'text/plain', origin: secretOrigin },
        body: secretBody,
      })
      expect(secretDenied.status).toBe(403)
      expect(await secretDenied.text()).toBe('Forbidden')
      const allLogs = [...warnings, ...errors, ...logs].join('\n')
      expect(allLogs).not.toContain(marker)
      expect(allLogs).not.toContain(secretOrigin)
      expect(allLogs).not.toContain(secretBody)
    } finally {
      console.warn = originalWarn
      console.error = originalError
      console.log = originalLog
      server.stop(true)
    }
  })
})

describe('narrow zenith.rcd hv alias (offline, same snapshot)', () => {
  const ZENITH_HV = 'commit123.cycle456.build789'
  const ZENITH_VERSIONED = `/res/bgm/zenith.rcd?hv=${ZENITH_HV}`
  const BARE_BYTES = new Uint8Array([0x52, 0x43, 0x44, 9, 8, 7])
  const BARE_MIME = 'application/octet-stream'

  function zenithSnapshot(opts: {
    bootstrapPath: string
    bareBody?: Uint8Array
    extraResources?: Array<{ path: string; bodyBase64: string; contentType: string }>
    versionedBody?: Uint8Array
  }) {
    const resources: Array<{
      url: string
      path: string
      bodyBase64: string
      contentType: string
    }> = []
    if (opts.bareBody)
      resources.push({
        url: `https://tetr.io/res/bgm/zenith.rcd`,
        path: '/res/bgm/zenith.rcd',
        bodyBase64: Buffer.from(opts.bareBody).toString('base64'),
        contentType: BARE_MIME,
      })
    if (opts.versionedBody)
      resources.push({
        url: `https://tetr.io${ZENITH_VERSIONED}`,
        path: ZENITH_VERSIONED,
        bodyBase64: Buffer.from(opts.versionedBody).toString('base64'),
        contentType: 'application/octet-stream',
      })
    for (const extra of opts.extraResources ?? [])
      resources.push({ url: `https://tetr.io${extra.path}`, ...extra })
    return {
      html: '<html>local</html>',
      scripts: [
        {
          url: 'https://tetr.io/js/tetrio.js',
          path: '/js/tetrio.js',
          source: 'local game',
          replacements: 0,
        },
        {
          url: 'https://tetr.io/bootstrap.js',
          path: opts.bootstrapPath,
          source: '',
          replacements: 0,
        },
      ],
      warnings: [],
      resources,
    }
  }

  function offlineOptions(calls: string[]) {
    return {
      onDemandAssets: false as const,
      fetch: async (input: string) => {
        calls.push(String(input))
        throw new Error('must not fetch upstream')
      },
    }
  }

  test('matching hv serves bare bytes with identical headers; bare stays accessible', async () => {
    const calls: string[] = []
    const server = startServer(
      zenithSnapshot({
        bootstrapPath: `/bootstrap.js?hv=${ZENITH_HV}`,
        bareBody: BARE_BYTES,
      }),
      0,
      false,
      offlineOptions(calls),
    )
    const base = `http://127.0.0.1:${server.port}`
    try {
      const versioned = await fetch(`${base}${ZENITH_VERSIONED}`)
      expect(versioned.status).toBe(200)
      expect(versioned.headers.get('content-type')).toBe(BARE_MIME)
      expect(versioned.headers.get('content-security-policy')).toBe('sandbox')
      expect(versioned.headers.get('x-content-type-options')).toBe('nosniff')
      expect(Array.from(new Uint8Array(await versioned.arrayBuffer()))).toEqual(
        Array.from(BARE_BYTES),
      )
      const bare = await fetch(`${base}/res/bgm/zenith.rcd`)
      expect(bare.status).toBe(200)
      expect(bare.headers.get('content-type')).toBe(BARE_MIME)
      expect(bare.headers.get('content-security-policy')).toBe('sandbox')
      expect(bare.headers.get('x-content-type-options')).toBe('nosniff')
      expect(Array.from(new Uint8Array(await bare.arrayBuffer()))).toEqual(Array.from(BARE_BYTES))
      expect(calls).toEqual([])
    } finally {
      server.stop(true)
    }
  })

  test('exact saved versioned resource wins over the bare alias', async () => {
    const calls: string[] = []
    const versionedBytes = new Uint8Array([7, 7, 7])
    const server = startServer(
      zenithSnapshot({
        bootstrapPath: `/bootstrap.js?hv=${ZENITH_HV}`,
        bareBody: BARE_BYTES,
        versionedBody: versionedBytes,
      }),
      0,
      false,
      offlineOptions(calls),
    )
    const base = `http://127.0.0.1:${server.port}`
    try {
      const versioned = await fetch(`${base}${ZENITH_VERSIONED}`)
      expect(versioned.status).toBe(200)
      expect(Array.from(new Uint8Array(await versioned.arrayBuffer()))).toEqual(
        Array.from(versionedBytes),
      )
      const bare = await fetch(`${base}/res/bgm/zenith.rcd`)
      expect(Array.from(new Uint8Array(await bare.arrayBuffer()))).toEqual(Array.from(BARE_BYTES))
      expect(calls).toEqual([])
    } finally {
      server.stop(true)
    }
  })

  test('wrong/missing/duplicated/extra/noncanonical queries stay 404 without fetch', async () => {
    const calls: string[] = []
    const warnings: string[] = []
    const originalWarn = console.warn
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map(String).join(' '))
    }
    const server = startServer(
      zenithSnapshot({
        bootstrapPath: `/bootstrap.js?hv=${ZENITH_HV}`,
        bareBody: BARE_BYTES,
      }),
      0,
      false,
      offlineOptions(calls),
    )
    const base = `http://127.0.0.1:${server.port}`
    try {
      const bad = [
        '/res/bgm/zenith.rcd?hv=wrong.wrong.wrong',
        '/res/bgm/zenith.rcd?hv=commit123.cycle456',
        '/res/bgm/zenith.rcd?hv=commit123.cycle456.build789.extra',
        '/res/bgm/zenith.rcd?hv=',
        `/res/bgm/zenith.rcd?hv=${ZENITH_HV}&hv=${ZENITH_HV}`,
        `/res/bgm/zenith.rcd?hv=${ZENITH_HV}&extra=1`,
        `/res/bgm/zenith.rcd?extra=1&hv=${ZENITH_HV}`,
        `/res/bgm/zenith.rcd?HV=${ZENITH_HV}`,
        `/res/bgm/zenith.rcd?hv=${ZENITH_HV}&`,
        `/res/bgm/zenith.rcd?hv=${encodeURIComponent(ZENITH_HV)}x`,
        `/res/bgm/other.rcd?hv=${ZENITH_HV}`,
        `/res/bgm/zenith.rcd?hv=${ZENITH_HV}%00`,
      ]
      for (const path of bad) {
        if (path === '/res/bgm/zenith.rcd') continue // bare stays 200, checked elsewhere
        expect((await fetch(`${base}${path}`)).status).toBe(404)
      }
      // Bare itself is still served; everything else above missed.
      expect((await fetch(`${base}/res/bgm/zenith.rcd`)).status).toBe(200)
      expect(calls).toEqual([])
      const logs = warnings.join('\n')
      expect(logs).toContain('/res/bgm/zenith.rcd')
      expect(logs).not.toContain(ZENITH_HV)
      expect(logs).not.toContain('hv=')
      expect(logs).not.toContain('extra=')
    } finally {
      console.warn = originalWarn
      server.stop(true)
    }
  })

  test('missing bare resource stays 404 without fetch', async () => {
    const calls: string[] = []
    const server = startServer(
      zenithSnapshot({ bootstrapPath: `/bootstrap.js?hv=${ZENITH_HV}` }),
      0,
      false,
      offlineOptions(calls),
    )
    const base = `http://127.0.0.1:${server.port}`
    try {
      expect((await fetch(`${base}${ZENITH_VERSIONED}`)).status).toBe(404)
      expect((await fetch(`${base}/res/bgm/zenith.rcd`)).status).toBe(404)
      expect(calls).toEqual([])
    } finally {
      server.stop(true)
    }
  })

  test('unsafe or malformed bootstrap disables the alias', async () => {
    const malformed = [
      '/bootstrap.js',
      '/bootstrap.js?',
      `/bootstrap.js?hv=${ZENITH_HV}&extra=1`,
      `/bootstrap.js?hv=${ZENITH_HV}&hv=${ZENITH_HV}`,
      `/bootstrap.js?HV=${ZENITH_HV}`,
      `/bootstrap.js?other=1`,
      '/bootstrap.js?hv=only.two',
      '/bootstrap.js?hv=a.b.c.d',
      '/bootstrap.js?hv=a..c',
      '/bootstrap.js?hv=',
      '/bootstrap.js?hv=a/b.c.d',
      '/bootstrap.js?hv=a%2Fb.c.d',
      `/bootstrap.js?hv=${ZENITH_HV}#frag`,
      '/bootstrap.js?hv=has space.a.b',
      '/bootstrap.js?hv=../a.b',
    ]
    for (const bootstrapPath of malformed) {
      const calls: string[] = []
      const server = startServer(
        zenithSnapshot({ bootstrapPath, bareBody: BARE_BYTES }),
        0,
        false,
        offlineOptions(calls),
      )
      try {
        expect((await fetch(`http://127.0.0.1:${server.port}${ZENITH_VERSIONED}`)).status).toBe(404)
        // The bare descriptor itself stays exactly accessible.
        expect((await fetch(`http://127.0.0.1:${server.port}/res/bgm/zenith.rcd`)).status).toBe(200)
        expect(calls).toEqual([])
      } finally {
        server.stop(true)
      }
    }
  })

  test('no generic query fallback for other assets', async () => {
    const calls: string[] = []
    const imageBytes = new Uint8Array([1, 2, 3])
    const server = startServer(
      zenithSnapshot({
        bootstrapPath: `/bootstrap.js?hv=${ZENITH_HV}`,
        bareBody: BARE_BYTES,
        extraResources: [
          {
            path: '/res/foo.png',
            bodyBase64: Buffer.from(imageBytes).toString('base64'),
            contentType: 'image/png',
          },
        ],
      }),
      0,
      false,
      offlineOptions(calls),
    )
    const base = `http://127.0.0.1:${server.port}`
    try {
      expect((await fetch(`${base}/res/foo.png?hv=${ZENITH_HV}`)).status).toBe(404)
      expect((await fetch(`${base}/res/foo.png?anything=1`)).status).toBe(404)
      const bare = await fetch(`${base}/res/foo.png`)
      expect(bare.status).toBe(200)
      expect(Array.from(new Uint8Array(await bare.arrayBuffer()))).toEqual(Array.from(imageBytes))
      expect(calls).toEqual([])
    } finally {
      server.stop(true)
    }
  })
})
