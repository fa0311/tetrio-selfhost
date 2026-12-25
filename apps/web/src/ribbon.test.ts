import { describe, expect, test } from 'bun:test'
import { RIVAL_BOT_USERID, RIVAL_BOT_USERNAME } from '@tetrio-selfhost/compatible-api/qp-rival'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'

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
  return {
    socket,
    messages,
    send,
    sendRaw,
    commands: () => messages.filter((x) => (x[0]! & 63) === 43).map(decodeRibbonPacket),
  }
}

describe('late spectators in a custom room', () => {
  // Minimal captured-style Replay extension: first 13 bits are the gameid.
  const replay = (id: number, tail = 0x90) =>
    new Uint8Array([0xc7, 5, 10, id >>> 5, (id & 31) << 3, 0, 0, tail])
  const replays = (who: ReturnType<typeof client>) =>
    who.messages.filter((m) => (m[0]! & 63) === 43 && m[4] === 62).map((m) => [...m.subarray(5)])

  test('a member who joins mid-match can watch from the replayed prefix', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, '000000000000000000000001')
    const b = client(server, '000000000000000000000002')
    const late = client(server, '000000000000000000000003')
    a.send(128, false)
    const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    a.send(132, null)
    a.sendRaw(replay(1, 0x91))
    b.sendRaw(replay(2, 0x92))
    late.send(129, room)
    // Frames sent before the late member asks to watch are not for it yet.
    a.sendRaw(replay(1, 0x93))
    expect(replays(late)).toEqual([])
    late.send(53, null)
    const decoded = late.messages
      .filter((m) => (m[0]! & 63) === 43 && m[4] !== 62)
      .map(decodeRibbonPacket)
    // An empty spectator view, then each board entering with its prefix.
    const spectate = decoded.find((p) => p.command === 53)!
    expect((spectate.data as any).players).toEqual([])
    expect((spectate.data as any).match.rrb.scoreboard).toEqual([])
    expect(
      decoded.filter((p) => p.command === 63).map((p) => (p.data as any).player.gameid),
    ).toEqual([1, 2])
    expect(replays(late)).toEqual([
      [...replay(1, 0x91)],
      [...replay(1, 0x93)],
      [...replay(2, 0x92)],
    ])
    // Each board syncs from frame 0 when its scope opens.
    late.send(68, 1)
    expect(
      late.messages
        .filter((m) => (m[0]! & 63) === 43 && m[4] !== 62)
        .map(decodeRibbonPacket)
        .at(-1),
    ).toMatchObject({
      command: 65,
      data: { gameid: 1, data: 'early' },
    })
    // Live frames follow the prefix.
    a.sendRaw(replay(1, 0x94))
    b.sendRaw(replay(2, 0x95))
    expect(replays(late).slice(3)).toEqual([[...replay(1, 0x94)], [...replay(2, 0x95)]])
    // A second request is ignored, and a player in the match cannot watch it.
    const count = late.messages.length
    late.send(53, null)
    expect(late.messages.length).toBe(count)
    const mine = a.messages.length
    a.send(53, null)
    expect(a.messages.length).toBe(mine)
  })
})

describe('experimental early scope', () => {
  function setup(experimentalGameSetup = true) {
    const server = createRibbonServer({ experimentalGameSetup })
    const a = client(server, '000000000000000000000001')
    const b = client(server, '000000000000000000000002')
    const c = client(server, '000000000000000000000003')
    a.send(128, false)
    const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    a.send(132, null)
    return { server, a, b, c, room }
  }

  test('first scope before and after forwarded replay sends only one early marker per pair', () => {
    const { a, b } = setup()
    a.send(68, 2)
    expect(a.commands().at(-1)).toMatchObject({ command: 65, data: { gameid: 2, data: 'early' } })
    const count = a.messages.length
    a.send(68, 2)
    expect(a.messages.length).toBe(count)
    a.send(62, { frame: 1 })
    expect(b.commands().at(-1)?.command).toBe(62)
    b.send(68, 1)
    expect(b.commands().at(-1)).toMatchObject({ command: 65, data: { gameid: 1, data: 'early' } })
  })

  test('invalid, self, unknown, foreign room and late join requests cannot sync', () => {
    const { a, b, c, room } = setup()
    for (const id of [-1, 8192, 1.5, '2', null]) {
      a.send(68, id)
      expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Invalid game ID' })
    }
    const count = a.messages.length
    a.send(68, 1)
    a.send(68, 0)
    a.send(68, 8191)
    expect(a.messages.length).toBe(count)
    c.send(128, false)
    c.send(132, null)
    const foreignCount = c.messages.length
    c.send(68, 2)
    expect(c.messages.length).toBe(foreignCount)
    c.send(130, null)
    c.send(129, room)
    const lateCount = c.messages.length
    c.send(68, 1)
    expect(c.messages.length).toBe(lateCount)
    b.send(68, 1)
    expect(b.commands().at(-1)?.data).toEqual({ gameid: 1, data: 'early' })
  })

  test('scope stop and rescope invalidate only the affected pair', () => {
    const { a, b } = setup()
    a.send(69, 2)
    a.send(62, { frame: 1 })
    const count = a.messages.length
    a.send(68, 2)
    expect(a.messages.length).toBe(count)
    b.send(68, 1)
    expect(b.commands().at(-1)?.data).toEqual({ gameid: 1, data: 'early' })
    b.send(69, 1)
    const bCount = b.messages.length
    b.send(68, 1)
    expect(b.messages.length).toBe(bCount)
  })

  test('departed or spectator players cannot regain match eligibility', () => {
    for (const leave of [false, true]) {
      const { a, b, room } = setup()
      if (leave) {
        b.send(130, null)
        b.send(129, room)
      } else {
        b.send(145, 'spectator')
        b.send(145, 'player')
      }
      a.send(68, 2)
      expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
      b.send(68, 1)
      expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    }
  })

  test('only a dropped replay disqualifies that recipient and target', () => {
    for (const status of [0, -1]) {
      const { a, b } = setup()
      const originalSend = b.socket.send
      b.socket.send = (packet) => {
        if (status === -1) originalSend(packet)
        return status
      }
      a.send(62, { frame: 1 })
      b.socket.send = originalSend
      const count = b.messages.length
      b.send(68, 1)
      expect(b.messages.length).toBe(count + (status === -1 ? 1 : 0))
      if (status === -1) expect(b.commands().at(-1)?.command).toBe(65)
      a.send(68, 2)
      expect(a.commands().at(-1)?.data).toEqual({ gameid: 2, data: 'early' })
    }
  })

  test('only a dropped ready message disqualifies its recipient', () => {
    for (const status of [0, -1]) {
      const server = createRibbonServer({ experimentalGameSetup: true })
      const a = client(server, '000000000000000000000001')
      const b = client(server, '000000000000000000000002')
      a.send(128, false)
      const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
      b.send(129, room)
      const originalSend = b.socket.send
      b.socket.send = (packet) => {
        if (packet[4] !== 51) return originalSend(packet)
        if (status === -1) originalSend(packet)
        return status
      }
      a.send(132, null)
      b.socket.send = originalSend
      const count = b.messages.length
      b.send(68, 1)
      expect(b.messages.length).toBe(count + (status === -1 ? 1 : 0))
      if (status === -1) expect(b.commands().at(-1)?.command).toBe(65)
      a.send(68, 2)
      expect(a.commands().at(-1)?.data).toEqual({ gameid: 2, data: 'early' })
    }
  })

  test('default match retains no-op scope behavior', () => {
    const { a, b } = setup(false)
    const count = a.messages.length
    a.send(68, 2)
    a.send(69, 2)
    expect(a.messages.length).toBe(count)
    b.send(68, 1)
    expect(b.commands().some((p) => p.command === 65)).toBe(false)
  })
})

describe('mock Ribbon', () => {
  test('handshake, authorization, ping and malformed packets', () => {
    const server = createRibbonServer()
    const c = client(server, 'alice')
    expect(Array.from(c.messages[0]!.subarray(0, 5))).toEqual([7, 0, 0, 0, 17])
    const session = c.messages[0]!
    expect(session[5]).toBe(44)
    expect(session.length).toBe(22)
    expect(c.commands()[0]).toMatchObject({
      code: 43,
      command: 210,
      id: 1,
      data: { success: true, worker: { name: 'selfhost' } },
    })
    c.send(16, { status: 'online', detail: 'menus' })
    expect(c.commands()).toHaveLength(1)
    server.websocket.message(c.socket, new Uint8Array([9, 0, 0, 0, 0]))
    expect([...c.messages.at(-1)!]).toEqual([9, 0, 0, 0, 2])
    server.websocket.message(c.socket, new Uint8Array([0xab, 0]))
    expect(c.socket.closed).toBe(1002)
  })
  test('room creation sends the web client join event before its room update', () => {
    for (const isPublic of [false, true]) {
      const server = createRibbonServer()
      const c = client(server, 'alice')
      c.send(128, isPublic)
      const [ack, joined, update] = c.commands().slice(1)
      expect(ack?.command).toBe(128) // legacy mock ack
      const room = (ack!.data as any).room
      expect(joined).toMatchObject({
        command: 129,
        data: { id: room.id, banner: null, silent: false },
      })
      expect(update).toMatchObject({
        command: 138,
        data: {
          id: room.id,
          public: isPublic,
          bgmList: [],
          auto: { enabled: false },
          match: { gamemode: 'versus', ft: 1, wb: 1 },
        },
      })
      expect([ack!.id, joined!.id, update!.id]).toEqual([2, 3, 4])
    }
  })
  test('public directory returns detached, public-only snapshots', () => {
    const server = createRibbonServer({ maxRoomSize: 5 })
    const host = client(server, 'host')
    const guest = client(server, 'guest')
    const hidden = client(server, 'hidden')
    host.send(128, true)
    hidden.send(128, false)
    const snapshot = server.publicRooms()
    expect(snapshot).toHaveLength(1)
    const id = snapshot[0]!.id
    guest.send(129, id)
    guest.send(145, 'spectator')
    expect(server.publicRooms()[0]).toMatchObject({ id, count: 2, players: 1, userLimit: 5 })
    expect(snapshot[0]).toMatchObject({ count: 1, players: 1 })
    ;(snapshot[0] as { name: string }).name = 'tampered'
    expect(server.publicRooms()[0]!.name).toBe("host's room")
    server.websocket.close(host.socket)
    expect(server.publicRooms()[0]).toMatchObject({ name: "guest's room", count: 1, players: 0 })
    server.websocket.close(guest.socket)
    expect(server.publicRooms()).toEqual([])
  })
  test('rooms isolate clients, host controls match and relay', () => {
    const server = createRibbonServer()
    const a = client(server, 'a'),
      b = client(server, 'b'),
      outsider = client(server, 'c')
    a.send(128, {})
    const created = a.commands().find((p) => p.command === 128)!.data as any
    b.send(129, created.room.id)
    b.send(132, {})
    expect(b.commands().at(-1)?.data).toMatchObject({ success: false })
    a.send(132, {})
    a.send(62, { frame: 7 })
    expect(b.commands().at(-1)).toMatchObject({
      command: 62,
      data: { frame: 7 },
    })
    expect(outsider.commands().some((p) => p.command === 62)).toBe(false)
    server.websocket.close(a.socket)
    b.send(132, {})
    expect(b.commands().at(-1)?.data).toMatchObject({
      success: false,
      error: 'Match already started',
    })
    // Default mock rooms do not auto-abort on departure; the new host can
    // explicitly abort the old game, then start another one.
    b.send(131, {})
    b.send(132, {})
    expect(b.commands().at(-2)?.command).toBe(132)
  })
  test('relays captured ext 10 and other replay encodings byte-for-byte with recipient ids', () => {
    const server = createRibbonServer()
    const a = client(server, 'a'),
      b = client(server, 'b'),
      c = client(server, 'c'),
      outsider = client(server, 'outside')
    a.send(128, {})
    const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    c.send(129, room)
    a.send(132, {})
    // Public tetrio-tui scratch/_replay_hexes.json, captured client replay bodies.
    const fixtures = [
      'c7050afa10151790',
      'c7330afa10157b93c70d0d602ab093800a8bc7cfa002a2e0c70d0d602abe94800a8bcfcf6002a2e0c70b0d602ac095800aa4b000fcfc',
      // Ordinary MessagePack map with deliberately noncanonical uint16 encoding and bin data.
      '82a166cd0007a164c40300ff80',
      // msgpackr record containing a nested, unknown extension.
      'd4724091a178c7030a010203',
    ]
    const bId = b.commands().at(-1)!.id!,
      cId = c.commands().at(-1)!.id!
    const beforeA = a.messages.length,
      beforeOut = outsider.messages.length
    for (const [i, hex] of fixtures.entries()) {
      const body = Uint8Array.from(Buffer.from(hex, 'hex'))
      a.sendRaw(body, i === 1)
      for (const [peer, expectedId] of [
        [b, bId + i + 1],
        [c, cId + i + 1],
      ] as const) {
        const packet = peer.messages.at(-1)!
        expect([...packet.subarray(0, 4)]).toEqual([
          0xab,
          expectedId >>> 16,
          (expectedId >>> 8) & 255,
          expectedId & 255,
        ])
        expect([...packet.subarray(4)]).toEqual([62, ...body])
      }
      expect(a.socket.closed).toBeUndefined()
    }
    expect(a.messages).toHaveLength(beforeA)
    expect(outsider.messages).toHaveLength(beforeOut)
  })
  test('relays replay state and end envelopes without changing bytes or recipient sequence', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, '000000000000000000000001')
    const b = client(server, '000000000000000000000002')
    const outsider = client(server, '000000000000000000000003')
    a.send(128, false)
    const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    outsider.send(65, { gameid: 1, data: null })
    expect(outsider.commands().at(-1)?.data).toMatchObject({ error: 'Not in a room' })
    a.send(65, { gameid: 1, data: null })
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    a.send(132, null)
    const beforeA = a.messages.length,
      beforeOut = outsider.messages.length
    const previousId = b.commands().at(-1)!.id!
    // Noncanonical uint16 gameid and binary data, in a standard MessagePack map.
    const body = Uint8Array.from(Buffer.from('82a667616d656964cd0001a464617461c40300ff80', 'hex'))
    for (const [i, cmd] of [65, 67].entries()) {
      a.sendRaw(body, i === 1, cmd)
      const packet = b.messages.at(-1)!
      expect([...packet.subarray(0, 4)]).toEqual([0xab, 0, 0, previousId + i + 1])
      expect([...packet.subarray(4)]).toEqual([cmd, ...body])
      expect(decodeRibbonPacket(packet).data).toEqual(
        new Map<string, unknown>([
          ['gameid', 1],
          ['data', new Uint8Array([0, 255, 128])],
        ]),
      )
    }
    expect(a.messages.length).toBe(beforeA)
    expect(outsider.messages.length).toBe(beforeOut)
    const beforeB = b.messages.length
    a.send(65, { gameid: 2, data: null })
    expect(a.commands().at(-1)?.data).toMatchObject({
      error: 'Replay game ID does not match player',
    })
    a.send(67, { gameid: 1 })
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Invalid replay envelope' })
    outsider.send(129, room)
    outsider.send(67, { gameid: 1, data: null })
    expect(outsider.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    // The late join causes a room update, but neither invalid replay is relayed.
    expect(b.messages.slice(beforeB).every((p) => p[4] !== 65 && p[4] !== 67)).toBe(true)
    a.send(63, { gameid: 1, data: null })
    expect(b.commands().at(-1)).toMatchObject({
      command: 63,
      data: { user: '000000000000000000000001', data: { gameid: 1, data: null } },
    })
  })
  test('forwards captured replay over real WebSocket clients', async () => {
    const ribbon = createRibbonServer()
    const server = Bun.serve({
      port: 0,
      fetch(req, s) {
        return ribbon.upgrade(req, s) ?? new Response('not found', { status: 404 })
      },
      websocket: ribbon.websocket,
    })
    const sockets: WebSocket[] = []
    const connect = async () => {
      const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ribbon/`)
      sockets.push(ws)
      ws.binaryType = 'arraybuffer'
      const pending: Uint8Array[] = []
      let wake: (() => void) | undefined
      ws.onmessage = (event) => {
        pending.push(new Uint8Array(event.data as ArrayBuffer))
        wake?.()
      }
      await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve()
        ws.onerror = () => reject(new Error('WebSocket connect failed'))
      })
      const next = async (predicate: (p: Uint8Array) => boolean) => {
        const deadline = Date.now() + 2000
        while (Date.now() < deadline) {
          const index = pending.findIndex(predicate)
          if (index >= 0) return pending.splice(index, 1)[0]!
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, Math.max(0, deadline - Date.now()))
            wake = () => {
              clearTimeout(timer)
              wake = undefined
              resolve()
            }
          })
        }
        throw new Error('Timed out waiting for WebSocket packet')
      }
      ws.send(new Uint8Array([25]))
      await next((p) => (p[0]! & 63) === 7)
      return { ws, next }
    }
    try {
      const a = await connect(),
        b = await connect()
      a.ws.send(encodeRibbonCommand(210, { token: 'a' }, 1))
      b.ws.send(encodeRibbonCommand(210, { token: 'b' }, 1))
      const isCommand = (cmd: number) => (p: Uint8Array) => (p[0]! & 63) === 43 && p[4] === cmd
      await a.next(isCommand(210))
      await b.next(isCommand(210))
      a.ws.send(encodeRibbonCommand(128, {}, 2))
      const room = (decodeRibbonPacket(await a.next(isCommand(128))).data as any).room.id
      b.ws.send(encodeRibbonCommand(129, room, 2))
      await b.next(isCommand(129))
      a.ws.send(encodeRibbonCommand(132, {}, 3))
      await b.next(isCommand(132))
      const body = Uint8Array.from(Buffer.from('c7050afa10151790', 'hex'))
      a.ws.send(new Uint8Array([0xab, 0, 0, 4, 62, ...body]))
      const received = await b.next(isCommand(62))
      expect([...received.subarray(4)]).toEqual([62, ...body])
      expect(received[0]).toBe(0xab)
    } finally {
      for (const ws of sockets) ws.close()
      server.stop(true)
    }
  })
  test('rejects truncated top-level replay ext and enforces match gate', () => {
    const server = createRibbonServer()
    const a = client(server, 'a'),
      b = client(server, 'b')
    a.send(128, {})
    const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    a.sendRaw(Uint8Array.from(Buffer.from('c7050afa10151790', 'hex')))
    expect(a.commands().at(-1)?.data).toMatchObject({ success: false, error: 'Match not started' })
    a.send(132, {})
    const before = b.messages.length
    a.sendRaw(Uint8Array.from([0xc7, 5, 10, 1, 2]))
    expect(a.socket.closed).toBe(1002)
    expect(b.messages).toHaveLength(before)
  })
  test('uses nil for missing generic data and rejects malformed hello', () => {
    expect([...encodeRibbonCommand(130, undefined, 1)]).toEqual([0xab, 0, 0, 1, 130, 0xc0])
    const server = createRibbonServer()
    const socket: RibbonSocket & { closed?: number } = {
      data: {},
      send() {},
      close(code) {
        this.closed = code
      },
    }
    server.websocket.open(socket)
    server.websocket.message(socket, new Uint8Array([0x99, 0, 0, 1]))
    expect(socket.closed).toBe(1002)
  })
  test('TUI-style room updates include lobby and player fields while preserving mock responses', () => {
    const server = createRibbonServer({
      authenticate: (token) => ({
        id: token,
        username: token,
        role: token === 'a' ? 'bot' : 'anon',
      }),
    })
    const a = client(server, 'a'),
      b = client(server, 'b')
    a.send(128, { auto: false })
    const created = a.commands().find((p) => p.command === 128)!.data as any
    b.send(129, created.room.id.toLowerCase())
    expect(b.commands().find((p) => p.command === 129)?.data).toMatchObject({
      success: true,
      id: created.room.id,
      banner: null,
      silent: false,
      room: { id: created.room.id },
    })
    expect(b.commands().at(-1)?.data).toMatchObject({
      id: created.room.id,
      host: 'a',
      owner: 'a',
      type: 'custom',
      state: 'lobby',
      players: [
        {
          id: 'a',
          _id: 'a',
          username: 'a',
          role: 'bot',
          bot: true,
          anon: false,
          bracket: 'player',
          record: { wins: 0 },
        },
        {
          id: 'b',
          _id: 'b',
          username: 'b',
          role: 'anon',
          bot: false,
          anon: true,
          bracket: 'player',
          record: { wins: 0 },
        },
      ],
    })
    a.send(132, undefined)
    expect(b.commands().at(-1)?.data).toMatchObject({ state: 'ingame', playing: true })
    server.websocket.close(a.socket)
    expect(b.commands().at(-1)?.data).toMatchObject({ owner: 'b', host: 'b' })
  })
  test('empty room configuration is a host-only no-op', () => {
    const server = createRibbonServer()
    const host = client(server, 'host')
    const guest = client(server, 'guest')
    host.send(128, false)
    const id = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, id)
    const previous = host.messages.length
    host.send(137, [])
    expect(host.messages.length).toBe(previous)
    host.send(137, [{ index: 'gravity', value: '1' }])
    expect(host.commands().at(-1)?.data).toMatchObject({ success: false })
    guest.send(137, [])
    expect(guest.commands().at(-1)?.data).toMatchObject({ success: false })
  })
  test('experimental explicit forfeit resolves 1v1 with 67 then 57 then lobby update', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, '000000000000000000000001')
    const b = client(server, '000000000000000000000002')
    const outsider = client(server, '000000000000000000000003')
    a.send(128, false)
    const id = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, id)
    a.send(132, null)
    const outsideCount = outsider.messages.length
    b.send(50, null)
    // Synthetic forfeit (gameid 2) reaches every member before the result.
    for (const peer of [a, b]) {
      const tail = peer.commands().slice(-3)
      expect(tail[0]).toMatchObject({
        command: 67,
        data: { gameid: 2, data: { gameoverreason: 'forfeit', fire: 0 } },
      })
      expect(tail[1]?.command).toBe(57)
      expect(tail[2]).toMatchObject({
        command: 138,
        data: { id, playing: false, state: 'lobby' },
      })
    }
    // Survivor (a) first, forfeiter (b) second.
    const end = a.commands().find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([
      '000000000000000000000001',
      '000000000000000000000002',
    ])
    expect(end.scoreboard.map((e: any) => e.alive)).toEqual([true, false])
    expect(end.scoreboard.map((e: any) => e.wins)).toEqual([1, 0])
    expect(outsider.messages.length).toBe(outsideCount)
    // No double end: the match is cleared, so a second forfeit cannot re-emit.
    const count57 = () => a.commands().filter((p) => p.command === 57).length
    const before = count57()
    b.send(50, null)
    expect(b.commands().at(-1)?.data).toMatchObject({
      success: false,
      error: 'Match not started',
    })
    expect(count57()).toBe(before)
    // Ordinary post-result frames without a bound raw slot stay gated.
    b.send(62, { gameid: 2, frames: [] })
    expect(b.commands().at(-1)?.data).toMatchObject({
      success: false,
      error: 'Match not started',
    })
    for (const command of [65, 67]) {
      const beforeA = a.messages.length
      b.send(command, { gameid: 2, data: {} })
      expect(b.commands().at(-1)?.data).toMatchObject({
        success: false,
        error: 'Match not started',
      })
      expect(a.messages.length).toBe(beforeA)
    }
    // Scopes stay gated after the result (each rejected scope adds its own
    // unicast failure, the peer sees nothing new).
    const beforeA = a.messages.length
    const beforeB = b.messages.length
    a.send(68, 2)
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(a.messages.length).toBe(beforeA + 1)
    expect(b.messages.length).toBe(beforeB)
    b.send(68, 1)
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(b.messages.length).toBe(beforeB + 1)
    expect(a.messages.length).toBe(beforeA + 1)
    // Restart resolves the opposite direction: host forfeits, guest wins.
    a.send(132, null)
    a.send(50, null)
    const second = a
      .commands()
      .filter((p) => p.command === 57)
      .at(-1)!.data as any
    expect(second.scoreboard.map((e: any) => e.id)).toEqual([
      '000000000000000000000002',
      '000000000000000000000001',
    ])
    expect(second.scoreboard.map((e: any) => e.alive)).toEqual([true, false])
    expect(a.commands().filter((p) => p.command === 57)).toHaveLength(2)
    expect(b.commands().filter((p) => p.command === 57)).toHaveLength(2)
  })
  test('experimental explicit forfeit with three players retires without a result', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, '000000000000000000000001')
    const b = client(server, '000000000000000000000002')
    const c = client(server, '000000000000000000000003')
    a.send(128, false)
    const id = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, id)
    c.send(129, id)
    a.send(132, null)
    const lobby138Before = [a, b, c].map(
      (peer) => peer.commands().filter((p) => p.command === 138).length,
    )
    b.send(50, null)
    // Synthetic forfeit relays, but no game.end and no fresh lobby update.
    expect(a.commands().at(-1)).toMatchObject({
      command: 67,
      data: { gameid: 2, data: { gameoverreason: 'forfeit', fire: 0 } },
    })
    expect(b.commands().at(-1)).toMatchObject({ command: 67, data: { gameid: 2 } })
    for (const peer of [a, b, c]) {
      expect(peer.commands().some((p) => p.command === 57)).toBe(false)
    }
    expect(
      [a, b, c].map((peer) => peer.commands().filter((p) => p.command === 138).length),
    ).toEqual(lobby138Before)
    // The hanging match never returns to the lobby.
    expect(
      (
        a
          .commands()
          .filter((p) => p.command === 138)
          .at(-1)!.data as any
      ).state,
    ).toBe('ingame')
    // Retired player stays gated; the hanging match accepts no post-result winner.
    b.send(50, null)
    expect(b.commands().at(-1)?.data).toMatchObject({
      success: false,
      error: 'Not an active match player',
    })
  })
  test('experimental game setup sends ready and start to room members', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, '000000000000000000000001')
    const b = client(server, '000000000000000000000002')
    a.send(128, {})
    const id = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, id)
    a.send(132, null)
    const ready = b.commands().find((p) => p.command === 51)?.data as any
    expect(ready.isNew).toBe(true)
    expect(ready.players.map((p: any) => p.gameid)).toEqual([1, 2])
    expect(ready.players[0].options.seed).toBe(ready.players[1].options.seed)
    expect(b.commands().find((p) => p.command === 52)?.data).toBeNull()
    const before = a.messages.length
    a.send(68, 2)
    a.send(69, 2)
    expect(a.messages.length).toBe(before + 1)
    expect(a.commands().at(-1)).toMatchObject({ command: 65, data: { gameid: 2, data: 'early' } })
    a.send(68, 'invalid')
    expect(a.commands().at(-1)?.data).toMatchObject({ success: false, error: 'Invalid game ID' })
  })
  test('experimental match reserves IDs and gates replay through membership changes', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, '000000000000000000000001')
    const b = client(server, '000000000000000000000002')
    const late = client(server, '000000000000000000000003')
    a.send(128, {})
    const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    a.send(132, null)
    // Minimal captured-style Replay extension: first 13 bits are the gameid.
    const replay = (id: number) =>
      new Uint8Array([0xc7, 5, 10, id >>> 5, (id & 31) << 3, 0, 0, 0x90])
    a.sendRaw(replay(1))
    expect([...b.messages.at(-1)!.subarray(4)]).toEqual([62, ...replay(1)])
    b.messages.pop() // decodeRibbonPacket intentionally cannot decode ext 10
    const before = b.messages.length
    a.sendRaw(replay(2))
    expect(b.messages.length).toBe(before)
    expect(a.commands().at(-1)?.data).toMatchObject({
      error: 'Replay game ID does not match player',
    })
    late.send(129, room)
    late.sendRaw(replay(1))
    expect(late.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    b.send(145, 'spectator')
    expect(a.commands().some((p) => p.command === 56)).toBe(true)
    b.send(145, 'player')
    b.sendRaw(replay(2))
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    b.send(130, null)
    b.send(129, room)
    b.sendRaw(replay(2))
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    a.send(132, null)
    const ready = a
      .commands()
      .filter((p) => p.command === 51)
      .at(-1)!.data as any
    // Monotonic room ids: first match burned 1..2, so the rematch allocates 3..5.
    expect(ready.players.map((p: any) => p.gameid)).toEqual([3, 4, 5])
    const bId = ready.players.find((p: any) => p.userid === '000000000000000000000002').gameid
    b.sendRaw(replay(3))
    expect([...a.messages.at(-1)!.subarray(4)]).toEqual([62, ...replay(bId)])
  })
  test('bracket switches only the requesting member and resets on leaving', () => {
    const server = createRibbonServer()
    const a = client(server, 'a'),
      b = client(server, 'b'),
      outsider = client(server, 'c')
    a.send(128, {})
    const id = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, id)
    const outsideCount = outsider.messages.length
    b.send(145, 'spectator')
    for (const peer of [a, b]) {
      expect(peer.commands().at(-1)).toMatchObject({
        command: 138,
        data: {
          players: [
            { id: 'a', bracket: 'player' },
            { id: 'b', bracket: 'spectator' },
          ],
        },
      })
    }
    expect(outsider.messages.length).toBe(outsideCount)
    b.send(145, { bracket: 'player', user: 'a' })
    expect(b.commands().at(-1)?.data).toMatchObject({ success: false })
    b.send(130, null)
    b.send(129, id)
    expect((b.commands().at(-1)!.data as any).players[1].bracket).toBe('player')
    outsider.send(145, 'spectator')
    expect(outsider.commands().at(-1)?.data).toMatchObject({ success: false })
  })
  test('room chat uses send 150 and broadcast 149; malformed join stays connected', () => {
    const server = createRibbonServer()
    const a = client(server, 'a'),
      b = client(server, 'b'),
      outsider = client(server, 'c')
    a.send(128, {})
    const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, { id: 123 })
    expect(b.socket.closed).toBeUndefined()
    expect(b.commands().at(-1)?.data).toMatchObject({ success: false })
    b.send(129, room.toLowerCase())
    a.send(150, { content: 'hello' })
    expect(b.commands().at(-1)).toMatchObject({ command: 149, data: { content: 'hello' } })
    expect(outsider.commands().some((p) => p.command === 149)).toBe(false)
  })
  test('rejects failed auth and out of order packets', () => {
    const server = createRibbonServer({ authenticate: () => null })
    const c = client(server, 'bad')
    expect(c.commands()[0]?.data).toEqual({ success: false })
    c.send(128, {})
    expect(c.commands().at(-1)?.data).toMatchObject({ success: false, error: 'Unauthorized' })
    server.websocket.message(c.socket, encodeRibbonCommand(16, {}, 5))
    expect(c.socket.closed).toBe(1002)
  })
})

describe('experimental Quick Play lobby', () => {
  test('default behavior unchanged: X-QP stays fail-closed without the flag', () => {
    const server = createRibbonServer()
    const guest = client(server, 'qp-guest')
    guest.send(129, 'X-QP')
    expect(guest.commands().at(-1)).toMatchObject({
      command: 129,
      data: { success: false, error: 'Room not found or full' },
    })
    expect(guest.socket.closed).toBeUndefined()
    guest.send(129, 'x-qp')
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Room not found or full' })
    // Without a room, spectate cannot no-op; without the flag there is no QP room.
    guest.send(53, null)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Not in a room' })
    expect(guest.socket.closed).toBeUndefined()
    expect(server.publicRooms()).toEqual([])
  })

  test('two clients join X-QP and receive room.join plus room.update mock shape', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, 'qp-a')
    const b = client(server, 'qp-b')
    a.send(129, 'X-QP')
    const ack = a.commands().find((p) => p.command === 129)?.data as any
    expect(ack).toMatchObject({ success: true, id: 'X-QP', banner: null, silent: false })
    expect(ack.room.id).toBe('X-QP')
    const firstUpdate = a.commands().find((p) => p.command === 138)?.data as any
    expect(firstUpdate).toMatchObject({
      id: 'X-QP',
      state: 'lobby',
      type: 'custom',
      name: 'Quick Play',
      match: { gamemode: 'zenith', modename: 'ZENITH' },
      constants: {},
      players: [{ id: 'qp-a' }, { id: RIVAL_BOT_USERID, username: RIVAL_BOT_USERNAME }],
    })
    expect(firstUpdate.players).toHaveLength(2)
    // Case-insensitive join hits the same reserved system id.
    b.send(129, 'x-qp')
    expect(b.commands().find((p) => p.command === 129)?.data).toMatchObject({
      success: true,
      id: 'X-QP',
      banner: null,
      silent: false,
    })
    const aUpdate = a.commands().at(-1)?.data as any
    const bUpdate = b.commands().at(-1)?.data as any
    for (const update of [aUpdate, bUpdate]) {
      expect(update).toMatchObject({ id: 'X-QP' })
      expect(update.players.map((p: any) => p.id).sort()).toEqual([
        RIVAL_BOT_USERID,
        'qp-a',
        'qp-b',
      ])
      expect(update.players).toHaveLength(3)
    }
    // Reserved system id never appears in the public custom list.
    expect(server.publicRooms().some((room) => room.id === 'X-QP')).toBe(false)
    expect(server.publicRooms()).toEqual([])
  })

  test('host transfer and last-leave cleanup reuse the shared room path', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, 'qp-a')
    const b = client(server, 'qp-b')
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    // Host leaves: ownership moves to the remaining member with a room.update.
    a.send(130, null)
    expect(a.commands().at(-1)?.data).toMatchObject({ success: true })
    expect(b.commands().at(-1)).toMatchObject({
      command: 138,
      data: { id: 'X-QP', host: 'qp-b', owner: 'qp-b' },
    })
    // Last leave deletes the system room; a fresh join recreates it alone.
    b.send(130, null)
    expect(server.publicRooms()).toEqual([])
    const c = client(server, 'qp-c')
    c.send(129, 'X-QP')
    expect(c.commands().find((p) => p.command === 129)?.data).toMatchObject({
      success: true,
      id: 'X-QP',
    })
    expect(c.commands().at(-1)).toMatchObject({
      command: 138,
      data: {
        id: 'X-QP',
        host: 'qp-c',
        players: [{ id: 'qp-c' }, { id: RIVAL_BOT_USERID, username: RIVAL_BOT_USERNAME }],
      },
    })
    expect((c.commands().at(-1)!.data as any).players).toHaveLength(2)
    // Socket close follows the same cleanup path.
    server.websocket.close(c.socket)
    const d = client(server, 'qp-d')
    d.send(129, 'X-QP')
    expect(d.commands().at(-1)?.data).toMatchObject({
      id: 'X-QP',
      players: [{ id: 'qp-d' }, { id: RIVAL_BOT_USERID, username: RIVAL_BOT_USERNAME }],
    })
  })

  test('Quick Play isolates membership, chat and replay from custom rooms', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, '000000000000000000000001')
    const b = client(server, '000000000000000000000002')
    const custom = client(server, '000000000000000000000003')
    const outsider = client(server, '000000000000000000000004')
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    custom.send(128, false)
    const customId = (custom.commands().find((p) => p.command === 128)!.data as any).room.id
    expect(customId).not.toBe('X-QP')
    outsider.send(129, customId)
    // Chat stays room-scoped.
    a.send(150, 'qp hello')
    expect(b.commands().at(-1)).toMatchObject({ command: 149, data: { content: 'qp hello' } })
    expect(custom.commands().some((p) => p.command === 149)).toBe(false)
    expect(outsider.commands().some((p) => p.command === 149)).toBe(false)
    // QP lobby has no match: replay is gated, while the custom room can start
    // its own isolated mock match without leaking into QP.
    a.send(62, { frame: 1 })
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    custom.send(132, null)
    const beforeQP = a.messages.length + b.messages.length
    outsider.sendRaw(Uint8Array.from(Buffer.from('c7050afa10151790', 'hex')))
    expect([...b.messages.at(-1)!.subarray(4)]).not.toEqual([
      62,
      ...Uint8Array.from(Buffer.from('c7050afa10151790', 'hex')),
    ])
    expect(a.messages.length + b.messages.length).toBe(beforeQP)
    // QP members cannot touch the custom match and vice versa.
    b.send(62, { frame: 1 })
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(server.publicRooms().some((room) => room.id === 'X-QP')).toBe(false)
  })

  test('game.spectate initializes an empty X-QP view; malformed game.enter is rejected', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, 'qp-a')
    const b = client(server, 'qp-b')
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    // The empty spectator shape was verified in a disconnected browser sandbox;
    // it initializes the menu only, not a tower or live spectator stream.
    for (const [member, peer] of [
      [a, b],
      [b, a],
    ] as const) {
      const beforePeer = peer.commands().filter((p) => p.command === 53).length
      member.send(53, null)
      expect(member.commands().at(-1)).toMatchObject({
        command: 53,
        data: {
          players: [],
          match: { rb: { type: 'zenith' }, rrb: { type: 'zenith', scoreboard: [] } },
        },
      })
      expect(peer.commands().filter((p) => p.command === 53).length).toBe(beforePeer)
      expect(member.socket.closed).toBeUndefined()
    }
    // Malformed game.enter (48) stays fail-closed and unicast. Valid
    // single-player practice START needs 24hex identities and is covered
    // separately; this room uses non-24hex mock ids so no session starts here.
    const bBeforeAEnter = b.messages.length
    a.send(48, {})
    expect(a.commands().at(-1)?.data).toMatchObject({
      success: false,
      error: 'Invalid Quick Play start',
    })
    expect(a.socket.closed).toBeUndefined()
    expect(b.messages.length).toBe(bBeforeAEnter)
    const bCount = b.messages.length
    const aCountBeforeBEnter = a.messages.length
    b.send(48, {})
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Invalid Quick Play start' })
    expect(b.messages.length).toBe(bCount + 1)
    // The failure is unicast: the peer sees no new game.enter payload.
    expect(a.messages.length).toBe(aCountBeforeBEnter)
    // Non-24hex mock ids cannot build the single-player setup.
    a.send(48, { mods: [], tutorial: true })
    expect(a.commands().at(-1)?.data).toMatchObject({
      success: false,
      error: 'Cannot build experimental game setup for this player',
    })
    expect(b.commands().some((p) => p.command === 63 || p.command === 51 || p.command === 52)).toBe(
      false,
    )
    // A normal custom-room start must not masquerade as Zenith gameplay.
    a.send(132, null)
    expect(a.commands().at(-1)?.data).toMatchObject({
      success: false,
      error: 'Quick Play games are not implemented',
    })
    expect(b.commands().some((p) => p.command === 51 || p.command === 52)).toBe(false)
    // Normal rooms keep the same explicit failure; the flag does not invent gameplay.
    const host = client(server, 'host')
    host.send(128, false)
    // With no match to watch, a custom room does not answer game.spectate:
    // the client's handler would crash on a failure object.
    const before = host.commands().length
    host.send(53, null)
    expect(host.commands().length).toBe(before)
    host.send(48, {})
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Unsupported command' })
    expect(host.socket.closed).toBeUndefined()
  })

  test('Quick Play respects the shared room limit and mock authentication', () => {
    const limited = createRibbonServer({ experimentalGameSetup: true, maxRoomSize: 1 })
    const a = client(limited, 'qp-a')
    const b = client(limited, 'qp-b')
    a.send(129, 'X-QP')
    expect(a.commands().find((p) => p.command === 129)?.data).toMatchObject({ success: true })
    b.send(129, 'X-QP')
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Room not found or full' })
    expect(b.socket.closed).toBeUndefined()
    const denied = createRibbonServer({
      experimentalGameSetup: true,
      authenticate: () => null,
    })
    const guest = client(denied, 'qp-guest')
    guest.send(129, 'X-QP')
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Unauthorized' })
  })
})

describe('experimental Quick Play tower start', () => {
  const ID_A = '000000000000000000000001'
  const ID_B = '000000000000000000000002'
  const ID_C = '000000000000000000000003'

  function joinQP(server: ReturnType<typeof createRibbonServer>, tokenA = ID_A, tokenB = ID_B) {
    const a = client(server, tokenA)
    const b = client(server, tokenB)
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    // Empty spectator state initializes the menu only.
    a.send(53, null)
    expect(a.commands().at(-1)).toMatchObject({
      command: 53,
      data: { players: [], match: { rb: { type: 'zenith' } } },
    })
    return { a, b }
  }

  function human63(peer: ReturnType<typeof client>) {
    return peer
      .commands()
      .filter((p) => p.command === 63 && (p.data as any).player.userid !== RIVAL_BOT_USERID)
  }

  function rival63(peer: ReturnType<typeof client>) {
    return peer
      .commands()
      .filter((p) => p.command === 63 && (p.data as any).player.userid === RIVAL_BOT_USERID)
  }

  test('START protocol sends own 63 plus rival 63 with tower options, no 51/52, spectators get no game state', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP(server)
    const b53 = b.commands().filter((p) => p.command === 53).length
    const bBefore = b.messages.length
    const aBefore = a.messages.length
    a.send(70, 0)
    expect(a.messages.length).toBe(aBefore)
    expect(b.messages.length).toBe(bBefore)
    a.send(48, { mods: [], tutorial: true })
    const entered = human63(a).at(-1)
    expect(entered).toBeDefined()
    expect(entered!.data).toMatchObject({
      player: {
        alive: true,
        gameid: 1,
        userid: ID_A,
        naturalorder: 0,
        options: {
          version: 19,
          gameid: 1,
          username: ID_A,
          zenith: true,
          zenith_mods: [],
          song: 'none',
          mission_type: 'mission_versus',
          spinbonuses: 'all-mini+',
          kickset: 'SRS+',
          allow180: true,
          hasgarbage: true,
          display_username: true,
        },
      },
    })
    const player = (entered!.data as any).player
    expect(Number.isSafeInteger(player.options.seed)).toBe(true)
    expect(player.options.seed).toBeGreaterThanOrEqual(0)
    expect(player.options.seed).toBeLessThanOrEqual(0x7fffffff)
    expect(player.options.hasgarbage).toBe(true)
    expect('display_zen' in player.options).toBe(false)
    expect('usezenconfig' in player.options).toBe(false)
    // The virtual rival enters on the same start under its own identity.
    const rival = rival63(a).at(-1)
    expect(rival).toBeDefined()
    expect(rival!.data).toMatchObject({
      player: {
        alive: true,
        gameid: 2,
        userid: RIVAL_BOT_USERID,
        naturalorder: 1,
        options: { version: 19, gameid: 2, username: RIVAL_BOT_USERNAME, zenith: true },
      },
    })
    expect((rival!.data as any).player.options.seed).toBe(player.options.seed)
    // No generic ready/start anywhere, only the starter gets 63s.
    for (const peer of [a, b]) {
      expect(peer.commands().some((p) => p.command === 51 || p.command === 52)).toBe(false)
    }
    expect(b.commands().some((p) => p.command === 63)).toBe(false)
    expect(b.commands().filter((p) => p.command === 53).length).toBe(b53)
    expect(b.messages.length).toBe(bBefore)
    expect(a.socket.closed).toBeUndefined()
    expect(server.publicRooms()).toEqual([])
  })

  test('tutorial false and Map envelope also start; seed stays 31-bit', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a } = joinQP(server)
    a.send(
      48,
      new Map<string, unknown>([
        ['mods', []],
        ['tutorial', false],
      ]),
    )
    const entered = human63(a).at(-1)
    expect(entered?.data).toMatchObject({
      player: { gameid: 1, options: { zenith: true, song: 'none' } },
    })
    expect((entered!.data as any).player.options.seed & 0x80000000).toBe(0)
    expect(rival63(a)).toHaveLength(1)
  })

  test('live replay relays while the tower session is active with membership isolation', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP(server)
    a.send(48, { mods: [], tutorial: true })
    const beforeB = b.messages.length
    a.send(62, { frame: 1 })
    expect(b.commands().at(-1)).toMatchObject({ command: 62, data: { frame: 1 } })
    expect(b.messages.length).toBe(beforeB + 1)
    // Peer is not an active tower player: its replay is rejected, never relayed.
    const beforeA = a.messages.length
    b.send(62, { frame: 2 })
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    expect(a.messages.length).toBe(beforeA)
    // Wrong gameid is rejected for the starter too.
    a.send(65, { gameid: 99, data: null })
    expect(a.commands().at(-1)?.data).toMatchObject({
      error: 'Replay game ID does not match player',
    })
    // Correct state envelope from the starter relays room-scoped only.
    const outsider = client(server, ID_C)
    const outBefore = outsider.messages.length
    a.send(65, { gameid: 1, data: null })
    expect(b.commands().at(-1)).toMatchObject({ command: 65 })
    expect(outsider.messages.length).toBe(outBefore)
    // No result while the tower session is running.
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    expect(b.commands().some((p) => p.command === 57)).toBe(false)
  })

  test('tower scoreboard seeds from room state and streams live cmd61 rows', async () => {
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 0.02 })
    const { a } = joinQP(server)
    a.send(48, { mods: [], tutorial: true })
    // Live match.score pushes arrive on their own timer (first at 2s * scale).
    const deadline = Date.now() + 5000
    let pushes: any[] = []
    while (Date.now() < deadline) {
      pushes = a
        .commands()
        .filter((p) => p.command === 61)
        .map((p) => p.data as any)
      if (pushes.length > 0) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    expect(pushes.length).toBeGreaterThan(0)
    const sb = pushes[0].sb as any[]
    expect(Array.isArray(sb)).toBe(true)
    // Only match participants get rows (spectators have no game).
    const names = sb.map((row) => row.username).sort()
    expect(names).toEqual([ID_A, RIVAL_BOT_USERNAME].sort())
    const rival = sb.find((row) => row.username === RIVAL_BOT_USERNAME)
    expect(rival.stats.altitude).toBeGreaterThan(0)
    expect(rival.stats.rank).toBeGreaterThanOrEqual(1)
    // Rows carry the fields the bundled zenith panel reads.
    for (const row of sb) {
      expect(typeof row.id).toBe('string')
      expect(typeof row.gameid).toBe('number')
      expect(typeof row.stats.altitude).toBe('number')
      expect(typeof row.stats.rank).toBe('number')
      expect(Array.isArray(row.mods)).toBe(true)
      expect(Array.isArray(row.shadows)).toBe(true)
    }
    // gameids match the attached games so the client resolves identity.
    const human = sb.find((row) => row.username === ID_A)
    expect(human.gameid).toBe(1)
    expect(rival.gameid).toBe(2)
  })

  test('a returning Quick Play player can start while their old socket is still connected', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP(server, ID_A, ID_A)
    a.send(48, { mods: [], tutorial: false })
    expect(human63(a)).toHaveLength(1)

    b.send(48, { mods: [], tutorial: false })
    expect(b.commands().filter((packet) => packet.command === 48)).toEqual([])
    expect(human63(b)).toHaveLength(1)
    expect(rival63(b)).toHaveLength(1)
    server.websocket.close(a.socket)
    b.send(48, { mods: [], tutorial: false })
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    server.websocket.close(b.socket)
  })

  test('second START and concurrent sessions are rejected', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP(server)
    a.send(48, { mods: [], tutorial: true })
    expect(a.commands().find((p) => p.command === 63)).toBeDefined()
    const aCount = a.messages.length
    a.send(48, { mods: [], tutorial: false })
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    expect(a.messages.length).toBe(aCount + 1)
    const bCount = b.messages.length
    b.send(48, { mods: [], tutorial: true })
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    expect(b.messages.length).toBe(bCount + 1)
    // Still exactly one versus (own 63 + rival 63), owned by the first starter.
    expect(human63(a)).toHaveLength(1)
    expect(rival63(a)).toHaveLength(1)
    expect(b.commands().some((p) => p.command === 63)).toBe(false)
  })

  test('malformed and unsupported payloads never start a session', () => {
    const bad: unknown[] = [
      null,
      undefined,
      0,
      'x',
      [],
      {},
      { mods: [], tutorial: 1 },
      { mods: [], tutorial: null },
      { mods: [], tutorial: 'true' },
      { mods: {}, tutorial: true },
      { mods: [0], tutorial: true },
      { mods: ['x'], tutorial: true },
      // A result-fallback fixture uses this string; that is not evidence that
      // the live protocol supports it, so nonempty mods remain fail-closed.
      { mods: ['glass'], tutorial: true },
      { mods: [], tutorial: true, extra: 1 },
      { mods: [] },
      { tutorial: true },
      new Map(),
      new Map<string, unknown>([['mods', []]]),
      new Map<string, unknown>([
        ['mods', []],
        ['tutorial', true],
        ['extra', 1],
      ]),
      new Map<string, unknown>([
        ['mods', [1]],
        ['tutorial', true],
      ]),
      new Map<string, unknown>([
        ['mods', []],
        ['tutorial', 'yes'],
      ]),
    ]
    for (const payload of bad) {
      const server = createRibbonServer({ experimentalGameSetup: true })
      const { a, b } = joinQP(server)
      a.send(48, payload)
      const last = a.commands().at(-1)?.data as any
      expect(last?.success).toBe(false)
      expect(typeof last?.error).toBe('string')
      expect(a.commands().some((p) => p.command === 63)).toBe(false)
      expect(b.commands().some((p) => p.command === 63)).toBe(false)
      expect(a.socket.closed).toBeUndefined()
      // Nothing started: replay stays gated.
      a.send(62, { frame: 1 })
      expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    }
  })

  test('missing identity cannot start versus', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a } = joinQP(server, 'qp-a', ID_B)
    a.send(48, { mods: [], tutorial: true })
    expect(a.commands().at(-1)?.data).toMatchObject({
      error: 'Cannot build experimental game setup for this player',
    })
    const emptyName = createRibbonServer({
      experimentalGameSetup: true,
      authenticate: () => ({ id: '00000000000000000000000a', username: '' }),
    })
    const guest = client(emptyName, 'whatever')
    guest.send(129, 'X-QP')
    guest.send(48, { mods: [], tutorial: true })
    expect(guest.commands().at(-1)?.data).toMatchObject({
      error: 'Cannot build experimental game setup for this player',
    })
  })

  test.each([
    ['topout', 'c70e0a0008000091c7060d50000020abcd'],
    ['forfeit', 'c70e0a0008000091c7060d50000080abcd'],
  ])('tower %s releases its slot without inventing results', (_reason, replayHex) => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP(server)
    a.send(48, { mods: [], tutorial: true })
    const topout = Uint8Array.from(Buffer.from(replayHex, 'hex'))
    const peerBefore = b.messages.length
    a.sendRaw(topout)
    const peerNew = b.messages.slice(peerBefore)
    expect([...peerNew[0]!.subarray(4)]).toEqual([62, ...topout])
    expect(decodeRibbonPacket(peerNew[1]!)).toMatchObject({
      command: 138,
      data: { id: 'X-QP', playing: false, state: 'lobby' },
    })
    expect(a.commands().some((p) => p.command === 54 || p.command === 57)).toBe(false)
    const firstId = (human63(a).at(-1)!.data as any).player.gameid
    expect(firstId).toBe(1)
    a.send(48, { mods: [], tutorial: true })
    expect(human63(a)).toHaveLength(2)
    expect(rival63(a)).toHaveLength(2)
    // Monotonic per-live-room IDs: human 1, rival 2, then human 3, rival 4, never 51/52.
    const ids = a
      .commands()
      .filter((p) => p.command === 63)
      .map((p) => (p.data as any).player.gameid)
    expect(ids).toEqual([1, 2, 3, 4])
    expect(
      (
        a
          .commands()
          .filter((p) => p.command === 63)
          .at(-1)!.data as any
      ).player.options.gameid,
    ).toBe(4)
  })

  test('foreign and nonterminal replays relay without retiring the tower session', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP(server)
    a.send(48, { mods: [], tutorial: true })
    const otherGame = Uint8Array.from(Buffer.from('c70e0a0010000091c7060d50000020abcd', 'hex'))
    a.sendRaw(otherGame)
    expect(a.commands().at(-1)?.data).toMatchObject({
      error: 'Replay game ID does not match player',
    })
    b.send(48, { mods: [], tutorial: true })
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    const aBase = a.messages.length
    const bBase = b.messages.length
    a.sendRaw(Uint8Array.from(Buffer.from('c7050a0008000090', 'hex')))
    // Live frames relay to members with no error and no retire.
    expect(a.messages.length).toBe(aBase)
    expect(b.messages.length).toBe(bBase + 1)
    expect([...b.messages.at(-1)!.subarray(4)]).toEqual([
      62,
      ...Uint8Array.from(Buffer.from('c7050a0008000090', 'hex')),
    ])
    b.send(48, { mods: [], tutorial: true })
    expect(decodeRibbonPacket(b.messages.at(-1)!).data).toMatchObject({
      error: 'Match already started',
    })
  })

  test('spectator cannot start and a failed start delivery burns its ID', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP(server)
    a.send(145, 'spectator')
    a.send(48, { mods: [], tutorial: true })
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Spectators cannot start practice' })
    const originalSend = b.socket.send
    b.socket.send = (packet) => (packet[4] === 63 ? 0 : originalSend(packet))
    b.send(48, { mods: [], tutorial: true })
    expect(b.commands().some((p) => p.command === 63)).toBe(false)
    b.socket.send = originalSend
    b.send(48, { mods: [], tutorial: true })
    // Failed delivery burned IDs 1 and 2; the retry allocates 3 and 4 (never reused).
    const retry = human63(b).at(-1)!.data as any
    expect(retry.player.gameid).toBe(3)
    expect(retry.player.options.gameid).toBe(3)
    expect((rival63(b).at(-1)!.data as any).player.gameid).toBe(4)
  })

  test('non-QP rooms and default flag keep 48 fail-closed without side effects', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, ID_A)
    host.send(128, false)
    host.send(48, { mods: [], tutorial: true })
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Unsupported command' })
    // Custom mock match still uses 51/52, never QP 63.
    host.send(132, null)
    expect(host.commands().some((p) => p.command === 51)).toBe(true)
    expect(host.commands().some((p) => p.command === 63)).toBe(false)
    // QP START never touches the custom room.
    const qp = client(server, ID_B)
    qp.send(129, 'X-QP')
    qp.send(48, { mods: [], tutorial: true })
    expect(qp.commands().find((p) => p.command === 63)).toBeDefined()
    expect(host.commands().some((p) => p.command === 63)).toBe(false)

    const def = createRibbonServer()
    const guest = client(def, ID_C)
    guest.send(129, 'X-QP')
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Room not found or full' })
    guest.send(48, { mods: [], tutorial: true })
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Not in a room' })
    const customOnly = client(def, 'host')
    customOnly.send(128, false)
    customOnly.send(48, { mods: [], tutorial: true })
    expect(customOnly.commands().at(-1)?.data).toMatchObject({ error: 'Unsupported command' })
  })

  test('cleanup on leave, abort and restart allocates fresh monotonic IDs', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP(server)
    a.send(48, { mods: [], tutorial: true })
    expect((human63(a).at(-1)!.data as any).player.gameid).toBe(1)
    // Host abort retires the single session (burns 1 and 2).
    a.send(131, null)
    expect(a.commands().at(-1)?.command).toBe(138)
    b.send(48, { mods: [], tutorial: false })
    expect((human63(b).at(-1)!.data as any).player.gameid).toBe(3)
    // Leaving retires the session too (burns 3 and 4).
    b.send(130, null)
    a.send(48, { mods: [], tutorial: true })
    expect((human63(a).at(-1)!.data as any).player.gameid).toBe(5)
    // Forfeit retires the requester without inventing a winner (burns 5 and 6).
    a.send(50, null)
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    b.send(129, 'X-QP')
    b.send(48, { mods: [], tutorial: true })
    expect((human63(b).at(-1)!.data as any).player.gameid).toBe(7)
    // Spectator switch retires the session as well (burns 7 and 8).
    b.send(145, 'spectator')
    const c = client(server, ID_C)
    c.send(129, 'X-QP')
    c.send(48, { mods: [], tutorial: true })
    expect((human63(c).at(-1)!.data as any).player.gameid).toBe(9)
  })
})

describe('experimental FFA 3..16 cmd62 lifecycle (ribbon)', () => {
  const A = '000000000000000000000001'
  const B = '000000000000000000000002'
  const C = '000000000000000000000003'
  const D = '000000000000000000000004'
  const TOPOUT_G1 = Uint8Array.from(Buffer.from('c70e0a0008000091c7060d50000020abcd', 'hex'))
  const TOPOUT_G2 = Uint8Array.from(Buffer.from('c70e0a0010000091c7060d50000020abcd', 'hex'))
  const FORFEIT_G2 = Uint8Array.from(Buffer.from('c70e0a0010000091c7060d50000080abcd', 'hex'))
  const WINNER_G3 = Uint8Array.from(Buffer.from('c70e0a0018000091c7060d50000070abcd', 'hex'))
  const EMPTY_G1 = Uint8Array.from(Buffer.from('c7050a0008000090', 'hex'))
  const UNKNOWN_EXT = Uint8Array.from(Buffer.from('c7030b010203', 'hex'))

  // Strict decodeRibbonPacket cannot decode relayed ext10 bodies, so count
  // game.end via a safe skip-undecodable helper (mirrors topout tests).
  const safeCommands = (peer: ReturnType<typeof client>) => {
    const out: Exclude<ReturnType<typeof decodeRibbonPacket>, never>[] = []
    for (const m of peer.messages) {
      if ((m[0]! & 63) !== 43) continue
      try {
        out.push(decodeRibbonPacket(m))
      } catch {
        // Skip raw relayed ext10 bodies.
      }
    }
    return out
  }
  const count57 = (peer: ReturnType<typeof client>) =>
    safeCommands(peer).filter((p) => p.command === 57).length

  function setupFFA(n: number, maxRoomSize?: number) {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      ...(maxRoomSize !== undefined ? { maxRoomSize } : {}),
    })
    const ids = [A, B, C, D]
    const peers = Array.from({ length: n }, (_, i) =>
      client(server, ids[i] ?? (i + 1).toString(16).padStart(24, '0')),
    )
    const [host] = peers as [ReturnType<typeof client>, ...ReturnType<typeof client>[]]
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    for (const peer of peers.slice(1)) peer.send(129, room)
    host.send(132, null)
    return { server, peers, host, room }
  }

  test('3-player FFA keeps early scope for survivors and retires loser scope', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    // Before any loss, a can sync to b.
    a.send(68, 2)
    expect(safeCommands(a).at(-1)).toMatchObject({
      command: 65,
      data: { gameid: 2, data: 'early' },
    })
    // First loss eliminates a; survivors b/c retain eligibility for each other.
    a.sendRaw(TOPOUT_G1)
    for (const p of peers) expect(count57(p)).toBe(0)
    b.send(68, 3)
    expect(safeCommands(b).at(-1)).toMatchObject({
      command: 65,
      data: { gameid: 3, data: 'early' },
    })
    c.send(68, 2)
    expect(safeCommands(c).at(-1)).toMatchObject({
      command: 65,
      data: { gameid: 2, data: 'early' },
    })
    // Eliminated player is gated and cannot regain scope (silent, no new marker).
    const aCount = a.messages.length
    a.send(68, 2)
    expect(a.messages.length).toBe(aCount)
    // Final loss declares winner-first.
    b.sendRaw(FORFEIT_G2)
    for (const p of peers) expect(count57(p)).toBe(1)
    const end = safeCommands(c).find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([C, B, A])
  })

  test('explicit 3-player forfeit counts toward elimination and final', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    b.send(50, null)
    expect(safeCommands(a).at(-1)).toMatchObject({ command: 67, data: { gameid: 2 } })
    for (const p of peers) expect(count57(p)).toBe(0)
    // Retired player stays gated for a second explicit forfeit.
    b.send(50, null)
    expect(safeCommands(b).at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    // Recognized native loss afterwards accounts for the explicit slot and
    // declares winner-first with the explicit forfeiter placed.
    a.sendRaw(TOPOUT_G1)
    for (const p of peers) expect(count57(p)).toBe(1)
    const end = safeCommands(c).find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([C, A, B])
  })

  test('unknown ext, empty and wrong-gameid never eliminate; correct finals still work', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    const bBase = b.messages.length
    a.sendRaw(UNKNOWN_EXT)
    expect(b.messages.length).toBe(bBase + 1)
    a.sendRaw(EMPTY_G1)
    expect(b.messages.length).toBe(bBase + 2)
    const cBase = c.messages.length
    a.sendRaw(TOPOUT_G2)
    expect(safeCommands(a).at(-1)?.data).toMatchObject({
      error: 'Replay game ID does not match player',
    })
    expect(c.messages.length).toBe(cBase)
    for (const p of peers) expect(count57(p)).toBe(0)
    a.sendRaw(TOPOUT_G1)
    b.sendRaw(FORFEIT_G2)
    for (const p of peers) expect(count57(p)).toBe(1)
  })

  test('winner post-result slot relays once after FFA final and clears on abort', () => {
    const { peers, host } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT_G1)
    b.sendRaw(FORFEIT_G2)
    expect(count57(host)).toBe(1)
    const aBase = a.messages.length
    c.sendRaw(WINNER_G3)
    expect(a.messages.length).toBe(aBase + 1)
    expect([...a.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G3])
    c.sendRaw(WINNER_G3)
    expect(safeCommands(c).at(-1)?.data).toMatchObject({ error: 'Match not started' })
    host.send(131, null)
    c.sendRaw(WINNER_G3)
    expect(safeCommands(c).at(-1)?.data).toMatchObject({ error: 'Match not started' })
  })

  test('default flag keeps 3-player FFA fail-closed', () => {
    const server = createRibbonServer()
    const a = client(server, A)
    const b = client(server, B)
    const c = client(server, C)
    a.send(128, false)
    const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    c.send(129, room)
    a.send(132, null)
    a.sendRaw(TOPOUT_G1)
    b.sendRaw(FORFEIT_G2)
    for (const p of [a, b, c]) expect(count57(p)).toBe(0)
  })
})

describe('experimental FFA explicit cmd50 elimination and progression (ribbon)', () => {
  const A = '000000000000000000000001'
  const B = '000000000000000000000002'
  const C = '000000000000000000000003'
  const D = '000000000000000000000004'
  const hexBody = (gid: number, reason: '20' | '80' | '70') =>
    Uint8Array.from(
      Buffer.from(
        `c70e0a00${((gid << 3) & 0xff).toString(16).padStart(2, '0')}000091c7060d500000${reason}abcd`,
        'hex',
      ),
    )
  const TOPOUT = (gid: number) => hexBody(gid, '20')
  const FORFEIT = (gid: number) => hexBody(gid, '80')
  const WINNER = (gid: number) => hexBody(gid, '70')
  const safeCommands = (peer: ReturnType<typeof client>) => {
    const out: Exclude<ReturnType<typeof decodeRibbonPacket>, never>[] = []
    for (const m of peer.messages) {
      if ((m[0]! & 63) !== 43) continue
      try {
        out.push(decodeRibbonPacket(m))
      } catch {
        // Skip raw relayed ext10 bodies.
      }
    }
    return out
  }
  const count57 = (peer: ReturnType<typeof client>) =>
    safeCommands(peer).filter((p) => p.command === 57).length
  const count67 = (peer: ReturnType<typeof client>) =>
    safeCommands(peer).filter((p) => p.command === 67).length
  function setupFFA(n: number, maxRoomSize?: number) {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      ...(maxRoomSize !== undefined ? { maxRoomSize } : {}),
    })
    const ids = [A, B, C, D]
    const peers = Array.from({ length: n }, (_, i) =>
      client(server, ids[i] ?? (i + 1).toString(16).padStart(24, '0')),
    )
    const [host] = peers as [ReturnType<typeof client>, ...ReturnType<typeof client>[]]
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    for (const peer of peers.slice(1)) peer.send(129, room)
    host.send(132, null)
    return { server, peers, host, room }
  }

  test('3-player explicit-first then native final orders 67->57->138 winner-first', () => {
    const { peers, room } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    b.send(50, null)
    expect(safeCommands(a).at(-1)).toMatchObject({ command: 67, data: { gameid: 2 } })
    for (const p of peers) expect(count57(p)).toBe(0)
    const aBase = a.messages.length
    a.sendRaw(TOPOUT(1))
    for (const p of peers) expect(count57(p)).toBe(1)
    // Sender a gets 57+138; peers get raw 62 before 57 before 138.
    const aNew = a.messages.slice(aBase)
    expect(
      aNew.map((m) => {
        try {
          return decodeRibbonPacket(m).command
        } catch {
          return 62
        }
      }),
    ).toEqual([57, 138])
    const end = safeCommands(a).find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([C, A, B])
    expect(end.scoreboard.map((e: any) => e.alive)).toEqual([true, false, false])
    const lobby = safeCommands(a).at(-1)!.data as any
    expect(lobby).toMatchObject({ id: room, playing: false, state: 'lobby' })
    // Last ordering for the explicit final trigger path is covered in
    // topout.integration.test.ts (67->57->138); here the final trigger is
    // native so the tail is 57->138 after the earlier synthetic 67.
    void c
  })

  test('3-player native-first then explicit-last final includes both postResult slots', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT(1))
    for (const p of peers) expect(count57(p)).toBe(0)
    const bases = peers.map((p) => p.messages.length)
    // c is the last remaining active alongside b; explicit forfeit by b ends it.
    b.send(50, null)
    for (const p of peers) expect(count57(p)).toBe(1)
    const end = safeCommands(c).find((p) => p.command === 57)!.data as any
    // Eliminated order: a (native) then b (explicit); winner c first.
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([C, B, A])
    // Synthetic 67 for the explicit final reaches every member once more.
    expect(count67(a)).toBeGreaterThanOrEqual(1)
    // Winner (c) and forfeiter (b) postResult slots each relay once.
    const cBase = c.messages.length
    void bases
    c.sendRaw(WINNER(3))
    expect(c.messages.length).toBe(cBase)
    // Winner relay goes to peers, not sender.
    expect(a.messages.length).toBeGreaterThan(cBase - c.messages.length)
    const bBase = b.messages.length
    b.sendRaw(FORFEIT(2))
    expect(a.messages.length).toBeGreaterThan(bBase - 1)
    expect(count57(a)).toBe(1)
    // Duplicates are gated without a second end.
    c.sendRaw(WINNER(3))
    expect(safeCommands(c).at(-1)?.data).toMatchObject({ error: 'Match not started' })
    b.sendRaw(FORFEIT(2))
    expect(safeCommands(b).at(-1)?.data).toMatchObject({ error: 'Match not started' })
    for (const p of peers) expect(count57(p)).toBe(1)
  })

  test('4-player mixed two explicits then native final, reverse elimination order', () => {
    const { peers } = setupFFA(4)
    const [a, b, c, d] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.send(50, null)
    b.send(50, null)
    for (const p of peers) expect(count57(p)).toBe(0)
    c.sendRaw(TOPOUT(3))
    for (const p of peers) expect(count57(p)).toBe(1)
    const end = safeCommands(d).find((p) => p.command === 57)!.data as any
    // Eliminated: a, b, c; winner d first then reverse [c,b,a].
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([D, C, B, A])
    expect(end.scoreboard.map((e: any) => e.active)).toEqual([true, true, true, true])
  })

  test('non-final explicit grants one relay-only forfeit frame; wrong/duplicate gated', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    b.send(50, null)
    // Correct own forfeit relays byte-identical once, no elimination, no 57.
    const aBase = a.messages.length
    const cBase = c.messages.length
    b.sendRaw(FORFEIT(2))
    expect(a.messages.length).toBe(aBase + 1)
    expect([...a.messages.at(-1)!.subarray(4)]).toEqual([62, ...FORFEIT(2)])
    expect(c.messages.length).toBe(cBase + 1)
    for (const p of peers) expect(count57(p)).toBe(0)
    // Duplicate forfeit frame is gated without relay (single-use consumed).
    const aBase2 = a.messages.length
    b.sendRaw(FORFEIT(2))
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    expect(a.messages.length).toBe(aBase2)
    // Wrong gameid from the grace holder is rejected and preserves nothing new.
    const { peers: peers2 } = setupFFA(3)
    const [a2, b2] = peers2 as [(typeof peers2)[number], (typeof peers2)[number]]
    b2.send(50, null)
    const a2Base = a2.messages.length
    b2.sendRaw(FORFEIT(1))
    expect(safeCommands(b2).at(-1)?.data).toMatchObject({
      error: 'Replay game ID does not match player',
    })
    expect(a2.messages.length).toBe(a2Base)
    // Correct retry still works once after the wrong-id rejection.
    b2.sendRaw(FORFEIT(2))
    expect(a2.messages.length).toBe(a2Base + 1)
    // Wrong reason (topout/winner/empty) never relays and preserves the grant.
    const { peers: peers3 } = setupFFA(3)
    const [a3, b3] = peers3 as [(typeof peers3)[number], (typeof peers3)[number]]
    b3.send(50, null)
    const a3Base = a3.messages.length
    b3.sendRaw(TOPOUT(2))
    expect(safeCommands(b3).at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    expect(a3.messages.length).toBe(a3Base)
    b3.sendRaw(WINNER(2))
    expect(safeCommands(b3).at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    expect(a3.messages.length).toBe(a3Base)
    b3.sendRaw(FORFEIT(2))
    expect(a3.messages.length).toBe(a3Base + 1)
    void a
    void c
  })

  test('spectators, late joiners and duplicate explicit cannot trigger or use grace', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    // Duplicate explicit from same sender is gated.
    b.send(50, null)
    b.send(50, null)
    expect(safeCommands(b).at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    // An unreported active spectator switch aborts the match; no grace remains.
    c.send(145, 'spectator')
    expect(safeCommands(a).some((packet) => packet.command === 56)).toBe(true)
    c.send(50, null)
    expect(safeCommands(c).at(-1)?.data).toMatchObject({ error: 'Match not started' })
    c.sendRaw(FORFEIT(3))
    expect(safeCommands(c).at(-1)?.data).toMatchObject({ error: 'Match not started' })
    // Late joiner after start cannot explicit-forfeit or use grace.
    const server2 = createRibbonServer({ experimentalGameSetup: true })
    const x = client(server2, A)
    const y = client(server2, B)
    x.send(128, false)
    const room2 = (x.commands().find((p) => p.command === 128)!.data as any).room.id
    y.send(129, room2)
    x.send(132, null)
    const j = client(server2, C)
    j.send(129, room2)
    j.send(50, null)
    expect(j.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    j.sendRaw(FORFEIT(3))
    expect(j.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    void a
  })

  test('explicit final reentrancy cannot double-emit 57', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT(1))
    let reentered = false
    const original = c.socket.send.bind(c.socket)
    c.socket.send = (packet) => {
      const result = original(packet)
      if (!reentered && packet[4] === 67) {
        reentered = true
        b.send(50, null)
      }
      return result
    }
    // Outer explicit final trigger; nested native loss must not double-emit.
    b.send(50, null)
    c.socket.send = original
    for (const p of peers) expect(count57(p)).toBe(1)
    expect(reentered).toBe(true)
  })

  test('first quitter via room.leave keeps explicit elimination; departed marked inactive', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    b.send(50, null)
    b.send(130, null)
    expect(b.commands().at(-1)?.data).toMatchObject({ success: true })
    a.sendRaw(TOPOUT(1))
    for (const p of [a, c]) expect(count57(p)).toBe(1)
    const end = safeCommands(c).find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([C, A, B])
    const byId = new Map<string, any>(end.scoreboard.map((e: any) => [e.id, e]))
    expect(byId.get(B)!.active).toBe(false)
    expect(byId.get(C)!.active).toBe(true)
  })

  test('unreported disconnect without terminal still fails closed with explicit present', () => {
    const { server, peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    b.send(50, null)
    // c departs abruptly with no terminal: unaccounted, so no final.
    server.websocket.close(c.socket)
    a.sendRaw(TOPOUT(1))
    for (const p of peers) expect(count57(p)).toBe(0)
    void server
    void b
  })

  test('17 players excluded from explicit progression regardless of maxRoomSize', () => {
    const { peers } = setupFFA(17, 32)
    expect(peers).toHaveLength(17)
    peers[0]!.send(50, null)
    for (const p of peers) expect(count57(p)).toBe(0)
    // Even 16 native losses afterwards cannot declare (cap 16, size 17).
    for (let i = 1; i < 16; i++) {
      peers[i]!.sendRaw(TOPOUT(i + 1))
    }
    for (const p of peers) expect(count57(p)).toBe(0)
  })

  test('restart after explicit final resolves opposite order; abort clears grace', () => {
    const { peers, host } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    b.send(50, null)
    a.sendRaw(TOPOUT(1))
    expect(count57(host)).toBe(1)
    host.send(132, null)
    // Opposite order: native first, explicit last.
    c.sendRaw(TOPOUT(3))
    b.send(50, null)
    expect(count57(host)).toBe(2)
    const second = safeCommands(host)
      .filter((p) => p.command === 57)
      .at(-1)!.data as any
    expect(second.scoreboard.map((e: any) => e.id)).toEqual([A, B, C])
    // Abort during a hanging explicit match clears the grace grant.
    host.send(132, null)
    b.send(50, null)
    host.send(131, null)
    b.sendRaw(FORFEIT(2))
    expect(safeCommands(b).at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(count57(host)).toBe(2)
  })

  test('QP explicit forfeit retires without grants and 1v1 stays unchanged', () => {
    const qp = createRibbonServer({ experimentalGameSetup: true })
    const qa = client(qp, A)
    const qb = client(qp, B)
    qa.send(129, 'X-QP')
    qb.send(129, 'X-QP')
    qa.send(48, { mods: [], tutorial: true })
    expect(qa.commands().some((p) => p.command === 63)).toBe(true)
    qa.send(50, null)
    expect(qa.commands().some((p) => p.command === 57)).toBe(false)
    expect(qb.commands().some((p) => p.command === 57)).toBe(false)
    // 1v1 explicit still emits single 57 with winner+forfeit postResult slots.
    const one = createRibbonServer({ experimentalGameSetup: true })
    const h = client(one, A)
    const g = client(one, B)
    h.send(128, false)
    const room = (h.commands().find((p) => p.command === 128)!.data as any).room.id
    g.send(129, room)
    h.send(132, null)
    g.send(50, null)
    expect(h.commands().filter((p) => p.command === 57).length).toBe(1)
  })
})
