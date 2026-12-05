import { describe, expect, test } from 'bun:test'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'

// Isolated mock sockets only: no network or external accounts.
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
  const send = (command: number, data: unknown) =>
    server.websocket.message(socket, encodeRibbonCommand(command, data, ++id))
  const commands = () => messages.map(decodeRibbonPacket).filter((p) => p.command !== undefined)
  send(210, { token })
  return { socket, messages, send, commands }
}

const ids = [1, 2, 3, 4].map((n) => n.toString(16).padStart(24, '0'))
function setup(count = 2, experimental = true) {
  const server = createRibbonServer({ experimentalGameSetup: experimental })
  const peers = ids.slice(0, count).map((id) => client(server, id))
  const host = peers[0]!
  host.send(128, false)
  const room = (host.commands().find((p) => p.command === 128)!.data as { room: { id: string } })
    .room.id
  for (const peer of peers.slice(1)) peer.send(129, room)
  host.send(132, null)
  return { server, peers, room }
}

describe('experimental unreported departure recovery', () => {
  test('an active socket close aborts once, gives no fake winner and allows a restart', () => {
    const { server, peers } = setup()
    const [host, guest] = peers
    const before = host!.messages.length
    server.websocket.close(guest!.socket)
    const events = host!.messages.slice(before).map(decodeRibbonPacket)
    expect(events.map((p) => p.command)).toEqual([56, 138])
    expect(events[0]!.data).toBeNull()
    expect(events[1]!.data).toMatchObject({ playing: false, state: 'lobby' })
    expect(host!.commands().some((p) => p.command === 57)).toBe(false)
    host!.send(132, null)
    expect(
      host!
        .commands()
        .slice(-3)
        .map((p) => p.command),
    ).toEqual([51, 138, 52])
  })

  test('leaving host transfers ownership and aborts survivors without a winner', () => {
    const { peers } = setup(3)
    const [host, second, third] = peers
    const beforeSecond = second!.messages.length
    const beforeThird = third!.messages.length
    host!.send(130, null)
    for (const [peer, before] of [
      [second!, beforeSecond],
      [third!, beforeThird],
    ] as const) {
      const events = peer.messages.slice(before).map(decodeRibbonPacket)
      expect(events.map((p) => p.command)).toEqual([56, 138])
      expect(events[1]!.data).toMatchObject({ playing: false, host: ids[1] })
      expect(peer.commands().some((p) => p.command === 57)).toBe(false)
    }
    second!.send(132, null)
    expect(
      second!
        .commands()
        .slice(-3)
        .map((p) => p.command),
    ).toEqual([51, 138, 52])
  })

  test('an active player switching to spectator aborts, but spectator leaving does not', () => {
    const { peers } = setup(3)
    const [host, second, third] = peers
    const before = host!.messages.length
    second!.send(145, 'spectator')
    expect(
      host!.messages
        .slice(before)
        .map(decodeRibbonPacket)
        .map((p) => p.command),
    ).toEqual([56, 138])
    expect(host!.commands().some((p) => p.command === 57)).toBe(false)
    host!.send(132, null)
    const beforeSpectatorLeave = host!.messages.length
    second!.send(130, null)
    expect(
      host!.messages
        .slice(beforeSpectatorLeave)
        .map(decodeRibbonPacket)
        .map((p) => p.command),
    ).toEqual([138])
    expect(third!.commands().filter((p) => p.command === 56)).toHaveLength(1)
  })

  test.each(['leave', 'close', 'spectator'] as const)(
    '%s abort stops old fanout after a synchronous restart',
    (mode) => {
      const { server, peers } = setup(3)
      const [host, second, third] = peers
      const receiver = mode === 'spectator' ? host! : second!
      const newHost = receiver
      let afterRestart: number[] | undefined
      const original = receiver.socket.send.bind(receiver.socket)
      let restarted = false
      receiver.socket.send = (packet) => {
        const result = original(packet)
        if (!restarted && packet[4] === 56) {
          restarted = true
          newHost.send(132, null)
          afterRestart = peers.map((peer) => peer.messages.length)
        }
        return result
      }
      if (mode === 'leave') host!.send(130, null)
      else if (mode === 'close') server.websocket.close(host!.socket)
      else third!.send(145, 'spectator')
      expect(restarted).toBe(true)
      expect(newHost.commands().some((p) => p.command === 52)).toBe(true)
      for (const [i, peer] of peers.entries()) {
        expect(
          peer.messages
            .slice(afterRestart![i])
            .map(decodeRibbonPacket)
            .filter((p) => p.command === 56 || p.command === 138),
        ).toHaveLength(0)
      }
      if (mode !== 'spectator') {
        expect(
          newHost
            .commands()
            .filter((p) => p.command === 138)
            .at(-1)?.data,
        ).toMatchObject({
          host: ids[1],
          playing: true,
        })
      }
    },
  )

  test('a synchronous disconnect during ready cannot emit a late game.start', () => {
    const { server, peers } = setup()
    const [host, guest] = peers
    host!.send(131, null)
    const before = host!.messages.length
    const original = guest!.socket.send.bind(guest!.socket)
    guest!.socket.send = (packet) => {
      const sent = original(packet)
      if (packet[4] === 51) server.websocket.close(guest!.socket)
      return sent
    }
    host!.send(132, null)
    const commands = host!.messages.slice(before).map(decodeRibbonPacket)
    expect(commands.map((p) => p.command)).toEqual([132, 51, 56, 138])
    expect(commands.at(-1)?.data).toMatchObject({ playing: false, state: 'lobby' })
  })

  test('one throwing recipient cannot prevent other survivors receiving abort', () => {
    const { server, peers } = setup(3)
    const [host, broken, healthy] = peers
    const before = healthy!.messages.length
    broken!.socket.send = () => {
      throw new Error('broken transport')
    }
    expect(() => server.websocket.close(host!.socket)).not.toThrow()
    expect(broken!.socket.closed).toBe(1011)
    expect(
      healthy!.messages
        .slice(before)
        .map(decodeRibbonPacket)
        .map((p) => p.command),
    ).toEqual([56, 138])
    expect(healthy!.socket.closed).toBeUndefined()
  })

  test('a recipient delivery exception does not close the leaver', () => {
    const { peers } = setup(2)
    const [leaver, broken] = peers
    broken!.socket.send = () => {
      throw new Error('broken transport')
    }
    leaver!.send(130, null)
    expect(broken!.socket.closed).toBe(1011)
    expect(leaver!.socket.closed).toBeUndefined()
    expect(leaver!.commands().at(-1)).toMatchObject({ command: 130, data: { success: true } })
  })

  test('default nonexperimental matches preserve old leave behavior', () => {
    const { server, peers } = setup(2, false)
    const before = peers[0]!.messages.length
    server.websocket.close(peers[1]!.socket)
    const commands = peers[0]!.messages.slice(before).map(decodeRibbonPacket)
    expect(commands.map((p) => p.command)).toEqual([138])
    expect(commands[0]!.data).toMatchObject({ playing: true, state: 'ingame' })
  })
})
