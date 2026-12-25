import { Hono } from 'hono'
import { Packr, unpack } from 'msgpackr'
import { registerOidcRoutes, type OidcOptions } from './oidc'
import type { PublicRoomListing } from './ribbon'
import { parseSolo, parseZen, type SoloRecord, type SoloStore } from './solo'

/** Local fixtures only. Tokens and passwords must never be real TETR.IO credentials. */
export interface MockUser {
  id: string
  username: string
  role: 'user' | 'bot' | 'anon'
  token: string
  password?: string
}

export interface ApiOptions {
  /** WebSocket URL advertised by GET /server/ribbon. */
  ribbonEndpoint: string
  /** Local public room snapshots; omitted for a standalone empty mock. */
  publicRooms?: () => readonly PublicRoomListing[]
  users?: readonly MockUser[]
  oidc?: OidcOptions
  soloStore?: SoloStore
  /** IDs for the bundled client; override together when serving another snapshot. */
  clientVersion?: { buildId?: string; commitId?: string; serverCycle?: string }
  getClientVersion?: () => ApiOptions['clientVersion']
  /**
   * Experimental local-only Zenith NO HOLD fragment unlock. When true,
   * user/me reports zenith.floor 2 so the saved bundle's `data-card=nohold`
   * card (gated on floor >= 2) appears unlocked. Artificial only: not a
   * recorded achievement/score, other profile fields unchanged, no
   * tower/scoring/persistence/ranks, no official-compatible proof.
   */
  experimentalZenithNohold?: boolean
  /** Artificial floor-4 unlock for opt-in local GRAVITY practice only. */
  experimentalZenithGravity?: boolean
  /**
   * Artificial floor-8 unlock for opt-in local standard-mods practice only.
   * Deliberately local, unverified client config fragments: cards such as
   * INVISIBLE may appear unlocked but remain unsupported, and no user
   * records/rank/progress, tower/scoring, or official mod effects are
   * claimed. Takes precedence over the narrower nohold/gravity floors.
   */
  experimentalZenithStandardMods?: boolean
  /** Top-level response overrides; nested values replace the corresponding fixture. */
  environment?: Record<string, unknown>
}

/**
 * In-memory mock. Mount with app.route('/api', createApi(options)).
 * api.findUserByToken(token) shares fixture and anonymous users with Ribbon.
 * The same router may be mounted separately for a minimal TETRA CHANNEL API,
 * but the two upstream APIs have overlapping paths and different user shapes.
 * Accounts and sessions live in memory unless an OIDC store is configured.
 * References: https://tetr.io/about/api/ and
 * https://github.com/lemoncove/tetrio-bot-docs/blob/master/users-me_API_endpoint.md
 */
export function createApi(options: ApiOptions) {
  const app = new Hono()
  const users = options.oidc ? [] : [...(options.users ?? [])]
  const theorypack = 'application/vnd.osk.theorypack'
  // Tetrio-tui uses default Unpackr, which decodes MessagePack maps as Map;
  // Packr's record encoding preserves ordinary objects for that client.
  const packr = new Packr()
  // Bound bytes and chunk count before decoding client input.
  const MAX_AUTH_BODY_BYTES = 64 * 1024
  const MAX_AUTH_BODY_CHUNKS = 65536
  class BodyTooLargeError extends Error {}
  const cancelBodyReader = (reader: ReadableStreamDefaultReader<Uint8Array>) => {
    try {
      const pending = reader.cancel()
      if (pending instanceof Promise) pending.catch(() => {})
    } catch {
      // ignore cancel errors
    }
  }
  const readBoundedBytes = async (
    request: Request,
    maxBytes = MAX_AUTH_BODY_BYTES,
  ): Promise<Uint8Array> => {
    // Content-Length is only an optimization: reject an obviously large
    // declaration without reading, but never trust a small or missing value.
    const lengthHeader = request.headers.get('content-length')
    if (lengthHeader !== null) {
      const declared = Number(lengthHeader.trim())
      if (Number.isFinite(declared) && declared > maxBytes) {
        try {
          const pending = request.body?.cancel()
          if (pending) void pending.catch(() => {})
        } catch {
          // Cancellation is best-effort and must not delay the response.
        }
        throw new BodyTooLargeError('body too large')
      }
    }
    if (request.signal.aborted) {
      try {
        const pending = request.body?.cancel()
        if (pending) void pending.catch(() => {})
      } catch {
        // Cancellation is best-effort and must not delay the response.
      }
      throw new Error('unreadable body')
    }
    const body = request.body
    if (!body) return new Uint8Array(0)
    let reader: ReadableStreamDefaultReader<Uint8Array>
    try {
      reader = body.getReader()
    } catch {
      throw new Error('unreadable body')
    }
    const chunks: Uint8Array[] = []
    let total = 0
    let reads = 0
    const checkAbort = () => {
      if (request.signal.aborted) {
        cancelBodyReader(reader)
        throw new Error('unreadable body')
      }
    }
    try {
      for (;;) {
        checkAbort()
        let next: Awaited<ReturnType<typeof reader.read>>
        try {
          next = await reader.read()
        } catch {
          cancelBodyReader(reader)
          throw new Error('unreadable body')
        }
        checkAbort()
        if (next.done) break
        if (++reads > MAX_AUTH_BODY_CHUNKS) {
          cancelBodyReader(reader)
          throw new BodyTooLargeError('too many chunks')
        }
        const size = next.value?.byteLength ?? 0
        if (size > 0) {
          total += size
          if (total > MAX_AUTH_BODY_BYTES) {
            cancelBodyReader(reader)
            throw new BodyTooLargeError('body too large')
          }
          chunks.push(next.value)
        }
      }
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // ignore lock errors
      }
    }
    if (total === 0) return new Uint8Array(0)
    const out = new Uint8Array(total)
    let offset = 0
    for (const chunk of chunks) {
      out.set(chunk, offset)
      offset += chunk.byteLength
    }
    return out
  }
  const readBody = async (request: Request, maxBytes?: number): Promise<unknown> => {
    const isTheorypack =
      request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === theorypack
    const bytes = await readBoundedBytes(request, maxBytes)
    if (request.signal.aborted) throw new Error('unreadable body')
    if (bytes.byteLength === 0) throw new Error('empty body')
    if (isTheorypack) return unpack(bytes)
    // request.json()-compatible UTF-8 semantics: replacement, not fatal.
    return JSON.parse(new TextDecoder().decode(bytes))
  }
  app.use('*', async (c, next) => {
    await next()
    const accept = c.req.header('accept') ?? ''
    const contentType = c.req.header('content-type') ?? ''
    if (
      (accept.includes(theorypack) || (!accept && contentType.includes(theorypack))) &&
      c.res.headers.get('content-type')?.includes('application/json')
    ) {
      const body = await c.res.json()
      const headers = new Headers(c.res.headers)
      headers.set('content-type', theorypack)
      headers.delete('content-length')
      c.res = new Response(new Uint8Array(packr.pack(body)), { status: c.res.status, headers })
    }
  })
  const findUserByToken = options.oidc
    ? registerOidcRoutes(
        app,
        options.oidc,
        async (request, form) => {
          if (!form) return readBody(request)
          const bytes = await readBoundedBytes(request)
          const fields = new URLSearchParams(new TextDecoder().decode(bytes))
          return { email: fields.get('email') }
        },
        users,
      )
    : (token: string) => users.find((user) => user.token === token)
  const byName = (name: string) =>
    users.find((u) => u.username.toLowerCase() === name.toLowerCase() || u.id === name)
  const publicUser = (u: MockUser) => ({
    _id: u.id,
    username: u.username,
    role: u.role,
    badges: [],
    xp: 0,
    gamesplayed: 0,
    gameswon: 0,
    gametime: 0,
    country: null,
    supporter: false,
    supporter_tier: 0,
    connections: {},
    friend_count: 0,
    achievements: [],
    ar: 0,
    ar_counts: {},
    oldusernames: [],
  })
  const authorized = (header: string | undefined) => {
    const match = /^Bearer\s+(.+)$/i.exec(header ?? '')
    return match && findUserByToken(match[1])
  }

  // Only public local rooms are provided by Ribbon. Matchmaking statistics
  // remain zero fixtures, not live upstream statistics.
  app.get('/rooms/', (c) => c.json({ success: true, rooms: options.publicRooms?.() ?? [] }))
  app.get('/rooms/menu', (c) =>
    c.json({
      success: true,
      quickplay: { playing: 0, total: 0 },
      royale: { playing: 0, total: 0 },
      roomcount: options.publicRooms?.().length ?? 0,
    }),
  )
  app.get('/server/ribbon', (c) => c.json({ success: true, endpoint: options.ribbonEndpoint }))
  app.get('/server/environment', (c) => {
    const clientVersion = options.getClientVersion?.() ?? options.clientVersion
    return c.json({
      success: true,
      version: 'mock',
      mode: 'development',
      serverCycle: 'mock',
      commit: { id: 'mock', time: 0 },
      build: { id: 'mock', time: 0 },
      domain_hash: 'mock',
      vx: 'AAAAAAAAAAAAAAAAAAAAAA==',
      // IDs match the bundled .tetrio-selfhost/client.json snapshot, not a live server.
      signature: {
        client: {
          build: { id: clientVersion?.buildId ?? '20261113T221312' },
          commit: { id: clientVersion?.commitId ?? 'e84ebccd2' },
        },
        serverCycle: clientVersion?.serverCycle ?? 'fdb11cd9b77b',
      },
      stats: { players: users.length, gamesplayed: 0, gametime: 0 },
      ...options.environment,
    })
  })
  const fail = (msg: string) => ({
    success: false as const,
    // Snapshot client reads `e.error.msg` (singular) for BLOCK/CAPTCHA and
    // the `sn(e)` fallback shows "no error" when only `errors` is present.
    // Official Tetra Channel docs use `errors` (plural), so send both.
    error: { msg },
    errors: [{ msg }],
  })
  const recordView = (record: SoloRecord, user: MockUser) => ({
    _id: record.id,
    replayid: record.id,
    ts: record.ts,
    gamemode: record.mode,
    user: {
      _id: user.id,
      username: user.username.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`),
      flags: 0,
      country: null,
    },
    results: record.results,
  })
  const replayView = (record: SoloRecord, user: MockUser, replay: unknown) => ({
    id: record.id,
    version: 1,
    gamemode: record.mode,
    ts: record.ts,
    users: [{ id: user.id, username: user.username }],
    replay,
  })
  const solo = options.soloStore
  if (solo) {
    app.post('/games/anchor', (c) => {
      const user = authorized(c.req.header('authorization'))
      if (!user || user.role !== 'user') return c.json(fail('Invalid token'), 401)
      return c.json({ success: true })
    })
    app.post('/games/zen', async (c) => {
      const user = authorized(c.req.header('authorization'))
      if (!user || user.role !== 'user') return c.json(fail('Invalid token'), 401)
      const body = await readBody(c.req.raw).catch(() => undefined)
      const progress = parseZen(body)
      if (!progress) return c.json(fail('Invalid ZEN progress'), 400)
      solo.saveZen(user.id, progress)
      return c.json({ success: true, xp: 0 })
    })
    app.post('/games/submit', async (c) => {
      const user = authorized(c.req.header('authorization'))
      if (!user || user.role !== 'user') return c.json(fail('Invalid token'), 401)
      let body: unknown
      try {
        body = await readBody(c.req.raw, 2 * 1024 * 1024)
      } catch (error) {
        if (error instanceof BodyTooLargeError) return c.json(fail('Request body too large'), 413)
        return c.json(fail('Invalid request body'), 400)
      }
      const submission = parseSolo(user.id, body)
      if (!submission) return c.json(fail('Invalid solo result'), 400)
      const { replay } = submission
      const record = solo.saveRecord(user.id, submission.record, replay)
      const best = solo.best(user.id, record.mode)
      return c.json({
        success: true,
        xp: 0,
        ranks: { user: best?.id === record.id ? 1 : -1, local: -1, global: -1 },
        record: { ...recordView(record, user), replay: replayView(record, user, replay) },
      })
    })
    app.get('/games/:id', (c) => {
      const user = authorized(c.req.header('authorization'))
      if (!user || user.role !== 'user') return c.json(fail('Invalid token'), 401)
      const saved = solo.replay(user.id, c.req.param('id'))
      if (!saved) return c.json(fail('Replay not found'), 404)
      return c.json({ success: true, game: replayView(saved.record, user, saved.replay) })
    })
  }
  app.post('/users/authenticate', async (c) => {
    if (options.oidc) return c.json(fail('Sign in with OIDC'), 403)
    let body: unknown
    try {
      body = await readBody(c.req.raw)
      if (c.req.raw.signal.aborted) throw new Error('unreadable body')
    } catch (error) {
      if (error instanceof BodyTooLargeError) return c.json(fail('Request body too large'), 413)
      return c.json(fail('Invalid request body'), 400)
    }
    if (!body || typeof body !== 'object') return c.json(fail('Expected JSON object'), 400)
    const { username, password } = body as Record<string, unknown>
    const user = typeof username === 'string' ? byName(username) : undefined
    if (
      !user ||
      user.password === undefined ||
      typeof password !== 'string' ||
      user.password !== password
    )
      return c.json(fail('Invalid credentials'), 401)
    return c.json({ success: true, token: user.token, userid: user.id })
  })
  app.post('/users/anonymousJoin', async (c) => {
    if (options.oidc) return c.json(fail('Sign in with OIDC'), 403)
    let body: unknown
    try {
      body = await readBody(c.req.raw)
      if (c.req.raw.signal.aborted) throw new Error('unreadable body')
    } catch (error) {
      if (error instanceof BodyTooLargeError) return c.json(fail('Request body too large'), 413)
      return c.json(fail('Invalid request body'), 400)
    }
    const name =
      body && typeof body === 'object' ? (body as Record<string, unknown>).username : undefined
    if (typeof name !== 'string' || !name.trim() || name.length > 32)
      return c.json(fail('Invalid username'), 400)
    // The bundled client reuses one `defaultAnonUsername` per browser profile
    // (localStorage), so two tabs on the same PC request the identical
    // `GUEST-xxx` name. The client already handles a `newname` field on
    // anonymousJoin success (skipping the "used before" warning for `guest-`
    // names, and `/users/me` reports the stored name afterwards). To let the
    // second tab join locally without breaking winner-by-name result matching
    // (which fails closed on duplicate usernames), auto-rename only `guest-`
    // collisions to a free suffixed name; other collisions still fail closed
    // with a clear message (now also in singular `error` form).
    let finalName = name
    let renamed = false
    if (byName(finalName)) {
      if (!/^guest-/i.test(finalName)) return c.json(fail('Username already in use'), 409)
      let ok = false
      for (let i = 2; i <= 1000; i++) {
        const candidate = `${finalName}_${i}`
        if (candidate.length > 32) break
        if (!byName(candidate)) {
          finalName = candidate
          renamed = true
          ok = true
          break
        }
      }
      if (!ok) return c.json(fail('Username already in use'), 409)
    }
    const user: MockUser = {
      // NetCodec player identifiers use 12-byte hexadecimal user IDs.
      id: Buffer.from(crypto.getRandomValues(new Uint8Array(12))).toString('hex'),
      username: finalName,
      role: 'anon',
      token: crypto.randomUUID(),
    }
    users.push(user)
    return c.json({
      success: true,
      token: user.token,
      userid: user.id,
      ...(renamed ? { newname: finalName } : {}),
    })
  })
  app.get('/users/me', (c) => {
    const user = authorized(c.req.header('authorization'))
    if (!user) return c.json(fail('Invalid token'), 401)
    const zen = user.role === 'user' ? solo?.zen(user.id) : undefined
    const sprint = user.role === 'user' ? solo?.best(user.id, '40l') : undefined
    const blitz = user.role === 'user' ? solo?.best(user.id, 'blitz') : undefined
    return c.json({
      success: true,
      // Snapshot client startup consumes these fields in addition to the bot-docs identity.
      // These are neutral local fixtures, not a claim of a complete upstream schema.
      user: {
        id: user.id,
        _id: user.id,
        username: user.username,
        role: user.role,
        xp: 0,
        country: null,
        supporter: false,
        warnings: [],
        thanked: false,
        bannedstatus: 'ok',
        banlist: [],
        ...(zen && { zen }),
        records: {
          ...(sprint && { '40l': recordView(sprint, user) }),
          ...(blitz && { blitz: recordView(blitz, user) }),
        },
        zenith: {
          floor:
            options.experimentalZenithStandardMods === true
              ? 8
              : options.experimentalZenithGravity === true
                ? 4
                : options.experimentalZenithNohold === true
                  ? 2
                  : 0,
          mod_distance: {},
        },
        league: {
          tr: -1,
          rank: 'z',
          bestrank: 'z',
          gamesplayed: 0,
          gameswon: 0,
          standing: -1,
          glicko: 0,
          rd: 0,
        },
      },
    })
  })
  // Snapshot welcome screen branches on a top-level exists boolean for usernames.
  // This only reflects the local in-memory fixtures, not upstream account availability.
  app.get('/users/:user/exists', (c) =>
    c.json({
      success: true,
      exists: users.some((u) => u.username.toLowerCase() === c.req.param('user').toLowerCase()),
    }),
  )
  // TETRA CHANNEL player lists are paged as /api/users/by/<sort>/<scope> in the
  // snapshot (loadUserList iterates s.users). Empty fixtures render NO PLAYERS
  // instead of an error popup. No live data.
  app.get('/users/by/:sort/:scope', (c) => c.json({ success: true, users: [] }))
  // Channel's /users/:user returns data directly, not data.user.
  app.get('/users/:user', (c) => {
    const user = byName(c.req.param('user'))
    if (!user) return c.json({ success: false, error: { message: 'User not found' } }, 404)
    const data = publicUser(user)
    return c.json({
      success: true,
      data,
      // The game client's player card (opened by clicking a player in a room
      // or on a results screen) reads `user`, not `data`, and dereferences
      // these fields without checking them.
      user: {
        ...data,
        ts: null,
        friendCount: 0,
        friendedYou: false,
        badstanding: false,
        records: {},
        league: { tr: -1, rank: 'z', bestrank: 'z', gamesplayed: 0, gameswon: 0, standing: -1 },
      },
    })
  })
  app.get('/users/:user/summaries/:mode', (c) => {
    if (!byName(c.req.param('user')))
      return c.json({ success: false, error: { message: 'User not found' } }, 404)
    const mode = c.req.param('mode')
    if (!['40l', 'blitz', 'zenith', 'zenithex'].includes(mode))
      return c.json({ success: false, error: { message: 'Unsupported summary' } }, 404)
    const data = { record: null, rank: -1, rank_local: -1 }
    return c.json({
      success: true,
      data: mode.startsWith('zenith') ? { ...data, best: { record: null, rank: -1 } } : data,
    })
  })
  // TETRA CHANNEL home fixtures evidenced by the bundled snapshot:
  // Fa.loadNews iterates e.news, loadSpecialThanks iterates e.supporters and
  // loadTwitch iterates e.live. Empty arrays render NO NEWS / empty listings
  // instead of ERROR FETCHING NEWS. No live channel data.
  app.get('/tetra/news', (c) => c.json({ success: true, news: [] }))
  app.get('/tetra/specialthanks', (c) => c.json({ success: true, supporters: [] }))
  app.get('/tetra/twitch', (c) => c.json({ success: true, live: [] }))
  // Solo and channel lists evidenced by the snapshot: loadRecords filters
  // (await xn.get("/api/records/me")).records and reads .records from
  // friends/leaderboard responses, while loadAchievements maps s.achievements
  // and formats s.ar. Personal records are local to this server.
  app.get('/records/me', (c) => {
    const user = authorized(c.req.header('authorization'))
    if (!user) return c.json({ success: false, errors: [{ msg: 'Invalid token' }] }, 401)
    const records = user.role === 'user' ? (solo?.recent(user.id) ?? []) : []
    return c.json({ success: true, records: records.map((record) => recordView(record, user)) })
  })
  app.get('/records/leaderboard/:scope', (c) => c.json({ success: true, records: [] }))
  app.get('/records/friends/:mode', (c) => c.json({ success: true, records: [] }))
  app.get('/achievements/me', (c) => {
    if (!authorized(c.req.header('authorization')))
      return c.json({ success: false, errors: [{ msg: 'Invalid token' }] }, 401)
    return c.json({ success: true, achievements: [], ar: 0 })
  })
  app.get('/general/stats', (c) =>
    c.json({
      success: true,
      data: {
        usercount: users.length,
        usercount_delta: 0,
        anoncount: users.filter((u) => u.role === 'anon').length,
        totalaccounts: users.length,
        rankedcount: 0,
        recordcount: 0,
        gamesplayed: 0,
        gamesplayed_delta: 0,
        gamesfinished: 0,
        gametime: 0,
        inputs: 0,
        piecesplaced: 0,
      },
    }),
  )
  app.notFound((c) =>
    c.json({ success: false, error: { message: 'Mock endpoint not implemented' } }, 404),
  )
  return Object.assign(app, {
    findUserByToken,
  })
}
