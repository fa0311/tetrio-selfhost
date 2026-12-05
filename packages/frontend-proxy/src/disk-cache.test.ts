import { expect, test } from 'bun:test'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createFrontendProxy } from './index'

test('serves parallel requests beyond the memory capacity from disk', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tetrio-disk-cache-'))
  const paths = Array.from({ length: 64 }, (_, index) => `/res/asset-${index}.png`)
  let upstreamRequests = 0
  try {
    await Promise.all(
      paths.map(async (key) => {
        const stem = Buffer.from(key).toString('base64url')
        await Promise.all([
          writeFile(join(dir, `${stem}.body`), key),
          writeFile(
            join(dir, `${stem}.meta.json`),
            JSON.stringify({ key, contentType: 'image/png' }),
          ),
        ])
      }),
    )
    const proxy = createFrontendProxy({
      localOrigin: 'http://127.0.0.1:3000',
      onDemandCacheDir: dir,
      async fetch() {
        upstreamRequests++
        return new Response(null, { status: 404 })
      },
    })
    for (let pass = 0; pass < 2; pass++) {
      const responses = await Promise.all(paths.map((path) => proxy.request(path)))
      expect(responses.every((response) => response.status === 200)).toBe(true)
      expect(await Promise.all(responses.map((response) => response.text()))).toEqual(paths)
    }
    expect(upstreamRequests).toBe(0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('patches the on-demand game script in the Worker and reuses the result', async () => {
  let upstreamRequests = 0
  const proxy = createFrontendProxy({
    localOrigin: 'http://127.0.0.1:4100',
    async fetch() {
      upstreamRequests++
      return new Response('const api = "https://api.tetr.io/users";', {
        headers: { 'Content-Type': 'application/javascript' },
      })
    },
  })
  const path = '/js/tetrio.js?hv=fixture'
  const responses = await Promise.all([proxy.request(path), proxy.request(path)])
  for (const response of [...responses, await proxy.request(path)]) {
    expect(response.status).toBe(200)
    expect(await response.text()).toContain('http://127.0.0.1:4100/users')
  }
  expect(upstreamRequests).toBe(1)
})

test('persists patched game scripts separately for each local origin', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'tetrio-patched-cache-'))
  let upstreamRequests = 0
  try {
    const path = '/js/tetrio.js?hv=fixture'
    const options = {
      localOrigin: 'http://127.0.0.1:4100',
      onDemandCacheDir: dir,
      async fetch() {
        upstreamRequests++
        return new Response('const api = "https://api.tetr.io/users";', {
          headers: { 'Content-Type': 'application/javascript' },
        })
      },
    }
    const original = await createFrontendProxy(options).request(path)
    const source = await original.text()
    expect(source).toContain('http://127.0.0.1:4100/users')
    const files = await Array.fromAsync(new Bun.Glob('*.body').scan(dir))
    const cachedBodies = await Promise.all(files.map((file) => Bun.file(join(dir, file)).text()))
    expect(cachedBodies).toContain(source)
    const restarted = await createFrontendProxy({ ...options, onDemandAssets: false }).request(path)
    expect(await restarted.text()).toBe(source)
    const changedOrigin = await createFrontendProxy({
      ...options,
      localOrigin: 'http://127.0.0.1:4200',
      onDemandAssets: false,
    }).request(path)
    expect(await changedOrigin.text()).toContain('http://127.0.0.1:4200/users')
    expect(upstreamRequests).toBe(1)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
