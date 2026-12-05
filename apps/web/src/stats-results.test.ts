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

const EMPTY_G1_HEX = 'c7050a0008000090'
const EMPTY_G2_HEX = 'c7050a0010000090'
const TOPOUT_G1_HEX = 'c70e0a0008000091c7060d50000020abcd'
const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'))

const stats = (gameid: number, apm: number, pps: number, vsscore: number) => [
  'dsh-stats-v1',
  gameid,
  apm,
  pps,
  vsscore,
  1,
  10,
  5,
]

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
  const sendRaw = (body: Uint8Array, cmd = 62) => {
    const n = ++id
    const packet = new Uint8Array([0xab, n >>> 16, n >>> 8, n, cmd, ...body])
    server.websocket.message(socket, packet)
  }
  send(210, { token })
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
          // Opaque replay bodies cannot be decoded; skip them.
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

function setup1v1() {
  const server = createRibbonServer({ experimentalGameSetup: true })
  const host = client(server, HOST)
  const guest = client(server, GUEST)
  host.send(128, false)
  const room = (host.commands().find((p) => p.command === 128)!.data as any).room.id
  guest.send(129, room)
  host.send(132, null)
  return { server, host, guest }
}

const scoreboard57 = (peer: ReturnType<typeof client>) =>
  peer
    .commands()
    .filter((p) => p.command === 57)
    .at(-1)!.data as any

describe('self-reported result stats', () => {
  test('1v1 terminal result carries reported stats for both players', () => {
    const { host, guest } = setup1v1()
    host.send(58, stats(1, 25, 1, 50))
    guest.send(58, stats(2, 10, 0.5, 20))
    host.sendRaw(hex(TOPOUT_G1_HEX))
    const board = scoreboard57(guest).scoreboard
    expect(board).toHaveLength(2)
    // Winner first (guest), loser second (host).
    expect(board[0].id).toBe(GUEST)
    expect(board[0].stats).toMatchObject({ apm: 10, pps: 0.5, vsscore: 20 })
    expect(board[1].id).toBe(HOST)
    expect(board[1].stats).toMatchObject({ apm: 25, pps: 1, vsscore: 50 })
    // Latest report wins.
    expect(board[0].stats.garbagesent).toBe(10)
  })

  test('missing reports keep zero placeholders without breaking the result', () => {
    const { host, guest } = setup1v1()
    guest.send(58, stats(2, 10, 0.5, 20))
    host.sendRaw(hex(TOPOUT_G1_HEX))
    const board = scoreboard57(guest).scoreboard
    expect(board[0].stats).toMatchObject({ apm: 10, pps: 0.5, vsscore: 20 })
    expect(board[1].stats).toEqual({
      kills: 0,
      garbagesent: 0,
      garbagereceived: 0,
      apm: 0,
      pps: 0,
      vsscore: 0,
    })
  })

  test('wrong gameid, non-member, malformed, and post-match reports are ignored', () => {
    const { host, guest } = setup1v1()
    // Wrong gameid for the sender.
    host.send(58, stats(2, 99, 99, 99))
    // Malformed.
    host.send(58, ['dsh-stats-v1', 1, 1, 1, 1, 0, 0])
    host.send(58, ['dsh-stats-v1', 1, NaN, 1, 1, 0, 0, 0])
    host.send(58, ['dsh-stats-v1', 1, -1, 1, 1, 0, 0, 0])
    expect(host.count(58)).toBe(0)
    // Valid report still lands.
    host.send(58, stats(1, 25, 1, 50))
    host.sendRaw(hex(TOPOUT_G1_HEX))
    const board = scoreboard57(guest).scoreboard
    expect(board[1].stats.apm).toBe(25)
    // Post-match reports are silent and change nothing.
    guest.send(58, stats(2, 77, 77, 77))
    expect(guest.count(58)).toBe(0)
  })

  test('reports do not interfere with the attack bridge', () => {
    const { host, guest } = setup1v1()
    host.sendRaw(hex(EMPTY_G1_HEX))
    guest.sendRaw(hex(EMPTY_G2_HEX))
    host.send(58, stats(1, 25, 1, 50))
    // Attack reports still route (both target assignments are done).
    host.send(58, ['dsh-attack-v1', 2, 4, 1, 0, 4, 20, 0])
    const toGuest = guest.commands().filter((p) => p.command === 64)
    // One target unicast plus one garbage IGE.
    expect(toGuest).toHaveLength(2)
  })

  test('FFA final result carries every reporter stats', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const peers = [client(server, HOST), client(server, GUEST), client(server, THIRD)]
    peers[0]!.send(128, false)
    const room = (peers[0]!.commands().find((p) => p.command === 128)!.data as any).room.id
    peers[1]!.send(129, room)
    peers[2]!.send(129, room)
    peers[0]!.send(132, null)
    peers[0]!.send(58, stats(1, 30, 2, 60))
    peers[1]!.send(58, stats(2, 20, 1.5, 40))
    peers[2]!.send(58, stats(3, 10, 1, 20))
    // Two explicit forfeits leave the third as the winner.
    peers[0]!.send(50, null)
    peers[1]!.send(50, null)
    const board = scoreboard57(peers[2]!).scoreboard
    expect(board).toHaveLength(3)
    const byId = new Map(board.map((entry: any) => [entry.id, entry.stats]))
    expect(byId.get(THIRD)).toMatchObject({ apm: 10 })
    expect(byId.get(GUEST)).toMatchObject({ apm: 20 })
    expect(byId.get(HOST)).toMatchObject({ apm: 30 })
  })
})
