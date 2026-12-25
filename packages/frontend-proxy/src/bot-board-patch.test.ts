import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseSync } from 'oxc-parser'
import {
  LOCAL_ATTACH_TOKEN_TAG,
  LOCAL_BOARD_TAG,
  patchLocalBoardObservation,
} from './bot-board-patch'

/**
 * bot-board-patch tests — EXPERIMENTAL local board observer patch.
 *
 * Covers only the pure source transform plus the dynamic behavior of the
 * exact text it inserts (evaluated against synthetic fixtures in this
 * sandbox): unique-anchor verification, origin + local-Ribbon socket gating,
 * fail-closed invalid input, and snapshot application without printing any
 * snapshot code excerpt.
 */

const ORIGIN = 'http://127.0.0.1:43893'
const RIBBON_URL = 'ws://127.0.0.1:43893/ribbon/local'

/** Minimal synthetic class carrying the exact anchor once. */
const FIXTURE = 'class G{_AttachLocal(e){const t=new v("keyboard",{socket:this._socket});return t}}'

const ANCHOR = '_AttachLocal(e){const t=new v("keyboard",{socket:this._socket});'

function parseClean(code: string): void {
  const parsed = parseSync('client.js', code)
  expect(parsed.errors).toEqual([])
}

function makeBoard(): unknown[][] {
  return Array.from({ length: 40 }, () => Array.from({ length: 10 }, () => null as unknown))
}

function makeLiveState(kind: 'initial' | 'afterT'): Record<string, unknown> {
  const board = makeBoard()
  if (kind === 'afterT') {
    board[39]![4] = 't'
    board[39]![5] = 't'
    board[39]![6] = 't'
    board[38]![5] = 't'
  }
  return {
    board,
    falling: {
      type: kind === 'initial' ? 't' : 'i',
      r: 0,
      x: 4,
      y: kind === 'initial' ? 24.800001 : 19.528,
      hy: kind === 'initial' ? 25 : 20,
      combo: 7,
    },
    stats: { piecesplaced: kind === 'initial' ? 0 : 1, apm: 3 },
    unknownTopLevel: [1, 2, 3],
  }
}

function makeSocket(overrides?: {
  readyState?: unknown
  url?: unknown
  noWs?: boolean
  wsGetter?: boolean
}): { wrapper: Record<string, unknown>; ws: Record<string, unknown> } {
  const ws: Record<string, unknown> = {
    readyState: overrides?.readyState ?? 1,
    url: overrides?.url ?? RIBBON_URL,
  }
  const wrapper: Record<string, unknown> = {}
  if (overrides?.wsGetter) {
    Object.defineProperty(wrapper, '_ws', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        throw new Error('must not invoke _ws accessor')
      },
    })
  } else if (!overrides?.noWs) {
    Object.defineProperty(wrapper, '_ws', {
      enumerable: true,
      configurable: true,
      writable: true,
      value: ws,
    })
  }
  return { wrapper, ws }
}

interface AttachWorld {
  loc: { origin: string }
  fakeGlobal: Record<string, unknown>
  stateCalls: { count: number }
  returned: unknown
}

function makeCounterCrypto(): { getRandomValues: (arr: Uint8Array) => Uint8Array } {
  let n = 0
  return {
    getRandomValues(arr: Uint8Array): Uint8Array {
      for (let i = 0; i < arr.length; i += 1) arr[i] = (n + i) & 0xff
      n += arr.length
      return arr
    },
  }
}

function attachForTest(
  patched: string,
  attachOrigin: string,
  holder: { current: unknown },
  socketWrapper: Record<string, unknown>,
  shared?: { loc: { origin: string }; fakeGlobal: Record<string, unknown> },
): AttachWorld {
  const loc = shared?.loc ?? { origin: attachOrigin }
  if (shared && loc.origin !== attachOrigin) loc.origin = attachOrigin
  const fakeGlobal = shared?.fakeGlobal ?? ({} as Record<string, unknown>)
  if (!('crypto' in fakeGlobal)) {
    fakeGlobal['crypto'] = makeCounterCrypto() as unknown as Record<string, unknown>
  }
  const stateCalls = { count: 0 }
  const gameObj: Record<string, unknown> = {}
  Object.defineProperty(gameObj, 'state', {
    enumerable: true,
    configurable: true,
    get(): unknown {
      stateCalls.count += 1
      return holder.current
    },
  })
  const ctor = function (_kind: unknown, _opts: unknown): unknown {
    return gameObj
  }
  const factory = new Function(
    'v',
    'k',
    'location',
    'globalThis',
    `${patched};return G;`,
  ) as unknown as (
    v: unknown,
    k: unknown,
    location: unknown,
    fakeGlobalThis: unknown,
  ) => new () => Record<string, unknown>
  const G = factory(ctor, ctor, loc, fakeGlobal)
  const inst = new G()
  inst['_socket'] = socketWrapper
  const returned = (inst['_AttachLocal'] as unknown as (arg: unknown) => unknown)({})
  return { loc, fakeGlobal, stateCalls, returned }
}

function attachGood(
  patched: string,
  holder: { current: unknown },
  origin = ORIGIN,
  socket?: Record<string, unknown>,
  shared?: { loc: { origin: string }; fakeGlobal: Record<string, unknown> },
): AttachWorld {
  return attachForTest(patched, origin, holder, socket ?? makeSocket().wrapper, shared)
}

function readerOf(world: AttachWorld): () => unknown {
  const fn = world.fakeGlobal[LOCAL_BOARD_TAG]
  expect(typeof fn).toBe('function')
  return fn as () => unknown
}

function readerAbsent(world: AttachWorld): void {
  expect(LOCAL_BOARD_TAG in world.fakeGlobal).toBe(false)
}

describe('patchLocalBoardObservation anchor and idempotence', () => {
  test.each(['v', 'k'])('patches the %s constructor once and installs a working reader', (name) => {
    const fixture = FIXTURE.replace('new v(', `new ${name}(`)
    const first = patchLocalBoardObservation(fixture, ORIGIN)
    expect(first.applied).toBe(true)
    expect(first.source).not.toBe(fixture)
    expect(first.source).toContain(LOCAL_BOARD_TAG)
    expect(first.source).toContain(JSON.stringify(ORIGIN))
    expect(first.source).toContain('"43893"')
    expect(first.source).toContain('location.origin')
    expect(first.source).toContain('/ribbon/')
    expect(first.source).toContain('readyState')
    parseClean(first.source)
    const holder = { current: makeLiveState('afterT') }
    expect(readerOf(attachGood(first.source, holder))()).toHaveProperty('piecesPlaced', 1)
    const second = patchLocalBoardObservation(first.source, ORIGIN)
    expect(second.applied).toBe(false)
    expect(second.source).toBe(first.source)
  })

  test('injected reader is zero-argument and touches t.state exactly once', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    expect(patched.split('t.state').length - 1).toBe(1)
    const holder = { current: makeLiveState('initial') }
    const world = attachGood(patched, holder)
    const reader = readerOf(world)
    expect(reader.length).toBe(0)
    reader()
    expect(world.stateCalls.count).toBe(1)
    reader()
    expect(world.stateCalls.count).toBe(2)
  })

  test('patched output performs no fetch, socket send, or synthetic input', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    expect(patched).not.toContain('fetch(')
    expect(patched).not.toContain('.send(')
    expect(patched).not.toContain('keyDown')
    expect(patched).not.toContain('dispatchKeyEvent')
    expect(patched).not.toContain('XMLHttpRequest')
    expect(patched).not.toContain('WebSocket')
  })
})

describe('dynamic observer behavior (synthetic live state)', () => {
  test('returns a fresh normalized copy and does not mutate or alias', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    const holder = { current: makeLiveState('afterT') }
    const world = attachGood(patched, holder)
    const reader = readerOf(world)
    const before = structuredClone(holder.current)

    const first = reader() as Record<string, unknown>
    const second = reader() as Record<string, unknown>
    expect(first).toEqual({
      board: (holder.current as Record<string, unknown[]>).board,
      falling: { type: 'i', r: 0, x: 4, y: 19.528, hy: 20 },
      piecesPlaced: 1,
    })
    expect(Object.keys(first).sort()).toEqual(['board', 'falling', 'piecesPlaced'])
    expect(Object.keys(first.falling as Record<string, unknown>).sort()).toEqual([
      'hy',
      'r',
      'type',
      'x',
      'y',
    ])
    // Fresh allocation every call: never the internal references.
    expect(first).not.toBe(second)
    expect(first).toEqual(second)
    expect(first.board).not.toBe((holder.current as Record<string, unknown>).board)
    expect((first.board as unknown[])[0]).not.toBe(
      ((holder.current as Record<string, unknown>).board as unknown[])[0],
    )
    expect(first.falling).not.toBe((holder.current as Record<string, unknown>).falling)
    // Unknown extras are ignored, never copied.
    expect(first.falling as Record<string, unknown>).not.toHaveProperty('combo')
    expect(first).not.toHaveProperty('stats')
    expect(first).not.toHaveProperty('unknownTopLevel')
    // Input untouched.
    expect(holder.current).toEqual(before)
    // Later input edits do not rewrite the earlier copy; later reads are fresh.
    const live = holder.current as Record<string, unknown>
    ;((live.board as unknown[][])[39]![4] as unknown) = null
    ;(live.falling as Record<string, unknown>)['type'] = 'z'
    expect((first.board as unknown[][])[39]![4]).toBe('t')
    expect((first.falling as Record<string, unknown>)['type']).toBe('i')
    ;((first.board as unknown[][])[0]![0] as unknown) = 'z'
    const third = reader() as Record<string, unknown>
    expect((third.board as unknown[][])[0]![0]).toBeNull()
  })

  test('accepts the initial snapshot shape and the piecesplaced alias', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    const holder = { current: makeLiveState('initial') }
    const reader = readerOf(attachGood(patched, holder))
    expect(reader()).toEqual({
      board: makeBoard(),
      falling: { type: 't', r: 0, x: 4, y: 24.800001, hy: 25 },
      piecesPlaced: 0,
    })
    // Camel-case alias is accepted when the observed lowercase key is absent.
    const aliased = makeLiveState('initial') as Record<string, Record<string, unknown>>
    delete (aliased.stats as Record<string, unknown>)['piecesplaced']
    ;(aliased.stats as Record<string, unknown>)['piecesPlaced'] = 2
    holder.current = aliased
    expect((reader() as Record<string, unknown>)['piecesPlaced']).toBe(2)
  })

  test('failed origins at install and invocation yield no hook or null', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    const holder = { current: makeLiveState('initial') }
    // Foreign origin at attach: hook is never published.
    readerAbsent(attachGood(patched, holder, 'https://example.com'))
    // Same-shape wrong-port origin at attach: hook is never published.
    readerAbsent(attachGood(patched, holder, 'http://127.0.0.1:9999'))
    // Exact origin installs; a later origin change fails the invocation.
    const world = attachGood(patched, holder)
    const reader = readerOf(world)
    expect(reader()).not.toBeNull()
    world.loc.origin = 'https://example.com'
    expect(reader()).toBeNull()
    world.loc.origin = ORIGIN
    expect(reader()).not.toBeNull()
  })

  test('distinct expected origins isolate installation', () => {
    const other = 'http://127.0.0.1:11111'
    const patchedOther = patchLocalBoardObservation(FIXTURE, other)
    expect(patchedOther.applied).toBe(true)
    expect(patchedOther.source).toContain(JSON.stringify(other))
    const holder = { current: makeLiveState('initial') }
    // A patch pinned to :11111 does not install under :43893.
    readerAbsent(attachGood(patchedOther.source, holder, ORIGIN))
    // It does install under its own origin with its own Ribbon URL.
    const world = attachForTest(
      patchedOther.source,
      other,
      holder,
      makeSocket({ url: 'ws://127.0.0.1:11111/ribbon/x' }).wrapper,
    )
    expect(readerOf(world)()).not.toBeNull()
  })
})

describe('socket-gated local use (wrapper own _ws, readyState, Ribbon URL)', () => {
  test('installs and reads with a connected local Ribbon socket', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    for (const url of [
      'ws://127.0.0.1:43893/ribbon/local',
      'ws://127.0.0.1:43893/ribbon/local?x=1&y=2',
      'ws://127.0.0.1:43893/ribbon/',
    ]) {
      const holder = { current: makeLiveState('initial') }
      const reader = readerOf(attachGood(patched, holder, ORIGIN, makeSocket({ url }).wrapper))
      expect(reader()).not.toBeNull()
    }
  })

  test('official, foreign, wrong-port, wrong-path, and malformed URLs publish no hook', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    for (const url of [
      'wss://tetr.io/ribbon/local',
      'wss://127.0.0.1:43893/ribbon/local',
      'ws://127.0.0.1:43893/game/local',
      'ws://127.0.0.1:43893/',
      'ws://127.0.0.1:9999/ribbon/local',
      'ws://192.168.1.10:43893/ribbon/local',
      'http://127.0.0.1:43893/ribbon/local',
      'not a url',
      '',
    ]) {
      const holder = { current: makeLiveState('initial') }
      readerAbsent(attachGood(patched, holder, ORIGIN, makeSocket({ url }).wrapper))
    }
  })

  test('unconnected sockets publish no hook', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    for (const readyState of [0, 2, 3]) {
      const holder = { current: makeLiveState('initial') }
      readerAbsent(attachGood(patched, holder, ORIGIN, makeSocket({ readyState }).wrapper))
    }
    // Missing _ws, non-object _ws, and accessor _ws publish no hook.
    const holder = { current: makeLiveState('initial') }
    readerAbsent(attachGood(patched, holder, ORIGIN, makeSocket({ noWs: true }).wrapper))
    readerAbsent(attachGood(patched, holder, ORIGIN, { _ws: 'ws://127.0.0.1:43893/ribbon/local' }))
    let accessorCalls = 0
    const sneaky: Record<string, unknown> = {}
    Object.defineProperty(sneaky, '_ws', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        accessorCalls += 1
        return { readyState: 1, url: RIBBON_URL }
      },
    })
    readerAbsent(attachGood(patched, holder, ORIGIN, sneaky))
    expect(accessorCalls).toBe(0)
  })

  test('a socket that drops after install turns invocations null', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    const holder = { current: makeLiveState('initial') }
    const { wrapper, ws } = makeSocket()
    const world = attachGood(patched, holder, ORIGIN, wrapper)
    const reader = readerOf(world)
    expect(reader()).not.toBeNull()
    ws['readyState'] = 3
    expect(reader()).toBeNull()
    ws['readyState'] = 1
    expect(reader()).not.toBeNull()
    ws['url'] = 'ws://127.0.0.1:43893/game/other'
    expect(reader()).toBeNull()
  })
})

describe('stale-hook safety (ownership mark, neutralize, replace)', () => {
  test('a later attach with an invalid socket removes an owned stale hook', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    const shared = { loc: { origin: ORIGIN }, fakeGlobal: {} as Record<string, unknown> }
    const holder1 = { current: makeLiveState('initial') }
    const first = readerOf(attachGood(patched, holder1, ORIGIN, makeSocket().wrapper, shared))
    expect(first()).not.toBeNull()
    // The next attach sees a foreign socket: the owned hook must go away.
    const holder2 = { current: makeLiveState('afterT') }
    attachGood(
      patched,
      holder2,
      ORIGIN,
      makeSocket({ url: 'ws://example.invalid/ribbon/x' }).wrapper,
      shared,
    )
    expect(LOCAL_BOARD_TAG in shared.fakeGlobal).toBe(false)
  })

  test('a later valid attach replaces the hook with a fresh closure', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    const shared = { loc: { origin: ORIGIN }, fakeGlobal: {} as Record<string, unknown> }
    const holder1 = { current: makeLiveState('initial') }
    const first = readerOf(attachGood(patched, holder1, ORIGIN, makeSocket().wrapper, shared))
    expect((first() as Record<string, unknown>)['piecesPlaced']).toBe(0)
    const holder2 = { current: makeLiveState('afterT') }
    const second = readerOf(attachGood(patched, holder2, ORIGIN, makeSocket().wrapper, shared))
    expect(second).not.toBe(first)
    const out = second() as Record<string, unknown>
    expect(out['piecesPlaced']).toBe(1)
    expect((out['falling'] as Record<string, unknown>)['type']).toBe('i')
  })

  test('foreign globals are never deleted or overwritten', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    const shared = { loc: { origin: ORIGIN }, fakeGlobal: {} as Record<string, unknown> }
    const foreign = function (): unknown {
      return 'foreign'
    }
    shared.fakeGlobal[LOCAL_BOARD_TAG] = foreign
    const holder = { current: makeLiveState('initial') }
    // A bad socket leaves the foreign value alone.
    attachGood(
      patched,
      holder,
      ORIGIN,
      makeSocket({ url: 'ws://example.invalid/ribbon/x' }).wrapper,
      shared,
    )
    expect(shared.fakeGlobal[LOCAL_BOARD_TAG]).toBe(foreign)
    // A good socket does not overwrite the foreign occupant either.
    attachGood(patched, holder, ORIGIN, makeSocket().wrapper, shared)
    expect(shared.fakeGlobal[LOCAL_BOARD_TAG]).toBe(foreign)
  })
})

describe('match attach token (opaque liveness hint, forgeable, no proof)', () => {
  test('patched source mints one token per attach with exact crypto call, no leaks', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    expect(patched).toContain(LOCAL_ATTACH_TOKEN_TAG)
    expect(patched).toContain('globalThis.crypto.getRandomValues(new Uint8Array(16))')
    expect(patched.split('getRandomValues').length - 1).toBe(1)
    expect(patched).toContain('writable:false')
    expect(patched).not.toContain('console.log')
    expect(patched).not.toContain('localStorage')
    expect(patched).not.toContain('fetch(')
    expect(patched).not.toContain('.send(')
    // No extra globals: only the board tag is published on globalThis.
    expect(
      patched.split('globalThis["' + LOCAL_BOARD_TAG + '"]').length - 1,
    ).toBeGreaterThanOrEqual(1)
    expect(patched).not.toContain('globalThis["' + LOCAL_ATTACH_TOKEN_TAG + '"]')
  })

  test('hook result shape stays exactly {board,falling,piecesPlaced} with no token inside', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    const holder = { current: makeLiveState('initial') }
    const reader = readerOf(attachGood(patched, holder))
    const out = reader() as Record<string, unknown>
    expect(Object.keys(out).sort()).toEqual(['board', 'falling', 'piecesPlaced'])
    expect(out).not.toHaveProperty(LOCAL_ATTACH_TOKEN_TAG)
  })

  test('two valid attaches mint different 32-hex tokens with non-writable own descriptor', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    const shared = { loc: { origin: ORIGIN }, fakeGlobal: {} as Record<string, unknown> }
    const holder1 = { current: makeLiveState('initial') }
    const first = readerOf(attachGood(patched, holder1, ORIGIN, makeSocket().wrapper, shared))
    const secondHolder = { current: makeLiveState('afterT') }
    const second = readerOf(attachGood(patched, secondHolder, ORIGIN, makeSocket().wrapper, shared))
    expect(second).not.toBe(first)
    const d1 = Object.getOwnPropertyDescriptor(first as object, LOCAL_ATTACH_TOKEN_TAG)
    const d2 = Object.getOwnPropertyDescriptor(second as object, LOCAL_ATTACH_TOKEN_TAG)
    expect(d1).toBeDefined()
    expect(d2).toBeDefined()
    expect(d1!.writable).toBe(false)
    expect(d2!.writable).toBe(false)
    expect('value' in d1! && 'value' in d2!).toBe(true)
    expect(d1!.get).toBeUndefined()
    expect(d1!.set).toBeUndefined()
    const t1 = (d1 as PropertyDescriptor).value as unknown
    const t2 = (d2 as PropertyDescriptor).value as unknown
    expect(typeof t1).toBe('string')
    expect(typeof t2).toBe('string')
    expect(t1).toMatch(/^[0-9a-f]{32}$/)
    expect(t2).toMatch(/^[0-9a-f]{32}$/)
    expect(t1).not.toBe(t2)
    // Deterministic counter stub: first attach 00..0f, second 10..1f.
    expect(t1).toBe('000102030405060708090a0b0c0d0e0f')
    expect(t2).toBe('101112131415161718191a1b1c1d1e1f')
    // Hook still returns a snapshot; token is not inside the snapshot.
    expect((second() as Record<string, unknown>)['piecesPlaced']).toBe(1)
  })

  test('failed crypto (absent/throws/invalid) installs nothing and neutralizes owned hook', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    // Absent crypto on a fresh world installs nothing.
    {
      const fresh = { loc: { origin: ORIGIN }, fakeGlobal: {} as Record<string, unknown> }
      delete (fresh.fakeGlobal as Record<string, unknown>)['crypto']
      // Prevent the default stub: mark presence with an absent value.
      fresh.fakeGlobal['crypto'] = undefined as unknown as Record<string, unknown>
      const holder = { current: makeLiveState('initial') }
      attachForTest(patched, ORIGIN, holder, makeSocket().wrapper, fresh)
      expect(LOCAL_BOARD_TAG in fresh.fakeGlobal).toBe(false)
    }
    // Throwing getRandomValues neutralizes a previously-owned hook.
    {
      const shared = { loc: { origin: ORIGIN }, fakeGlobal: {} as Record<string, unknown> }
      const holder1 = { current: makeLiveState('initial') }
      readerOf(attachGood(patched, holder1, ORIGIN, makeSocket().wrapper, shared))
      expect(LOCAL_BOARD_TAG in shared.fakeGlobal).toBe(true)
      shared.fakeGlobal['crypto'] = {
        getRandomValues(): Uint8Array {
          throw new Error('crypto down')
        },
      } as unknown as Record<string, unknown>
      const holder2 = { current: makeLiveState('afterT') }
      attachForTest(patched, ORIGIN, holder2, makeSocket().wrapper, shared)
      expect(LOCAL_BOARD_TAG in shared.fakeGlobal).toBe(false)
    }
    // Invalid byte sequences (wrong length / out of range / non-object) neutralize.
    for (const bad of [
      (_arr: Uint8Array) => new Uint8Array(8),
      (_arr: Uint8Array) => ({ length: 16 }) as unknown as Uint8Array,
      (_arr: Uint8Array) => null as unknown as Uint8Array,
    ]) {
      const shared = { loc: { origin: ORIGIN }, fakeGlobal: {} as Record<string, unknown> }
      const holder1 = { current: makeLiveState('initial') }
      readerOf(attachGood(patched, holder1, ORIGIN, makeSocket().wrapper, shared))
      shared.fakeGlobal['crypto'] = {
        getRandomValues: (arr: Uint8Array) => bad(arr),
      } as unknown as Record<string, unknown>
      const holder2 = { current: makeLiveState('afterT') }
      attachForTest(patched, ORIGIN, holder2, makeSocket().wrapper, shared)
      expect(LOCAL_BOARD_TAG in shared.fakeGlobal).toBe(false)
    }
  })

  test('failed crypto never touches a foreign occupant', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    const shared = { loc: { origin: ORIGIN }, fakeGlobal: {} as Record<string, unknown> }
    const foreign = function (): unknown {
      return 'foreign'
    }
    shared.fakeGlobal[LOCAL_BOARD_TAG] = foreign
    shared.fakeGlobal['crypto'] = {
      getRandomValues(): Uint8Array {
        throw new Error('down')
      },
    } as unknown as Record<string, unknown>
    const holder = { current: makeLiveState('initial') }
    attachForTest(patched, ORIGIN, holder, makeSocket().wrapper, shared)
    expect(shared.fakeGlobal[LOCAL_BOARD_TAG]).toBe(foreign)
  })

  test('origin guards still gate token installs (foreign origin publishes nothing)', () => {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    const holder = { current: makeLiveState('initial') }
    readerAbsent(attachGood(patched, holder, 'https://example.com'))
    // No token global is ever created.
    const world = attachGood(patched, holder)
    expect(LOCAL_ATTACH_TOKEN_TAG in world.fakeGlobal).toBe(false)
    // Token lives only on the function, never as an extra global.
    // (The board tag is defined non-enumerable, so use getOwnPropertyNames.)
    expect(Object.getOwnPropertyNames(world.fakeGlobal).sort()).toEqual(
      [LOCAL_BOARD_TAG, 'crypto'].sort(),
    )
  })
})

describe('invalid origins fail closed before parsing', () => {
  test('rejects non-loopback, malformed, and non-string origins unchanged', () => {
    for (const bad of [
      '',
      'https://example.com',
      'http://localhost:43893',
      'http://127.0.0.1:43893/',
      'http://127.0.0.1:43893?x=1',
      'http://127.0.0.1:43893#x',
      'http://127.0.0.1:0',
      'http://127.0.0.1:65536',
      'http://127.0.0.1:08080',
      'http://127.0.0.1:-1',
      'ws://127.0.0.1:43893',
      'http://127.0.0.1:abc',
      'http://127.0.0.1:43893/ribbon',
      null,
      undefined,
      123,
      {},
    ]) {
      const result = patchLocalBoardObservation(FIXTURE, bad as unknown as string)
      expect(result.applied).toBe(false)
      expect(result.source).toBe(FIXTURE)
    }
  })

  test('rejects a bad origin even when the source is unparsable', () => {
    const broken = 'class G{_AttachLocal(e){const t=new v('
    const result = patchLocalBoardObservation(broken, 'https://example.com')
    expect(result.applied).toBe(false)
    expect(result.source).toBe(broken)
  })
})

describe('malformed live data returns null', () => {
  function readWith(current: unknown): unknown {
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    const holder = { current }
    return readerOf(attachGood(patched, holder))()
  }

  test('rejects missing, non-array, and wrongly-sized boards', () => {
    const good = () => makeLiveState('initial') as Record<string, unknown>
    const noBoard = good()
    delete noBoard['board']
    expect(readWith(noBoard)).toBeNull()
    for (const bad of [null, 'x', 0, {}, { length: 40 }]) {
      const state = good()
      state['board'] = bad
      expect(readWith(state)).toBeNull()
    }
    for (const n of [0, 1, 39, 41]) {
      const state = good()
      state['board'] = Array.from({ length: n }, () => Array.from({ length: 10 }, () => null))
      expect(readWith(state)).toBeNull()
    }
    const shortRow = good()
    ;((shortRow['board'] as unknown[][])[17] as unknown) = Array.from({ length: 9 }, () => null)
    expect(readWith(shortRow)).toBeNull()
  })

  test('rejects sparse boards and non-primitive cells', () => {
    const hole = makeLiveState('initial') as Record<string, unknown>
    delete (hole['board'] as unknown[][])[5]
    expect(readWith(hole)).toBeNull()
    const cellHole = makeLiveState('initial') as Record<string, unknown>
    delete ((cellHole['board'] as unknown[][])[0] as unknown[])[3]
    expect(readWith(cellHole)).toBeNull()
    for (const bad of ['tt', '', '1', 0, 1, true, {}, [], ['t']]) {
      const state = makeLiveState('initial') as Record<string, unknown>
      ;((state['board'] as unknown[][])[0]![0] as unknown) = bad
      expect(readWith(state)).toBeNull()
    }
  })

  test('reports received garbage cells instead of rejecting the board', () => {
    // The client stores received garbage as "gb" and dark garbage as "gbd".
    const state = makeLiveState('initial') as Record<string, unknown>
    const rows = state['board'] as unknown[][]
    rows[39] = ['gb', 'gb', 'gb', null, 'gb', 'gb', 'gb', 'gb', 'gb', 'gb']
    rows[38] = ['gbd', null, 'gbd', 'gbd', 'gbd', 'gbd', 'gbd', 'gbd', 'gbd', 'gbd']
    const read = readWith(state) as { board: unknown[][] }
    expect(read.board[39]).toEqual(['g', 'g', 'g', null, 'g', 'g', 'g', 'g', 'g', 'g'])
    expect(read.board[38]).toEqual(['d', null, 'd', 'd', 'd', 'd', 'd', 'd', 'd', 'd'])
  })

  test('rejects accessors and throwing data without invoking them', () => {
    // Board index getter is never called.
    let rowCalls = 0
    const board = makeBoard()
    Object.defineProperty(board, '0', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        rowCalls += 1
        return Array.from({ length: 10 }, () => null)
      },
    })
    expect(
      readWith({
        board,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        stats: { piecesplaced: 0 },
      }),
    ).toBeNull()
    expect(rowCalls).toBe(0)
    // Cell getter is never called.
    let cellCalls = 0
    const board2 = makeBoard()
    Object.defineProperty(board2[0]!, '0', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        cellCalls += 1
        return null
      },
    })
    expect(
      readWith({
        board: board2,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        stats: { piecesplaced: 0 },
      }),
    ).toBeNull()
    expect(cellCalls).toBe(0)
    // Falling field getter is never called.
    let typeCalls = 0
    const falling: Record<string, unknown> = { r: 0, x: 0, y: 0, hy: 0 }
    Object.defineProperty(falling, 'type', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        typeCalls += 1
        return 't'
      },
    })
    expect(readWith({ board: makeBoard(), falling, stats: { piecesplaced: 0 } })).toBeNull()
    expect(typeCalls).toBe(0)
    // Throwing state getter and throwing descriptor traps fail closed.
    const throwing = {}
    Object.defineProperty(throwing, 'state', {
      enumerable: true,
      configurable: true,
      get(): unknown {
        throw new Error('evil state')
      },
    })
    const patched = patchLocalBoardObservation(FIXTURE, ORIGIN).source
    const holder = { current: throwing }
    expect(readerOf(attachGood(patched, holder))()).toBeNull()
    const trapBoard = new Proxy(makeBoard(), {
      getOwnPropertyDescriptor(): PropertyDescriptor {
        throw new Error('evil trap')
      },
    })
    expect(
      readWith({
        board: trapBoard,
        falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 },
        stats: { piecesplaced: 0 },
      }),
    ).toBeNull()
  })

  test('rejects bad falling fields and bad piecesplaced', () => {
    const withFalling = (falling: unknown) =>
      readWith({ board: makeBoard(), falling, stats: { piecesplaced: 0 } })
    expect(withFalling(null)).toBeNull()
    expect(withFalling([])).toBeNull()
    const missing = { r: 0, x: 0, y: 0, hy: 0 }
    expect(withFalling(missing)).toBeNull()
    for (const bad of ['', 'tt', '1', 0, null]) {
      expect(withFalling({ type: bad, r: 0, x: 0, y: 0, hy: 0 })).toBeNull()
    }
    for (const bad of [-1, 4, 1.5, NaN]) {
      expect(withFalling({ type: 't', r: bad, x: 0, y: 0, hy: 0 })).toBeNull()
    }
    for (const field of ['x', 'y', 'hy'] as const) {
      for (const bad of [NaN, Infinity, -Infinity, 513, -513, '4', null]) {
        expect(withFalling({ type: 't', r: 0, x: 0, y: 0, hy: 0, [field]: bad })).toBeNull()
      }
    }
    const withPieces = (stats: unknown) =>
      readWith({ board: makeBoard(), falling: { type: 't', r: 0, x: 0, y: 0, hy: 0 }, stats })
    expect(withPieces(null)).toBeNull()
    expect(withPieces({})).toBeNull()
    for (const bad of [-1, 1_000_001, 1.5, NaN, '0', null]) {
      expect(withPieces({ piecesplaced: bad })).toBeNull()
    }
  })
})

describe('anchor uniqueness, scope, and conflicting tags', () => {
  test('rejects duplicates unchanged', () => {
    const duplicated = FIXTURE + FIXTURE
    const result = patchLocalBoardObservation(duplicated, ORIGIN)
    expect(result.applied).toBe(false)
    expect(result.source).toBe(duplicated)
  })

  test.each(['v', 'k'])('rejects a %s method with either anchor in a comment', (name) => {
    const fixture = FIXTURE.replace('new v(', `new ${name}(`)
    for (const other of ['v', 'k']) {
      const source = `${fixture} // ${ANCHOR.replace('new v(', `new ${other}(`)}`
      expect(patchLocalBoardObservation(source, ORIGIN)).toEqual({ source, applied: false })
    }
  })

  test('follows minifier renames of the class, parameter, and game variable', () => {
    // 20261220 renamed the game class to `w`; later builds may rename more.
    for (const source of [
      FIXTURE.replace('new v(', 'new w('),
      FIXTURE.replace('_AttachLocal(e)', '_AttachLocal(x)'),
      FIXTURE.replace('const t=', 'const g=').replace('return t', 'return g'),
    ]) {
      const result = patchLocalBoardObservation(source, ORIGIN)
      expect(result.applied).toBe(true)
      expect(parseSync('client.js', result.source).errors).toEqual([])
    }
    const renamed = FIXTURE.replace('const t=', 'const g=').replace('return t', 'return g')
    expect(patchLocalBoardObservation(renamed, ORIGIN).source).toContain('__dshSt=g.state')
  })

  test('ignores the anchor inside comments and string literals', () => {
    const commentOnly = `// ${ANCHOR}\nclass A{}`
    const commentResult = patchLocalBoardObservation(commentOnly, ORIGIN)
    expect(commentResult.applied).toBe(false)
    expect(commentResult.source).toBe(commentOnly)
    const stringOnly = `const s = '${ANCHOR}';class A{}`
    const stringResult = patchLocalBoardObservation(stringOnly, ORIGIN)
    expect(stringResult.applied).toBe(false)
    expect(stringResult.source).toBe(stringOnly)
  })

  test('rejects near-miss shapes without changing text', () => {
    const variants = [
      FIXTURE.replace('"keyboard"', '"gamepad"'),
      FIXTURE.replace('const t=', 'let t='),
      FIXTURE.replace('_AttachLocal(e)', '_AttachLocal(...e)'),
      FIXTURE.replace('_AttachLocal(e)', '_AttachLocal(e,m)'),
      FIXTURE.replace('this._socket}', 'this._socket2}'),
      FIXTURE.replace('});', '})'),
      FIXTURE.replace('class G', 'class Q'),
    ]
    // The class rename keeps the anchor but changes nothing verifiable: it
    // must still apply (name is irrelevant); the rest must fail closed.
    for (const source of variants.slice(0, 6)) {
      const result = patchLocalBoardObservation(source, ORIGIN)
      expect(result.applied).toBe(false)
      expect(result.source).toBe(source)
    }
    const renamed = patchLocalBoardObservation(variants[6] as string, ORIGIN)
    expect(renamed.applied).toBe(true)
  })

  test('rejects same-named definitions in other scopes', () => {
    const fnScope = `${FIXTURE}function _AttachLocal(e){return 1}`
    expect(patchLocalBoardObservation(fnScope, ORIGIN)).toEqual({ source: fnScope, applied: false })
    const objScope = `${FIXTURE}const o={_AttachLocal(e){return 1}}`
    expect(patchLocalBoardObservation(objScope, ORIGIN)).toEqual({
      source: objScope,
      applied: false,
    })
    const getterScope = `${FIXTURE}class B{get _AttachLocal(){return 1}}`
    expect(patchLocalBoardObservation(getterScope, ORIGIN)).toEqual({
      source: getterScope,
      applied: false,
    })
  })

  test('conflicting global tag fails closed', () => {
    const tagged = `${FIXTURE};globalThis.__DSH_LOCAL_BOARD_V1__=function(){return null}`
    expect(patchLocalBoardObservation(tagged, ORIGIN)).toEqual({ source: tagged, applied: false })
    const commentTagged = `${FIXTURE}// __DSH_LOCAL_BOARD_V1__`
    expect(patchLocalBoardObservation(commentTagged, ORIGIN)).toEqual({
      source: commentTagged,
      applied: false,
    })
  })

  test('rejects unparsable input unchanged', () => {
    for (const broken of ['', 'const = ;', 'class G{_AttachLocal(e){const t=new v(']) {
      const result = patchLocalBoardObservation(broken, ORIGIN)
      expect(result.applied).toBe(false)
      expect(result.source).toBe(broken)
    }
  })
})

const snapshotPath = resolve(import.meta.dir, '../../../.tetrio-selfhost/client.json')

describe.skipIf(!existsSync(snapshotPath))('downloaded snapshot (local file only)', () => {
  test('patch applies to the saved bundle without excerpting its code', async () => {
    const snapshot = await readFile(snapshotPath, 'utf8')
    const parsed = JSON.parse(snapshot) as {
      origin?: unknown
      client?: { scripts?: Array<{ path?: unknown; source?: unknown }> }
    }
    const expected = parsed.origin
    expect(typeof expected).toBe('string')
    const bundle = parsed.client?.scripts?.find((script) => script.path === '/js/tetrio.js')?.source
    expect(typeof bundle).toBe('string')
    if (typeof bundle !== 'string' || typeof expected !== 'string') {
      throw new Error('Downloaded game bundle is missing')
    }
    // No network and no credentials are involved: the bundle above came from
    // a local snapshot file only.
    const patched = patchLocalBoardObservation(bundle, expected)
    expect(patched.applied).toBe(true)
    expect(patched.source).toContain(LOCAL_BOARD_TAG)
    expect(patched.source).toContain(JSON.stringify(expected))
    parseClean(patched.source)
    const again = patchLocalBoardObservation(patched.source, expected)
    expect(again.applied).toBe(false)
    expect(again.source).toBe(patched.source)
  })
})

describe('bot-board-patch source honesty (experimental, opt-in, unverified)', () => {
  test('source documents scope, evidence, gating, and lifecycle limits', async () => {
    const text = await Bun.file(new URL('./bot-board-patch.ts', import.meta.url)).text()
    expect(text).toMatch(/EXPERIMENTAL/)
    expect(text).toMatch(/opt-in/)
    expect(text).toMatch(/pure OXC/)
    expect(text).toContain('serving on `127.0.0.1`')
    expect(text).toMatch(/unverified/)
    expect(text).toMatch(/rematch/)
    expect(text).toMatch(/not AI/)
    expect(text).toMatch(/No promises/)
    expect(text).toMatch(/CDP reader/)
    expect(text).toMatch(/can have effects/)
    expect(text).toMatch(/one game reference/)
    expect(text).toMatch(/stale/)
    expect(text).toMatch(/foreign/)
    expect(text).toMatch(/ownership/)
    expect(text).toMatch(/location\.origin/)
    expect(text).toMatch(/configurable/)
    expect(text).toMatch(/getOwnPropertyDescriptor/)
    expect(text).toMatch(/\/ribbon\//)
    expect(text).toMatch(/readyState/)
    expect(text).toContain('oxc-parser')
    expect(text).toMatch(/__DSH_LOCAL_ATTACH_TOKEN__/)
    expect(text).toMatch(/getRandomValues/)
    expect(text).toMatch(/liveness hint/)
    expect(text).toMatch(/forge/)
    expect(text).toMatch(/intercepted/)
    expect(text).toMatch(/proves nothing|never proof|not.*proof/i)
    expect(text).not.toMatch(/proof of.*match/i)
    expect(text).toMatch(/\/abort/)
  })

  test('source performs no fetch, socket send, or synthetic input', async () => {
    const text = await Bun.file(new URL('./bot-board-patch.ts', import.meta.url)).text()
    expect(text).not.toContain('fetch(')
    expect(text).not.toContain('.send(')
    expect(text).not.toContain('keyDown')
    expect(text).not.toContain('dispatchKeyEvent')
    expect(text).not.toContain('XMLHttpRequest')
  })
})
