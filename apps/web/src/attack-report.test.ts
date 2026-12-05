import { describe, expect, test } from 'bun:test'
import { pack, unpack } from 'msgpackr'
import {
  parseSelfReportedAttack,
  SELF_REPORTED_ATTACK_TAG,
  type SelfReportedAttack,
} from '@tetrio-selfhost/compatible-api/attack-report'

const MAX_24BIT = 16777215

const validTuple = (): unknown[] => [SELF_REPORTED_ATTACK_TAG, 1, 4, 1, 0, 4, 20, 0]

const minTuple = (): unknown[] => [SELF_REPORTED_ATTACK_TAG, 1, 1, 1, 0, -256, 0, 0]

const maxTuple = (): unknown[] => [
  SELF_REPORTED_ATTACK_TAG,
  8191,
  20,
  MAX_24BIT,
  MAX_24BIT,
  255,
  511,
  MAX_24BIT,
]

const inRange = (value: unknown, min: number, max: number): boolean =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max

describe('parseSelfReportedAttack', () => {
  test('accepts the exact valid tuple shape', () => {
    expect(parseSelfReportedAttack(validTuple())).toEqual({
      targetGameId: 1,
      amount: 4,
      interactionId: 1,
      acknowledgedInteractionId: 0,
      x: 4,
      y: 20,
      frame: 0,
    })
  })

  test('returns exactly the named fields and no source game id', () => {
    const parsed = parseSelfReportedAttack(validTuple())
    expect(parsed).toBeDefined()
    expect(Object.keys(parsed!).sort()).toEqual([
      'acknowledgedInteractionId',
      'amount',
      'frame',
      'interactionId',
      'targetGameId',
      'x',
      'y',
    ])
    const record = parsed as unknown as Record<string, unknown>
    expect('gameid' in record).toBe(false)
    expect('sourceGameId' in record).toBe(false)
    expect('source' in record).toBe(false)
    expect('tag' in record).toBe(false)
  })

  test('accepts valid minimum and maximum boundaries', () => {
    expect(parseSelfReportedAttack(minTuple())).toEqual({
      targetGameId: 1,
      amount: 1,
      interactionId: 1,
      acknowledgedInteractionId: 0,
      x: -256,
      y: 0,
      frame: 0,
    })
    expect(parseSelfReportedAttack(maxTuple())).toEqual({
      targetGameId: 8191,
      amount: 20,
      interactionId: MAX_24BIT,
      acknowledgedInteractionId: MAX_24BIT,
      x: 255,
      y: 511,
      frame: MAX_24BIT,
    })
  })

  test('rejects just-outside values for every field', () => {
    const cases: Array<[number, unknown[]]> = [
      [1, [0, -1, 8192, 8193, 100000]],
      [2, [0, -1, 21, 22, 100]],
      [3, [0, -1, MAX_24BIT + 1, 4294967295]],
      [4, [-1, MAX_24BIT + 1, 4294967295]],
      [5, [-257, -1000, 256, 512]],
      [6, [-1, 512, 513, 1024]],
      [7, [-1, MAX_24BIT + 1, 4294967295]],
    ]
    for (const [index, values] of cases) {
      for (const bad of values) {
        const tuple = validTuple()
        tuple[index] = bad
        expect(parseSelfReportedAttack(tuple)).toBeUndefined()
      }
    }
  })

  test('accepts just-inside values for every field', () => {
    const cases: Array<[number, unknown[]]> = [
      [1, [1, 2, 8190, 8191]],
      [2, [1, 2, 19, 20]],
      [3, [1, 2, MAX_24BIT - 1, MAX_24BIT]],
      [4, [0, 1, MAX_24BIT - 1, MAX_24BIT]],
      [5, [-256, -255, -1, 0, 254, 255]],
      [6, [0, 1, 510, 511]],
      [7, [0, 1, MAX_24BIT - 1, MAX_24BIT]],
    ]
    for (const [index, values] of cases) {
      for (const good of values) {
        const tuple = validTuple()
        tuple[index] = good
        expect(parseSelfReportedAttack(tuple)).not.toBeUndefined()
      }
    }
  })

  test('accepts the full negative x range', () => {
    for (const x of [-256, -128, -2, -1]) {
      const tuple = validTuple()
      tuple[5] = x
      expect(parseSelfReportedAttack(tuple)).toEqual({
        targetGameId: 1,
        amount: 4,
        interactionId: 1,
        acknowledgedInteractionId: 0,
        x,
        y: 20,
        frame: 0,
      })
    }
    const below = validTuple()
    below[5] = -257
    expect(parseSelfReportedAttack(below)).toBeUndefined()
  })

  test('rejects non-integers, NaN, and infinities for every numeric field', () => {
    const badValues: unknown[] = [
      NaN,
      Infinity,
      -Infinity,
      1.5,
      0.5,
      -0.5,
      Number.MAX_SAFE_INTEGER,
      Number.MAX_SAFE_INTEGER + 1,
      -Number.MAX_SAFE_INTEGER,
      '1',
      '4',
      true,
      false,
      null,
      undefined,
      {},
      [1],
    ]
    for (let index = 1; index <= 7; index += 1) {
      for (const bad of badValues) {
        const tuple = validTuple()
        tuple[index] = bad
        expect(parseSelfReportedAttack(tuple)).toBeUndefined()
      }
    }
  })

  test('rejects wrong tags without decoding or executing them', () => {
    let executed = false
    ;(globalThis as Record<string, unknown>).dshAttackProbe = () => {
      executed = true
    }
    try {
      const tags: unknown[] = [
        'garbage',
        '',
        'DSH-ATTACK-V1',
        'dsh-attack-v1 ',
        ' dsh-attack-v1',
        'dsh-attack-v2',
        'dsh-attack-v1;globalThis.dshAttackProbe()',
        '__proto__',
        'constructor',
        0,
        null,
        undefined,
      ]
      for (const tag of tags) {
        const tuple = validTuple()
        tuple[0] = tag
        expect(parseSelfReportedAttack(tuple)).toBeUndefined()
      }
      expect(executed).toBe(false)
    } finally {
      delete (globalThis as Record<string, unknown>).dshAttackProbe
    }
  })

  test('rejects non-array inputs and wrong lengths', () => {
    const notArrays: unknown[] = [
      undefined,
      null,
      0,
      42,
      'dsh-attack-v1',
      true,
      {},
      { 0: SELF_REPORTED_ATTACK_TAG, length: 8 },
      new Uint8Array(8),
      [validTuple()],
    ]
    for (const bad of notArrays) {
      expect(parseSelfReportedAttack(bad)).toBeUndefined()
    }
    expect(parseSelfReportedAttack([])).toBeUndefined()
    expect(parseSelfReportedAttack(validTuple().slice(0, 7))).toBeUndefined()
    expect(parseSelfReportedAttack([...validTuple(), 0])).toBeUndefined()
    expect(parseSelfReportedAttack([...validTuple(), ...validTuple()])).toBeUndefined()
  })

  test('rejects array holes', () => {
    const deleted = validTuple()
    delete deleted[4]
    expect(deleted).toHaveLength(8)
    expect(parseSelfReportedAttack(deleted)).toBeUndefined()
    const tagHole = validTuple()
    delete tagHole[0]
    expect(parseSelfReportedAttack(tagHole)).toBeUndefined()
    const sparse: unknown[] = []
    sparse.length = 8
    expect(parseSelfReportedAttack(sparse)).toBeUndefined()
    const sparseFilled: unknown[] = []
    sparseFilled.length = 8
    sparseFilled[0] = SELF_REPORTED_ATTACK_TAG
    sparseFilled[1] = 1
    sparseFilled[2] = 1
    sparseFilled[4] = 0
    sparseFilled[5] = 0
    sparseFilled[6] = 0
    sparseFilled[7] = 0
    expect(parseSelfReportedAttack(sparseFilled)).toBeUndefined()
  })

  test('rejects unknown and extra entries', () => {
    const extraProp = validTuple() as unknown as Record<string, unknown>
    extraProp.junk = 1
    expect(extraProp).toHaveLength(8)
    expect(parseSelfReportedAttack(extraProp)).toBeUndefined()
    const withSymbol = validTuple() as unknown as Record<symbol, unknown>
    withSymbol[Symbol('extra')] = 1
    expect(parseSelfReportedAttack(withSymbol)).toBeUndefined()
    const long = Array.from({ length: 9 }, () => 1)
    expect(parseSelfReportedAttack(long)).toBeUndefined()
  })

  test('returns undefined when proxy traps throw', () => {
    const throwingGet = new Proxy(validTuple(), {
      get() {
        throw new Error('boom')
      },
    })
    expect(parseSelfReportedAttack(throwingGet)).toBeUndefined()
    const throwingDescriptor = new Proxy(validTuple(), {
      getOwnPropertyDescriptor() {
        throw new Error('boom')
      },
    })
    expect(parseSelfReportedAttack(throwingDescriptor)).toBeUndefined()
    const throwingKeys = new Proxy(validTuple(), {
      ownKeys() {
        throw new Error('boom')
      },
    })
    expect(parseSelfReportedAttack(throwingKeys)).toBeUndefined()
    const revoked = Proxy.revocable(validTuple(), {})
    revoked.revoke()
    expect(parseSelfReportedAttack(revoked.proxy)).toBeUndefined()
  })

  test('returns undefined when a getter throws', () => {
    const arr = validTuple()
    Object.defineProperty(arr, '3', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        throw new Error('evil getter')
      },
    })
    expect(parseSelfReportedAttack(arr)).toBeUndefined()
  })

  test('reads each element exactly once (getter snapshot safe)', () => {
    const backing = validTuple()
    let reads = 0
    const arr: unknown[] = [...backing]
    Object.defineProperty(arr, '1', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        reads += 1
        return backing[1]
      },
    })
    const parsed = parseSelfReportedAttack(arr)
    expect(parsed?.targetGameId).toBe(1)
    expect(reads).toBe(1)
  })

  test('snapshots shifting getters instead of desyncing', () => {
    let calls = 0
    const arr: unknown[] = [...validTuple()]
    Object.defineProperty(arr, '2', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        calls += 1
        return calls === 1 ? 4 : 999
      },
    })
    const parsed = parseSelfReportedAttack(arr)
    expect(calls).toBe(1)
    expect(parsed?.amount).toBe(4)
  })

  test('rejects huge arrays without huge allocation', () => {
    const huge: unknown[] = []
    huge.length = 10_000_000
    expect(parseSelfReportedAttack(huge)).toBeUndefined()
    const sparse: unknown[] = []
    sparse.length = 5_000_000
    expect(parseSelfReportedAttack(sparse)).toBeUndefined()
    expect(parseSelfReportedAttack(Array.from({ length: 9 }, () => 0))).toBeUndefined()
  })

  test('does not mutate its input', () => {
    const input = validTuple()
    const before = structuredClone(input)
    parseSelfReportedAttack(input)
    expect(input).toEqual(before)
    const frozen = Object.freeze(validTuple())
    expect(parseSelfReportedAttack(frozen)?.targetGameId).toBe(1)
    expect(frozen).toEqual(before)
  })

  test('returns a freshly allocated object on each call', () => {
    const first = parseSelfReportedAttack(validTuple())
    const second = parseSelfReportedAttack(validTuple())
    expect(first).toEqual(second)
    expect(first).not.toBe(second)
    first!.amount = 999
    first!.x = 999
    expect(second!.amount).toBe(4)
    expect(parseSelfReportedAttack(validTuple())!.amount).toBe(4)
  })

  test('survives a msgpackr roundtrip', () => {
    for (const tuple of [validTuple(), minTuple(), maxTuple()]) {
      const expected = parseSelfReportedAttack(tuple)
      expect(expected).toBeDefined()
      expect(parseSelfReportedAttack(unpack(pack(tuple)))).toEqual(expected)
    }
  })

  test('fuzzes 200 deterministic candidates', () => {
    let state = 0x9e3779b9
    const next = (mod: number) => {
      state = (state * 1664525 + 1013904223) >>> 0
      return mod === 0 ? 0 : state % mod
    }
    const pick = <T>(values: T[]): T => values[next(values.length)]!
    for (let i = 0; i < 200; i += 1) {
      const tag: unknown = pick([
        SELF_REPORTED_ATTACK_TAG,
        SELF_REPORTED_ATTACK_TAG,
        SELF_REPORTED_ATTACK_TAG,
        'dsh-attack-v0',
        '',
        0,
        undefined,
      ])
      const targetGameId: unknown = pick([
        1,
        2,
        8190,
        8191,
        0,
        -1,
        8192,
        1.5,
        NaN,
        Infinity,
        next(8191) + 1,
        next(30000) - 10000,
      ])
      const amount: unknown = pick([1, 2, 19, 20, 0, -1, 21, 1.5, NaN, next(20) + 1, next(60) - 20])
      const interactionId: unknown = pick([
        1,
        2,
        MAX_24BIT - 1,
        MAX_24BIT,
        0,
        -1,
        MAX_24BIT + 1,
        1.5,
        NaN,
        next(MAX_24BIT) + 1,
      ])
      const acknowledgedInteractionId: unknown = pick([
        0,
        1,
        MAX_24BIT - 1,
        MAX_24BIT,
        -1,
        MAX_24BIT + 1,
        1.5,
        NaN,
        next(MAX_24BIT + 1),
      ])
      const x: unknown = pick([
        -256,
        -255,
        -1,
        0,
        1,
        254,
        255,
        -257,
        256,
        1.5,
        NaN,
        next(512) - 256,
      ])
      const y: unknown = pick([0, 1, 510, 511, -1, 512, 1.5, NaN, next(513), next(2000) - 500])
      const frame: unknown = pick([
        0,
        1,
        MAX_24BIT - 1,
        MAX_24BIT,
        -1,
        MAX_24BIT + 1,
        1.5,
        NaN,
        next(MAX_24BIT + 1),
      ])
      const tuple: unknown[] = [
        tag,
        targetGameId,
        amount,
        interactionId,
        acknowledgedInteractionId,
        x,
        y,
        frame,
      ]
      const expectedValid =
        tag === SELF_REPORTED_ATTACK_TAG &&
        inRange(targetGameId, 1, 8191) &&
        inRange(amount, 1, 20) &&
        inRange(interactionId, 1, MAX_24BIT) &&
        inRange(acknowledgedInteractionId, 0, MAX_24BIT) &&
        inRange(x, -256, 255) &&
        inRange(y, 0, 511) &&
        inRange(frame, 0, MAX_24BIT)
      const parsed = parseSelfReportedAttack(tuple)
      if (expectedValid) {
        expect(parsed).toEqual({
          targetGameId: targetGameId as number,
          amount: amount as number,
          interactionId: interactionId as number,
          acknowledgedInteractionId: acknowledgedInteractionId as number,
          x: x as number,
          y: y as number,
          frame: frame as number,
        })
        expect(parseSelfReportedAttack(unpack(pack(tuple)))).toEqual(parsed)
      } else {
        expect(parsed).toBeUndefined()
      }
      expect(parseSelfReportedAttack(tuple)).toEqual(parsed)
    }
  })

  test('narrows unknown input to a named-field object', () => {
    const input: unknown = validTuple()
    const parsed: SelfReportedAttack | undefined = parseSelfReportedAttack(input)
    if (parsed === undefined) throw new Error('expected a valid report')
    const check: SelfReportedAttack = parsed
    const fields: number[] = [
      check.targetGameId,
      check.amount,
      check.interactionId,
      check.acknowledgedInteractionId,
      check.x,
      check.y,
      check.frame,
    ]
    for (const field of fields) expect(Number.isSafeInteger(field)).toBe(true)
    expect(check).toEqual({
      targetGameId: 1,
      amount: 4,
      interactionId: 1,
      acknowledgedInteractionId: 0,
      x: 4,
      y: 20,
      frame: 0,
    })
    const rejected: SelfReportedAttack | undefined = parseSelfReportedAttack({ tag: 'x' })
    expect(rejected).toBeUndefined()
  })
})
