import { expect, spyOn, test } from 'bun:test'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from './index'
import { patchClientJavaScript } from './client'

test('download and serve use the selected local HTTP and WebSocket origins', async () => {
  const probe = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response() })
  const port = String(probe.port)
  probe.stop(true)
  const origin = 'http://localhost:' + port
  const dir = await mkdtemp(join(tmpdir(), 'local-backend-'))
  const localFetch = globalThis.fetch
  const fixture = 'const api="https://api.tetr.io/api/users";const ws="wss://tetr.io/ribbon/local";'
  const upstream = spyOn(globalThis, 'fetch').mockImplementation(
    Object.assign(
      async (input: RequestInfo | URL) => {
        switch (new URL(String(input)).pathname) {
          case '/':
            return new Response('<script src="/js/tetrio.js"></script>')
          case '/js/tetrio.js':
            return new Response(fixture)
          default:
            return new Response(null, { status: 404 })
        }
      },
      { preconnect: fetch.preconnect },
    ),
  )
  const log = spyOn(console, 'log').mockImplementation(() => {})
  const warn = spyOn(console, 'warn').mockImplementation(() => {})
  try {
    await main(['download', '--dir', dir, '--port', port, '--local-backend', origin + '/'])
    const snapshot = JSON.parse(await readFile(join(dir, 'client.json'), 'utf8'))
    expect(snapshot.origin).toBe(origin)
    expect(snapshot.client.scripts[0].source).toContain(origin + '/api/users')
    expect(snapshot.client.scripts[0].source).toContain('ws://localhost:' + port + '/ribbon/local')
    await expect(main(['serve', '--dir', dir, '--port', port])).rejects.toThrow(
      'patched for ' + origin,
    )
    const child = Bun.spawn(
      [
        process.execPath,
        join(import.meta.dir, 'index.ts'),
        'serve',
        '--local-backend',
        origin,
        '--dir',
        dir,
        '--no-on-demand-assets',
      ],
      { stdout: 'ignore', stderr: 'ignore' },
    )
    try {
      let response: Response | undefined
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          response = await localFetch(origin + '/js/tetrio.js')
          break
        } catch {
          if (child.exitCode !== null) throw Error('serve exited before listening')
          await Bun.sleep(20)
        }
      }
      expect(response?.status).toBe(200)
      expect(await response?.text()).toContain('ws://localhost:' + port + '/ribbon/local')
      expect((await localFetch(origin + '/api/server/environment')).status).toBe(200)
    } finally {
      child.kill()
      await child.exited
    }
  } finally {
    warn.mockRestore()
    log.mockRestore()
    upstream.mockRestore()
    await rm(dir, { recursive: true, force: true })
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
  for (const command of ['download', 'serve']) {
    await expect(
      main([command, '--local-backend', 'http://127.0.0.1:4100', '--port', '4101']),
    ).rejects.toThrow('--port must match')
  }
})
