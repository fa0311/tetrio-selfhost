import { describe, expect, test, spyOn } from 'bun:test'
import { RIVAL_BOT_USERID } from '@tetrio-selfhost/compatible-api/qp-rival'
import { Hono } from 'hono'
import { main, startServer } from './index'
import { createApi } from '@tetrio-selfhost/compatible-api/api'
import {
  cloneStandardZenithMods,
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  isStandardZenithMods,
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

describe('zenith standard-mods flag gating (serve-only, requires game setup)', () => {
  test('CLI serve rejects the removed flag before file IO', async () => {
    await expect(main(['serve', '--experimental-zenith-standard-mods'])).rejects.toThrow(
      'Unknown option: --experimental-zenith-standard-mods',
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
        main(['download', '--experimental-zenith-standard-mods']),
      ).rejects.toThrow('Unknown command: download')
      expect(calls).toBe(0)
    } finally {
      fetchSpy.mockRestore()
    }
  })
  test('programmatic startServer requires game setup; defaults off', async () => {
    expect(() =>
      startServer(minimalClient as never, 0, false, {
        experimentalZenithStandardMods: true,
        onDemandAssets: false,
      }),
    ).toThrow('experimentalZenithStandardMods requires experimentalGameSetup')
    const warnings = spyOn(console, 'warn').mockImplementation(() => {})
    const plain = startServer(minimalClient as never, 0, false, { onDemandAssets: false })
    const gameOnly = startServer(minimalClient as never, 0, true, { onDemandAssets: false })
    try {
      expect(warnings.mock.calls.flat().join(' ')).not.toContain('standard-mods')
    } finally {
      plain.stop(true)
      gameOnly.stop(true)
      warnings.mockRestore()
    }
  })
})

describe('zenith standard-mods user/me fixture (fake floor only)', () => {
  test('all flag combinations map to floors 0/2/4/8 without changing other fields', async () => {
    const users = [
      { id: ID_A, username: 'A', role: 'user' as const, token: 'a' },
      { id: ID_B, username: 'B', role: 'user' as const, token: 'b' },
    ]
    for (const token of ['a', 'b']) {
      let baseline: unknown
      for (const [nohold, gravity, standard, floor] of [
        [false, false, false, 0],
        [true, false, false, 2],
        [false, true, false, 4],
        [true, true, false, 4],
        [false, false, true, 8],
        [true, false, true, 8],
        [false, true, true, 8],
        [true, true, true, 8],
      ] as const) {
        const api = new Hono().route(
          '/api',
          createApi({
            ribbonEndpoint: '/ribbon/local',
            users,
            experimentalZenithNohold: nohold,
            experimentalZenithGravity: gravity,
            experimentalZenithStandardMods: standard,
          }),
        )
        const response = await api.request('/api/users/me', {
          headers: { authorization: `Bearer ${token}` },
        })
        const { user } = (await response.json()) as any
        expect(user.zenith).toEqual({ floor, mod_distance: {} })
        const { zenith: _zenith, ...rest } = user
        if (baseline === undefined) baseline = rest
        else expect(rest).toEqual(baseline)
      }
    }
  })
  test('floor 8 only with flag, no records/rank/progress', async () => {
    const users = [{ id: ID_A, username: 'Player', role: 'user' as const, token: 'tok-a' }]
    const plain = new Hono().route('/api', createApi({ ribbonEndpoint: '/ribbon/local', users }))
    const flagged = new Hono().route(
      '/api',
      createApi({ ribbonEndpoint: '/ribbon/local', users, experimentalZenithStandardMods: true }),
    )
    const plainMe = (await (
      await plain.request('/api/users/me', { headers: { authorization: 'Bearer tok-a' } })
    ).json()) as any
    const flaggedMe = (await (
      await flagged.request('/api/users/me', { headers: { authorization: 'Bearer tok-a' } })
    ).json()) as any
    expect(plainMe.user.zenith).toEqual({ floor: 0, mod_distance: {} })
    expect(flaggedMe.user.zenith).toEqual({ floor: 8, mod_distance: {} })
    const { zenith: _pz, ...plainRest } = plainMe.user
    const { zenith: _fz, ...flaggedRest } = flaggedMe.user
    expect(flaggedRest).toEqual(plainRest)
    expect(flaggedMe.user.records).toEqual({})
    expect(flaggedMe.user.xp).toBe(0)
    expect(flaggedMe.user.league).toMatchObject({ tr: -1 })
  })
})

describe('zenith standard-mods Quick Play cmd48 (local fragments only)', () => {
  test('each single maps to its exact client boolean', async () => {
    const singles: Array<{ mod: string; key: string; value: boolean }> = [
      { mod: 'nohold', key: 'display_hold', value: false },
      { mod: 'gravity', key: 'zenith_gravity', value: true },
      { mod: 'messy', key: 'zenith_messy', value: true },
      { mod: 'volatile', key: 'zenith_volatile', value: true },
      { mod: 'doublehole', key: 'zenith_doublehole', value: true },
      { mod: 'allspin', key: 'zenith_allspin', value: true },
    ]
    for (const { mod, key, value } of singles) {
      const server = createRibbonServer({
        experimentalGameSetup: true,
        experimentalZenithStandardMods: true,
      })
      const { a, b } = joinQP(server)
      a.send(48, { mods: [mod], tutorial: false })
      const entered = a.commands().find((p) => p.command === 63)!.data as any
      expect(entered.player.options.zenith).toBe(true)
      expect(entered.player.options.zenith_mods).toEqual([mod])
      expect(entered.player.options[key]).toBe(value)
      // No other fragment booleans leak for a single selection.
      const allKeys = [
        'display_hold',
        'zenith_gravity',
        'zenith_messy',
        'zenith_volatile',
        'zenith_doublehole',
        'zenith_allspin',
      ]
      for (const other of allKeys) {
        if (other === key) continue
        expect(other in entered.player.options).toBe(false)
      }
      expect(b.commands().some((p) => p.command === 63)).toBe(false)
      expect(a.commands().some((p) => p.command === 51 || p.command === 52)).toBe(false)
    }
  })

  test('valid Map envelope starts messy practice', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithStandardMods: true,
    })
    const { a } = joinQP(server)
    a.send(
      48,
      new Map<string, unknown>([
        ['mods', ['messy']],
        ['tutorial', true],
      ]),
    )
    const entered = a.commands().find((p) => p.command === 63)!.data as any
    expect(entered.player.options.zenith_mods).toEqual(['messy'])
    expect(entered.player.options.zenith_messy).toBe(true)
  })

  test('spectator and active-match selections cannot mutate practice', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithStandardMods: true,
    })
    const { a, b } = joinQP(server)
    b.send(145, 'spectator')
    const beforeA = a.messages.length
    b.send(48, { mods: ['volatile'], tutorial: true })
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Spectators cannot start practice' })
    expect(a.messages.length).toBe(beforeA)
    expect(b.commands().some((p) => p.command === 63)).toBe(false)
    a.send(48, { mods: ['messy'], tutorial: true })
    const first = a.commands().find((p) => p.command === 63)!.data as any
    expect(first.player.gameid).toBe(1)
    expect(first.player.options.zenith_mods).toEqual(['messy'])
    const beforeB = b.messages.length
    a.send(48, { mods: ['allspin'], tutorial: false })
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    expect(b.messages.length).toBe(beforeB)
    expect(a.commands().filter((p) => p.command === 63)).toHaveLength(2)
    a.sendRaw(hex(TOPOUT_G1_HEX))
    a.send(48, { mods: ['gravity'], tutorial: true })
    const next = a
      .commands()
      .filter((p) => p.command === 63 && (p.data as any).player.userid !== RIVAL_BOT_USERID)
      .at(-1)!.data as any
    expect(next.player.gameid).toBe(3)
    expect(next.player.options.zenith_mods).toEqual(['gravity'])
  })

  test('combination order preserved with exact booleans; nohold+gravity; maximum 6', async () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithStandardMods: true,
    })
    const { a } = joinQP(server)
    a.send(48, { mods: ['gravity', 'nohold'], tutorial: true })
    const first = a.commands().find((p) => p.command === 63)!.data as any
    expect(first.player.options.zenith_mods).toEqual(['gravity', 'nohold'])
    expect(first.player.options.display_hold).toBe(false)
    expect(first.player.options.zenith_gravity).toBe(true)
    expect('zenith_messy' in first.player.options).toBe(false)

    const server2 = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithStandardMods: true,
    })
    const pair = joinQP(server2)
    pair.a.send(48, { mods: ['nohold', 'gravity'], tutorial: true })
    const swapped = pair.a.commands().find((p) => p.command === 63)!.data as any
    expect(swapped.player.options.zenith_mods).toEqual(['nohold', 'gravity'])
    expect(swapped.player.options.display_hold).toBe(false)
    expect(swapped.player.options.zenith_gravity).toBe(true)

    const server3 = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithStandardMods: true,
    })
    const triple = joinQP(server3)
    const order = ['allspin', 'doublehole', 'volatile', 'messy', 'gravity', 'nohold']
    triple.a.send(48, { mods: [...order], tutorial: false })
    const max = triple.a.commands().find((p) => p.command === 63)!.data as any
    expect(max.player.options.zenith_mods).toEqual(order)
    expect(max.player.options.display_hold).toBe(false)
    expect(max.player.options.zenith_gravity).toBe(true)
    expect(max.player.options.zenith_messy).toBe(true)
    expect(max.player.options.zenith_volatile).toBe(true)
    expect(max.player.options.zenith_doublehole).toBe(true)
    expect(max.player.options.zenith_allspin).toBe(true)
  })

  test('old flags neither widen nor narrow standard acceptance', async () => {
    for (const extra of [
      {},
      { experimentalZenithNohold: true },
      { experimentalZenithGravity: true },
      { experimentalZenithNohold: true, experimentalZenithGravity: true },
    ]) {
      const server = createRibbonServer({
        experimentalGameSetup: true,
        experimentalZenithStandardMods: true,
        ...extra,
      })
      const { a } = joinQP(server)
      a.send(48, { mods: ['messy'], tutorial: true })
      const entered = a.commands().find((p) => p.command === 63)!.data as any
      expect(entered.player.options.zenith_mods).toEqual(['messy'])
      expect(entered.player.options.zenith_messy).toBe(true)
      // Nohold single still accepted through the standard path when old flags are off.
      const serverSecond = createRibbonServer({
        experimentalGameSetup: true,
        experimentalZenithStandardMods: true,
        ...extra,
      })
      const second = joinQP(serverSecond)
      second.a.send(48, { mods: ['nohold'], tutorial: true })
      expect(
        (second.a.commands().find((p) => p.command === 63)!.data as any).player.options
          .display_hold,
      ).toBe(false)
    }
    // Empty path unchanged with the new flag on.
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithStandardMods: true,
    })
    const { a } = joinQP(server)
    a.send(48, { mods: [], tutorial: true })
    const normal = a.commands().find((p) => p.command === 63)!.data as any
    expect(normal.player.options).toMatchObject({ zenith: true, zenith_mods: [] })
    expect('display_hold' in normal.player.options).toBe(false)
    expect('zenith_gravity' in normal.player.options).toBe(false)
    expect('zenith_messy' in normal.player.options).toBe(false)
  })

  test('flag off remains fail-closed; old single behavior unchanged', async () => {
    const off = createRibbonServer({ experimentalGameSetup: true })
    const { a } = joinQP(off)
    for (const mods of [['messy'], ['nohold', 'gravity'], ['gravity', 'nohold', 'messy']]) {
      const solo = joinQP(off)
      solo.a.send(48, { mods, tutorial: true })
      expect(solo.a.commands().at(-1)?.data).toMatchObject({ error: 'Unsupported Quick Play mods' })
      expect(solo.a.commands().some((p) => p.command === 63)).toBe(false)
    }
    a.send(48, { mods: [], tutorial: true })
    expect(a.commands().find((p) => p.command === 63)!.data as any).toMatchObject({
      player: { options: { zenith: true, zenith_mods: [] } },
    })
    // Old flags on but standard off: singles still work, combinations still rejected.
    const oldBoth = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithNohold: true,
      experimentalZenithGravity: true,
    })
    const combo = joinQP(oldBoth)
    combo.a.send(48, { mods: ['nohold', 'gravity'], tutorial: true })
    expect(combo.a.commands().at(-1)?.data).toMatchObject({ error: 'Unsupported Quick Play mods' })
    const oldNoholdServer = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithNohold: true,
      experimentalZenithGravity: true,
    })
    const singleNohold = joinQP(oldNoholdServer)
    singleNohold.a.send(48, { mods: ['nohold'], tutorial: true })
    expect(
      (singleNohold.a.commands().find((p) => p.command === 63)!.data as any).player.options
        .display_hold,
    ).toBe(false)
    const oldGravityServer = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithNohold: true,
      experimentalZenithGravity: true,
    })
    const singleGravity = joinQP(oldGravityServer)
    singleGravity.a.send(48, { mods: ['gravity'], tutorial: true })
    expect(
      (singleGravity.a.commands().find((p) => p.command === 63)!.data as any).player.options
        .zenith_gravity,
    ).toBe(true)
    // Custom rooms stay fail-closed for 48 and normal starts have no fragment keys.
    const flagged = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithStandardMods: true,
    })
    const host = client(flagged, ID_A)
    host.send(128, false)
    host.send(48, { mods: ['messy'], tutorial: true })
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Unsupported command' })
    host.send(132, null)
    const ready = host.commands().find((p) => p.command === 51)!.data as any
    expect(ready.players[0].options).not.toMatchObject({ zenith: true })
    for (const key of [
      'zenith_messy',
      'zenith_volatile',
      'zenith_doublehole',
      'zenith_allspin',
      'zenith_gravity',
    ]) {
      expect(key in ready.players[0].options).toBe(false)
    }
    expect(ready.players[0].options.display_hold).toBe(true)
  })

  test('standard mods do not leak into three-player FFA setup', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithStandardMods: true,
    })
    const host = client(server, ID_A)
    const b = client(server, ID_B)
    const c = client(server, '000000000000000000000003')
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    c.send(129, room)
    host.send(132, null)
    const ready = host.commands().find((p) => p.command === 51)!.data as any
    expect(ready.players).toHaveLength(3)
    for (const player of ready.players) {
      expect(player.options).not.toMatchObject({ zenith: true })
      for (const key of Object.keys(player.options)) expect(key.startsWith('zenith_')).toBe(false)
      // Custom games follow the DEFAULT preset (display_hold shown).
      expect(player.options.display_hold).toBe(true)
    }
  })

  test('invalid shapes rejected with no state mutation', async () => {
    const bad: unknown[] = [
      { mods: ['nohold', 'nohold'], tutorial: true },
      { mods: ['messy', 'messy'], tutorial: true },
      ...['nohold', 'gravity', 'messy', 'volatile', 'doublehole', 'allspin'].map((mod) => ({
        mods: [`${mod}_reversed`],
        tutorial: true,
      })),
      { mods: ['expert'], tutorial: true },
      { mods: ['duo'], tutorial: true },
      { mods: ['invisible'], tutorial: true },
      { mods: ['nohold', 'expert'], tutorial: true },
      { mods: ['messy', 'invisible'], tutorial: true },
      { mods: ['glass'], tutorial: true },
      { mods: ['nohold', 'glass'], tutorial: true },
      {
        mods: ['nohold', 'gravity', 'messy', 'volatile', 'doublehole', 'allspin', 'extra'],
        tutorial: true,
      },
      {
        mods: ['nohold', 'gravity', 'messy', 'volatile', 'doublehole', 'allspin', 'messy'],
        tutorial: true,
      },
      { mods: [['messy']], tutorial: true },
      { mods: [0], tutorial: true },
      { mods: [null], tutorial: true },
      { mods: [new String('messy')], tutorial: true },
      { mods: {}, tutorial: true },
      { mods: 'messy', tutorial: true },
      { mods: null, tutorial: true },
      { mods: ['messy'], tutorial: 'true' },
      { mods: ['messy'] },
      { tutorial: true },
      new Map<string, unknown>([
        ['mods', ['messy', 'messy']],
        ['tutorial', true],
      ]),
      new Map<string, unknown>([
        ['mods', ['expert']],
        ['tutorial', true],
      ]),
      new Map<string, unknown>([
        ['mods', ['messy']],
        ['tutorial', true],
        ['extra', 1],
      ]),
    ]
    for (const payload of bad) {
      const server = createRibbonServer({
        experimentalGameSetup: true,
        experimentalZenithStandardMods: true,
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
      a.send(62, { frame: 1 })
      expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
      a.send(48, { mods: [], tutorial: true })
      expect((a.commands().find((p) => p.command === 63)!.data as any).player.gameid).toBe(1)
    }
  })

  test('clones and fresh arrays: input not mutated, outputs not shared', async () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithStandardMods: true,
    })
    const { a } = joinQP(server)
    const input: unknown[] = ['messy', 'nohold']
    a.send(48, { mods: input, tutorial: true })
    const first = a.commands().find((p) => p.command === 63)!.data as any
    expect(first.player.options.zenith_mods).toEqual(['messy', 'nohold'])
    expect(first.player.options.zenith_mods).not.toBe(input)
    expect(first.player.options.display_hold).toBe(false)
    expect(first.player.options.zenith_messy).toBe(true)
    input.push('extra')
    input[0] = 'mutated'
    first.player.options.zenith_mods.push('mutated')
    expect(input).toEqual(['mutated', 'nohold', 'extra'])
    expect(first.player.options.zenith_mods).toEqual(['messy', 'nohold', 'mutated'])
    const top1 = hex(TOPOUT_G1_HEX)
    expect(detectReplayEndReason(top1)).toBe('topout')
    a.sendRaw(top1)
    a.send(48, { mods: ['nohold', 'messy'], tutorial: false })
    const second = a
      .commands()
      .filter((p) => p.command === 63 && (p.data as any).player.userid !== RIVAL_BOT_USERID)
      .at(-1)!.data as any
    expect(second.player.gameid).toBe(3)
    expect(second.player.options.zenith_mods).toEqual(['nohold', 'messy'])
    expect(second.player.options.zenith_mods).not.toBe(first.player.options.zenith_mods)
  })

  test('terminal and restart behave like normal QP (no 57, monotonic ids)', async () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithStandardMods: true,
    })
    const { a, b } = joinQP(server)
    a.send(48, { mods: ['volatile', 'allspin'], tutorial: true })
    expect((a.commands().find((p) => p.command === 63)!.data as any).player.gameid).toBe(1)
    const peerBefore = b.messages.length
    a.sendRaw(hex(TOPOUT_G1_HEX))
    expect(b.messages.length).toBeGreaterThan(peerBefore)
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    expect(b.commands().some((p) => p.command === 57)).toBe(false)
    a.send(48, { mods: ['volatile', 'allspin'], tutorial: true })
    const restarted = a
      .commands()
      .filter((p) => p.command === 63 && (p.data as any).player.userid !== RIVAL_BOT_USERID)
      .at(-1)!.data as any
    expect(restarted.player.gameid).toBe(3)
    expect(restarted.player.options.zenith_mods).toEqual(['volatile', 'allspin'])
    expect(restarted.player.options.zenith_volatile).toBe(true)
    expect(restarted.player.options.zenith_allspin).toBe(true)
  })

  test('starts a combination over a real loopback WebSocket', async () => {
    const ribbon = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithStandardMods: true,
      authenticate: (token) =>
        token === 'fixture-token' ? { id: ID_A, username: 'Player' } : null,
    })
    const server = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      fetch(req, s) {
        return ribbon.upgrade(req, s) ?? new Response('not found', { status: 404 })
      },
      websocket: ribbon.websocket,
    })
    let ws: WebSocket | undefined
    try {
      ws = new WebSocket(`ws://127.0.0.1:${server.port}/ribbon/`)
      ws.binaryType = 'arraybuffer'
      const socket = ws
      const data = await new Promise<unknown>((resolve, reject) => {
        let handshaken = false
        const timer = setTimeout(() => finish(new Error('Timed out waiting for mods game')), 2000)
        const cleanup = () => {
          clearTimeout(timer)
          socket.removeEventListener('open', onOpen)
          socket.removeEventListener('message', onMessage)
          socket.removeEventListener('error', onError)
          socket.removeEventListener('close', onClose)
        }
        const finish = (error?: Error, result?: unknown) => {
          cleanup()
          if (error) reject(error)
          else resolve(result)
        }
        const onOpen = () => socket.send(new Uint8Array([25]))
        const onMessage = (event: MessageEvent) => {
          try {
            const packet = new Uint8Array(event.data as ArrayBuffer)
            if (!handshaken && (packet[0]! & 63) === 7) {
              handshaken = true
              socket.send(encodeRibbonCommand(210, { token: 'fixture-token' }, 1))
              socket.send(encodeRibbonCommand(129, 'X-QP', 2))
              socket.send(
                encodeRibbonCommand(
                  48,
                  { mods: ['doublehole', 'messy', 'nohold'], tutorial: false },
                  3,
                ),
              )
            } else if ((packet[0]! & 63) === 43 && packet[4] === 63) {
              finish(undefined, decodeRibbonPacket(packet).data)
            }
          } catch {
            finish(new Error('Failed to process WebSocket packet'))
          }
        }
        const onError = () => finish(new Error('WebSocket error'))
        const onClose = () => finish(new Error('WebSocket closed before mods game'))
        socket.addEventListener('open', onOpen)
        socket.addEventListener('message', onMessage)
        socket.addEventListener('error', onError)
        socket.addEventListener('close', onClose)
      })
      const options = (data as any)?.player?.options
      expect(options?.zenith).toBe(true)
      expect(options?.zenith_mods).toEqual(['doublehole', 'messy', 'nohold'])
      expect(options?.zenith_doublehole).toBe(true)
      expect(options?.zenith_messy).toBe(true)
      expect(options?.display_hold).toBe(false)
    } finally {
      ws?.close()
      server.stop(true)
    }
  })

  test('strict descriptor validation rejects hostile shapes without invoking getters', async () => {
    expect(isStandardZenithMods(['messy'])).toBe(true)
    expect(cloneStandardZenithMods(['messy', 'nohold'])).toEqual(['messy', 'nohold'])
    expect(isStandardZenithMods([])).toBe(false)
    expect(isStandardZenithMods(['messy', 'messy'])).toBe(false)
    expect(isStandardZenithMods(['messy_reversed'])).toBe(false)
    expect(isStandardZenithMods(['expert'])).toBe(false)
    expect(isStandardZenithMods(['duo'])).toBe(false)
    expect(isStandardZenithMods(['invisible'])).toBe(false)
    expect(isStandardZenithMods(['glass'])).toBe(false)
    expect(
      isStandardZenithMods([
        'nohold',
        'gravity',
        'messy',
        'volatile',
        'doublehole',
        'allspin',
        'messy',
      ]),
    ).toBe(false)
    // 7 distinct would also exceed max 6, but all 6 plus one unknown exceeds too.
    expect(
      isStandardZenithMods([
        'nohold',
        'gravity',
        'messy',
        'volatile',
        'doublehole',
        'allspin',
        'expert',
      ]),
    ).toBe(false)
    expect(isStandardZenithMods([['messy']])).toBe(false)
    expect(isStandardZenithMods('messy')).toBe(false)
    expect(isStandardZenithMods(new Map([['0', 'messy']]))).toBe(false)
    expect(isStandardZenithMods([new String('messy') as unknown as string])).toBe(false)
    // Sparse array has no own '0'.
    const sparseSingle: unknown[] = []
    sparseSingle.length = 1
    expect(isStandardZenithMods(sparseSingle)).toBe(false)
    const sparse: unknown[] = ['messy', 'nohold']
    delete (sparse as unknown[])[0]
    expect(isStandardZenithMods(sparse)).toBe(false)
    let getterCalls = 0
    const accessorIndex = Object.defineProperty(['messy'], '0', {
      get: () => {
        getterCalls++
        return 'messy'
      },
      enumerable: true,
      configurable: true,
    })
    expect(isStandardZenithMods(accessorIndex)).toBe(false)
    expect(cloneStandardZenithMods(accessorIndex)).toBeUndefined()
    expect(getterCalls).toBe(0)
    const revoked = Proxy.revocable(['messy'], {})
    revoked.revoke()
    expect(isStandardZenithMods(revoked.proxy)).toBe(false)
    const extra = ['messy'] as unknown as unknown[]
    ;(extra as unknown as Record<string, unknown>).extra = 1
    expect(isStandardZenithMods(extra)).toBe(false)
    const symbolExtra = ['messy'] as unknown as Record<PropertyKey, unknown>
    symbolExtra[Symbol('extra')] = 1
    expect(isStandardZenithMods(symbolExtra)).toBe(false)
    const throwing = new Proxy(['messy'], {
      ownKeys: () => {
        throw new Error('private')
      },
    })
    expect(isStandardZenithMods(throwing)).toBe(false)
    let reads = 0
    const safeProxy = new Proxy(['messy'], {
      get: () => {
        reads++
        throw new Error('private')
      },
    })
    expect(isStandardZenithMods(safeProxy)).toBe(true)
    expect(cloneStandardZenithMods(safeProxy)).toEqual(['messy'])
    expect(reads).toBe(0)
    const input = ['messy', 'volatile']
    const cloned = cloneStandardZenithMods(input)
    expect(cloned).toEqual(['messy', 'volatile'])
    expect(cloned).not.toBe(input)
    expect(input).toEqual(['messy', 'volatile'])
  })
})
