import { describe, expect, spyOn, test } from 'bun:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { main, startServer } from './index'

describe('no-on-demand-assets CLI option', () => {
  test('documents the option and its network-isolation limitation', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      await main(['--help'])
      const help = log.mock.calls.map((args) => args.join(' ')).join('\n')
      expect(help).toContain('--no-on-demand-assets')
      expect(help).toContain('disables server-side fetching of missing assets')
      expect(help).toContain('does not\nisolate the client from the network')
    } finally {
      log.mockRestore()
    }
  })

  test('rejects the removed download command before any fetch', async () => {
    let calls = 0
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        async () => {
          calls++
          throw new Error('unexpected fetch')
        },
        { preconnect: fetch.preconnect },
      ),
    )
    try {
      await expect(main(['download', '--no-on-demand-assets'])).rejects.toThrow(
        'Unknown command: download',
      )
      expect(calls).toBe(0)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  test('CLI serve disables upstream requests for missing assets', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tetrio-cli-offline-'))
    const root = resolve(dir)
    if (
      resolve(root, '..') !== resolve(tmpdir()) ||
      !basename(root).startsWith('tetrio-cli-offline-')
    )
      throw new Error('Unexpected temporary directory')
    const reserve = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch: () => new Response('reserved'),
    })
    const port = reserve.port!
    reserve.stop(true)
    const marker = join(root, 'external-attempt')
    const preload = join(root, 'deny-network.js')
    // This preload rejects any non-loopback fetch before DNS/network access, so
    // a regression in the CLI flag cannot contact the public service.
    await writeFile(
      preload,
      `import { writeFileSync } from 'node:fs';\nconst original=globalThis.fetch;\nglobalThis.fetch=Object.assign((input,init)=>{const url=new URL(typeof input==='string'?input:input.url);if(url.hostname!=='127.0.0.1'){writeFileSync(${JSON.stringify(marker)},url.hostname);throw Error('external fetch blocked')}return original(input,init)}, {preconnect:original.preconnect});\n`,
    )
    const child = Bun.spawn(
      [
        process.execPath,
        '--preload',
        preload,
        'apps/web/src/index.ts',
        'serve',
        '--port',
        String(port),
        '--dir',
        root,
        '--no-on-demand-assets',
      ],
      {
        cwd: resolve(import.meta.dir, '../../..'),
        stdout: 'ignore',
        stderr: 'ignore',
      },
    )
    try {
      let response: Response | undefined
      for (let attempt = 0; attempt < 100; attempt++) {
        try {
          response = await fetch(`http://127.0.0.1:${port}/res/probe.png`)
          break
        } catch {
          if (child.exitCode !== null) throw new Error(`CLI exited early: ${child.exitCode}`)
          await Bun.sleep(20)
        }
      }
      expect(response?.status).toBe(404)
      expect(await response?.text()).toBe('Frontend resource unavailable')
      expect(await readFile(marker, 'utf8').catch(() => '')).toBe('')
    } finally {
      child.kill()
      await child.exited
      await rm(root, { recursive: true, force: true })
    }
  }, 10000)

  test('disabled server returns a missing asset without invoking injected fetch', async () => {
    let calls = 0
    const server = startServer(
      { html: '<html></html>', scripts: [], warnings: [], resources: [] },
      0,
      false,
      {
        onDemandAssets: false,
        fetch: async () => {
          calls++
          return new Response('unexpected')
        },
      },
    )
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/res/probe.png`)
      expect(response.status).toBe(404)
      expect(await response.text()).toBe('Not available in local client snapshot')
      expect(calls).toBe(0)
    } finally {
      server.stop(true)
    }
  })
})
