import { describe, expect, test } from 'bun:test'
import { buildMockMatch, type MockMatchParameters } from '@tetrio-selfhost/compatible-api/match'

const parameters = (): MockMatchParameters => ({
  seed: 12345,
  players: [
    { userid: '000000000000000000000001', username: 'Alice', gameid: 0 },
    { userid: '000000000000000000000002', username: 'Bob', gameid: 8191 },
  ],
})

const defaultPresetOptions = {
  stock: 0,
  bagtype: '7-bag',
  spinbonuses: 'all-mini+',
  allow180: true,
  kickset: 'SRS+',
  allow_harddrop: true,
  display_next: true,
  display_hold: true,
  nextcount: 5,
  display_shadow: true,
  are: 0,
  lineclear_are: 0,
  room_handling: false,
  room_handling_arr: 2,
  room_handling_das: 10,
  room_handling_sdf: 6,
  g: 0.02,
  gincrease: 0.0025,
  gmargin: 3600,
  garbagemultiplier: 1,
  garbageblocking: 'combo blocking',
  garbagemargin: 10800,
  garbagecapmargin: 0,
  garbageincrease: 0.008,
  locktime: 30,
  garbagespeed: 20,
  garbagecap: 8,
  garbagecapincrease: 0,
  garbagecapmax: 40,
  manual_allowed: false,
  b2bchaining: false,
  combotable: 'multiplier',
  clutch: true,
  passthrough: 'zero',
  nolockout: true,
  boardwidth: 10,
  boardheight: 20,
  allclears: true,
  usebombs: false,
  openerphase: 14,
  b2bcharging: true,
  allclear_garbage: 5,
  allclear_b2b: 1,
  roundmode: 'down',
  garbagespecialbonus: true,
  fullinterval: 60,
  fulloffset: 60,
}

describe('experimental mock match setup', () => {
  test('builds the observed ready and start data with a shared seed', () => {
    expect(buildMockMatch(parameters())).toEqual({
      ready: {
        isNew: true,
        players: [
          {
            alive: true,
            userid: '000000000000000000000001',
            gameid: 0,
            naturalorder: 0,
            options: {
              version: 19,
              gameid: 0,
              username: 'Alice',
              seed: 12345,
              ...defaultPresetOptions,
            },
          },
          {
            alive: true,
            userid: '000000000000000000000002',
            gameid: 8191,
            naturalorder: 1,
            options: {
              version: 19,
              gameid: 8191,
              username: 'Bob',
              seed: 12345,
              ...defaultPresetOptions,
            },
          },
        ],
      },
      start: null,
    })
  })

  test('custom games follow the DEFAULT preset, including 180 rotation', () => {
    const [player] = buildMockMatch(parameters()).ready.players
    expect(player!.options.allow180).toBe(true)
    expect(player!.options.spinbonuses).toBe('all-mini+')
    expect(player!.options.kickset).toBe('SRS+')
  })

  test('gameOptions overrides merge over the preset; unknown keys are rejected', () => {
    const [player] = buildMockMatch({
      ...parameters(),
      gameOptions: { allow180: false, nextcount: 1 },
    }).ready.players
    expect(player!.options.allow180).toBe(false)
    expect(player!.options.nextcount).toBe(1)
    expect(player!.options.spinbonuses).toBe('all-mini+')
    // Identity fields cannot be overridden through gameOptions.
    expect(() =>
      buildMockMatch({
        ...parameters(),
        gameOptions: { version: 18 } as unknown as { allow180: boolean },
      }),
    ).toThrow()
    expect(() => buildMockMatch({ ...parameters(), gameOptions: [] as never })).toThrow()
  })

  test('accepts an explicit engine version and rejects invalid versions', () => {
    expect(
      buildMockMatch({ ...parameters(), gameVersion: 18 }).ready.players.map(
        (p) => p.options.version,
      ),
    ).toEqual([18, 18])
    for (const gameVersion of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => buildMockMatch({ ...parameters(), gameVersion })).toThrow()
    }
  })

  test('rejects a player count that cannot fit in 13 bits', () => {
    expect(() => buildMockMatch({ ...parameters(), players: Array(8192) })).toThrow(/8191/)
  })

  test('does not mutate input or share output objects across calls', () => {
    const input = parameters()
    const before = structuredClone(input)
    const first = buildMockMatch(input)
    first.ready.players[0]!.options.username = 'changed'
    expect(input).toEqual(before)
    expect(buildMockMatch(input).ready.players[0]!.options.username).toBe('Alice')
  })

  test('rejects invalid and duplicate identities and game ids', () => {
    for (const userid of ['', 'not-hex-0000000000000000', '00000000000000000000000']) {
      const input = parameters()
      input.players = [{ ...input.players[0]!, userid }]
      expect(() => buildMockMatch(input)).toThrow()
    }
    for (const gameid of [-1, 8192, 1.5, NaN, Infinity]) {
      const input = parameters()
      input.players = [{ ...input.players[0]!, gameid }]
      expect(() => buildMockMatch(input)).toThrow()
    }
    const duplicate = parameters()
    duplicate.players = [duplicate.players[0]!, { ...duplicate.players[1]!, gameid: 0 }]
    expect(() => buildMockMatch(duplicate)).toThrow()
    duplicate.players = [
      { ...duplicate.players[0]!, userid: 'abcdef000000000000000001' },
      { ...duplicate.players[1]!, userid: 'ABCDEF000000000000000001', gameid: 1 },
    ]
    expect(() => buildMockMatch(duplicate)).toThrow()
  })

  test('rejects invalid seeds, names, empty and sparse player lists', () => {
    for (const seed of [-1, 0x80000000, 1.1, NaN, Infinity]) {
      expect(() => buildMockMatch({ ...parameters(), seed })).toThrow()
    }
    expect(() => buildMockMatch({ ...parameters(), players: [] })).toThrow()
    expect(() => buildMockMatch({ ...parameters(), players: Array(1) })).toThrow()
    expect(() =>
      buildMockMatch({
        ...parameters(),
        players: [{ ...parameters().players[0]!, username: ' ' }],
      }),
    ).toThrow()
  })
})
