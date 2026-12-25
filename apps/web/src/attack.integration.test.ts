import { describe, expect, test } from 'bun:test'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'

const HOST = '000000000000000000000001'
const GUEST = '000000000000000000000002'
const THIRD = '000000000000000000000003'

// Synthetic empty ext10 bodies keep the 1v1 match alive.
const EMPTY_G1_HEX = 'c7050a0008000090'
const EMPTY_G2_HEX = 'c7050a0010000090'
const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'))
const emptyReplay = (gameid: number): Uint8Array =>
  new Uint8Array([0xc7, 5, 10, gameid >>> 5, (gameid & 31) << 3, 0, 0, 0x90])

function latestGameid(peer: ReturnType<typeof client>, userid: string): number {
  const ready = peer
    .commands()
    .filter((p) => p.command === 51)
    .at(-1)!.data as any
  return ready.players.find((p: any) => p.userid === userid).gameid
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
  send(210, { token })
  const sendRaw = (body: Uint8Array, cmd = 62) => {
    const n = ++id
    const packet = new Uint8Array([0xab, n >>> 16, n >>> 8, n, cmd, ...body])
    server.websocket.message(socket, packet)
  }
  return {
    socket,
    messages,
    send,
    sendRaw,
    commands: () => {
      const out: ReturnType<typeof decodeRibbonPacket>[] = []
      for (const m of messages) {
        if ((m[0]! & 63) !== 43) continue
        try {
          out.push(decodeRibbonPacket(m))
        } catch {
          // Opaque ext10/ext13 replay bodies cannot be decoded; skip them.
        }
      }
      return out
    },
    count: (cmd: number) => {
      let n = 0
      for (const m of messages) {
        if ((m[0]! & 63) !== 43) continue
        try {
          if (decodeRibbonPacket(m).command === cmd) n++
        } catch {
          // ignore opaque replay
        }
      }
      return n
    },
  }
}

function setup1v1(opts: { attacks?: boolean; setup?: boolean } = {}) {
  const server = createRibbonServer({
    experimentalGameSetup: opts.setup ?? true,
    ...(opts.attacks !== undefined ? { experimentalSelfReportedAttacks: opts.attacks } : {}),
  })
  const host = client(server, HOST)
  const guest = client(server, GUEST)
  host.send(128, false)
  const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
  guest.send(129, room)
  host.send(132, null)
  return { server, host, guest, room }
}

const report = (target: number, iid: number, extra: Record<string, unknown> = {}) => [
  'dsh-attack-v1',
  target,
  extra.amt ?? 4,
  iid,
  extra.ackiid ?? 0,
  extra.x ?? 4,
  extra.y ?? 20,
  extra.frame ?? 0,
]

function cmd64s(peer: ReturnType<typeof client>) {
  return peer.commands().filter((p) => p.command === 64)
}

describe('experimental self-reported attacks', () => {
  test('attack flag alone does not enable gameplay', () => {
    const { host, guest } = setup1v1({ attacks: true, setup: false })
    expect(host.count(51)).toBe(0)
    expect(guest.count(51)).toBe(0)
    host.sendRaw(hex(EMPTY_G1_HEX))
    host.send(58, report(2, 1))
    expect(cmd64s(host)).toHaveLength(0)
    expect(cmd64s(guest)).toHaveLength(0)
  })

  test('ready carries hasgarbage for every custom match; routing stays 1v1-only', () => {
    const { host, guest } = setup1v1({ attacks: true })
    const ready = guest.commands().find((p) => p.command === 51)!.data as any
    expect(ready.players).toHaveLength(2)
    for (const player of ready.players) expect(player.options.hasgarbage).toBe(true)
    expect(host.commands().find((p) => p.command === 51)!.data).toEqual(ready)

    // Flag off: the garbage system is still on (the flag no longer gates it).
    const plain = setup1v1({ attacks: false })
    const readyPlain = plain.guest.commands().find((p) => p.command === 51)!.data as any
    for (const player of readyPlain.players) expect(player.options.hasgarbage).toBe(true)

    // Flag absent entirely: same as on.
    const absentServer = createRibbonServer({ experimentalGameSetup: true })
    const a = client(absentServer, HOST)
    const b = client(absentServer, GUEST)
    a.send(128, false)
    const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    a.send(132, null)
    const readyAbsent = b.commands().find((p) => p.command === 51)!.data as any
    for (const player of readyAbsent.players) expect(player.options.hasgarbage).toBe(true)

    // Routing still needs exactly 2 originals: reports are silent without it.
    // (The first replay arms the sender with its target unicast only.)
    plain.host.sendRaw(hex(EMPTY_G1_HEX))
    expect(cmd64s(plain.host)).toHaveLength(1)
    plain.host.send(58, report(2, 1))
    expect(cmd64s(plain.host)).toHaveLength(1)
    expect(cmd64s(plain.guest)).toHaveLength(0)
  })

  test('custom solo runs the garbage system without attack routing; FFA routes it', () => {
    // 1-player custom room start.
    const soloServer = createRibbonServer({
      experimentalGameSetup: true,
      experimentalSelfReportedAttacks: true,
    })
    const solo = client(soloServer, HOST)
    solo.send(128, false)
    solo.send(132, null)
    const soloReady = solo.commands().find((p) => p.command === 51)!.data as any
    expect(soloReady.players).toHaveLength(1)
    expect(soloReady.players[0].options.hasgarbage).toBe(true)
    // No target unicast for solo replays.
    solo.sendRaw(hex(EMPTY_G1_HEX))
    expect(solo.commands().filter((p) => p.command === 64)).toHaveLength(0)

    // >=3 players.
    const ffaServer = createRibbonServer({
      experimentalGameSetup: true,
      experimentalSelfReportedAttacks: true,
    })
    const peers = [client(ffaServer, HOST), client(ffaServer, GUEST), client(ffaServer, THIRD)]
    peers[0]!.send(128, false)
    const room = (peers[0]!.commands().find((p) => p.command === 128)!.data as any).room.id
    peers[1]!.send(129, room)
    peers[2]!.send(129, room)
    peers[0]!.send(132, null)
    const ffaReady = peers[1]!.commands().find((p) => p.command === 51)!.data as any
    expect(ffaReady.players).toHaveLength(3)
    for (const player of ffaReady.players) expect(player.options.hasgarbage).toBe(true)
    // The first replay of a free-for-all player gets a target as in 1v1.
    peers[0]!.sendRaw(hex(EMPTY_G1_HEX))
    expect(peers[0]!.commands().filter((p) => p.command === 64)).toHaveLength(1)

    // QP uses the multiplayer Zenith garbage HUD option; this does not
    // imply that the server simulates garbage exchange.
    const qp = createRibbonServer({
      experimentalGameSetup: true,
      experimentalSelfReportedAttacks: true,
    })
    const qpa = client(qp, HOST)
    qpa.send(129, 'X-QP')
    qpa.send(48, { mods: [], tutorial: true })
    const entered = qpa.commands().find((p) => p.command === 63)!.data as any
    expect(entered.player.options.hasgarbage).toBe(true)
  })

  test('both targets assigned after replay; not before; only receiver gets target IGE', () => {
    const { host, guest } = setup1v1({ attacks: true })
    expect(cmd64s(host)).toHaveLength(0)
    expect(cmd64s(guest)).toHaveLength(0)

    // No assignment before any replay, even though the match is live.
    expect(host.count(64)).toBe(0)
    host.sendRaw(hex(EMPTY_G1_HEX))
    // Host gets exactly one target unicast; guest gets the opaque replay only.
    const hostTargets = cmd64s(host)
    expect(hostTargets).toHaveLength(1)
    expect(hostTargets[0]!.data).toEqual({
      iges: [{ id: 1, frame: 0, type: 'target', data: { targets: [2] } }],
    })
    expect(cmd64s(guest)).toHaveLength(0)

    guest.sendRaw(hex(EMPTY_G2_HEX))
    const guestTargets = cmd64s(guest)
    expect(guestTargets).toHaveLength(1)
    expect(guestTargets[0]!.data).toEqual({
      iges: [{ id: 1, frame: 0, type: 'target', data: { targets: [1] } }],
    })
    // Per-recipient namespaces: both first ids are 1, sender sees no extra.
    expect(cmd64s(host)).toHaveLength(1)

    // Second replay does not re-assign: sender sees nothing new.
    const before = host.messages.length
    host.sendRaw(hex(EMPTY_G1_HEX))
    expect(cmd64s(host)).toHaveLength(1)
    expect(host.messages.length).toBe(before)
  })

  test('attacks wait for both target assignments', () => {
    const { host, guest } = setup1v1({ attacks: true })
    host.sendRaw(hex(EMPTY_G1_HEX))
    host.send(58, report(2, 1))
    expect(cmd64s(guest)).toHaveLength(0)
    guest.sendRaw(hex(EMPTY_G2_HEX))
    expect(cmd64s(guest)).toHaveLength(1)
    host.send(58, report(2, 1))
    expect(cmd64s(guest)).toHaveLength(2)
    expect((cmd64s(guest)[1]!.data as any).iges[0].type).toBe('interaction')
  })

  test('target assignment in flight does not permit a reentrant attack', () => {
    const { host, guest } = setup1v1({ attacks: true })
    host.sendRaw(hex(EMPTY_G1_HEX))
    const originalSend = guest.socket.send.bind(guest.socket)
    let reentered = false
    let during = -1
    guest.socket.send = (packet) => {
      const result = originalSend(packet)
      if (!reentered && packet[4] === 64) {
        reentered = true
        host.send(58, report(2, 1))
        during = cmd64s(guest).length
      }
      return result
    }
    guest.sendRaw(hex(EMPTY_G2_HEX))
    guest.socket.send = originalSend
    expect(reentered).toBe(true)
    expect(during).toBe(1)
    expect(cmd64s(guest)).toHaveLength(1)
    host.send(58, report(2, 1))
    expect(cmd64s(guest)).toHaveLength(2)
    expect((cmd64s(guest)[1]!.data as any).iges[0].type).toBe('interaction')
  })

  test('abort and restart during target send does not relay the old replay', () => {
    const { host, guest } = setup1v1({ attacks: true })
    const replayCount = () =>
      guest.messages.filter((p) => (p[0]! & 63) === 43 && p[4] === 62).length
    const before = replayCount()
    const originalSend = host.socket.send.bind(host.socket)
    let reentered = false
    host.socket.send = (packet) => {
      const result = originalSend(packet)
      if (!reentered && packet[4] === 64) {
        reentered = true
        host.send(131, null)
        host.send(132, null)
      }
      return result
    }
    host.sendRaw(hex(EMPTY_G1_HEX))
    host.socket.send = originalSend
    expect(reentered).toBe(true)
    expect(guest.count(51)).toBe(2)
    expect(replayCount()).toBe(before)
    expect(host.count(57)).toBe(0)
    expect(guest.count(57)).toBe(0)
  })

  test('valid cmd58 delivers garbage to target only with proper gameid/source/iid', () => {
    const { host, guest } = setup1v1({ attacks: true })
    host.sendRaw(hex(EMPTY_G1_HEX))
    guest.sendRaw(hex(EMPTY_G2_HEX))
    const guestBase = guest.messages.length
    const hostBase = host.messages.length
    host.send(58, report(2, 1))
    const garbage = cmd64s(guest)
    // One target + one garbage.
    expect(garbage).toHaveLength(2)
    const incoming = garbage[1]!.data as any
    expect(incoming).toEqual({
      iges: [
        {
          id: 2, // second per-target id: 1 was the target assignment
          frame: 0,
          type: 'interaction',
          data: { type: 'garbage', amt: 4, gameid: 1, iid: 1, ackiid: 0, x: 4, y: 20 },
        },
      ],
    })
    // Sender sees nothing new (silent, no ack); target got exactly one unicast.
    expect(host.messages.length).toBe(hostBase)
    expect(guest.messages.length).toBe(guestBase + 1)
  })

  test('sender and third party see no garbage leakage', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalSelfReportedAttacks: true,
    })
    const host = client(server, HOST)
    const guest = client(server, GUEST)
    const third = client(server, THIRD)
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    host.send(132, null)
    // Third joins after start: not an original participant.
    third.send(129, room)
    host.sendRaw(hex(EMPTY_G1_HEX))
    guest.sendRaw(hex(EMPTY_G2_HEX))
    const hostBase = host.messages.length
    const thirdBase = third.messages.length
    const third64Before = cmd64s(third).length
    host.send(58, report(2, 1))
    // Target (guest) gets garbage; sender and late third party get nothing.
    expect(cmd64s(guest).length).toBe(2)
    expect(host.messages.length).toBe(hostBase)
    expect(third.messages.length).toBe(thirdBase)
    expect(cmd64s(third).length).toBe(third64Before)
    // No cmd58 reply anywhere (silent): would otherwise trigger scoreboard handler.
    for (const peer of [host, guest, third]) expect(peer.count(58)).toBe(0)
  })

  test('cmd58 flag off behaves like on for 1v1: assignment then routed garbage', () => {
    const { host, guest } = setup1v1({ attacks: false })
    host.sendRaw(hex(EMPTY_G1_HEX))
    // Target assignment unicast reaches the replaying source only.
    expect(cmd64s(host)).toHaveLength(1)
    expect(cmd64s(guest)).toHaveLength(0)
    // Guest has not replayed yet, so the report waits silently.
    host.send(58, report(2, 1))
    expect(cmd64s(guest)).toHaveLength(0)
    expect(host.count(58)).toBe(0)
    expect(guest.count(58)).toBe(0)
    expect(host.socket.closed).toBeUndefined()
    // Once the guest replays too, reports route.
    guest.sendRaw(hex(EMPTY_G2_HEX))
    expect(cmd64s(guest)).toHaveLength(1)
    host.send(58, report(2, 2))
    expect(cmd64s(guest)).toHaveLength(2)
  })

  test('wrong rooms, targets, spectators and malformed reports are silently ignored', () => {
    const { server, host, guest, room } = setup1v1({ attacks: true })
    // Separate room on the same server.
    const other1 = client(server, '00000000000000000000000a')
    const other2 = client(server, '00000000000000000000000b')
    other1.send(128, false)
    const room2 = (other1.commands().find((p) => p.command === 128)!.data as any).room.id
    expect(room2).not.toBe(room)
    other2.send(129, room2)
    other1.send(132, null)
    other1.sendRaw(hex(EMPTY_G1_HEX))
    other2.sendRaw(hex(EMPTY_G2_HEX))

    host.sendRaw(hex(EMPTY_G1_HEX))
    guest.sendRaw(hex(EMPTY_G2_HEX))
    const guest64 = () => cmd64s(guest).length
    const base = guest64()

    // Out-of-room source: other-room player targets its own peer, must not leak.
    other1.send(58, report(2, 1))
    expect(guest64()).toBe(base)
    expect(cmd64s(guest).length).toBe(base)

    // Wrong target: own gameid, unknown gameid, out-of-range.
    host.send(58, report(1, 2))
    host.send(58, report(3, 3))
    host.send(58, report(8191, 4))
    expect(guest64()).toBe(base)

    // Spectator source: joins then spectates, never assigned.
    const spec = client(server, THIRD)
    spec.send(129, room)
    spec.send(145, 'spectator')
    spec.send(58, report(1, 1))
    expect(guest64()).toBe(base)
    expect(spec.count(58)).toBe(0)

    // Malformed/unknown: bad tag, wrong length, bad types, oversized amount.
    const bads: unknown[] = [
      ['wrong-tag', 2, 4, 5, 0, 4, 20, 0],
      ['dsh-attack-v1', 2, 4, 6], // too short
      ['dsh-attack-v1', 2, 4, 7, 0, 4, 20, 0, 'extra'],
      ['dsh-attack-v1', 2, 21, 8, 0, 4, 20, 0], // amount oversized
      ['dsh-attack-v1', 2, 4, 0, 0, 4, 20, 0], // iid 0 invalid
      ['dsh-attack-v1', 2, 4, 9, 0, -257, 20, 0], // x out of range
      ['dsh-attack-v1', '2', 4, 10, 0, 4, 20, 0],
      null,
      42,
      {},
    ]
    for (const bad of bads) {
      host.send(58, bad)
    }
    expect(guest64()).toBe(base)
    // All silent: no cmd58 replies, connection stays open.
    expect(host.count(58)).toBe(0)
    expect(guest.count(58)).toBe(0)
    expect(host.socket.closed).toBeUndefined()
  })

  test('unassigned source cannot attack until its own replay', () => {
    const { host, guest } = setup1v1({ attacks: true })
    host.sendRaw(hex(EMPTY_G1_HEX))
    // Guest has not replayed yet: its report is rejected even with valid fields.
    const before = cmd64s(host).length
    guest.send(58, report(1, 1))
    expect(cmd64s(host).length).toBe(before)
    // After guest replays, the same iid shape succeeds with a fresh iid.
    guest.sendRaw(hex(EMPTY_G2_HEX))
    guest.send(58, report(1, 1))
    expect(cmd64s(host).length).toBe(before + 1)
  })

  test('rate burst caps at 20 per 1s per source; duplicate/out-of-order rejected; negative x ok', () => {
    const { host, guest } = setup1v1({ attacks: true })
    host.sendRaw(hex(EMPTY_G1_HEX))
    guest.sendRaw(hex(EMPTY_G2_HEX))
    // Negative x is within the -256..255 bound and must be accepted.
    host.send(58, report(2, 1, { x: -1 }))
    let garbage = cmd64s(guest)
    expect(garbage).toHaveLength(2)
    expect((garbage[1]!.data as any).iges[0].data.x).toBe(-1)

    // Duplicate and out-of-order iids are stale and rejected.
    const base = cmd64s(guest).length
    host.send(58, report(2, 1, { x: 5 }))
    host.send(58, report(2, 1, { x: 6 }))
    expect(cmd64s(guest).length).toBe(base)

    // Burst: iids 2..20 (19 more) fill the 1s window to exactly 20 total.
    for (let iid = 2; iid <= 20; iid++) host.send(58, report(2, iid))
    expect(cmd64s(guest).length).toBe(base + 19)
    // 21st report in the same window is rejected (oversized burst).
    host.send(58, report(2, 21))
    expect(cmd64s(guest).length).toBe(base + 19)
    // Silent: no cmd58 replies.
    expect(host.count(58)).toBe(0)
    expect(host.socket.closed).toBeUndefined()
  })

  test('reentrancy consumes counters before send so replays fail', () => {
    const { host, guest } = setup1v1({ attacks: true })
    host.sendRaw(hex(EMPTY_G1_HEX))
    guest.sendRaw(hex(EMPTY_G2_HEX))
    const base = cmd64s(guest).length
    const originalSend = guest.socket.send.bind(guest.socket)
    let reentered = false
    guest.socket.send = (packet) => {
      const result = originalSend(packet)
      if (!reentered && packet[4] === 64) {
        reentered = true
        // Same iid replayed synchronously during the first delivery.
        host.send(58, report(2, 1))
      }
      return result
    }
    host.send(58, report(2, 1))
    guest.socket.send = originalSend
    expect(reentered).toBe(true)
    // Only one garbage for iid 1; the reentrant duplicate was consumed already.
    expect(cmd64s(guest).length).toBe(base + 1)
  })

  test('post-match reports are silent; new match resets state', () => {
    const { host, guest, room } = setup1v1({ attacks: true })
    void room
    host.sendRaw(hex(EMPTY_G1_HEX))
    guest.sendRaw(hex(EMPTY_G2_HEX))
    host.send(58, report(2, 1))
    expect(cmd64s(guest).length).toBe(2)

    // Forfeit ends the match: 67 then 57 then lobby update (existing behavior).
    guest.send(50, null)
    expect(host.count(57)).toBe(1)
    // Post-match cmd58 is silent: no garbage, no cmd58 reply (which would
    // otherwise trigger the client scoreboard handler).
    const base = cmd64s(host).length + cmd64s(guest).length
    host.send(58, report(2, 2))
    guest.send(58, report(1, 2))
    expect(cmd64s(host).length + cmd64s(guest).length).toBe(base)
    expect(host.count(58)).toBe(0)
    expect(guest.count(58)).toBe(0)

    // Restart: fresh match needs fresh replays; old iids do not carry over.
    host.send(132, null)
    const ready = guest
      .commands()
      .filter((p) => p.command === 51)
      .at(-1)!.data as any
    expect(ready.players.every((p: any) => p.options.hasgarbage === true)).toBe(true)
    // No new assignments yet on the new match: counts unchanged from before.
    expect(cmd64s(host).length).toBe(1)
    expect(cmd64s(guest).length).toBe(2)
    const host64Before = cmd64s(host).length
    // Stale report before replay is rejected (unassigned).
    host.send(58, report(2, 2))
    expect(cmd64s(guest).length).toBe(2)
    const hostGameid = latestGameid(host, HOST)
    const guestGameid = latestGameid(guest, GUEST)
    expect(hostGameid).not.toBe(1)
    expect(guestGameid).not.toBe(2)
    host.sendRaw(emptyReplay(hostGameid))
    expect(cmd64s(host).length).toBe(host64Before + 1)
    // Old iid 1 is accepted again on the fresh match (per-match lastIid reset).
    guest.sendRaw(emptyReplay(guestGameid))
    expect(cmd64s(guest).length).toBe(3)
    // Old reports stay rejected even after both new listeners are ready.
    host.send(58, report(2, 99))
    expect(cmd64s(guest).length).toBe(3)
    host.send(58, report(guestGameid, 1))
    expect(cmd64s(guest).length).toBe(4)
  })

  test('abort clears match state without leaks; existing forfeit/abort ordering intact', () => {
    const { host, guest } = setup1v1({ attacks: true })
    host.sendRaw(hex(EMPTY_G1_HEX))
    guest.sendRaw(hex(EMPTY_G2_HEX))
    host.send(58, report(2, 1))
    expect(cmd64s(guest).length).toBe(2)
    // Host abort retires the match (56 + lobby update), no result invented.
    host.send(131, null)
    expect(guest.commands().some((p) => p.command === 56)).toBe(true)
    const base = cmd64s(guest).length
    host.send(58, report(2, 2))
    expect(cmd64s(guest).length).toBe(base)
    // Restart works and re-arms assignments with fresh game IDs.
    host.send(132, null)
    const hostGameid = latestGameid(host, HOST)
    const guestGameid = latestGameid(guest, GUEST)
    host.sendRaw(emptyReplay(hostGameid))
    guest.sendRaw(emptyReplay(guestGameid))
    host.send(58, report(guestGameid, 1))
    expect(cmd64s(guest).length).toBe(base + 2)
  })

  test('free-for-all: each player attacks the next living player', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, HOST)
    const b = client(server, GUEST)
    const c = client(server, THIRD)
    a.send(128, false)
    const room = (a.commands().find((p) => p.command === 128)!.data as any).room.id
    b.send(129, room)
    c.send(129, room)
    a.send(132, null)
    const targetsOf = (peer: ReturnType<typeof client>) =>
      cmd64s(peer).flatMap((p) =>
        (p.data as any).iges
          .filter((ige: any) => ige.type === 'target')
          .map((ige: any) => ige.data.targets),
      )
    const garbageOf = (peer: ReturnType<typeof client>) =>
      cmd64s(peer).flatMap((p) => (p.data as any).iges.filter((ige: any) => ige.type !== 'target'))
    a.sendRaw(hex(EMPTY_G1_HEX))
    b.sendRaw(hex(EMPTY_G2_HEX))
    c.sendRaw(emptyReplay(3))
    // One target each, in a ring: 1 -> 2 -> 3 -> 1.
    expect(targetsOf(a)).toEqual([[2]])
    expect(targetsOf(b)).toEqual([[3]])
    expect(targetsOf(c)).toEqual([[1]])

    // An attack reaches only the assigned target.
    a.send(58, report(2, 1))
    expect(garbageOf(b)).toHaveLength(1)
    expect(garbageOf(c)).toHaveLength(0)
    a.send(58, report(3, 2))
    expect(garbageOf(c)).toHaveLength(0)

    // Player 2 tops out: player 1 is retargeted to player 3, the others keep
    // their targets (re-sent), and the dead board receives nothing more.
    b.sendRaw(hex('c70e0a0010000091c7060d50000020abcd'))
    expect(targetsOf(a).at(-1)).toEqual([3])
    expect(targetsOf(c).at(-1)).toEqual([1])
    expect(targetsOf(b)).toEqual([[3]])
    a.send(58, report(3, 3))
    expect(garbageOf(c)).toHaveLength(1)
    a.send(58, report(2, 4))
    expect(garbageOf(b)).toHaveLength(1)
    expect(a.count(58)).toBe(0)
  })

  test('QP disabled: no assignment and no garbage', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      experimentalSelfReportedAttacks: true,
    })
    const a = client(server, HOST)
    a.send(129, 'X-QP')
    a.send(48, { mods: [], tutorial: true })
    expect(a.commands().some((p) => p.command === 63)).toBe(true)
    a.sendRaw(hex(EMPTY_G1_HEX))
    expect(cmd64s(a).length).toBe(0)
    a.send(58, report(1, 1))
    expect(cmd64s(a).length).toBe(0)
    expect(a.count(58)).toBe(0)
  })

  test('failed target send does not arm attacks', () => {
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
    const originalSend = host.socket.send.bind(host.socket)
    host.socket.send = () => 0 // simulate dropped unicast
    host.sendRaw(hex(EMPTY_G1_HEX))
    host.socket.send = originalSend
    // The dropped target unicast leaves no assignment: later reports fail.
    guest.sendRaw(hex(EMPTY_G2_HEX))
    const base = cmd64s(guest).length
    host.send(58, report(2, 1))
    expect(cmd64s(guest).length).toBe(base)
  })
})
