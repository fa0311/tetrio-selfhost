import { expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Packr } from 'msgpackr'
import { createApi, type MockUser } from '@tetrio-selfhost/compatible-api/api'
import { openDatabase } from './database'

const player: MockUser = { id: 'player', username: 'player', role: 'user', token: 'player-token' }
const other: MockUser = { id: 'other', username: 'other', role: 'user', token: 'other-token' }

test('ZEN progress, personal bests, and private replays survive reopening SQLite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tetrio-solo-'))
  const path = join(dir, 'selfhost.sqlite')
  const open = (users: MockUser[]) => {
    const db = openDatabase(path)
    const app = createApi({ ribbonEndpoint: '/ribbon/local', users, soloStore: db.solo })
    return { db, app }
  }
  const auth = (token: string) => ({ authorization: `Bearer ${token}` })
  const zen = {
    map: '_'.repeat(400) + '?z,i?t',
    level: 12,
    progress: 0.5,
    score: 4200,
    b2b: 4,
    cycle: 2,
  }
  const replay = {
    frames: 7200,
    options: { version: 19 },
    events: [{ frame: 7199, type: 'end', data: { reason: 'clear' } }],
    results: {
      stats: { finaltime: 120000, score: 762, lines: 40, level: 4, piecesplaced: 42, inputs: 150 },
      aggregatestats: { pps: 1.5 },
    },
  }

  try {
    const initial = open([player, other])
    let replayId: string
    try {
      const post = (route: string, value: unknown) =>
        initial.app.request(route, {
          method: 'POST',
          headers: {
            ...auth(player.token),
            'content-type': 'application/vnd.osk.theorypack',
            accept: 'application/json',
          },
          body: new Uint8Array(new Packr().pack(value)),
        })
      expect((await post('/games/zen', zen)).status).toBe(200)
      expect((await post('/games/zen', { ...zen, cycle: 1, score: 9999 })).status).toBe(200)
      expect((await post('/games/zen', { ...zen, level: 'invalid' })).status).toBe(400)
      expect((await post('/games/submit', { type: '40l', replay })).status).toBe(200)
      const blitz = await post('/games/submit', { type: 'blitz', replay })
      expect(blitz.status).toBe(200)
      const submitted = (await blitz.json()) as { record: { replayid: string } }
      replayId = submitted.record.replayid
      const retry = await post('/games/submit', { type: 'blitz', replay })
      expect(await retry.json()).toMatchObject({ record: { replayid: replayId } })
      const worse = {
        ...replay,
        results: { ...replay.results, stats: { ...replay.results.stats, score: 20 } },
      }
      expect((await post('/games/submit', { type: 'blitz', replay: worse })).status).toBe(200)
    } finally {
      initial.db.close()
    }

    const newToken = 'new-login-token'
    const restarted = open([{ ...player, token: newToken }, other])
    try {
      const get = (route: string, token = newToken) =>
        restarted.app.request(route, { headers: auth(token) })
      const profile = await get('/users/me')
      expect(await profile.json()).toMatchObject({
        user: {
          zen,
          records: {
            '40l': { results: { stats: { finaltime: 120000 } } },
            blitz: { replayid: replayId, results: { stats: { score: 762 } } },
          },
        },
      })
      const history = (await (await get('/records/me')).json()) as { records: unknown[] }
      expect(history.records).toHaveLength(3)
      expect(await (await get(`/games/${replayId}`)).json()).toMatchObject({ game: { replay } })
      expect((await get(`/games/${replayId}`, other.token)).status).toBe(404)
      expect(await (await get('/records/me', other.token)).json()).toEqual({
        success: true,
        records: [],
      })
      expect((await get('/users/me', player.token)).status).toBe(401)
    } finally {
      restarted.db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
