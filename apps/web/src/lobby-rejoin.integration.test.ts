import { describe, expect, test } from 'bun:test'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'

// Synthetic fresh-connection lobby rejoin semantics only. No resume protocol,
// no network or credentials: all traffic flows through the in-memory
// websocket.message / socket.send capture pair below, with local fake tokens.
// Each fresh socket performs its own hello ([25]) + auth (210) handshake and
// joins explicitly with 129; nothing is automatically restored.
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
  const send = (command: number, data: unknown) =>
    server.websocket.message(socket, encodeRibbonCommand(command, data, ++id))
  const sendRaw = (body: Uint8Array, cmd = 62) => {
    const n = ++id
    server.websocket.message(socket, new Uint8Array([0xab, n >>> 16, n >>> 8, n, cmd, ...body]))
  }
  const safeDecode = (m: Uint8Array) => {
    try {
      return decodeRibbonPacket(m)
    } catch {
      return undefined
    }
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
        .map(safeDecode)
        .filter((p) => p !== undefined),
  }
}

const TOKEN_A = '0000000000000000000000a1'
const TOKEN_B = '0000000000000000000000b2'
const TOKEN_C = '0000000000000000000000c3'

// Opaque byte fixture: ext10 gameid 1 with a recognized topout marker prefix.
// Tests assert only mock ack/fail relay and 57 counts, never gameplay meaning.
const TOPOUT_G1_HEX = 'c70e0a0008000091c7060d50000020abcd'
const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'))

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

function createLobby() {
  const server = createRibbonServer({ experimentalGameSetup: true })
  const host = client(server, TOKEN_A)
  const guest = client(server, TOKEN_B)
  host.send(128, false)
  // Capture the server-assigned id; never hardcode it (create uses randomness).
  const room = (host.commands().find((p) => p.command === 128)!.data as { room: { id: string } })
    .room.id
  expect(typeof room).toBe('string')
  guest.send(129, room)
  expect(guest.commands().find((p) => p.command === 129)?.data).toMatchObject({ success: true })
  return { server, host, guest, room }
}

function latestReadyIds(peer: ReturnType<typeof client>): number[] {
  return (
    (
      peer
        .commands()
        .filter((p) => p.command === 51)
        .at(-1)?.data as any
    )?.players.map((p: any) => p.gameid) ?? []
  )
}

describe('fresh-connection lobby rejoin (no resume protocol)', () => {
  test('lobby guest transport close updates membership with no fake result; fresh B prime rejoins explicitly as a new connection', () => {
    const { server, host, guest, room } = createLobby()
    const before = host.messages.length
    server.websocket.close(guest.socket)
    const events = host.messages
      .slice(before)
      .map((m) => {
        try {
          return decodeRibbonPacket(m)
        } catch {
          return undefined
        }
      })
      .filter((p) => p !== undefined)
    // Immediate membership update only: one lobby room.update, no abort/end.
    expect(events.map((p) => p.command)).toEqual([138])
    expect(events[0]!.data).toMatchObject({ playing: false, state: 'lobby' })
    expect((events[0]!.data as any).players).toHaveLength(1)
    expect(host.commands().some((p) => p.command === 56)).toBe(false)
    expect(host.commands().some((p) => p.command === 57)).toBe(false)

    // Second websocket opens hello/auth fresh (same fake token, new transport)
    // and explicitly joins the same room id.
    const fresh = client(server, TOKEN_B)
    expect(fresh.socket).not.toBe(guest.socket)
    expect(fresh.socket.closed).toBeUndefined()
    // Fresh inbound sequence starts at 1 again; the server accepted auth (id 1).
    expect(fresh.commands().find((p) => p.command === 210)?.data).toMatchObject({
      success: true,
    })
    const hostBefore = host.messages.length
    fresh.send(129, room)
    expect(fresh.commands().find((p) => p.command === 129)?.data).toMatchObject({
      success: true,
    })
    // Membership restored on the same room id as a NEW connection.
    const freshUpdate = fresh
      .commands()
      .filter((p) => p.command === 138)
      .at(-1)!.data as any
    expect(freshUpdate).toMatchObject({ id: room, playing: false, state: 'lobby' })
    expect(freshUpdate.players).toHaveLength(2)
    const hostUpdate = host
      .commands()
      .filter((p) => p.command === 138)
      .at(-1)!.data as any
    expect(hostUpdate.players).toHaveLength(2)
    expect(host.messages.length).toBeGreaterThan(hostBefore)
    // No replay of old game state to the fresh connection: lobby join never
    // emits ready/start/abort/end.
    for (const cmd of [51, 52, 56, 57]) {
      expect(fresh.commands().some((p) => p.command === cmd)).toBe(false)
    }
    expect(fresh.socket.closed).toBeUndefined()
  })

  test('host transport close transfers host immediately; fresh host rejoin does not regain host', () => {
    const { server, host, guest, room } = createLobby()
    const guestBefore = guest.messages.length
    server.websocket.close(host.socket)
    const events = guest.messages
      .slice(guestBefore)
      .map((m) => {
        try {
          return decodeRibbonPacket(m)
        } catch {
          return undefined
        }
      })
      .filter((p) => p !== undefined)
    expect(events.map((p) => p.command)).toEqual([138])
    expect(events[0]!.data).toMatchObject({ playing: false, host: TOKEN_B })
    expect(guest.commands().some((p) => p.command === 56)).toBe(false)
    expect(guest.commands().some((p) => p.command === 57)).toBe(false)

    const hostPrime = client(server, TOKEN_A)
    hostPrime.send(129, room)
    expect(hostPrime.commands().find((p) => p.command === 129)?.data).toMatchObject({
      success: true,
    })
    // A stays host: the fresh rejoin of the old host joins as a guest.
    const survivorView = guest
      .commands()
      .filter((p) => p.command === 138)
      .at(-1)!.data as any
    const rejoinView = hostPrime
      .commands()
      .filter((p) => p.command === 138)
      .at(-1)!.data as any
    expect(survivorView.host).toBe(TOKEN_B)
    expect(rejoinView.host).toBe(TOKEN_B)
    expect(rejoinView.players).toHaveLength(2)
    expect(hostPrime.socket.closed).toBeUndefined()
  })

  test('last member transport close deletes the room; the id cannot be reserved or reclaimed', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const solo = client(server, TOKEN_A)
    solo.send(128, false)
    const room = (solo.commands().find((p) => p.command === 128)!.data as any).room.id
    expect(typeof room).toBe('string')
    server.websocket.close(solo.socket)
    const stranger = client(server, TOKEN_C)
    stranger.send(129, room)
    expect(stranger.commands().at(-1)?.data).toMatchObject({ success: false })
    // No lobby snapshot for a deleted room.
    expect(stranger.commands().filter((p) => p.command === 138)).toHaveLength(0)
    expect(stranger.socket.closed).toBeUndefined()
  })

  test('explicit leave requires a normal join; there is no automatic rejoin', () => {
    const { server, host, guest, room } = createLobby()
    guest.send(130, null)
    expect(guest.commands().at(-1)).toMatchObject({ command: 130, data: { success: true } })
    expect(
      (
        host
          .commands()
          .filter((p) => p.command === 138)
          .at(-1)!.data as any
      ).players,
    ).toHaveLength(1)

    // Fresh hello/auth alone restores nothing: no room update is pushed.
    const fresh = client(server, TOKEN_B)
    expect(fresh.commands().some((p) => p.command === 138)).toBe(false)
    // Room-scoped commands fail while not in a room.
    fresh.send(132, null)
    expect(fresh.commands().at(-1)?.data).toMatchObject({ success: false })
    // Explicit normal join works.
    const hostBefore = host.messages.length
    fresh.send(129, room)
    expect(fresh.commands().find((p) => p.command === 129)?.data).toMatchObject({
      success: true,
    })
    expect(
      (
        host
          .commands()
          .filter((p) => p.command === 138)
          .at(-1)!.data as any
      ).players,
    ).toHaveLength(2)
    expect(host.messages.length).toBeGreaterThan(hostBefore)
  })

  test('active unreported disconnect aborts with no winner; fresh conn cannot reclaim; restart uses fresh game ids and stale frames cannot decide it', () => {
    const { server, host, guest, room } = createLobby()
    host.send(132, null)
    expect(latestReadyIds(host)).toEqual([1, 2])
    const staleHostTopout = hex(TOPOUT_G1_HEX) // bound to pre-disconnect gameid 1
    const staleGuestTopout = reencodeExt10GameId(hex(TOPOUT_G1_HEX), 2)

    // Active guest transport close aborts the experimental match, no winner.
    const hostBefore = host.messages.length
    server.websocket.close(guest.socket)
    const events = host.messages
      .slice(hostBefore)
      .map((m) => {
        try {
          return decodeRibbonPacket(m)
        } catch {
          return undefined
        }
      })
      .filter((p) => p !== undefined)
    expect(events.map((p) => p.command)).toEqual([56, 138])
    expect(events[0]!.data).toBeNull()
    expect(events[1]!.data).toMatchObject({ playing: false, state: 'lobby' })
    expect(host.commands().some((p) => p.command === 57)).toBe(false)

    // Fresh connection explicitly rejoins the lobby: no in-progress game, no
    // replayed ready/start, no old ids.
    const fresh = client(server, TOKEN_B)
    fresh.send(129, room)
    expect(fresh.commands().find((p) => p.command === 129)?.data).toMatchObject({
      success: true,
    })
    const freshLobby = fresh
      .commands()
      .filter((p) => p.command === 138)
      .at(-1)!.data as any
    expect(freshLobby).toMatchObject({ id: room, playing: false, state: 'lobby' })
    for (const cmd of [51, 52, 56, 57]) {
      expect(fresh.commands().some((p) => p.command === cmd)).toBe(false)
    }

    // Fresh connection cannot reclaim the retired match: opaque replay bytes
    // with an old gameid are rejected while not playing, peer sees nothing.
    const hostCount = host.messages.length
    const fresh57Before = fresh.commands().filter((p) => p.command === 57).length
    fresh.sendRaw(staleGuestTopout)
    expect(fresh.commands().at(-1)?.data).toMatchObject({ success: false })
    expect(fresh.commands().filter((p) => p.command === 57)).toHaveLength(fresh57Before)
    expect(host.messages.length).toBe(hostCount)
    expect(fresh.socket.closed).toBeUndefined()

    // Survivor restarts: monotonic fresh game ids, never reusing 1..2.
    host.send(132, null)
    expect(latestReadyIds(host)).toEqual([3, 4])
    expect(latestReadyIds(fresh)).toEqual([3, 4])

    // Stale pre-disconnect terminal cannot decide the new match: the exact old
    // bytes (gameid 1) no longer match the sender's fresh gameid (3).
    const host57Before = host.commands().filter((p) => p.command === 57).length
    const fresh57Before2 = fresh.commands().filter((p) => p.command === 57).length
    const freshMsgBefore = fresh.messages.length
    host.sendRaw(staleHostTopout)
    expect(host.commands().at(-1)?.data).toMatchObject({
      error: 'Replay game ID does not match player',
    })
    expect(host.commands().filter((p) => p.command === 57)).toHaveLength(host57Before)
    expect(fresh.commands().filter((p) => p.command === 57)).toHaveLength(fresh57Before2)
    expect(fresh.messages.length).toBe(freshMsgBefore)
    expect(host.socket.closed).toBeUndefined()
    expect(fresh.socket.closed).toBeUndefined()
  })

  test('old inbound sequence id on a fresh connection closes with 1002', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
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
    // Auth consumes inbound id 1 on this fresh connection.
    server.websocket.message(socket, encodeRibbonCommand(210, { token: TOKEN_A }, 1))
    // Reusing the old inbound id 1 is out of order on this connection.
    server.websocket.message(socket, encodeRibbonCommand(129, 'ABCD', 1))
    expect(socket.closed).toBe(1002)
  })

  test('unauthenticated join is rejected', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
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
    server.websocket.message(socket, encodeRibbonCommand(129, 'ABCD', 1))
    expect(socket.closed).toBeUndefined()
    const replies = messages
      .filter((x) => (x[0]! & 63) === 43)
      .map((m) => {
        try {
          return decodeRibbonPacket(m)
        } catch {
          return undefined
        }
      })
      .filter((p) => p !== undefined)
    expect(replies.at(-1)).toMatchObject({ command: 129, data: { success: false } })
  })

  test('duplicate fake tokens are distinct mock connections, not an identity proof', () => {
    // The default mock authenticate maps any nonempty token to {id: token}.
    // Two sockets sharing one fake token are still two Connection objects; this
    // test documents mock behavior only and implies no authentication security.
    const server = createRibbonServer({ experimentalGameSetup: true })
    const first = client(server, TOKEN_A)
    const second = client(server, TOKEN_A)
    expect(first.commands().find((p) => p.command === 210)?.data).toMatchObject({
      success: true,
    })
    expect(second.commands().find((p) => p.command === 210)?.data).toMatchObject({
      success: true,
    })
    first.send(128, false)
    const room = (first.commands().find((p) => p.command === 128)!.data as any).room.id
    second.send(129, room)
    expect(second.commands().find((p) => p.command === 129)?.data).toMatchObject({
      success: true,
    })
    const view = first
      .commands()
      .filter((p) => p.command === 138)
      .at(-1)!.data as any
    // Both mock connections are listed even though the fake user id matches.
    expect(view.players).toHaveLength(2)
    expect(first.socket).not.toBe(second.socket)
  })
})
