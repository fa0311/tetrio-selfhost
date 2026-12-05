import { describe, expect, test } from 'bun:test'
import { dialogGuardExpression } from './bot-autojoin'
import { readObservedBotBoard, readObservedBotBoardWithToken } from './bot-board-reader'

const VALID_TOKEN = '0123456789abcdef0123456789abcdef'
const OTHER_TOKEN = 'fedcba9876543210fedcba9876543210'

const SERVER_PORT = 43911
const ORIGIN = `http://127.0.0.1:${SERVER_PORT}`

function makeEmptyBoard(): unknown[][] {
  return Array.from({ length: 40 }, () => Array.from({ length: 10 }, () => null as unknown))
}

function makeValidSnapshot(): Record<string, unknown> {
  const board = makeEmptyBoard()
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

type DialogMode =
  | 'hidden'
  | 'visible'
  | 'missing'
  | 'closed-rendered'
  | 'closed-with-child'
  | 'closed-interactive'

interface FakePage {
  origin: string
  dialog: DialogMode
  menusNull: boolean
  hidden: boolean
  menuType: string | null
  display: string
  visibility: string
  focused: boolean
  spectating: boolean
  bodyNull: boolean
  hook:
    | 'valid'
    | 'missing'
    | 'throws'
    | 'invalid'
    | 'null-value'
    | 'string-value'
    | 'valid-token'
    | 'missing-token'
    | 'bad-token'
    | 'uppercase-token'
    | 'short-token'
    | 'getter-token'
    | 'race'
    | 'throws-token'
    | 'invalid-token'
  hookCalls: number
}

function basePage(patch: Partial<FakePage> = {}): FakePage {
  return {
    origin: ORIGIN,
    dialog: 'hidden',
    menusNull: false,
    hidden: true,
    menuType: 'lobby',
    display: 'none',
    visibility: 'visible',
    focused: true,
    spectating: false,
    bodyNull: false,
    hook: 'valid',
    hookCalls: 0,
    ...patch,
  }
}

function executeExpression(expression: string, state: FakePage): unknown {
  const location = { origin: state.origin }
  const menus = state.menusNull
    ? null
    : {
        classList: { contains: (c: string) => (c === 'hidden' ? state.hidden : false) },
        getAttribute: (n: string) => (n === 'data-menu-type' ? state.menuType : null),
      }
  const document: Record<string, unknown> = {
    visibilityState: state.visibility,
    hasFocus: () => state.focused,
    body: state.bodyNull
      ? null
      : {
          classList: {
            contains: (c: string) => (c === 'room_spectating' ? state.spectating : false),
          },
        },
    querySelector: (selector: string) => {
      if (selector === '#dialogs') {
        if (state.dialog === 'missing') return null
        return {
          isDialog: true,
          classList: { contains: () => state.dialog.startsWith('closed-') },
          children: state.dialog === 'closed-with-child' ? [{}] : [],
          getClientRects: () => (state.dialog === 'hidden' ? [] : [{}]),
        }
      }
      if (selector === '#menus') return menus
      return null
    },
  }
  const getComputedStyle = (el: unknown) => {
    if (el === null || el === undefined) return { display: '', visibility: '' }
    if ((el as Record<string, unknown>).isDialog) {
      return {
        display: 'block',
        visibility: 'visible',
        opacity: state.dialog.startsWith('closed-') ? '0' : '1',
        pointerEvents: state.dialog === 'closed-interactive' ? 'auto' : 'none',
      }
    }
    if (el !== null && typeof el === 'object' && 'getAttribute' in (el as object)) {
      return { display: state.display, visibility: 'visible' }
    }
    return { display: 'block', visibility: 'visible' }
  }
  const fakeGlobal: Record<string, unknown> = {}
  const installToken = (fn: () => unknown, token: string): void => {
    Object.defineProperty(fn, '__DSH_LOCAL_ATTACH_TOKEN__', {
      value: token,
      writable: false,
      enumerable: false,
      configurable: false,
    })
  }
  if (state.hook === 'valid') {
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = () => {
      state.hookCalls += 1
      return structuredClone(makeValidSnapshot())
    }
  } else if (state.hook === 'valid-token') {
    const fn = () => {
      state.hookCalls += 1
      return structuredClone(makeValidSnapshot())
    }
    installToken(fn, VALID_TOKEN)
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = fn
  } else if (state.hook === 'missing-token') {
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = () => {
      state.hookCalls += 1
      return structuredClone(makeValidSnapshot())
    }
  } else if (state.hook === 'bad-token') {
    const fn = () => {
      state.hookCalls += 1
      return structuredClone(makeValidSnapshot())
    }
    installToken(fn, 'not-a-token!!')
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = fn
  } else if (state.hook === 'uppercase-token') {
    const fn = () => {
      state.hookCalls += 1
      return structuredClone(makeValidSnapshot())
    }
    installToken(fn, VALID_TOKEN.toUpperCase())
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = fn
  } else if (state.hook === 'short-token') {
    const fn = () => {
      state.hookCalls += 1
      return structuredClone(makeValidSnapshot())
    }
    installToken(fn, 'abc123')
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = fn
  } else if (state.hook === 'getter-token') {
    const fn = () => {
      state.hookCalls += 1
      return structuredClone(makeValidSnapshot())
    }
    Object.defineProperty(fn, '__DSH_LOCAL_ATTACH_TOKEN__', {
      enumerable: false,
      configurable: true,
      get(): string {
        return VALID_TOKEN
      },
    })
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = fn
  } else if (state.hook === 'race') {
    const replacement = () => {
      state.hookCalls += 1
      return structuredClone(makeValidSnapshot())
    }
    installToken(replacement, OTHER_TOKEN)
    const fn = () => {
      state.hookCalls += 1
      fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = replacement
      return structuredClone(makeValidSnapshot())
    }
    installToken(fn, VALID_TOKEN)
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = fn
  } else if (state.hook === 'throws-token') {
    const fn = (): unknown => {
      state.hookCalls += 1
      throw new Error('hook boom')
    }
    installToken(fn, VALID_TOKEN)
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = fn
  } else if (state.hook === 'invalid-token') {
    const fn = () => {
      state.hookCalls += 1
      return { junk: 1 }
    }
    installToken(fn, VALID_TOKEN)
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = fn
  } else if (state.hook === 'throws') {
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = () => {
      state.hookCalls += 1
      throw new Error('hook boom')
    }
  } else if (state.hook === 'invalid') {
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = () => {
      state.hookCalls += 1
      return { junk: 1 }
    }
  } else if (state.hook === 'null-value') {
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = () => {
      state.hookCalls += 1
      return null
    }
  } else if (state.hook === 'string-value') {
    fakeGlobal['__DSH_LOCAL_BOARD_V1__'] = () => {
      state.hookCalls += 1
      return 'not-a-board'
    }
  }
  const fn = new Function(
    'location',
    'document',
    'getComputedStyle',
    'globalThis',
    `return ${expression}`,
  )
  return (fn as (...args: unknown[]) => unknown)(location, document, getComputedStyle, fakeGlobal)
}

interface Call {
  method: string
  params: Record<string, unknown>
}

function fakeCdp(state: FakePage, calls: Call[]) {
  return {
    send: async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
      calls.push({ method, params: { ...params } })
      if (method !== 'Runtime.evaluate') return {}
      const expression = String(params?.expression ?? '')
      let value: unknown
      try {
        value = executeExpression(expression, state)
      } catch {
        return { exceptionDetails: { text: 'page threw' } }
      }
      if (typeof value === 'string') return { result: { type: 'string', value } }
      if (typeof value === 'undefined') return { result: { type: 'undefined' } }
      if (typeof value === 'boolean') return { result: { type: 'boolean', value } }
      return { result: { type: 'object', value } }
    },
  }
}

describe('bot-board-reader ready path (synthetic)', () => {
  test('ready page returns validated frozen detached snapshot with one evaluate', async () => {
    const state = basePage()
    const calls: Call[] = []
    const out = await readObservedBotBoard(fakeCdp(state, calls), SERVER_PORT)
    expect(state.hookCalls).toBe(1)
    expect(out).toBeDefined()
    expect(out!.piecesPlaced).toBe(1)
    expect(out!.falling).toEqual({ type: 'i', r: 0, x: 4, y: 19.528, hy: 20 })
    let nulls = 0
    let tCount = 0
    for (const row of out!.board) {
      expect(row).toHaveLength(10)
      for (const cell of row) {
        if (cell === null) nulls += 1
        else if (cell === 't') tCount += 1
      }
    }
    expect(out!.board).toHaveLength(40)
    expect(nulls).toBe(396)
    expect(tCount).toBe(4)
    expect(Object.isFrozen(out)).toBe(true)
    expect(Object.isFrozen(out!.board)).toBe(true)
    expect(Object.isFrozen(out!.falling)).toBe(true)
    // Exactly one Runtime.evaluate with returnByValue, never key events.
    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe('Runtime.evaluate')
    expect(calls[0]!.params).toMatchObject({ returnByValue: true })
    expect(typeof calls[0]!.params['expression']).toBe('string')
    expect(calls.some((c) => c.method.startsWith('Input.'))).toBe(false)
    expect(calls.some((c) => c.method === 'Input.dispatchKeyEvent')).toBe(false)
    // Detached: mutating the hook snapshot afterwards cannot affect output.
    expect(out!.board[39]![4]).toBe('t')
  })

  test('fixed expression carries exact origin, dialog guard, custom-game guard, hook', async () => {
    const state = basePage()
    const calls: Call[] = []
    await readObservedBotBoard(fakeCdp(state, calls), SERVER_PORT)
    const expr = String(calls[0]!.params['expression'])
    expect(expr).toContain(JSON.stringify(ORIGIN))
    expect(expr).toContain('location.origin')
    expect(expr).toContain(dialogGuardExpression())
    expect(expr).toContain('visibilityState')
    expect(expr).toContain('hasFocus()')
    expect(expr).toContain("contains('hidden')")
    expect(expr).toContain('data-menu-type')
    expect(expr).toContain("'lobby'")
    expect(expr).toContain('display')
    expect(expr).toContain('room_spectating')
    expect(expr).toContain('__DSH_LOCAL_BOARD_V1__')
    expect(expr).toContain("!== 'function'")
  })

  test('closed-rendered empty dialog still passes', async () => {
    const state = basePage({ dialog: 'closed-rendered' })
    const calls: Call[] = []
    const out = await readObservedBotBoard(fakeCdp(state, calls), SERVER_PORT)
    expect(out).toBeDefined()
    expect(state.hookCalls).toBe(1)
    expect(calls).toHaveLength(1)
  })
})

describe('bot-board-reader guards fail closed without hook', () => {
  test('foreign origin never calls hook', async () => {
    const state = basePage({ origin: 'https://example.com' })
    const calls: Call[] = []
    const out = await readObservedBotBoard(fakeCdp(state, calls), SERVER_PORT)
    expect(out).toBeUndefined()
    expect(state.hookCalls).toBe(0)
    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe('Runtime.evaluate')
  })

  test('each dialog/custom-game guard blocks the hook', async () => {
    const patches: Array<Partial<FakePage>> = [
      { dialog: 'missing' },
      { dialog: 'visible' },
      { dialog: 'closed-with-child' },
      { dialog: 'closed-interactive' },
      { menusNull: true },
      { hidden: false },
      { menuType: 'home' },
      { menuType: 'playmulti' },
      { menuType: 'none' },
      { menuType: null },
      { display: 'block' },
      { visibility: 'hidden' },
      { focused: false },
      { spectating: true },
      { bodyNull: true },
    ]
    for (const patch of patches) {
      const state = basePage(patch)
      const calls: Call[] = []
      const out = await readObservedBotBoard(fakeCdp(state, calls), SERVER_PORT)
      expect(out, JSON.stringify(patch)).toBeUndefined()
      expect(state.hookCalls, JSON.stringify(patch)).toBe(0)
      expect(calls).toHaveLength(1)
      expect(calls[0]!.method).toBe('Runtime.evaluate')
    }
  })
})

describe('bot-board-reader hook and result validation', () => {
  test('missing hook returns undefined', async () => {
    const state = basePage({ hook: 'missing' })
    const calls: Call[] = []
    expect(await readObservedBotBoard(fakeCdp(state, calls), SERVER_PORT)).toBeUndefined()
    expect(calls).toHaveLength(1)
  })

  test('throwing hook maps to exceptionDetails and returns undefined', async () => {
    const state = basePage({ hook: 'throws' })
    const calls: Call[] = []
    expect(await readObservedBotBoard(fakeCdp(state, calls), SERVER_PORT)).toBeUndefined()
    expect(state.hookCalls).toBe(1)
  })

  test('hook returning invalid board shapes returns undefined', async () => {
    for (const hook of ['invalid', 'null-value', 'string-value'] as const) {
      const state = basePage({ hook })
      const calls: Call[] = []
      expect(await readObservedBotBoard(fakeCdp(state, calls), SERVER_PORT)).toBeUndefined()
      expect(state.hookCalls).toBe(1)
      expect(calls).toHaveLength(1)
    }
  })

  test('malformed CDP results return undefined', async () => {
    const malformed: unknown[] = [
      { exceptionDetails: { text: 'boom' } },
      {},
      null,
      'x',
      [],
      { result: null },
      { result: [] },
      { result: {} },
      { result: { type: 123, value: 'x' } },
      { result: { type: 'object' } },
      { result: { type: 'boolean', value: true } },
      { result: { type: 'number', value: 1 } },
      { result: { type: 'undefined' } },
      { result: { type: 'string' } },
    ]
    for (const response of malformed) {
      const cdp = { send: async () => response }
      expect(await readObservedBotBoard(cdp, SERVER_PORT)).toBeUndefined()
    }
    // Invalid board object payload still fails via the validator.
    const badPayload = { send: async () => ({ result: { type: 'object', value: { junk: 1 } } }) }
    expect(await readObservedBotBoard(badPayload, SERVER_PORT)).toBeUndefined()
  })

  test('throwing transport and invalid cdp return undefined', async () => {
    const throwing = {
      send: async (): Promise<unknown> => {
        throw new Error('transport down')
      },
    }
    expect(await readObservedBotBoard(throwing, SERVER_PORT)).toBeUndefined()
    for (const bad of [null, undefined, {}, { send: 'x' }, { send: null }]) {
      expect(await readObservedBotBoard(bad as never, SERVER_PORT)).toBeUndefined()
    }
  })

  test('hostile CDP response and connection traps fail closed', async () => {
    const hostileResponse = new Proxy(
      {},
      {
        has() {
          throw new Error('bad response')
        },
      },
    )
    const hostileConnection = new Proxy(
      {},
      {
        get() {
          throw new Error('bad connection')
        },
      },
    )
    expect(
      await readObservedBotBoard({ send: async () => hostileResponse }, SERVER_PORT),
    ).toBeUndefined()
    expect(await readObservedBotBoard(hostileConnection as never, SERVER_PORT)).toBeUndefined()
  })

  test('invalid server port sends zero CDP commands', async () => {
    const invalidPorts: unknown[] = [
      0,
      -1,
      65536,
      1.5,
      NaN,
      Infinity,
      -Infinity,
      '80',
      null,
      undefined,
      {},
      [],
    ]
    for (const port of invalidPorts) {
      let sends = 0
      const cdp = {
        send: async (): Promise<unknown> => {
          sends += 1
          return { result: { type: 'string', value: 'bad-origin' } }
        },
      }
      expect(await readObservedBotBoard(cdp, port as never)).toBeUndefined()
      expect(sends).toBe(0)
    }
  })

  test('port boundaries 1 and 65535 each send exactly once', async () => {
    for (const port of [1, 65535]) {
      const state = basePage({ origin: `http://127.0.0.1:${port}` })
      const calls: Call[] = []
      const out = await readObservedBotBoard(fakeCdp(state, calls), port)
      expect(out).toBeDefined()
      expect(calls).toHaveLength(1)
      expect(String(calls[0]!.params['expression'])).toContain(
        JSON.stringify(`http://127.0.0.1:${port}`),
      )
    }
  })
})

describe('bot-board-reader token path (liveness hint, no proof)', () => {
  test('old reader ignores tokens: works with and without token hooks', async () => {
    for (const hook of ['valid', 'valid-token'] as const) {
      const state = basePage({ hook })
      const calls: Call[] = []
      const out = await readObservedBotBoard(fakeCdp(state, calls), SERVER_PORT)
      expect(out, hook).toBeDefined()
      expect(out!.piecesPlaced).toBe(1)
      expect(state.hookCalls).toBe(1)
      expect(calls).toHaveLength(1)
    }
  })

  test('token reader returns snapshot plus same 32-hex token with one evaluate', async () => {
    const state = basePage({ hook: 'valid-token' })
    const calls: Call[] = []
    const out = await readObservedBotBoardWithToken(fakeCdp(state, calls), SERVER_PORT)
    expect(out).toBeDefined()
    expect(out!.token).toBe(VALID_TOKEN)
    expect(out!.token).toMatch(/^[0-9a-f]{32}$/)
    expect(out!.snapshot.piecesPlaced).toBe(1)
    expect(out!.snapshot.falling).toEqual({ type: 'i', r: 0, x: 4, y: 19.528, hy: 20 })
    expect(Object.isFrozen(out!.snapshot)).toBe(true)
    // Exactly one bounded Runtime.evaluate, never key events.
    expect(calls).toHaveLength(1)
    expect(calls[0]!.method).toBe('Runtime.evaluate')
    expect(calls[0]!.params).toMatchObject({ returnByValue: true })
    const expr = String(calls[0]!.params['expression'])
    expect(expr).toContain(JSON.stringify(ORIGIN))
    expect(expr).toContain('location.origin')
    expect(expr).toContain(dialogGuardExpression())
    expect(expr).toContain('__DSH_LOCAL_BOARD_V1__')
    expect(expr).toContain('__DSH_LOCAL_ATTACH_TOKEN__')
    expect(expr).toContain('getOwnPropertyDescriptor')
    expect(expr).toContain('/^[0-9a-f]{32}$/')
    expect(state.hookCalls).toBe(1)
    expect(calls.some((c) => c.method.startsWith('Input.'))).toBe(false)
  })

  test('token reader enforces same origin/dialog/custom-game guards without calling hook', async () => {
    const guardPatches = [
      { dialog: 'missing' },
      { dialog: 'visible' },
      { menusNull: true },
      { hidden: false },
      { menuType: 'home' },
      { display: 'block' },
      { visibility: 'hidden' },
      { focused: false },
      { spectating: true },
      { bodyNull: true },
    ] as const
    // Foreign origin never calls the hook.
    {
      const foreign = basePage({ hook: 'valid-token', origin: 'https://example.com' })
      const foreignCalls: Call[] = []
      expect(
        await readObservedBotBoardWithToken(fakeCdp(foreign, foreignCalls), SERVER_PORT),
      ).toBeUndefined()
      expect(foreign.hookCalls).toBe(0)
      expect(foreignCalls).toHaveLength(1)
    }
    for (const patch of guardPatches) {
      const state = basePage({ hook: 'valid-token', ...(patch as object) })
      const calls: Call[] = []
      const out = await readObservedBotBoardWithToken(fakeCdp(state, calls), SERVER_PORT)
      expect(out, JSON.stringify(patch)).toBeUndefined()
      expect(state.hookCalls, JSON.stringify(patch)).toBe(0)
      expect(calls).toHaveLength(1)
    }
  })

  test('missing/malformed/getter tokens reject without leaking', async () => {
    for (const hook of [
      'missing',
      'missing-token',
      'bad-token',
      'uppercase-token',
      'short-token',
      'getter-token',
    ] as const) {
      const state = basePage({ hook })
      const calls: Call[] = []
      const out = await readObservedBotBoardWithToken(fakeCdp(state, calls), SERVER_PORT)
      expect(out, hook).toBeUndefined()
      expect(calls).toHaveLength(1)
      expect(calls[0]!.method).toBe('Runtime.evaluate')
    }
  })

  test('hook replacement race during call fails closed', async () => {
    const state = basePage({ hook: 'race' })
    const calls: Call[] = []
    const out = await readObservedBotBoardWithToken(fakeCdp(state, calls), SERVER_PORT)
    expect(out).toBeUndefined()
    expect(state.hookCalls).toBe(1)
    expect(calls).toHaveLength(1)
  })

  test('throwing/invalid snapshot with valid token still rejects', async () => {
    for (const hook of ['throws-token', 'invalid-token'] as const) {
      const state = basePage({ hook })
      const calls: Call[] = []
      const out = await readObservedBotBoardWithToken(fakeCdp(state, calls), SERVER_PORT)
      expect(out, hook).toBeUndefined()
      expect(calls).toHaveLength(1)
    }
    // Direct wrapper-level snapshot validation with a valid token.
    const mkBad = (payload: unknown) => {
      const calls: Call[] = []
      const cdp = {
        send: async (method: string, params?: Record<string, unknown>): Promise<unknown> => {
          calls.push({ method, params: { ...params } })
          if (method !== 'Runtime.evaluate') return {}
          return { result: { type: 'object', value: { snapshot: payload, token: VALID_TOKEN } } }
        },
      }
      return { calls, cdp }
    }
    for (const bad of [{ junk: 1 }, null, 'x', 0]) {
      const { calls, cdp } = mkBad(bad)
      expect(await readObservedBotBoardWithToken(cdp, SERVER_PORT)).toBeUndefined()
      expect(calls).toHaveLength(1)
    }
  })

  test('malformed/hostile wrapper values fail closed with max one eval', async () => {
    const goodSnapshot = makeValidSnapshot()
    const malformedWrappers: unknown[] = [
      { snapshot: goodSnapshot },
      { token: VALID_TOKEN },
      { snapshot: goodSnapshot, token: 123 },
      { snapshot: goodSnapshot, token: VALID_TOKEN.toUpperCase() },
      { snapshot: goodSnapshot, token: 'xyz' },
      { snapshot: goodSnapshot, token: VALID_TOKEN, extra: 1 },
      { snapshot: { junk: 1 }, token: VALID_TOKEN },
      null,
      'x',
      [],
    ]
    for (const wrapper of malformedWrappers) {
      const cdp = { send: async () => ({ result: { type: 'object', value: wrapper } }) }
      expect(
        await readObservedBotBoardWithToken(cdp, SERVER_PORT),
        JSON.stringify(wrapper)?.slice(0, 80),
      ).toBeUndefined()
    }
    // Getter traps on the wrapper fail closed.
    const getterWrapper: Record<string, unknown> = {}
    Object.defineProperty(getterWrapper, 'token', {
      enumerable: true,
      configurable: true,
      get(): string {
        throw new Error('evil token')
      },
    })
    Object.defineProperty(getterWrapper, 'snapshot', {
      enumerable: true,
      configurable: true,
      value: goodSnapshot,
    })
    expect(
      await readObservedBotBoardWithToken(
        { send: async () => ({ result: { type: 'object', value: getterWrapper } }) },
        SERVER_PORT,
      ),
    ).toBeUndefined()
    // Hostile CDP shapes fail closed.
    for (const response of [
      { exceptionDetails: { text: 'boom' } },
      {},
      { result: { type: 'string', value: 'bad-token' } },
      { result: { type: 'object' } },
    ]) {
      const cdp = { send: async () => response }
      expect(await readObservedBotBoardWithToken(cdp, SERVER_PORT)).toBeUndefined()
    }
    const throwing = {
      send: async (): Promise<unknown> => {
        throw new Error('down')
      },
    }
    expect(await readObservedBotBoardWithToken(throwing, SERVER_PORT)).toBeUndefined()
    // Invalid ports send zero commands.
    for (const port of [0, 65536, '80', null]) {
      let sends = 0
      const cdp = {
        send: async (): Promise<unknown> => {
          sends += 1
          return { result: { type: 'string', value: 'bad-origin' } }
        },
      }
      expect(await readObservedBotBoardWithToken(cdp, port as never)).toBeUndefined()
      expect(sends).toBe(0)
    }
  })

  test('token expression carries no foreign URLs, secrets, or keys', async () => {
    const state = basePage({ hook: 'valid-token' })
    const calls: Call[] = []
    await readObservedBotBoardWithToken(fakeCdp(state, calls), SERVER_PORT)
    const expr = String(calls[0]!.params['expression'])
    // The only URL allowed is the exact expected loopback origin literal.
    const stripped = expr.split(JSON.stringify(ORIGIN)).join('')
    expect(stripped).not.toMatch(/https?:\/\//)
    expect(stripped).not.toMatch(/ws:\/\//)
    expect(stripped).not.toMatch(/tetr\.io/i)
    expect(expr).not.toMatch(/secret/i)
    expect(expr).not.toMatch(/password/i)
    expect(expr).not.toMatch(/api[_-]?key/i)
  })
})

describe('bot-board-reader source honesty (no integration, no key events)', () => {
  test('module is read-only: no key/network/client wiring or import side effects', async () => {
    const text = await Bun.file(new URL('./bot-board-reader.ts', import.meta.url)).text()
    expect(text).not.toMatch(/Input\.dispatchKeyEvent/)
    expect(text).not.toMatch(/Input\.insertText/)
    expect(text).not.toMatch(/fetch\s*\(/)
    expect(text).not.toMatch(/XMLHttpRequest/)
    expect(text).not.toMatch(/WebSocket/)
    expect(text).not.toMatch(/connectLocalCdp\s*\(/)
    expect(text).not.toMatch(/process\./)
    expect(text).not.toMatch(/Math\.random/)
    expect(text).not.toMatch(/__DSH_LOCAL_BOARD_V1__\s*=(?![=>])/)
    expect(text).toContain('dialogGuardExpression')
    expect(text).toContain('parseObservedBotBoard')
  })

  test('source disclaims untrusted hook, isolation, races, heuristic scope', async () => {
    const text = await Bun.file(new URL('./bot-board-reader.ts', import.meta.url)).text()
    expect(text).toMatch(/untrusted/i)
    expect(text).toMatch(/network-isolated/i)
    expect(text).toMatch(/disposable/i)
    expect(text).toMatch(/stale/i)
    expect(text).toMatch(/manipulated/i)
    expect(text).toMatch(/cross-CDP/i)
    expect(text).toMatch(/not official/i)
    expect(text).toMatch(/authoritative/i)
    expect(text).toMatch(/no bot AI/i)
    expect(text).toMatch(/opt-in experimental transformer/i)
    expect(text).toMatch(/1MiB/)
    expect(text).toMatch(/liveness hint/)
    expect(text).toMatch(/forge/)
    expect(text).toMatch(/intercepted/)
    expect(text).toMatch(/proves nothing/)
    expect(text).toContain('__DSH_LOCAL_ATTACH_TOKEN__')
    expect(text).toContain('readObservedBotBoardWithToken')
  })
})
