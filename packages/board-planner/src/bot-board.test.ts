import { describe, expect, test } from 'bun:test'
import { parseObservedBotBoard } from './bot-board'

function makeEmptyBoard(): unknown[][] {
  return Array.from({ length: 40 }, () => Array.from({ length: 10 }, () => null as unknown))
}

function countCells(board: unknown[][]): { nulls: number; letters: Map<string, number> } {
  let nulls = 0
  const letters = new Map<string, number>()
  for (const row of board) {
    for (const cell of row) {
      if (cell === null) nulls += 1
      else letters.set(cell as string, (letters.get(cell as string) ?? 0) + 1)
    }
  }
  return { nulls, letters }
}

function makeInitialInput(): Record<string, unknown> {
  return {
    board: makeEmptyBoard(),
    falling: { type: 't', r: 0, x: 4, y: 24.800001, hy: 25 },
    piecesPlaced: 0,
  }
}

function makeAfterTInput(): Record<string, unknown> {
  const board = makeEmptyBoard()
  // Synthetic T placement near the bottom: 4 't' cells, rest null.
  board[39]![4] = 't'
  board[39]![5] = 't'
  board[39]![6] = 't'
  board[38]![5] = 't'
  return {
    board,
    falling: { type: 'i', r: 0, x: 4, y: 19.528, hy: 20 },
    piecesPlaced: 1,
  }
}

describe('bot-board observed shapes (synthetic, experimental)', () => {
  test('accepts initial empty snapshot: 40x10 all null', () => {
    const input = makeInitialInput()
    const parsed = parseObservedBotBoard(input)
    expect(parsed).toBeDefined()
    expect(parsed!.board).toHaveLength(40)
    for (const row of parsed!.board) {
      expect(row).toHaveLength(10)
      for (const cell of row) expect(cell).toBeNull()
    }
    const { nulls } = countCells(input.board as unknown[][])
    expect(nulls).toBe(400)
    expect(parsed!.falling).toEqual({ type: 't', r: 0, x: 4, y: 24.800001, hy: 25 })
    expect(parsed!.piecesPlaced).toBe(0)
  })

  test('accepts after-one-T snapshot: 396 null + 4 t', () => {
    const input = makeAfterTInput()
    const { nulls, letters } = countCells(input.board as unknown[][])
    expect(nulls).toBe(396)
    expect(letters.get('t')).toBe(4)
    expect(letters.size).toBe(1)
    const parsed = parseObservedBotBoard(input)
    expect(parsed).toBeDefined()
    expect(parsed!.falling).toEqual({ type: 'i', r: 0, x: 4, y: 19.528, hy: 20 })
    expect(parsed!.piecesPlaced).toBe(1)
    // Normalized output preserves the same counts.
    let outNulls = 0
    let outT = 0
    for (const row of parsed!.board) {
      for (const cell of row) {
        if (cell === null) outNulls += 1
        else if (cell === 't') outT += 1
      }
    }
    expect(outNulls).toBe(396)
    expect(outT).toBe(4)
  })

  test('returns exactly board/falling/piecesPlaced with readonly shape', () => {
    const parsed = parseObservedBotBoard(makeInitialInput())!
    expect(Object.keys(parsed).sort()).toEqual(['board', 'falling', 'piecesPlaced'])
    expect(Object.keys(parsed.falling).sort()).toEqual(['hy', 'r', 'type', 'x', 'y'])
  })
})

describe('bot-board cell variants (structural only)', () => {
  test('accepts any single ASCII letter and null', () => {
    for (const letter of ['t', 'i', 'o', 'z', 's', 'j', 'l', 'T', 'Q', 'a', 'Z']) {
      const input = makeInitialInput()
      ;(input.board as unknown[][])[0]![0] = letter
      const parsed = parseObservedBotBoard(input)
      expect(parsed!.board[0]![0]).toBe(letter)
    }
  })

  test('rejects non-letter cells', () => {
    const bad: unknown[] = [
      '',
      'tt',
      '1',
      '-',
      ' ',
      'ab',
      0,
      1,
      true,
      false,
      undefined,
      {},
      [],
      ['t'],
    ]
    for (const cell of bad) {
      const input = makeInitialInput()
      ;(input.board as unknown[][])[0]![0] = cell as null
      expect(parseObservedBotBoard(input)).toBeUndefined()
    }
  })

  test('rejects multi-char and non-ASCII single chars', () => {
    for (const cell of ['tt', 'xx', '\u00e9', '\u{1f600}', '11']) {
      const input = makeInitialInput()
      ;(input.board as unknown[][])[5]![5] = cell as unknown as null
      expect(parseObservedBotBoard(input)).toBeUndefined()
    }
  })
})

describe('bot-board sizes', () => {
  test('rejects wrong board heights', () => {
    for (const n of [0, 1, 39, 41, 80]) {
      const input = makeInitialInput()
      input.board = Array.from({ length: n }, () => Array.from({ length: 10 }, () => null))
      expect(parseObservedBotBoard(input)).toBeUndefined()
    }
  })

  test('rejects wrong row widths', () => {
    for (const n of [0, 1, 9, 11, 20]) {
      const input = makeInitialInput()
      const board = makeEmptyBoard()
      board[0] = Array.from({ length: n }, () => null as unknown)
      input.board = board
      expect(parseObservedBotBoard(input)).toBeUndefined()
    }
    // One short row deep inside.
    const input = makeInitialInput()
    ;(input.board as unknown[][])[17] = Array.from({ length: 9 }, () => null as unknown)
    expect(parseObservedBotBoard(input)).toBeUndefined()
  })

  test('rejects non-array board/rows and primitives', () => {
    for (const bad of [null, undefined, 0, 'x', {}, { length: 40 }]) {
      expect(
        parseObservedBotBoard({
          board: bad,
          falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
          piecesPlaced: 0,
        }),
      ).toBeUndefined()
    }
    const input = makeInitialInput()
    ;(input.board as unknown[][])[3] = 'not-a-row' as unknown as unknown[]
    expect(parseObservedBotBoard(input)).toBeUndefined()
    for (const bad of [null, undefined, 0, 'x', {}, 42]) {
      expect(parseObservedBotBoard(bad)).toBeUndefined()
      expect(parseObservedBotBoard([bad])).toBeUndefined()
    }
  })
})

describe('bot-board accessors are rejected without invocation', () => {
  test('top-level getters are rejected and never called', () => {
    let calls = 0
    const input: Record<string, unknown> = {}
    Object.defineProperty(input, 'board', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        calls += 1
        return makeEmptyBoard()
      },
    })
    Object.defineProperty(input, 'falling', {
      enumerable: true,
      configurable: true,
      value: { type: 't', r: 0, x: 4, y: 24.800001, hy: 25 },
    })
    Object.defineProperty(input, 'piecesPlaced', {
      enumerable: true,
      configurable: true,
      value: 0,
    })
    expect(parseObservedBotBoard(input)).toBeUndefined()
    expect(calls).toBe(0)
  })

  test('falling field getters are rejected and never called', () => {
    let calls = 0
    const falling: Record<string, unknown> = { r: 0, x: 4, y: 24.800001, hy: 25 }
    Object.defineProperty(falling, 'type', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        calls += 1
        return 't'
      },
    })
    expect(
      parseObservedBotBoard({ board: makeEmptyBoard(), falling, piecesPlaced: 0 }),
    ).toBeUndefined()
    expect(calls).toBe(0)
  })

  test('board index and cell getters are rejected and never called', () => {
    let rowCalls = 0
    const board = makeEmptyBoard()
    Object.defineProperty(board, '0', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        rowCalls += 1
        return Array.from({ length: 10 }, () => null)
      },
    })
    expect(
      parseObservedBotBoard({
        board,
        falling: { type: 't', r: 0, x: 4, y: 1, hy: 1 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()
    expect(rowCalls).toBe(0)

    let cellCalls = 0
    const board2 = makeEmptyBoard()
    Object.defineProperty(board2[0]!, '0', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        cellCalls += 1
        return null
      },
    })
    expect(
      parseObservedBotBoard({
        board: board2,
        falling: { type: 't', r: 0, x: 4, y: 1, hy: 1 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()
    expect(cellCalls).toBe(0)
  })

  test('setter-defined properties are rejected', () => {
    const falling: Record<string, unknown> = { type: 't', r: 0, x: 0, y: 0, hy: 0 }
    Object.defineProperty(falling, 'x', {
      enumerable: true,
      configurable: true,
      set(_v: unknown) {},
      get(): unknown {
        return 0
      },
    })
    expect(
      parseObservedBotBoard({ board: makeEmptyBoard(), falling, piecesPlaced: 0 }),
    ).toBeUndefined()
  })

  test('throwing getters fail closed', () => {
    const board = makeEmptyBoard()
    Object.defineProperty(board, '5', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        throw new Error('evil row')
      },
    })
    expect(
      parseObservedBotBoard({
        board,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()
  })
})

describe('bot-board sparse, extras, symbols, prototypes', () => {
  test('rejects holes at every level', () => {
    const board = makeEmptyBoard()
    delete board[5]
    expect(board).toHaveLength(40)
    expect(
      parseObservedBotBoard({
        board,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()

    const board2 = makeEmptyBoard()
    delete (board2[0] as unknown[])[3]
    expect(
      parseObservedBotBoard({
        board: board2,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()

    const sparseBoard: unknown[] = []
    sparseBoard.length = 40
    expect(
      parseObservedBotBoard({
        board: sparseBoard,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()
  })

  test('rejects unknown keys on record, falling, board, row', () => {
    const base = makeInitialInput() as Record<string, unknown>
    expect(parseObservedBotBoard({ ...base, junk: 1 })).toBeUndefined()
    expect(parseObservedBotBoard({ board: base.board, falling: base.falling })).toBeUndefined()
    expect(
      parseObservedBotBoard({
        board: base.board,
        falling: base.falling,
        piecesPlaced: 0,
        piecesplaced: 0,
      }),
    ).toBeUndefined()

    const falling = { type: 't', r: 0, x: 0, y: 0, hy: 0, extra: 1 } as unknown
    expect(
      parseObservedBotBoard({ board: makeEmptyBoard(), falling, piecesPlaced: 0 }),
    ).toBeUndefined()

    const board = makeEmptyBoard() as unknown as Record<string, unknown>
    board['extra'] = 1
    expect(
      parseObservedBotBoard({
        board,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()

    const board2 = makeEmptyBoard()
    ;(board2[0] as unknown as Record<string, unknown>)['extra'] = 1
    expect(
      parseObservedBotBoard({
        board: board2,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()
  })

  test('rejects symbols on every level', () => {
    const top = makeInitialInput() as Record<string | symbol, unknown>
    top[Symbol('s')] = 1
    expect(parseObservedBotBoard(top)).toBeUndefined()

    const falling = { type: 't', r: 0, x: 0, y: 0, hy: 0 } as Record<string | symbol, unknown>
    falling[Symbol('s')] = 1
    expect(
      parseObservedBotBoard({ board: makeEmptyBoard(), falling, piecesPlaced: 0 }),
    ).toBeUndefined()

    const board = makeEmptyBoard() as unknown as Record<string | symbol, unknown> & unknown[]
    ;(board as Record<symbol, unknown>)[Symbol('s')] = 1
    expect(
      parseObservedBotBoard({
        board,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()

    const board2 = makeEmptyBoard()
    ;(board2[0] as unknown as Record<symbol, unknown>)[Symbol('s')] = 1
    expect(
      parseObservedBotBoard({
        board: board2,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()
  })

  test('accepts null-prototype record and falling, rejects other prototypes', () => {
    const topNull = Object.assign(Object.create(null), makeInitialInput())
    expect(parseObservedBotBoard(topNull)).toBeDefined()
    const fallingNull = Object.assign(Object.create(null), { type: 't', r: 0, x: 0, y: 0, hy: 0 })
    expect(
      parseObservedBotBoard({ board: makeEmptyBoard(), falling: fallingNull, piecesPlaced: 0 }),
    ).toBeDefined()

    class Foo {
      board = makeEmptyBoard()
      falling = { type: 't', r: 0, x: 0, y: 0, hy: 0 }
      piecesPlaced = 0
    }
    expect(parseObservedBotBoard(new Foo())).toBeUndefined()
    expect(
      parseObservedBotBoard(Object.assign(Object.create({}), makeInitialInput())),
    ).toBeUndefined()
    const badFalling = Object.assign(Object.create({}), { type: 't', r: 0, x: 0, y: 0, hy: 0 })
    expect(
      parseObservedBotBoard({ board: makeEmptyBoard(), falling: badFalling, piecesPlaced: 0 }),
    ).toBeUndefined()
    expect(parseObservedBotBoard(Object.freeze(makeInitialInput()))).toBeDefined()
  })
})

describe('bot-board cycles and proxies', () => {
  test('rejects circular inputs without hanging', () => {
    const input = makeInitialInput() as Record<string, unknown>
    ;(input.board as unknown[][])[0]![0] = input.board as unknown as null
    expect(parseObservedBotBoard(input)).toBeUndefined()

    const cyclic: Record<string, unknown> = { hello: 1 }
    cyclic['self'] = cyclic
    expect(parseObservedBotBoard(cyclic)).toBeUndefined()

    const board = makeEmptyBoard() as unknown as unknown[]
    ;(board as unknown[])[0] = board
    expect(
      parseObservedBotBoard({
        board,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()
  })

  test('malicious proxy traps fail closed', () => {
    const valid = makeInitialInput()
    // A throwing `get` trap is never invoked: descriptors are used for every
    // read, so this proxy still parses (proving no getter was called).
    const throwingGet = new Proxy(valid, {
      get() {
        throw new Error('boom')
      },
    })
    expect(parseObservedBotBoard(throwingGet)).toBeDefined()
    const throwingDesc = new Proxy(valid, {
      getOwnPropertyDescriptor() {
        throw new Error('boom')
      },
    })
    expect(parseObservedBotBoard(throwingDesc)).toBeUndefined()
    const throwingKeys = new Proxy(valid, {
      ownKeys() {
        throw new Error('boom')
      },
    })
    expect(parseObservedBotBoard(throwingKeys)).toBeUndefined()
    const throwingProto = new Proxy(valid, {
      getPrototypeOf() {
        throw new Error('boom')
      },
    })
    expect(parseObservedBotBoard(throwingProto)).toBeUndefined()
    const revoked = Proxy.revocable(valid, {})
    revoked.revoke()
    expect(parseObservedBotBoard(revoked.proxy)).toBeUndefined()
  })

  test('rejects huge arrays without huge allocation', () => {
    const hugeBoard: unknown[] = []
    hugeBoard.length = 10_000_000
    expect(
      parseObservedBotBoard({
        board: hugeBoard,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()

    const board = makeEmptyBoard()
    board[0] = [] as unknown as unknown[]
    ;(board[0] as unknown[]).length = 5_000_000
    expect(
      parseObservedBotBoard({
        board,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()

    const sparse: unknown[] = []
    sparse.length = 5_000_000
    expect(
      parseObservedBotBoard({
        board: sparse,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        piecesPlaced: 0,
      }),
    ).toBeUndefined()
  })
})

describe('bot-board numeric bounds', () => {
  test('rejects NaN/Infinity and out-of-range coords', () => {
    for (const bad of [
      NaN,
      Infinity,
      -Infinity,
      -513,
      513,
      1000,
      -1000,
      '4' as unknown,
      null,
      undefined,
    ]) {
      for (const field of ['x', 'y', 'hy'] as const) {
        const falling = { type: 't', r: 0, x: 4, y: 20, hy: 20, [field]: bad } as unknown
        expect(
          parseObservedBotBoard({ board: makeEmptyBoard(), falling, piecesPlaced: 0 }),
        ).toBeUndefined()
      }
    }
    // Boundaries inclusive.
    for (const edge of [-512, 512, 0, -0, 24.800001, 19.528]) {
      const falling = { type: 't', r: 0, x: edge, y: edge, hy: edge }
      expect(
        parseObservedBotBoard({ board: makeEmptyBoard(), falling, piecesPlaced: 0 }),
      ).toBeDefined()
    }
    // Fractional x is structurally allowed (no physics claim).
    expect(
      parseObservedBotBoard({
        board: makeEmptyBoard(),
        falling: { type: 't', r: 0, x: 4.5, y: 1.25, hy: 2.75 },
        piecesPlaced: 0,
      }),
    ).toBeDefined()
  })

  test('rejects bad type and rotation', () => {
    for (const bad of ['', 'tt', 'ab', '1', '-', ' ', 0, null, undefined, {}, []]) {
      expect(
        parseObservedBotBoard({
          board: makeEmptyBoard(),
          falling: { type: bad, r: 0, x: 0, y: 0, hy: 0 },
          piecesPlaced: 0,
        }),
      ).toBeUndefined()
    }
    for (const bad of [-1, 4, 1.5, NaN, Infinity, -Infinity, '0' as unknown, null, undefined]) {
      expect(
        parseObservedBotBoard({
          board: makeEmptyBoard(),
          falling: { type: 't', r: bad, x: 0, y: 0, hy: 0 },
          piecesPlaced: 0,
        }),
      ).toBeUndefined()
    }
    for (const good of [0, 1, 2, 3]) {
      expect(
        parseObservedBotBoard({
          board: makeEmptyBoard(),
          falling: { type: 't', r: good, x: 0, y: 0, hy: 0 },
          piecesPlaced: 0,
        }),
      ).toBeDefined()
    }
  })

  test('rejects bad piecesPlaced', () => {
    for (const bad of [
      -1,
      1_000_001,
      1.5,
      NaN,
      Infinity,
      -Infinity,
      Number.MAX_SAFE_INTEGER + 1,
      '0' as unknown,
      null,
      undefined,
      {},
      [],
    ]) {
      expect(
        parseObservedBotBoard({
          board: makeEmptyBoard(),
          falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
          piecesPlaced: bad,
        }),
      ).toBeUndefined()
    }
    for (const good of [0, 1, 1_000_000]) {
      expect(
        parseObservedBotBoard({
          board: makeEmptyBoard(),
          falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
          piecesPlaced: good,
        }),
      ).toBeDefined()
    }
  })
})

describe('bot-board freeze and detachment', () => {
  test('output is deeply frozen and detached', () => {
    const input = makeAfterTInput()
    const first = parseObservedBotBoard(input)!
    const second = parseObservedBotBoard(input)!
    expect(first).toEqual(second)
    expect(first).not.toBe(second)
    expect(first.board).not.toBe(input.board)
    expect(first.board[0]).not.toBe((input.board as unknown[][])[0])
    expect(first.falling).not.toBe(input.falling)
    expect(Object.isFrozen(first)).toBe(true)
    expect(Object.isFrozen(first.board)).toBe(true)
    expect(Object.isFrozen(first.falling)).toBe(true)
    for (const row of first.board) expect(Object.isFrozen(row)).toBe(true)
    // Mutating the input after parsing does not affect the result.
    ;(input.board as unknown[][])[39]![4] = null
    ;(input.falling as Record<string, unknown>)['type'] = 'z'
    expect(first.board[39]![4]).toBe('t')
    expect(first.falling.type).toBe('i')
    expect(parseObservedBotBoard(makeAfterTInput())).toEqual(second)
  })

  test('does not mutate its input', () => {
    const input = makeInitialInput()
    const before = structuredClone(input)
    parseObservedBotBoard(input)
    parseObservedBotBoard(Object.freeze(input))
    expect(input).toEqual(before)
  })
})

describe('bot-board source honesty (no browser, no official claim)', () => {
  test('source is dependency-free and effect-free', async () => {
    const text = await Bun.file(new URL('./bot-board.ts', import.meta.url)).text()
    expect(text).not.toMatch(/^\s*import\s/m)
    expect(text).not.toMatch(/require\s*\(/)
    expect(text).not.toMatch(/fetch\s*\(/)
    expect(text).not.toMatch(/XMLHttpRequest/)
    expect(text).not.toMatch(/process\./)
    expect(text).not.toMatch(/Math\.random/)
  })

  test('source documents experimental scope, no simulation or complete bot', async () => {
    const text = await Bun.file(new URL('./bot-board.ts', import.meta.url)).text()
    expect(text).toMatch(/EXPERIMENTAL/)
    expect(text).toMatch(/no game simulation/i)
    expect(text).toMatch(/does not implement a complete bot/i)
    expect(text).toMatch(/unverified/i)
    expect(text).toMatch(/NOT the official schema/i)
    expect(text).not.toMatch(/AI completed/i)
    expect(text).not.toMatch(/official full schema/i)
  })
})
