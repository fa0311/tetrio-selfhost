import { describe, expect, test, spyOn } from 'bun:test'
import { RIVAL_BOT_USERID } from '@tetrio-selfhost/compatible-api/qp-rival'
import { Hono } from 'hono'
import { main, startServer } from './index'
import { createApi } from '@tetrio-selfhost/compatible-api/api'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  isExactSingleGravityMods,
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

describe('zenith gravity flag gating (serve-only, requires game setup)', () => {
  test('CLI serve rejects the removed flag before file IO', async () => {
    await expect(main(['serve', '--experimental-zenith-gravity'])).rejects.toThrow(
      'Unknown option: --experimental-zenith-gravity',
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
        main(['download', '--experimental-zenith-gravity']),
      ).rejects.toThrow('Unknown command: download')
      expect(calls).toBe(0)
    } finally {
      fetchSpy.mockRestore()
    }
  })
  test('programmatic startServer requires game setup; defaults off', async () => {
    expect(() =>
      startServer(minimalClient as never, 0, false, {
        experimentalZenithGravity: true,
        onDemandAssets: false,
      }),
    ).toThrow('experimentalZenithGravity requires experimentalGameSetup')
    // Defaults off: no warning about GRAVITY and no behavior change.
    const warnings = spyOn(console, 'warn').mockImplementation(() => {})
    const plain = startServer(minimalClient as never, 0, false, { onDemandAssets: false })
    const gameOnly = startServer(minimalClient as never, 0, true, { onDemandAssets: false })
    try {
      expect(warnings.mock.calls.flat().join(' ')).not.toContain('GRAVITY')
    } finally {
      plain.stop(true)
      gameOnly.stop(true)
      warnings.mockRestore()
    }
  })
})

describe('zenith gravity user/me fixture (fake floor only)', () => {
  test('all flag combinations apply to every local profile without changing other fields', async () => {
    const users = [
      { id: ID_A, username: 'A', role: 'user' as const, token: 'a' },
      { id: ID_B, username: 'B', role: 'user' as const, token: 'b' },
    ]
    for (const token of ['a', 'b']) {
      let baseline: unknown
      for (const [nohold, gravity, floor] of [
        [false, false, 0],
        [true, false, 2],
        [false, true, 4],
        [true, true, 4],
      ] as const) {
        const api = new Hono().route(
          '/api',
          createApi({
            ribbonEndpoint: '/ribbon/local',
            users,
            experimentalZenithNohold: nohold,
            experimentalZenithGravity: gravity,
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
  test('floor 0 by default, floor 4 only with flag, other fields unchanged', async () => {
    const users = [{ id: ID_A, username: 'Player', role: 'user' as const, token: 'tok-a' }]
    const plain = new Hono().route('/api', createApi({ ribbonEndpoint: '/ribbon/local', users }))
    const flagged = new Hono().route(
      '/api',
      createApi({ ribbonEndpoint: '/ribbon/local', users, experimentalZenithGravity: true }),
    )
    const plainMe = (await (
      await plain.request('/api/users/me', { headers: { authorization: 'Bearer tok-a' } })
    ).json()) as any
    const flaggedMe = (await (
      await flagged.request('/api/users/me', { headers: { authorization: 'Bearer tok-a' } })
    ).json()) as any
    expect(plainMe.user.zenith).toEqual({ floor: 0, mod_distance: {} })
    expect(flaggedMe.user.zenith).toEqual({ floor: 4, mod_distance: {} })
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

describe('zenith gravity Quick Play cmd48 (local fragment only)', () => {
  test('starts gravity Quick Play over a loopback WebSocket', async () => {
    const ribbon = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithGravity: true,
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
        const timer = setTimeout(
          () => finish(new Error('Timed out waiting for gravity game')),
          2000,
        )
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
              socket.send(encodeRibbonCommand(48, { mods: ['gravity'], tutorial: false }, 3))
            } else if ((packet[0]! & 63) === 43 && packet[4] === 63) {
              finish(undefined, decodeRibbonPacket(packet).data)
            }
          } catch {
            finish(new Error('Failed to process WebSocket packet'))
          }
        }
        const onError = () => finish(new Error('WebSocket error'))
        const onClose = () => finish(new Error('WebSocket closed before gravity game'))
        socket.addEventListener('open', onOpen)
        socket.addEventListener('message', onMessage)
        socket.addEventListener('error', onError)
        socket.addEventListener('close', onClose)
      })
      const options = (data as any)?.player?.options
      expect({
        zenith: options?.zenith,
        zenith_mods: options?.zenith_mods,
        zenith_gravity: options?.zenith_gravity,
      }).toEqual({ zenith: true, zenith_mods: ['gravity'], zenith_gravity: true })
    } finally {
      ws?.close()
      server.stop(true)
    }
  })

  test('valid single gravity receives fresh player options; empty path unchanged', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithGravity: true,
    })
    const { a, b } = joinQP(server)
    a.send(48, { mods: ['gravity'], tutorial: true })
    const entered = a.commands().find((p) => p.command === 63)!.data as any
    expect(entered.player.options).toMatchObject({
      zenith: true,
      zenith_mods: ['gravity'],
      zenith_gravity: true,
    })
    expect(entered.player.options.zenith_gravity).toBe(true)
    expect(Array.isArray(entered.player.options.zenith_mods)).toBe(true)
    // Spectator/peer gets no game state; no generic ready/start.
    expect(b.commands().some((p) => p.command === 63)).toBe(false)
    expect(a.commands().some((p) => p.command === 51 || p.command === 52)).toBe(false)

    // Normal empty-mod path is exactly current: no gravity key.
    const server2 = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithGravity: true,
    })
    const pair = joinQP(server2)
    pair.a.send(48, { mods: [], tutorial: true })
    const normal = pair.a.commands().find((p) => p.command === 63)!.data as any
    expect(normal.player.options).toMatchObject({ zenith: true, zenith_mods: [] })
    expect('zenith_gravity' in normal.player.options).toBe(false)
  })

  test('Map envelope with single gravity also starts', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithGravity: true,
    })
    const { a } = joinQP(server)
    a.send(
      48,
      new Map<string, unknown>([
        ['mods', ['gravity']],
        ['tutorial', false],
      ]),
    )
    const entered = a.commands().find((p) => p.command === 63)!.data as any
    expect(entered.player.options).toMatchObject({
      zenith: true,
      zenith_mods: ['gravity'],
      zenith_gravity: true,
    })
  })

  test('flag off rejects gravity; custom/attack/default QP paths unchanged', () => {
    const off = createRibbonServer({ experimentalGameSetup: true })
    const { a } = joinQP(off)
    a.send(48, { mods: ['gravity'], tutorial: true })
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
      experimentalZenithGravity: true,
    })
    const host = client(flagged, ID_A)
    host.send(128, false)
    host.send(48, { mods: ['gravity'], tutorial: true })
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Unsupported command' })
    host.send(132, null)
    const ready = host.commands().find((p) => p.command === 51)!.data as any
    expect(ready.players[0].options).not.toMatchObject({ zenith: true })
    expect('zenith_gravity' in ready.players[0].options).toBe(false)
  })

  test('both flags accept each single selection but never their combination', () => {
    for (const mod of ['gravity', 'nohold']) {
      const server = createRibbonServer({
        experimentalGameSetup: true,
        experimentalZenithGravity: true,
        experimentalZenithNohold: true,
      })
      const { a } = joinQP(server)
      a.send(48, { mods: ['gravity', 'nohold'], tutorial: true })
      expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Unsupported Quick Play mods' })
      expect(a.commands().some((p) => p.command === 63)).toBe(false)
      a.send(48, { mods: [mod], tutorial: true })
      const result = a.commands().find((p) => p.command === 63)!.data as any
      expect(result.player.gameid).toBe(1)
      expect(result.player.options.zenith_mods).toEqual([mod])
      if (mod === 'gravity') {
        expect(result.player.options.zenith_gravity).toBe(true)
        expect('display_hold' in result.player.options).toBe(false)
      } else {
        expect(result.player.options.display_hold).toBe(false)
        expect('zenith_gravity' in result.player.options).toBe(false)
      }
    }
    const noholdOnly = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithNohold: true,
    })
    const { a } = joinQP(noholdOnly)
    a.send(48, { mods: ['gravity'], tutorial: true })
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Unsupported Quick Play mods' })
    a.send(48, { mods: ['nohold'], tutorial: true })
    expect(
      (a.commands().find((p) => p.command === 63)!.data as any).player.options.display_hold,
    ).toBe(false)
  })

  test('gravity does not leak into three-player FFA setup', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithGravity: true,
    })
    const host = client(server, ID_A)
    const b = client(server, ID_B)
    const c = client(server, '000000000000000000000003')
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    c.send(129, room)
    host.send(48, { mods: ['gravity'], tutorial: true })
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Unsupported command' })
    host.send(132, null)
    const ready = host.commands().find((p) => p.command === 51)!.data as any
    expect(ready.players).toHaveLength(3)
    for (const player of ready.players) {
      expect('zenith_gravity' in player.options).toBe(false)
      expect(player.options).not.toMatchObject({ zenith: true })
    }
  })

  test('invalid shapes rejected with no state mutation', () => {
    // Note: MessagePack normalizes in-memory getters/extra array props to a
    // plain ['gravity'] on the wire, so those cases are covered by the direct
    // isExactSingleGravityMods unit checks below; the wire list here covers
    // shapes that stay invalid after the Ribbon encode/decode round-trip.
    const bad: unknown[] = [
      { mods: ['gravity', 'gravity'], tutorial: true },
      { mods: ['gravity_reversed'], tutorial: true },
      { mods: ['gravity', 'glass'], tutorial: true },
      { mods: ['glass'], tutorial: true },
      { mods: [0], tutorial: true },
      { mods: [['gravity']], tutorial: true },
      { mods: [new String('gravity')], tutorial: true },
      { mods: [null], tutorial: true },
      { mods: {}, tutorial: true },
      { mods: 'gravity', tutorial: true },
      { mods: null, tutorial: true },
      { mods: ['gravity'], tutorial: 'true' },
      { mods: ['gravity'] },
      { tutorial: true },
      new Map<string, unknown>([
        ['mods', ['gravity', 'gravity']],
        ['tutorial', true],
      ]),
      new Map<string, unknown>([
        ['mods', ['gravity_reversed']],
        ['tutorial', true],
      ]),
      new Map<string, unknown>([
        ['mods', ['gravity']],
        ['tutorial', true],
        ['extra', 1],
      ]),
    ]
    for (const payload of bad) {
      const server = createRibbonServer({
        experimentalGameSetup: true,
        experimentalZenithGravity: true,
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
      experimentalZenithGravity: true,
    })
    const { a } = joinQP(server)
    const input: unknown[] = ['gravity']
    a.send(48, { mods: input, tutorial: true })
    const first = a.commands().find((p) => p.command === 63)!.data as any
    expect(first.player.options.zenith_mods).toEqual(['gravity'])
    expect(first.player.options.zenith_mods).not.toBe(input)
    // Mutating caller input and output does not affect stored server shape.
    input.push('extra')
    input[0] = 'mutated'
    first.player.options.zenith_mods.push('mutated')
    expect(input).toEqual(['mutated', 'extra'])
    expect(first.player.options.zenith_mods).toEqual(['gravity', 'mutated'])
    // Retire via bound terminal, then restart gets a fresh array.
    const top1 = hex(TOPOUT_G1_HEX)
    expect(detectReplayEndReason(top1)).toBe('topout')
    a.sendRaw(top1)
    a.send(48, { mods: ['gravity'], tutorial: false })
    const second = a
      .commands()
      .filter((p) => p.command === 63 && (p.data as any).player.userid !== RIVAL_BOT_USERID)
      .at(-1)!.data as any
    expect(second.player.gameid).toBe(3)
    expect(second.player.options).toMatchObject({
      zenith_mods: ['gravity'],
      zenith_gravity: true,
    })
    expect(second.player.options.zenith_mods).toEqual(['gravity'])
    expect(second.player.options.zenith_mods).not.toBe(first.player.options.zenith_mods)
  })

  test('terminal and restart behave like normal QP (no 57, monotonic ids)', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithGravity: true,
    })
    const { a, b } = joinQP(server)
    a.send(48, { mods: ['gravity'], tutorial: true })
    expect((a.commands().find((p) => p.command === 63)!.data as any).player.gameid).toBe(1)
    const peerBefore = b.messages.length
    a.sendRaw(hex(TOPOUT_G1_HEX))
    // Relay to peer, lobby update, but never authoritative 57.
    expect(b.messages.length).toBeGreaterThan(peerBefore)
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    expect(b.commands().some((p) => p.command === 57)).toBe(false)
    a.send(48, { mods: ['gravity'], tutorial: true })
    const restarted = a
      .commands()
      .filter((p) => p.command === 63 && (p.data as any).player.userid !== RIVAL_BOT_USERID)
      .at(-1)!.data as any
    expect(restarted.player.gameid).toBe(3)
    expect(restarted.player.options).toMatchObject({
      zenith_mods: ['gravity'],
      zenith_gravity: true,
    })
  })

  test('strict single-gravity check rejects accessors, extra props, and lookalikes', () => {
    expect(isExactSingleGravityMods(['gravity'])).toBe(true)
    expect(isExactSingleGravityMods([])).toBe(false)
    expect(isExactSingleGravityMods(['gravity', 'gravity'])).toBe(false)
    expect(isExactSingleGravityMods(['gravity_reversed'])).toBe(false)
    expect(isExactSingleGravityMods([['gravity']])).toBe(false)
    expect(isExactSingleGravityMods('gravity')).toBe(false)
    expect(isExactSingleGravityMods(new Map([['0', 'gravity']]))).toBe(false)
    expect(isExactSingleGravityMods([new String('gravity') as unknown as string])).toBe(false)
    let getterCalls = 0
    const accessorIndex = Object.defineProperty(['gravity'], '0', {
      get: () => {
        getterCalls++
        return 'gravity'
      },
      enumerable: true,
      configurable: true,
    })
    expect(isExactSingleGravityMods(accessorIndex)).toBe(false)
    expect(getterCalls).toBe(0)
    const revoked = Proxy.revocable(['gravity'], {})
    revoked.revoke()
    expect(isExactSingleGravityMods(revoked.proxy)).toBe(false)
    const extra = ['gravity'] as unknown as unknown[]
    ;(extra as unknown as Record<string, unknown>).extra = 1
    expect(isExactSingleGravityMods(extra)).toBe(false)
    const symbolExtra = ['gravity'] as unknown as Record<PropertyKey, unknown>
    symbolExtra[Symbol('extra')] = 1
    expect(isExactSingleGravityMods(symbolExtra)).toBe(false)
    const throwing = new Proxy(['gravity'], {
      ownKeys: () => {
        throw new Error('private')
      },
    })
    expect(isExactSingleGravityMods(throwing)).toBe(false)
    let reads = 0
    const safeProxy = new Proxy(['gravity'], {
      get: () => {
        reads++
        throw new Error('private')
      },
    })
    expect(isExactSingleGravityMods(safeProxy)).toBe(true)
    expect(reads).toBe(0)
    // Input is never mutated by the check.
    const input = ['gravity']
    expect(isExactSingleGravityMods(input)).toBe(true)
    expect(input).toEqual(['gravity'])
  })
})
