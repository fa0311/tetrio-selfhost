import { describe, expect, test, spyOn } from 'bun:test'
import { RIVAL_BOT_USERID } from '@tetrio-selfhost/compatible-api/qp-rival'
import { Hono } from 'hono'
import { main, startServer } from './index'
import { createApi } from '@tetrio-selfhost/compatible-api/api'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  isExactSingleNoholdMods,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'
import { detectReplayEndReason } from '@tetrio-selfhost/compatible-api/replay-end'

const ID_A = '000000000000000000000001'
const ID_B = '000000000000000000000002'

const TOPOUT_G1_HEX = 'c70e0a0008000091c7060d50000020abcd'
const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'))

function client(server: ReturnType<typeof createRibbonServer>, token: string) {
  const messages: Uint8Array[] = []
  const socket: RibbonSocket & { closed?: number } = {
    data: {},
    send(data) {
      messages.push(new Uint8Array(data))
    },
    close(code) {
      this.closed = code
    },
  }
  server.websocket.open(socket)
  server.websocket.message(socket, new Uint8Array([25]))
  let id = 0
  const send = (cmd: number, data: unknown) =>
    server.websocket.message(socket, encodeRibbonCommand(cmd, data, ++id))
  const sendRaw = (body: Uint8Array, cmd = 62) => {
    const n = ++id
    server.websocket.message(socket, new Uint8Array([0xab, n >>> 16, n >>> 8, n, cmd, ...body]))
  }
  send(210, { token })
  return {
    socket,
    messages,
    send,
    sendRaw,
    commands: () =>
      messages
        .filter((x) => (x[0]! & 63) === 43)
        .map((m) => {
          try {
            return decodeRibbonPacket(m)
          } catch {
            return undefined
          }
        })
        .filter((p) => p !== undefined),
  }
}

function joinQP(server: ReturnType<typeof createRibbonServer>, tokenA = ID_A, tokenB = ID_B) {
  const a = client(server, tokenA)
  const b = client(server, tokenB)
  a.send(129, 'X-QP')
  b.send(129, 'X-QP')
  return { a, b }
}

const minimalClient = {
  html: '<html>local</html>',
  scripts: [
    {
      url: 'https://tetr.io/js/tetrio.js',
      path: '/js/tetrio.js',
      source: 'local',
      replacements: 0,
    },
  ],
  warnings: [],
  resources: [],
}

describe('zenith nohold flag gating (serve-only, requires game setup)', () => {
  test('CLI serve rejects the removed flag before file IO', async () => {
    await expect(main(['serve', '--experimental-zenith-nohold'])).rejects.toThrow(
      'Unknown option: --experimental-zenith-nohold',
    )
  })
  test('CLI download with flag rejects before any fetch', async () => {
    let calls = 0
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        async () => {
          calls++
          throw new Error('unexpected fetch')
        },
        { preconnect: fetch.preconnect },
      ),
    )
    try {
      await expect(
        main(['download', '--experimental-zenith-nohold']),
      ).rejects.toThrow('Unknown command: download')
      expect(calls).toBe(0)
    } finally {
      fetchSpy.mockRestore()
    }
  })
  test('programmatic startServer requires game setup; defaults off', async () => {
    expect(() =>
      startServer(minimalClient as never, 0, false, {
        experimentalZenithNohold: true,
        onDemandAssets: false,
      }),
    ).toThrow('experimentalZenithNohold requires experimentalGameSetup')
    // Defaults off: no warning about NO HOLD and no behavior change.
    const warnings = spyOn(console, 'warn').mockImplementation(() => {})
    const plain = startServer(minimalClient as never, 0, false, { onDemandAssets: false })
    const gameOnly = startServer(minimalClient as never, 0, true, { onDemandAssets: false })
    try {
      expect(warnings.mock.calls.flat().join(' ')).not.toContain('NO HOLD')
    } finally {
      plain.stop(true)
      gameOnly.stop(true)
      warnings.mockRestore()
    }
  })
})

describe('zenith nohold user/me fixture (fake floor only)', () => {
  test('floor 0 by default, floor 2 only with flag, other fields unchanged', async () => {
    const users = [{ id: ID_A, username: 'Player', role: 'user' as const, token: 'tok-a' }]
    const plain = new Hono().route('/api', createApi({ ribbonEndpoint: '/ribbon/local', users }))
    const flagged = new Hono().route(
      '/api',
      createApi({ ribbonEndpoint: '/ribbon/local', users, experimentalZenithNohold: true }),
    )
    const plainMe = (await (
      await plain.request('/api/users/me', { headers: { authorization: 'Bearer tok-a' } })
    ).json()) as any
    const flaggedMe = (await (
      await flagged.request('/api/users/me', { headers: { authorization: 'Bearer tok-a' } })
    ).json()) as any
    expect(plainMe.user.zenith).toEqual({ floor: 0, mod_distance: {} })
    expect(flaggedMe.user.zenith).toEqual({ floor: 2, mod_distance: {} })
    // Other profile fields unchanged between flag off/on.
    const { zenith: _pz, ...plainRest } = plainMe.user
    const { zenith: _fz, ...flaggedRest } = flaggedMe.user
    expect(flaggedRest).toEqual(plainRest)
    // Not recorded achievements/score: records stay empty, no persistence claim.
    expect(flaggedMe.user.records).toEqual({})
    expect(flaggedMe.user.xp).toBe(0)
    expect(flaggedMe.user.league).toMatchObject({ tr: -1 })
  })
})

describe('zenith nohold Quick Play cmd48 (local fragment only)', () => {
  test('valid single nohold receives fresh player options; empty path unchanged', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithNohold: true,
    })
    const { a, b } = joinQP(server)
    a.send(48, { mods: ['nohold'], tutorial: true })
    const entered = a.commands().find((p) => p.command === 63)!.data as any
    expect(entered.player.options).toMatchObject({
      zenith: true,
      zenith_mods: ['nohold'],
      display_hold: false,
    })
    expect(entered.player.options.display_hold).toBe(false)
    expect(Array.isArray(entered.player.options.zenith_mods)).toBe(true)
    // Spectator/peer gets no game state; no generic ready/start.
    expect(b.commands().some((p) => p.command === 63)).toBe(false)
    expect(a.commands().some((p) => p.command === 51 || p.command === 52)).toBe(false)

    // Normal empty-mod path is exactly current: no display_hold key.
    const server2 = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithNohold: true,
    })
    const pair = joinQP(server2)
    pair.a.send(48, { mods: [], tutorial: true })
    const normal = pair.a.commands().find((p) => p.command === 63)!.data as any
    expect(normal.player.options).toMatchObject({ zenith: true, zenith_mods: [] })
    expect('display_hold' in normal.player.options).toBe(false)
  })

  test('Map envelope with single nohold also starts', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithNohold: true,
    })
    const { a } = joinQP(server)
    a.send(
      48,
      new Map<string, unknown>([
        ['mods', ['nohold']],
        ['tutorial', false],
      ]),
    )
    const entered = a.commands().find((p) => p.command === 63)!.data as any
    expect(entered.player.options).toMatchObject({
      zenith: true,
      zenith_mods: ['nohold'],
      display_hold: false,
    })
  })

  test('flag off rejects nohold; custom/attack/default QP paths unchanged', () => {
    const off = createRibbonServer({ experimentalGameSetup: true })
    const { a } = joinQP(off)
    a.send(48, { mods: ['nohold'], tutorial: true })
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Unsupported Quick Play mods' })
    expect(a.commands().some((p) => p.command === 63)).toBe(false)

    // Normal QP still works with flag off.
    a.send(48, { mods: [], tutorial: true })
    expect(a.commands().find((p) => p.command === 63)!.data as any).toMatchObject({
      player: { options: { zenith: true, zenith_mods: [] } },
    })

    // With flag on, custom rooms stay fail-closed for 48 and normal starts work.
    const flagged = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithNohold: true,
    })
    const host = client(flagged, ID_A)
    host.send(128, false)
    host.send(48, { mods: ['nohold'], tutorial: true })
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Unsupported command' })
    host.send(132, null)
    const ready = host.commands().find((p) => p.command === 51)!.data as any
    expect(ready.players[0].options).not.toMatchObject({ zenith: true })
    // Custom games follow the DEFAULT preset (display_hold shown); the nohold
    // fragment only affects its own Quick Play path.
    expect(ready.players[0].options.display_hold).toBe(true)
  })

  test('invalid shapes rejected with no state mutation', () => {
    // Note: MessagePack normalizes in-memory getters/extra array props to a
    // plain ['nohold'] on the wire, so those cases are covered by the direct
    // isExactSingleNoholdMods unit checks below; the wire list here covers
    // shapes that stay invalid after the Ribbon encode/decode round-trip.
    const bad: unknown[] = [
      { mods: ['nohold', 'nohold'], tutorial: true },
      { mods: ['nohold_reversed'], tutorial: true },
      { mods: ['nohold', 'glass'], tutorial: true },
      { mods: ['glass'], tutorial: true },
      { mods: [0], tutorial: true },
      { mods: [['nohold']], tutorial: true },
      { mods: [new String('nohold')], tutorial: true },
      { mods: [null], tutorial: true },
      { mods: {}, tutorial: true },
      { mods: 'nohold', tutorial: true },
      { mods: null, tutorial: true },
      { mods: ['nohold'], tutorial: 'true' },
      { mods: ['nohold'] },
      { tutorial: true },
      new Map<string, unknown>([
        ['mods', ['nohold', 'nohold']],
        ['tutorial', true],
      ]),
      new Map<string, unknown>([
        ['mods', ['nohold_reversed']],
        ['tutorial', true],
      ]),
      new Map<string, unknown>([
        ['mods', ['nohold']],
        ['tutorial', true],
        ['extra', 1],
      ]),
    ]
    for (const payload of bad) {
      const server = createRibbonServer({
        experimentalGameSetup: true,
        experimentalZenithNohold: true,
      })
      const { a, b } = joinQP(server)
      const beforeB = b.messages.length
      a.send(48, payload)
      const last = a.commands().at(-1)?.data as any
      expect(last?.success).toBe(false)
      expect(typeof last?.error).toBe('string')
      expect(a.commands().some((p) => p.command === 63)).toBe(false)
      expect(b.commands().some((p) => p.command === 63)).toBe(false)
      expect(b.messages.length).toBe(beforeB)
      expect(a.socket.closed).toBeUndefined()
      // No session started: replay stays gated and a later valid start is id 1.
      a.send(62, { frame: 1 })
      expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
      a.send(48, { mods: [], tutorial: true })
      expect((a.commands().find((p) => p.command === 63)!.data as any).player.gameid).toBe(1)
    }
  })

  test('clones and fresh arrays: input not mutated, outputs not shared', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithNohold: true,
    })
    const { a } = joinQP(server)
    const input: unknown[] = ['nohold']
    a.send(48, { mods: input, tutorial: true })
    const first = a.commands().find((p) => p.command === 63)!.data as any
    expect(first.player.options.zenith_mods).toEqual(['nohold'])
    expect(first.player.options.zenith_mods).not.toBe(input)
    // Mutating caller input and output does not affect stored server shape.
    input.push('extra')
    input[0] = 'mutated'
    first.player.options.zenith_mods.push('mutated')
    expect(input).toEqual(['mutated', 'extra'])
    expect(first.player.options.zenith_mods).toEqual(['nohold', 'mutated'])
    // Retire via bound terminal, then restart gets a fresh array.
    const top1 = hex(TOPOUT_G1_HEX)
    expect(detectReplayEndReason(top1)).toBe('topout')
    a.sendRaw(top1)
    a.send(48, { mods: ['nohold'], tutorial: false })
    const second = a
      .commands()
      .filter((p) => p.command === 63 && (p.data as any).player.userid !== RIVAL_BOT_USERID)
      .at(-1)!.data as any
    expect(second.player.gameid).toBe(3)
    expect(second.player.options).toMatchObject({
      zenith_mods: ['nohold'],
      display_hold: false,
    })
    expect(second.player.options.zenith_mods).toEqual(['nohold'])
    expect(second.player.options.zenith_mods).not.toBe(first.player.options.zenith_mods)
  })

  test('terminal and restart behave like normal QP (no 57, monotonic ids)', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithNohold: true,
    })
    const { a, b } = joinQP(server)
    a.send(48, { mods: ['nohold'], tutorial: true })
    expect((a.commands().find((p) => p.command === 63)!.data as any).player.gameid).toBe(1)
    const peerBefore = b.messages.length
    a.sendRaw(hex(TOPOUT_G1_HEX))
    // Relay to peer, lobby update, but never authoritative 57.
    expect(b.messages.length).toBeGreaterThan(peerBefore)
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    expect(b.commands().some((p) => p.command === 57)).toBe(false)
    a.send(48, { mods: ['nohold'], tutorial: true })
    const restarted = a
      .commands()
      .filter((p) => p.command === 63 && (p.data as any).player.userid !== RIVAL_BOT_USERID)
      .at(-1)!.data as any
    expect(restarted.player.gameid).toBe(3)
    expect(restarted.player.options).toMatchObject({
      zenith_mods: ['nohold'],
      display_hold: false,
    })
  })

  test('strict single-nohold check rejects accessors, extra props, and lookalikes', () => {
    expect(isExactSingleNoholdMods(['nohold'])).toBe(true)
    expect(isExactSingleNoholdMods([])).toBe(false)
    expect(isExactSingleNoholdMods(['nohold', 'nohold'])).toBe(false)
    expect(isExactSingleNoholdMods(['nohold_reversed'])).toBe(false)
    expect(isExactSingleNoholdMods([['nohold']])).toBe(false)
    expect(isExactSingleNoholdMods('nohold')).toBe(false)
    expect(isExactSingleNoholdMods(new Map([['0', 'nohold']]))).toBe(false)
    expect(isExactSingleNoholdMods([new String('nohold') as unknown as string])).toBe(false)
    const accessorIndex = Object.defineProperty(['nohold'], '0', {
      get: () => 'nohold',
      enumerable: true,
      configurable: true,
    })
    expect(isExactSingleNoholdMods(accessorIndex)).toBe(false)
    const extra = ['nohold'] as unknown as unknown[]
    ;(extra as unknown as Record<string, unknown>).extra = 1
    expect(isExactSingleNoholdMods(extra)).toBe(false)
    const symbolExtra = ['nohold'] as unknown as Record<PropertyKey, unknown>
    symbolExtra[Symbol('extra')] = 1
    expect(isExactSingleNoholdMods(symbolExtra)).toBe(false)
    const throwing = new Proxy(['nohold'], {
      ownKeys: () => {
        throw new Error('private')
      },
    })
    expect(isExactSingleNoholdMods(throwing)).toBe(false)
    let reads = 0
    const safeProxy = new Proxy(['nohold'], {
      get: () => {
        reads++
        throw new Error('private')
      },
    })
    expect(isExactSingleNoholdMods(safeProxy)).toBe(true)
    expect(reads).toBe(0)
    // Input is never mutated by the check.
    const input = ['nohold']
    expect(isExactSingleNoholdMods(input)).toBe(true)
    expect(input).toEqual(['nohold'])
  })
})
