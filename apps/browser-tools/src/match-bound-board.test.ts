import { describe, expect, test } from 'bun:test'
import { createMatchBoundBoardReader, type TokenizedBoardReader } from './match-bound-board'
import type { PlayLActionCdp, PlayLReader } from './bot-play-l'

const token = '0123456789abcdef0123456789abcdef'
const other = 'fedcba9876543210fedcba9876543210'
const port = 1234
const cdp: PlayLActionCdp = {
  send: async () => {
    throw new Error('unexpected input')
  },
}
function board() {
  return {
    board: Array.from({ length: 40 }, () =>
      Array.from({ length: 10 }, () => null as string | null),
    ),
    falling: { type: 'l', r: 0, x: 4, y: 20, hy: 21 },
    piecesPlaced: 0,
  }
}
const good = () => ({ snapshot: board(), token })

describe('match-bound board reader (synthetic)', () => {
  test('repeated matching reads are fresh, detached, frozen and hide the token', async () => {
    const sourceBoard = board()
    let calls = 0
    const reader = createMatchBoundBoardReader(async (arg, p) => {
      expect(arg).toBe(cdp)
      expect(p).toBe(port)
      calls++
      return { snapshot: sourceBoard, token }
    }, port)
    const first = await reader(cdp, port)
    const second = await reader(cdp, port)
    expect(calls).toBe(2)
    expect(first).toEqual(second)
    expect(first).not.toBe(second)
    expect(first!.board).not.toBe(sourceBoard.board)
    expect(first!.board[0]).not.toBe(sourceBoard.board[0])
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first!.board)).toBe(true)
    expect(Object.isFrozen(first!.board[0])).toBe(true)
    expect(Object.isFrozen(first!.falling)).toBe(true)
    expect(JSON.stringify(first)).not.toContain(token)
    sourceBoard.board[0]![0] = 'x'
    expect(first!.board[0]![0]).toBeNull()
    expect(second!.board[0]![0]).toBeNull()
  })

  test('changed token latches permanently', async () => {
    let calls = 0
    const reader = createMatchBoundBoardReader(
      async () => ({ ...good(), token: ++calls === 1 ? token : other }),
      port,
    )
    expect(await reader(cdp, port)).toBeDefined()
    expect(await reader(cdp, port)).toBeUndefined()
    expect(await reader(cdp, port)).toBeUndefined()
    expect(calls).toBe(2)
  })

  test('bad configuration throws only a static error', () => {
    for (const value of [0, 65536, -1, 1.5, NaN, Infinity, '1234', null]) {
      expect(() => createMatchBoundBoardReader(async () => good(), value as number)).toThrow(
        'Invalid match-bound reader configuration',
      )
    }
    expect(() =>
      createMatchBoundBoardReader(null as unknown as TokenizedBoardReader, port),
    ).toThrow('Invalid match-bound reader configuration')
    for (const valid of [1, 65535])
      expect(createMatchBoundBoardReader(async () => good(), valid)).toBeFunction()
  })

  test('unavailable, thrown, invalid envelopes, snapshots and tokens latch', async () => {
    const badValues: unknown[] = [
      undefined,
      null,
      {},
      { snapshot: board() },
      { token },
      { snapshot: {}, token },
      { snapshot: board(), token: '' },
      { snapshot: board(), token: token.toUpperCase() },
      { snapshot: board(), token: token + '\n' },
      { snapshot: board(), token: 12 },
      { snapshot: board(), token: 'g'.repeat(32) },
    ]
    for (const bad of badValues) {
      let calls = 0
      const source = (async () => {
        calls++
        return bad
      }) as TokenizedBoardReader
      const reader = createMatchBoundBoardReader(source, port)
      expect(await reader(cdp, port)).toBeUndefined()
      expect(await reader(cdp, port)).toBeUndefined()
      expect(calls).toBe(1)
    }
    let calls = 0
    const reader = createMatchBoundBoardReader(async () => {
      calls++
      throw new Error(token)
    }, port)
    expect(await reader(cdp, port)).toBeUndefined()
    expect(await reader(cdp, port)).toBeUndefined()
    expect(calls).toBe(1)
  })

  test('any wrong port latches without calling source', async () => {
    for (const bad of [0, port + 1, NaN, 65536, 1.2, '1234']) {
      let calls = 0
      const reader = createMatchBoundBoardReader(async () => {
        calls++
        return good()
      }, port)
      expect(await reader(cdp, bad as number)).toBeUndefined()
      expect(await reader(cdp, port)).toBeUndefined()
      expect(calls).toBe(0)
    }
  })

  test('overlap invalidates pending first call and all future calls', async () => {
    let resolve!: (value: ReturnType<typeof good>) => void
    let calls = 0
    const reader = createMatchBoundBoardReader(() => {
      calls++
      return new Promise((r) => {
        resolve = r
      })
    }, port)
    const first = reader(cdp, port)
    const second = reader(cdp, port)
    expect(await second).toBeUndefined()
    resolve(good())
    expect(await first).toBeUndefined()
    expect(await reader(cdp, port)).toBeUndefined()
    expect(calls).toBe(1)
  })

  test('instances are independent', async () => {
    const a = createMatchBoundBoardReader(async () => good(), port)
    const b = createMatchBoundBoardReader(async () => ({ ...good(), token: other }), port)
    expect(await a(cdp, port)).toBeDefined()
    expect(await b(cdp, port)).toBeDefined()
    expect(await a(cdp, port + 1)).toBeUndefined()
    expect(await b(cdp, port)).toBeDefined()
  })

  test('accessors and throwing proxy traps fail closed without invoking getters', async () => {
    let gets = 0
    const getter = {
      snapshot: board(),
      get token() {
        gets++
        throw new Error(token)
      },
    }
    const hostile = new Proxy(good(), {
      getOwnPropertyDescriptor() {
        throw new Error(token)
      },
    })
    const hostileBoard = new Proxy(board(), {
      getPrototypeOf() {
        throw new Error(token)
      },
    })
    for (const result of [getter, hostile, { snapshot: hostileBoard, token }]) {
      let calls = 0
      const reader = createMatchBoundBoardReader(async () => {
        calls++
        return result
      }, port)
      expect(await reader(cdp, port)).toBeUndefined()
      expect(await reader(cdp, port)).toBeUndefined()
      expect(calls).toBe(1)
    }
    expect(gets).toBe(0)
  })

  test('reentrant proxy traps invalidate the current read', async () => {
    let reader!: PlayLReader
    let nested: Promise<unknown> | undefined
    const result = new Proxy(good(), {
      getOwnPropertyDescriptor(target, key) {
        if (!nested) nested = reader(cdp, port)
        return Reflect.getOwnPropertyDescriptor(target, key)
      },
    })
    reader = createMatchBoundBoardReader(async () => result, port)
    expect(await reader(cdp, port)).toBeUndefined()
    expect(await nested).toBeUndefined()
    expect(await reader(cdp, port)).toBeUndefined()
  })
})
