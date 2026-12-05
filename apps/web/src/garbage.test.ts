import { describe, expect, test } from 'bun:test'
import { pack, unpack } from 'msgpackr'
import { buildMockIncomingGarbage as publicBuilder } from './index'
import {
  buildMockIncomingGarbage,
  type MockIncomingGarbageOptions,
} from '@tetrio-selfhost/compatible-api/garbage'

const evidence = (): MockIncomingGarbageOptions => ({
  eventId: 1,
  eventFrame: 0,
  sourceGameId: 1,
  amount: 4,
  interactionId: 1,
  acknowledgedInteractionId: 0,
  x: 4,
  y: 20,
})

describe('mock incoming garbage builder', () => {
  test('package entry point exports the same mock builder', () => {
    expect(publicBuilder).toBe(buildMockIncomingGarbage)
  })

  test('builds the exact evidence example', () => {
    expect(buildMockIncomingGarbage(evidence())).toEqual({
      iges: [
        {
          id: 1,
          frame: 0,
          type: 'interaction',
          data: {
            type: 'garbage',
            amt: 4,
            gameid: 1,
            iid: 1,
            ackiid: 0,
            x: 4,
            y: 20,
          },
        },
      ],
    })
  })

  test('emits no target, cid, or confirm fields', () => {
    const message = buildMockIncomingGarbage(evidence()) as unknown as Record<string, unknown>
    expect(message).toEqual({ iges: message.iges })
    expect(Object.keys(message).sort()).toEqual(['iges'])
    const event = message.iges as unknown as Record<string, unknown>[]
    expect(Object.keys(event[0]!).sort()).toEqual(['data', 'frame', 'id', 'type'])
    expect(Object.keys(event[0]!.data as Record<string, unknown>).sort()).toEqual([
      'ackiid',
      'amt',
      'gameid',
      'iid',
      'type',
      'x',
      'y',
    ])
  })

  test('survives a msgpackr roundtrip', () => {
    const message = buildMockIncomingGarbage(evidence())
    expect(unpack(pack(message))).toEqual(message)
    const edges = buildMockIncomingGarbage({
      eventId: 16777215,
      eventFrame: 16777215,
      sourceGameId: 8191,
      amount: 20,
      interactionId: 16777215,
      acknowledgedInteractionId: 16777215,
      x: 255,
      y: 511,
    })
    expect(unpack(pack(edges))).toEqual(edges)
  })

  test('returns fresh detached output on each call', () => {
    const first = buildMockIncomingGarbage(evidence())
    const second = buildMockIncomingGarbage(evidence())
    expect(first).toEqual(second)
    expect(first).not.toBe(second)
    expect(first.iges).not.toBe(second.iges)
    expect(first.iges[0]).not.toBe(second.iges[0])
    expect(first.iges[0]!.data).not.toBe(second.iges[0]!.data)
    first.iges[0]!.id = 999
    first.iges[0]!.data.amt = 20
    expect(second.iges[0]!.id).toBe(1)
    expect(second.iges[0]!.data.amt).toBe(4)
    expect(buildMockIncomingGarbage(evidence()).iges[0]!.id).toBe(1)
  })

  test('does not mutate its input', () => {
    const input = evidence()
    const before = structuredClone(input)
    buildMockIncomingGarbage(input)
    expect(input).toEqual(before)
  })

  test('accepts valid minimum and maximum boundaries', () => {
    const minimum = buildMockIncomingGarbage({
      eventId: 1,
      eventFrame: 0,
      sourceGameId: 1,
      amount: 1,
      interactionId: 1,
      acknowledgedInteractionId: 0,
      x: -256,
      y: 0,
    })
    expect(minimum.iges[0]!.data.x).toBe(-256)
    expect(minimum.iges[0]!.id).toBe(1)
    expect(minimum.iges[0]!.data.amt).toBe(1)
    const maximum = buildMockIncomingGarbage({
      eventId: 16777215,
      eventFrame: 16777215,
      sourceGameId: 8191,
      amount: 20,
      interactionId: 16777215,
      acknowledgedInteractionId: 16777215,
      x: 255,
      y: 511,
    })
    expect(maximum.iges[0]!.data.gameid).toBe(8191)
    expect(maximum.iges[0]!.data.x).toBe(255)
  })

  test('fuzzes valid boundary neighborhoods deterministically', () => {
    let state = 0x12345678
    const next = (mod: number) => {
      state = (state * 1664525 + 1013904223) >>> 0
      return state % mod
    }
    const pick = (values: number[]) => values[next(values.length)]!
    for (let i = 0; i < 200; i += 1) {
      const input: MockIncomingGarbageOptions = {
        eventId: pick([1, 2, next(16777215) + 1]),
        eventFrame: pick([0, 1, next(16777216)]),
        sourceGameId: pick([1, 2, 8190, 8191, next(8191) + 1]),
        amount: pick([1, 2, 19, 20, next(20) + 1]),
        interactionId: pick([1, 2, next(16777215) + 1]),
        acknowledgedInteractionId: pick([0, 1, next(16777216)]),
        x: pick([-256, -1, 0, 1, 254, 255, next(512) - 256]),
        y: pick([0, 1, 510, 511, next(512)]),
      }
      const message = buildMockIncomingGarbage(input)
      expect(message.iges).toHaveLength(1)
      expect(message.iges[0]).toEqual({
        id: input.eventId,
        frame: input.eventFrame,
        type: 'interaction',
        data: {
          type: 'garbage',
          amt: input.amount,
          gameid: input.sourceGameId,
          iid: input.interactionId,
          ackiid: input.acknowledgedInteractionId,
          x: input.x,
          y: input.y,
        },
      })
      expect(unpack(pack(message))).toEqual(message)
    }
  })

  test('rejects out-of-range bounds', () => {
    const cases: Array<[keyof MockIncomingGarbageOptions, number[]]> = [
      ['eventId', [0, -1, 16777216, 4294967295]],
      ['eventFrame', [-1, 16777216, 4294967295]],
      ['sourceGameId', [0, -1, 8192, 100000]],
      ['amount', [0, -1, 21, 100]],
      ['interactionId', [0, -1, 16777216]],
      ['acknowledgedInteractionId', [-1, 16777216]],
      ['x', [-257, 256, 512, 1024]],
      ['y', [-1, 512, 1024]],
    ]
    for (const [field, values] of cases) {
      for (const value of values) {
        expect(() => buildMockIncomingGarbage({ ...evidence(), [field]: value })).toThrow(field)
      }
    }
  })

  test('rejects NaN, infinities, and fractions', () => {
    const fields: Array<keyof MockIncomingGarbageOptions> = [
      'eventId',
      'eventFrame',
      'sourceGameId',
      'amount',
      'interactionId',
      'acknowledgedInteractionId',
      'x',
      'y',
    ]
    for (const field of fields) {
      for (const value of [NaN, Infinity, -Infinity, 1.5, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
        expect(() => buildMockIncomingGarbage({ ...evidence(), [field]: value })).toThrow()
      }
    }
  })

  test('rejects missing fields and non-object input', () => {
    const fields: Array<keyof MockIncomingGarbageOptions> = [
      'eventId',
      'eventFrame',
      'sourceGameId',
      'amount',
      'interactionId',
      'acknowledgedInteractionId',
      'x',
      'y',
    ]
    for (const field of fields) {
      const input = evidence() as unknown as Record<string, unknown>
      delete input[field]
      expect(() => buildMockIncomingGarbage(input as never)).toThrow()
      expect(() =>
        buildMockIncomingGarbage({ ...evidence(), [field]: undefined as never }),
      ).toThrow()
    }
    expect(() => buildMockIncomingGarbage(undefined as never)).toThrow()
    expect(() => buildMockIncomingGarbage(null as never)).toThrow()
    expect(() => buildMockIncomingGarbage('garbage' as never)).toThrow()
  })
})
