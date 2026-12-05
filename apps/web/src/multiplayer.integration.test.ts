import { expect, test } from 'bun:test'
import { startServer } from './index'
import { decodeRibbonPacket, encodeRibbonCommand } from '@tetrio-selfhost/compatible-api/ribbon'

test('two independent WebSocket clients create a room and relay a game event', async () => {
  const server = startServer({ html: '', scripts: [], warnings: [] }, 0, true)
  const sockets: WebSocket[] = []
  const base = `http://127.0.0.1:${server.port}`
  const listen = (socket: WebSocket, predicate: (packet: Uint8Array) => boolean) =>
    new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => {
        socket.removeEventListener('message', onMessage)
        reject(new Error('Packet timeout'))
      }, 3000)
      const onMessage = (event: MessageEvent) => {
        const packet = new Uint8Array(event.data as ArrayBuffer)
        if (predicate(packet)) {
          clearTimeout(timer)
          socket.removeEventListener('message', onMessage)
          resolve(packet)
        }
      }
      socket.addEventListener('message', onMessage)
    })
  const command = (socket: WebSocket, id: number) =>
    listen(socket, (packet) => (packet[0]! & 63) === 43 && packet[4] === id)
  async function connect(username: string) {
    const join = await fetch(`${base}/api/users/anonymousJoin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username }),
    })
    expect(join.status).toBe(200)
    const { token } = (await join.json()) as { token: string }
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}/ribbon/local`)
    sockets.push(ws)
    ws.binaryType = 'arraybuffer'
    await new Promise<void>((resolve, reject) => {
      ws.onopen = () => resolve()
      ws.onerror = () => reject(new Error('WebSocket connection failed'))
    })
    const hello = listen(ws, (packet) => packet[0] === 7)
    ws.send(new Uint8Array([25]))
    await hello
    const authorized = command(ws, 210)
    ws.send(encodeRibbonCommand(210, { token }, 1))
    expect(decodeRibbonPacket(await authorized).data).toMatchObject({ success: true })
    return ws
  }
  try {
    const host = await connect('host')
    const guest = await connect('guest')
    const privateHost = await connect('privateHost')
    const list = async () => (await (await fetch(`${base}/api/rooms/`)).json()) as any
    const menu = async () => (await (await fetch(`${base}/api/rooms/menu`)).json()) as any
    const privateCreated = command(privateHost, 128)
    privateHost.send(encodeRibbonCommand(128, false, 2))
    await privateCreated
    expect((await list()).rooms).toEqual([])
    expect((await menu()).roomcount).toBe(0)
    const created = command(host, 128)
    host.send(encodeRibbonCommand(128, true, 2))
    const create = decodeRibbonPacket(await created).data as { room: { id: string } }
    expect((await list()).rooms).toEqual([
      {
        id: create.room.id,
        name: "host's room",
        players: 1,
        count: 1,
        userLimit: 16,
        type: 'custom',
        state: 'lobby',
        userRankLimit: 'z',
        allowAnonymous: true,
        allowUnranked: true,
      },
    ])
    expect((await menu()).roomcount).toBe(1)
    const joined = command(guest, 129)
    guest.send(encodeRibbonCommand(129, create.room.id, 2))
    expect(decodeRibbonPacket(await joined).data).toMatchObject({ success: true })
    expect((await list()).rooms[0]).toMatchObject({ players: 2, count: 2 })
    const started = command(guest, 132)
    const ready = command(guest, 51)
    const gameStart = command(guest, 52)
    host.send(encodeRibbonCommand(132, {}, 3))
    await started
    expect((decodeRibbonPacket(await ready).data as any).players).toHaveLength(2)
    expect(decodeRibbonPacket(await gameStart).data).toBeNull()
    const relayed = command(guest, 62)
    host.send(encodeRibbonCommand(62, { gameid: 'local', frames: [{ frame: 7 }] }, 4))
    expect(decodeRibbonPacket(await relayed).data).toEqual({
      gameid: 'local',
      frames: [{ frame: 7 }],
    })
    expect((await list()).rooms[0].state).toBe('ingame')
    const left = command(host, 130)
    host.send(encodeRibbonCommand(130, null, 5))
    await left
    expect((await list()).rooms[0]).toMatchObject({ name: "guest's room", players: 1, count: 1 })
    expect((await menu()).roomcount).toBe(1)
    const lastLeft = command(guest, 130)
    guest.send(encodeRibbonCommand(130, null, 3))
    await lastLeft
    expect((await list()).rooms).toEqual([])
    expect((await menu()).roomcount).toBe(0)
  } finally {
    for (const socket of sockets) socket.close()
    server.stop(true)
  }
})
