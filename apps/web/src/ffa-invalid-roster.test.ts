import { describe, expect, test } from 'bun:test'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'
import { detectReplayEndReason } from '@tetrio-selfhost/compatible-api/replay-end'

const pid = (n: number): string => n.toString(16).padStart(24, '0')

/** Synthetic ext10 body from the task: gameid 1, single end/topout frame. */
const TOPOUT_G1_HEX = 'c70e0a0008000091c7060d50000020abcd'
/** Same shape with gameid 2 (header 00 08 -> 00 10), for restart/opposite winner. */
const TOPOUT_G2_HEX = 'c70e0a0010000091c7060d50000020abcd'
/** Synthetic gameid 3 ext10 topout: header 00 10 -> 00 18. */
const TOPOUT_G3_HEX = 'c70e0a0018000091c7060d50000020abcd'

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'))
const TOPOUT_G1 = hex(TOPOUT_G1_HEX)
const TOPOUT_G2 = hex(TOPOUT_G2_HEX)
const TOPOUT_G3 = hex(TOPOUT_G3_HEX)

/** Re-encode only the first 13-bit ext10 gameid, preserving the rest of the body. */
function reencodeExt10GameId(body: Uint8Array, newId: number): Uint8Array {
  const tag = body[0]
  let typeOffset: number | undefined
  if (tag === 0xc7) typeOffset = 2
  else if (tag === 0xc8) typeOffset = 3
  else if (tag === 0xc9) typeOffset = 5
  else if (tag !== undefined && tag >= 0xd4 && tag <= 0xd8) typeOffset = 1
  else return body
  if (body[typeOffset] !== 10) return body
  if (body.length < typeOffset + 3) return body
  const out = new Uint8Array(body)
  const preserve = body[typeOffset + 2]! & 0x07
  out[typeOffset + 1] = (newId >>> 5) & 0xff
  out[typeOffset + 2] = ((newId & 0x1f) << 3) | preserve
  return out
}
function parseExt10GameId(body: Uint8Array): number | undefined {
  const tag = body[0]
  let typeOffset: number | undefined
  if (tag === 0xc7) typeOffset = 2
  else if (tag === 0xc8) typeOffset = 3
  else if (tag === 0xc9) typeOffset = 5
  else if (tag !== undefined && tag >= 0xd4 && tag <= 0xd8) typeOffset = 1
  else return undefined
  if (body[typeOffset] !== 10) return undefined
  if (body.length < typeOffset + 3) return undefined
  return ((body[typeOffset + 1]! << 5) | (body[typeOffset + 2]! >>> 3)) & 0x1fff
}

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
  // Derive the current allocation from the latest ready event so static
  // fixtures (gameids 1..N) track monotonic room ids across rematches.
  const latestFirstGameId = (): number | undefined => {
    let first: number | undefined
    for (const m of messages) {
      if ((m[0]! & 63) !== 43) continue
      let p: ReturnType<typeof decodeRibbonPacket> | undefined
      try {
        p = decodeRibbonPacket(m)
      } catch {
        continue
      }
      if (p?.command !== 51) continue
      const players = (p.data as any)?.players as Array<{ gameid: number }> | undefined
      if (!Array.isArray(players) || !players.length) continue
      first = Math.min(...players.map((pl) => pl.gameid))
    }
    return first
  }
  const sendRaw = (body: Uint8Array, batch = false, cmd = 62) => {
    let out = body
    const oldId = parseExt10GameId(body)
    const first = latestFirstGameId()
    if (oldId !== undefined && first !== undefined && first !== 1) {
      out = reencodeExt10GameId(body, first + (oldId - 1))
    }
    const n = ++id
    const packet = new Uint8Array([0xab, n >>> 16, n >>> 8, n, cmd, ...out])
    if (batch) {
      const len = packet.length
      server.websocket.message(
        socket,
        new Uint8Array([7, len >>> 24, len >>> 16, len >>> 8, len, ...packet]),
      )
    } else server.websocket.message(socket, packet)
  }
  send(210, { token })
  // decodeRibbonPacket intentionally cannot decode relayed ext10/ext13 replay
  // bodies; skip those raw replay packets instead of throwing.
  const safeDecode = (m: Uint8Array) => {
    try {
      return decodeRibbonPacket(m)
    } catch {
      return undefined
    }
  }
  return {
    socket,
    messages,
    send,
    sendRaw,
    commands: () =>
      messages
        .filter((x) => (x[0]! & 63) === 43)
        .map(safeDecode)
        .filter((p) => p !== undefined),
    commandCount: (cmd: number) =>
      messages
        .filter((x) => (x[0]! & 63) === 43)
        .map(safeDecode)
        .filter((p) => p?.command === cmd).length,
  }
}

const STATIC_FAIL = 'Cannot build experimental game setup for these players'

/** Three distinct 24-hex ids sharing one exact username. */
function duplicateServer() {
  return createRibbonServer({
    experimentalGameSetup: true,
    authenticate: (token) => ({ id: token, username: 'duplicate' }),
  })
}

function lastLobby(host: ReturnType<typeof client>, room: string) {
  const updates = host.commands().filter((p) => p.command === 138)
  expect(updates.length).toBeGreaterThan(0)
  expect(updates.at(-1)!.data).toMatchObject({ id: room, playing: false, state: 'lobby' })
}

function expectNoReadyStart(peers: ReturnType<typeof client>[]) {
  // A rejected start sends game.ready (51) / game.start (52) to nobody.
  for (const peer of peers) {
    expect(peer.commandCount(51)).toBe(0)
    expect(peer.commandCount(52)).toBe(0)
  }
}

describe('experimental start preflight rejects invalid FFA rosters', () => {
  test('duplicate-username FFA trio start fails before 51/52 with no 57, room stays lobby', () => {
    expect(detectReplayEndReason(TOPOUT_G1)).toBe('topout')
    const server = duplicateServer()
    const peers = [client(server, pid(1)), client(server, pid(2)), client(server, pid(3))]
    const [host, second, third] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    second.send(129, room)
    third.send(129, room)
    host.send(132, null)
    // Static sanitized fail: no token or name leaks into the error.
    expect(host.commands().at(-1)?.command).toBe(132)
    expect(host.commands().at(-1)?.data).toEqual({ success: false, error: STATIC_FAIL })
    // Rejected before game.ready (51) and game.start (52); no game.end (57).
    expectNoReadyStart(peers)
    for (const peer of peers) expect(peer.commandCount(57)).toBe(0)
    lastLobby(host, room)
    // Retry reports the same roster failure, not a stuck ingame match.
    host.send(132, null)
    expect(host.commands().at(-1)?.data).toEqual({ success: false, error: STATIC_FAIL })
    expectNoReadyStart(peers)
    for (const peer of peers) expect(peer.commandCount(57)).toBe(0)
    // Bound terminals cannot declare without a match.
    host.sendRaw(TOPOUT_G1)
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    second.sendRaw(TOPOUT_G2)
    for (const peer of peers) expect(peer.commandCount(57)).toBe(0)
    void server
  })

  test('duplicate-username 1v1 start fails before 51/52 with no 57', () => {
    const server = duplicateServer()
    const host = client(server, pid(1))
    const guest = client(server, pid(2))
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    host.send(132, null)
    // Intentionally conservative: the 1v1 result builder itself does not
    // reject same names, but the result UI identifies the winner by username,
    // so an ambiguous same-name roster is rejected at start instead.
    expect(host.commands().at(-1)?.data).toEqual({ success: false, error: STATIC_FAIL })
    expectNoReadyStart([host, guest])
    expect(host.commandCount(57)).toBe(0)
    expect(guest.commandCount(57)).toBe(0)
    lastLobby(host, room)
    void server
  })

  test('corrected roster via leave and distinct reconnect starts, ends, rematches; topout and cmd50 work', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      authenticate: (token) =>
        token === pid(1) || token === pid(2) || token === pid(3)
          ? { id: token, username: 'duplicate' }
          : { id: token, username: token },
    })
    const host = client(server, pid(1))
    const bad2 = client(server, pid(2))
    const bad3 = client(server, pid(3))
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    bad2.send(129, room)
    bad3.send(129, room)
    host.send(132, null)
    expect(host.commands().at(-1)?.data).toEqual({ success: false, error: STATIC_FAIL })
    // Duplicates leave; distinct guests reconnect with distinct names.
    bad2.send(130, null)
    expect(bad2.commands().at(-1)?.data).toMatchObject({ success: true })
    bad3.send(130, null)
    const good2 = client(server, pid(11))
    const good3 = client(server, pid(12))
    good2.send(129, room)
    good3.send(129, room)
    host.send(132, null)
    expect(host.commandCount(51)).toBeGreaterThan(0)
    expect(good2.commands().some((p) => p.command === 52)).toBe(true)
    // Explicit forfeit is non-final for 3 players: no 57, match continues.
    good2.send(50, null)
    for (const peer of [host, good2, good3]) expect(peer.commandCount(57)).toBe(0)
    // Bound topouts resolve winner-first in reverse elimination order.
    good3.sendRaw(TOPOUT_G2)
    for (const peer of [host, good2, good3]) expect(peer.commandCount(57)).toBe(0)
    host.sendRaw(TOPOUT_G1)
    for (const peer of [host, good2, good3]) expect(peer.commandCount(57)).toBe(1)
    const end = host.commands().find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(12), pid(1), pid(11)])
    // Rematch works after the corrected end.
    host.send(132, null)
    expect(host.commands().filter((p) => p.command === 51).length).toBeGreaterThan(0)
    good3.sendRaw(TOPOUT_G3)
    host.sendRaw(TOPOUT_G1)
    for (const peer of [host, good2, good3]) expect(peer.commandCount(57)).toBe(2)
  })

  test('overlong username is rejected consistently with the builder for 2..16', () => {
    const long = `x`.repeat(33)
    const server = createRibbonServer({
      experimentalGameSetup: true,
      authenticate: (token) =>
        token === pid(2) ? { id: token, username: long } : { id: token, username: token },
    })
    const host = client(server, pid(1))
    const guest = client(server, pid(2))
    const third = client(server, pid(3))
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    third.send(129, room)
    host.send(132, null)
    expect(host.commands().at(-1)?.data).toEqual({ success: false, error: STATIC_FAIL })
    expectNoReadyStart([host, guest, third])
    for (const peer of [host, guest, third]) expect(peer.commandCount(57)).toBe(0)
    lastLobby(host, room)
    void server
  })

  test('duplicate spectator name is ignored; case-differing names still start', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      authenticate: (token) => {
        if (token === pid(2)) return { id: token, username: 'Player' }
        if (token === pid(3)) return { id: token, username: 'player' }
        if (token === pid(4)) return { id: token, username: 'Player' }
        return { id: token, username: token }
      },
    })
    const host = client(server, pid(1))
    const b = client(server, pid(2))
    const c = client(server, pid(3))
    const spec = client(server, pid(4))
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    c.send(129, room)
    spec.send(129, room)
    // Spectator shares an exact active-player name but is excluded from the roster.
    spec.send(145, 'spectator')
    host.send(132, null)
    // Case-differing active names are distinct under the exact result comparison.
    expect(host.commandCount(51)).toBeGreaterThan(0)
    expect(b.commands().some((p) => p.command === 52)).toBe(true)
    expect(host.commands().at(-1)?.command).not.toBe(132)
    host.sendRaw(TOPOUT_G1)
    b.sendRaw(TOPOUT_G2)
    for (const peer of [host, b, c]) expect(peer.commandCount(57)).toBe(1)
  })

  test('single player and nonexperimental semantics unchanged', () => {
    // Solo experimental start still succeeds.
    const solo = createRibbonServer({ experimentalGameSetup: true })
    const alone = client(solo, pid(1))
    alone.send(128, false)
    const soloRoom = (alone.commands().find((p) => p.command === 128)!.data as any).room.id
    alone.send(132, null)
    expect(alone.commandCount(51)).toBeGreaterThan(0)
    expect(
      alone
        .commands()
        .filter((p) => p.command === 132)
        .at(-1)?.data,
    ).not.toMatchObject({
      success: false,
    })
    void soloRoom
    // Nonexperimental custom start still succeeds even with duplicate names.
    const plain = createRibbonServer({
      authenticate: (token) => ({ id: token, username: 'duplicate' }),
    })
    const host = client(plain, pid(1))
    const guest = client(plain, pid(2))
    const third = client(plain, pid(3))
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    third.send(129, room)
    host.send(132, null)
    const ack = host
      .commands()
      .filter((p) => p.command === 132)
      .at(-1)!.data as any
    expect(ack).not.toMatchObject({ success: false })
    expect(ack).toMatchObject({ room })
    expect(host.commandCount(57)).toBe(0)
  })

  test('valid distinct 1v1 starts, ends winner-first, and rematches', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, pid(1))
    const guest = client(server, pid(2))
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    host.send(132, null)
    expect(host.commandCount(51)).toBeGreaterThan(0)
    expect(guest.commands().some((p) => p.command === 52)).toBe(true)
    host.sendRaw(TOPOUT_G1)
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)
    const end = host.commands().find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(2), pid(1)])
    expect(end.scoreboard.map((e: any) => e.alive)).toEqual([true, false])
    // Rematch resolves the opposite order.
    host.send(132, null)
    guest.sendRaw(TOPOUT_G2)
    expect(host.commandCount(57)).toBe(2)
    expect(guest.commandCount(57)).toBe(2)
    const second = host
      .commands()
      .filter((p) => p.command === 57)
      .at(-1)!.data as any
    expect(second.scoreboard.map((e: any) => e.id)).toEqual([pid(1), pid(2)])
    void server
  })

  test('two-player overlong username is rejected with no ready/start to anyone', () => {
    const long = `x`.repeat(33)
    const server = createRibbonServer({
      experimentalGameSetup: true,
      authenticate: (token) =>
        token === pid(2) ? { id: token, username: long } : { id: token, username: token },
    })
    const host = client(server, pid(1))
    const guest = client(server, pid(2))
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    host.send(132, null)
    expect(host.commands().at(-1)?.data).toEqual({ success: false, error: STATIC_FAIL })
    expectNoReadyStart([host, guest])
    expect(host.commandCount(57)).toBe(0)
    expect(guest.commandCount(57)).toBe(0)
    lastLobby(host, room)
    void server
  })
})
