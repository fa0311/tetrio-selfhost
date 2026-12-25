import { describe, expect, test } from 'bun:test'
import { RIVAL_BOT_USERID } from '@tetrio-selfhost/compatible-api/qp-rival'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'
import { detectReplayEndReason } from '@tetrio-selfhost/compatible-api/replay-end'

const ID_A = '000000000000000000000001'
const ID_B = '000000000000000000000002'
const ID_C = '000000000000000000000003'

// Captured synthetic ext10 bodies (gameid 1). Other IDs via reencode.
const TOPOUT_G1_HEX = 'c70e0a0008000091c7060d50000020abcd'
const FORFEIT_G1_HEX = 'c70e0a0008000091c7060d50000080abcd'
const GARBAGESMASH_G1_HEX = 'c70e0a0008000091c7060d50000030abcd'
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
  // Plain raw send: exact bytes, no auto-remap, so stale fixtures stay stale.
  const sendRaw = (body: Uint8Array, cmd = 62) => {
    const n = ++id
    server.websocket.message(socket, new Uint8Array([0xab, n >>> 16, n >>> 8, n, cmd, ...body]))
  }
  const sendRawCmd = (body: Uint8Array, cmd: number) => sendRaw(body, cmd)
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
    sendRawCmd,
    commands: () =>
      messages
        .filter((x) => (x[0]! & 63) === 43)
        .map(safeDecode)
        .filter((p) => p !== undefined),
  }
}

function joinQP(server: ReturnType<typeof createRibbonServer>, tokenA = ID_A, tokenB = ID_B) {
  const a = client(server, tokenA)
  const b = client(server, tokenB)
  a.send(129, 'X-QP')
  b.send(129, 'X-QP')
  return { a, b }
}

function qpHuman63(peer: ReturnType<typeof client>) {
  return peer
    .commands()
    .filter((p) => p.command === 63 && (p.data as any).player.userid !== RIVAL_BOT_USERID)
    .at(-1)!.data as any
}

function qpId(peer: ReturnType<typeof client>): number {
  return qpHuman63(peer).player.gameid
}

function qpOptionsId(peer: ReturnType<typeof client>): number {
  return qpHuman63(peer).player.options.gameid
}

describe('QP monotonic tower IDs (quickplay-match-id)', () => {
  test('two starts allocate 1 then 3 with identical ready/options IDs', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP(server)
    a.send(48, { mods: [], tutorial: true })
    expect(qpId(a)).toBe(1)
    expect(qpOptionsId(a)).toBe(1)
    // The rival takes gameid 2 on the same start.
    const rivalEntered = a
      .commands()
      .filter((p) => p.command === 63)
      .at(-1)!.data as any
    expect(rivalEntered.player.gameid).toBe(2)
    expect(rivalEntered.player.userid).toBe(RIVAL_BOT_USERID)
    expect(a.commands().some((p) => p.command === 51 || p.command === 52)).toBe(false)
    // Second START rejected while playing.
    b.send(48, { mods: [], tutorial: true })
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    // Retire via bound topout (relayed, no 57), then restart allocates 3.
    const top1 = hex(TOPOUT_G1_HEX)
    expect(detectReplayEndReason(top1)).toBe('topout')
    a.sendRaw(top1)
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    a.send(48, { mods: [], tutorial: true })
    expect(qpId(a)).toBe(3)
    expect(qpOptionsId(a)).toBe(3)
    expect(a.commands().some((p) => p.command === 51 || p.command === 52)).toBe(false)
  })

  test.each([
    ['topout', TOPOUT_G1_HEX],
    ['forfeit', FORFEIT_G1_HEX],
    ['garbagesmash', GARBAGESMASH_G1_HEX],
  ] as const)(
    'stale %s (id 1) cannot kill second tower session; fresh bound terminal retires it',
    (reason, firstHex) => {
      const server = createRibbonServer({ experimentalGameSetup: true })
      const { a, b } = joinQP(server)
      a.send(48, { mods: [], tutorial: true })
      expect(qpId(a)).toBe(1)
      const firstBody = hex(firstHex)
      expect(detectReplayEndReason(firstBody)).toBe(reason)
      a.sendRaw(firstBody)
      // Terminal relays to the peer, then the lobby update; no 57 anywhere.
      expect(a.commands().some((p) => p.command === 57)).toBe(false)
      expect(b.commands().some((p) => p.command === 57)).toBe(false)
      a.send(48, { mods: [], tutorial: true })
      expect(qpId(a)).toBe(3)
      // Stale previous ext10 (id 1) fails without relaying or retiring the new tower session.
      const bBase = b.messages.length
      a.sendRaw(firstBody)
      expect(a.commands().at(-1)?.data).toMatchObject({
        error: 'Replay game ID does not match player',
      })
      expect(b.messages.length).toBe(bBase)
      // Still playing: second START rejected, no lobby update leaked.
      a.send(48, { mods: [], tutorial: true })
      expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
      // Fresh bound terminal (id 3) relays once, then retires without 57.
      const fresh = reencodeExt10GameId(firstBody, 3)
      expect(detectReplayEndReason(fresh)).toBe(detectReplayEndReason(firstBody))
      const peerBefore = b.messages.length
      a.sendRaw(fresh)
      const peerNew = b.messages.slice(peerBefore)
      expect([...peerNew[0]!.subarray(4)]).toEqual([62, ...fresh])
      expect(decodeRibbonPacket(peerNew[1]!)).toMatchObject({
        command: 138,
        data: { id: 'X-QP', playing: false, state: 'lobby' },
      })
      expect(a.commands().some((p) => p.command === 57)).toBe(false)
      expect(b.commands().some((p) => p.command === 57)).toBe(false)
      // Restart after fresh retire allocates 5.
      a.send(48, { mods: [], tutorial: true })
      expect(qpId(a)).toBe(5)
    },
  )

  test('stale 65/67 old IDs fail without relay; fresh bound IDs relay', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP(server)
    a.send(48, { mods: [], tutorial: true })
    a.sendRaw(hex(TOPOUT_G1_HEX))
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    a.send(48, { mods: [], tutorial: true })
    expect(qpId(a)).toBe(3)
    // Stale 65/67 with old id 1 fail, peer sees nothing new.
    for (const cmd of [65, 67]) {
      const beforeB = b.messages.length
      const body = cmd === 65 ? { gameid: 1, data: null } : { gameid: 1, data: null }
      a.send(cmd, body)
      expect(a.commands().at(-1)?.data).toMatchObject({
        error: 'Replay game ID does not match player',
      })
      expect(b.messages.length).toBe(beforeB)
    }
    // Fresh bound envelopes relay room-scoped only.
    const outsider = client(server, ID_C)
    const outBefore = outsider.messages.length
    const bBefore = b.messages.length
    a.send(65, { gameid: 3, data: null })
    expect(b.commands().at(-1)).toMatchObject({ command: 65 })
    expect(outsider.messages.length).toBe(outBefore)
    a.send(67, { gameid: 3, data: { x: 1 } })
    expect(b.messages.length).toBe(bBefore + 2)
    // Relaying state/end frames invents no result.
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
  })

  test('aborted IDs are never reused (abort, leave, forfeit, spectator)', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP(server)
    a.send(48, { mods: [], tutorial: true })
    expect(qpId(a)).toBe(1)
    a.send(131, null) // abort burns 1 and 2
    b.send(48, { mods: [], tutorial: false })
    expect(qpId(b)).toBe(3)
    b.send(130, null) // leave retires, burns 3 and 4
    a.send(48, { mods: [], tutorial: true })
    expect(qpId(a)).toBe(5)
    a.send(50, null) // explicit forfeit retires, burns 5 and 6
    b.send(129, 'X-QP')
    b.send(48, { mods: [], tutorial: true })
    expect(qpId(b)).toBe(7)
    b.send(145, 'spectator') // spectator switch retires, burns 7 and 8
    const c = client(server, ID_C)
    c.send(129, 'X-QP')
    c.send(48, { mods: [], tutorial: true })
    expect(qpId(c)).toBe(9)
  })

  test('shared QP room with multiple anonymous users allocates monotonically', () => {
    const server = createRibbonServer({
      experimentalGameSetup: true,
      authenticate: (token: string) =>
        token ? { id: token, username: token, role: 'anon' } : null,
    })
    const a = client(server, ID_A)
    const b = client(server, ID_B)
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    a.send(48, { mods: [], tutorial: true })
    expect(qpId(a)).toBe(1)
    b.send(48, { mods: [], tutorial: true })
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    a.sendRaw(hex(TOPOUT_G1_HEX))
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    b.send(48, { mods: [], tutorial: true })
    expect(qpId(b)).toBe(3)
    expect(qpOptionsId(b)).toBe(3)
    expect(b.commands().some((p) => p.command === 57)).toBe(false)
  })

  test('QP IDs do not bleed into custom rooms and vice versa', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const customHost = client(server, ID_A)
    customHost.send(128, false)
    customHost.send(132, null)
    const customFirst = (
      customHost.commands().find((p) => p.command === 51)!.data as any
    ).players.map((p: any) => p.gameid)
    expect(customFirst).toEqual([1])
    // QP starts in its own room at 1, independent of the custom counter.
    const { a } = joinQP(server, ID_B, ID_C)
    a.send(48, { mods: [], tutorial: true })
    expect(qpId(a)).toBe(1)
    a.sendRaw(hex(TOPOUT_G1_HEX))
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    a.send(48, { mods: [], tutorial: true })
    expect(qpId(a)).toBe(3)
    // Custom rematch continues its own sequence, unaffected by QP burns.
    customHost.send(131, null)
    customHost.send(132, null)
    const customSecond = (
      customHost
        .commands()
        .filter((p) => p.command === 51)
        .at(-1)!.data as any
    ).players.map((p: any) => p.gameid)
    expect(customSecond).toEqual([2])
  })

  test('QP room deletion and recreation resets the sequence', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP(server)
    a.send(48, { mods: [], tutorial: true })
    expect(qpId(a)).toBe(1)
    a.sendRaw(hex(TOPOUT_G1_HEX))
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    a.send(48, { mods: [], tutorial: true })
    expect(qpId(a)).toBe(3)
    // Empty the room: both transports leave, deleting the live room object.
    a.send(130, null)
    b.send(130, null)
    expect(server.publicRooms()).toEqual([])
    const c = client(server, ID_C)
    c.send(129, 'X-QP')
    c.send(48, { mods: [], tutorial: true })
    // Fresh live room object restarts at 1 (documented, no cross-room guarantee).
    expect(qpId(c)).toBe(1)
    expect(qpOptionsId(c)).toBe(1)
  })

  test('reentrant terminal delivery does not retire the new tower session', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, ID_A)
    const observer = client(server, ID_B)
    a.send(129, 'X-QP')
    observer.send(129, 'X-QP')
    a.send(48, { mods: [], tutorial: true })
    expect(qpId(a)).toBe(1)
    // During a's terminal relay fanout, the observer starts the next tower (ids 3 and 4).
    const original = observer.socket.send.bind(observer.socket)
    let started = false
    let afterStart = 0
    observer.socket.send = (packet) => {
      const result = original(packet)
      if (!started && packet[4] === 62) {
        started = true
        observer.send(48, { mods: [], tutorial: false })
        afterStart = observer.messages.length
      }
      return result
    }
    a.sendRaw(hex(TOPOUT_G1_HEX))
    observer.socket.send = original
    expect(started).toBe(true)
    expect(qpId(observer)).toBe(3)
    // Old trailing 138/57 must not leak after the new start; new session stays active.
    expect(
      observer.messages.slice(afterStart).filter((m) => m[4] === 138 || m[4] === 57),
    ).toHaveLength(0)
    observer.send(48, { mods: [], tutorial: true })
    expect(observer.commands().at(-1)?.data).toMatchObject({ error: 'Match already started' })
    // Fresh bound topout (id 3) relays and retires the new session without 57.
    const fresh = reencodeExt10GameId(hex(TOPOUT_G1_HEX), 3)
    observer.sendRaw(fresh)
    expect(observer.commands().some((p) => p.command === 57)).toBe(false)
    observer.send(48, { mods: [], tutorial: true })
    expect(qpId(observer)).toBe(5)
  })

  test('QP never fabricates authoritative scoring/tower/57', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const { a, b } = joinQP(server)
    a.send(48, { mods: [], tutorial: true })
    const entered = a
      .commands()
      .filter((p) => p.command === 63 && (p.data as any).player.userid !== RIVAL_BOT_USERID)
      .at(-1)!.data as any
    // Local tower options: client fallback values only, no authoritative rules.
    expect(entered.player.options).toMatchObject({
      zenith: true,
      zenith_mods: [],
      song: 'none',
      spinbonuses: 'all-mini+',
      kickset: 'SRS+',
      allow180: true,
      display_username: true,
      mission_type: 'mission_versus',
    })
    // Rival enter carries the same shape under the bot identity.
    const rivalEntered = a
      .commands()
      .filter((p) => p.command === 63)
      .at(-1)!.data as any
    expect(rivalEntered.player.userid).toBe(RIVAL_BOT_USERID)
    expect(rivalEntered.player.options.zenith).toBe(true)
    // Live frames relay to members; no result is invented at any point.
    a.send(62, { frame: 1 })
    expect(b.commands().at(-1)).toMatchObject({ command: 62, data: { frame: 1 } })
    a.send(65, { gameid: 1, data: null })
    expect(b.commands().at(-1)).toMatchObject({ command: 65 })
    a.sendRaw(hex(TOPOUT_G1_HEX))
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    a.sendRaw(hex(FORFEIT_G1_HEX))
    // Even after retire, no 57 was ever emitted to either member.
    expect(a.commands().some((p) => p.command === 57)).toBe(false)
    expect(b.commands().some((p) => p.command === 57)).toBe(false)
  })

  test('QP respects flags: off stays fail-closed, custom 48 unsupported', () => {
    const off = createRibbonServer()
    const guest = client(off, ID_A)
    guest.send(129, 'X-QP')
    expect(guest.commands().at(-1)?.data).toMatchObject({ error: 'Room not found or full' })
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, ID_A)
    host.send(128, false)
    host.send(48, { mods: [], tutorial: true })
    expect(host.commands().at(-1)?.data).toMatchObject({ error: 'Unsupported command' })
  })

  test('QP ID exhaustion fails closed before mutating playing/match/send', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, ID_A)
    const b = client(server, ID_B)
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    a.send(48, { mods: [], tutorial: true })
    expect(qpId(a)).toBe(1)
    // Burn the remaining 8190 IDs via abort/start in this live room only.
    // O(1) tail checks avoid quadratic rescans; ~8191 cheap mock starts.
    let exhausted = false
    for (let i = 0; i < 8195; i++) {
      a.send(131, null)
      const baseLen = a.messages.length
      a.send(48, { mods: [], tutorial: true })
      const tail: { command?: number; data?: unknown }[] = []
      for (const m of a.messages.slice(baseLen)) {
        if ((m[0]! & 63) !== 43) continue
        try {
          tail.push(decodeRibbonPacket(m) as { command?: number; data?: unknown })
        } catch {
          // Opaque relay bodies never appear on these control paths.
        }
      }
      const failed = tail.find((p) => p.command === 48 && (p.data as any)?.success === false)
      if (failed) {
        expect((failed.data as any)?.error).toMatch(/exhausted/)
        expect(tail.some((p) => p.command === 63)).toBe(false)
        expect(tail.some((p) => p.command === 51)).toBe(false)
        expect(tail.some((p) => p.command === 52)).toBe(false)
        exhausted = true
        break
      }
    }
    expect(exhausted).toBe(true)
    const lobby = a
      .commands()
      .filter((p) => p.command === 138)
      .at(-1)!.data as any
    expect(lobby).toMatchObject({ playing: false, state: 'lobby' })
  }, 30000)
})

test('shared Quick Play reports live altitude, relays attacks and lets late viewers watch survivors', async () => {
  const server = createRibbonServer({
    experimentalGameSetup: true,
    sharedQuickPlay: true,
    qpRivalDelayScale: 0.01,
  })
  const { a, b } = joinQP(server)
  a.send(48, { mods: [], tutorial: false })
  // START is per player: b stays in the lobby until it enters the live round.
  expect(qpHuman63(b).player.userid).toBe(ID_A)
  b.send(48, { mods: [], tutorial: false })
  expect(qpId(b)).toBe(3)
  const live = hex('c7050a0008000090')
  a.sendRaw(live)
  b.sendRaw(reencodeExt10GameId(live, 3))
  const attack = ['dsh-attack-v1', 3, 4, 1, 0, 4, 35, 60]
  a.send(58, attack)
  expect(b.commands().filter((p) => p.command === 64)).toHaveLength(2)
  a.send(58, attack)
  expect(b.commands().filter((p) => p.command === 64)).toHaveLength(2)

  const spectator = client(server, ID_C)
  spectator.send(129, 'X-QP')
  spectator.send(53, null)
  expect(spectator.commands().filter((p) => p.command === 63)).toHaveLength(3)
  expect(
    spectator.messages.some(
      (bytes) => bytes[4] === 62 && Buffer.from(bytes.subarray(5)).equals(live),
    ),
  ).toBe(true)
  spectator.send(70, 3)
  spectator.send(68, 3)
  expect(spectator.commands().at(-1)).toMatchObject({
    command: 65,
    data: { gameid: 3, data: 'early' },
  })

  a.send(58, ['dsh-zenith-altitude-v1', 1, 9.6])
  b.send(58, ['dsh-zenith-altitude-v1', 3, 23.4])
  a.send(58, ['dsh-zenith-altitude-v1', 3, 99])
  const board = () =>
    spectator
      .commands()
      .filter((p) => p.command === 61)
      .at(-1)?.data
  await Bun.sleep(100)
  expect(board()).toMatchObject({
    sb: expect.arrayContaining([
      expect.objectContaining({ gameid: 1, stats: expect.objectContaining({ altitude: 9.6 }) }),
      expect.objectContaining({ gameid: 3, stats: expect.objectContaining({ altitude: 23.4 }) }),
    ]),
  })

  a.sendRaw(hex(TOPOUT_G1_HEX))
  b.send(58, ['dsh-attack-v1', 1, 4, 1, 0, 4, 35, 60])
  expect(a.commands().filter((p) => p.command === 64)).toHaveLength(1)
  await Bun.sleep(100)
  expect(board()).toMatchObject({
    sb: expect.arrayContaining([
      expect.objectContaining({ gameid: 3, stats: expect.objectContaining({ altitude: 23.4 }) }),
    ]),
  })
  expect(board()).not.toMatchObject({
    sb: expect.arrayContaining([expect.objectContaining({ gameid: 1 })]),
  })
  a.send(68, 3)
  expect(a.commands().at(-1)).toMatchObject({ command: 65, data: { gameid: 3, data: 'early' } })
  b.send(50, null)
  expect(board()).toEqual({ sb: [] })
})

describe('shared Quick Play entry during a live round', () => {
  const shared = () =>
    createRibbonServer({
      experimentalGameSetup: true,
      experimentalZenithStandardMods: true,
      sharedQuickPlay: true,
      qpRivalDelayScale: 0,
    })
  const start = { mods: [], tutorial: false }
  const setups = (peer: ReturnType<typeof client>) =>
    peer
      .commands()
      .filter((p) => p.command === 63)
      .map((p) => (p.data as any).player)
  const targets = (peer: ReturnType<typeof client>) =>
    peer
      .commands()
      .filter((p) => p.command === 64 && (p.data as any).iges?.[0]?.type === 'target')
      .map((p) => (p.data as any).iges[0].data.targets)
  const live = hex('c7050a0008000090')

  test('START only enters the sender and a later START joins the same tower', () => {
    const server = shared()
    const { a, b } = joinQP(server)
    a.send(48, start)
    expect(setups(a).map((player) => player.userid)).toEqual([ID_A, RIVAL_BOT_USERID])
    // The lobby member watches both boards without being started.
    expect(setups(b).map((player) => player.userid)).toEqual([ID_A, RIVAL_BOT_USERID])

    b.send(48, { mods: ['nohold'], tutorial: false })
    expect(b.commands().some((p) => (p.data as any)?.error)).toBe(false)
    const entered = setups(b).at(-1)
    expect(entered).toMatchObject({ userid: ID_B, gameid: 3 })
    expect(entered.options.seed).toBe(setups(a)[0].options.seed)
    // Boards the client already spectates are not attached a second time.
    expect(setups(b)).toHaveLength(3)
    expect(setups(a).at(-1)).toMatchObject({ userid: ID_B, gameid: 3 })
    // Mods belong to the player, not to the round.
    expect(entered.options.zenith_mods).toEqual(['nohold'])
    expect(setups(a)[0].options.zenith_mods ?? []).toEqual([])

    b.send(48, start)
    expect(b.commands().at(-1)).toMatchObject({
      command: 48,
      data: { success: false, error: 'Match already started' },
    })
  })

  test('a member who never subscribed gets the live boards behind its own', () => {
    const server = shared()
    const a = client(server, ID_A)
    a.send(129, 'X-QP')
    a.send(48, start)
    a.sendRaw(live)
    const b = client(server, ID_B)
    b.send(129, 'X-QP')
    b.send(48, start)
    expect(setups(b).map((player) => player.userid)).toEqual([ID_B, ID_A, RIVAL_BOT_USERID])
    expect(
      b.messages.some((bytes) => bytes[4] === 62 && Buffer.from(bytes.subarray(5)).equals(live)),
    ).toBe(true)
  })

  test('an eliminated player re-enters while the others keep playing', () => {
    const server = shared()
    const { a, b } = joinQP(server)
    a.send(48, start)
    b.send(48, start)
    a.sendRaw(hex(TOPOUT_G1_HEX))
    a.send(48, start)
    expect(qpId(a)).toBe(4)
    expect(setups(b).at(-1)).toMatchObject({ userid: ID_A, gameid: 4 })
    // The retired game ID no longer relays; the new one does.
    a.sendRaw(live)
    expect(a.commands().at(-1)).toMatchObject({ command: 62, data: { success: false } })
    const fresh = reencodeExt10GameId(live, 4)
    a.sendRaw(fresh)
    expect(
      b.messages.some((bytes) => bytes[4] === 62 && Buffer.from(bytes.subarray(5)).equals(fresh)),
    ).toBe(true)
    // The round outlives its starter and ends with the last player.
    b.send(50, null)
    a.send(50, null)
    a.send(48, start)
    expect(setups(a).at(-1)).toMatchObject({ userid: RIVAL_BOT_USERID })
    expect(setups(a).at(-2)).toMatchObject({ userid: ID_A, gameid: 5 })
  })

  test('attack targets follow the roster', () => {
    const server = shared()
    const { a, b } = joinQP(server)
    const c = client(server, ID_C)
    c.send(129, 'X-QP')
    a.send(48, start)
    a.sendRaw(live)
    // Alone with the virtual rival there is nobody to target yet.
    expect(targets(a)).toEqual([])

    b.send(48, start)
    a.sendRaw(live)
    b.sendRaw(reencodeExt10GameId(live, 3))
    expect(targets(a)).toEqual([[3]])
    expect(targets(b)).toEqual([[1]])

    c.send(48, start)
    expect(targets(a).at(-1)).toEqual([3, 4])
    expect(targets(b).at(-1)).toEqual([1, 4])
    c.sendRaw(reencodeExt10GameId(live, 4))
    expect(targets(c)).toEqual([[1, 3]])

    c.send(58, ['dsh-attack-v1', 1, 4, 1, 0, 4, 35, 60])
    expect(
      a.commands().filter((p) => p.command === 64 && (p.data as any).iges?.[0]?.type !== 'target'),
    ).toHaveLength(1)

    b.sendRaw(reencodeExt10GameId(hex(TOPOUT_G1_HEX), 3))
    expect(targets(a).at(-1)).toEqual([4])
    expect(targets(c).at(-1)).toEqual([1])
  })
})
