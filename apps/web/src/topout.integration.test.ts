import { describe, expect, test } from 'bun:test'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'
import { detectReplayEndReason } from '@tetrio-selfhost/compatible-api/replay-end'

const HOST = '000000000000000000000001'
const GUEST = '000000000000000000000002'
const THIRD = '000000000000000000000003'
const OUTSIDER = '000000000000000000000004'

/** Synthetic ext10 body from the task: gameid 1, single end/topout frame. */
const TOPOUT_G1_HEX = 'c70e0a0008000091c7060d50000020abcd'
/** Same shape with gameid 2 (header 00 08 -> 00 10), for restart/opposite winner. */
const TOPOUT_G2_HEX = 'c70e0a0010000091c7060d50000020abcd'
/** Gameid 1, empty array: valid msgpack, no terminal end. */
const EMPTY_G1_HEX = 'c7050a0008000090'
/** Gameid 2, empty array: valid msgpack, no terminal end. */
const EMPTY_G2_HEX = 'c7050a0010000090'
/** Unknown ext type 11: valid msgpack, not ext10. */
const UNKNOWN_EXT_HEX = 'c7030b010203'
/** Gameid 1, single end/winner frame (same prefix shape as topout, reason winner). */
const WINNER_G1_HEX = 'c70e0a0008000091c7060d50000070abcd'
/** Gameid 2, single end/winner frame. */
const WINNER_G2_HEX = 'c70e0a0010000091c7060d50000070abcd'
/** Gameid 2, single end/forfeit frame (non-winner terminal reason). */
const FORFEIT_G2_HEX = 'c70e0a0010000091c7060d50000080abcd'
/** Gameid 1, single end/forfeit frame. */
const FORFEIT_G1_HEX = 'c70e0a0008000091c7060d50000080abcd'
/** Synthetic gameid 3 ext10 topout: header 00 10 -> 00 18. */
const TOPOUT_G3_HEX = 'c70e0a0018000091c7060d50000020abcd'
/** Synthetic gameid 3 ext10 forfeit. */
const FORFEIT_G3_HEX = 'c70e0a0018000091c7060d50000080abcd'
/** Synthetic gameid 3 ext10 winner (post-result only). */
const WINNER_G3_HEX = 'c70e0a0018000091c7060d50000070abcd'
/** Synthetic gameid 3 ext10 empty array (no terminal). */
const EMPTY_G3_HEX = 'c7050a0018000090'
/** Synthetic gameid 4 ext10 topout: 00 20 -> gameid 4. */
const TOPOUT_G4_HEX = 'c70e0a0020000091c7060d50000020abcd'
/** Synthetic gameid 4 ext10 forfeit. */
const FORFEIT_G4_HEX = 'c70e0a0020000091c7060d50000080abcd'
/** Synthetic gameid 4 ext10 winner. */
const WINNER_G4_HEX = 'c70e0a0020000091c7060d50000070abcd'

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'))
const TOPOUT_G1 = hex(TOPOUT_G1_HEX)
const TOPOUT_G2 = hex(TOPOUT_G2_HEX)
const TOPOUT_G3 = hex(TOPOUT_G3_HEX)
const TOPOUT_G4 = hex(TOPOUT_G4_HEX)
const EMPTY_G1 = hex(EMPTY_G1_HEX)
const EMPTY_G2 = hex(EMPTY_G2_HEX)
const EMPTY_G3 = hex(EMPTY_G3_HEX)
const UNKNOWN_EXT = hex(UNKNOWN_EXT_HEX)
const WINNER_G1 = hex(WINNER_G1_HEX)
const WINNER_G2 = hex(WINNER_G2_HEX)
const WINNER_G3 = hex(WINNER_G3_HEX)
const WINNER_G4 = hex(WINNER_G4_HEX)
const FORFEIT_G1 = hex(FORFEIT_G1_HEX)
const FORFEIT_G2 = hex(FORFEIT_G2_HEX)
const FORFEIT_G3 = hex(FORFEIT_G3_HEX)
const FORFEIT_G4 = hex(FORFEIT_G4_HEX)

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
  // bodies (see ribbon.test.ts `messages.pop()` note); skip those raw replay
  // packets instead of throwing so command helpers stay usable after a relay.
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

function setup1v1(experimentalGameSetup = true) {
  const server = createRibbonServer({ experimentalGameSetup })
  const host = client(server, HOST)
  const guest = client(server, GUEST)
  host.send(128, false)
  const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
  guest.send(129, room)
  host.send(132, null)
  return { server, host, guest, room }
}

function endPayloads(commands: ReturnType<ReturnType<typeof client>['commands']>) {
  return commands.filter((p) => p.command === 57).map((p) => p.data as any)
}

describe('experimental local 1v1 topout integration', () => {
  test('declares winner once, relays byte-identical replay before game.end, lobby update, restart', () => {
    const { host, guest, room } = setup1v1(true)

    // Confirm the synthetic fixture really is gameid-1 topout for the parser.
    expect(detectReplayEndReason(TOPOUT_G1)).toBe('topout')

    const hostBase = host.messages.length
    const guestBase = guest.messages.length
    host.sendRaw(TOPOUT_G1)

    // Peer (guest) receives the replay byte-identical before game.end.
    const guestNew = guest.messages.slice(guestBase)
    expect(guestNew).toHaveLength(3)
    expect([...guestNew[0]!.subarray(4)]).toEqual([62, ...TOPOUT_G1])
    expect([...guestNew[0]!.subarray(5)]).toEqual([...TOPOUT_G1])
    expect(decodeRibbonPacket(guestNew[1]!).command).toBe(57)
    expect(decodeRibbonPacket(guestNew[2]!).command).toBe(138)

    // Sender does not receive its own replay; both get the same game.end.
    const hostNew = host.messages.slice(hostBase)
    expect(hostNew).toHaveLength(2)
    expect(decodeRibbonPacket(hostNew[0]!).command).toBe(57)
    expect(decodeRibbonPacket(hostNew[1]!).command).toBe(138)
    expect(hostNew.some((m) => m[4] === 62)).toBe(false)

    const hostEnd = decodeRibbonPacket(hostNew[0]!).data as any
    const guestEnd = decodeRibbonPacket(guestNew[1]!).data as any
    expect(hostEnd).toEqual(guestEnd)
    // Winner (guest/user2, survivor) first, loser (host/user1, topout) second.
    expect(hostEnd.scoreboard.map((e: any) => e.id)).toEqual([GUEST, HOST])
    expect(hostEnd.leaderboard.map((e: any) => e.id)).toEqual([GUEST, HOST])
    expect(hostEnd.scoreboard.map((e: any) => e.username)).toEqual([GUEST, HOST])
    expect(hostEnd.scoreboard.map((e: any) => e.alive)).toEqual([true, false])
    expect(hostEnd.leaderboard.map((e: any) => e.alive)).toEqual([true, false])
    expect(hostEnd.scoreboard.map((e: any) => e.wins)).toEqual([1, 0])
    expect(hostEnd.scoreboard.map((e: any) => e.active)).toEqual([true, true])
    expect(hostEnd.xpPerUser).toBe(0)
    expect(hostEnd.leaguedata).toBeNull()

    // Exactly once per member.
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)

    // Room.update returns to lobby.
    for (const update of [hostNew[1]!, guestNew[2]!]) {
      const data = decodeRibbonPacket(update).data as any
      expect(data).toMatchObject({
        id: room,
        playing: false,
        state: 'lobby',
        match: { gamemode: 'versus', modename: 'VERSUS' },
      })
    }

    // A second topout after the match ended cannot declare again.
    const hostCount = host.messages.length
    const guestCount = guest.messages.length
    host.sendRaw(TOPOUT_G1)
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)
    // Only the sender's unicast failure is new; the peer sees nothing new.
    expect(guest.messages.length).toBe(guestCount)
    expect(host.messages.length).toBe(hostCount + 1)

    // The room can restart: fresh ready/start, then the opposite topout wins the other way.
    host.send(132, null)
    expect(host.commandCount(51)).toBeGreaterThan(0)
    expect(guest.commands().some((p) => p.command === 52)).toBe(true)
    // Start order is ready(51) -> room.update(138) -> start(52).
    expect(guest.commands().at(-1)?.command).toBe(52)
    expect(guest.commands().at(-2)?.command).toBe(138)
    expect((guest.commands().at(-2)!.data as any).state).toBe('ingame')

    expect(detectReplayEndReason(TOPOUT_G2)).toBe('topout')
    const restartHostBase = host.messages.length
    const restartGuestBase = guest.messages.length
    // Derive current gameids from the latest ready; monotonic ids continue.
    const restartReady = guest
      .commands()
      .filter((p) => p.command === 51)
      .at(-1)!.data as any
    const restartGuestId = restartReady.players.find((p: any) => p.userid === GUEST).gameid
    const expectedRestartTopout = reencodeExt10GameId(TOPOUT_G2, restartGuestId)
    guest.sendRaw(TOPOUT_G2)
    const hostAfter = host.messages.slice(restartHostBase)
    const guestAfter = guest.messages.slice(restartGuestBase)
    // Guest sent, so host is the peer: replay + 57 + 138; guest: 57 + 138.
    expect([...hostAfter[0]!.subarray(4)]).toEqual([62, ...expectedRestartTopout])
    expect(decodeRibbonPacket(hostAfter[1]!).command).toBe(57)
    const secondEnd = decodeRibbonPacket(hostAfter[1]!).data as any
    expect(secondEnd.scoreboard.map((e: any) => e.id)).toEqual([HOST, GUEST])
    expect(secondEnd.scoreboard.map((e: any) => e.alive)).toEqual([true, false])
    expect(guestAfter.some((m) => m[4] === 62)).toBe(false)
    expect(host.commandCount(57)).toBe(2)
    expect(guest.commandCount(57)).toBe(2)
  })

  test('mismatched gameid never declares winner and is not relayed', () => {
    const { host, guest } = setup1v1(true)
    const guestBase = guest.messages.length
    // Host owns gameid 1 but reports gameid 2.
    host.sendRaw(TOPOUT_G2)
    expect(host.commands().at(-1)?.data).toMatchObject({
      error: 'Replay game ID does not match player',
    })
    expect(guest.messages.length).toBe(guestBase)
    expect(host.commandCount(57)).toBe(0)
    expect(guest.commandCount(57)).toBe(0)
  })

  test('unknown ext encoding relays byte-identical without declaring winner', () => {
    const { host, guest } = setup1v1(true)
    expect(detectReplayEndReason(UNKNOWN_EXT)).toBeUndefined()
    const guestBase = guest.messages.length
    host.sendRaw(UNKNOWN_EXT)
    expect(host.socket.closed).toBeUndefined()
    const guestNew = guest.messages.slice(guestBase)
    expect(guestNew).toHaveLength(1)
    expect([...guestNew[0]!.subarray(4)]).toEqual([62, ...UNKNOWN_EXT])
    expect(host.commandCount(57)).toBe(0)
    expect(guest.commandCount(57)).toBe(0)
  })

  test('plain map replay relays without declaring winner', () => {
    const { host, guest } = setup1v1(true)
    const guestBase = guest.messages.length
    host.send(62, { frame: 1 })
    const guestNew = guest.messages.slice(guestBase)
    expect(guestNew).toHaveLength(1)
    expect(decodeRibbonPacket(guestNew[0]!).command).toBe(62)
    expect(decodeRibbonPacket(guestNew[0]!).data).toEqual({ frame: 1 })
    expect(host.commandCount(57)).toBe(0)
    expect(guest.commandCount(57)).toBe(0)
  })

  test('malformed replay closes sender without declaring winner', () => {
    const { host, guest } = setup1v1(true)
    const guestBase = guest.messages.length
    host.sendRaw(Uint8Array.from([0xc7, 5, 10, 1, 2]))
    expect(host.socket.closed).toBe(1002)
    expect(guest.messages.length).toBe(guestBase)
    expect(host.commandCount(57)).toBe(0)
    expect(guest.commandCount(57)).toBe(0)
  })

  test('native self-reported forfeit relays before an experimental 1v1 result', () => {
    const { host, guest } = setup1v1(true)
    expect(detectReplayEndReason(FORFEIT_G2)).toBe('forfeit')
    const hostBase = host.messages.length
    guest.sendRaw(FORFEIT_G2)
    const events = host.messages.slice(hostBase)
    expect([...events[0]!.subarray(4)]).toEqual([62, ...FORFEIT_G2])
    expect(decodeRibbonPacket(events[1]!).command).toBe(57)
    expect(decodeRibbonPacket(events[2]!).command).toBe(138)
    for (const peer of [host, guest]) {
      const result = endPayloads(peer.commands())
      expect(result).toHaveLength(1)
      expect(result[0].scoreboard.map((entry: any) => [entry.id, entry.alive])).toEqual([
        [HOST, true],
        [GUEST, false],
      ])
    }
    const before = guest.messages.length
    host.sendRaw(WINNER_G1)
    expect([...guest.messages[before]!.subarray(4)]).toEqual([62, ...WINNER_G1])
    const hostBeforeStop = host.messages.length
    host.send(69, 2)
    expect(host.messages.length).toBe(hostBeforeStop)
    host.send(68, 2)
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(1)
  })

  test('native forfeiter may stop a stale scope after leaving', () => {
    const { host, guest } = setup1v1(true)
    host.sendRaw(FORFEIT_G1)
    expect(endPayloads(guest.commands())[0].scoreboard.map((entry: any) => entry.id)).toEqual([
      GUEST,
      HOST,
    ])
    host.send(130, null)
    const afterLeave = host.messages.length
    host.send(69, 2)
    expect(host.messages.length).toBe(afterLeave)
    host.send(69, -1)
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Invalid game ID' })
    host.send(68, 2)
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Not in a room' })
  })

  test('a top-out caused by garbage (garbagesmash) ends the 1v1 like topout', () => {
    const { host, guest } = setup1v1(true)
    guest.sendRaw(hex('c70e0a0010000091c7060d50000030abcd'))
    const end = host.commands().find((p) => p.command === 57)!.data as any
    expect(end.leaderboard[0].id).toBe(HOST)
    expect(guest.commands().some((p) => p.command === 57)).toBe(true)
  })

  test('garbagesmash eliminates a free-for-all player and the last one wins', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const peers = [HOST, GUEST, '000000000000000000000003'].map((t) => client(server, t))
    peers[0]!.send(128, false)
    const room = (peers[0]!.commands().find((p) => p.command === 128)!.data as any).room.id
    peers[1]!.send(129, room)
    peers[2]!.send(129, room)
    peers[0]!.send(132, null)
    peers[1]!.sendRaw(hex('c70e0a0010000091c7060d50000030abcd'))
    expect(peers[0]!.commands().some((p) => p.command === 57)).toBe(false)
    peers[2]!.sendRaw(hex('c70e0a0018000091c7060d50000030abcd'))
    const end = peers[0]!.commands().find((p) => p.command === 57)!.data as any
    expect(end.leaderboard[0].id).toBe(HOST)
  })

  test('non-topout ext relays without declaring winner', () => {
    const { host, guest } = setup1v1(true)
    expect(detectReplayEndReason(EMPTY_G1)).toBeUndefined()
    const guestBase = guest.messages.length
    host.sendRaw(EMPTY_G1)
    expect(host.socket.closed).toBeUndefined()
    const guestNew = guest.messages.slice(guestBase)
    expect(guestNew).toHaveLength(1)
    expect([...guestNew[0]!.subarray(4)]).toEqual([62, ...EMPTY_G1])
    expect(host.commandCount(57)).toBe(0)
    expect(guest.commandCount(57)).toBe(0)
  })

  test('3-player topout relays without declaring winner', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, HOST)
    const guest = client(server, GUEST)
    const third = client(server, THIRD)
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    third.send(129, room)
    host.send(132, null)
    const guestBase = guest.messages.length
    const thirdBase = third.messages.length
    host.sendRaw(TOPOUT_G1)
    // Relayed to both peers (room has 3 members) but no game.end anywhere.
    expect([...guest.messages.at(-1)!.subarray(4)]).not.toContain(57)
    expect(guest.messages.length).toBe(guestBase + 1)
    expect([...guest.messages.at(-1)!.subarray(4)]).toEqual([62, ...TOPOUT_G1])
    expect(third.messages.length).toBe(thirdBase + 1)
    expect([...third.messages.at(-1)!.subarray(4)]).toEqual([62, ...TOPOUT_G1])
    expect(host.commandCount(57)).toBe(0)
    expect(guest.commandCount(57)).toBe(0)
    expect(third.commandCount(57)).toBe(0)
  })

  test('without experimental flag topout relays without declaring winner', () => {
    const { host, guest } = setup1v1(false)
    const guestBase = guest.messages.length
    host.sendRaw(TOPOUT_G1)
    expect(host.socket.closed).toBeUndefined()
    const guestNew = guest.messages.slice(guestBase)
    expect(guestNew).toHaveLength(1)
    expect([...guestNew[0]!.subarray(4)]).toEqual([62, ...TOPOUT_G1])
    expect(host.commandCount(57)).toBe(0)
    expect(guest.commandCount(57)).toBe(0)
    expect(endPayloads(host.commands())).toHaveLength(0)
  })

  test('outsider and spectator isolation', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, HOST)
    const guest = client(server, GUEST)
    const spectator = client(server, THIRD)
    const outsider = client(server, OUTSIDER)
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    spectator.send(129, room)
    spectator.send(145, 'spectator')
    host.send(132, null)

    // Outsider never joins: sees nothing from the match.
    const outsiderBase = outsider.messages.length
    host.sendRaw(TOPOUT_G1)
    expect(outsider.messages.length).toBe(outsiderBase)
    expect(outsider.commandCount(57)).toBe(0)
    expect(outsider.commandCount(62)).toBe(0)

    // With a spectator present the 1v1 still declares; spectator is a room
    // member so broadcast reaches it, but it was excluded from the match.
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)
    expect(spectator.commandCount(57)).toBe(1)
    const spectatorReplay = spectator.messages.find((m) => m[4] === 62)
    expect(spectatorReplay).toBeDefined()
    expect([...spectatorReplay!.subarray(4)]).toEqual([62, ...TOPOUT_G1])

    // A spectator cannot trigger a result on the next match.
    host.send(132, null)
    const before57 = host.commandCount(57)
    spectator.sendRaw(TOPOUT_G1)
    expect(spectator.commands().at(-1)?.data).toMatchObject({
      error: 'Not an active match player',
    })
    expect(host.commandCount(57)).toBe(before57)
    expect(guest.commandCount(57)).toBe(before57)
    expect(spectator.commandCount(57)).toBe(before57)

    // An outsider that late-joins after the result also cannot trigger one.
    outsider.send(129, room)
    outsider.sendRaw(TOPOUT_G1)
    expect(outsider.commands().at(-1)?.data).toMatchObject({
      error: 'Not an active match player',
    })
    expect(host.commandCount(57)).toBe(before57)
  })

  test('winner terminal replay relays once without second game.end', () => {
    expect(detectReplayEndReason(WINNER_G2)).toBe('winner')
    const { host, guest } = setup1v1(true)
    host.sendRaw(TOPOUT_G1)
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)

    const hostBase = host.messages.length
    const guestBase = guest.messages.length
    guest.sendRaw(WINNER_G2)

    // Relayed byte-identical to the other room member; sender gets nothing.
    expect(host.messages.length).toBe(hostBase + 1)
    expect([...host.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G2])
    expect(guest.messages.length).toBe(guestBase)
    // No score re-emission, no lobby resurrection broadcast.
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)
    expect(
      host.messages.slice(hostBase).filter((m) => {
        try {
          return decodeRibbonPacket(m).command === 57
        } catch {
          return false
        }
      }),
    ).toHaveLength(0)

    // Other packets stay forbidden after game end and do not consume the slot.
    // (Slot is already consumed here, so these must fail with Match not started.)
    host.send(65, { gameid: 1, data: 'x' })
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    host.send(68, 2)
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
  })

  test('winner mismatched gameid is rejected and does not consume the slot', () => {
    expect(detectReplayEndReason(WINNER_G1)).toBe('winner')
    const { host, guest } = setup1v1(true)
    host.sendRaw(TOPOUT_G1)
    const hostBase = host.messages.length
    // Guest owns gameid 2 but reports gameid 1 winner.
    guest.sendRaw(WINNER_G1)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.messages.length).toBe(hostBase)
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)
    // Correct retry still succeeds exactly once.
    guest.sendRaw(WINNER_G2)
    expect(host.messages.length).toBe(hostBase + 1)
    expect([...host.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G2])
    expect(host.commandCount(57)).toBe(1)
  })

  test('winner unknown ext is rejected without relay and preserves the slot', () => {
    expect(detectReplayEndReason(UNKNOWN_EXT)).toBeUndefined()
    const { host, guest } = setup1v1(true)
    host.sendRaw(TOPOUT_G1)
    const hostBase = host.messages.length
    guest.sendRaw(UNKNOWN_EXT)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.messages.length).toBe(hostBase)
    expect(host.commandCount(57)).toBe(1)
    // Slot preserved: correct winner still relays.
    guest.sendRaw(WINNER_G2)
    expect(host.messages.length).toBe(hostBase + 1)
    expect([...host.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G2])
  })

  test('winner malformed body closes sender without game.end', () => {
    const { host, guest } = setup1v1(true)
    host.sendRaw(TOPOUT_G1)
    const hostBase = host.messages.length
    guest.sendRaw(Uint8Array.from([0xc7, 5, 10, 1, 2]))
    expect(guest.socket.closed).toBe(1002)
    expect(host.messages.length).toBe(hostBase)
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)
  })

  test('winner non-winner reason is rejected and preserves the slot', () => {
    expect(detectReplayEndReason(TOPOUT_G2)).toBe('topout')
    expect(detectReplayEndReason(FORFEIT_G2)).toBe('forfeit')
    expect(detectReplayEndReason(EMPTY_G2)).toBeUndefined()
    const { host, guest } = setup1v1(true)
    host.sendRaw(TOPOUT_G1)
    const hostBase = host.messages.length
    // Correct gameid but terminal reason is topout, not winner.
    guest.sendRaw(TOPOUT_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.messages.length).toBe(hostBase)
    // Forfeit reason is also terminal but not winner.
    guest.sendRaw(FORFEIT_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.messages.length).toBe(hostBase)
    // Empty array has no terminal end.
    guest.sendRaw(EMPTY_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.messages.length).toBe(hostBase)
    expect(host.commandCount(57)).toBe(1)
    // Correct winner still works once.
    guest.sendRaw(WINNER_G2)
    expect([...host.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G2])
    expect(host.commandCount(57)).toBe(1)
  })

  test('winner duplicate is rejected after consumption', () => {
    const { host, guest } = setup1v1(true)
    host.sendRaw(TOPOUT_G1)
    guest.sendRaw(WINNER_G2)
    const hostBase = host.messages.length
    const guestBase = guest.messages.length
    guest.sendRaw(WINNER_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.messages.length).toBe(hostBase)
    expect(guest.messages.length).toBe(guestBase + 1)
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)
  })

  test('pre-start spectator and late join cannot use winner slot', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, HOST)
    const guest = client(server, GUEST)
    const spectator = client(server, THIRD)
    const outsider = client(server, OUTSIDER)
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    spectator.send(129, room)
    spectator.send(145, 'spectator')
    host.send(132, null)
    host.sendRaw(TOPOUT_G1)
    expect(host.commandCount(57)).toBe(1)
    // Pre-start spectator has no allocated gameid: any winner frame fails.
    const hostBase = host.messages.length
    spectator.sendRaw(WINNER_G2)
    expect(spectator.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(1)
    // Late join after the result cannot trigger or claim the slot.
    outsider.send(129, room)
    const afterJoin57 = host.commandCount(57)
    outsider.sendRaw(WINNER_G2)
    expect(outsider.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(afterJoin57)
    expect(host.messages.length).toBeGreaterThanOrEqual(hostBase)
    // The true winner slot still works and relays to all other members.
    const specBase = spectator.messages.length
    const outBase = outsider.messages.length
    guest.sendRaw(WINNER_G2)
    expect(spectator.messages.length).toBe(specBase + 1)
    expect([...spectator.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G2])
    expect(outsider.messages.length).toBe(outBase + 1)
    expect([...outsider.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G2])
    expect(host.commandCount(57)).toBe(1)
  })

  test('winner slot clears on leave/rejoin', () => {
    const { server, host, guest, room } = setup1v1(true)
    void server
    host.sendRaw(TOPOUT_G1)
    expect(host.commandCount(57)).toBe(1)
    // Winner leaves and rejoins with the same connection: slot is gone.
    guest.send(130, null)
    guest.send(129, room)
    const hostBase = host.messages.length
    guest.sendRaw(WINNER_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.messages.length).toBe(hostBase)
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)
  })

  test('winner slot clears on spectator change, abort, and restart', () => {
    const { host, guest } = setup1v1(true)
    host.sendRaw(TOPOUT_G1)
    // Winner switches to spectator: its own slot is cleared.
    guest.send(145, 'spectator')
    guest.sendRaw(WINNER_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(1)
    guest.send(145, 'player')

    // Host abort clears any remaining grace without resurrecting play.
    host.send(131, null)
    const afterAbort57 = host.commandCount(57)
    guest.sendRaw(WINNER_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(afterAbort57)

    // Restart: stale loser permission must not survive; opposite result wins.
    host.send(132, null)
    expect(detectReplayEndReason(TOPOUT_G2)).toBe('topout')
    expect(detectReplayEndReason(WINNER_G1)).toBe('winner')
    guest.sendRaw(TOPOUT_G2)
    expect(host.commandCount(57)).toBe(2)
    // New winner is host; derive its current gameid from the latest ready.
    const restartReady2 = host
      .commands()
      .filter((p) => p.command === 51)
      .at(-1)!.data as any
    const restartHostId = restartReady2.players.find((p: any) => p.userid === HOST).gameid
    const expectedWinner = reencodeExt10GameId(WINNER_G1, restartHostId)
    const guestBase = guest.messages.length
    host.sendRaw(WINNER_G1)
    expect(guest.messages.length).toBe(guestBase + 1)
    expect([...guest.messages.at(-1)!.subarray(4)]).toEqual([62, ...expectedWinner])
    expect(host.commandCount(57)).toBe(2)
    // Old loser (guest) cannot reuse a stale slot after the second result.
    guest.sendRaw(WINNER_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(2)
    // Duplicate from the new winner is also rejected.
    host.sendRaw(WINNER_G1)
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(2)
  })
})

describe('experimental explicit forfeit 1v1 lifecycle', () => {
  test('synchronous socket reentry cannot retire the survivor twice', () => {
    const { host, guest } = setup1v1(true)
    const originalSend = guest.socket.send.bind(guest.socket)
    let reentered = false
    guest.socket.send = (packet) => {
      const result = originalSend(packet)
      if (!reentered && packet[4] === 67) {
        reentered = true
        host.send(50, null)
      }
      return result
    }
    guest.send(50, null)
    expect(reentered).toBe(true)
    expect(host.commandCount(67)).toBe(1)
    expect(guest.commandCount(67)).toBe(1)
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)
  })

  test('explicit forfeit relays synthetic 67 then exactly one 57 then lobby update', () => {
    expect(detectReplayEndReason(FORFEIT_G1)).toBe('forfeit')
    const { host, guest, room } = setup1v1(true)
    const hostBase = host.messages.length
    const guestBase = guest.messages.length
    // Guest (gameid 2) forfeits; survivor is host (gameid 1).
    guest.send(50, null)
    const hostNew = host.messages.slice(hostBase)
    const guestNew = guest.messages.slice(guestBase)
    // 67 -> 57 -> 138 for every member, in order.
    expect(hostNew).toHaveLength(3)
    expect(guestNew).toHaveLength(3)
    const hostCmds = hostNew.map((m) => {
      try {
        return decodeRibbonPacket(m).command
      } catch {
        return undefined
      }
    })
    expect(hostCmds).toEqual([67, 57, 138])
    const guestCmds = guestNew.map((m) => {
      try {
        return decodeRibbonPacket(m).command
      } catch {
        return undefined
      }
    })
    expect(guestCmds).toEqual([67, 57, 138])
    const get67 = (cmds: ReturnType<ReturnType<typeof client>['commands']>) =>
      cmds.filter((p) => p.command === 67).at(-1)!.data as any
    const host67 = get67(host.commands())
    const guest67 = get67(guest.commands())
    const gameidOf = (v: any) => (v instanceof Map ? v.get('gameid') : v?.gameid)
    const dataOf = (v: any) => (v instanceof Map ? v.get('data') : v?.data)
    expect(gameidOf(host67)).toBe(2)
    expect(gameidOf(guest67)).toBe(2)
    expect(
      (dataOf(host67) as any)?.gameoverreason ??
        (dataOf(host67) as Map<string, unknown>)?.get?.('gameoverreason'),
    ).toBeDefined()
    // Winner (host) first, loser (guest) second.
    const end = endPayloads(host.commands())[0]
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([HOST, GUEST])
    expect(end.leaderboard.map((e: any) => e.id)).toEqual([HOST, GUEST])
    expect(end.scoreboard.map((e: any) => e.alive)).toEqual([true, false])
    expect(end.scoreboard.map((e: any) => e.wins)).toEqual([1, 0])
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)
    const lobby = host
      .commands()
      .filter((p) => p.command === 138)
      .at(-1)!.data as any
    expect(lobby).toMatchObject({ id: room, playing: false, state: 'lobby' })
    // No double end: a second explicit forfeit cannot re-emit.
    const hostCount = host.messages.length
    const guestCount = guest.messages.length
    guest.send(50, null)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)
    expect(host.messages.length).toBe(hostCount)
    expect(guest.messages.length).toBe(guestCount + 1)
  })

  test('explicit forfeit winner correct in both directions with restart', () => {
    const { host, guest } = setup1v1(true)
    guest.send(50, null)
    expect(endPayloads(host.commands())[0].scoreboard.map((e: any) => e.id)).toEqual([HOST, GUEST])
    host.send(132, null)
    expect(host.commandCount(51)).toBeGreaterThan(0)
    host.send(50, null)
    const second = endPayloads(host.commands())[1]
    expect(second.scoreboard.map((e: any) => e.id)).toEqual([GUEST, HOST])
    expect(second.scoreboard.map((e: any) => e.alive)).toEqual([true, false])
    expect(second.scoreboard.map((e: any) => e.wins)).toEqual([1, 0])
    expect(host.commandCount(57)).toBe(2)
    expect(guest.commandCount(57)).toBe(2)
  })

  test('loser forfeit and winner frames each relay once and are then consumed', () => {
    expect(detectReplayEndReason(WINNER_G1)).toBe('winner')
    expect(detectReplayEndReason(FORFEIT_G2)).toBe('forfeit')
    const { host, guest } = setup1v1(true)
    guest.send(50, null)
    // Survivor (host, gameid 1) winner relays once to the forfeiter.
    const guestBase = guest.messages.length
    const hostBase = host.messages.length
    host.sendRaw(WINNER_G1)
    expect(guest.messages.length).toBe(guestBase + 1)
    expect([...guest.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G1])
    expect(host.messages.length).toBe(hostBase)
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)
    // Forfeiter (guest, gameid 2) forfeit relays once to the survivor.
    guest.sendRaw(FORFEIT_G2)
    expect(host.messages.length).toBe(hostBase + 1)
    expect([...host.messages.at(-1)!.subarray(4)]).toEqual([62, ...FORFEIT_G2])
    expect(guest.messages.length).toBe(guestBase + 1)
    expect(host.commandCount(57)).toBe(1)
    // Duplicates are rejected without relay and without a second end.
    // Each rejected duplicate adds exactly one unicast failure to its sender.
    host.sendRaw(WINNER_G1)
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.messages.length).toBe(hostBase + 2)
    expect(guest.messages.length).toBe(guestBase + 1)
    guest.sendRaw(FORFEIT_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.messages.length).toBe(hostBase + 2)
    expect(guest.messages.length).toBe(guestBase + 2)
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)
  })

  test('post-result rejects wrong gameid and preserves the slot', () => {
    const { host, guest } = setup1v1(true)
    guest.send(50, null)
    // Survivor owns 1 but reports 2; forfeiter owns 2 but reports 1.
    // Each rejection is a unicast failure; the peer sees nothing new.
    const guestBase = guest.messages.length
    const hostBase = host.messages.length
    host.sendRaw(WINNER_G2)
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.messages.length).toBe(hostBase + 1)
    expect(guest.messages.length).toBe(guestBase)
    guest.sendRaw(FORFEIT_G1)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(guest.messages.length).toBe(guestBase + 1)
    expect(host.messages.length).toBe(hostBase + 1)
    // Correct retries still succeed exactly once each.
    host.sendRaw(WINNER_G1)
    expect([...guest.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G1])
    guest.sendRaw(FORFEIT_G2)
    expect([...host.messages.at(-1)!.subarray(4)]).toEqual([62, ...FORFEIT_G2])
    expect(host.commandCount(57)).toBe(1)
  })

  test('post-result rejects wrong reason and preserves the slot', () => {
    expect(detectReplayEndReason(TOPOUT_G1)).toBe('topout')
    expect(detectReplayEndReason(EMPTY_G1)).toBeUndefined()
    const { host, guest } = setup1v1(true)
    guest.send(50, null)
    const guestBase = guest.messages.length
    const hostBase = host.messages.length
    // Survivor (winner slot) must not accept topout/forfeit/empty/unknown.
    host.sendRaw(TOPOUT_G1)
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    host.sendRaw(FORFEIT_G1)
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    host.sendRaw(EMPTY_G1)
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    host.sendRaw(UNKNOWN_EXT)
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    // Forfeiter (forfeit slot) must not accept winner/topout/empty.
    // Each rejection is unicast; the peer sees nothing new.
    guest.sendRaw(WINNER_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    guest.sendRaw(TOPOUT_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    guest.sendRaw(EMPTY_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.messages.length).toBe(hostBase + 4)
    expect(guest.messages.length).toBe(guestBase + 3)
    expect(host.commandCount(57)).toBe(1)
    // Correct reasons still relay once each.
    host.sendRaw(WINNER_G1)
    expect([...guest.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G1])
    guest.sendRaw(FORFEIT_G2)
    expect([...host.messages.at(-1)!.subarray(4)]).toEqual([62, ...FORFEIT_G2])
  })

  test('outsider and pre-start spectator cannot use explicit post-result slots', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, HOST)
    const guest = client(server, GUEST)
    const spectator = client(server, THIRD)
    const outsider = client(server, OUTSIDER)
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    spectator.send(129, room)
    spectator.send(145, 'spectator')
    host.send(132, null)
    guest.send(50, null)
    expect(host.commandCount(57)).toBe(1)
    const hostBase = host.messages.length
    // Pre-start spectator has no slot.
    spectator.sendRaw(WINNER_G2)
    expect(spectator.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    spectator.sendRaw(FORFEIT_G2)
    expect(spectator.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    // Late joiner after the result has no slot either.
    outsider.send(129, room)
    outsider.sendRaw(WINNER_G2)
    expect(outsider.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    outsider.sendRaw(FORFEIT_G1)
    expect(outsider.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.messages.length).toBeGreaterThanOrEqual(hostBase)
    expect(host.commandCount(57)).toBe(1)
    // True slots still relay to all other members, including spectator/outsider.
    const specBase = spectator.messages.length
    const outBase = outsider.messages.length
    host.sendRaw(WINNER_G1)
    expect(spectator.messages.length).toBe(specBase + 1)
    expect([...spectator.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G1])
    expect(outsider.messages.length).toBe(outBase + 1)
    expect([...outsider.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G1])
    guest.sendRaw(FORFEIT_G2)
    expect(host.commandCount(57)).toBe(1)
  })

  test('explicit post-result slots clear on leave, spectator change, abort and restart', () => {
    const { host, guest, room } = setup1v1(true)
    guest.send(50, null)
    expect(host.commandCount(57)).toBe(1)
    // Forfeiter leaves and rejoins: its own forfeit slot is gone.
    guest.send(130, null)
    guest.send(129, room)
    const hostBase = host.messages.length
    guest.sendRaw(FORFEIT_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.messages.length).toBe(hostBase)
    // Survivor slot remains and still relays once.
    const guestBase = guest.messages.length
    host.sendRaw(WINNER_G1)
    expect(guest.messages.length).toBe(guestBase + 1)
    expect([...guest.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G1])
    // Host abort (from the lobby) clears any remaining grace.
    host.send(131, null)
    guest.sendRaw(FORFEIT_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(1)
    // Restart: stale slots must not survive; opposite forfeit wins.
    host.send(132, null)
    host.send(50, null)
    expect(host.commandCount(57)).toBe(2)
    const second = endPayloads(host.commands())[1]
    expect(second.scoreboard.map((e: any) => e.id)).toEqual([GUEST, HOST])
    // New survivor is guest; derive its current gameid from the latest ready.
    const restartReady3 = host
      .commands()
      .filter((p) => p.command === 51)
      .at(-1)!.data as any
    const restartGuestId3 = restartReady3.players.find((p: any) => p.userid === GUEST).gameid
    const expectedWinner3 = reencodeExt10GameId(WINNER_G2, restartGuestId3)
    const hb = host.messages.length
    guest.sendRaw(WINNER_G2)
    expect(host.messages.length).toBe(hb + 1)
    expect([...host.messages.at(-1)!.subarray(4)]).toEqual([62, ...expectedWinner3])
    // Duplicate from the new winner is rejected.
    guest.sendRaw(WINNER_G2)
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(2)
  })

  test('explicit forfeit with three players retires without a result', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, HOST)
    const guest = client(server, GUEST)
    const third = client(server, THIRD)
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    third.send(129, room)
    host.send(132, null)
    const updatesBefore = host.commands().filter((p) => p.command === 138).length
    const thirdBase = third.messages.length
    guest.send(50, null)
    // Synthetic 67 relays to the remaining peers but no game.end follows.
    expect(third.messages.length).toBe(thirdBase + 1)
    expect(host.commandCount(57)).toBe(0)
    expect(guest.commandCount(57)).toBe(0)
    expect(third.commandCount(57)).toBe(0)
    // No fresh room update: the hanging match stays ingame.
    expect(host.commands().filter((p) => p.command === 138).length).toBe(updatesBefore)
    const lastUpdate = host
      .commands()
      .filter((p) => p.command === 138)
      .at(-1)!.data as any
    expect(lastUpdate).toMatchObject({ state: 'ingame', playing: true })
    // Retired player stays gated.
    guest.send(50, null)
    expect(guest.commands().at(-1)?.data).toMatchObject({
      error: 'Not an active match player',
    })
    expect(host.commandCount(57)).toBe(0)
  })

  test('explicit forfeit without the flag stays untouched without a result', () => {
    const { host, guest } = setup1v1(false)
    const hostBase = host.messages.length
    const updatesBefore = host.commands().filter((p) => p.command === 138).length
    guest.send(50, null)
    // Without the flag there is no mock match, so no synthetic 67 and no 57.
    // The generic relay forwards the raw 50 to the peer only.
    expect(host.messages.length).toBe(hostBase + 1)
    expect(host.commandCount(57)).toBe(0)
    expect(guest.commandCount(57)).toBe(0)
    expect(host.commands().at(-1)?.command).toBe(50)
    expect(host.commands().filter((p) => p.command === 138).length).toBe(updatesBefore)
    expect(host.commands().some((p) => p.command === 67)).toBe(false)
    // No post-result slot is granted: a raw winner only relays, never ends.
    const hb = host.messages.length
    guest.sendRaw(WINNER_G2)
    expect(host.messages.length).toBe(hb + 1)
    expect([...host.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G2])
    expect(host.commandCount(57)).toBe(0)
    expect(guest.commandCount(57)).toBe(0)
  })

  test('explicit forfeit in QP practice retires without inventing a result', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, HOST)
    const b = client(server, GUEST)
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    a.send(48, { mods: [], tutorial: true })
    expect(a.commands().some((p) => p.command === 63)).toBe(true)
    a.send(50, null)
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    expect(b.commands().some((p) => p.command === 57)).toBe(false)
    // Practice slot is released so START can run again.
    b.send(48, { mods: [], tutorial: true })
    expect(b.commands().some((p) => p.command === 63)).toBe(true)
  })
})

describe('experimental FFA 3..16 self-reported topout/forfeit', () => {
  const pid = (n: number): string => n.toString(16).padStart(24, '0')
  const G5 = '000000000000000000000005'

  function setupFFA(
    n: number,
    opts: { experimentalGameSetup?: boolean; maxRoomSize?: number } = {},
  ) {
    const server = createRibbonServer({
      experimentalGameSetup: opts.experimentalGameSetup ?? true,
      ...(opts.maxRoomSize !== undefined ? { maxRoomSize: opts.maxRoomSize } : {}),
    })
    const peers = Array.from({ length: n }, (_, i) => client(server, pid(i + 1)))
    const [host] = peers as [ReturnType<typeof client>, ...ReturnType<typeof client>[]]
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    for (const peer of peers.slice(1)) peer.send(129, room)
    host.send(132, null)
    return { server, peers, host, room }
  }

  test('duplicate usernames fail closed because clients match winner by name', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      authenticate: (token) => ({ id: token, username: 'duplicate' }),
    })
    const peers = [client(server, pid(1)), client(server, pid(2)), client(server, pid(3))]
    const [host, second, third] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    host.send(128, false)
    const room = (host.commands().find((packet) => packet.command === 128)!.data as any).room.id
    second.send(129, room)
    third.send(129, room)
    host.send(132, null)
    host.sendRaw(TOPOUT_G1)
    second.sendRaw(TOPOUT_G2)
    for (const peer of peers) expect(peer.commandCount(57)).toBe(0)
  })

  test('synthetic gameid3/4 fixtures parse as bound terminals', () => {
    expect(detectReplayEndReason(TOPOUT_G3)).toBe('topout')
    expect(detectReplayEndReason(FORFEIT_G3)).toBe('forfeit')
    expect(detectReplayEndReason(WINNER_G3)).toBe('winner')
    expect(detectReplayEndReason(EMPTY_G3)).toBeUndefined()
    expect(detectReplayEndReason(TOPOUT_G4)).toBe('topout')
    expect(detectReplayEndReason(FORFEIT_G4)).toBe('forfeit')
    expect(detectReplayEndReason(WINNER_G4)).toBe('winner')
  })

  test('3-player first loss relays without 57, second loss declares winner-first in reverse elimination order', () => {
    const { peers, room } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    const bBase = b.messages.length
    const cBase = c.messages.length
    a.sendRaw(TOPOUT_G1)
    // Byte-identical relay to both peers, no game.end anywhere.
    expect(b.messages.length).toBe(bBase + 1)
    expect([...b.messages.at(-1)!.subarray(4)]).toEqual([62, ...TOPOUT_G1])
    expect(c.messages.length).toBe(cBase + 1)
    expect([...c.messages.at(-1)!.subarray(4)]).toEqual([62, ...TOPOUT_G1])
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    // Second loss (gameid 2) leaves exactly one active: winner c first.
    const aBase2 = a.messages.length
    const cBase2 = c.messages.length
    b.sendRaw(TOPOUT_G2)
    // Sender gets 57+138 only; peers get raw 62 before 57 before 138.
    expect(b.messages.length).toBeGreaterThan(0)
    expect(b.commands().filter((p) => p.command === 57)).toHaveLength(1)
    const aNew = a.messages.slice(aBase2)
    expect(aNew).toHaveLength(3)
    expect([...aNew[0]!.subarray(4)]).toEqual([62, ...TOPOUT_G2])
    expect(decodeRibbonPacket(aNew[1]!).command).toBe(57)
    expect(decodeRibbonPacket(aNew[2]!).command).toBe(138)
    const cNew = c.messages.slice(cBase2)
    expect(cNew).toHaveLength(3)
    expect([...cNew[0]!.subarray(4)]).toEqual([62, ...TOPOUT_G2])
    const end = decodeRibbonPacket(aNew[1]!).data as any
    // Reverse elimination: winner c, then b (last eliminated), then a (first).
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(3), pid(2), pid(1)])
    expect(end.leaderboard.map((e: any) => e.id)).toEqual([pid(3), pid(2), pid(1)])
    expect(end.scoreboard.map((e: any) => e.username)).toEqual([pid(3), pid(2), pid(1)])
    expect(end.scoreboard.map((e: any) => e.alive)).toEqual([true, false, false])
    expect(end.leaderboard.map((e: any) => e.alive)).toEqual([true, false, false])
    expect(end.scoreboard.map((e: any) => e.wins)).toEqual([1, 0, 0])
    expect(end.scoreboard.map((e: any) => e.active)).toEqual([true, true, true])
    expect(end.scoreboard.every((e: any) => e.xpPerUser === undefined || true)).toBe(true)
    expect(end.xpPerUser).toBe(0)
    expect(end.leaguedata).toBeNull()
    expect(end.scoreboard.every((e: any) => e.stats && e.stats.kills === 0)).toBe(true)
    for (const p of peers) expect(p.commandCount(57)).toBe(1)
    const lobby = decodeRibbonPacket(aNew[2]!).data as any
    expect(lobby).toMatchObject({ id: room, playing: false, state: 'lobby' })
  })

  test('4-player mixed topout/forfeit declares winner-first with all active when nobody left', () => {
    const { peers } = setupFFA(4)
    const [a, b, c, d] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT_G1)
    b.sendRaw(FORFEIT_G2)
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    // Early scope eligibility is maintained for the remaining active pair.
    d.send(68, 3)
    expect(d.commands().at(-1)?.data).toEqual({ gameid: 3, data: 'early' })
    const dBase = d.messages.length
    c.sendRaw(FORFEIT_G3)
    expect(d.messages.length).toBe(dBase + 3)
    expect([...d.messages[dBase]!.subarray(4)]).toEqual([62, ...FORFEIT_G3])
    expect(decodeRibbonPacket(d.messages[dBase + 1]!).command).toBe(57)
    const end = decodeRibbonPacket(d.messages[dBase + 1]!).data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(4), pid(3), pid(2), pid(1)])
    expect(end.scoreboard.map((e: any) => e.alive)).toEqual([true, false, false, false])
    expect(end.scoreboard.map((e: any) => e.active)).toEqual([true, true, true, true])
    for (const p of peers) expect(p.commandCount(57)).toBe(1)
  })

  test('first loser may leave after terminal without invalidating elimination; departed marked inactive', () => {
    const { peers, room } = setupFFA(3)
    void room
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    expect(detectReplayEndReason(FORFEIT_G1)).toBe('forfeit')
    a.sendRaw(FORFEIT_G1)
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    // Native ESC sends room.leave ~1ms after the terminal.
    a.send(130, null)
    expect(a.commands().at(-1)?.data).toMatchObject({ success: true })
    // Remaining peer eliminates; winner c first, departed a last with active:false.
    b.sendRaw(TOPOUT_G2)
    expect(b.commandCount(57)).toBe(1)
    expect(c.commandCount(57)).toBe(1)
    const end = b.commands().find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(3), pid(2), pid(1)])
    const byId = new Map<string, { active: boolean }>(end.scoreboard.map((e: any) => [e.id, e]))
    expect(byId.get(pid(3))!.active).toBe(true)
    expect(byId.get(pid(2))!.active).toBe(true)
    expect(byId.get(pid(1))!.active).toBe(false)
    const leaderById = new Map<string, { active: boolean }>(
      end.leaderboard.map((e: any) => [e.id, e]),
    )
    expect(leaderById.get(pid(1))!.active).toBe(false)
    expect(leaderById.get(pid(3))!.active).toBe(true)
    // Winner and currently active players still belong to the room.
    expect(c.socket.closed).toBeUndefined()
    expect(b.socket.closed).toBeUndefined()
  })

  test('duplicate terminal from an already-eliminated player is gated without relay', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT_G1)
    const bBase = b.messages.length
    const cBase = c.messages.length
    a.sendRaw(TOPOUT_G1)
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    expect(b.messages.length).toBe(bBase)
    expect(c.messages.length).toBe(cBase)
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    // The second distinct loss still declares exactly once.
    b.sendRaw(TOPOUT_G2)
    for (const p of [b, c]) expect(p.commandCount(57)).toBe(1)
    // A counts before its leave: it still received the second relay + 57.
    expect(a.commandCount(57)).toBe(1)
    const before = b.messages.length
    b.sendRaw(TOPOUT_G2)
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(c.messages.length).toBe(c.messages.length)
    expect(b.messages.length).toBe(before + 1)
  })

  test('abrupt disconnect without terminal fails closed: no fake winner from disconnect alone', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    // Guest leaves abruptly with no terminal: abort the match, not a fake result.
    b.send(130, null)
    expect(a.commandCount(56)).toBe(1)
    expect(c.commandCount(56)).toBe(1)
    const cBase = c.messages.length
    a.sendRaw(TOPOUT_G1)
    expect(c.messages.length).toBe(cBase)
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    c.sendRaw(TOPOUT_G3)
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    // Socket-close departure also fails closed.
    const { server: server2, peers: peers2 } = setupFFA(3)
    const [a2, b2, c2] = peers2 as [
      (typeof peers2)[number],
      (typeof peers2)[number],
      (typeof peers2)[number],
    ]
    server2.websocket.close(b2.socket)
    a2.sendRaw(TOPOUT_G1)
    c2.sendRaw(TOPOUT_G3)
    for (const p of peers2) expect(p.commandCount(57)).toBe(0)
  })

  test('spectators and late joins cannot trigger but receive relay and result', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, pid(1))
    const b = client(server, pid(2))
    const spec = client(server, pid(3))
    const late = client(server, G5)
    a.send(128, false)
    const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    spec.send(129, room)
    spec.send(145, 'spectator')
    a.send(132, null)
    // Spectator is excluded from the 2-player allocation? No: 3 members but one
    // spectator means allocation is 2 (a,b). Use 3-player allocation instead:
    // rebuild with spectator as player then switch: simpler to test 3-player FFA
    // with a pre-start spectator excluded.
    void late
    // Fresh 3-player FFA where spec is a spectator from the start.
    const server2 = createRibbonServer({ experimentalGameSetup: true })
    const x = client(server2, pid(1))
    const y = client(server2, pid(2))
    const z = client(server2, pid(3))
    const s = client(server2, pid(4))
    const j = client(server2, pid(5))
    x.send(128, false)
    const room2 = (x.commands().find((p) => p.command === 128)!.data as any).room.id
    y.send(129, room2)
    z.send(129, room2)
    s.send(129, room2)
    s.send(145, 'spectator')
    x.send(132, null)
    const sBase = s.messages.length
    x.sendRaw(TOPOUT_G1)
    // Spectator member still gets the byte-identical relay.
    expect(s.messages.length).toBe(sBase + 1)
    expect([...s.messages.at(-1)!.subarray(4)]).toEqual([62, ...TOPOUT_G1])
    expect(s.commandCount(57)).toBe(0)
    // Spectator cannot trigger.
    s.sendRaw(TOPOUT_G1)
    expect(s.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    // Late join after start cannot trigger either.
    j.send(129, room2)
    j.sendRaw(TOPOUT_G1)
    expect(j.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    const jBase57 = j.commandCount(57)
    y.sendRaw(TOPOUT_G2)
    // Final broadcasts to every current member, including spectator and late join.
    expect(x.commandCount(57)).toBe(1)
    expect(s.commandCount(57)).toBe(1)
    expect(j.commandCount(57)).toBe(jBase57 + 1)
    const end = x.commands().find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(3), pid(2), pid(1)])
  })

  test('unknown reason, empty array and winner-during-match relay without elimination; wrong gameid rejected', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    // Unknown ext relays byte-identical, no elimination.
    const bBase = b.messages.length
    a.sendRaw(UNKNOWN_EXT)
    expect(b.messages.length).toBe(bBase + 1)
    expect([...b.messages.at(-1)!.subarray(4)]).toEqual([62, ...UNKNOWN_EXT])
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    // Empty array with bound gameid relays without elimination.
    a.sendRaw(EMPTY_G1)
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    // Winner reason during an active FFA relays but does not eliminate.
    a.sendRaw(WINNER_G1)
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    // Wrong gameid is rejected without relay.
    const cBase = c.messages.length
    a.sendRaw(TOPOUT_G2)
    expect(a.commands().at(-1)?.data).toMatchObject({
      error: 'Replay game ID does not match player',
    })
    expect(c.messages.length).toBe(cBase)
    // Correct terminals still progress to a final afterwards.
    a.sendRaw(TOPOUT_G1)
    b.sendRaw(TOPOUT_G2)
    for (const p of peers) expect(p.commandCount(57)).toBe(1)
    void c
  })

  test('17 participants excluded by cap 16 regardless of maxRoomSize', () => {
    const { peers } = setupFFA(17, { maxRoomSize: 32 })
    expect(peers).toHaveLength(17)
    // Eliminate 16 in order gameid 1..16, leaving gameid 17 alone.
    for (let i = 0; i < 16; i++) {
      const sender = peers[i]!
      const body =
        i % 2 === 0
          ? hex(`c70e0a00${((i + 1) << 3).toString(16).padStart(2, '0')}000091c7060d50000020abcd`)
          : hex(`c70e0a00${((i + 1) << 3).toString(16).padStart(2, '0')}000091c7060d50000080abcd`)
      sender.sendRaw(body)
    }
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
  })

  test('restart and abort lifecycle for FFA', () => {
    const { peers, host, room } = setupFFA(3)
    void room
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT_G1)
    b.sendRaw(TOPOUT_G2)
    expect(a.commandCount(57)).toBe(1)
    // Winner post-result slot relays once, duplicate rejected, no second 57.
    const aBase = a.messages.length
    c.sendRaw(WINNER_G3)
    expect(a.messages.length).toBe(aBase + 1)
    expect([...a.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G3])
    expect(a.commandCount(57)).toBe(1)
    c.sendRaw(WINNER_G3)
    expect(c.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(a.commandCount(57)).toBe(1)
    // Restart resolves the opposite order.
    host.send(132, null)
    expect(host.commandCount(51)).toBeGreaterThan(0)
    c.sendRaw(TOPOUT_G3)
    b.sendRaw(TOPOUT_G2)
    expect(host.commandCount(57)).toBe(2)
    const second = host
      .commands()
      .filter((p) => p.command === 57)
      .at(-1)!.data as any
    expect(second.scoreboard.map((e: any) => e.id)).toEqual([pid(1), pid(2), pid(3)])
    // Abort during a hanging FFA clears without a result.
    host.send(132, null)
    a.sendRaw(TOPOUT_G1)
    expect(host.commandCount(57)).toBe(2)
    host.send(131, null)
    b.sendRaw(TOPOUT_G2)
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(2)
    // Abort after a final clears the winner slot.
    host.send(132, null)
    a.sendRaw(TOPOUT_G1)
    b.sendRaw(TOPOUT_G2)
    expect(host.commandCount(57)).toBe(3)
    host.send(131, null)
    c.sendRaw(WINNER_G3)
    expect(c.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(3)
  })

  test('synchronous reentry during FFA final cannot double-emit', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT_G1)
    let reentered = false
    const original = c.socket.send.bind(c.socket)
    c.socket.send = (packet) => {
      const result = original(packet)
      if (!reentered && packet[4] === 62) {
        reentered = true
        // Nested terminal from the last active player while outer relay fans out.
        b.sendRaw(TOPOUT_G2)
      }
      return result
    }
    // Outer final trigger is b's loss; c's relay delivery reenters the same loss.
    // The nested call wins the single 57; the outer must not emit a second one.
    b.sendRaw(TOPOUT_G2)
    c.socket.send = original
    expect(a.commandCount(57)).toBe(1)
    expect(b.commandCount(57)).toBe(1)
    expect(c.commandCount(57)).toBe(1)
    void reentered
  })

  test('default flag, QP and 1v1 behavior unchanged', () => {
    // Default (no experimental flag): two FFA losses never declare.
    const def = setupFFA(3, { experimentalGameSetup: false })
    def.peers[0]!.sendRaw(TOPOUT_G1)
    def.peers[1]!.sendRaw(TOPOUT_G2)
    for (const p of def.peers) expect(p.commandCount(57)).toBe(0)
    // QP practice topout releases without inventing a result.
    const qp = createRibbonServer({ experimentalGameSetup: true })
    const qa = client(qp, HOST)
    const qb = client(qp, GUEST)
    qa.send(129, 'X-QP')
    qb.send(129, 'X-QP')
    qa.send(48, { mods: [], tutorial: true })
    qa.sendRaw(TOPOUT_G1)
    expect(qa.commandCount(57)).toBe(0)
    expect(qb.commandCount(57)).toBe(0)
    // 1v1 still declares exactly once with winner-first ordering.
    const server = createRibbonServer({ experimentalGameSetup: true })
    const h = client(server, HOST)
    const g = client(server, GUEST)
    h.send(128, false)
    const room = (h.commands().find((p) => p.command === 128)!.data as any).room.id
    g.send(129, room)
    h.send(132, null)
    h.sendRaw(TOPOUT_G1)
    expect(h.commandCount(57)).toBe(1)
    const end = h.commands().find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([GUEST, HOST])
  })

  test('explicit 3-player forfeit counts toward a later FFA final', () => {
    const { peers } = setupFFA(3)
    const [a, b] = peers as [(typeof peers)[number], (typeof peers)[number], (typeof peers)[number]]
    // Explicit forfeit is a recognized elimination, not a disconnect.
    b.send(50, null)
    expect(a.commandCount(57)).toBe(0)
    // Later recognized native loss accounts for the explicit slot and declares.
    a.sendRaw(TOPOUT_G1)
    for (const p of peers) expect(p.commandCount(57)).toBe(1)
    const end = a.commands().find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(3), pid(1), pid(2)])
  })
})

describe('experimental FFA explicit cmd50 elimination and progression', () => {
  const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'))
  const mk = (gid: number, reason: '20' | '80' | '70'): Uint8Array =>
    hex(
      `c70e0a00${((gid << 3) & 0xff).toString(16).padStart(2, '0')}000091c7060d500000${reason}abcd`,
    )
  const TOPOUT = (gid: number) => mk(gid, '20')
  const FORFEIT = (gid: number) => mk(gid, '80')
  const pid = (n: number): string => n.toString(16).padStart(24, '0')
  function setupFFA(
    n: number,
    opts: { experimentalGameSetup?: boolean; maxRoomSize?: number } = {},
  ) {
    const server = createRibbonServer({
      experimentalGameSetup: opts.experimentalGameSetup ?? true,
      ...(opts.maxRoomSize !== undefined ? { maxRoomSize: opts.maxRoomSize } : {}),
    })
    const peers = Array.from({ length: n }, (_, i) => client(server, pid(i + 1)))
    const [host] = peers as [ReturnType<typeof client>, ...ReturnType<typeof client>[]]
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    for (const peer of peers.slice(1)) peer.send(129, room)
    host.send(132, null)
    return { server, peers, host, room }
  }

  test('3-player explicit-first final emits 67->57->138 with both postResult slots', () => {
    const { peers, room } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT_G1)
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    // b is the last explicit forfeiter: single 67, then 57, then lobby update.
    const bases = new Map(peers.map((p) => [p, p.messages.length] as const))
    b.send(50, null)
    for (const p of peers) expect(p.commandCount(57)).toBe(1)
    for (const p of peers) {
      const tail = p.messages.slice(bases.get(p)!).map((m) => {
        try {
          return decodeRibbonPacket(m).command
        } catch {
          return 62
        }
      })
      expect(tail).toEqual([67, 57, 138])
    }
    const end = c.commands().find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(3), pid(2), pid(1)])
    expect(end.leaderboard.map((e: any) => e.id)).toEqual([pid(3), pid(2), pid(1)])
    expect(end.scoreboard.map((e: any) => e.alive)).toEqual([true, false, false])
    expect(room).toBeTruthy()
    // Winner (c) winner slot and forfeiter (b) forfeit slot each relay once.
    const aBase = a.messages.length
    c.sendRaw(WINNER_G3)
    expect(a.messages.length).toBe(aBase + 1)
    expect([...a.messages.at(-1)!.subarray(4)]).toEqual([62, ...WINNER_G3])
    const cBase = c.messages.length
    b.sendRaw(FORFEIT_G2)
    expect(c.messages.length).toBe(cBase + 1)
    expect([...c.messages.at(-1)!.subarray(4)]).toEqual([62, ...FORFEIT_G2])
    for (const p of peers) expect(p.commandCount(57)).toBe(1)
    // Duplicates gated without second end.
    c.sendRaw(WINNER_G3)
    expect(c.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    b.sendRaw(FORFEIT_G2)
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    // Wrong id/reason preserve slots until correct use.
    void a
  })

  test('3-player explicit-last with both payload orders declares reverse elimination', () => {
    for (const order of ['explicit-first', 'native-first'] as const) {
      const { peers } = setupFFA(3)
      const [a, b, c] = peers as [
        (typeof peers)[number],
        (typeof peers)[number],
        (typeof peers)[number],
      ]
      if (order === 'explicit-first') {
        b.send(50, null)
        a.sendRaw(TOPOUT_G1)
        const end = c.commands().find((p) => p.command === 57)!.data as any
        expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(3), pid(1), pid(2)])
      } else {
        a.sendRaw(TOPOUT_G1)
        b.send(50, null)
        const end = c.commands().find((p) => p.command === 57)!.data as any
        expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(3), pid(2), pid(1)])
      }
      for (const p of peers) expect(p.commandCount(57)).toBe(1)
    }
  })

  test('4-player mixed explicit/native in both orders, winner-first', () => {
    // Explicit, explicit, native final.
    {
      const { peers } = setupFFA(4)
      const [a, b, c, d] = peers as [
        (typeof peers)[number],
        (typeof peers)[number],
        (typeof peers)[number],
        (typeof peers)[number],
      ]
      a.send(50, null)
      b.sendRaw(TOPOUT_G2)
      c.send(50, null)
      for (const p of peers) expect(p.commandCount(57)).toBe(1)
      const end = d.commands().find((p) => p.command === 57)!.data as any
      // Eliminated: a, b, c; winner d.
      expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(4), pid(3), pid(2), pid(1)])
    }
    // Native, explicit, native final.
    {
      const { peers } = setupFFA(4)
      const [a, b, c, d] = peers as [
        (typeof peers)[number],
        (typeof peers)[number],
        (typeof peers)[number],
        (typeof peers)[number],
      ]
      a.sendRaw(TOPOUT_G1)
      b.send(50, null)
      c.sendRaw(FORFEIT_G3)
      for (const p of peers) expect(p.commandCount(57)).toBe(1)
      const end = d.commands().find((p) => p.command === 57)!.data as any
      expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(4), pid(3), pid(2), pid(1)])
    }
  })

  test('non-final explicit grace relays once; incorrect/duplicate/reentrancy gated', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    b.send(50, null)
    const aBase = a.messages.length
    b.sendRaw(FORFEIT(2))
    expect(a.messages.length).toBe(aBase + 1)
    expect([...a.messages.at(-1)!.subarray(4)]).toEqual([62, ...FORFEIT(2)])
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    // Single-use: duplicate gated without relay.
    b.sendRaw(FORFEIT(2))
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    expect(a.messages.length).toBe(aBase + 1)
    // Wrong gameid rejected without relay; correct retry still works once.
    const { peers: peers2 } = setupFFA(3)
    const [a2, b2] = peers2 as [(typeof peers2)[number], (typeof peers2)[number]]
    b2.send(50, null)
    const a2Base = a2.messages.length
    b2.sendRaw(FORFEIT(1))
    expect(b2.commands().at(-1)?.data).toMatchObject({
      error: 'Replay game ID does not match player',
    })
    expect(a2.messages.length).toBe(a2Base)
    b2.sendRaw(FORFEIT(2))
    expect(a2.messages.length).toBe(a2Base + 1)
    // Wrong reason (topout) gated without relay; forfeit still works after.
    const { peers: peers3 } = setupFFA(3)
    const [a3, b3] = peers3 as [(typeof peers3)[number], (typeof peers3)[number]]
    b3.send(50, null)
    const a3Base = a3.messages.length
    b3.sendRaw(TOPOUT(2))
    expect(b3.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    expect(a3.messages.length).toBe(a3Base)
    b3.sendRaw(FORFEIT(2))
    expect(a3.messages.length).toBe(a3Base + 1)
    // Duplicate explicit forfeit gated.
    b3.send(50, null)
    expect(b3.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    // Reentrant explicit final cannot double-emit.
    const { peers: peers4 } = setupFFA(3)
    const [a4, b4, c4] = peers4 as [
      (typeof peers4)[number],
      (typeof peers4)[number],
      (typeof peers4)[number],
    ]
    a4.sendRaw(TOPOUT(1))
    let reentered = false
    const original = c4.socket.send.bind(c4.socket)
    c4.socket.send = (packet) => {
      const result = original(packet)
      if (!reentered && packet[4] === 67) {
        reentered = true
        b4.send(50, null)
      }
      return result
    }
    b4.send(50, null)
    c4.socket.send = original
    for (const p of peers4) expect(p.commandCount(57)).toBe(1)
    expect(reentered).toBe(true)
    void c
  })

  test('postResult slots after explicit final: wrong id/reason preserved, clears on leave/abort/spectator/restart', () => {
    const { peers, room } = setupFFA(3)
    void room
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT_G1)
    b.send(50, null)
    // Wrong gameid preserves both slots.
    const aBase = a.messages.length
    c.sendRaw(WINNER_G2)
    expect(c.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(a.messages.length).toBe(aBase)
    b.sendRaw(FORFEIT_G3)
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    // Wrong reason preserves slots.
    c.sendRaw(TOPOUT_G3)
    expect(c.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    b.sendRaw(TOPOUT_G2)
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    // Correct uses each relay once.
    c.sendRaw(WINNER_G3)
    expect(a.messages.length).toBe(aBase + 1)
    b.sendRaw(FORFEIT_G2)
    expect(a.messages.length).toBe(aBase + 2)
    // Leave clears the leaver's own slot; survivor slot remains until used.
    const { peers: peers2, room: room2 } = setupFFA(3)
    const [x, y, z] = peers2 as [
      (typeof peers2)[number],
      (typeof peers2)[number],
      (typeof peers2)[number],
    ]
    x.sendRaw(TOPOUT_G1)
    y.send(50, null)
    y.send(130, null)
    y.send(129, room2)
    const xBase = x.messages.length
    y.sendRaw(FORFEIT_G2)
    expect(y.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(x.messages.length).toBe(xBase)
    z.sendRaw(WINNER_G3)
    expect(x.messages.length).toBe(xBase + 1)
    // Spectator change clears the changer slot.
    z.send(145, 'spectator')
    z.sendRaw(WINNER_G3)
    expect(z.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    // Abort clears remaining grace; restart opposite winner works.
    x.send(131, null)
    y.sendRaw(FORFEIT_G2)
    expect(y.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    x.send(132, null)
    z.send(145, 'player')
    z.sendRaw(TOPOUT_G3)
    y.sendRaw(TOPOUT_G2)
    expect(x.commandCount(57)).toBe(2)
  })

  test('first quitter room.leave keeps explicit elimination; departed marked inactive', () => {
    const { peers } = setupFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    b.send(50, null)
    b.send(130, null)
    expect(b.commands().at(-1)?.data).toMatchObject({ success: true })
    a.sendRaw(TOPOUT_G1)
    expect(a.commandCount(57)).toBe(1)
    expect(c.commandCount(57)).toBe(1)
    const end = c.commands().find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(3), pid(1), pid(2)])
    const byId = new Map<string, any>(end.scoreboard.map((e: any) => [e.id, e]))
    expect(byId.get(pid(2))!.active).toBe(false)
    expect(byId.get(pid(3))!.active).toBe(true)
  })

  test('unreported disconnect without terminal fails closed even with explicit present', () => {
    const { server, peers } = setupFFA(3)
    void server
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    b.send(50, null)
    // c vanishes with no terminal and no explicit forfeit.
    server.websocket.close(c.socket)
    a.sendRaw(TOPOUT_G1)
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    // Even if the survivor also reports, the missing slot still blocks.
    // (Match still hanging with sole survivor a; no 57 invented.)
    expect(a.commandCount(57)).toBe(0)
    void b
  })

  test('17 participants excluded from explicit progression regardless of maxRoomSize', () => {
    const { peers } = setupFFA(17, { maxRoomSize: 32 })
    expect(peers).toHaveLength(17)
    peers[0]!.send(50, null)
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    for (let i = 1; i < 16; i++) {
      const sender = peers[i]!
      sender.sendRaw(mk(i + 1, i % 2 === 0 ? '20' : '80'))
    }
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
  })

  test('restart after explicit final and abort lifecycle', () => {
    const { peers, host, room } = setupFFA(3)
    void room
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    b.send(50, null)
    a.sendRaw(TOPOUT_G1)
    expect(host.commandCount(57)).toBe(1)
    host.send(132, null)
    // Opposite order after restart.
    c.sendRaw(TOPOUT_G3)
    b.sendRaw(TOPOUT_G2)
    expect(host.commandCount(57)).toBe(2)
    const second = host
      .commands()
      .filter((p) => p.command === 57)
      .at(-1)!.data as any
    expect(second.scoreboard.map((e: any) => e.id)).toEqual([pid(1), pid(2), pid(3)])
    // Abort during hanging explicit match clears grace without result.
    host.send(132, null)
    b.send(50, null)
    host.send(131, null)
    b.sendRaw(FORFEIT(2))
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    expect(host.commandCount(57)).toBe(2)
  })

  test('QP and 1v1 behavior unchanged by FFA explicit progression', () => {
    // QP practice explicit retires without inventing a result.
    const qp = createRibbonServer({ experimentalGameSetup: true })
    const qa = client(qp, HOST)
    const qb = client(qp, GUEST)
    qa.send(129, 'X-QP')
    qb.send(129, 'X-QP')
    qa.send(48, { mods: [], tutorial: true })
    qa.send(50, null)
    expect(qa.commandCount(57)).toBe(0)
    expect(qb.commandCount(57)).toBe(0)
    // 1v1 explicit still resolves winner-first once.
    const { host, guest } = setup1v1(true)
    guest.send(50, null)
    expect(host.commandCount(57)).toBe(1)
    const end = host.commands().find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([HOST, GUEST])
  })
})
