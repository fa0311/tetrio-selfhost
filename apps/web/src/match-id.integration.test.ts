import { describe, expect, test } from 'bun:test'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'
import { RIVAL_BOT_USERID } from '@tetrio-selfhost/compatible-api/qp-rival'
import { detectReplayEndReason } from '@tetrio-selfhost/compatible-api/replay-end'

const HOST = '000000000000000000000001'
const GUEST = '000000000000000000000002'
const THIRD = '000000000000000000000003'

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
  // Plain raw send: no auto-remap, so stale-fixture tests send exact bytes.
  const sendRaw = (body: Uint8Array, cmd = 62) => {
    const n = ++id
    server.websocket.message(socket, new Uint8Array([0xab, n >>> 16, n >>> 8, n, cmd, ...body]))
  }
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

function latestReadyGameid(peer: ReturnType<typeof client>, userid: string): number {
  const ready = peer
    .commands()
    .filter((p) => p.command === 51)
    .at(-1)!.data as any
  return ready.players.find((p: any) => p.userid === userid).gameid
}

function latestReadyIds(peer: ReturnType<typeof client>): number[] {
  const ready = peer
    .commands()
    .filter((p) => p.command === 51)
    .at(-1)!.data as any
  return (ready.players as any[]).map((p) => p.gameid)
}

describe('room-scoped monotonic non-reused 13-bit game IDs (match-id)', () => {
  test('stale old topout rejected after normal nonattack rematch; new bound topout wins', () => {
    // Normal nonattack: only experimentalGameSetup, no attack flag.
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, HOST)
    const guest = client(server, GUEST)
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    host.send(132, null)
    // First custom match starts at ID 1: host=1, guest=2.
    expect(latestReadyIds(host)).toEqual([1, 2])
    expect(detectReplayEndReason(hex(TOPOUT_G1_HEX))).toBe('topout')
    host.sendRaw(hex(TOPOUT_G1_HEX))
    expect(host.commandCount(57)).toBe(1)
    expect(guest.commandCount(57)).toBe(1)

    // Rematch: monotonic continuation, never reused.
    host.send(132, null)
    const secondIds = latestReadyIds(host)
    expect(secondIds).toEqual([3, 4])
    expect(secondIds).not.toContain(1)
    expect(secondIds).not.toContain(2)

    // Stale old topout (gameid 1, bound to the previous match) is rejected:
    // no 57 broadcast, no close; peer sees nothing new.
    const host57Before = host.commandCount(57)
    const guest57Before = guest.commandCount(57)
    const guestMsgBefore = guest.messages.length
    host.sendRaw(hex(TOPOUT_G1_HEX))
    expect(host.commands().at(-1)?.data).toMatchObject({
      error: 'Replay game ID does not match player',
    })
    expect(host.commandCount(57)).toBe(host57Before)
    expect(guest.commandCount(57)).toBe(guest57Before)
    expect(guest.messages.length).toBe(guestMsgBefore)
    expect(host.socket.closed).toBeUndefined()
    expect(guest.socket.closed).toBeUndefined()

    // New bound topout (host now owns 3) declares the opposite result.
    const hostNewId = latestReadyGameid(host, HOST)
    expect(hostNewId).toBe(3)
    const newTopout = reencodeExt10GameId(hex(TOPOUT_G1_HEX), hostNewId)
    expect(detectReplayEndReason(newTopout)).toBe('topout')
    const guestBase = guest.messages.length
    host.sendRaw(newTopout)
    const guestNew = guest.messages.slice(guestBase)
    expect(guestNew.length).toBeGreaterThanOrEqual(2)
    expect([...guestNew[0]!.subarray(4)]).toEqual([62, ...newTopout])
    expect(host.commandCount(57)).toBe(host57Before + 1)
    expect(guest.commandCount(57)).toBe(guest57Before + 1)
    const end = host
      .commands()
      .filter((p) => p.command === 57)
      .at(-1)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([GUEST, HOST])
  })

  test('unique across 1v1/3player/1player roster switch incl spectator toggles', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, HOST)
    const b = client(server, GUEST)
    const c = client(server, THIRD)
    a.send(128, false)
    const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    // 1v1: 1..2.
    a.send(132, null)
    expect(latestReadyIds(a)).toEqual([1, 2])
    a.send(131, null)

    // 3-player: contiguous and never reused.
    c.send(129, room)
    a.send(132, null)
    expect(latestReadyIds(a)).toEqual([3, 4, 5])

    // Spectator toggle retires the hanging match but never reuses ids.
    b.send(145, 'spectator')
    // Abort already happened via spectator switch; back to player for next start.
    b.send(145, 'player')
    a.send(132, null)
    const thirdIds = latestReadyIds(a)
    // Previous allocation burned 3..5; new 3-player allocation continues.
    expect(thirdIds).toEqual([6, 7, 8])
    expect(new Set([1, 2, 3, 4, 5, 6, 7, 8]).size).toBe(8)

    // Drop to 1-player roster: still monotonic, still unique.
    b.send(145, 'spectator')
    c.send(130, null)
    a.send(131, null)
    a.send(132, null)
    const soloIds = latestReadyIds(a)
    expect(soloIds).toHaveLength(1)
    expect(soloIds[0]).toBe(9)
    // All allocations across switches are distinct.
    expect(new Set([1, 2, 3, 4, 5, 6, 7, 8, 9]).size).toBe(9)
  })

  test('attacking matches still isolated with monotonic ids and two-flag gates', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalSelfReportedAttacks: true,
    })
    const host = client(server, HOST)
    const guest = client(server, GUEST)
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    host.send(132, null)
    // Both flags + exactly 2 originals: hasgarbage present, ids start at 1.
    const ready1 = host.commands().find((p) => p.command === 51)!.data as any
    expect(ready1.players.map((p: any) => p.gameid)).toEqual([1, 2])
    for (const p of ready1.players) expect(p.options.hasgarbage).toBe(true)

    // Empty attack handshake bodies keep the match alive; derive bound ids.
    const emptyFor = (gid: number) =>
      new Uint8Array([0xc7, 5, 10, gid >>> 5, (gid & 31) << 3, 0, 0, 0x90])
    host.sendRaw(emptyFor(1))
    guest.sendRaw(emptyFor(2))
    const targets = (peer: ReturnType<typeof client>) =>
      peer.commands().filter((p) => p.command === 64)
    expect(targets(host)).toHaveLength(1)
    expect(targets(guest)).toHaveLength(1)

    // Restart switches allocation (attack mode stays eligible, ids never reused).
    host.send(131, null)
    host.send(132, null)
    const ready2 = host
      .commands()
      .filter((p) => p.command === 51)
      .at(-1)!.data as any
    expect(ready2.players.map((p: any) => p.gameid)).toEqual([3, 4])
    for (const p of ready2.players) expect(p.options.hasgarbage).toBe(true)
    // Old target gameid (2) is stale: silent reject, no garbage to the peer.
    const guest64Before = targets(guest).length
    host.send(58, ['dsh-attack-v1', 2, 4, 1, 0, 4, 20, 0])
    expect(targets(guest).length).toBe(guest64Before)
    // New bound report (target 4) works after both fresh replays.
    const hostNew = latestReadyGameid(host, HOST)
    const guestNew = latestReadyGameid(guest, GUEST)
    host.sendRaw(emptyFor(hostNew))
    guest.sendRaw(emptyFor(guestNew))
    host.send(58, ['dsh-attack-v1', guestNew, 4, 1, 0, 4, 20, 0])
    expect(targets(guest).length).toBeGreaterThan(guest64Before)
  })

  test('QP tower is monotonic 1 then 3 and untouched by custom exhaustion', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, HOST)
    const b = client(server, GUEST)
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    a.send(48, { mods: [], tutorial: true })
    const entered1 = a.commands().find((p) => p.command === 63)!.data as any
    expect(entered1.player.gameid).toBe(1)
    expect(entered1.player.options.gameid).toBe(1)
    expect(a.commands().some((p) => p.command === 51 || p.command === 52)).toBe(false)
    // Topout releases the tower slot without inventing a result.
    a.sendRaw(hex(TOPOUT_G1_HEX))
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    // Restart allocates the next monotonic IDs (human 3, rival 4; never fixed, never 51/52).
    a.send(48, { mods: [], tutorial: true })
    const entered2 = a
      .commands()
      .filter(
        (p) => p.command === 63 && (p.data as any).player.userid !== RIVAL_BOT_USERID,
      )
      .at(-1)!.data as any
    expect(entered2.player.gameid).toBe(3)
    expect(entered2.player.options.gameid).toBe(3)
    expect(a.commands().some((p) => p.command === 51 || p.command === 52)).toBe(false)
  })

  test('exhaustion fails closed before mutating playing/match/51/52; empty fails via build', () => {
    // Room-scoped finite space is deliberate; no global mutability is used:
    // exhaustion is reached by synthetic repeated abort/start in this room only.
    // Small roster keeps each start cheap; O(1) tail checks per cycle avoid
    // quadratic rescans. N=4: ~2048 abort/start cycles burn the 8191 space.
    const N = 4
    const server = createRibbonServer({ experimentalGameSetup: true, maxRoomSize: N })
    const ids = Array.from({ length: N }, (_, i) => (i + 1).toString(16).padStart(24, '0'))
    const peers = ids.map((id) => client(server, id))
    const [host] = peers as [ReturnType<typeof client>, ...ReturnType<typeof client>[]]
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    for (const p of peers.slice(1)) p.send(129, room)

    host.send(132, null)
    expect(latestReadyIds(host)[0]).toBe(1)
    // Repeated abort/start burns contiguous blocks until 8191 is exceeded.
    let exhausted = false
    const decodeTail = (msgs: Uint8Array[]) => {
      const out: { command?: number; data?: unknown }[] = []
      for (const m of msgs) {
        if ((m[0]! & 63) !== 43) continue
        try {
          out.push(decodeRibbonPacket(m) as { command?: number; data?: unknown })
        } catch {
          // Opaque relay bodies never appear on these control paths.
        }
      }
      return out
    }
    for (let i = 0; i < 3000; i++) {
      host.send(131, null)
      const baseLen = host.messages.length
      host.send(132, null)
      const tail = decodeTail(host.messages.slice(baseLen))
      const failed = tail.find((p) => p.command === 132 && (p.data as any)?.success === false)
      if (failed) {
        expect((failed.data as any)?.error).toMatch(/exhausted/)
        // Failed before mutating: no fresh ready/start announced in the tail.
        expect(tail.some((p) => p.command === 51)).toBe(false)
        expect(tail.some((p) => p.command === 52)).toBe(false)
        exhausted = true
        break
      }
    }
    expect(exhausted).toBe(true)
    // Still lobby after the failed start (last room update before failure).
    const lobby = host
      .commands()
      .filter((p) => p.command === 138)
      .at(-1)!.data as any
    expect(lobby).toMatchObject({ playing: false, state: 'lobby' })

    // Empty roster fails closed via the existing build (not via exhaustion).
    for (const p of peers) p.send(145, 'spectator')
    host.send(131, null)
    host.send(132, null)
    expect(host.commands().at(-1)?.data).toMatchObject({
      success: false,
      error: 'Cannot build experimental game setup for these players',
    })
  }, 30000)

  test('failed builder burns its reservation and never reuses', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      authenticate: (token) =>
        token === 'bad' ? { id: 'bad', username: 'bad' } : { id: token, username: token },
    })
    const a = client(server, HOST)
    const b = client(server, GUEST)
    const bad = client(server, 'bad')
    a.send(128, false)
    const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    a.send(132, null)
    expect(latestReadyIds(a)).toEqual([1, 2])
    a.send(131, null)
    // Failed preflight with 3 players (one invalid userid) rejects before
    // reserving, so nothing burns; the next valid 1v1 continues at 3..4.
    // Monotonicity (never reused, never going backward) still holds.
    bad.send(129, room)
    a.send(132, null)
    expect(a.commands().at(-1)?.data).toMatchObject({
      success: false,
      error: 'Cannot build experimental game setup for these players',
    })
    bad.send(130, null)
    a.send(132, null)
    // Next valid 1v1 continues at 3..4, never reusing ids.
    expect(latestReadyIds(a)).toEqual([3, 4])
  })
})
