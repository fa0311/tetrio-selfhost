import { expect, test } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main, startServer } from './index'
import { patchClientJavaScript } from '@tetrio-selfhost/frontend-proxy/client'

test('web fetches and patches each frontend resource on demand and reuses the cache', async () => {
  const origin = 'http://localhost:4100'
  const cache = await mkdtemp(join(tmpdir(), 'tetrio-frontend-'))
  const requested: string[] = []
  const options = {
    localOrigin: origin,
    onDemandCacheDir: cache,
    async fetch(input: string) {
      const url = new URL(input)
      requested.push(url.pathname + url.search)
      switch (url.pathname) {
        case '/':
          return new Response(
            '<script src="https://tetr.io/bootstrap.js?hv=commit.cycle.build"></script>',
            {
              headers: { 'Content-Type': 'text/html' },
            },
          )
        case '/bootstrap.js':
          return new Response(
            'const api="https://api.tetr.io/api/users";const ws="wss://tetr.io/ribbon/local";',
            {
              headers: { 'Content-Type': 'application/javascript' },
            },
          )
        case '/css/tetrio.css':
          return new Response('body {}', { headers: { 'Content-Type': 'text/css' } })
        default:
          return new Response(null, { status: 404 })
      }
    },
  }
  const server = startServer(undefined, 0, false, options)
  const base = `http://127.0.0.1:${server.port}`
  try {
    expect(requested).toEqual([])
    expect(await (await fetch(base)).text()).toContain('src="/bootstrap.js?hv=commit.cycle.build"')
    expect(requested).toEqual(['/'])
    const env = await (await fetch(base + '/api/server/environment')).json()
    expect(env.signature.client.build.id).toBe('build')
    const scriptUrl = base + '/bootstrap.js?hv=commit.cycle.build'
    const [script, duplicate] = await Promise.all([fetch(scriptUrl), fetch(scriptUrl)])
    expect(await script.text()).toContain(origin + '/api/users')
    expect(await duplicate.text()).toContain('ws://localhost:4100/ribbon/local')
    expect(await (await fetch(base + '/css/tetrio.css')).text()).toBe('body {}')
    expect(requested).toEqual(['/', '/bootstrap.js?hv=commit.cycle.build', '/css/tetrio.css'])
    const restarted = startServer(undefined, 0, false, {
      ...options,
      localOrigin: 'http://localhost:4200',
      onDemandAssets: false,
    })
    try {
      const cached = await fetch(
        `http://127.0.0.1:${restarted.port}/bootstrap.js?hv=commit.cycle.build`,
      )
      expect(cached.status).toBe(200)
      expect(await cached.text()).toContain('ws://localhost:4200/ribbon/local')
      expect(requested).toHaveLength(3)
    } finally {
      restarted.stop(true)
    }
  } finally {
    server.stop(true)
    await rm(cache, { recursive: true, force: true })
  }
})

test('the default HTTP port replaces explicit upstream ports for both protocols', () => {
  const source = 'const api="https://api.tetr.io:8443/users",ws="wss://tetr.io:9443/ribbon/local"'
  const { code } = patchClientJavaScript(source, { localOrigin: 'http://localhost:80' })
  expect(code).toBe('const api="http://localhost/users",ws="ws://localhost/ribbon/local"')
})

test('rejects invalid backend origins and conflicting listen ports before I/O', async () => {
  for (const value of [
    '',
    'http://example.com',
    'https://localhost',
    'http://localhost/a',
    'http://u@localhost',
    'http://localhost?x',
    'http://localhost#x',
    'http://localhost:65536',
  ]) {
    await expect(main(['serve', '--local-backend', value])).rejects.toThrow('--local-backend')
  }
  await expect(
    main(['--local-backend', 'http://127.0.0.1:4100', '--port', '4101']),
  ).rejects.toThrow('--port must match')
})
