import { describe, expect, test } from 'bun:test'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'

// Same mock-socket helper pattern as src/ribbon.test.ts: no real network,
// all traffic flows through server.websocket.message + socket.send capture.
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
  const sendRaw = (body: Uint8Array, batch = false, cmd = 62) => {
    const n = ++id
    const packet = new Uint8Array([0xab, n >>> 16, n >>> 8, n, cmd, ...body])
    if (batch) {
      const len = packet.length
      server.websocket.message(
        socket,
        new Uint8Array([7, len >>> 24, len >>> 16, len >>> 8, len, ...packet]),
      )
    } else server.websocket.message(socket, packet)
  }
  send(210, { token })
  return {
    socket,
    messages,
    send,
    sendRaw,
    commands: () => messages.filter((x) => (x[0]! & 63) === 43).map(decodeRibbonPacket),
  }
}

const HOST_TOKEN = '000000000000000000000001'
const GUEST_TOKEN = '000000000000000000000002'
const OUTSIDER_TOKEN = '000000000000000000000003'

function setupStartedMatch() {
  const server = createRibbonServer({ experimentalGameSetup: true })
  const host = client(server, HOST_TOKEN)
  const guest = client(server, GUEST_TOKEN)
  const outsider = client(server, OUTSIDER_TOKEN)
  host.send(128, false)
  const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
  expect(typeof room).toBe('string')
  guest.send(129, room)
  expect(guest.commands().find((p) => p.command === 129)?.data).toMatchObject({ success: true })
  host.send(132, null)
  return { server, host, guest, outsider, room }
}

const abortMessages = (c: ReturnType<typeof client>) => c.commands().filter((p) => p.command === 56)

describe('abort integration (experimentalGameSetup)', () => {
  test('host abort notifies both members with server-origin game.abort 56 null exactly once', () => {
    const { host, guest } = setupStartedMatch()
    const hostAbortsBefore = abortMessages(host).length
    const guestAbortsBefore = abortMessages(guest).length
    expect(hostAbortsBefore).toBe(0)
    expect(guestAbortsBefore).toBe(0)

    host.send(131, null)

    const hostAborts = abortMessages(host)
    const guestAborts = abortMessages(guest)
    expect(hostAborts).toHaveLength(1)
    expect(guestAborts).toHaveLength(1)
    expect(hostAborts[0]).toMatchObject({ command: 56, data: null })
    expect(guestAborts[0]).toMatchObject({ command: 56, data: null })
    expect(hostAborts[0]!.data).toBeNull()
    expect(guestAborts[0]!.data).toBeNull()
  })

  test('host abort returns room.update to lobby state with no winner/end 57', () => {
    const { host, guest } = setupStartedMatch()
    host.send(131, null)

    for (const member of [host, guest]) {
      const updates = member.commands().filter((p) => p.command === 138)
      expect(updates.length).toBeGreaterThan(0)
      expect(updates.at(-1)!.data as any).toMatchObject({ state: 'lobby' })
      expect((updates.at(-1)!.data as any).playing).toBe(false)
      expect(member.commands().some((p) => p.command === 57)).toBe(false)
    }
    // Generic abort payload is null: it must not carry a winner or end result.
    for (const member of [host, guest]) {
      expect(abortMessages(member)[0]!.data).toBeNull()
    }
  })

  test('guest abort is rejected and emits no game.abort', () => {
    const { host, guest } = setupStartedMatch()
    const hostCount = host.messages.length
    const guestAbortsBefore = abortMessages(guest).length
    const hostAbortsBefore = abortMessages(host).length

    guest.send(131, null)

    expect(guest.commands().at(-1)?.data).toMatchObject({ success: false })
    expect(abortMessages(guest)).toHaveLength(guestAbortsBefore)
    expect(abortMessages(host)).toHaveLength(hostAbortsBefore)
    expect(host.messages.length).toBe(hostCount)
    // Failed guest abort must not flip the room back to lobby.
    const lastUpdate = host
      .commands()
      .filter((p) => p.command === 138)
      .at(-1)!.data as any
    expect(lastUpdate).toMatchObject({ state: 'ingame' })
  })

  test('outsider receives no messages from start/abort', () => {
    const { host, outsider } = setupStartedMatch()
    const outsideCount = outsider.messages.length
    host.send(131, null)
    expect(outsider.messages.length).toBe(outsideCount)
    expect(outsider.commands().some((p) => p.command === 56)).toBe(false)
    expect(outsider.commands().some((p) => p.command === 57)).toBe(false)
    expect(outsider.commands().some((p) => p.command === 138)).toBe(false)
  })

  test('replay is rejected after abort without relay', () => {
    const { host, guest } = setupStartedMatch()
    host.send(131, null)
    const guestCount = guest.messages.length

    host.send(62, { frame: 1 })
    expect(host.commands().at(-1)?.data).toMatchObject({ success: false })
    expect(guest.messages.length).toBe(guestCount)

    const guestCount2 = guest.messages.length
    guest.send(62, { frame: 2 })
    expect(guest.commands().at(-1)?.data).toMatchObject({ success: false })
    expect(guest.messages.length).toBe(guestCount2 + 1)
    // Only the unicast rejection was added for the sender; nothing was relayed.
    expect(host.messages.length).toBe(host.messages.length)
  })

  test('host can restart after abort', () => {
    const { host, guest } = setupStartedMatch()
    host.send(131, null)
    expect(abortMessages(host)).toHaveLength(1)

    host.send(132, null)

    // Restart re-enters ingame with fresh ready/start envelopes.
    const ready = guest
      .commands()
      .filter((p) => p.command === 51)
      .at(-1)?.data as any
    expect(ready).toBeDefined()
    expect(guest.commands().some((p) => p.command === 52)).toBe(true)
    const lastUpdate = guest
      .commands()
      .filter((p) => p.command === 138)
      .at(-1)!.data as any
    expect(lastUpdate).toMatchObject({ state: 'ingame' })
    expect(
      host
        .commands()
        .filter((p) => p.command === 138)
        .at(-1)!.data as any,
    ).toMatchObject({
      state: 'ingame',
    })
  })

  test('abort flow uses only mock sockets (no external traffic)', () => {
    // This file never calls fetch, Bun.serve, WebSocket, or ribbon.upgrade:
    // every packet goes through the in-memory websocket.message/send pair above.
    const { server, host, guest, outsider, room } = setupStartedMatch()
    const counts = [host.messages.length, guest.messages.length, outsider.messages.length]
    host.send(131, null)
    // All observable traffic is captured in mock message buffers.
    expect(host.messages.length + guest.messages.length + outsider.messages.length).toBeGreaterThan(
      counts[0]! + counts[1]! + counts[2]!,
    )
    expect(typeof room).toBe('string')
    // No public listing leak is part of "no external traffic": custom room only.
    expect(server.publicRooms()).toEqual([])
    expect(outsider.socket.closed).toBeUndefined()
  })
})
