import { describe, expect, test } from 'bun:test'
import {
  RIVAL_BOT_USERID,
  RIVAL_BOT_USERNAME,
  RIVAL_LIVE_MATCH,
  buildRivalTowerOptions,
  buildScoreboardRow,
  rewriteExt10GameId,
  rewriteRivalSnapshot,
  rivalAltitudeAt,
  rivalBaseline,
  rivalRankAt,
  scheduleRivalStream,
} from '@tetrio-selfhost/compatible-api/qp-rival'

const VALID = { gameid: 7, username: 'Guest-1', seed: 123456 }

function parseGameId(body: Uint8Array): number | undefined {
  const tag = body[0]
  let typeOffset: number | undefined
  if (tag === 0xc7) typeOffset = 2
  else if (tag === 0xc8) typeOffset = 3
  else if (tag === 0xc9) typeOffset = 5
  else if (tag !== undefined && tag >= 0xd4 && tag <= 0xd8) typeOffset = 1
  else return undefined
  if (body[typeOffset] !== 10) return undefined
  if (body.length < typeOffset + 3) return undefined
  return ((body[typeOffset + 1]! << 5) | (body[typeOffset + 2]! >>> 3)) & 0x1fff
}

describe('virtual rival tower options (qp-rival)', () => {
  test('builds official-shaped tower options with identity stamped', () => {
    const options = buildRivalTowerOptions(VALID)
    expect(options).toMatchObject({
      version: 19,
      gameid: 7,
      username: 'Guest-1',
      seed: 123456,
      seed_random: false,
      zenith: true,
      zenith_mods: [],
      song: 'none',
      spinbonuses: 'all-mini+',
      kickset: 'SRS+',
      allow180: true,
      hasgarbage: true,
      display_username: true,
      bagtype: 'zenith',
      slot_counter1: 'stopwatch',
      slot_counter2: 'attack',
      slot_counter3: 'pieces',
      slot_counter4: 'kills',
      slot_bar1: 'impending',
      mission_type: 'mission_versus',
      countdown: false,
    })
    for (const key of ['display_zen', 'zenlevels', 'usezenconfig', 'infinite_stock']) {
      expect(key in options).toBe(false)
    }
    expect('display_hold' in options).toBe(false)
    expect('handling' in options).toBe(false)
  })

  test('mod flags map to client booleans with input-order zenith_mods', () => {
    const options = buildRivalTowerOptions({
      ...VALID,
      mods: ['gravity', 'nohold'],
      flags: { messy: true },
    })
    expect(options.zenith_mods).toEqual(['gravity', 'nohold'])
    expect(options.display_hold).toBe(false)
    expect(options.zenith_gravity).toBe(true)
    expect(options.zenith_messy).toBe(true)
    expect('zenith_volatile' in options).toBe(false)
  })

  test('rejects invalid inputs fail-closed', () => {
    expect(() => buildRivalTowerOptions(null as never)).toThrow(TypeError)
    expect(() => buildRivalTowerOptions({ ...VALID, gameid: -1 })).toThrow(RangeError)
    expect(() => buildRivalTowerOptions({ ...VALID, gameid: 8192 })).toThrow(RangeError)
    expect(() => buildRivalTowerOptions({ ...VALID, username: '  ' })).toThrow(TypeError)
    expect(() => buildRivalTowerOptions({ ...VALID, seed: -1 })).toThrow(RangeError)
    expect(() => buildRivalTowerOptions({ ...VALID, seed: 0x80000000 })).toThrow(RangeError)
  })

  test('fresh arrays per call: mutation never leaks across builds', () => {
    const first = buildRivalTowerOptions({ ...VALID, mods: ['nohold'] })
    ;(first.zenith_mods as string[]).push('mutated')
    const second = buildRivalTowerOptions({ ...VALID, mods: ['nohold'] })
    expect(second.zenith_mods).toEqual(['nohold'])
  })
})

describe('virtual rival replay rewrite (qp-rival)', () => {
  test('snapshot is stamped with the runtime gameid and bot identity', () => {
    const snapshot = rewriteRivalSnapshot(42)
    expect(snapshot.frame).toBe(RIVAL_LIVE_MATCH.snapshot.frame)
    const game = snapshot.game as any
    expect(game.gameid).toBe(42)
    expect(game.setoptions.gameid).toBe(42)
    expect(game.setoptions.username).toBe(RIVAL_BOT_USERNAME)
    expect(game.targets).toEqual([])
    expect(game.enemies).toEqual([])
    expect(game.killer).toBeNull()
    // Fixture untouched: rewriting again yields detached objects.
    const again = rewriteRivalSnapshot(43)
    expect((again.game as any).gameid).toBe(43)
    expect((snapshot.game as any).gameid).toBe(42)
  })

  test('rewriteExt10GameId round-trips a recorded live body', () => {
    const first = RIVAL_LIVE_MATCH.frames[0]
    expect(first).toBeDefined()
    const original = Buffer.from(first!.b64, 'base64')
    // Recorded bodies carry a non-bot gameid.
    const before = parseGameId(original)
    expect(before).toBeDefined()
    expect(before).not.toBe(42)
    const rewritten = rewriteExt10GameId(original, 42)
    expect(parseGameId(rewritten)).toBe(42)
    // Only the gameid bits change.
    expect(rewritten.length).toBe(original.length)
    // Invalid inputs throw; non-ext10 passes through untouched.
    expect(() => rewriteExt10GameId(original, -1)).toThrow(RangeError)
    expect(() => rewriteExt10GameId('x' as never, 1)).toThrow(TypeError)
    const plain = new Uint8Array([1, 2, 3])
    expect(rewriteExt10GameId(plain, 5)).toBe(plain)
  })

  test('recorded match looks like a minute of play ending in a natural topout', () => {
    expect(RIVAL_LIVE_MATCH.frames.length).toBeGreaterThan(10)
    expect(RIVAL_LIVE_MATCH.seed).toBeGreaterThanOrEqual(0)
    expect(RIVAL_LIVE_MATCH.seed).toBeLessThanOrEqual(0x7fffffff)
    const totalMs = RIVAL_LIVE_MATCH.frames.reduce((sum, f) => sum + f.delayMs, 0)
    expect(totalMs).toBeGreaterThan(20000)
  })
})

describe('virtual rival stream (qp-rival)', () => {
  test('streams snapshot then live frames in order; stops when not live', async () => {
    const seen: Array<{ kind: string; gameid?: number; len?: number }> = []
    let live = true
    scheduleRivalStream(
      9,
      {
        sendSnapshot: (data) => {
          seen.push({ kind: 'snapshot', gameid: (data.data as any).game.gameid })
          return true
        },
        sendLiveFrame: (body) => {
          seen.push({ kind: 'live', len: body.length })
          if (seen.filter((s) => s.kind === 'live').length >= 3) live = false
          return true
        },
        isLive: () => live,
      },
      0,
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(seen[0]).toMatchObject({ kind: 'snapshot', gameid: 9 })
    expect(seen.filter((s) => s.kind === 'live').length).toBe(3)
    // Stopped early: no defeat packet follows a stopped stream.
    const count = seen.length
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(seen.length).toBe(count)
  })

  test('send failure stops the stream', async () => {
    const seen: string[] = []
    scheduleRivalStream(
      9,
      {
        sendSnapshot: () => {
          seen.push('snapshot')
          return true
        },
        sendLiveFrame: () => {
          seen.push('live')
          return false
        },
        isLive: () => true,
      },
      0,
    )
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(seen).toEqual(['snapshot', 'live'])
  })

  test('invalid scheduler inputs throw before any send', () => {
    const callbacks = {
      sendSnapshot: () => true,
      sendLiveFrame: () => true,
      isLive: () => true,
    }
    expect(() => scheduleRivalStream(-1, callbacks)).toThrow(RangeError)
    expect(() => scheduleRivalStream(1, null as never)).toThrow(TypeError)
    expect(() => scheduleRivalStream(1, { ...callbacks, sendSnapshot: 1 as never })).toThrow(
      TypeError,
    )
    expect(RIVAL_BOT_USERID).toMatch(/^[0-9a-f]{24}$/i)
    expect(RIVAL_BOT_USERNAME.length).toBeGreaterThan(0)
  })
})

describe('virtual rival scoreboard (qp-rival)', () => {
  test('buildScoreboardRow carries the fields the zenith panel reads', () => {
    const row = buildScoreboardRow('abc', 'Player', 7, 12.5, 3)
    expect(row).toMatchObject({
      id: 'abc',
      username: 'Player',
      gameid: 7,
      allies: [],
      stats: { altitude: 12.5, rank: 3 },
      mods: [],
      shadows: [],
      specCount: 0,
      friend: false,
    })
    expect(row.stats.btb).toBe(0)
    expect(() => buildScoreboardRow('', 'x', 0, 0, 1)).toThrow(TypeError)
    expect(() => buildScoreboardRow('x', '', 0, 0, 1)).toThrow(TypeError)
    expect(() => buildScoreboardRow('x', 'y', -1, 0, 1)).toThrow(TypeError)
    expect(() => buildScoreboardRow('x', 'y', 0, 0, -1)).toThrow(TypeError)
    expect(() => buildScoreboardRow('x', 'y', 0, -1, 1)).toThrow(TypeError)
  })

  test('rival baseline comes from the recorded snapshot, not invented', () => {
    const base = rivalBaseline()
    expect(base.altitude).toBeGreaterThan(0)
    expect(base.rank).toBeGreaterThanOrEqual(1)
    expect(base.altitude).toBe((RIVAL_LIVE_MATCH.snapshot.game as any).stats.zenith.altitude)
  })

  test('altitude track is monotone nondecreasing and covers a minute', () => {
    expect(rivalAltitudeAt(0)).toBeGreaterThanOrEqual(0)
    let prev = -1
    for (const t of [0, 1, 5, 10, 20, 30, 45, 59]) {
      const a = rivalAltitudeAt(t)
      expect(a).toBeGreaterThanOrEqual(prev)
      prev = a
    }
    expect(rivalAltitudeAt(59)).toBeGreaterThan(rivalAltitudeAt(0))
    expect(rivalRankAt(0)).toBe(1)
    expect(rivalRankAt(100)).toBeGreaterThan(1)
    expect(() => rivalAltitudeAt(-1)).toThrow(TypeError)
    expect(() => rivalRankAt(-1)).toThrow(TypeError)
  })
})
