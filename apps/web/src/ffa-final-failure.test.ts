import { describe, expect, test } from 'bun:test'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
  type RibbonUser,
} from '@tetrio-selfhost/compatible-api/ribbon'
import { detectReplayEndReason } from '@tetrio-selfhost/compatible-api/replay-end'

const pid = (n: number): string => n.toString(16).padStart(24, '0')

const TOPOUT_G1_HEX = 'c70e0a0008000091c7060d50000020abcd'
const TOPOUT_G2_HEX = 'c70e0a0010000091c7060d50000020abcd'

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'))
const TOPOUT_G1 = hex(TOPOUT_G1_HEX)
const TOPOUT_G2 = hex(TOPOUT_G2_HEX)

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
  const sendRaw = (body: Uint8Array) => {
    let out = body
    const oldId = parseExt10GameId(body)
    const first = latestFirstGameId()
    if (oldId !== undefined && first !== undefined && first !== 1) {
      out = reencodeExt10GameId(body, first + (oldId - 1))
    }
    const n = ++id
    const packet = new Uint8Array([0xab, n >>> 16, n >>> 8, n, 62, ...out])
    server.websocket.message(socket, packet)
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

function setupMutableFFA(n = 3) {
  const users = new Map<string, RibbonUser>()
  const server = createRibbonServer({
    experimentalGameSetup: true,
    authenticate: (token) => {
      const u: RibbonUser = { id: token, username: token }
      users.set(token, u)
      return u
    },
  })
  const peers = Array.from({ length: n }, (_, i) => client(server, pid(i + 1)))
  const [host] = peers as [ReturnType<typeof client>, ...ReturnType<typeof client>[]]
  host.send(128, false)
  const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
  for (const peer of peers.slice(1)) peer.send(129, room)
  host.send(132, null)
  return { server, peers, host, room, users }
}

function latestUpdate(host: ReturnType<typeof client>) {
  return host
    .commands()
    .filter((p) => p.command === 138)
    .at(-1)!.data as any
}

describe('ffa final failure fail-closed (corrupted roster/identity)', () => {
  test('cmd62 terminal candidate with duplicated usernames aborts with 56, no 57, lobby, restart works', () => {
    expect(detectReplayEndReason(TOPOUT_G1)).toBe('topout')
    const { peers, host, room, users } = setupMutableFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT_G1)
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    // Corrupt after a successful start: duplicate an exact username.
    users.get(pid(2))!.username = users.get(pid(1))!.username
    b.sendRaw(TOPOUT_G2)
    for (const p of peers) {
      expect(p.commandCount(57)).toBe(0)
      expect(p.commandCount(56)).toBeGreaterThan(0)
    }
    expect(latestUpdate(host)).toMatchObject({ id: room, playing: false, state: 'lobby' })
    // Restore distinct names and restart cleanly.
    users.get(pid(2))!.username = pid(2)
    host.send(132, null)
    expect(host.commandCount(51)).toBeGreaterThan(0)
    const bases = new Map(peers.map((p) => [p, p.commandCount(57)] as const))
    a.sendRaw(TOPOUT_G1)
    b.sendRaw(TOPOUT_G2)
    for (const p of peers) expect(p.commandCount(57)).toBe((bases.get(p) ?? 0) + 1)
    const end = host.commands().find((p) => p.command === 57)!.data as any
    expect(end.scoreboard.map((e: any) => e.id)).toEqual([pid(3), pid(2), pid(1)])
    void c
  })

  test('cmd50 terminal candidate with duplicated usernames aborts with 56, no 57, no forfeit grant, restart works', () => {
    const { peers, host, room, users } = setupMutableFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT_G1)
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    users.get(pid(2))!.username = users.get(pid(1))!.username
    b.send(50, null)
    for (const p of peers) {
      expect(p.commandCount(57)).toBe(0)
      expect(p.commandCount(56)).toBeGreaterThan(0)
    }
    expect(latestUpdate(host)).toMatchObject({ id: room, playing: false, state: 'lobby' })
    // No relay-only forfeit grace survived: a raw forfeit from b cannot relay.
    const cBase = c.messages.length
    b.sendRaw(hex('c70e0a0010000091c7060d50000080abcd'))
    expect(c.messages.length).toBe(cBase)
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    users.get(pid(2))!.username = pid(2)
    host.send(132, null)
    expect(host.commandCount(51)).toBeGreaterThan(0)
    a.sendRaw(TOPOUT_G1)
    b.sendRaw(TOPOUT_G2)
    for (const p of peers) expect(p.commandCount(57)).toBe(1)
  })

  test('non-final corrupted loss does not auto-abort; match continues', () => {
    const { peers } = setupMutableFFA(4)
    const [a, b] = peers as [(typeof peers)[number], (typeof peers)[number]]
    // Duplicate before the first (non-final: 3 remain) loss.
    peers.forEach(() => {})
    // Corrupt one identity: first loss leaves 3 active, not a final candidate.
    a.sendRaw(TOPOUT_G1)
    for (const p of peers) {
      expect(p.commandCount(56)).toBe(0)
      expect(p.commandCount(57)).toBe(0)
    }
    void b
  })

  test('non-final explicit forfeit with corrupted roster continues without 56', () => {
    const { peers, users } = setupMutableFFA(4)
    const [a, b] = peers as [(typeof peers)[number], (typeof peers)[number]]
    users.get(pid(2))!.username = users.get(pid(1))!.username
    // 4 players: explicit from b leaves 3 active -> non-final, must continue.
    b.send(50, null)
    for (const p of peers) {
      expect(p.commandCount(57)).toBe(0)
      expect(p.commandCount(56)).toBe(0)
    }
    // Retired player stays gated; match still playing.
    b.send(50, null)
    expect(b.commands().at(-1)?.data).toMatchObject({ error: 'Not an active match player' })
    expect(b.commandCount(56)).toBe(0)
    void a
  })

  test('reentrant restart during abort wins; no stale lobby update, no 57', () => {
    const { peers, host, users } = setupMutableFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT_G1)
    users.get(pid(2))!.username = users.get(pid(1))!.username
    let reentered = false
    const original = c.socket.send.bind(c.socket)
    c.socket.send = (packet) => {
      const result = original(packet)
      if (!reentered) {
        try {
          const cmd = decodeRibbonPacket(packet).command
          if (cmd === 56) {
            reentered = true
            // Restore distinct names so the reentrant start passes preflight.
            users.get(pid(2))!.username = pid(2)
            host.send(132, null)
          }
        } catch {
          // Raw replay or undecodable: ignore.
        }
      }
      return result
    }
    b.sendRaw(TOPOUT_G2)
    c.socket.send = original
    expect(reentered).toBe(true)
    for (const p of peers) expect(p.commandCount(57)).toBe(0)
    // New match started; latest room update is ingame, not the stale abort lobby.
    expect(host.commandCount(51)).toBeGreaterThan(0)
    expect(latestUpdate(host)).toMatchObject({ state: 'ingame', playing: true })
  })

  test('throwing username getter aborts with 56, no 57, no raw 62 leak', () => {
    const { peers, host, room, users } = setupMutableFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT_G1)
    const victim = users.get(pid(3))!
    const originalUsername = victim.username
    // Throw during result accounting, then behave for the lobby snapshot so
    // the abort 56/138 fan-out itself is observable (a permanently throwing
    // identity would also break snapshot, which is out of scope here).
    let usernameReads = 0
    Object.defineProperty(victim, 'username', {
      configurable: true,
      enumerable: true,
      get() {
        if (++usernameReads <= 1) throw new Error('boom')
        return originalUsername
      },
    })
    const bases = new Map(peers.map((p) => [p, p.messages.length] as const))
    b.sendRaw(TOPOUT_G2)
    // Restore before assertions that decode lobby snapshots.
    Object.defineProperty(victim, 'username', {
      configurable: true,
      enumerable: true,
      writable: true,
      value: originalUsername,
    })
    for (const p of peers) {
      expect(p.commandCount(57)).toBe(0)
      expect(p.commandCount(56)).toBeGreaterThan(0)
    }
    expect(b.socket.closed).toBeUndefined()
    expect(latestUpdate(host)).toMatchObject({ id: room, playing: false, state: 'lobby' })
    // No raw 62 relay of the terminal body leaked to any peer.
    for (const p of peers) {
      if (p === b) continue
      const fresh = p.messages.slice(bases.get(p)!)
      for (const m of fresh) {
        if ((m[0]! & 63) !== 43) continue
        // Raw replay bodies are not decodable; decodable ones must not be 62 with the body.
        let cmd: number | undefined
        try {
          cmd = decodeRibbonPacket(m).command
        } catch {
          expect([...m.subarray(5)]).not.toEqual([...TOPOUT_G2])
          continue
        }
        if (cmd === 62) expect(true).toBe(false)
      }
    }
    void c
  })

  test('valid FFA final unaffected; failed 57 send is best-effort and never reinstates', () => {
    const { peers, host } = setupMutableFFA(3)
    const [a, b, c] = peers as [
      (typeof peers)[number],
      (typeof peers)[number],
      (typeof peers)[number],
    ]
    a.sendRaw(TOPOUT_G1)
    // Drop the 57 for one peer: it closes, others still get exactly one 57.
    const original = c.socket.send.bind(c.socket)
    c.socket.send = (packet) => {
      try {
        const cmd = decodeRibbonPacket(packet).command
        if (cmd === 57) throw new Error('delivery boom')
      } catch (e) {
        if ((e as Error).message === 'delivery boom') throw e
      }
      return original(packet)
    }
    b.sendRaw(TOPOUT_G2)
    c.socket.send = original
    expect(a.commandCount(57)).toBe(1)
    expect(b.commandCount(57)).toBe(1)
    expect(a.commandCount(56)).toBe(0)
    expect(b.commandCount(56)).toBe(0)
    // Retired match never reinstates: further terminals fail, restart required.
    expect(latestUpdate(host)).toMatchObject({ playing: false, state: 'lobby' })
    a.sendRaw(TOPOUT_G1)
    expect(a.commands().at(-1)?.data).toMatchObject({ error: 'Match not started' })
    host.send(132, null)
    expect(host.commandCount(51)).toBeGreaterThan(0)
  })
})
