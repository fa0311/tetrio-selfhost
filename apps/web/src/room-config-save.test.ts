import { describe, expect, test } from 'bun:test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDatabase } from './database'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'

const ID_A = '000000000000000000000001'
const ID_B = '000000000000000000000002'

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
  return {
    socket,
    messages,
    send,
    commands: () => messages.filter((x) => (x[0]! & 63) === 43).map(decodeRibbonPacket),
  }
}

function setupRoom() {
  const server = createRibbonServer({ experimentalGameSetup: true })
  const host = client(server, ID_A)
  const guest = client(server, ID_B)
  host.send(128, false)
  const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
  guest.send(129, room)
  return { server, host, guest, room }
}

const latest138 = (peer: ReturnType<typeof client>) =>
  peer
    .commands()
    .filter((p) => p.command === 138)
    .at(-1)!.data as any

describe('custom room configuration save', () => {
  test('new rooms echo DEFAULT values so the settings screen agrees with the game', () => {
    const { host } = setupRoom()
    const room = latest138(host)
    expect(room.options.allow180).toBe(true)
    expect(room.options.presets).toBe('DEFAULT')
    expect(room.match).toMatchObject({
      gamemode: 'versus',
      modename: 'VERSUS',
      ft: 1,
      wb: 1,
      gp: 0,
    })
  })

  test('host save merges, broadcasts, and applies to the next start', () => {
    const { host, guest } = setupRoom()
    host.send(137, [
      { index: 'options.allow180', value: false },
      { index: 'match.ft', value: '3' },
    ])
    // No error reply for a successful save.
    expect(host.commands().at(-1)!.command).not.toBe(137)
    // Both members see the merged config on room.update.
    for (const peer of [host, guest]) {
      const room = latest138(peer)
      expect(room.options.allow180).toBe(false)
      expect(room.options.spinbonuses).toBe('all-mini+')
      expect(room.options.presets).toBe('DEFAULT')
      expect(room.match.ft).toBe(3)
    }
    host.send(132, null)
    const ready = guest.commands().find((p) => p.command === 51)!.data as any
    expect(ready.players).toHaveLength(2)
    for (const player of ready.players) {
      expect(player.options.allow180).toBe(false)
      expect(player.options.hasgarbage).toBe(true)
      // Versus HUD travels with every custom start.
      expect(player.options.display_username).toBe(true)
      expect(player.options.slot_counter1).toBe('attack')
      expect(player.options.slot_counter2).toBe('pieces')
      expect(player.options.slot_counter5).toBe('vs')
      expect(player.options.slot_bar1).toBe('impending')
    }
    // Re-enabling works the same way.
    host.send(137, [{ index: 'options.allow180', value: true }])
    expect(latest138(host).options.allow180).toBe(true)
  })

  test('extra game rules and public flag persist to room and game', () => {
    const { host, guest } = setupRoom()
    host.send(137, [
      { index: 'options.infinite_hold', value: true },
      { index: 'options.garbageentry', value: 'CONTINUOUS' },
      { index: 'name', value: 'MY ROOM' },
      { index: 'public', value: true },
    ])
    const echoed = latest138(guest)
    expect(echoed.options.infinite_hold).toBe(true)
    expect(echoed.options.garbageentry).toBe('continuous')
    expect(echoed.name).toBe('MY ROOM')
    expect(echoed.public).toBe(true)
    host.send(132, null)
    const ready = guest.commands().find((p) => p.command === 51)!.data as any
    expect(ready.players[0].options.infinite_hold).toBe(true)
    expect(ready.players[0].options.garbageentry).toBe('continuous')
  })

  test('Map entries and preset expansion apply', () => {
    const { host, guest } = setupRoom()
    host.send(137, [
      new Map([
        ['index', 'options.bagtype'],
        ['value', '7-BAG'],
      ]),
    ])
    expect(latest138(guest).options.bagtype).toBe('7-bag')
    host.send(132, null)
    const ready = guest.commands().find((p) => p.command === 51)!.data as any
    expect(ready.players[0].options.bagtype).toBe('7-bag')
  })

  test('empty save is a no-op success', () => {
    const { host } = setupRoom()
    const before = latest138(host)
    host.send(137, [])
    expect(host.commands().at(-1)!.command).not.toBe(137)
    expect(latest138(host)).toEqual(before)
  })

  test('non-host, malformed, unknown, and out-of-range saves fail closed', () => {
    const { host, guest } = setupRoom()
    guest.send(137, [{ index: 'options.allow180', value: false }])
    expect(guest.commands().at(-1)).toMatchObject({
      command: 137,
      data: { error: 'Only the host may configure the room' },
    })
    const bad: unknown[] = [
      null,
      'options.allow180=false',
      [{ index: 'options.allow180', value: 'yes' }],
      [{ index: 'options.nextcount', value: '7' }],
      [{ index: 'options.nope', value: true }],
      [{ index: 'match.gamemode', value: 'royale' }],
      [
        { index: 'options.allow180', value: false },
        { index: 'options.nope', value: 1 },
      ],
    ]
    for (const data of bad) {
      host.send(137, data)
      expect(host.commands().at(-1)).toMatchObject({
        command: 137,
        data: { error: expect.any(String) },
      })
    }
    // No partial state leaked: the game still starts with DEFAULT rules.
    host.send(132, null)
    const ready = guest.commands().find((p) => p.command === 51)!.data as any
    expect(ready.players[0].options.allow180).toBe(true)
    expect(ready.players[0].options.nextcount).toBe(5)
  })

  test('Quick Play rooms reject room configuration', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, ID_A)
    a.send(129, 'X-QP')
    a.send(137, [{ index: 'options.allow180', value: false }])
    expect(a.commands().at(-1)).toMatchObject({ command: 137, data: { error: expect.any(String) } })
  })
})

test('a saved room can be reopened with its settings after restarting', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tetrio-room-store-'))
  const path = join(dir, 'rooms.sqlite')
  try {
    const initial = openDatabase(path)
    let roomId: string
    try {
      const server = createRibbonServer({ roomStore: initial.rooms })
      const host = client(server, ID_A)
      host.send(128, false)
      roomId = latest138(host).id
      host.send(137, [
        { index: 'options.allow180', value: false },
        { index: 'options.bagtype', value: '14-BAG' },
        { index: 'name', value: 'Saved room' },
        { index: 'public', value: true },
        { index: 'match.ft', value: '3' },
      ])
      expect(latest138(host)).toMatchObject({ public: true, name: 'Saved room' })
      host.send(130, null)
    } finally {
      initial.close()
    }

    const reopened = openDatabase(path)
    try {
      const server = createRibbonServer({ roomStore: reopened.rooms })
      const host = client(server, ID_B)
      expect(server.publicRooms()).toHaveLength(0)
      host.send(129, roomId.toLowerCase())
      expect(latest138(host)).toMatchObject({
        id: roomId,
        state: 'lobby',
        name: 'Saved room',
        public: true,
        options: { allow180: false, bagtype: '14-bag' },
        match: { ft: 3 },
        players: [{ _id: ID_B }],
      })
      expect(server.publicRooms()[0]?.id).toBe(roomId)
    } finally {
      reopened.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
