import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { pack, Packr, unpack, Unpackr } from 'msgpackr'
import { createApi } from '@tetrio-selfhost/compatible-api/api'

const users = [
  {
    id: 'bot-id',
    username: 'TestBot',
    role: 'bot' as const,
    token: 'local-token',
    password: 'local-password',
  },
  { id: 'user-id', username: 'Player', role: 'user' as const, token: 'other-token' },
]
const create = () =>
  new Hono().route(
    '/api',
    createApi({
      ribbonEndpoint: 'ws://localhost:3000/ribbon',
      users,
      environment: { vx: 'fixture' },
    }),
  )

describe('mock HTTP API', () => {
  test('mounts discovery and environment under /api', async () => {
    const app = create()
    expect(await (await app.request('/api/server/ribbon')).json()).toEqual({
      success: true,
      endpoint: 'ws://localhost:3000/ribbon',
    })
    expect(await (await app.request('/api/server/environment')).json()).toMatchObject({
      success: true,
      vx: 'fixture',
    })
  })
  test('returns empty mock multiplayer menu counts in JSON and theorypack', async () => {
    const app = create()
    const expected = {
      success: true,
      quickplay: { playing: 0, total: 0 },
      royale: { playing: 0, total: 0 },
      roomcount: 0,
    }
    const json = await app.request('/api/rooms/menu')
    expect(json.status).toBe(200)
    expect(await json.json()).toEqual(expected)
    const type = 'application/vnd.osk.theorypack'
    const packed = await app.request('/api/rooms/menu', { headers: { accept: type } })
    expect(packed.status).toBe(200)
    expect(packed.headers.get('content-type')).toBe(type)
    expect(unpack(new Uint8Array(await packed.arrayBuffer()))).toEqual(expected)
  })
  test('provides the bundled client environment and configurable version IDs', async () => {
    const api = createApi({ ribbonEndpoint: 'ws://localhost/ribbon', users })
    const env = (await (await api.request('/server/environment')).json()) as any
    expect(env.signature).toEqual({
      client: { build: { id: '20261113T221312' }, commit: { id: 'e84ebccd2' } },
      serverCycle: 'fdb11cd9b77b',
    })
    expect(env.stats).toEqual({ players: 2, gamesplayed: 0, gametime: 0 })
    expect(env.stats.players.toLocaleString('en-US')).toBe('2')
    const custom = createApi({
      ribbonEndpoint: 'ws://localhost/ribbon',
      clientVersion: { buildId: 'build', commitId: 'commit', serverCycle: 'cycle' },
      environment: { stats: { players: 5, gamesplayed: 6, gametime: 3600 } },
    })
    const type = 'application/vnd.osk.theorypack'
    const response = await custom.request('/server/environment', { headers: { accept: type } })
    const value = unpack(new Uint8Array(await response.arrayBuffer()))
    expect(value.signature).toEqual({
      client: { build: { id: 'build' }, commit: { id: 'commit' } },
      serverCycle: 'cycle',
    })
    expect(value.stats).toEqual({ players: 5, gamesplayed: 6, gametime: 3600 })
  })
  test('negotiates theorypack and shares anonymous identities', async () => {
    const api = createApi({ ribbonEndpoint: 'ws://localhost/ribbon', users })
    const app = new Hono().route('/api', api)
    const type = 'application/vnd.osk.theorypack'
    const response = await app.request('/api/users/anonymousJoin', {
      method: 'POST',
      headers: { 'content-type': type, accept: type },
      body: new Uint8Array(pack({ username: 'Guest' })),
    })
    expect(response.headers.get('content-type')).toBe(type)
    const login = unpack(new Uint8Array(await response.arrayBuffer()))
    expect(login.success).toBe(true)
    expect(login.userid).toMatch(/^[0-9a-f]{24}$/)
    expect(api.findUserByToken(login.token)).toMatchObject({
      id: login.userid,
      username: 'Guest',
      role: 'anon',
    })
    const me = await app.request('/api/users/me', {
      headers: { authorization: `Bearer ${login.token}`, accept: type },
    })
    const anonymousMe = unpack(new Uint8Array(await me.arrayBuffer()))
    expect(anonymousMe.user).toMatchObject({
      id: login.userid,
      _id: login.userid,
      username: 'Guest',
      role: 'anon',
      bannedstatus: 'ok',
      warnings: [],
      zenith: { mod_distance: {} },
      league: { tr: -1 },
    })
    const env = (await (await app.request('/api/server/environment')).json()) as any
    expect(atob(env.vx).length).toBe(16)
    expect(
      (
        await app.request('/api/users/anonymousJoin', {
          method: 'POST',
          body: JSON.stringify({ username: 'Guest' }),
        })
      ).status,
    ).toBe(409)
    // Same-profile second tab reuses the identical `GUEST-xxx` name:
    // auto-rename keeps distinct ids/usernames so winner-by-name results work.
    const guest2 = await app.request('/api/users/anonymousJoin', {
      method: 'POST',
      body: JSON.stringify({ username: 'GUEST-521A_96I' }),
    })
    expect(guest2.status).toBe(200)
    const guest2b = await app.request('/api/users/anonymousJoin', {
      method: 'POST',
      body: JSON.stringify({ username: 'GUEST-521A_96I' }),
    })
    expect(guest2b.status).toBe(200)
    const g2 = (await guest2.json()) as any
    const g2b = (await guest2b.json()) as any
    expect(g2b.newname).toBe('GUEST-521A_96I_2')
    expect(g2b.userid).not.toBe(g2.userid)
  })
  // Public tetrio-tui src/net/api.ts uses Packr/Unpackr and sends these headers
  // even when only fixture credentials and a local server are used.
  test('supports the tetrio-tui theorypack environment and auth request sequence', async () => {
    const app = create()
    const type = 'application/vnd.osk.theorypack'
    const encoder = new Packr()
    const decoder = new Unpackr()
    const headers = { accept: type, 'x-session-id': 'SESS-local' }
    const get = async (path: string, extra: Record<string, string> = {}) => {
      const response = await app.request(path, { headers: { ...headers, ...extra } })
      expect(response.status).toBe(200)
      expect(response.headers.get('content-type')).toBe(type)
      return decoder.unpack(new Uint8Array(await response.arrayBuffer()))
    }
    const env = await get('/api/server/environment')
    expect(env.signature.client.commit.id).toBe('e84ebccd2')
    const auth = await app.request('/api/users/authenticate', {
      method: 'POST',
      headers: { ...headers, 'content-type': type },
      body: new Uint8Array(
        encoder.pack({ username: 'testbot', password: 'local-password', totp: '' }),
      ),
    })
    expect(auth.status).toBe(200)
    const login = decoder.unpack(new Uint8Array(await auth.arrayBuffer()))
    expect(login).toEqual({ success: true, token: 'local-token', userid: 'bot-id' })
    const bearer = { authorization: `Bearer ${login.token}` }
    const me = await get('/api/users/me', { ...bearer, 'x-connection-id': 'local-fixture' })
    expect(me.user).toMatchObject({
      id: 'bot-id',
      _id: 'bot-id',
      username: 'TestBot',
      role: 'bot',
      warnings: [],
      bannedstatus: 'ok',
      zenith: { floor: 0, mod_distance: {} },
      league: { tr: -1, gamesplayed: 0, gameswon: 0, standing: -1 },
    })
    expect(me.user.token).toBeUndefined()
    expect(me.user.password).toBeUndefined()
    const jsonMe = await app.request('/api/users/me', { headers: bearer })
    expect(me).toEqual(await jsonMe.json())
    expect((await get('/api/server/ribbon', bearer)).endpoint).toBe('ws://localhost:3000/ribbon')
    expect((await get('/api/rooms/', bearer)).rooms).toEqual([])
  })
  test('logs in a configured bot and resolves its bearer token', async () => {
    const app = create()
    const login = await app.request('/api/users/authenticate', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username: 'testbot', password: 'local-password' }),
    })
    expect(await login.json()).toEqual({ success: true, token: 'local-token', userid: 'bot-id' })
    const me = await app.request('/api/users/me', {
      headers: { authorization: 'Bearer local-token' },
    })
    const result = (await me.json()) as any
    expect(result).toMatchObject({
      success: true,
      user: {
        id: 'bot-id',
        _id: 'bot-id',
        username: 'TestBot',
        role: 'bot',
        xp: 0,
        country: null,
        supporter: false,
        warnings: [],
        thanked: false,
        bannedstatus: 'ok',
        banlist: [],
        records: {},
        zenith: { floor: 0, mod_distance: {} },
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
    expect(result.user.token).toBeUndefined()
    expect(result.user.password).toBeUndefined()
  })
  test('rejects invalid credentials, malformed JSON and missing tokens', async () => {
    const app = create()
    expect(
      (await app.request('/api/users/authenticate', { method: 'POST', body: '{' })).status,
    ).toBe(400)
    expect(
      (
        await app.request('/api/users/authenticate', {
          method: 'POST',
          body: JSON.stringify({ username: 'Player', password: '' }),
        })
      ).status,
    ).toBe(401)
    expect((await app.request('/api/users/me')).status).toBe(401)
    expect(
      (await app.request('/api/users/me', { headers: { authorization: 'Bearer wrong' } })).status,
    ).toBe(401)
  })
  test('checks local username existence for the welcome screen', async () => {
    const app = create()
    const get = async (name: string) => {
      const response = await app.request(`/api/users/${encodeURIComponent(name)}/exists`)
      expect(response.status).toBe(200)
      return response.json()
    }
    expect(await get('testBOT')).toEqual({ success: true, exists: true })
    expect(await get('localguest')).toEqual({ success: true, exists: false })
    expect(await get('bot-id')).toEqual({ success: true, exists: false })
    const type = 'application/vnd.osk.theorypack'
    const packed = await app.request('/api/users/PLAYER/exists', { headers: { accept: type } })
    expect(packed.status).toBe(200)
    expect(packed.headers.get('content-type')).toBe(type)
    expect(unpack(new Uint8Array(await packed.arrayBuffer()))).toEqual({
      success: true,
      exists: true,
    })
    await app.request('/api/users/anonymousJoin', {
      method: 'POST',
      body: JSON.stringify({ username: 'localguest' }),
    })
    expect(await get('LOCALGUEST')).toEqual({ success: true, exists: true })
  })
  test('exposes minimal Channel user, summary, and statistics shapes', async () => {
    const app = create()
    const result = (await (await app.request('/api/users/TESTBOT')).json()) as any
    expect(result.data).toMatchObject({
      _id: 'bot-id',
      username: 'TestBot',
      role: 'bot',
      badges: [],
      country: null,
    })
    expect(result.data.token).toBeUndefined()
    expect(result.data.password).toBeUndefined()
    expect(
      ((await (await app.request('/api/users/bot-id/summaries/40l')).json()) as any).data,
    ).toEqual({ record: null, rank: -1, rank_local: -1 })
    expect(((await (await app.request('/api/general/stats')).json()) as any).data.usercount).toBe(2)
    expect((await app.request('/api/users/missing')).status).toBe(404)
    expect((await app.request('/api/users/bot-id/summaries/league')).status).toBe(404)
    expect((await app.request('/api/not-implemented')).status).toBe(404)
  })
  test('exposes empty TETRA CHANNEL home fixtures from the offline snapshot', async () => {
    const app = create()
    // Snapshot Fa.loadNews iterates e.news, loadSpecialThanks iterates
    // e.supporters and loadTwitch iterates e.live.
    const news = (await (await app.request('/api/tetra/news')).json()) as any
    expect(news).toEqual({ success: true, news: [] })
    expect(Array.isArray(news.news)).toBe(true)
    const thanks = (await (await app.request('/api/tetra/specialthanks')).json()) as any
    expect(thanks).toEqual({ success: true, supporters: [] })
    const twitch = (await (await app.request('/api/tetra/twitch')).json()) as any
    expect(twitch).toEqual({ success: true, live: [] })
    const type = 'application/vnd.osk.theorypack'
    const packed = await app.request('/api/tetra/news', { headers: { accept: type } })
    expect(packed.headers.get('content-type')).toBe(type)
    expect(unpack(new Uint8Array(await packed.arrayBuffer()))).toEqual({
      success: true,
      news: [],
    })
  })
  test('exposes empty snapshot records, achievements and player lists', async () => {
    const app = create()
    const bearer = { authorization: 'Bearer local-token' }
    // Snapshot loadRecords filters .records and loadAchievements maps
    // s.achievements while formatting s.ar.
    const me = (await (await app.request('/api/records/me', { headers: bearer })).json()) as any
    expect(me).toEqual({ success: true, records: [] })
    expect(me.records.filter((e: unknown) => e)).toEqual([])
    const board = (await (await app.request('/api/records/leaderboard/40l_any')).json()) as any
    expect(board).toEqual({ success: true, records: [] })
    const friends = (await (await app.request('/api/records/friends/40l')).json()) as any
    expect(friends).toEqual({ success: true, records: [] })
    const achievements = (await (
      await app.request('/api/achievements/me', { headers: bearer })
    ).json()) as any
    expect(achievements).toEqual({ success: true, achievements: [], ar: 0 })
    expect(achievements.achievements.map((e: unknown) => e)).toEqual([])
    expect(achievements.ar.toLocaleString('en-US')).toBe('0')
    // Snapshot loadUserList iterates s.users.
    const players = (await (await app.request('/api/users/by/xp/global')).json()) as any
    expect(players).toEqual({ success: true, users: [] })
    const type = 'application/vnd.osk.theorypack'
    const packed = await app.request('/api/users/by/xp/global', {
      headers: { accept: type },
    })
    expect(unpack(new Uint8Array(await packed.arrayBuffer()))).toEqual({
      success: true,
      users: [],
    })
    expect((await app.request('/api/records/me')).status).toBe(401)
    expect((await app.request('/api/achievements/me')).status).toBe(401)
  })
  describe('auth body bounds', () => {
    const MAX_BODY_BYTES = 64 * 1024
    const MAX_BODY_CHUNKS = 65536
    const tooLargeShape = {
      success: false,
      error: { msg: 'Request body too large' },
      errors: [{ msg: 'Request body too large' }],
    }
    const postStream = (
      app: ReturnType<typeof create>,
      path: string,
      headers: Record<string, string>,
      chunks: Uint8Array[],
      hooks?: { onCancel?: () => void },
    ) => {
      let pulls = 0
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (pulls < chunks.length) controller.enqueue(chunks[pulls++])
          else controller.close()
        },
        cancel() {
          hooks?.onCancel?.()
        },
      })
      const request = new Request(`http://localhost${path}`, {
        method: 'POST',
        headers,
        body: stream,
        duplex: 'half',
      } as unknown as RequestInit)
      return app.request(request)
    }
    const splitBytes = (bytes: Uint8Array, parts: number): Uint8Array[] => {
      const out: Uint8Array[] = []
      const size = Math.ceil(bytes.length / parts)
      for (let i = 0; i < bytes.length; i += size) out.push(bytes.slice(i, i + size))
      return out
    }
    test('rejects aborted streams even when reads resolve with valid data or done', async () => {
      for (const path of ['anonymousJoin', 'authenticate'] as const) {
        for (const abortOn of ['data', 'done'] as const) {
          const app = create()
          const abort = new AbortController()
          let pulls = 0
          let cancelled = false
          const stream = new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (pulls++ === 0) {
                  if (abortOn === 'data') abort.abort()
                  controller.enqueue(
                    new TextEncoder().encode(
                      JSON.stringify({
                        username: path === 'anonymousJoin' ? 'aborted-guest' : 'testbot',
                        password: 'local-password',
                      }),
                    ),
                  )
                } else {
                  if (abortOn === 'done') abort.abort()
                  controller.close()
                }
              },
              cancel() {
                cancelled = true
                return new Promise(() => {})
              },
            },
            { highWaterMark: 0 },
          )
          const request = new Request(`http://localhost/api/users/${path}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            signal: abort.signal,
            body: stream,
            duplex: 'half',
          } as unknown as RequestInit)
          const response = await app.request(request)
          expect(response.status).toBe(400)
          expect(stream.locked).toBe(false)
          if (abortOn === 'data') expect(cancelled).toBe(true)
          expect(await response.json()).toEqual({
            success: false,
            error: { msg: 'Invalid request body' },
            errors: [{ msg: 'Invalid request body' }],
          })
          expect(
            ((await (await app.request('/api/general/stats')).json()) as any).data.usercount,
          ).toBe(2)
        }
      }
    })
    test('cancels an already aborted body without acquiring a reader', async () => {
      const app = create()
      const abort = new AbortController()
      abort.abort()
      let cancelled = false
      const stream = new ReadableStream<Uint8Array>(
        {
          cancel() {
            cancelled = true
            return Promise.reject(new Error('private cancel error'))
          },
        },
        { highWaterMark: 0 },
      )
      const request = new Request('http://localhost/api/users/anonymousJoin', {
        method: 'POST',
        signal: abort.signal,
        body: stream,
        duplex: 'half',
      } as unknown as RequestInit)
      const response = await app.request(request)
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        success: false,
        error: { msg: 'Invalid request body' },
        errors: [{ msg: 'Invalid request body' }],
      })
      expect(cancelled).toBe(true)
      expect(stream.locked).toBe(false)
      expect(((await (await app.request('/api/general/stats')).json()) as any).data.usercount).toBe(
        2,
      )
    })
    test('rejects over-limit JSON with static 413 and creates no user', async () => {
      const app = create()
      const before = ((await (await app.request('/api/general/stats')).json()) as any).data
        .usercount
      const bigName = 'a'.repeat(MAX_BODY_BYTES)
      const auth = await app.request('/api/users/authenticate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: bigName, password: 'local-password' }),
      })
      expect(auth.status).toBe(413)
      const authJson = (await auth.json()) as unknown
      expect(authJson).toEqual(tooLargeShape)
      expect(JSON.stringify(authJson).length).toBeLessThan(200)
      const join = await app.request('/api/users/anonymousJoin', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: bigName }),
      })
      expect(join.status).toBe(413)
      expect(await join.json()).toEqual(tooLargeShape)
      const after = ((await (await app.request('/api/general/stats')).json()) as any).data.usercount
      expect(after).toBe(before)
      expect(
        await (
          await app.request(`/api/users/${encodeURIComponent(bigName.slice(0, 32))}/exists`)
        ).json(),
      ).toEqual({ success: true, exists: false })
    })
    test('rejects over-limit theorypack with static 413 and creates no user', async () => {
      const app = create()
      const type = 'application/vnd.osk.theorypack'
      const big = new Uint8Array(pack({ username: 'a'.repeat(MAX_BODY_BYTES), password: 'x' }))
      expect(big.byteLength).toBeGreaterThan(MAX_BODY_BYTES)
      const auth = await app.request('/api/users/authenticate', {
        method: 'POST',
        headers: { 'content-type': type, accept: 'application/json' },
        body: big as never,
      })
      expect(auth.status).toBe(413)
      expect(await auth.json()).toEqual(tooLargeShape)
      const joinBig = new Uint8Array(pack({ username: 'b'.repeat(MAX_BODY_BYTES) }))
      expect(joinBig.byteLength).toBeGreaterThan(MAX_BODY_BYTES)
      const join = await app.request('/api/users/anonymousJoin', {
        method: 'POST',
        headers: { 'content-type': type, accept: type },
        body: joinBig as never,
      })
      expect(join.status).toBe(413)
      expect(join.headers.get('content-type')).toBe(type)
      expect(unpack(new Uint8Array(await join.arrayBuffer()))).toEqual(tooLargeShape)
      expect(((await (await app.request('/api/general/stats')).json()) as any).data.usercount).toBe(
        2,
      )
    })
    test('allows exactly max-size bodies through to validation without 413', async () => {
      const app = create()
      const prefix = '{"username":"'
      const suffix = '"}'
      const n = MAX_BODY_BYTES - prefix.length - suffix.length
      const exact = `${prefix}${'a'.repeat(n)}${suffix}`
      expect(new TextEncoder().encode(exact).byteLength).toBe(MAX_BODY_BYTES)
      const join = await app.request('/api/users/anonymousJoin', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: exact,
      })
      expect(join.status).toBe(400)
      expect(await join.json()).toEqual({
        success: false,
        error: { msg: 'Invalid username' },
        errors: [{ msg: 'Invalid username' }],
      })
      const authPrefix = '{"username":"u","password":"'
      const authSuffix = '"}'
      const m = MAX_BODY_BYTES - authPrefix.length - authSuffix.length
      const authExact = `${authPrefix}${'p'.repeat(m)}${authSuffix}`
      expect(new TextEncoder().encode(authExact).byteLength).toBe(MAX_BODY_BYTES)
      const auth = await app.request('/api/users/authenticate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: authExact,
      })
      expect(auth.status).not.toBe(413)
      expect(auth.status).toBe(401)
    })
    test('bounds streamed chunk counts and sizes', async () => {
      const app = create()
      const valid = new TextEncoder().encode(JSON.stringify({ username: 'stream-ok' }))
      // Under limit split across chunks succeeds.
      const under = await postStream(
        app,
        '/api/users/anonymousJoin',
        { 'content-type': 'application/json' },
        splitBytes(valid, 3),
      )
      expect(under.status).toBe(200)
      // Few empty chunks interspersed with data still succeed.
      const empty = new Uint8Array(0)
      const finite = await postStream(
        app,
        '/api/users/anonymousJoin',
        { 'content-type': 'application/json' },
        [empty, valid.slice(0, 5), empty, valid.slice(5)],
      )
      expect(finite.status).toBe(409)
      // Exactly max bytes streamed in parts reaches validation, not 413.
      const prefix = '{"username":"'
      const suffix = '"}'
      const n = MAX_BODY_BYTES - prefix.length - suffix.length
      const exactBytes = new TextEncoder().encode(`${prefix}${'a'.repeat(n)}${suffix}`)
      expect(exactBytes.byteLength).toBe(MAX_BODY_BYTES)
      const exact = await postStream(
        app,
        '/api/users/anonymousJoin',
        { 'content-type': 'application/json' },
        splitBytes(exactBytes, 7),
      )
      expect(exact.status).toBe(400)
      // One byte over fails closed with 413.
      const overBytes = new Uint8Array([...exactBytes, 32])
      expect(overBytes.byteLength).toBe(MAX_BODY_BYTES + 1)
      let overCancelled = false
      const over = await postStream(
        app,
        '/api/users/anonymousJoin',
        { 'content-type': 'application/json' },
        splitBytes(overBytes, 7),
        { onCancel: () => (overCancelled = true) },
      )
      expect(over.status).toBe(413)
      expect(await over.json()).toEqual(tooLargeShape)
      expect(overCancelled).toBe(true)
      // Many empty chunks fail closed with 413 even though bytes stay small.
      const manyEmpty = Array.from({ length: MAX_BODY_CHUNKS + 10 }, () => new Uint8Array(0))
      let emptyCancelled = false
      const many = await postStream(
        app,
        '/api/users/anonymousJoin',
        { 'content-type': 'application/json' },
        manyEmpty,
        { onCancel: () => (emptyCancelled = true) },
      )
      expect(many.status).toBe(413)
      expect(await many.json()).toEqual(tooLargeShape)
      expect(emptyCancelled).toBe(true)
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    test('does not trust content-length and fails closed on unreadable streams', async () => {
      const app = create()
      const big = JSON.stringify({ username: 'a'.repeat(MAX_BODY_BYTES + 100) })
      // Missing content-length still enforces the stream limit.
      const missingStream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(big))
          controller.close()
        },
      })
      const missing = await app.request(
        new Request('http://localhost/api/users/anonymousJoin', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: missingStream,
          duplex: 'half',
        } as unknown as RequestInit),
      )
      expect(missing.headers.get('content-length')).toBeNull()
      expect(missing.status).toBe(413)
      // Lying small content-length does not bypass the stream limit.
      const lyingSmall = await app.request(
        new Request('http://localhost/api/users/anonymousJoin', {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': '10' },
          body: big,
        }),
      )
      expect(lyingSmall.status).toBe(413)
      expect(await lyingSmall.json()).toEqual(tooLargeShape)
      // Lying large content-length fails closed without trusting the body.
      const lyingLarge = await app.request(
        new Request('http://localhost/api/users/anonymousJoin', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'content-length': String(MAX_BODY_BYTES + 1),
          },
          body: JSON.stringify({ username: 'ok-small' }),
        }),
      )
      expect(lyingLarge.status).toBe(413)
      expect(await lyingLarge.json()).toEqual(tooLargeShape)
      // Hostile stream that throws stays a 400 with no user created.
      const hostile = await app.request(
        new Request('http://localhost/api/users/anonymousJoin', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: new ReadableStream<Uint8Array>({
            pull() {
              throw new Error('boom')
            },
          }),
          duplex: 'half',
        } as unknown as RequestInit),
      )
      expect(hostile.status).toBe(400)
      expect(await hostile.json()).toEqual({
        success: false,
        error: { msg: 'Invalid request body' },
        errors: [{ msg: 'Invalid request body' }],
      })
      // Null/empty body stays a 400 with no user created.
      const emptyBody = await app.request('http://localhost/api/users/anonymousJoin', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      })
      expect(emptyBody.status).toBe(400)
      expect(((await (await app.request('/api/general/stats')).json()) as any).data.usercount).toBe(
        2,
      )
    })
    test('accepts exactly the chunk limit and rejects the next chunk', async () => {
      const app = create()
      const valid = new TextEncoder().encode(JSON.stringify({ username: 'chunk-boundary' }))
      const empty = new Uint8Array(0)
      const exact = await postStream(app, '/api/users/anonymousJoin', {}, [
        ...Array(MAX_BODY_CHUNKS - 1).fill(empty),
        valid,
      ])
      expect(exact.status).toBe(200)
      let cancelled = false
      const over = await postStream(
        app,
        '/api/users/anonymousJoin',
        {},
        [...Array(MAX_BODY_CHUNKS).fill(empty), valid],
        { onCancel: () => (cancelled = true) },
      )
      expect(over.status).toBe(413)
      expect(await over.json()).toEqual(tooLargeShape)
      expect(cancelled).toBe(true)
    })
    test('cancels oversized declarations without reading or waiting, even on cancel errors', async () => {
      const app = create()
      for (const mode of ['resolve', 'throw', 'reject', 'hang'] as const) {
        let cancels = 0
        let reads = 0
        const request = new Request('http://localhost/api/users/anonymousJoin', {
          method: 'POST',
          headers: { 'content-length': String(MAX_BODY_BYTES + 1) },
        })
        Object.defineProperty(request, 'body', {
          value: {
            cancel() {
              cancels++
              if (mode === 'throw') throw new Error('cancel secret')
              if (mode === 'reject') return Promise.reject(new Error('cancel secret'))
              if (mode === 'hang') return new Promise(() => {})
              return Promise.resolve()
            },
            getReader() {
              reads++
              throw new Error('must not read')
            },
          },
        })
        const response = await Promise.race([
          app.request(request),
          new Promise<never>((_, reject) =>
            setTimeout(() => reject(new Error('cancel hung')), 500),
          ),
        ])
        expect(response.status).toBe(413)
        expect(await response.json()).toEqual(tooLargeShape)
        expect(cancels).toBe(1)
        expect(reads).toBe(0)
      }
      // Give any unhandled rejection a chance to surface in the test runner.
      await new Promise((resolve) => setTimeout(resolve, 0))
    })
    test('enforces streamed size for malformed declared lengths', async () => {
      const app = create()
      for (const length of ['not-a-number', '65537bytes', 'NaN']) {
        let reads = 0
        let cancels = 0
        const request = new Request('http://localhost/api/users/anonymousJoin', {
          method: 'POST',
          headers: { 'content-length': length },
        })
        Object.defineProperty(request, 'body', {
          value: {
            getReader() {
              return {
                read() {
                  reads++
                  return Promise.resolve({ done: false, value: new Uint8Array(MAX_BODY_BYTES + 1) })
                },
                cancel() {
                  cancels++
                  return Promise.resolve()
                },
                releaseLock() {},
              }
            },
          },
        })
        const response = await app.request(request)
        expect(response.status).toBe(413)
        expect(await response.json()).toEqual(tooLargeShape)
        expect(reads).toBe(1)
        expect(cancels).toBe(1)
      }
    })
    test('rejects truncated theorypack and permits an exact-cap payload to decode', async () => {
      const app = create()
      const headers = {
        'content-type': 'application/vnd.osk.theorypack',
        accept: 'application/json',
      }
      for (const bytes of [new Uint8Array([0xd9]), new Uint8Array([0x81, 0xa1, 0x61])]) {
        const response = await app.request('/api/users/anonymousJoin', {
          method: 'POST',
          headers,
          body: bytes as never,
        })
        expect(response.status).toBe(400)
        expect(await response.json()).toEqual({
          success: false,
          error: { msg: 'Invalid request body' },
          errors: [{ msg: 'Invalid request body' }],
        })
      }
      const exact = new Uint8Array(MAX_BODY_BYTES)
      exact[0] = 0xdb // str32, with a length larger than the remaining bytes
      exact[1] = 0
      exact[2] = 1
      exact[3] = 0
      exact[4] = 0
      expect(exact.byteLength).toBe(65536)
      const response = await app.request('/api/users/anonymousJoin', {
        method: 'POST',
        headers,
        body: exact as never,
      })
      expect(response.status).toBe(400)
      expect(await response.json()).toEqual({
        success: false,
        error: { msg: 'Invalid request body' },
        errors: [{ msg: 'Invalid request body' }],
      })
    })
    test('rejects a real oversized loopback request and accepts a small follow-up', async () => {
      const app = create()
      const server = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: app.fetch })
      try {
        const secret = 'rejected-secret-UNIQUE'
        const prefix = `{"username":"networkguest","secret":"${secret}`
        const suffix = '"}'
        const body =
          prefix + 'x'.repeat(MAX_BODY_BYTES + 1 - prefix.length - suffix.length) + suffix
        expect(new TextEncoder().encode(body).byteLength).toBe(MAX_BODY_BYTES + 1)
        const response = await fetch(`${server.url}api/users/anonymousJoin`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body,
        })
        expect(response.status).toBe(413)
        const text = await response.text()
        expect(JSON.parse(text)).toEqual(tooLargeShape)
        expect(text).not.toContain(secret)
        const exists = await fetch(`${server.url}api/users/networkguest/exists`)
        expect(await exists.json()).toEqual({ success: true, exists: false })
        const follow = await fetch(`${server.url}api/users/anonymousJoin`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ username: 'followup' }),
        })
        expect(follow.status).toBe(200)
        expect(((await follow.json()) as { success: boolean }).success).toBe(true)
      } finally {
        server.stop(true)
      }
    })
    test('keeps valid JSON and theorypack logins unchanged', async () => {
      const app = create()
      const type = 'application/vnd.osk.theorypack'
      const jsonAuth = await app.request('/api/users/authenticate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'testbot', password: 'local-password' }),
      })
      expect(await jsonAuth.json()).toEqual({
        success: true,
        token: 'local-token',
        userid: 'bot-id',
      })
      const packedAuth = await app.request('/api/users/authenticate', {
        method: 'POST',
        headers: { 'content-type': type },
        body: new Uint8Array(pack({ username: 'testbot', password: 'local-password' })) as never,
      })
      expect(unpack(new Uint8Array(await packedAuth.arrayBuffer()))).toEqual({
        success: true,
        token: 'local-token',
        userid: 'bot-id',
      })
      const join = await app.request('/api/users/anonymousJoin', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'still-ok' }),
      })
      expect(join.status).toBe(200)
      // Error shapes stay generic and never echo secrets.
      const bad = await app.request('/api/users/authenticate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'testbot', password: 'wrong-secret-value' }),
      })
      expect(bad.status).toBe(401)
      const badText = JSON.stringify(await bad.json())
      expect(badText).not.toContain('wrong-secret-value')
      expect(badText).not.toContain('local-token')
    })
  })
})
