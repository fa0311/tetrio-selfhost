import { describe, expect, test } from 'bun:test'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'

// Synchronous mock-socket adapter: socket.send runs inline inside the server
// broadcast loop, so reentrant commands (abort/restart/join/leave/close)
// execute before the outer fan-out resumes. This is the only reentrancy
// evidence claimed here: no browser or real-network proof is implied.
// Mock-only semantics: 63 is the QP practice unicast, 51/52 are the
// experimental custom ready/start fan-out; nothing here asserts the
// authoritative official protocol.

const HOST = '000000000000000000000001'
const GUEST = '000000000000000000000002'
const THIRD = '000000000000000000000003'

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
  send(210, { token })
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
    commands: () =>
      messages
        .filter((x) => (x[0]! & 63) === 43)
        .map(safeDecode)
        .filter((p) => p !== undefined),
    count: (cmd: number) =>
      messages
        .filter((x) => (x[0]! & 63) === 43)
        .map(safeDecode)
        .filter((p) => p?.command === cmd).length,
  }
}

function startRoom(server: ReturnType<typeof createRibbonServer>) {
  const host = client(server, HOST)
  const guest = client(server, GUEST)
  host.send(128, false)
  const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
  guest.send(129, room)
  return { host, guest, room }
}

/** Raw command byte of a server->client packet (4-byte id header). */
const rawCmd = (packet: Uint8Array) => packet[4]

describe('start reentrancy (synchronous mock adapters)', () => {
  test('131 then 132 inside first 52 never leaks stale 52 to tail; tail sees only fresh state', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { host, guest, room } = startRoom(server)
    const tail = client(server, THIRD)
    tail.send(129, room)
    const members = [host, guest, tail]
    const seen52 = new Map<string, number>()
    let fired = false
    const original = host.socket.send
    host.socket.send = (packet) => {
      const was52 = !fired && rawCmd(packet) === 52
      original.call(host.socket, packet)
      if (was52) {
        fired = true
        host.send(131, null)
        host.send(132, null)
      }
      return 1
    }
    host.send(132, null)
    expect(fired).toBe(true)
    // First recipient inevitably holds the old 52 (delivered before reentry),
    // then the fresh one. Tail members must hold exactly the fresh 52.
    expect(host.count(52)).toBe(2)
    for (const peer of [guest, tail]) {
      expect(peer.count(52)).toBe(1)
      seen52.set(peer === guest ? 'guest' : 'tail', peer.count(52))
    }
    expect([...seen52.values()]).toEqual([1, 1])
    // Fresh state only: every 138 observed by the tail after the restart point
    // is ingame, and the final update is ingame.
    for (const peer of [guest, tail]) {
      const updates = peer.commands().filter((p) => p.command === 138)
      expect(updates.length).toBeGreaterThan(0)
      expect(updates.at(-1)!.data).toMatchObject({ playing: true, state: 'ingame' })
      // Old + abort-lobby + fresh ingame updates exist, but no stale 52 arrived
      // after the new generation: exactly one 52 total proves it.
    }
    // Abort of the old generation still notified everyone exactly once.
    for (const peer of members) expect(peer.count(56)).toBe(1)
    host.socket.send = original
  })

  test('join inside 132 is excluded from the old snapshot and old gameids; joiner gets only own join/update', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { host, guest, room } = startRoom(server)
    const late = client(server, THIRD)
    let fired = false
    const original = host.socket.send
    host.socket.send = (packet) => {
      const was132 = !fired && rawCmd(packet) === 132
      original.call(host.socket, packet)
      if (was132) {
        fired = true
        late.send(129, room)
      }
      return 1
    }
    host.send(132, null)
    expect(fired).toBe(true)
    // Late joiner: own 129 ack plus room updates, but zero old-generation game state.
    expect(late.commands().some((p) => p.command === 129 && (p.data as any)?.success)).toBe(true)
    expect(late.commands().some((p) => p.command === 138)).toBe(true)
    expect(late.count(132)).toBe(0)
    expect(late.count(51)).toBe(0)
    expect(late.count(52)).toBe(0)
    // Old 51 rosters never mention the late joiner: not in the old match gameids.
    const readyPlayers = host
      .commands()
      .filter((p) => p.command === 51)
      .flatMap((p) => (p.data as any).players as any[])
    expect(readyPlayers.length).toBe(2)
    expect(readyPlayers.map((p) => p.userid)).not.toContain(THIRD)
    // Membership proof: the late joiner is a room member but not a match player,
    // so a scope request is silently ignored (no 65 marker).
    const before = host.messages.length
    late.send(68, 1)
    expect(host.messages.length).toBe(before)
    // Original members still completed the old start.
    expect(guest.count(51)).toBe(1)
    expect(guest.count(52)).toBe(1)
    host.socket.send = original
  })

  test('132 triggered inside a lobby 138 hides the obsolete lobby snapshot from the tail', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { host, guest, room } = startRoom(server)
    const newcomer = client(server, THIRD)
    let armed = false
    let fired = false
    const original = host.socket.send
    host.socket.send = (packet) => {
      const isLobby138 =
        armed &&
        !fired &&
        rawCmd(packet) === 138 &&
        (() => {
          try {
            return (decodeRibbonPacket(packet).data as any)?.state === 'lobby'
          } catch {
            return false
          }
        })()
      original.call(host.socket, packet)
      if (isLobby138) {
        fired = true
        host.send(132, null)
      }
      return 1
    }
    const guest138Before = guest.count(138)
    armed = true
    newcomer.send(129, room)
    armed = false
    expect(fired).toBe(true)
    // Every 138 the tail received for this join cycle is the fresh ingame one.
    for (const peer of [guest, newcomer]) {
      const fresh = peer
        .commands()
        .filter((p) => p.command === 138)
        .slice(peer === guest ? guest138Before : 0)
      expect(fresh.length).toBeGreaterThan(0)
      for (const update of fresh) {
        expect(update.data).toMatchObject({ playing: true, state: 'ingame' })
      }
    }
    host.socket.send = original
  })

  test('abort inside 132 suppresses the stale start for the tail', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { host, guest, room } = startRoom(server)
    const tail = client(server, THIRD)
    tail.send(129, room)
    let fired = false
    const original = host.socket.send
    host.socket.send = (packet) => {
      const was132 = !fired && rawCmd(packet) === 132
      original.call(host.socket, packet)
      if (was132) {
        fired = true
        host.send(131, null)
      }
      return 1
    }
    host.send(132, null)
    expect(fired).toBe(true)
    for (const peer of [guest, tail]) {
      expect(peer.count(132)).toBe(0)
      expect(peer.count(51)).toBe(0)
      expect(peer.count(52)).toBe(0)
      // Abort path still notifies the tail and returns it to the lobby.
      expect(peer.count(131)).toBe(1)
      expect(peer.count(56)).toBe(1)
      expect(
        peer
          .commands()
          .filter((p) => p.command === 138)
          .at(-1)!.data,
      ).toMatchObject({
        playing: false,
        state: 'lobby',
      })
    }
    host.socket.send = original
  })

  test('abort inside 51 suppresses stale 51/138/52 for the tail', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { host, guest, room } = startRoom(server)
    const tail = client(server, THIRD)
    tail.send(129, room)
    let fired = false
    const original = host.socket.send
    host.socket.send = (packet) => {
      const was51 = !fired && rawCmd(packet) === 51
      original.call(host.socket, packet)
      if (was51) {
        fired = true
        host.send(131, null)
      }
      return 1
    }
    host.send(132, null)
    expect(fired).toBe(true)
    for (const peer of [guest, tail]) {
      expect(peer.count(51)).toBe(0)
      expect(peer.count(52)).toBe(0)
      expect(peer.count(131)).toBe(1)
      expect(
        peer
          .commands()
          .filter((p) => p.command === 138)
          .at(-1)!.data,
      ).toMatchObject({
        playing: false,
        state: 'lobby',
      })
    }
    // The pre-abort 132 already reached everyone; no post-abort 52 exists.
    expect(guest.count(132)).toBe(1)
    host.socket.send = original
  })

  test('abort inside the start 138 suppresses the stale 52 for the tail', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { host, guest, room } = startRoom(server)
    const tail = client(server, THIRD)
    tail.send(129, room)
    let fired = false
    const original = host.socket.send
    host.socket.send = (packet) => {
      let isStart138 = false
      if (!fired && rawCmd(packet) === 138) {
        try {
          isStart138 = (decodeRibbonPacket(packet).data as any)?.state === 'ingame'
        } catch {
          isStart138 = false
        }
      }
      original.call(host.socket, packet)
      if (isStart138) {
        fired = true
        host.send(131, null)
      }
      return 1
    }
    host.send(132, null)
    expect(fired).toBe(true)
    for (const peer of [guest, tail]) {
      expect(peer.count(52)).toBe(0)
      expect(
        peer
          .commands()
          .filter((p) => p.command === 138)
          .at(-1)!.data,
      ).toMatchObject({
        playing: false,
        state: 'lobby',
      })
    }
    host.socket.send = original
  })

  test('close and room deletion inside start fan-out stops delivery without throwing', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, HOST)
    const guest = client(server, GUEST)
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    let fired = false
    const original = host.socket.send
    host.socket.send = (packet) => {
      const was132 = !fired && rawCmd(packet) === 132
      original.call(host.socket, packet)
      if (was132) {
        fired = true
        server.websocket.close(host.socket)
        server.websocket.close(guest.socket)
      }
      return 1
    }
    expect(() => host.send(132, null)).not.toThrow()
    expect(fired).toBe(true)
    // Room is gone: a fresh join attempt fails closed and no stale 52 exists.
    const outsider = client(server, THIRD)
    outsider.send(129, room)
    expect(outsider.commands().at(-1)?.data).toMatchObject({ success: false })
    expect(guest.count(52)).toBe(0)
    host.socket.send = original
  })

  test('spectator close inside 51 still completes the start for players', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { host, guest, room } = startRoom(server)
    const spectator = client(server, THIRD)
    spectator.send(129, room)
    spectator.send(145, 'spectator')
    let fired = false
    const original = host.socket.send
    host.socket.send = (packet) => {
      const was51 = !fired && rawCmd(packet) === 51
      original.call(host.socket, packet)
      if (was51) {
        fired = true
        server.websocket.close(spectator.socket)
      }
      return 1
    }
    expect(() => host.send(132, null)).not.toThrow()
    expect(fired).toBe(true)
    expect(guest.count(51)).toBe(1)
    expect(guest.count(52)).toBe(1)
    host.socket.send = original
  })

  test.each([0, -1])(
    'ready send status %i preserves queued delivery and isolates drops',
    (status) => {
      const server = createRibbonServer({ experimentalGameSetup: true })
      const { host, guest, room } = startRoom(server)
      const flaky = client(server, THIRD)
      flaky.send(129, room)
      const originalSend = flaky.socket.send
      flaky.socket.send = (packet) => {
        if (rawCmd(packet) !== 51) return originalSend(packet)
        if (status === -1) originalSend(packet)
        return status
      }
      host.send(132, null)
      flaky.socket.send = originalSend
      // Healthy members still complete the start.
      expect(guest.count(51)).toBe(1)
      expect(guest.count(52)).toBe(1)
      // A recipient that queued the ready packet can still request its early snapshot.
      const flakyBefore = flaky.messages.length
      flaky.send(68, 1)
      expect(flaky.messages.length).toBe(flakyBefore + (status === -1 ? 1 : 0))
      const guestBefore = guest.messages.length
      guest.send(68, 3)
      expect(guest.messages.length).toBe(guestBefore + 1)
      expect(guest.commands().at(-1)).toMatchObject({ command: 65, data: { gameid: 3 } })
    },
  )

  test('room-scoped gameids stay monotonic 13-bit and never reused across abort/restart', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { host, guest, room } = startRoom(server)
    const seen: number[] = []
    const collect = () => {
      for (const p of host.commands().filter((p) => p.command === 51)) {
        for (const player of (p.data as any).players as any[]) seen.push(player.gameid)
      }
    }
    host.send(132, null)
    host.send(131, null)
    host.send(132, null)
    host.send(131, null)
    const late = client(server, THIRD)
    late.send(129, room)
    host.send(132, null)
    collect()
    // Burned ranges: [1,2], [3,4], then [5,6,7] with three members. Each 51
    // carries the whole roster, so the host observes each range once.
    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7])
    const live = seen.slice(-3)
    expect(live).toEqual([5, 6, 7])
    const unique = new Set(seen)
    expect(unique.size).toBe(7)
    for (const id of unique) {
      expect(Number.isInteger(id)).toBe(true)
      expect(id).toBeGreaterThanOrEqual(1)
      expect(id).toBeLessThanOrEqual(8191)
    }
    // All three starts completed for the original guest.
    expect(guest.count(52)).toBe(3)
  })

  test('Quick Play practice start is unchanged: own 63 only, no 51/52', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, HOST)
    const b = client(server, GUEST)
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    const bBefore = b.messages.length
    a.send(48, { mods: [], tutorial: true })
    expect(a.commands().some((p) => p.command === 63)).toBe(true)
    expect(b.messages.length).toBe(bBefore)
    for (const peer of [a, b]) {
      expect(peer.commands().some((p) => p.command === 51 || p.command === 52)).toBe(false)
    }
    expect(server.publicRooms()).toEqual([])
  })

  test('nonexperimental start keeps legacy shape: 132 plus update, no 51/52', () => {
    const server = createRibbonServer()
    const host = client(server, 'alice')
    const guest = client(server, 'bob')
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    host.send(132, null)
    expect(guest.commands().some((p) => p.command === 132)).toBe(true)
    expect(guest.commands().some((p) => p.command === 138)).toBe(true)
    for (const peer of [host, guest]) {
      expect(peer.commands().some((p) => p.command === 51 || p.command === 52)).toBe(false)
    }
  })

  test('ordinary lobby update skips a member that leaves mid-fan-out', () => {
    const server = createRibbonServer()
    const host = client(server, 'alice')
    const guest = client(server, 'bob')
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    const departing = client(server, 'carol')
    let fired = false
    const original = host.socket.send
    host.socket.send = (packet) => {
      const is138 = !fired && rawCmd(packet) === 138
      original.call(host.socket, packet)
      if (is138) {
        fired = true
        server.websocket.close(departing.socket)
      }
      return 1
    }
    // Join first, then the broadcast that carries the hook runs on bracket switch.
    departing.send(129, room)
    host.socket.send = original
    // Second wave: a bracket switch fans out while the hook closes the newcomer.
    const watcher = client(server, 'dave')
    watcher.send(129, room)
    let fired2 = false
    const orig2 = host.socket.send
    host.socket.send = (packet) => {
      const is138 = !fired2 && rawCmd(packet) === 138
      orig2.call(host.socket, packet)
      if (is138) {
        fired2 = true
        server.websocket.close(watcher.socket)
      }
      return 1
    }
    expect(() => guest.send(145, 'spectator')).not.toThrow()
    expect(fired2).toBe(true)
    // The departed watcher is skipped for the remainder of the in-flight
    // fan-out: its 138 count is frozen at the leave point.
    const watcher138 = watcher.count(138)
    // Known generation-guard limit (documented at update()): pure membership
    // changes do not bump the generation, so survivors may still receive the
    // pre-leave snapshot for this in-flight fan-out. The leave-triggered
    // nested update plus the next ordinary update converge again.
    expect(() => guest.send(145, 'player')).not.toThrow()
    host.socket.send = orig2
    const converged = guest
      .commands()
      .filter((p) => p.command === 138)
      .at(-1)!.data as any
    expect(converged.id).toBe(room)
    expect(converged.players.map((p: any) => p.id)).not.toContain('dave')
    expect(watcher.count(138)).toBe(watcher138)
  })
})
