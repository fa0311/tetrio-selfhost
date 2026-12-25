import { Hono } from 'hono'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { readdirSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { patchClientJavaScript, type DownloadedClient } from './client'
import { patchGameScript, type GamePatchOptions } from './game-patch'
import type { PatchWorkerRequest, PatchWorkerResponse } from './patch-worker'

export type { DownloadedClient } from './client'

export interface FrontendProxyOptions extends GamePatchOptions {
  onDemandAssets?: boolean
  onDemandCacheDir?: string
  onDemandFetchTimeoutMs?: number
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  /** Optional local fixture for offline consumers. */
  client?: DownloadedClient
}

const HTML_CSP =
  "default-src 'self' data: blob:; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self' 'unsafe-inline'; connect-src 'self'; form-action 'self'; base-uri 'self'"

function isDocument(path: string) {
  return path === '/' || path === '/index.html'
}

function isDocumentOrScript(path: string) {
  return isDocument(path) || /^\/(?:bootstrap\.js|js\/[\w./-]+\.js)$/.test(path)
}

function isPublicStyle(path: string) {
  return /^\/css\/[\w./-]+\.css$/.test(path)
}

const ON_DEMAND_BLOCKED_MIMES = new Set([
  'text/html',
  'application/xhtml+xml',
  'application/javascript',
  'text/javascript',
  'application/ecmascript',
  'text/ecmascript',
  'application/x-javascript',
  'text/jscript',
])

const EXACT_ON_DEMAND_RCD_PATHNAME = '/res/bgm/zenith.rcd'
/** Exact sound descriptors already downloaded when the bootstrap atlas is requested. */
const EXACT_ON_DEMAND_RSD_PATHNAMES = new Set(['/sfx/tetrio.aac.rsd', '/sfx/tetrio.opus.rsd'])
/** Same-origin prefixes that must never be fetched via an on-demand redirect. */
/** The browser requests the tab icon from the site root, outside `/res/`. */
const EXACT_ON_DEMAND_FAVICON_PATHNAME = '/favicon.ico'

/**
 * The client injects whatever `/about/homebanner.html` returns into the home
 * screen as HTML, without checking the status. Upstream serves promotional
 * markup there, so the local server answers with a banner that renders
 * nothing instead of a 404 body that would be rendered as text. The body is
 * a comment rather than empty: the client's loader compares it with its
 * initial empty string and never finishes loading when they are equal.
 */
const HOME_BANNER_PATHNAME = '/about/homebanner.html'
const HOME_BANNER_BODY = '<!-- tetrio-selfhost: no home banner -->'

const ON_DEMAND_REDIRECT_FORBIDDEN_PREFIX = /^\/(?:api|socket\.io|users|auth)(?:\/|$)/i

/** Fail-closed raw check on an on-demand `Location` value before URL resolution. */
function hasDangerousOnDemandRedirectPath(location: string): boolean {
  const withoutFragment = (location.split('#', 1)[0] ?? '').toString()
  const pathPart = (withoutFragment.split('?', 1)[0] ?? '').toString()
  if (pathPart.includes('\\')) return true
  if (pathPart.includes('%')) return true
  if (/(^|\/)\.\.(\/|$)/.test(pathPart)) return true
  if (/(^|\/)\.(\/|$)/.test(pathPart)) return true
  return false
}

/** Validate a fetched asset MIME type against its file extension (fail-closed). */
function isAllowedOnDemandMime(pathname: string, contentType: string): boolean {
  const mime = contentType.toLowerCase().split(';')[0]?.trim() ?? ''
  if (!mime) return false
  if (ON_DEMAND_BLOCKED_MIMES.has(mime)) return false
  const dot = pathname.toLowerCase().lastIndexOf('.')
  if (dot < 0) return false
  const ext = pathname.toLowerCase().slice(dot + 1)
  switch (ext) {
    // This exact public descriptor was observed during local Quick Play startup.
    case 'rcd':
      return pathname === EXACT_ON_DEMAND_RCD_PATHNAME && mime === 'application/octet-stream'
    // Exact sound descriptors observed via the bootstrap sound atlas template.
    // Real snapshots declare `application/rsd+xml` (magic 74525344, ~6-9MB).
    // No octet-stream fallback: without safe format evidence it stays rejected.
    case 'rsd':
      return EXACT_ON_DEMAND_RSD_PATHNAMES.has(pathname) && mime === 'application/rsd+xml'
    case 'fnt':
      return (
        (pathname === '/res/font/seg.fnt' || pathname === '/res/font/hun.fnt') &&
        mime === 'application/octet-stream'
      )
    case 'png':
      return mime === 'image/png'
    case 'jpg':
    case 'jpeg':
      return mime === 'image/jpeg'
    case 'gif':
      return mime === 'image/gif'
    case 'webp':
      return mime === 'image/webp'
    case 'svg':
      return mime === 'image/svg+xml'
    case 'ico':
      return mime === 'image/x-icon' || mime === 'image/vnd.microsoft.icon'
    case 'css':
      return mime === 'text/css'
    case 'woff':
    case 'woff2':
      return (
        mime.startsWith('font/') ||
        mime === 'application/font-woff' ||
        mime === 'application/font-woff2'
      )
    case 'ttf':
    case 'otf':
    case 'fnt':
      return (
        mime.startsWith('font/') ||
        mime === 'application/font-sfnt' ||
        mime === 'application/x-font-ttf' ||
        mime === 'application/x-font-otf' ||
        mime === 'application/font-woff' ||
        mime === 'application/font-woff2'
      )
    case 'json':
      return mime === 'application/json'
    case 'webmanifest':
      return mime === 'application/manifest+json' || mime === 'application/json'
    case 'mp3':
      return mime === 'audio/mpeg' || mime === 'audio/mp3'
    case 'ogg':
    case 'oga':
      return mime === 'audio/ogg' || mime === 'video/ogg' || mime === 'application/ogg'
    case 'wav':
      return (
        mime === 'audio/wav' ||
        mime === 'audio/x-wav' ||
        mime === 'audio/wave' ||
        mime === 'audio/x-pn-wav'
      )
    case 'mp4':
      return mime === 'video/mp4' || mime === 'audio/mp4'
    case 'webm':
      return mime === 'video/webm' || mime === 'audio/webm'
    default:
      return false
  }
}

const runningFromSource = import.meta.url.endsWith('.ts')
const workerPath = runningFromSource ? './patch-worker.ts' : './patch-worker.mjs'

async function getPatchRevision() {
  // The built worker imports content-hashed chunks. In source mode, hash the
  // worker and the source modules that it uses to patch the response.
  const files = runningFromSource
    ? [workerPath, './client.ts', './game-patch.ts', './bot-board-patch.ts']
    : [workerPath]
  const hash = new Bun.CryptoHasher('sha256')
  for (const file of files) {
    hash.update(await readFile(new URL(file, import.meta.url)))
    hash.update('\0')
  }
  return hash.digest('hex')
}

function patchGameInWorker(request: PatchWorkerRequest): Promise<string> {
  const worker = new Worker(new URL(workerPath, import.meta.url))
  return new Promise<string>((resolve, reject) => {
    worker.addEventListener(
      'message',
      (event: MessageEvent<PatchWorkerResponse>) => {
        if (event.data.ok) resolve(event.data.source)
        else reject(new Error(event.data.message))
      },
      { once: true },
    )
    worker.addEventListener(
      'error',
      (event) => {
        event.preventDefault()
        reject(new Error(event.message))
      },
      { once: true },
    )
    worker.postMessage(request)
  }).finally(() => worker.terminate())
}

/** Serve the public frontend through a bounded cache and apply local patches. */
export function createFrontendProxy(options: FrontendProxyOptions) {
  const { client, experimentalGameSetup } = options
  const app = new Hono()
  app.use('*', async (c, next) => {
    await next()
    if (c.res.status !== 200) return
    c.header('Cache-Control', isDocument(c.req.path) ? 'private, no-cache' : 'private, max-age=300')
  })
  const bootstrap = client?.scripts.find(
    (script) => new URL(script.path, 'http://localhost').pathname === '/bootstrap.js',
  )
  const version =
    bootstrap && new URL(bootstrap.path, 'http://localhost').searchParams.get('hv')?.split('.')
  let clientVersion =
    version?.length === 3 && version.every((part) => /^[a-zA-Z0-9_-]+$/.test(part))
      ? { commitId: version[0], serverCycle: version[1], buildId: version[2] }
      : undefined
  // Narrow same-snapshot heuristic for the exact Zenith music descriptor.
  // Snapshots may store it bare as `/res/bgm/zenith.rcd` while the saved
  // client requests `/res/bgm/zenith.rcd?hv=<window.HARD_VER>`. Only when
  // the stored bootstrap path is exactly `/bootstrap.js?hv=<hv>` with a
  // single safe dot-separated triple (same rules as clientVersion above)
  // is `hv` remembered. It is a same-snapshot hint only, not proof the
  // bytes equal the official upstream file (no hash check).
  let zenithRcdHv: string | undefined
  {
    const candidates = (client?.scripts ?? []).filter((script) => {
      try {
        return new URL(script.path, 'http://localhost').pathname === '/bootstrap.js'
      } catch {
        return false
      }
    })
    if (candidates.length === 1) {
      const stored = candidates[0]!.path
      try {
        const parsed = new URL(stored, 'http://localhost')
        const hv = parsed.searchParams.get('hv')
        if (
          parsed.pathname === '/bootstrap.js' &&
          parsed.hash === '' &&
          typeof hv === 'string' &&
          hv.length > 0 &&
          parsed.search === `?hv=${hv}` &&
          stored === `/bootstrap.js?hv=${hv}`
        ) {
          const parts = hv.split('.')
          if (parts.length === 3 && parts.every((part) => /^[A-Za-z0-9_-]+$/.test(part)))
            zenithRcdHv = hv
        }
      } catch {
        // Leave undefined: the alias stays disabled.
      }
    }
  }
  if (client)
    app.get('/', (c) => {
      c.header('Content-Security-Policy', HTML_CSP)
      return c.html(client.html)
    })
  const gameScripts = (client?.scripts ?? []).filter(
    (script) => new URL(script.path, 'http://localhost').pathname === '/js/tetrio.js',
  )
  if (client && experimentalGameSetup && gameScripts.length !== 1)
    console.warn('Self-reported attack patch unavailable: expected exactly one game script')
  if (client && options.experimentalBotBoard && gameScripts.length !== 1)
    console.warn('Local board observer patch unavailable: expected exactly one game script')
  const scripts = new Map(
    (client?.scripts ?? []).map((script) => {
      const source = patchGameScript(
        script.source,
        options,
        gameScripts.includes(script),
        gameScripts.length === 1,
      )
      return [script.path, source] as const
    }),
  )
  const resources = new Map((client?.resources ?? []).map((resource) => [resource.path, resource]))
  function isAllowedContent(path: string, contentType: string) {
    const mime = contentType.toLowerCase().split(';', 1)[0]?.trim() ?? ''
    if (!client && isDocument(path)) return mime === 'text/html'
    if (!client && isDocumentOrScript(path))
      return (
        ON_DEMAND_BLOCKED_MIMES.has(mime) &&
        mime !== 'text/html' &&
        mime !== 'application/xhtml+xml'
      )
    return isAllowedOnDemandMime(path, contentType)
  }
  const patchedResponses = new WeakMap<Uint8Array, string>()
  const patchedGameScripts = new WeakMap<Uint8Array, Promise<string>>()
  let patchQueue = Promise.resolve()
  let patchRevision: Promise<string | null> | undefined
  const gameScriptMime = 'application/javascript; charset=utf-8'

  async function getPatchedGame(body: Uint8Array, options: GamePatchOptions) {
    const decoder = new TextDecoder()
    const runPatch = () => patchGameInWorker({ source: decoder.decode(body), options })
    if (!onDemandDiskDir) return runPatch()
    patchRevision ??= getPatchRevision().catch(() => null)
    const revision = await patchRevision
    if (!revision) return runPatch()
    const hash = new Bun.CryptoHasher('sha256')
    hash.update(JSON.stringify({ revision, options }))
    hash.update(body)
    const key = `patched-game:${hash.digest('hex')}`
    const cached = await onDemandDiskGet(key, '/js/tetrio.js')
    if (cached) return decoder.decode(cached.body)
    const source = await runPatch()
    await onDemandDiskStore(key, { body: Buffer.from(source), contentType: gameScriptMime })
    return source
  }
  async function serveCached(url: URL, entry: { body: Uint8Array; contentType: string }) {
    if (!client && isDocumentOrScript(url.pathname)) {
      if (url.pathname === '/js/tetrio.js') {
        let pending = patchedGameScripts.get(entry.body)
        if (!pending) {
          const {
            localOrigin,
            upstream,
            backendHosts,
            experimentalGameSetup,
            experimentalBotBoard,
          } = options
          pending = patchQueue
            .then(() =>
              getPatchedGame(entry.body, {
                localOrigin,
                upstream,
                backendHosts,
                experimentalGameSetup,
                experimentalBotBoard,
              }),
            )
            .catch((error: unknown) => {
              patchedGameScripts.delete(entry.body)
              throw error
            })
          patchQueue = pending.then(
            () => {},
            () => {},
          )
          patchedGameScripts.set(entry.body, pending)
        }
        return new Response(await pending, {
          headers: {
            'Content-Type': gameScriptMime,
            'X-Content-Type-Options': 'nosniff',
          },
        })
      }
      let text = patchedResponses.get(entry.body)
      if (text === undefined) {
        const source = new TextDecoder().decode(entry.body)
        if (isDocument(url.pathname)) {
          text = source.replace(/<(script|link)\b[^>]*>/gi, (tag: string, element: string) =>
            tag
              .replace(
                /(\s)(src|href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i,
                (
                  attribute: string,
                  space: string,
                  name: string,
                  double?: string,
                  single?: string,
                  unquoted?: string,
                ) => {
                  if (name.toLowerCase() !== (element.toLowerCase() === 'script' ? 'src' : 'href'))
                    return attribute
                  const reference = URL.parse(double ?? single ?? unquoted ?? '', upstream)
                  if (
                    !reference ||
                    reference.origin !== upstream.origin ||
                    reference.username ||
                    reference.password
                  )
                    return attribute
                  if (reference.pathname === '/bootstrap.js') {
                    const version = reference.searchParams.get('hv')?.split('.')
                    if (
                      version?.length === 3 &&
                      version.every((part) => /^[A-Za-z0-9_-]+$/.test(part))
                    ) {
                      clientVersion = {
                        commitId: version[0],
                        serverCycle: version[1],
                        buildId: version[2],
                      }
                    }
                  }
                  return `${space}${name}="${reference.pathname}${reference.search.replaceAll('"', '&quot;')}"`
                },
              )
              .replace(/\sintegrity\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, ''),
          )
        } else {
          text = patchClientJavaScript(source, options).code
        }
        patchedResponses.set(entry.body, text)
      }
      return new Response(text, {
        headers: isDocument(url.pathname)
          ? { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': HTML_CSP }
          : {
              'Content-Type': 'application/javascript; charset=utf-8',
              'X-Content-Type-Options': 'nosniff',
            },
      })
    }
    return new Response(Buffer.from(entry.body), {
      headers: {
        'Content-Type': entry.contentType,
        'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': ASSET_SANDBOX_CSP,
      },
    })
  }
  const upstream = new URL(options.upstream ?? 'https://tetr.io')
  const onDemand = options.onDemandAssets ?? true
  const assetFetch = options.fetch ?? fetch
  // On-demand upstream cache: snapshot misses under /res/ and /sfx/ are
  // fetched once from upstream and kept in memory. The cache is bounded by
  // entry count and total bytes (LRU eviction) because the key includes an
  // arbitrary query string.
  const ON_DEMAND_MAX_BYTES = 16 * 1024 * 1024
  const ON_DEMAND_CACHE_MAX_ENTRIES = 50
  const ON_DEMAND_CACHE_MAX_BYTES = 32 * 1024 * 1024
  const ON_DEMAND_FETCH_TIMEOUT_MS = options.onDemandFetchTimeoutMs ?? 10_000
  const ON_DEMAND_MAX_CONCURRENT = 4
  const ON_DEMAND_MAX_KEY_LENGTH = 2048
  // Document sandboxing reduces active asset risks; it is not network or OS isolation.
  const ASSET_SANDBOX_CSP = 'sandbox'
  const onDemandCache = new Map<string, { body: Uint8Array; contentType: string }>()
  let onDemandCacheBytes = 0
  // Persistent disk cache: on-demand fetches survive restarts. Files are
  // named by base64url(key), so no request input becomes a path.
  const ON_DEMAND_DISK_MAX_BYTES = 128 * 1024 * 1024
  const onDemandDiskDir = options.onDemandCacheDir
  function onDemandDiskName(key: string): string {
    return Buffer.from(key, 'utf8').toString('base64url')
  }
  async function onDemandDiskGet(key: string, pathname: string) {
    if (!onDemandDiskDir) return null
    const stem = onDemandDiskName(key)
    const bodyPath = join(onDemandDiskDir, `${stem}.body`)
    try {
      const [raw, info] = await Promise.all([
        readFile(join(onDemandDiskDir, `${stem}.meta.json`), 'utf8'),
        stat(bodyPath),
      ])
      const meta: unknown = JSON.parse(raw)
      if (
        !meta ||
        typeof meta !== 'object' ||
        !('key' in meta) ||
        meta.key !== key ||
        !('contentType' in meta) ||
        typeof meta.contentType !== 'string' ||
        !isAllowedContent(pathname, meta.contentType)
      )
        return null
      if (!info.isFile() || info.size === 0 || info.size > ON_DEMAND_MAX_BYTES) return null
      const body = await readFile(bodyPath)
      if (body.byteLength === 0 || body.byteLength > ON_DEMAND_MAX_BYTES) return null
      return { body, contentType: meta.contentType }
    } catch {
      // A missing or invalid cache entry can be fetched again.
      return null
    }
  }
  function onDemandDiskEnforceCap(): void {
    if (!onDemandDiskDir) return
    try {
      const entries = readdirSync(onDemandDiskDir)
        .map((name) => {
          try {
            const info = statSync(join(onDemandDiskDir, name))
            return { name, mtime: info.mtimeMs, size: info.size }
          } catch {
            return null
          }
        })
        .filter((entry) => entry !== null)
        .sort((a, b) => a.mtime - b.mtime)
      let total = entries.reduce((sum, entry) => sum + entry.size, 0)
      for (const entry of entries) {
        if (total <= ON_DEMAND_DISK_MAX_BYTES) break
        // Delete body+meta pairs by stem.
        const stem = entry.name.endsWith('.meta.json')
          ? entry.name.slice(0, -'.meta.json'.length)
          : entry.name.endsWith('.body')
            ? entry.name.slice(0, -'.body'.length)
            : null
        if (stem === null) continue
        for (const suffix of ['.meta.json', '.body']) {
          try {
            const path = join(onDemandDiskDir, `${stem}${suffix}`)
            total -= statSync(path).size
            unlinkSync(path)
          } catch {
            /* already gone */
          }
        }
      }
    } catch {
      /* disk cache is best-effort */
    }
  }
  async function onDemandDiskStore(key: string, value: { body: Uint8Array; contentType: string }) {
    if (!onDemandDiskDir) return
    const stem = onDemandDiskName(key)
    try {
      await mkdir(onDemandDiskDir, { recursive: true })
      await writeFile(join(onDemandDiskDir, `${stem}.body`), value.body)
      await writeFile(
        join(onDemandDiskDir, `${stem}.meta.json`),
        JSON.stringify({ key, contentType: value.contentType }),
      )
      onDemandDiskEnforceCap()
    } catch {
      // Disk cache is best-effort.
    }
  }
  const onDemandInflight = new Map<
    string,
    Promise<{ body: Uint8Array; contentType: string } | null>
  >()
  let onDemandActive = 0
  const onDemandWaiters: Array<() => void> = []
  function onDemandCacheGet(key: string) {
    const entry = onDemandCache.get(key)
    if (entry) {
      // Refresh LRU order.
      onDemandCache.delete(key)
      onDemandCache.set(key, entry)
    }
    return entry
  }
  function onDemandCacheSet(key: string, value: { body: Uint8Array; contentType: string }) {
    const existing = onDemandCache.get(key)
    if (existing) {
      onDemandCacheBytes -= existing.body.byteLength
      onDemandCache.delete(key)
    }
    onDemandCache.set(key, value)
    onDemandCacheBytes += value.body.byteLength
    while (
      (onDemandCache.size > ON_DEMAND_CACHE_MAX_ENTRIES ||
        onDemandCacheBytes > ON_DEMAND_CACHE_MAX_BYTES) &&
      onDemandCache.size > 0
    ) {
      const oldest = onDemandCache.keys().next()
      if (oldest.done) break
      const evicted = onDemandCache.get(oldest.value)
      onDemandCache.delete(oldest.value)
      if (evicted) onDemandCacheBytes -= evicted.body.byteLength
    }
  }
  async function onDemandAcquire() {
    if (onDemandActive < ON_DEMAND_MAX_CONCURRENT) {
      onDemandActive++
      return
    }
    await new Promise<void>((resolve) => {
      onDemandWaiters.push(resolve)
    })
  }
  function onDemandRelease() {
    const next = onDemandWaiters.shift()
    if (next) next()
    else onDemandActive--
  }
  async function cancelReaderQuietly(
    reader: ReadableStreamDefaultReader<Uint8Array>,
  ): Promise<void> {
    // Request stream cancellation without hanging forever if the
    // underlying source never settles.
    try {
      await Promise.race([
        reader.cancel().catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 1000)),
      ])
    } catch {
      // ignore cancel errors
    }
  }
  async function readCappedBody(
    response: Response,
    signal: AbortSignal,
    timedOut: Promise<never>,
  ): Promise<Uint8Array> {
    const lengthHeader = response.headers.get('content-length')
    if (lengthHeader !== null) {
      const declared = Number(lengthHeader.trim())
      if (Number.isFinite(declared) && declared > ON_DEMAND_MAX_BYTES)
        throw new Error('content too large')
    }
    const body = response.body
    if (!body) {
      const fallback = new Uint8Array(await Promise.race([response.arrayBuffer(), timedOut]))
      if (signal.aborted) throw new Error('fetch timeout')
      if (fallback.byteLength === 0 || fallback.byteLength > ON_DEMAND_MAX_BYTES)
        throw new Error('content too large')
      return fallback
    }
    const reader = body.getReader()
    try {
      const chunks: Uint8Array[] = []
      let total = 0
      let reads = 0
      for (;;) {
        if (signal.aborted) {
          await cancelReaderQuietly(reader)
          throw new Error('fetch timeout')
        }
        let next: Awaited<ReturnType<typeof reader.read>>
        try {
          next = await Promise.race([reader.read(), timedOut])
        } catch (error) {
          // Timeout (or abort) won the race while a read was pending:
          // cancel the reader so the stream does not hang, without
          // awaiting cancellation indefinitely.
          await cancelReaderQuietly(reader)
          throw error
        }
        if (signal.aborted) {
          await cancelReaderQuietly(reader)
          throw new Error('fetch timeout')
        }
        const { done, value } = next
        if (done) break
        if (++reads > 65_536) {
          await cancelReaderQuietly(reader)
          throw new Error('too many body chunks')
        }
        if (value && value.byteLength > 0) {
          total += value.byteLength
          if (total > ON_DEMAND_MAX_BYTES) {
            await cancelReaderQuietly(reader)
            throw new Error('content too large')
          }
          chunks.push(value)
        }
      }
      if (total === 0) throw new Error('empty body')
      const out = new Uint8Array(total)
      let offset = 0
      for (const chunk of chunks) {
        out.set(chunk, offset)
        offset += chunk.byteLength
      }
      return out
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // ignore lock errors
      }
    }
  }
  /**
   * Strict public-path check for on-demand redirect targets.
   * Mirrors the direct allowlist but stays fail-closed: any `.rsd`
   * target must be exact, and an original RSD request must stay
   * within the exact RSD set. Pure and sanitized: callers log only
   * `pathname`, never query/credentials.
   */
  function isAllowedOnDemandRedirectTarget(target: URL, originalPathname: string): boolean {
    if (target.origin !== upstream.origin) return false
    if (target.username || target.password) return false
    if (!['http:', 'https:'].includes(target.protocol)) return false
    const pathname = target.pathname
    if (/%|\\/.test(pathname)) return false
    if (/(^|\/)\.\.(?:\/|$)/.test(pathname)) return false
    if (ON_DEMAND_REDIRECT_FORBIDDEN_PREFIX.test(pathname)) return false
    // Never hop to an unknown `.rsd`, even case-variant or suffixed.
    if (/\.rsd$/i.test(pathname) && !EXACT_ON_DEMAND_RSD_PATHNAMES.has(pathname)) return false
    if (
      EXACT_ON_DEMAND_RSD_PATHNAMES.has(originalPathname) &&
      !EXACT_ON_DEMAND_RSD_PATHNAMES.has(pathname)
    )
      return false
    if (!client && isDocumentOrScript(originalPathname)) {
      return (
        originalPathname === pathname || (originalPathname === '/' && pathname === '/index.html')
      )
    }
    if (!client && isPublicStyle(originalPathname)) return isPublicStyle(pathname)
    if (pathname === EXACT_ON_DEMAND_RCD_PATHNAME) return true
    if (EXACT_ON_DEMAND_RSD_PATHNAMES.has(pathname)) return true
    if (pathname === EXACT_ON_DEMAND_FAVICON_PATHNAME) return true
    if (!/^\/(?:res|sfx|user-content\/avatars)\//.test(pathname)) return false
    // Already-public admissible media extensions only (case-sensitive, no `.rsd`/`.rcd` here).
    return /\.(?:css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|fnt|json|webmanifest|mp3|ogg|wav|mp4|webm)$/.test(
      pathname,
    )
  }
  function loadOnDemandAsset(
    key: string,
    target: URL,
  ): Promise<{ body: Uint8Array; contentType: string } | null> {
    const running = onDemandInflight.get(key)
    if (running) return running
    const task = (async () => {
      const cached = await onDemandDiskGet(key, target.pathname)
      if (cached) {
        onDemandCacheSet(key, cached)
        return cached
      }
      if (!onDemand) return null
      return fetchOnDemandAsset(key, target)
    })().finally(() => onDemandInflight.delete(key))
    onDemandInflight.set(key, task)
    return task
  }
  async function fetchOnDemandAsset(key: string, target: URL) {
    await onDemandAcquire()
    const controller = new AbortController()
    let timeoutId: ReturnType<typeof setTimeout> | undefined
    const timedOut = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => {
        controller.abort()
        reject(new Error('fetch timeout'))
      }, ON_DEMAND_FETCH_TIMEOUT_MS)
    })
    // Avoid unhandled rejection when the fetch finishes before the timeout.
    timedOut.catch(() => {})
    try {
      let current = target
      const originalPathname = current.pathname
      const originalLogPathname = originalPathname.slice(0, 128)
      for (let redirects = 0; redirects <= 5; redirects++) {
        if (redirects > 0 && !isAllowedOnDemandRedirectTarget(current, originalPathname))
          throw new Error('rejected redirect')
        const response = await Promise.race([
          assetFetch(current.toString(), {
            redirect: 'manual',
            credentials: 'omit',
            signal: controller.signal,
          }),
          timedOut,
        ])
        if (controller.signal.aborted) throw new Error('fetch timeout')
        // A real-like fetch that followed a redirect itself surfaces it via `response.url`.
        if (response.url) {
          let seen: URL
          try {
            seen = new URL(response.url)
          } catch {
            throw new Error('rejected redirect')
          }
          if (seen.origin !== upstream.origin) throw new Error('rejected redirect')
          if (
            seen.href !== current.href &&
            !isAllowedOnDemandRedirectTarget(seen, originalPathname)
          )
            throw new Error('rejected redirect')
          // Trust the requested hop, not an untrusted body URL, for MIME/cache scope.
          if (seen.href !== current.href && seen.pathname !== current.pathname) {
            current = seen
            if (!isAllowedOnDemandRedirectTarget(current, originalPathname))
              throw new Error('rejected redirect')
          }
        }
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get('location')
          if (!location || redirects === 5) throw new Error('rejected redirect')
          if (hasDangerousOnDemandRedirectPath(location)) throw new Error('rejected redirect')
          let next: URL
          try {
            next = new URL(location, current)
          } catch {
            throw new Error('rejected redirect')
          }
          // Fail closed before the next upstream hop (no token/query in errors).
          if (!isAllowedOnDemandRedirectTarget(next, originalPathname))
            throw new Error('rejected redirect')
          current = next
          continue
        }
        if (!response.ok) return null
        // Missing content-type never accepts (no octet-stream fallback for RSD).
        const rawContentType = response.headers.get('content-type')
        if (!rawContentType) throw new Error('rejected content-type')
        const mime = rawContentType.toLowerCase().split(';')[0]?.trim() ?? ''
        if (!mime) throw new Error('rejected content-type')
        if (!isAllowedContent(current.pathname, rawContentType))
          throw new Error('rejected content-type')
        const buffer = await readCappedBody(response, controller.signal, timedOut)
        // Exact RSD descriptors are binary with a shared `tRSD` header
        // (hex 74525344). Exact MIME alone can disguise XML/HTML, so
        // require the magic prefix and reject undersized bodies.
        if (EXACT_ON_DEMAND_RSD_PATHNAMES.has(current.pathname)) {
          if (
            buffer.byteLength < 4 ||
            buffer[0] !== 0x74 ||
            buffer[1] !== 0x52 ||
            buffer[2] !== 0x53 ||
            buffer[3] !== 0x44
          )
            throw new Error('rejected rsd body')
        }
        const entry = { body: buffer, contentType: rawContentType }
        await onDemandDiskStore(key, entry)
        onDemandCacheSet(key, entry)
        console.warn(`Fetched on-demand asset: ${originalLogPathname}`)
        return entry
      }
      throw new Error('rejected redirect')
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId)
      onDemandRelease()
    }
  }
  const onDemandAsset =
    /^\/(?:res|sfx|user-content\/avatars)\/[A-Za-z0-9_./-]+\.(?:css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|fnt|json|webmanifest|mp3|ogg|wav|mp4|webm)(\?.*)?$/
  app.get('*', async (c) => {
    const url = new URL(c.req.url)
    // The game bundle may be requested with a cache-busting query that was not
    // present in the snapshot. Only this explicitly downloaded bundle is safe
    // to resolve by pathname; other query variants may be different resources.
    const script =
      scripts.get(url.pathname + url.search) ??
      (url.pathname === '/js/tetrio.js' ? scripts.get('/js/tetrio.js') : undefined)
    if (script !== undefined)
      return c.body(script, 200, { 'Content-Type': 'application/javascript; charset=utf-8' })
    const resource = resources.get(url.pathname + url.search)
    if (resource)
      return new Response(Uint8Array.from(Buffer.from(resource.bodyBase64, 'base64')), {
        headers: {
          'Content-Type': resource.contentType,
          'X-Content-Type-Options': 'nosniff',
          'Content-Security-Policy': ASSET_SANDBOX_CSP,
        },
      })
    // Narrow offline alias: only the exact versioned Zenith descriptor
    // request whose single `hv` query exactly equals the safely parsed
    // same-snapshot bootstrap `hv` falls back to the literal bare bytes.
    // The exact stored pathname+query resource above already won; every
    // other path, missing/duplicated/extra/noncanonical query, missing
    // bare resource, or unsafe bootstrap stays on the existing path below
    // (404 under --no-on-demand-assets, no other fetch, no query logged).
    if (
      zenithRcdHv !== undefined &&
      url.pathname === EXACT_ON_DEMAND_RCD_PATHNAME &&
      url.hash === '' &&
      url.search === `?hv=${zenithRcdHv}`
    ) {
      const bare = resources.get(EXACT_ON_DEMAND_RCD_PATHNAME)
      if (bare)
        return new Response(Uint8Array.from(Buffer.from(bare.bodyBase64, 'base64')), {
          headers: {
            'Content-Type': bare.contentType,
            'X-Content-Type-Options': 'nosniff',
            'Content-Security-Policy': ASSET_SANDBOX_CSP,
          },
        })
    }
    if (url.pathname === HOME_BANNER_PATHNAME)
      return c.body(HOME_BANNER_BODY, 200, {
        'Content-Type': 'text/html; charset=utf-8',
        'X-Content-Type-Options': 'nosniff',
      })
    const key = url.pathname + url.search
    if (key.length > ON_DEMAND_MAX_KEY_LENGTH) {
      console.warn(`Missing local resource: ${url.pathname.slice(0, 128)} (key too long)`)
      return c.text(
        client ? 'Not available in local client snapshot' : 'Frontend resource unavailable',
        404,
      )
    }
    const cached = onDemandCacheGet(key)
    if (cached) return await serveCached(url, cached)
    if (
      (!client && (isDocumentOrScript(url.pathname) || isPublicStyle(url.pathname))) ||
      onDemandAsset.test(key) ||
      key === EXACT_ON_DEMAND_FAVICON_PATHNAME ||
      url.pathname === EXACT_ON_DEMAND_RCD_PATHNAME ||
      EXACT_ON_DEMAND_RSD_PATHNAMES.has(url.pathname)
    ) {
      try {
        if (key.includes('%') || key.includes('\\')) throw new Error('rejected path')
        const rawPath = key.split('?', 1)[0] ?? ''
        if (/(^|\/)\.\.(?:\/|$)/.test(rawPath)) throw new Error('rejected path')
        if (/(^|\/)\.(?:\/|$)/.test(rawPath)) throw new Error('rejected path')
        const target = new URL(key, upstream)
        if (target.origin !== upstream.origin) throw new Error('origin mismatch')
        if (target.username || target.password) throw new Error('rejected path')
        if (!['http:', 'https:'].includes(target.protocol)) throw new Error('origin mismatch')
        if (/(^|\/)\.\.(?:\/|$)/.test(target.pathname)) throw new Error('rejected path')
        if (!isAllowedOnDemandRedirectTarget(target, target.pathname))
          throw new Error('escaped asset root')
        // No arbitrary `.rsd`: only the two exact case-sensitive descriptors.
        if (/\.rsd$/i.test(target.pathname) && !EXACT_ON_DEMAND_RSD_PATHNAMES.has(target.pathname))
          throw new Error('rejected path')
        if (/\.rcd$/i.test(target.pathname) && target.pathname !== EXACT_ON_DEMAND_RCD_PATHNAME)
          throw new Error('rejected path')
        const fetched = await loadOnDemandAsset(key, target)
        if (fetched) return await serveCached(url, fetched)
      } catch {
        // Upstream errors and response headers are untrusted and may contain secrets.
        console.warn(`On-demand asset failed: ${url.pathname.slice(0, 128)}`)
      }
    }
    console.warn(`Missing local resource: ${url.pathname.slice(0, 128)}`)
    return c.text(
      client ? 'Not available in local client snapshot' : 'Frontend resource unavailable',
      404,
    )
  })
  return Object.assign(app, { getClientVersion: () => clientVersion })
}
