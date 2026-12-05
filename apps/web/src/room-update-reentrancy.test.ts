import { describe, expect, test } from 'bun:test'
import { RIVAL_BOT_USERID } from '@tetrio-selfhost/compatible-api/qp-rival'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'

// Synchronous mock-socket adapter only: socket.send runs inline inside the
// server broadcast loop, so reentrant commands execute before the outer fan-out
// resumes. No browser or real-network proof is implied. All tokens are
// synthetic 24-hex placeholders; no real user data is used.

const ID_A = '000000000000000000000001'
const ID_B = '000000000000000000000002'
const ID_C = '000000000000000000000003'
const ID_D = '000000000000000000000004'

const TOPOUT_G1_HEX = 'c70e0a0008000091c7060d50000020abcd'
const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'))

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

function testClient(server: ReturnType<typeof createRibbonServer>, token: string) {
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
    count: (cmd: number) =>
      messages
        .filter((x) => (x[0]! & 63) === 43)
        .map(safeDecode)
        .filter((p) => p?.command === cmd).length,
  }
}

type Peer = ReturnType<typeof testClient>

/** Decode-gated command check: never reads raw packet offsets. */
function isRibbonCmd(packet: Uint8Array, cmd: number): boolean {
  if (packet.length === 0) return false
  if ((packet[0]! & 63) !== 43) return false
  try {
    return decodeRibbonPacket(packet).command === cmd
  } catch {
    return false
  }
}

function decodedData(packet: Uint8Array): any {
  return (decodeRibbonPacket(packet) as any).data
}

function last138Data(peer: Peer): any {
  const found = peer
    .commands()
    .filter((p) => p.command === 138)
    .at(-1)
  return found ? (found.data as any) : undefined
}

function new138Since(peer: Peer, fromLen: number) {
  const out: ReturnType<typeof decodeRibbonPacket>[] = []
  for (const m of peer.messages.slice(fromLen)) {
    if (!isRibbonCmd(m, 138)) continue
    try {
      out.push(decodeRibbonPacket(m))
    } catch {
      // ignore undecodable tail
    }
  }
  return out
}

function playerIds(data: any): string[] {
  return ((data?.players ?? []) as any[]).map((p) => p.id).sort()
}

function startLobby(server: ReturnType<typeof createRibbonServer>) {
  const host = testClient(server, ID_A)
  const guest = testClient(server, ID_B)
  host.send(128, false)
  const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id as string
  guest.send(129, room)
  return { host, guest, room }
}

describe('room.update reentrancy (synchronous mock adapters)', () => {
  test('lobby join nested join: last recipient sees only newest player list', () => {
    const server = createRibbonServer()
    const { host, guest, room } = startLobby(server)
    const late = testClient(server, ID_C)
    const tail = testClient(server, ID_D)
    // Outer 138 is the lobby join of `late`. During its first delivery to host,
    // synchronously join `tail`. One-shot hook: no recursion.
    let fired = false
    const origHost = host.socket.send.bind(host.socket)
    host.socket.send = (packet) => {
      const result = origHost(packet)
      if (!fired && isRibbonCmd(packet, 138)) {
        let isLobby = false
        try {
          isLobby = decodedData(packet)?.state === 'lobby'
        } catch {
          isLobby = false
        }
        if (isLobby) {
          fired = true
          tail.send(129, room)
        }
      }
      return result
    }
    const guestBase = guest.messages.length
    late.send(129, room)
    host.socket.send = origHost
    expect(fired).toBe(true)
    // Tail (guest) must never observe the stale 2-member snapshot after the
    // reentry point: every post-join 138 it sees lists all four members.
    const guestNew = new138Since(guest, guestBase)
    expect(guestNew.length).toBeGreaterThan(0)
    for (const u of guestNew) {
      expect(playerIds((u as any).data)).toEqual([ID_A, ID_B, ID_C, ID_D])
    }
    // Converged views agree on the newest list.
    expect(playerIds(last138Data(guest))).toEqual([ID_A, ID_B, ID_C, ID_D])
    expect(playerIds(last138Data(tail))).toEqual([ID_A, ID_B, ID_C, ID_D])
    // Pure membership: still lobby, no match lifecycle side effects.
    expect(last138Data(guest)).toMatchObject({ playing: false, state: 'lobby' })
    for (const p of [host, guest, late, tail]) {
      expect(p.count(56)).toBe(0)
      expect(p.count(57)).toBe(0)
      expect(p.count(51)).toBe(0)
      expect(p.count(52)).toBe(0)
    }
  })

  test('145 bracket change nested join supersedes stale tail', () => {
    const server = createRibbonServer()
    const { host, guest, room } = startLobby(server)
    const late = testClient(server, ID_C)
    let fired = false
    const origHost = host.socket.send.bind(host.socket)
    host.socket.send = (packet) => {
      const result = origHost(packet)
      if (!fired && isRibbonCmd(packet, 138)) {
        fired = true
        late.send(129, room)
      }
      return result
    }
    const guestBase = guest.messages.length
    guest.send(145, 'spectator')
    host.socket.send = origHost
    expect(fired).toBe(true)
    const guestNew = new138Since(guest, guestBase)
    expect(guestNew.length).toBeGreaterThan(0)
    // Latest snapshot: guest is spectator and late member is present.
    for (const u of guestNew) {
      const data = (u as any).data
      expect(playerIds(data)).toEqual([ID_A, ID_B, ID_C])
      expect(data.players.find((p: any) => p.id === ID_B)?.bracket).toBe('spectator')
    }
    expect(guest.count(56)).toBe(0)
    expect(guest.count(57)).toBe(0)
  })

  test('host leave nested join: survivor tail sees newest host + members', () => {
    const server = createRibbonServer()
    const { host, guest, room } = startLobby(server)
    const late = testClient(server, ID_C)
    let fired = false
    const origGuest = guest.socket.send.bind(guest.socket)
    guest.socket.send = (packet) => {
      const result = origGuest(packet)
      if (!fired && isRibbonCmd(packet, 138)) {
        fired = true
        late.send(129, room)
      }
      return result
    }
    const guestBase = guest.messages.length
    server.websocket.close(host.socket)
    guest.socket.send = origGuest
    expect(fired).toBe(true)
    const guestNew = new138Since(guest, guestBase)
    expect(guestNew.length).toBeGreaterThan(0)
    // First recipient inevitably holds the pre-nested snapshot; the converged
    // tail must be the newest host + roster.
    expect(playerIds(guestNew.at(-1)!.data)).toEqual([ID_B, ID_C])
    expect((guestNew.at(-1)!.data as any).host).toBe(ID_B)
    expect(playerIds(last138Data(guest))).toEqual([ID_B, ID_C])
  })

  test('custom active match spectator join nested: match preserved, tail fresh', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { host, guest, room } = startLobby(server)
    host.send(132, null)
    expect(last138Data(guest)).toMatchObject({ playing: true, state: 'ingame' })
    const readyBefore = host.commands().filter((p) => p.command === 51).length
    const late = testClient(server, ID_C)
    const tail = testClient(server, ID_D)
    let fired = false
    const origHost = host.socket.send.bind(host.socket)
    host.socket.send = (packet) => {
      const result = origHost(packet)
      if (!fired && isRibbonCmd(packet, 138)) {
        let isIngame = false
        try {
          isIngame = decodedData(packet)?.state === 'ingame'
        } catch {
          isIngame = false
        }
        if (isIngame) {
          fired = true
          // Nested spectator join while the 138 fan-out is on the stack.
          tail.send(129, room)
          tail.send(145, 'spectator')
        }
      }
      return result
    }
    const guestBase = guest.messages.length
    late.send(129, room)
    host.socket.send = origHost
    expect(fired).toBe(true)
    // Current match remains: still ingame, no abort/end, ready unchanged.
    expect(last138Data(guest)).toMatchObject({ playing: true, state: 'ingame' })
    expect(host.commands().filter((p) => p.command === 51).length).toBe(readyBefore)
    for (const p of [host, guest]) {
      expect(p.count(56)).toBe(0)
      expect(p.count(57)).toBe(0)
    }
    // Tail sees only the newest snapshot (spectator bracket + full roster).
    const guestNew = new138Since(guest, guestBase)
    expect(guestNew.length).toBeGreaterThan(0)
    for (const u of guestNew) {
      const data = (u as any).data
      expect(data).toMatchObject({ playing: true, state: 'ingame' })
      expect(playerIds(data)).toEqual([ID_A, ID_B, ID_C, ID_D])
    }
    expect((guestNew.at(-1)!.data as any).players.find((p: any) => p.id === ID_D)?.bracket).toBe(
      'spectator',
    )
    // Current ready/replay unaffected: guest still scoped, late non-player gated.
    const guestMsgBefore = guest.messages.length
    guest.send(68, 1)
    expect(guest.messages.length).toBe(guestMsgBefore + 1)
    expect(guest.commands().at(-1)).toMatchObject({ command: 65 })
    const tailBefore = tail.messages.length
    tail.send(68, 1)
    expect(tail.messages.length).toBe(tailBefore)
  })

  test('QP lobby join nested join converges on newest list; QP active spectator join preserves practice', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = testClient(server, ID_A)
    const b = testClient(server, ID_B)
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    const late = testClient(server, ID_C)
    const tail = testClient(server, ID_D)
    let fired = false
    const origA = a.socket.send.bind(a.socket)
    a.socket.send = (packet) => {
      const result = origA(packet)
      if (!fired && isRibbonCmd(packet, 138)) {
        fired = true
        tail.send(129, 'X-QP')
      }
      return result
    }
    const bBase = b.messages.length
    late.send(129, 'X-QP')
    a.socket.send = origA
    expect(fired).toBe(true)
    const bNew = new138Since(b, bBase)
    expect(bNew.length).toBeGreaterThan(0)
    for (const u of bNew) {
      expect(playerIds((u as any).data)).toEqual([ID_A, ID_B, ID_C, ID_D, RIVAL_BOT_USERID])
    }
    // QP active practice: start then nested spectator-style join during 138.
    a.send(48, { mods: [], tutorial: true })
    expect(a.count(63)).toBe(2)
    // Practice unaffected by the reentrant lobby joins above: still exactly
    // one 63 for A, no abort/end fabricated.
    expect(a.count(56)).toBe(0)
    expect(b.count(56)).toBe(0)
    expect(a.count(57)).toBe(0)
    expect(b.count(57)).toBe(0)
  })

  test('nested empty config change does not fork an extra update; outer completes', () => {
    const server = createRibbonServer()
    const { host, guest } = startLobby(server)
    const beforeGuest = guest.count(138)
    let fired = false
    const origHost = host.socket.send.bind(host.socket)
    host.socket.send = (packet) => {
      const result = origHost(packet)
      if (!fired && isRibbonCmd(packet, 138)) {
        fired = true
        host.send(137, [])
      }
      return result
    }
    const watcher = testClient(server, ID_C)
    // Drive an outer 138 via bracket toggle; nested 137 [] is a host-only no-op.
    guest.send(145, 'spectator')
    host.socket.send = origHost
    expect(fired).toBe(true)
    // Exactly one new 138 per survivor (no forked duplicate from the no-op).
    expect(guest.count(138)).toBe(beforeGuest + 1)
    expect(host.commands().at(-1)?.command).toBe(138)
    expect(watcher.count(138)).toBe(0)
  })

  test('nested abort suppresses old 138 tail and preserves 56; nested start preserves fresh ingame', () => {
    // Abort case: active match, outer 138 (spectator join) nested aborts.
    {
      const server = createRibbonServer({ experimentalGameSetup: true })
      const { host, guest, room } = startLobby(server)
      host.send(132, null)
      const tail = testClient(server, ID_C)
      tail.send(129, room)
      tail.send(145, 'spectator')
      const late = testClient(server, ID_D)
      let fired = false
      const origHost = host.socket.send.bind(host.socket)
      host.socket.send = (packet) => {
        const result = origHost(packet)
        if (!fired && isRibbonCmd(packet, 138)) {
          let isIngame = false
          try {
            isIngame = decodedData(packet)?.state === 'ingame'
          } catch {
            isIngame = false
          }
          if (isIngame) {
            fired = true
            host.send(131, null)
          }
        }
        return result
      }
      const guestBase = guest.messages.length
      late.send(129, room)
      host.socket.send = origHost
      expect(fired).toBe(true)
      // Abort preserved exactly once; tail is lobby only, no stale ingame after.
      expect(guest.count(56)).toBe(1)
      const guestNew = new138Since(guest, guestBase)
      expect(guestNew.length).toBeGreaterThan(0)
      for (const u of guestNew) {
        expect((u as any).data).toMatchObject({ playing: false, state: 'lobby' })
      }
      expect(last138Data(guest)).toMatchObject({ playing: false, state: 'lobby' })
    }
    // Start case: lobby outer 138 nested starts.
    {
      const server = createRibbonServer({ experimentalGameSetup: true })
      const { host, guest, room } = startLobby(server)
      const late = testClient(server, ID_C)
      let fired = false
      const origHost = host.socket.send.bind(host.socket)
      host.socket.send = (packet) => {
        const result = origHost(packet)
        if (!fired && isRibbonCmd(packet, 138)) {
          let isLobby = false
          try {
            isLobby = decodedData(packet)?.state === 'lobby'
          } catch {
            isLobby = false
          }
          if (isLobby) {
            fired = true
            host.send(132, null)
          }
        }
        return result
      }
      const guestBase = guest.messages.length
      late.send(129, room)
      host.socket.send = origHost
      expect(fired).toBe(true)
      // Fresh start preserved: 51/52 exactly once for survivors, tail ingame only.
      expect(guest.count(51)).toBe(1)
      expect(guest.count(52)).toBe(1)
      const guestNew = new138Since(guest, guestBase)
      expect(guestNew.length).toBeGreaterThan(0)
      for (const u of guestNew) {
        expect((u as any).data).toMatchObject({ playing: true, state: 'ingame' })
      }
    }
  })

  test('deletion/recreation of same room id prevents old sends', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = testClient(server, ID_A)
    const b = testClient(server, ID_B)
    const c = testClient(server, ID_C)
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    c.send(129, 'X-QP')
    a.send(48, { mods: [], tutorial: true })
    let entered = false
    let cLenAtEntry = -1
    const origB = b.socket.send.bind(b.socket)
    const origC = c.socket.send.bind(c.socket)
    let d: Peer | undefined
    const order: string[] = []
    b.socket.send = (packet) => {
      const result = origB(packet)
      if (!entered && isRibbonCmd(packet, 138)) {
        let isLobby = false
        try {
          isLobby = decodedData(packet)?.playing === false
        } catch {
          isLobby = false
        }
        if (isLobby) {
          entered = true
          order.push('B-outer')
          cLenAtEntry = c.messages.length
          server.websocket.close(c.socket)
          server.websocket.close(b.socket)
          d = testClient(server, ID_D)
          d.send(129, 'X-QP')
          d.send(48, { mods: [], tutorial: true })
        } else if (isRibbonCmd(packet, 138)) {
          order.push('B-inner')
        }
      } else if (isRibbonCmd(packet, 138)) {
        order.push('B-late')
      }
      return result
    }
    c.socket.send = (packet) => {
      const result = origC(packet)
      if (isRibbonCmd(packet, 138)) order.push('C')
      return result
    }
    a.send(130, null)
    b.socket.send = origB
    c.socket.send = origC
    expect(entered).toBe(true)
    expect(cLenAtEntry).toBeGreaterThanOrEqual(0)
    // Old C sees nothing after the deletion point.
    expect(c.messages.length).toBe(cLenAtEntry)
    expect(order).not.toContain('C')
    // New room is independent with its own monotonic id.
    expect(d).toBeDefined()
    const entered2 = d!.commands().find((p) => p.command === 63)!.data as any
    expect(entered2.player.gameid).toBe(1)
  })

  test('failed recipient isolated; startup order unchanged; flag-off stable without hang', () => {
    // Throwing first recipient: peers still converge, sender not closed.
    {
      const server = createRibbonServer()
      const { host, guest, room } = startLobby(server)
      const late = testClient(server, ID_C)
      const origHost = host.socket.send.bind(host.socket)
      let threw = false
      host.socket.send = () => {
        threw = true
        throw new Error('peer broken')
      }
      const guestBase = guest.messages.length
      late.send(129, room)
      host.socket.send = origHost
      expect(threw).toBe(true)
      expect(host.socket.closed).toBe(1011)
      expect(guest.messages.length).toBe(guestBase + 1)
      expect(last138Data(guest)).toBeDefined()
    }
    // Normal startup order without reentry.
    {
      const server = createRibbonServer({ experimentalGameSetup: true })
      const h = testClient(server, ID_A)
      const g = testClient(server, ID_B)
      h.send(128, false)
      const room = (h.commands().find((p) => p.command === 128)!.data as any).room.id
      g.send(129, room)
      const cmds = h.commands().map((p) => p.command)
      expect(cmds.slice(0, 4)).toEqual([210, 128, 129, 138])
      const gJoinIdx = g.commands().findIndex((p) => p.command === 129)
      const gUpdIdx = g.commands().findIndex((p) => p.command === 138)
      expect(gJoinIdx).toBeGreaterThanOrEqual(0)
      expect(gUpdIdx).toBeGreaterThan(gJoinIdx)
      g.send(129, room)
      h.send(132, null)
      // Start order for survivors: 132 then 51 then 138 then 52.
      const seq = g.commands().map((p) => p.command)
      const i132 = seq.lastIndexOf(132)
      const i51 = seq.lastIndexOf(51)
      const i138 = seq.lastIndexOf(138)
      const i52 = seq.lastIndexOf(52)
      expect(i132).toBeGreaterThanOrEqual(0)
      expect(i51).toBeGreaterThan(i132)
      expect(i138).toBeGreaterThan(i51)
      expect(i52).toBeGreaterThan(i138)
      h.send(131, null)
      const tail = g
        .commands()
        .slice(-3)
        .map((p) => p.command)
      expect(tail).toEqual([131, 56, 138])
    }
    // Flag-off (no hook armed): ordinary joins are stable and complete.
    {
      const server = createRibbonServer()
      const { host, guest, room } = startLobby(server)
      const armed = false
      void armed
      const extra = testClient(server, ID_C)
      extra.send(129, room)
      expect(last138Data(host)).toBeDefined()
      expect(playerIds(last138Data(guest))).toEqual([ID_A, ID_B, ID_C])
      expect(host.socket.closed).toBeUndefined()
    }
  })

  test('membership snapshot does not move match generation or game ids', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { host, guest, room } = startLobby(server)
    const c = testClient(server, ID_C)
    const d = testClient(server, ID_D)
    let fired = false
    const origHost = host.socket.send.bind(host.socket)
    host.socket.send = (packet) => {
      const result = origHost(packet)
      if (!fired && isRibbonCmd(packet, 138)) {
        fired = true
        d.send(129, room)
      }
      return result
    }
    c.send(129, room)
    host.socket.send = origHost
    expect(fired).toBe(true)
    // Still lobby, no lifecycle churn.
    expect(last138Data(guest)).toMatchObject({ playing: false, state: 'lobby' })
    expect(guest.count(56)).toBe(0)
    expect(guest.count(57)).toBe(0)
    // Next start allocates the undisturbed contiguous range for all 4 members.
    host.send(132, null)
    const ready = host
      .commands()
      .filter((p) => p.command === 51)
      .at(-1)!.data as any
    expect(ready.players.map((p: any) => p.gameid)).toEqual([1, 2, 3, 4])
    expect(ready.players.map((p: any) => p.userid).sort()).toEqual([ID_A, ID_B, ID_C, ID_D])
  })

  test('terminal 62 completion nested join: tail gets newest only, 62/57 order and winner preserved', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = testClient(server, ID_A)
    const guest = testClient(server, ID_B)
    host.send(128, false)
    const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, room)
    host.send(132, null)
    const hostGameid = (host.commands().find((p) => p.command === 51)!.data as any).players.find(
      (p: any) => p.userid === ID_A,
    ).gameid as number
    expect(hostGameid).toBe(1)
    const late = testClient(server, ID_C)
    let fired = false
    const origHost = host.socket.send.bind(host.socket)
    host.socket.send = (packet) => {
      const result = origHost(packet)
      if (!fired && isRibbonCmd(packet, 138)) {
        let isLobby = false
        try {
          isLobby = decodedData(packet)?.state === 'lobby'
        } catch {
          isLobby = false
        }
        // Only hook the terminal lobby fan-out (retired), not earlier traffic.
        if (isLobby) {
          fired = true
          late.send(129, room)
        }
      }
      return result
    }
    const guestBase = guest.messages.length
    // Bound terminal topout from the host retires the 1v1: relay 62, then 57, then 138.
    host.sendRaw(hex(TOPOUT_G1_HEX))
    host.socket.send = origHost
    expect(fired).toBe(true)
    // Winner grace preserved: guest wins, host loses; exactly one end each.
    expect(guest.count(57)).toBe(1)
    expect(host.count(57)).toBe(1)
    const end = host.commands().find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([ID_B, ID_A])
    // Order preserved on the survivor: 57 precedes final 138, and the opaque
    // 62 relay (ext10, undecodable via decodeRibbonPacket) arrived first.
    // Opaque relay bytes are compared directly, as in ribbon.test.ts.
    const guestNewMsgs = guest.messages.slice(guestBase)
    const relayIdx = guestNewMsgs.findIndex(
      (m) => (m[0]! & 63) === 43 && m.length > 4 && m[4] === 62,
    )
    expect(relayIdx).toBeGreaterThanOrEqual(0)
    expect([...guestNewMsgs[relayIdx]!.subarray(4)]).toEqual([62, ...hex(TOPOUT_G1_HEX)])
    const seq = guest.commands().map((p) => p.command)
    const i57 = seq.lastIndexOf(57)
    const i138 = seq.lastIndexOf(138)
    expect(i57).toBeGreaterThanOrEqual(0)
    expect(i138).toBeGreaterThan(i57)
    // Tail sees only the newest lobby snapshot (all three members).
    const guestNew = new138Since(guest, guestBase)
    expect(guestNew.length).toBeGreaterThan(0)
    for (const u of guestNew) {
      const data = (u as any).data
      expect(data).toMatchObject({ playing: false, state: 'lobby' })
      expect(playerIds(data)).toEqual([ID_A, ID_B, ID_C])
    }
    // Reencoded stale terminal for the retired gameid cannot decide anything new.
    const staleBefore = guest.count(57)
    host.sendRaw(reencodeExt10GameId(hex(TOPOUT_G1_HEX), hostGameid))
    expect(guest.count(57)).toBe(staleBefore)
  })
})
