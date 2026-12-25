import { describe, expect, test } from 'bun:test'
import {
  applyRoomConfigEntries,
  defaultRoomConfig,
  snapshotRoomConfig,
} from '@tetrio-selfhost/compatible-api/room-config'

const entry = (index: string, value: unknown) => ({ index, value })

describe('custom room configuration', () => {
  test('defaults match the client DEFAULT preset with 180 allowed', () => {
    const config = defaultRoomConfig()
    expect(config.game.allow180).toBe(true)
    expect(config.game.spinbonuses).toBe('all-mini+')
    expect(config.game.kickset).toBe('SRS+')
    expect(config.presets).toBe('DEFAULT')
    expect(config.match).toEqual({ gamemode: 'versus', modename: 'VERSUS', ft: 1, wb: 1, gp: 0 })
    const snapshot = snapshotRoomConfig(config)
    expect(snapshot.options.allow180).toBe(true)
    expect(snapshot.options.presets).toBe('DEFAULT')
    expect(snapshot.match.ft).toBe(1)
  })

  test('empty save is accepted as a no-op', () => {
    const before = defaultRoomConfig()
    const after = applyRoomConfigEntries(before, [])
    expect(after).toEqual(before)
    expect(after).not.toBe(before)
    expect(after.game).not.toBe(before.game)
    expect(after.match).not.toBe(before.match)
  })

  test('checkboxes apply and round-trip through the snapshot', () => {
    const after = applyRoomConfigEntries(defaultRoomConfig(), [entry('options.allow180', false)])
    expect(after.game.allow180).toBe(false)
    expect(snapshotRoomConfig(after).options.allow180).toBe(false)
    // Input and current state are not mutated.
    const input = [entry('options.allow180', false)]
    const result = applyRoomConfigEntries(defaultRoomConfig(), input)
    expect(input).toEqual([entry('options.allow180', false)])
    expect(result.game.allow180).toBe(false)
  })

  test('numbers accept numeric strings and enforce ranges', () => {
    const after = applyRoomConfigEntries(defaultRoomConfig(), [
      entry('options.g', '0.05'),
      entry('options.nextcount', '3'),
      entry('match.ft', '7'),
    ])
    expect(after.game.g).toBe(0.05)
    expect(after.game.nextcount).toBe(3)
    expect(after.match.ft).toBe(7)
    expect(() =>
      applyRoomConfigEntries(defaultRoomConfig(), [entry('options.nextcount', '7')]),
    ).toThrow()
    expect(() =>
      applyRoomConfigEntries(defaultRoomConfig(), [entry('options.nextcount', '2.5')]),
    ).toThrow()
    expect(() =>
      applyRoomConfigEntries(defaultRoomConfig(), [entry('options.g', 'fast')]),
    ).toThrow()
    expect(() => applyRoomConfigEntries(defaultRoomConfig(), [entry('match.ft', '0')])).toThrow()
    expect(() => applyRoomConfigEntries(defaultRoomConfig(), [entry('match.gp', '-1')])).toThrow()
  })

  test('spinners accept display names and preset ids, normalized to ids', () => {
    const after = applyRoomConfigEntries(defaultRoomConfig(), [
      entry('options.bagtype', '7-BAG'),
      entry('options.spinbonuses', 'T-SPINS'),
      entry('options.kickset', 'srs'),
    ])
    expect(after.game.bagtype).toBe('7-bag')
    expect(after.game.spinbonuses).toBe('T-spins')
    expect(after.game.kickset).toBe('SRS')
    expect(() =>
      applyRoomConfigEntries(defaultRoomConfig(), [entry('options.bagtype', 'nope')]),
    ).toThrow()
  })

  test('presets accept ids and display names, stored as display form', () => {
    expect(
      applyRoomConfigEntries(defaultRoomConfig(), [entry('options.presets', 'tetra league')])
        .presets,
    ).toBe('TETRA LEAGUE')
    expect(
      applyRoomConfigEntries(defaultRoomConfig(), [entry('options.presets', 'CLASSIC')]).presets,
    ).toBe('CLASSIC')
    expect(
      applyRoomConfigEntries(defaultRoomConfig(), [entry('options.presets', 'custom')]).presets,
    ).toBe('custom')
    expect(() =>
      applyRoomConfigEntries(defaultRoomConfig(), [entry('options.presets', 'nope')]),
    ).toThrow()
  })

  test('match fields apply; non-versus gamemode is rejected', () => {
    const after = applyRoomConfigEntries(defaultRoomConfig(), [
      entry('match.modename', 'MY ROOM'),
      entry('match.ft', '3'),
      entry('match.wb', 2),
      entry('match.gp', 0),
      entry('match.gamemode', 'versus'),
    ])
    expect(after.match).toEqual({ gamemode: 'versus', modename: 'MY ROOM', ft: 3, wb: 2, gp: 0 })
    expect(snapshotRoomConfig(after).match.modename).toBe('MY ROOM')
    expect(() =>
      applyRoomConfigEntries(defaultRoomConfig(), [entry('match.gamemode', 'royale')]),
    ).toThrow()
    expect(() =>
      applyRoomConfigEntries(defaultRoomConfig(), [entry('match.modename', '')]),
    ).toThrow()
  })

  test('extra game rules default neutral and apply to game and snapshot', () => {
    const defaults = defaultRoomConfig()
    expect(defaults.extras).toEqual({
      infinite_movement: false,
      infinite_hold: false,
      messiness_change: 1,
      messiness_inner: 0,
      messiness_nosame: false,
      messiness_timeout: 0,
      garbageabsolutecap: 0,
      garbagephase: 0,
      garbagetargetbonus: 'none',
      garbageentry: 'instant',
      garbageare: 5,
      garbagearebump: 12,
      garbagequeue: false,
    })
    const after = applyRoomConfigEntries(defaultRoomConfig(), [
      entry('options.infinite_hold', true),
      entry('options.messiness_change', '0.5'),
      entry('options.garbageentry', 'CONTINUOUS'),
      entry('options.garbagetargetbonus', 'defensive'),
      entry('options.garbageare', '8'),
    ])
    expect(after.extras.infinite_hold).toBe(true)
    expect(after.extras.messiness_change).toBe(0.5)
    expect(after.extras.garbageentry).toBe('continuous')
    expect(after.extras.garbagetargetbonus).toBe('defensive')
    expect(after.extras.garbageare).toBe(8)
    expect(snapshotRoomConfig(after).options.infinite_hold).toBe(true)
    expect(() =>
      applyRoomConfigEntries(defaultRoomConfig(), [entry('options.garbageentry', 'nope')]),
    ).toThrow()
    expect(() =>
      applyRoomConfigEntries(defaultRoomConfig(), [entry('options.garbageare', '0')]),
    ).toThrow()
  })

  test('room-tab rows store display-only values; access control is rejected', () => {
    const after = applyRoomConfigEntries(defaultRoomConfig(), [
      entry('name', 'MY ROOM'),
      entry('userLimit', '4'),
      entry('autoStart', 0),
      entry('public', true),
      entry('useBestRankAsLimit', false),
      entry('gamebgm', 'RANDOMbattle'),
    ])
    expect(after.room).toEqual({
      name: 'MY ROOM',
      userLimit: 4,
      autoStart: 0,
      public: true,
      useBestRankAsLimit: false,
      gamebgm: 'RANDOMbattle',
    })
    const snapshot = snapshotRoomConfig(after)
    expect(snapshot.room.public).toBe(true)
    expect(snapshot.room.name).toBe('MY ROOM')
    expect(snapshot.room.allowAnonymous).toBe(true)
    for (const index of ['allowAnonymous', 'allowQueued', 'allowUnranked', 'userRankLimit']) {
      expect(() => applyRoomConfigEntries(defaultRoomConfig(), [entry(index, true)])).toThrow()
    }
    expect(() =>
      applyRoomConfigEntries(defaultRoomConfig(), [entry('userLimit', '1000')]),
    ).toThrow()
  })

  test('Map entries work like plain objects', () => {
    const data = [
      new Map<string, unknown>([
        ['index', 'options.allow180'],
        ['value', false],
      ]),
    ]
    const after = applyRoomConfigEntries(defaultRoomConfig(), data)
    expect(after.game.allow180).toBe(false)
  })

  test('malformed input fails closed with no partial state', () => {
    const bad: unknown[] = [
      null,
      {},
      'options.allow180=1',
      [entry('options.allow180', 'yes')],
      [entry('options.allow180', 1)],
      [entry('options.nextcount', true)],
      [entry('options.nope', true)],
      [entry('match.nope', 1)],
      [entry('room.name', 'x')],
      [entry('options.allow180', false), entry('options.nope', true)],
      { index: 'options.allow180' },
      { index: 'options.allow180', value: false, extra: 1 },
      new Array(101).fill(entry('options.allow180', true)),
      [entry('options.modename', 'x')],
    ]
    for (const data of bad) {
      const before = defaultRoomConfig()
      expect(() => applyRoomConfigEntries(before, data)).toThrow()
      expect(before).toEqual(defaultRoomConfig())
    }
    // Holes and oversized values are rejected.
    // eslint-disable-next-line no-sparse-arrays
    expect(() =>
      applyRoomConfigEntries(defaultRoomConfig(), [, entry('options.allow180', true)]),
    ).toThrow()
    expect(() =>
      applyRoomConfigEntries(defaultRoomConfig(), [entry('options.modename', 'x'.repeat(65))]),
    ).toThrow()
  })
})
