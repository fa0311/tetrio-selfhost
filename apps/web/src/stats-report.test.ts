import { describe, expect, test } from 'bun:test'
import { parseSelfReportedStats, SELF_REPORTED_STATS_TAG } from '@tetrio-selfhost/compatible-api/stats-report'

const valid = (): unknown[] => [SELF_REPORTED_STATS_TAG, 2, 12.5, 1.2, 345.6, 3, 45, 41]

describe('parseSelfReportedStats', () => {
  test('accepts the exact valid tuple shape', () => {
    expect(parseSelfReportedStats(valid())).toEqual({
      gameId: 2,
      apm: 12.5,
      pps: 1.2,
      vsscore: 345.6,
      kills: 3,
      garbageSent: 45,
      garbageReceived: 41,
    })
  })

  test('accepts boundary values and normalizes -0', () => {
    expect(
      parseSelfReportedStats([SELF_REPORTED_STATS_TAG, 0, 0, 0, 0, 0, 0, 0]),
    ).toEqual({
      gameId: 0,
      apm: 0,
      pps: 0,
      vsscore: 0,
      kills: 0,
      garbageSent: 0,
      garbageReceived: 0,
    })
    const maxed = parseSelfReportedStats([
      SELF_REPORTED_STATS_TAG,
      8191,
      100000,
      100000,
      100000 * 100,
      1e12,
      1e12,
      1e12,
    ])
    expect(maxed?.gameId).toBe(8191)
    expect(maxed?.vsscore).toBe(100000 * 100)
    const negZero = parseSelfReportedStats([SELF_REPORTED_STATS_TAG, 1, -0, 0, -0, 0, 0, 0])
    expect(Object.is(negZero?.apm, 0)).toBe(true)
    expect(Object.is(negZero?.vsscore, 0)).toBe(true)
  })

  test('rejects out-of-range, NaN, infinities, and negatives', () => {
    const bad: unknown[][] = [
      [SELF_REPORTED_STATS_TAG, -1, 1, 1, 1, 0, 0, 0],
      [SELF_REPORTED_STATS_TAG, 8192, 1, 1, 1, 0, 0, 0],
      [SELF_REPORTED_STATS_TAG, 1.5, 1, 1, 1, 0, 0, 0],
      [SELF_REPORTED_STATS_TAG, 2, -1, 1, 1, 0, 0, 0],
      [SELF_REPORTED_STATS_TAG, 2, 100001, 1, 1, 0, 0, 0],
      [SELF_REPORTED_STATS_TAG, 2, NaN, 1, 1, 0, 0, 0],
      [SELF_REPORTED_STATS_TAG, 2, Infinity, 1, 1, 0, 0, 0],
      [SELF_REPORTED_STATS_TAG, 2, 1, -0.5, 1, 0, 0, 0],
      [SELF_REPORTED_STATS_TAG, 2, 1, 1, -1, 0, 0, 0],
      [SELF_REPORTED_STATS_TAG, 2, 1, 1, 1, -1, 0, 0],
      [SELF_REPORTED_STATS_TAG, 2, 1, 1, 1, 1.5, 0, 0],
      [SELF_REPORTED_STATS_TAG, 2, 1, 1, 1, 0, -1, 0],
      [SELF_REPORTED_STATS_TAG, 2, 1, 1, 1, 0, 0, -1],
      [SELF_REPORTED_STATS_TAG, 2, 1, 1, 1, 0, 0, 1e13],
    ]
    for (const tuple of bad) expect(parseSelfReportedStats(tuple)).toBeUndefined()
  })

  test('rejects wrong tags, lengths, holes, and extra keys', () => {
    expect(parseSelfReportedStats([...valid().slice(1)] as unknown[])).toBeUndefined()
    expect(parseSelfReportedStats(['dsh-attack-v1', 2, 1, 1, 1, 0, 0, 0])).toBeUndefined()
    expect(parseSelfReportedStats([...valid(), 'extra'])).toBeUndefined()
    const sparse = valid() as unknown[]
    delete sparse[3]
    expect(parseSelfReportedStats(sparse)).toBeUndefined()
    const extra = valid() as unknown as Record<string | symbol, unknown>
    extra.extra = 1
    expect(parseSelfReportedStats(extra)).toBeUndefined()
    const symboled = valid() as unknown as Record<symbol, unknown>
    symboled[Symbol('x')] = 1
    expect(parseSelfReportedStats(symboled)).toBeUndefined()
    expect(parseSelfReportedStats(null)).toBeUndefined()
    expect(parseSelfReportedStats({})).toBeUndefined()
    expect(parseSelfReportedStats('dsh-stats-v1')).toBeUndefined()
  })

  test('rejects throwing getters and proxies without throwing', () => {
    const throwing = valid()
    Object.defineProperty(throwing, '2', {
      get() {
        throw new Error('boom')
      },
    })
    expect(parseSelfReportedStats(throwing)).toBeUndefined()
    const proxy = new Proxy(valid(), {
      get() {
        throw new Error('boom')
      },
    })
    expect(parseSelfReportedStats(proxy)).toBeUndefined()
  })

  test('does not mutate its input and returns fresh objects', () => {
    const input = valid()
    const before = [...input]
    const first = parseSelfReportedStats(input)!
    const second = parseSelfReportedStats(input)!
    expect(input).toEqual(before)
    expect(first).toEqual(second)
    expect(first).not.toBe(second)
  })
})
