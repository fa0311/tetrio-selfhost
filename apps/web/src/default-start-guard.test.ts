import { describe, expect, test } from 'bun:test'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'

// Synthetic in-memory traffic only. Default auth maps these fake tokens locally;
// the hex-shaped IDs used for experimental setup are invented test fixtures.
function client(server: ReturnType<typeof createRibbonServer>, token: string) {
  const messages: Uint8Array[] = []
  let closes = 0
  const socket: RibbonSocket = {
    data: {},
    send(data) {
      messages.push(new Uint8Array(data))
    },
    close() {
      closes++
    },
  }
  server.websocket.open(socket)
  server.websocket.message(socket, new Uint8Array([25]))
  let id = 0
  const send = (command: number, data: unknown) =>
    server.websocket.message(socket, encodeRibbonCommand(command, data, ++id))
  send(210, { token })
  const since = (offset: number) => messages.slice(offset).map(decodeRibbonPacket)
  return { messages, send, since, closes: () => closes }
}

function room(
  server: ReturnType<typeof createRibbonServer>,
  hostToken: string,
  guestToken: string,
) {
  const host = client(server, hostToken)
  const guest = client(server, guestToken)
  const before = host.messages.length
  host.send(128, false)
  const created = host.since(before).find((p) => p.command === 128)
  expect(created).toBeDefined()
  const id = (created!.data as { room: { id: string } }).room.id
  expect(typeof id).toBe('string')
  const guestBefore = guest.messages.length
  guest.send(129, id)
  expect(guest.since(guestBefore).find((p) => p.command === 129)?.data).toMatchObject({
    success: true,
  })
  return { host, guest, id }
}

function expectStart(peer: ReturnType<typeof client>, offset: number, experimental: boolean) {
  const packets = peer.since(offset)
  expect(packets.some((p) => p.command === 132)).toBe(true)
  expect(packets.find((p) => p.command === 138)?.data).toMatchObject({
    playing: true,
    state: 'ingame',
  })
  expect(packets.some((p) => p.command === 51)).toBe(experimental)
  expect(packets.some((p) => p.command === 52)).toBe(experimental)
}

describe('synthetic custom-room start guard', () => {
  test.each([false, true])(
    'start, reject repeat, abort and restart (experimental=%s)',
    (experimental) => {
      // The false case deliberately exercises the actual no-argument default.
      const server = experimental
        ? createRibbonServer({ experimentalGameSetup: true })
        : createRibbonServer()
      const { host, guest } = room(server, '000000000000000000000001', '000000000000000000000002')
      let h = host.messages.length
      let g = guest.messages.length
      host.send(132, null)
      expectStart(host, h, experimental)
      expectStart(guest, g, experimental)

      h = host.messages.length
      g = guest.messages.length
      host.send(132, null)
      expect(host.since(h)).toHaveLength(1)
      expect(host.since(h)[0]).toMatchObject({
        command: 132,
        data: { success: false, error: 'Match already started' },
      })
      expect(host.since(h)[0]!.data).toEqual({ success: false, error: 'Match already started' })
      expect(guest.messages.length).toBe(g)
      expect(host.closes()).toBe(0)
      expect(guest.closes()).toBe(0)

      h = host.messages.length
      g = guest.messages.length
      host.send(131, null)
      for (const [peer, offset] of [
        [host, h],
        [guest, g],
      ] as const) {
        expect(peer.since(offset).some((p) => p.command === 131)).toBe(true)
        expect(peer.since(offset).find((p) => p.command === 138)?.data).toMatchObject({
          playing: false,
          state: 'lobby',
        })
      }
      h = host.messages.length
      g = guest.messages.length
      host.send(132, null)
      expectStart(host, h, experimental)
      expectStart(guest, g, experimental)
      expect(host.closes()).toBe(0)
      expect(guest.closes()).toBe(0)
    },
  )

  test('nonhost is rejected before and during play, without affecting host', () => {
    const server = createRibbonServer()
    const { host, guest } = room(server, 'fake-host', 'fake-guest')
    for (const playing of [false, true]) {
      if (playing) host.send(132, null)
      const h = host.messages.length
      const g = guest.messages.length
      guest.send(132, null)
      expect(guest.since(g)).toHaveLength(1)
      expect(guest.since(g)[0]).toMatchObject({
        command: 132,
        data: { success: false, error: 'Only the host may control the match' },
      })
      expect(host.messages.length).toBe(h)
      expect(guest.closes()).toBe(0)
    }
  })

  test('another room remains isolated and can start independently', () => {
    const server = createRibbonServer()
    const a = room(server, 'fake-a-host', 'fake-a-guest')
    const b = room(server, 'fake-b-host', 'fake-b-guest')
    expect(a.id).not.toBe(b.id)
    const bh = b.host.messages.length
    const bg = b.guest.messages.length
    a.host.send(132, null)
    a.host.send(132, null)
    expect(b.host.messages.length).toBe(bh)
    expect(b.guest.messages.length).toBe(bg)
    const ah = a.host.messages.length
    const ag = a.guest.messages.length
    b.host.send(132, null)
    expectStart(b.host, bh, false)
    expectStart(b.guest, bg, false)
    expect(a.host.messages.length).toBe(ah)
    expect(a.guest.messages.length).toBe(ag)
  })

  test('Quick Play 48 retains its own practice behavior when enabled', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, '000000000000000000000003')
    const b = client(server, '000000000000000000000004')
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    const a0 = a.messages.length
    const b0 = b.messages.length
    a.send(48, { mods: [], tutorial: true })
    expect(a.since(a0).some((p) => p.command === 63)).toBe(true)
    expect(a.since(a0).some((p) => p.command === 51 || p.command === 52)).toBe(false)
    expect(b.messages.length).toBe(b0)
    const a1 = a.messages.length
    b.send(48, { mods: [], tutorial: true })
    expect(b.since(b0)).toHaveLength(1)
    expect(b.since(b0)[0]).toMatchObject({
      command: 48,
      data: { success: false, error: 'Match already started' },
    })
    expect(a.messages.length).toBe(a1)
  })
})

// Default (flag-off) match-start reentrancy. Synchronous mock-socket adapter
// only: socket.send runs inline inside the server broadcast loop, so nested
// commands execute before the outer fan-out resumes. No browser or
// real-network proof is claimed; default start carries no gameids/51/52
// (observable room.match===undefined) and must not leak stale 132/138.
function reentryClient(server: ReturnType<typeof createRibbonServer>, token: string) {
  const messages: Uint8Array[] = []
  const socket: RibbonSocket & { closed?: number } = {
    data: {},
    send(data) {
      messages.push(new Uint8Array(data))
      return 1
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

function reentryRoom(
  server: ReturnType<typeof createRibbonServer>,
  hostToken: string,
  guestToken: string,
) {
  const host = reentryClient(server, hostToken)
  const guest = reentryClient(server, guestToken)
  host.send(128, false)
  const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
  guest.send(129, room)
  return { host, guest, room }
}

/** Raw command byte of a server->client packet (4-byte id header). */
const rawCmd = (packet: Uint8Array) => packet[4]

describe('default match-start reentrancy (synchronous mock adapters)', () => {
  test('normal flag-off order unchanged: 132 then ingame 138, no 51/52', () => {
    const server = createRibbonServer()
    const { host, guest } = reentryRoom(server, 'def-host', 'def-guest')
    const hostBefore = host.commands().length
    const guestBefore = guest.commands().length
    host.send(132, null)
    const hostFresh = host.commands().slice(hostBefore)
    const guestFresh = guest.commands().slice(guestBefore)
    for (const fresh of [hostFresh, guestFresh]) {
      expect(fresh.map((p) => p.command)).toEqual([132, 138])
      expect(fresh[1]!.data).toMatchObject({ playing: true, state: 'ingame' })
    }
    for (const peer of [host, guest]) {
      expect(peer.count(132)).toBe(1)
      expect(peer.count(51)).toBe(0)
      expect(peer.count(52)).toBe(0)
    }
    // Observable default identity: no experimental setup payloads, so no
    // match gameids exist (room.match===undefined branch).
    expect(guest.commands().some((p) => p.command === 51 || p.command === 52)).toBe(false)
  })

  test('nested late 129 during first 132 does not get old 132 but gets join + latest 138', () => {
    const server = createRibbonServer()
    const { host, guest, room } = reentryRoom(server, 'def-host', 'def-guest')
    const late = reentryClient(server, 'def-late')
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
    // Late joiner stays out of the old snapshot: no stale 132.
    expect(late.count(132)).toBe(0)
    expect(late.count(51)).toBe(0)
    expect(late.count(52)).toBe(0)
    // But it keeps its own join ack plus the latest ingame update.
    expect(late.commands().some((p) => p.command === 129 && (p.data as any)?.success)).toBe(true)
    expect(late.count(138)).toBeGreaterThan(0)
    expect(
      late
        .commands()
        .filter((p) => p.command === 138)
        .at(-1)!.data,
    ).toMatchObject({
      playing: true,
      state: 'ingame',
    })
    // Survivors still completed the old start from the initial snapshot.
    expect(guest.count(132)).toBe(1)
    expect(
      guest
        .commands()
        .filter((p) => p.command === 138)
        .at(-1)!.data,
    ).toMatchObject({
      playing: true,
      state: 'ingame',
    })
    host.socket.send = original
  })

  test('nested host 131 during first 132 prevents stale tail and late ingame update', () => {
    const server = createRibbonServer()
    const { host, guest, room } = reentryRoom(server, 'def-host', 'def-guest')
    const tail = reentryClient(server, 'def-tail')
    tail.send(129, room)
    const tail138Before = tail.count(138)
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
    // First recipient already holds the old 132; the tail never does.
    expect(host.count(132)).toBe(1)
    expect(guest.count(132)).toBe(0)
    expect(tail.count(132)).toBe(0)
    // Abort still notifies everyone.
    expect(guest.count(131)).toBe(1)
    expect(tail.count(131)).toBe(1)
    // No late ingame update reaches the tail: every fresh 138 is lobby.
    for (const peer of [guest, tail]) {
      const fresh = peer
        .commands()
        .filter((p) => p.command === 138)
        .slice(peer === tail ? tail138Before : 0)
      expect(fresh.length).toBeGreaterThan(0)
      for (const update of fresh) {
        expect(update.data).toMatchObject({ playing: false, state: 'lobby' })
      }
    }
    host.socket.send = original
  })

  test('nested abort/restart prevents old 132/138 tail while new lifecycle stays', () => {
    const server = createRibbonServer()
    const { host, guest, room } = reentryRoom(server, 'def-host', 'def-guest')
    const tail = reentryClient(server, 'def-tail')
    tail.send(129, room)
    const tail138Before = tail.count(138)
    const guest138Before = guest.count(138)
    let fired = false
    const original = host.socket.send
    host.socket.send = (packet) => {
      const was132 = !fired && rawCmd(packet) === 132
      original.call(host.socket, packet)
      if (was132) {
        fired = true
        host.send(131, null)
        host.send(132, null)
      }
      return 1
    }
    host.send(132, null)
    expect(fired).toBe(true)
    // Old 132 tail suppressed: only the fresh restart reaches the survivors.
    expect(host.count(132)).toBe(2)
    expect(guest.count(132)).toBe(1)
    expect(tail.count(132)).toBe(1)
    // Abort notified everyone exactly once (131 + teardown 56).
    for (const peer of [host, guest, tail]) {
      expect(peer.count(131)).toBe(1)
      expect(peer.count(56)).toBe(1)
    }
    // Fresh 138 tail is exactly abort-lobby then restart-ingame: no stale
    // outer ingame lingers after the new lifecycle.
    for (const [peer, before] of [
      [guest, guest138Before],
      [tail, tail138Before],
    ] as const) {
      const fresh = peer
        .commands()
        .filter((p) => p.command === 138)
        .slice(before)
      expect(fresh).toHaveLength(2)
      expect(fresh[0]!.data).toMatchObject({ playing: false, state: 'lobby' })
      expect(fresh[1]!.data).toMatchObject({ playing: true, state: 'ingame' })
    }
    host.socket.send = original
  })

  test('removal during first 132 is skipped for the remainder', () => {
    const server = createRibbonServer()
    const { host, guest, room } = reentryRoom(server, 'def-host', 'def-guest')
    const departing = reentryClient(server, 'def-departing')
    departing.send(129, room)
    const departing132Before = departing.count(132)
    const departing138Before = departing.count(138)
    let fired = false
    const original = host.socket.send
    host.socket.send = (packet) => {
      const was132 = !fired && rawCmd(packet) === 132
      original.call(host.socket, packet)
      if (was132) {
        fired = true
        server.websocket.close(departing.socket)
      }
      return 1
    }
    expect(() => host.send(132, null)).not.toThrow()
    expect(fired).toBe(true)
    // Departed member is skipped: no old 132 and no further updates.
    expect(departing.count(132)).toBe(departing132Before)
    expect(departing.count(138)).toBe(departing138Before)
    // Survivors still complete the default start.
    expect(host.count(132)).toBe(1)
    expect(guest.count(132)).toBe(1)
    for (const peer of [host, guest]) {
      expect(
        peer
          .commands()
          .filter((p) => p.command === 138)
          .at(-1)!.data,
      ).toMatchObject({
        playing: true,
        state: 'ingame',
      })
      expect(peer.count(51)).toBe(0)
      expect(peer.count(52)).toBe(0)
    }
    host.socket.send = original
  })
})
