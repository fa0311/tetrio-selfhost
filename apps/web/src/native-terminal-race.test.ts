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
const body = (hex: string) => Uint8Array.from(Buffer.from(hex, 'hex'))
const top1 = body('c70e0a0008000091c7060d50000020abcd')
const top2 = body('c70e0a0010000091c7060d50000020abcd')
const winner2 = body('c70e0a0010000091c7060d50000070abcd')
const empty1 = body('c7050a0008000090')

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
  const socket: RibbonSocket = {
    data: {},
    send(packet) {
      messages.push(packet.slice())
    },
    close() {},
  }
  server.websocket.open(socket)
  server.websocket.message(socket, Uint8Array.of(25))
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
  const raw = (data: Uint8Array) => {
    let out = data
    const oldId = parseExt10GameId(data)
    const first = latestFirstGameId()
    if (oldId !== undefined && first !== undefined && first !== 1) {
      out = reencodeExt10GameId(data, first + (oldId - 1))
    }
    const n = ++id
    server.websocket.message(socket, Uint8Array.of(0xab, n >>> 16, n >>> 8, n, 62, ...out))
  }
  send(210, { token })
  const decoded = (cmd: number) =>
    messages.filter((m) => m[4] === cmd).map((m) => decodeRibbonPacket(m).data as any)
  return { socket, messages, send, raw, decoded }
}
function setup(experimentalSelfReportedAttacks = false) {
  const server = createRibbonServer({
    experimentalGameSetup: true,
    experimentalSelfReportedAttacks,
  })
  const host = client(server, HOST),
    guest = client(server, GUEST)
  host.send(128, false)
  guest.send(129, host.decoded(128)[0].room.id)
  host.send(132, null)
  return { server, host, guest }
}
function onReplay(peer: ReturnType<typeof client>, fn: () => void, command = 62) {
  const original = peer.socket.send.bind(peer.socket)
  let called = false
  peer.socket.send = (packet) => {
    const result = original(packet)
    if (!called && packet[4] === command) {
      called = true
      fn()
    }
    return result
  }
}

describe('native terminal synchronous delivery', () => {
  test('first terminal wins against opposing reentry', () => {
    const { host, guest } = setup()
    onReplay(guest, () => guest.raw(top2))
    host.raw(top1)
    for (const p of [host, guest]) {
      expect(p.decoded(57)).toHaveLength(1)
      expect(p.decoded(57)[0].scoreboard.map((x: any) => x.id)).toEqual([GUEST, HOST])
    }
    expect(
      guest.messages
        .filter((m) => [62, 57, 138].includes(m[4]!))
        .slice(-3)
        .map((m) => m[4]),
    ).toEqual([62, 57, 138])
  })
  test('first topout with attacks enabled skips target and beats opposing reentry', () => {
    const { host, guest } = setup(true)
    let reentered = false
    onReplay(guest, () => {
      reentered = true
      guest.raw(top2)
    })
    host.raw(top1)
    expect(reentered).toBe(true)
    for (const p of [host, guest]) {
      expect(p.decoded(64)).toHaveLength(0)
      expect(p.decoded(57)).toHaveLength(1)
      expect(p.decoded(57)[0].scoreboard.map((x: any) => x.id)).toEqual([GUEST, HOST])
    }
  })
  test('abort and restart prevent stale result or update', () => {
    const { host, guest } = setup()
    let afterRestart = 0
    onReplay(guest, () => {
      host.send(131, null)
      host.send(132, null)
      afterRestart = guest.messages.length
    })
    host.raw(top1)
    expect(
      guest.messages.slice(afterRestart).filter((m) => m[4] === 57 || m[4] === 138),
    ).toHaveLength(0)
    expect(host.decoded(57)).toHaveLength(0)
    guest.raw(top2)
    expect(host.decoded(57)[0].scoreboard.map((x: any) => x.id)).toEqual([HOST, GUEST])
  })
  test('consuming winner grace does not cancel the result', () => {
    const { host, guest } = setup()
    onReplay(guest, () => guest.raw(winner2))
    host.raw(top1)
    expect(
      host.messages.some((m) => m[4] === 62 && m.subarray(5).every((v, i) => v === winner2[i])),
    ).toBe(true)
    expect(host.decoded(57)).toHaveLength(1)
    expect(guest.decoded(57)).toHaveLength(1)
  })
  test('QP observer can start a new tower session during terminal delivery', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const a = client(server, HOST),
      observer = client(server, GUEST)
    a.send(129, 'X-QP')
    observer.send(129, 'X-QP')
    a.send(48, { mods: [], tutorial: false })
    let afterStart = 0
    onReplay(observer, () => {
      observer.send(48, { mods: [], tutorial: false })
      afterStart = observer.messages.length
    })
    a.raw(top1)
    expect(observer.decoded(63)).toHaveLength(2)
    expect(
      observer.messages.slice(afterStart).filter((m) => m[4] === 138 || m[4] === 57),
    ).toHaveLength(0)
  })
  test.each(['1v1', 'FFA explicit', 'FFA native'] as const)(
    '%s final suppresses old result after restart',
    (mode) => {
      const server = createRibbonServer({ experimentalGameSetup: true })
      const host = client(server, HOST),
        guest = client(server, GUEST)
      const third = mode === '1v1' ? undefined : client(server, THIRD)
      host.send(128, false)
      const id = host.decoded(128)[0].room.id
      guest.send(129, id)
      third?.send(129, id)
      host.send(132, null)
      if (third) host.raw(top1)
      let called = false
      onReplay(
        host,
        () => {
          called = true
          host.send(131, null)
          host.send(132, null)
        },
        mode === 'FFA native' ? 62 : 67,
      )
      if (mode === 'FFA native') guest.raw(top2)
      else guest.send(50, null)
      expect(called).toBe(true)
      for (const p of [host, guest, ...(third ? [third] : [])]) {
        expect(p.decoded(57)).toHaveLength(0)
        expect(p.decoded(138).at(-1)).toMatchObject({ playing: true })
      }
      guest.raw(top2)
      if (!third) expect(host.decoded(57)).toHaveLength(1)
    },
  )
  test('explicit forfeit delivers result after winner consumes grace', () => {
    const { host, guest } = setup()
    onReplay(guest, () => guest.raw(winner2), 67)
    host.send(50, null)
    for (const p of [host, guest]) expect(p.decoded(57)).toHaveLength(1)
  })
  test('FFA native final still emits result after winner consumes grace', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, HOST),
      guest = client(server, GUEST),
      winner = client(server, THIRD)
    host.send(128, false)
    const id = host.decoded(128)[0].room.id
    guest.send(129, id)
    winner.send(129, id)
    host.send(132, null)
    host.raw(top1)
    onReplay(winner, () => winner.raw(body('c70e0a0018000091c7060d50000070abcd')))
    guest.raw(top2)
    for (const p of [host, guest, winner]) expect(p.decoded(57)).toHaveLength(1)
  })
  test.each([57, 138])('explicit final stops fanout if command %i triggers restart', (command) => {
    const { host, guest } = setup()
    const before = guest.messages.length
    let called = false
    onReplay(
      host,
      () => {
        called = true
        host.send(131, null)
        host.send(132, null)
      },
      command,
    )
    guest.send(50, null)
    expect(called).toBe(true)
    if (command === 57) expect(guest.decoded(57)).toHaveLength(0)
    const updates = guest.messages
      .slice(before)
      .filter((m) => m[4] === 138)
      .map((m) => decodeRibbonPacket(m).data as any)
    expect(updates.at(-1)).toMatchObject({ playing: true })
  })
  test('QP explicit 67 callback starts a session that remains active', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, HOST),
      observer = client(server, GUEST)
    host.send(129, 'X-QP')
    observer.send(129, 'X-QP')
    host.send(48, { mods: [], tutorial: false })
    let called = false
    onReplay(
      host,
      () => {
        called = true
        observer.send(48, { mods: [], tutorial: false })
      },
      67,
    )
    host.send(50, null)
    expect(called).toBe(true)
    expect(observer.decoded(63)).toHaveLength(2)
    const before = host.messages.length
    // Observer tower is the second allocation in this live room (ids 3 and 4);
    // send its bound terminal, not the stale id-1 fixture.
    const observerId = (observer.decoded(63)[0] as any).player.gameid as number
    observer.raw(reencodeExt10GameId(top1, observerId))
    expect(host.messages.slice(before).some((m) => m[4] === 62)).toBe(true)
    expect(host.decoded(57)).toHaveLength(0)
  })
  test('failed QP enter cannot roll back a reentrant new practice', () => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, HOST),
      observer = client(server, GUEST)
    host.send(129, 'X-QP')
    observer.send(129, 'X-QP')
    const original = host.socket.send.bind(host.socket)
    host.socket.send = (packet) => {
      if (packet[4] === 63) {
        host.send(50, null)
        observer.send(48, { mods: [], tutorial: false })
        return 0
      }
      return original(packet)
    }
    host.send(48, { mods: [], tutorial: false })
    expect(observer.decoded(63)).toHaveLength(2)
    const before = host.messages.length
    const observerId2 = (observer.decoded(63)[0] as any).player.gameid as number
    observer.raw(reencodeExt10GameId(top1, observerId2))
    expect(host.messages.slice(before).some((m) => m[4] === 62)).toBe(true)
  })
  test.each(['custom', 'qp'] as const)('%s abort does not leak into reentrant restart', (mode) => {
    const server = createRibbonServer({ experimentalGameSetup: true })
    const host = client(server, HOST),
      guest = client(server, GUEST)
    if (mode === 'qp') {
      host.send(129, 'X-QP')
      guest.send(129, 'X-QP')
      host.send(48, { mods: [], tutorial: false })
    } else {
      host.send(128, false)
      guest.send(129, host.decoded(128)[0].room.id)
      host.send(132, null)
    }
    let afterRestart = 0
    onReplay(
      host,
      () => {
        if (mode === 'qp') guest.send(48, { mods: [], tutorial: false })
        else host.send(132, null)
        afterRestart = guest.messages.length
      },
      131,
    )
    host.send(131, null)
    expect(afterRestart).toBeGreaterThan(0)
    expect(
      guest.messages.slice(afterRestart).filter((m) => m[4] === 56 || m[4] === 138 || m[4] === 131),
    ).toHaveLength(0)
  })
  test('throwing replay recipient close does not close sender or stop fanout', () => {
    const { server, host, guest } = setup()
    const spectator = client(server, THIRD)
    spectator.send(129, host.decoded(128)[0].room.id)
    // A member who joined after the start receives frames once it is watching.
    spectator.send(53, null)
    let senderClosed = false
    host.socket.close = () => {
      senderClosed = true
    }
    guest.socket.send = () => {
      throw new Error('send failed')
    }
    guest.socket.close = () => {
      throw new Error('close failed')
    }
    const before = spectator.messages.length
    host.raw(empty1)
    expect(senderClosed).toBe(false)
    expect(spectator.messages.slice(before).some((m) => m[4] === 62)).toBe(true)
  })
  test('nonterminal fanout stops when a recipient restarts the match', () => {
    const { server, host, guest } = setup()
    const spectator = client(server, THIRD)
    spectator.send(129, host.decoded(128)[0].room.id)
    const before = spectator.messages.length
    onReplay(guest, () => {
      host.send(131, null)
      host.send(132, null)
    })
    host.raw(empty1)
    expect(spectator.messages.slice(before).filter((m) => m[4] === 62)).toHaveLength(0)
  })
})
