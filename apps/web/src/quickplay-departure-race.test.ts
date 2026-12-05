import { describe, expect, test } from 'bun:test'
import { RIVAL_BOT_USERID } from '@tetrio-selfhost/compatible-api/qp-rival'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'

const ID_A = '000000000000000000000001'
const ID_B = '000000000000000000000002'
const ID_C = '000000000000000000000003'
const ID_OUT = '000000000000000000000004'
const ID_D = '000000000000000000000005'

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
  const sendRaw62 = (body: Uint8Array) => {
    const n = ++id
    server.websocket.message(socket, new Uint8Array([0xab, n >>> 16, n >>> 8, n, 62, ...body]))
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
    sendRaw62,
    commands: () =>
      messages
        .filter((x) => (x[0]! & 63) === 43)
        .map(safeDecode)
        .filter((p) => p !== undefined),
  }
}

type Peer = ReturnType<typeof testClient>

/**
 * Safe Ribbon command identification.
 * Meaning: raw `packet[4]` is only valid for code-43 frames; other codes
 * (hello/session 7, ping 9) have different layouts. So first check the
 * 6-bit code, then `decodeRibbonPacket`, then compare `command`.
 * This avoids misclassifying non-43 packets as 138/63/67.
 */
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

function joinQP3(server: ReturnType<typeof createRibbonServer>) {
  const a = testClient(server, ID_A)
  const b = testClient(server, ID_B)
  const c = testClient(server, ID_C)
  a.send(129, 'X-QP')
  b.send(129, 'X-QP')
  c.send(129, 'X-QP')
  return { a, b, c }
}

function qpGameId(peer: Peer): number | undefined {
  const found = peer
    .commands()
    .filter((p) => p.command === 63 && (p.data as any).player.userid !== RIVAL_BOT_USERID)
    .at(-1)
  if (!found) return undefined
  return (found.data as any).player.gameid
}

function countCmd(peer: Peer, cmd: number): number {
  return peer.commands().filter((p) => p.command === cmd).length
}

function last138Data(peer: Peer): any {
  const found = peer
    .commands()
    .filter((p) => p.command === 138)
    .at(-1)
  return found ? (found.data as any) : undefined
}

function new138Since(peer: Peer, fromLen: number) {
  const out: any[] = []
  for (const m of peer.messages.slice(fromLen)) {
    if (!isRibbonCmd(m, 138)) continue
    try {
      out.push(decodeRibbonPacket(m))
    } catch {
      // ignore
    }
  }
  return out
}

describe('QP departure synchronous restart race (X-QP retire)', () => {
  test('transport close retires and old 138 fanout stops before C', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const outsider = testClient(server, ID_OUT)
    outsider.send(128, false)
    const outBase = outsider.messages.length
    const { a, b, c } = joinQP3(server)
    a.send(48, { mods: [], tutorial: false })
    expect(qpGameId(a)).toBe(1)
    expect(qpGameId(b)).toBeUndefined()
    expect(countCmd(c, 63)).toBe(0)
    // Pre-condition proof: C was already a room member before the departure.
    // Meaning: the last pre-departure 138 lobby snapshot lists A,B,C.
    const pre = last138Data(b)
    expect(pre).toMatchObject({ id: 'X-QP' })
    expect(pre.players.map((p: any) => p.id).sort()).toEqual([ID_A, ID_B, ID_C, RIVAL_BOT_USERID])
    // No synthetic 67 was in flight before the race.
    for (const p of [a, b, c]) expect(countCmd(p, 67)).toBe(0)

    const order: string[] = []
    const origB = b.socket.send.bind(b.socket)
    const origC = c.socket.send.bind(c.socket)
    let restarted = false
    let cLenAtRestart = -1
    let bPayloadAtRestart: any
    b.socket.send = (packet) => {
      const is138 = isRibbonCmd(packet, 138)
      const result = origB(packet)
      if (!restarted && is138) {
        // Assert meaning: the triggering packet is the old retiring lobby,
        // not a playing snapshot and not a synthetic 67. Decode proves it.
        bPayloadAtRestart = decodedData(packet)
        expect(bPayloadAtRestart).toMatchObject({
          id: 'X-QP',
          playing: false,
          state: 'lobby',
        })
        order.push('B')
        restarted = true
        cLenAtRestart = c.messages.length
        // Synchronous re-entry: B starts the next practice while old fanout is on the stack.
        b.send(48, { mods: [], tutorial: false })
      } else if (is138) {
        order.push('B-late')
      }
      return result
    }
    c.socket.send = (packet: Uint8Array) => {
      const result = origC(packet)
      if (isRibbonCmd(packet, 138)) order.push('C')
      return result
    }

    server.websocket.close(a.socket)

    b.socket.send = origB
    c.socket.send = origC

    expect(restarted).toBe(true)
    expect(bPayloadAtRestart).toMatchObject({ id: 'X-QP', playing: false })
    // B restarted synchronously: unicast 63 goes to B only.
    expect(qpGameId(b)).toBe(3)
    expect(countCmd(c, 63)).toBe(0)
    expect(qpGameId(a)).toBe(1)
    for (const p of [b, c]) {
      expect(countCmd(p, 57)).toBe(0)
      expect(countCmd(p, 56)).toBe(0)
    }
    expect(countCmd(a, 57)).toBe(0)
    // Old fanout stopped: C saw no outdated lobby 138 after the restart point.
    // Meaning: C length captured synchronously inside B's callback is the
    // high-water mark; any unguarded continuation would append one more 138.
    expect(cLenAtRestart).toBeGreaterThanOrEqual(0)
    expect(c.messages.slice(cLenAtRestart).filter((m) => isRibbonCmd(m, 138))).toHaveLength(0)
    expect(order).toEqual(['B'])
    b.send(48, { mods: [], tutorial: false })
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    c.send(48, { mods: [], tutorial: false })
    expect(c.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    expect(outsider.messages.length).toBe(outBase)
    expect(outsider.commands().some((p) => p.command === 63)).toBe(false)
  })

  test('explicit room.leave (130) retires, preserves ack, and stops stale 138 to C', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const outsider = testClient(server, ID_OUT)
    outsider.send(128, false)
    const outBase = outsider.messages.length
    const { a, b, c } = joinQP3(server)
    a.send(48, { mods: [], tutorial: false })
    expect(qpGameId(a)).toBe(1)
    const pre = last138Data(b)
    expect(pre.players.map((p: any) => p.id).sort()).toEqual([ID_A, ID_B, ID_C, RIVAL_BOT_USERID])
    for (const p of [a, b, c]) expect(countCmd(p, 67)).toBe(0)

    const order: string[] = []
    const origB = b.socket.send.bind(b.socket)
    const origC = c.socket.send.bind(c.socket)
    let restarted = false
    let cLenAtRestart = -1
    let bPayloadAtRestart: any
    b.socket.send = (packet) => {
      const is138 = isRibbonCmd(packet, 138)
      const result = origB(packet)
      if (!restarted && is138) {
        bPayloadAtRestart = decodedData(packet)
        expect(bPayloadAtRestart).toMatchObject({ id: 'X-QP', playing: false, state: 'lobby' })
        order.push('B')
        restarted = true
        cLenAtRestart = c.messages.length
        b.send(48, { mods: [], tutorial: false })
      } else if (is138) {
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

    expect(restarted).toBe(true)
    expect(bPayloadAtRestart).toMatchObject({ id: 'X-QP', playing: false })
    expect(a.commands().at(-1)).toMatchObject({ command: 130, data: { success: true } })
    expect(a.socket.closed).toBeUndefined()
    expect(qpGameId(b)).toBe(3)
    expect(countCmd(c, 63)).toBe(0)
    for (const p of [a, b, c]) expect(countCmd(p, 57)).toBe(0)
    for (const p of [b, c]) expect(countCmd(p, 56)).toBe(0)
    expect(cLenAtRestart).toBeGreaterThanOrEqual(0)
    expect(c.messages.slice(cLenAtRestart).filter((m) => isRibbonCmd(m, 138))).toHaveLength(0)
    expect(order).toEqual(['B'])
    b.send(48, { mods: [], tutorial: false })
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    expect(outsider.messages.length).toBe(outBase)
  })

  test('bracket switch to spectator (145) retires without ack and stops stale 138 to C', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b, c } = joinQP3(server)
    a.send(48, { mods: [], tutorial: false })
    expect(qpGameId(a)).toBe(1)
    const pre = last138Data(b)
    expect(pre.players.map((p: any) => p.id).sort()).toEqual([ID_A, ID_B, ID_C, RIVAL_BOT_USERID])
    for (const p of [a, b, c]) expect(countCmd(p, 67)).toBe(0)

    const order: string[] = []
    const origA = a.socket.send.bind(a.socket)
    const origB = b.socket.send.bind(b.socket)
    const origC = c.socket.send.bind(c.socket)
    let restarted = false
    let cLenAtRestart = -1
    let bPayloadAtRestart: any
    a.socket.send = (packet) => {
      const result = origA(packet)
      if (isRibbonCmd(packet, 138)) order.push('A')
      return result
    }
    b.socket.send = (packet) => {
      const is138 = isRibbonCmd(packet, 138)
      const result = origB(packet)
      if (!restarted && is138) {
        bPayloadAtRestart = decodedData(packet)
        expect(bPayloadAtRestart).toMatchObject({ id: 'X-QP', playing: false, state: 'lobby' })
        order.push('B')
        restarted = true
        cLenAtRestart = c.messages.length
        b.send(48, { mods: [], tutorial: false })
      } else if (is138) {
        order.push('B-late')
      }
      return result
    }
    c.socket.send = (packet) => {
      const result = origC(packet)
      if (isRibbonCmd(packet, 138)) order.push('C')
      return result
    }

    a.send(145, 'spectator')

    a.socket.send = origA
    b.socket.send = origB
    c.socket.send = origC

    expect(restarted).toBe(true)
    expect(bPayloadAtRestart).toMatchObject({ id: 'X-QP', playing: false })
    expect(a.commands().at(-1)?.command).toBe(138)
    expect(a.commands().some((p) => p.command === 145)).toBe(false)
    expect(qpGameId(b)).toBe(3)
    expect(countCmd(c, 63)).toBe(0)
    expect(countCmd(a, 63)).toBe(2)
    expect(qpGameId(a)).toBe(1)
    for (const p of [a, b, c]) {
      expect(countCmd(p, 57)).toBe(0)
      expect(countCmd(p, 56)).toBe(0)
    }
    expect(cLenAtRestart).toBeGreaterThanOrEqual(0)
    expect(c.messages.slice(cLenAtRestart).filter((m) => isRibbonCmd(m, 138))).toHaveLength(0)
    expect(order).toEqual(['A', 'B'])
    b.send(48, { mods: [], tutorial: false })
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    a.send(48, { mods: [], tutorial: false })
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
  })

  test('mid-fanout deletion and same-id replacement: old C gets no stale, new room id1', () => {
    // Meaning: guardedUpdate must also stop when the old room object is
    // deleted/replaced mid-fanout, not only on synchronous restart.
    // Old room: A(active id1)+B+C. Trigger A leave(130). During B's first
    // old-lobby 138, synchronously close C then B (old room deleted), then
    // D creates same-id X-QP and starts. Old C must see no post-deletion
    // 138; new room allocates id1 independently; nothing is sent to old C.
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b, c } = joinQP3(server)
    a.send(48, { mods: [], tutorial: false })
    expect(qpGameId(a)).toBe(1)
    const pre = last138Data(b)
    expect(pre.players.map((p: any) => p.id).sort()).toEqual([ID_A, ID_B, ID_C, RIVAL_BOT_USERID])
    for (const p of [a, b, c]) expect(countCmd(p, 67)).toBe(0)

    const order: string[] = []
    const origB = b.socket.send.bind(b.socket)
    const origC = c.socket.send.bind(c.socket)
    let entered = false
    let bPayload: any
    let cLenAtEntry = -1
    const oldCLenBefore = c.messages.length
    void oldCLenBefore
    let d: Peer | undefined
    b.socket.send = (packet) => {
      const is138 = isRibbonCmd(packet, 138)
      const result = origB(packet)
      if (!entered && is138) {
        entered = true
        bPayload = decodedData(packet)
        // Triggering packet is the old retiring lobby, not playing state.
        expect(bPayload).toMatchObject({ id: 'X-QP', playing: false, state: 'lobby' })
        order.push('B-outer')
        cLenAtEntry = c.messages.length
        // Synchronously delete the old room while its fanout is on the stack.
        // C leaves first (non-active): inner update goes to [B] only (nested
        // 138, guarded by `entered` so no recursion). Then B leaves: members
        // empty => old room object deleted, no broadcast.
        server.websocket.close(c.socket)
        server.websocket.close(b.socket)
        // Same-id replacement on a fresh live room object.
        d = testClient(server, ID_D)
        d.send(129, 'X-QP')
        d.send(48, { mods: [], tutorial: false })
      } else if (is138) {
        // Nested inner update from close(C): proves close synchronously
        // changes membership and re-enters B. Not a stale leak.
        order.push('B-inner')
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
    expect(bPayload).toMatchObject({ id: 'X-QP', playing: false })
    expect(a.commands().at(-1)).toMatchObject({ command: 130, data: { success: true } })
    // Old C: nothing sent after the entry point (outer stale blocked by
    // deletion guard `rooms.get!==oldRoom`, inner update excluded C).
    expect(cLenAtEntry).toBeGreaterThanOrEqual(0)
    expect(c.messages.length).toBe(cLenAtEntry)
    expect(c.messages.slice(cLenAtEntry).filter((m) => isRibbonCmd(m, 138))).toHaveLength(0)
    expect(countCmd(c, 63)).toBe(0)
    // Old B got outer + nested inner 138, but never a 63 (D restarted, not B).
    expect(order).toContain('B-outer')
    expect(order).toContain('B-inner')
    expect(order.filter((x) => x === 'C')).toHaveLength(0)
    expect(countCmd(b, 63)).toBe(0)
    // New replacement room: only D, fresh id1 (no cross-room counter leak),
    // no 57/56 fabricated, and nothing leaked to old sockets.
    expect(d).toBeDefined()
    expect(qpGameId(d!)).toBe(1)
    expect(countCmd(d!, 57)).toBe(0)
    expect(countCmd(d!, 56)).toBe(0)
    expect(last138Data(d!)).toMatchObject({ id: 'X-QP' })
    const dPlayers = (last138Data(d!) as any).players.map((p: any) => p.id)
    expect(dPlayers).toEqual([ID_D, RIVAL_BOT_USERID])
    // Old sockets saw no new-room traffic.
    expect(c.messages.length).toBe(cLenAtEntry)
    for (const p of [a, b, c]) expect(countCmd(p, 57)).toBe(0)
    // Deletion is real: only the new single-member room exists; publicRooms still hides QP.
    expect(server.publicRooms()).toEqual([])
  })
})

describe('QP departure non-race behavior', () => {
  test('no restart: each departure delivers exactly one lobby update', () => {
    {
      const server = createRibbonServer({ experimentalGameSetup: true })
      const { a, b, c } = joinQP3(server)
      a.send(48, { mods: [], tutorial: false })
      const bBase = new138Since(b, 0).length
      const cBase = new138Since(c, 0).length
      a.send(130, null)
      expect(new138Since(b, 0).length).toBe(bBase + 1)
      expect(new138Since(c, 0).length).toBe(cBase + 1)
      expect(new138Since(b, 0).at(-1)!.data).toMatchObject({ playing: false, state: 'lobby' })
      expect(a.commands().at(-1)).toMatchObject({ command: 130, data: { success: true } })
      b.send(48, { mods: [], tutorial: false })
      expect(qpGameId(b)).toBe(3)
    }
    {
      const server = createRibbonServer({ experimentalGameSetup: true })
      const { a, b, c } = joinQP3(server)
      a.send(48, { mods: [], tutorial: false })
      const bBase = b.messages.length
      const cBase = c.messages.length
      server.websocket.close(a.socket)
      expect(b.messages.length).toBe(bBase + 1)
      expect(c.messages.length).toBe(cBase + 1)
      expect(b.commands().at(-1)?.command).toBe(138)
    }
    {
      const server = createRibbonServer({ experimentalGameSetup: true })
      const { a, b, c } = joinQP3(server)
      a.send(48, { mods: [], tutorial: false })
      const bBase = b.messages.length
      a.send(145, 'spectator')
      expect(b.messages.length).toBe(bBase + 1)
      expect(b.commands().at(-1)?.command).toBe(138)
      expect(a.commands().at(-1)?.command).toBe(138)
      void c
    }
  })

  test('spectator/non-active leave while active does not stop the match', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b, c } = joinQP3(server)
    a.send(48, { mods: [], tutorial: false })
    expect(qpGameId(a)).toBe(1)
    const bBase = b.messages.length
    c.send(130, null)
    expect(c.commands().at(-1)).toMatchObject({ command: 130, data: { success: true } })
    expect(b.messages.length).toBe(bBase + 1)
    a.send(48, { mods: [], tutorial: false })
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    b.send(48, { mods: [], tutorial: false })
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    b.send(145, 'spectator')
    expect(b.commands().at(-1)?.command).toBe(138)
    a.send(48, { mods: [], tutorial: false })
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    b.send(48, { mods: [], tutorial: false })
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    expect(countCmd(a, 57)).toBe(0)
    expect(countCmd(b, 57)).toBe(0)
  })

  test('invalid transitions leak no update and retire nothing', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP3(server)
    a.send(48, { mods: [], tutorial: false })
    const bBase = b.messages.length
    b.send(145, 'referee' as any)
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Invalid bracket' })
    expect(b.messages.length).toBe(bBase + 1)
    a.send(145, 'spectator')
    const c = testClient(server, ID_C)
    c.send(129, 'X-QP')
    const bBefore = b.messages.length
    b.send(145, 'bogus' as any)
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Invalid bracket' })
    expect(b.messages.length).toBe(bBefore + 1)
    const lone = testClient(server, '00000000000000000000000f')
    lone.send(130, null)
    expect(lone.commands().at(-1)?.data).toMatchObject({ error: 'Not in a room' })
    void a
  })

  test('monotonic 1->2 and stale id-1 envelopes stay rejected after guarded restart', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b, c } = joinQP3(server)
    a.send(48, { mods: [], tutorial: false })
    expect(qpGameId(a)).toBe(1)
    const origB = b.socket.send.bind(b.socket)
    let restarted = false
    b.socket.send = (packet) => {
      const is138 = isRibbonCmd(packet, 138)
      const result = origB(packet)
      if (!restarted && is138) {
        restarted = true
        b.send(48, { mods: [], tutorial: false })
      }
      return result
    }
    a.send(130, null)
    b.socket.send = origB
    expect(restarted).toBe(true)
    expect(qpGameId(b)).toBe(3)
    for (const cmd of [65, 67]) {
      const cBase = c.messages.length
      b.send(cmd, { gameid: 1, data: null })
      expect(b.commands().at(-1)?.data).toMatchObject({
        error: 'Replay game ID does not match player',
      })
      expect(c.messages.length).toBe(cBase)
    }
    const stale = Uint8Array.from(Buffer.from('c70e0a0008000091c7060d50000020abcd', 'hex'))
    const cBase2 = c.messages.length
    b.sendRaw62(stale)
    expect(b.commands().at(-1)?.data).toMatchObject({
      error: 'Replay game ID does not match player',
    })
    expect(c.messages.length).toBe(cBase2)
    c.send(62, { frame: 1 })
    expect(c.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    const cBefore = c.messages.length
    b.send(65, { gameid: 3, data: null })
    expect(c.messages.length).toBe(cBefore + 1)
    expect(c.commands().at(-1)).toMatchObject({ command: 65 })
    expect(countCmd(b, 57)).toBe(0)
    expect(countCmd(c, 57)).toBe(0)
  })

  test('room deletion sends nothing further', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const solo = testClient(server, ID_A)
    solo.send(129, 'X-QP')
    solo.send(130, null)
    expect(solo.commands().at(-1)).toMatchObject({ command: 130, data: { success: true } })
    const fresh = testClient(server, ID_B)
    fresh.send(129, 'X-QP')
    expect(fresh.commands().at(-1)?.command).toBe(138)
  })

  test('throwing first recipient closes 1011 but spares peers and sender', () => {
    // Meaning: send() catches socket.send throw, closes only the faulty
    // recipient with 1011, and the guarded fanout continues to later peers.
    // Mock close() only records the code (no synchronous member removal);
    // real member removal happens only via websocket.close().
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b, c } = joinQP3(server)
    a.send(48, { mods: [], tutorial: false })
    const origB = b.socket.send.bind(b.socket)
    const origBClose = b.socket.close.bind(b.socket)
    let bCloseCode: number | undefined
    b.socket.close = (code?: number, _reason?: string) => {
      bCloseCode = code
      return (origBClose as any)(code, _reason)
    }
    b.socket.send = (packet) => {
      if (isRibbonCmd(packet, 138)) throw new Error('peer broken')
      return origB(packet)
    }
    let senderClosed = false
    const origAClose = a.socket.close.bind(a.socket)
    a.socket.close = (...args: any[]) => {
      senderClosed = true
      return (origAClose as any)(...args)
    }
    const cBase = c.messages.length
    a.send(130, null)
    b.socket.send = origB
    // Faulty first recipient got 1011; sender never closed by peer failure.
    expect(bCloseCode).toBe(1011)
    expect(senderClosed).toBe(false)
    // Later peer C still got its single retiring lobby update.
    expect(c.messages.length).toBe(cBase + 1)
    expect(c.commands().at(-1)).toMatchObject({
      command: 138,
      data: { id: 'X-QP', playing: false },
    })
    expect(a.commands().at(-1)).toMatchObject({ command: 130, data: { success: true } })
    for (const p of [b, c]) expect(countCmd(p, 57)).toBe(0)
  })

  test('zero backpressure from first recipient spares peers and closes nobody', () => {
    // Meaning: numeric 0 return is backpressure (send() returns false) not an
    // exception, so nobody is closed, and the fanout continues to later peers.
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b, c } = joinQP3(server)
    a.send(48, { mods: [], tutorial: false })
    const origB = b.socket.send.bind(b.socket)
    b.socket.send = (packet) => {
      if (isRibbonCmd(packet, 138)) return 0
      return origB(packet)
    }
    const cBase = c.messages.length
    a.send(130, null)
    b.socket.send = origB
    // No close on either recipient or sender for 0 backpressure.
    expect(b.socket.closed).toBeUndefined()
    expect(c.socket.closed).toBeUndefined()
    expect(a.socket.closed).toBeUndefined()
    // Later peer C still got its retiring update; B got nothing recorded
    // (mock returned 0 without pushing). Sender ack preserved.
    expect(c.messages.length).toBe(cBase + 1)
    expect(c.commands().at(-1)).toMatchObject({
      command: 138,
      data: { id: 'X-QP', playing: false },
    })
    expect(a.commands().at(-1)).toMatchObject({ command: 130, data: { success: true } })
  })
})

describe('QP control: flags, custom abort, and listing', () => {
  test('default flag off stays fail-closed with no side effects', () => {
    const server = createRibbonServer()
    const guest = testClient(server, ID_A)
    guest.send(129, 'X-QP')
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Room not found or full' })
    const before = guest.messages.length
    guest.send(48, { mods: [], tutorial: false })
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Not in a room' })
    expect(guest.messages.length).toBe(before + 1) // only unicast fail, no broadcast
    expect(guest.socket.closed).toBeUndefined()
    expect(server.publicRooms()).toEqual([])
  })

  test('custom active departure still aborts with 56 then lobby 138', () => {
    // Control meaning: the QP guard must not change the pre-existing custom
    // abort path (abortUnreportedDeparture -> guarded 56 + 138).
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = testClient(server, ID_A)
    const guest = testClient(server, ID_B)
    host.send(128, true)
    const roomId = (host.commands().find((p) => p.command === 128)!.data as any).room.id
    guest.send(129, roomId)
    host.send(132, null)
    expect(
      host
        .commands()
        .filter((p) => p.command === 138)
        .at(-1)?.data,
    ).toMatchObject({
      state: 'ingame',
    })
    guest.send(130, null)
    expect(guest.commands().at(-1)).toMatchObject({ command: 130, data: { success: true } })
    const tail = host.commands().slice(-2)
    expect(tail[0]?.command).toBe(56)
    expect(tail[1]).toMatchObject({ command: 138, data: { playing: false, state: 'lobby' } })
    // Restart still works with monotonic IDs after abort.
    host.send(132, null)
    expect(
      host
        .commands()
        .filter((p) => p.command === 138)
        .at(-1)?.data,
    ).toMatchObject({
      state: 'ingame',
    })
  })

  test('publicRooms never lists QP alongside custom rooms', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const qa = testClient(server, ID_A)
    const qb = testClient(server, ID_B)
    qa.send(129, 'X-QP')
    qb.send(129, 'X-QP')
    expect(server.publicRooms()).toEqual([])
    const host = testClient(server, ID_OUT)
    host.send(128, true)
    const rooms = server.publicRooms()
    expect(rooms).toHaveLength(1)
    expect(rooms[0]!.id).not.toBe('X-QP')
    // QP activity does not leak into the custom listing.
    qa.send(48, { mods: [], tutorial: false })
    expect(server.publicRooms()).toHaveLength(1)
    expect(server.publicRooms()[0]!.id).not.toBe('X-QP')
  })
})
