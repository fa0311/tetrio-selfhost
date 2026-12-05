import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'
import { createApi } from '@tetrio-selfhost/compatible-api/api'

/**
 * Offline documented Quick Play behavior.
 *
 * Ground truth is only the local snapshot + mock in this repo:
 * - `GET /api/rooms/menu` quickplay/royale counters are zero fixtures.
 * - By default, `X-QP` / `X-ROYALE` are unavailable and fail closed; the
 *   separately tested experimental flag enables a limited `X-QP` lobby.
 * - `TETRA LEAGUE` matchmaking is separate and is not emulated here.
 * - No packet ever leaves loopback; no official authentication is used.
 */

function createHarness() {
  const ribbon = createRibbonServer({
    authenticate: (token) => (token ? { id: token, username: token, role: 'anon' as const } : null),
  })
  const api = createApi({
    ribbonEndpoint: '/ribbon/local',
    publicRooms: () => ribbon.publicRooms(),
  })
  const app = new Hono().route('/api', api)
  return { api, app, ribbon }
}

function attach(ribbon: ReturnType<typeof createRibbonServer>, token: string) {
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
  ribbon.websocket.open(socket)
  ribbon.websocket.message(socket, new Uint8Array([25]))
  let id = 0
  const send = (cmd: number, data: unknown) =>
    ribbon.websocket.message(socket, encodeRibbonCommand(cmd, data, ++id))
  send(210, { token })
  return {
    socket,
    messages,
    send,
    commands: () => messages.filter((x) => (x[0]! & 63) === 43).map(decodeRibbonPacket),
  }
}

describe('offline Quick Play documentation', () => {
  test('menu exposes zero quickplay/royale fixtures and an empty room list', async () => {
    const { app, ribbon } = createHarness()
    const menu = (await (await app.request('/api/rooms/menu')).json()) as any
    expect(menu).toEqual({
      success: true,
      quickplay: { playing: 0, total: 0 },
      royale: { playing: 0, total: 0 },
      roomcount: 0,
    })
    const rooms = (await (await app.request('/api/rooms/')).json()) as any
    expect(rooms).toEqual({ success: true, rooms: [] })
    expect(ribbon.publicRooms()).toEqual([])
  })

  test('joining X-QP fails closed without disconnecting', () => {
    const { ribbon } = createHarness()
    const guest = attach(ribbon, 'qp-guest')
    expect(guest.commands()[0]?.data).toMatchObject({ success: true })
    guest.send(129, 'X-QP')
    expect(guest.commands().at(-1)).toMatchObject({
      command: 129,
      data: { success: false, error: 'Room not found or full' },
    })
    expect(guest.socket.closed).toBeUndefined()
    // Lookup is uppercased by the mock, so lowercase fails the same way.
    guest.send(129, 'x-qp')
    expect(guest.commands().at(-1)?.data).toMatchObject({
      success: false,
      error: 'Room not found or full',
    })
    expect(guest.socket.closed).toBeUndefined()
  })

  test('joining X-ROYALE fails closed the same way', () => {
    const { ribbon } = createHarness()
    const guest = attach(ribbon, 'royale-guest')
    guest.send(129, 'X-ROYALE')
    expect(guest.commands().at(-1)).toMatchObject({
      command: 129,
      data: { success: false, error: 'Room not found or full' },
    })
    expect(guest.socket.closed).toBeUndefined()
  })

  test('custom public rooms do not populate quickplay counters', async () => {
    const { app, ribbon } = createHarness()
    const host = attach(ribbon, 'host')
    const guest = attach(ribbon, 'guest')
    host.send(128, true)
    const created = host.commands().find((p) => p.command === 128)!.data as any
    const roomId: string = created.room.id
    expect(roomId).not.toBe('X-QP')
    guest.send(129, roomId)
    expect(guest.commands().find((p) => p.command === 129)?.data).toMatchObject({
      success: true,
      id: roomId,
    })
    const menu = (await (await app.request('/api/rooms/menu')).json()) as any
    expect(menu).toEqual({
      success: true,
      quickplay: { playing: 0, total: 0 },
      royale: { playing: 0, total: 0 },
      roomcount: 1,
    })
    expect(ribbon.publicRooms()).toHaveLength(1)
    expect(ribbon.publicRooms().some((room) => room.id === 'X-QP')).toBe(false)
  })

  test('unimplemented lobby command fails closed and keeps the connection', () => {
    const { ribbon } = createHarness()
    const guest = attach(ribbon, 'qp-guest')
    // 80 is not implemented by the mock; the numeric mapping itself is
    // community-unverified, so this only pins fail-closed behavior.
    guest.send(80, { ready: true })
    expect(guest.commands().at(-1)?.data).toMatchObject({
      success: false,
      error: 'Not in a room',
    })
    expect(guest.socket.closed).toBeUndefined()
    const host = attach(ribbon, 'host')
    host.send(128, true)
    host.send(80, { ready: true })
    expect(host.commands().at(-1)?.data).toMatchObject({
      success: false,
      error: 'Unsupported command',
    })
    expect(host.socket.closed).toBeUndefined()
  })

  test('league queue is separate and unmocked', async () => {
    const { app } = createHarness()
    // The snapshot Quick Play entry (`multi_quickplay -> xr.joinRoom("X-QP")`)
    // is distinct from league matchmaking (`xr.enterMatchmaking()`).
    // The mock implements neither queue: both stay explicit 404s when the
    // router is mounted under /api (outer Hono answers plain-text 404).
    for (const path of ['/api/rooms/league', '/api/rooms/league/queue']) {
      const response = await app.request(path)
      expect(response.status).toBe(404)
    }
  })
})
