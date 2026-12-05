import { describe, expect, test } from 'bun:test'
import {
  buildMockGameEnd,
  buildMockMultiGameEnd,
  type MockGameEndMultiParameters,
  type MockGameEndParameters,
  type MockGameEndPlayer,
} from '@tetrio-selfhost/compatible-api/result'

const ALICE = '000000000000000000000001'
const BOB = '000000000000000000000002'

const parameters = (loserId = BOB): MockGameEndParameters => ({
  players: [
    { id: ALICE, username: 'Alice' },
    { id: BOB, username: 'Bob' },
  ],
  loserId,
})

describe('experimental mock game.end (two-player self-reported topout)', () => {
  test('reports the surviving player first when the second player topouts', () => {
    const end = buildMockGameEnd(parameters(BOB))
    expect(end.xpPerUser).toBe(0)
    expect(end.leaguedata).toBeNull()
    for (const board of [end.leaderboard, end.scoreboard]) {
      expect(board.map((e) => e.id)).toEqual([ALICE, BOB])
      expect(board.map((e) => e.username)).toEqual(['Alice', 'Bob'])
      expect(board.map((e) => e.alive)).toEqual([true, false])
      expect(board.map((e) => e.active)).toEqual([true, true])
      expect(board.map((e) => e.wins)).toEqual([1, 0])
      expect(board.map((e) => e.lifetime)).toEqual([0, 0])
      for (const entry of board) {
        expect(entry.stats).toEqual({
          kills: 0,
          garbagesent: 0,
          garbagereceived: 0,
          apm: 0,
          pps: 0,
          vsscore: 0,
        })
      }
    }
  })

  test('reports the other winner when the first player topouts', () => {
    const end = buildMockGameEnd(parameters(ALICE))
    expect(end.leaderboard.map((e) => e.id)).toEqual([BOB, ALICE])
    expect(end.scoreboard.map((e) => e.id)).toEqual([BOB, ALICE])
    expect(end.scoreboard.map((e) => e.username)).toEqual(['Bob', 'Alice'])
    expect(end.scoreboard.map((e) => e.alive)).toEqual([true, false])
    expect(end.scoreboard.map((e) => e.wins)).toEqual([1, 0])
  })

  test('matches loser case-insensitively while preserving stored id case', () => {
    const input = parameters(ALICE.toUpperCase())
    const end = buildMockGameEnd(input)
    expect(end.scoreboard[1]!.id).toBe(ALICE)
    expect(end.scoreboard[0]!.id).toBe(BOB)
  })

  test('exposes exactly the offline client shape with placeholder stats', () => {
    const end = buildMockGameEnd(parameters())
    expect(Object.keys(end).sort()).toEqual([
      'leaderboard',
      'leaguedata',
      'scoreboard',
      'xpPerUser',
    ])
    for (const board of [end.leaderboard, end.scoreboard]) {
      expect(board).toHaveLength(2)
      for (const entry of board) {
        expect(Object.keys(entry).sort()).toEqual(
          ['active', 'alive', 'id', 'lifetime', 'stats', 'username', 'wins'].sort(),
        )
        expect(typeof entry.id).toBe('string')
        expect(typeof entry.username).toBe('string')
        expect(typeof entry.active).toBe('boolean')
        expect(typeof entry.alive).toBe('boolean')
        expect(typeof entry.wins).toBe('number')
        expect(typeof entry.lifetime).toBe('number')
        expect(Object.keys(entry.stats).sort()).toEqual(
          ['apm', 'garbagereceived', 'garbagesent', 'kills', 'pps', 'vsscore'].sort(),
        )
        for (const value of Object.values(entry.stats)) expect(value).toBe(0)
      }
    }
    expect(end.xpPerUser).toBe(0)
    expect(end.leaguedata).toBeNull()
  })

  test('rejects invalid player and loser ids', () => {
    for (const bad of [
      '',
      'not-hex-0000000000000000',
      '00000000000000000000000',
      '0000000000000000000000000',
      'zzzzzzzzzzzzzzzzzzzzzzzz',
      123 as unknown as string,
      null as unknown as string,
    ]) {
      const input = parameters()
      input.players = [{ ...input.players[0]!, id: bad as string }, { ...input.players[1]! }]
      expect(() => buildMockGameEnd(input)).toThrow()
    }
    for (const loserId of [
      '',
      'not-hex-0000000000000000',
      '00000000000000000000000',
      42 as unknown as string,
      null as unknown as string,
      '000000000000000000000003',
      'FFFFFFFFFFFFFFFFFFFFFFFF',
    ]) {
      expect(() => buildMockGameEnd({ ...parameters(), loserId: loserId as string })).toThrow()
    }
  })

  test('rejects duplicate ids regardless of case', () => {
    expect(() =>
      buildMockGameEnd({
        players: [
          { id: ALICE, username: 'Alice' },
          { id: ALICE, username: 'Bob' },
        ],
        loserId: ALICE,
      }),
    ).toThrow()
    expect(() =>
      buildMockGameEnd({
        players: [
          { id: 'abcdef000000000000000001', username: 'Alice' },
          { id: 'ABCDEF000000000000000001', username: 'Bob' },
        ],
        loserId: 'abcdef000000000000000001',
      }),
    ).toThrow()
  })

  test('rejects player counts other than exactly two', () => {
    expect(() => buildMockGameEnd({ players: [], loserId: ALICE })).toThrow(/exactly two/)
    expect(() =>
      buildMockGameEnd({ players: [{ id: ALICE, username: 'Alice' }], loserId: ALICE }),
    ).toThrow(/exactly two/)
    expect(() =>
      buildMockGameEnd({
        players: [
          { id: ALICE, username: 'Alice' },
          { id: BOB, username: 'Bob' },
          { id: '000000000000000000000003', username: 'Cara' },
        ],
        loserId: ALICE,
      }),
    ).toThrow(/exactly two/)
    expect(() => buildMockGameEnd({ players: 'nope' as unknown as [], loserId: ALICE })).toThrow()
    expect(() => buildMockGameEnd({ players: Array(2), loserId: ALICE } as never)).toThrow()
  })

  test('rejects invalid usernames and caps length', () => {
    for (const username of ['', '   ', 123 as unknown as string, null as unknown as string]) {
      const input = parameters()
      input.players = [{ ...input.players[0]!, username: username as string }, input.players[1]!]
      expect(() => buildMockGameEnd(input)).toThrow()
    }
    const tooLong = parameters()
    tooLong.players = [{ ...tooLong.players[0]!, username: 'x'.repeat(33) }, tooLong.players[1]!]
    expect(() => buildMockGameEnd(tooLong)).toThrow(/at most 32/)
    const atCap = parameters()
    atCap.players = [{ ...atCap.players[0]!, username: 'x'.repeat(32) }, atCap.players[1]!]
    expect(buildMockGameEnd(atCap).scoreboard[0]!.username).toBe('x'.repeat(32))
  })

  test('leaderboard and scoreboard are detached from each other', () => {
    const end = buildMockGameEnd(parameters())
    expect(end.leaderboard).not.toBe(end.scoreboard)
    expect(end.leaderboard[0]).not.toBe(end.scoreboard[0])
    expect(end.leaderboard[1]).not.toBe(end.scoreboard[1])
    expect(end.leaderboard[0]!.stats).not.toBe(end.scoreboard[0]!.stats)
    end.scoreboard[0]!.username = 'changed'
    end.scoreboard[0]!.stats.kills = 99
    expect(end.leaderboard[0]!.username).toBe('Alice')
    expect(end.leaderboard[0]!.stats.kills).toBe(0)
  })

  test('does not mutate input or share output across calls', () => {
    const input = parameters()
    const before = structuredClone(input)
    const first = buildMockGameEnd(input)
    expect(input).toEqual(before)
    first.leaderboard[0]!.username = 'changed'
    first.scoreboard[1]!.stats.apm = 99
    first.leaderboard.push({
      id: ALICE,
      username: 'extra',
      active: true,
      alive: true,
      wins: 1,
      lifetime: 0,
      stats: { kills: 0, garbagesent: 0, garbagereceived: 0, apm: 0, pps: 0, vsscore: 0 },
    })
    expect(input).toEqual(before)
    const second = buildMockGameEnd(input)
    expect(second.scoreboard[0]!.username).toBe('Alice')
    expect(second.scoreboard[1]!.stats.apm).toBe(0)
    expect(second.leaderboard).toHaveLength(2)
  })

  test('is repeatable with equal but detached payloads', () => {
    const input = parameters()
    const first = buildMockGameEnd(input)
    const second = buildMockGameEnd(input)
    expect(second).toEqual(first)
    expect(second).not.toBe(first)
    expect(second.leaderboard).not.toBe(first.leaderboard)
    expect(second.scoreboard).not.toBe(first.scoreboard)
    expect(second.leaderboard[0]).not.toBe(first.leaderboard[0])
  })
})

const hexId = (n: number): string => n.toString(16).padStart(24, '0')

const makePlayers = (count: number): MockGameEndPlayer[] =>
  Array.from({ length: count }, (_, i) => ({
    id: hexId(i + 1),
    username: `Player${i + 1}`,
  }))

const multiParameters = (
  players: MockGameEndPlayer[],
  ranking: readonly string[],
): MockGameEndMultiParameters => ({ players, ranking })

describe('experimental mock game.end (multi-player server-observed rank order)', () => {
  test('reports three players in ranking order with sole winner first', () => {
    const players = makePlayers(3)
    const ranking = [players[2]!.id, players[0]!.id, players[1]!.id]
    const end = buildMockMultiGameEnd(multiParameters(players, ranking))
    expect(end.xpPerUser).toBe(0)
    expect(end.leaguedata).toBeNull()
    expect(Object.keys(end).sort()).toEqual(
      ['leaderboard', 'leaguedata', 'scoreboard', 'xpPerUser'].sort(),
    )
    for (const board of [end.leaderboard, end.scoreboard]) {
      expect(board.map((e) => e.id)).toEqual(ranking)
      expect(board.map((e) => e.username)).toEqual(['Player3', 'Player1', 'Player2'])
      expect(board.map((e) => e.alive)).toEqual([true, false, false])
      expect(board.map((e) => e.wins)).toEqual([1, 0, 0])
      expect(board.map((e) => e.active)).toEqual([true, true, true])
      expect(board.map((e) => e.lifetime)).toEqual([0, 0, 0])
      for (const entry of board) {
        expect(entry.stats).toEqual({
          kills: 0,
          garbagesent: 0,
          garbagereceived: 0,
          apm: 0,
          pps: 0,
          vsscore: 0,
        })
      }
    }
  })

  test('supports sixteen players in ranking order', () => {
    const players = makePlayers(16)
    const ranking = players.map((p) => p.id).reverse()
    const end = buildMockMultiGameEnd(multiParameters(players, ranking))
    expect(end.leaderboard).toHaveLength(16)
    expect(end.scoreboard).toHaveLength(16)
    expect(end.leaderboard.map((e) => e.id)).toEqual(ranking)
    expect(end.scoreboard.map((e) => e.id)).toEqual(ranking)
    expect(end.scoreboard.map((e) => e.alive)).toEqual([
      true,
      ...Array.from({ length: 15 }, () => false),
    ])
    expect(end.scoreboard.map((e) => e.wins)).toEqual([1, ...Array.from({ length: 15 }, () => 0)])
    expect(end.scoreboard.every((e) => e.active)).toBe(true)
  })

  test('matches ranking case-insensitively while preserving stored id and username case', () => {
    const players: MockGameEndPlayer[] = [
      { id: 'ABCDEF000000000000000001', username: 'Alice' },
      { id: 'abcdef000000000000000002', username: 'Bob' },
      { id: 'AbCdEf000000000000000003', username: 'Cara' },
    ]
    const ranking = [
      players[1]!.id.toUpperCase(),
      players[2]!.id.toLowerCase(),
      players[0]!.id.toLowerCase(),
    ]
    const end = buildMockMultiGameEnd(multiParameters(players, ranking))
    expect(end.scoreboard.map((e) => e.id)).toEqual([
      'abcdef000000000000000002',
      'AbCdEf000000000000000003',
      'ABCDEF000000000000000001',
    ])
    expect(end.scoreboard.map((e) => e.username)).toEqual(['Bob', 'Cara', 'Alice'])
    expect(end.leaderboard.map((e) => e.id)).toEqual(end.scoreboard.map((e) => e.id))
  })

  test('rejects rankings that are not exact winner-first permutations', () => {
    const players = makePlayers(3)
    const [a, b, c] = players.map((p) => p.id)
    // Duplicate id (c missing).
    expect(() => buildMockMultiGameEnd(multiParameters(players, [a!, a!, b!]))).toThrow()
    // Unknown id (valid hex, not a player).
    expect(() => buildMockMultiGameEnd(multiParameters(players, [a!, b!, hexId(99)]))).toThrow()
    // Invalid hex entry.
    expect(() =>
      buildMockMultiGameEnd(multiParameters(players, [a!, b!, 'zzzzzzzzzzzzzzzzzzzzzzzz'])),
    ).toThrow()
    // Non-string entry.
    expect(() =>
      buildMockMultiGameEnd(multiParameters(players, [a!, b!, 42] as unknown as string[])),
    ).toThrow()
    // Too short / too long.
    expect(() => buildMockMultiGameEnd(multiParameters(players, [a!, b!]))).toThrow()
    expect(() => buildMockMultiGameEnd(multiParameters(players, [a!, b!, c!, hexId(4)]))).toThrow()
  })

  test('rejects duplicate player ids regardless of case', () => {
    expect(() =>
      buildMockMultiGameEnd(
        multiParameters(
          [
            { id: hexId(1), username: 'Alice' },
            { id: hexId(1), username: 'Bob' },
            { id: hexId(3), username: 'Cara' },
          ],
          [hexId(1), hexId(1), hexId(3)],
        ),
      ),
    ).toThrow()
    expect(() =>
      buildMockMultiGameEnd(
        multiParameters(
          [
            { id: 'ABCDEF000000000000000001', username: 'Alice' },
            { id: 'abcdef000000000000000001', username: 'Bob' },
            { id: hexId(3), username: 'Cara' },
          ],
          ['ABCDEF000000000000000001', 'abcdef000000000000000001', hexId(3)],
        ),
      ),
    ).toThrow()
  })

  test('rejects invalid player and ranking ids', () => {
    for (const bad of [
      '',
      'not-hex-0000000000000000',
      '00000000000000000000000',
      '0000000000000000000000000',
      'zzzzzzzzzzzzzzzzzzzzzzzz',
    ]) {
      const players = makePlayers(3)
      const tainted = [{ ...players[0]!, id: bad }, players[1]!, players[2]!]
      expect(() =>
        buildMockMultiGameEnd(multiParameters(tainted, [bad, players[1]!.id, players[2]!.id])),
      ).toThrow()
    }
    const players = makePlayers(3)
    for (const bad of ['', 'xyz', 42, null] as unknown as string[]) {
      expect(() =>
        buildMockMultiGameEnd(multiParameters(players, [players[0]!.id, players[1]!.id, bad])),
      ).toThrow()
    }
  })

  test('rejects player counts outside three to sixteen', () => {
    for (const count of [0, 1, 2, 17, 18]) {
      const players = makePlayers(Math.max(count, 0))
      const ranking = players.map((p) => p.id)
      expect(() => buildMockMultiGameEnd(multiParameters(players, ranking))).toThrow()
    }
    expect(() => buildMockMultiGameEnd({ players: 'nope' as unknown as [], ranking: [] })).toThrow()
    expect(() =>
      buildMockMultiGameEnd({ players: makePlayers(3), ranking: 'nope' as unknown as [] }),
    ).toThrow()
  })

  test('rejects sparse players and ranking arrays', () => {
    // biome-ignore lint: intentionally sparse for validation coverage
    expect(() =>
      buildMockMultiGameEnd({
        players: Array(3),
        ranking: [hexId(1), hexId(2), hexId(3)],
      } as never),
    ).toThrow()
    expect(() =>
      buildMockMultiGameEnd({ players: makePlayers(3), ranking: Array(3) } as never),
    ).toThrow()
    const holePlayers = makePlayers(3)
    delete (holePlayers as unknown as Record<number, unknown>)[1]
    expect(() =>
      buildMockMultiGameEnd(multiParameters(holePlayers, [hexId(1), hexId(2), hexId(3)])),
    ).toThrow()
    const holeRanking = [hexId(1), hexId(2), hexId(3)]
    delete (holeRanking as unknown as Record<number, unknown>)[1]
    expect(() => buildMockMultiGameEnd(multiParameters(makePlayers(3), holeRanking))).toThrow()
  })

  test('rejects invalid usernames and caps length at 32 UTF-16 code units', () => {
    for (const username of ['', '   ', 123, null] as unknown as string[]) {
      const players = makePlayers(3)
      const tainted: MockGameEndPlayer[] = [{ ...players[0]!, username }, players[1]!, players[2]!]
      expect(() =>
        buildMockMultiGameEnd(
          multiParameters(tainted, [players[0]!.id, players[1]!.id, players[2]!.id]),
        ),
      ).toThrow()
    }
    const players = makePlayers(3)
    const tooLong: MockGameEndPlayer[] = [
      { ...players[0]!, username: 'x'.repeat(33) },
      players[1]!,
      players[2]!,
    ]
    expect(() =>
      buildMockMultiGameEnd(
        multiParameters(tooLong, [players[0]!.id, players[1]!.id, players[2]!.id]),
      ),
    ).toThrow(/at most 32/)
    const atCap: MockGameEndPlayer[] = [
      { ...players[0]!, username: 'y'.repeat(32) },
      players[1]!,
      players[2]!,
    ]
    const end = buildMockMultiGameEnd(
      multiParameters(atCap, [players[0]!.id, players[1]!.id, players[2]!.id]),
    )
    expect(end.scoreboard.map((e) => e.username)).toContain('y'.repeat(32))
  })

  test('leaderboard and scoreboard are detached from each other and across calls', () => {
    const players = makePlayers(4)
    const ranking = [players[1]!.id, players[0]!.id, players[2]!.id, players[3]!.id]
    const end = buildMockMultiGameEnd(multiParameters(players, ranking))
    expect(end.leaderboard).not.toBe(end.scoreboard)
    for (let i = 0; i < end.leaderboard.length; i++) {
      expect(end.leaderboard[i]).not.toBe(end.scoreboard[i])
      expect(end.leaderboard[i]!.stats).not.toBe(end.scoreboard[i]!.stats)
    }
    end.scoreboard[0]!.username = 'changed'
    end.scoreboard[0]!.stats.kills = 99
    expect(end.leaderboard[0]!.username).toBe('Player2')
    expect(end.leaderboard[0]!.stats.kills).toBe(0)
    const second = buildMockMultiGameEnd(multiParameters(players, ranking))
    expect(second).toEqual({
      leaderboard: end.leaderboard.map((e) =>
        e.id === end.leaderboard[0]!.id ? { ...e, username: 'Player2', stats: { ...e.stats } } : e,
      ),
      scoreboard: second.scoreboard,
      xpPerUser: 0,
      leaguedata: null,
    })
    expect(second.leaderboard).not.toBe(end.leaderboard)
    expect(second.leaderboard[0]).not.toBe(end.leaderboard[0])
    expect(second.scoreboard[1]!.stats.apm).toBe(0)
  })

  test('does not mutate input and later source mutation leaves output intact', () => {
    const players = makePlayers(3)
    const ranking = [players[0]!.id, players[1]!.id, players[2]!.id]
    const input = multiParameters(players, ranking)
    const before = structuredClone({ players: [...input.players], ranking: [...input.ranking] })
    const end = buildMockMultiGameEnd(input)
    expect([...input.players]).toEqual(before.players)
    expect([...input.ranking]).toEqual(before.ranking)
    // Outputs must not alias input entries.
    for (const entry of [...end.leaderboard, ...end.scoreboard]) {
      for (const source of input.players) expect(entry).not.toBe(source)
    }
    players[0]!.username = 'Mutated'
    players[0]!.id = hexId(99)
    ;(ranking as string[])[0] = hexId(99)
    ;(players as MockGameEndPlayer[]).push({ id: hexId(100), username: 'Extra' })
    expect(end.scoreboard.map((e) => e.username)).toEqual(['Player1', 'Player2', 'Player3'])
    expect(end.scoreboard.map((e) => e.id)).toEqual([hexId(1), hexId(2), hexId(3)])
    expect(end.scoreboard).toHaveLength(3)
  })

  test('handles changing getters defensively or rejects', () => {
    const stable = makePlayers(3)
    let reads = 0
    const tricky = {}
    Object.defineProperty(tricky, 'id', {
      enumerable: true,
      get: () => stable[0]!.id,
    })
    Object.defineProperty(tricky, 'username', {
      enumerable: true,
      get: () => (reads++ === 0 ? 'First' : 'Second'),
    })
    const players = [tricky, stable[1]!, stable[2]!] as unknown as MockGameEndPlayer[]
    let end
    try {
      end = buildMockMultiGameEnd(
        multiParameters(players, [stable[0]!.id, stable[1]!.id, stable[2]!.id]),
      )
    } catch {
      return // Rejection is an acceptable defensive outcome.
    }
    // A changing getter must not split the two boards.
    expect(end.leaderboard[0]!.username).toBe(end.scoreboard[0]!.username)
  })

  test('rejects input whose length mutates during validation', () => {
    const stable = makePlayers(3)
    const evilPlayers: MockGameEndPlayer[] = [...stable]
    const evil: Record<string, unknown> = {}
    Object.defineProperty(evil, 'id', {
      enumerable: true,
      get: () => {
        evilPlayers.push({ id: hexId(99), username: 'Extra' })
        return stable[0]!.id
      },
    })
    Object.defineProperty(evil, 'username', {
      enumerable: true,
      get: () => stable[0]!.username,
    })
    evilPlayers[0] = evil as unknown as MockGameEndPlayer
    expect(() =>
      buildMockMultiGameEnd(
        multiParameters(evilPlayers, [stable[0]!.id, stable[1]!.id, stable[2]!.id]),
      ),
    ).toThrow()
  })

  test('leaves the existing two-player builder behavior unchanged', () => {
    const two: MockGameEndParameters = {
      players: [
        { id: hexId(1), username: 'Alice' },
        { id: hexId(2), username: 'Bob' },
      ],
      loserId: hexId(2),
    }
    const end = buildMockGameEnd(two)
    expect(end.leaderboard.map((e) => e.id)).toEqual([hexId(1), hexId(2)])
    expect(end.scoreboard.map((e) => e.alive)).toEqual([true, false])
    expect(end.scoreboard.map((e) => e.wins)).toEqual([1, 0])
    expect(() =>
      buildMockGameEnd({
        players: [...two.players, { id: hexId(3), username: 'Cara' }],
        loserId: hexId(3),
      }),
    ).toThrow(/exactly two/)
  })
})
