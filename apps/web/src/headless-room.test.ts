import { expect, test } from 'bun:test'
import {
  loadHeadlessEngine,
  connectHeadlessRoom,
  type HeadlessInput,
} from '@tetrio-selfhost/headless'
import { startServer } from './index'
import { encodeRibbonCommand, decodeRibbonPacket } from '@tetrio-selfhost/compatible-api/ribbon'

const snapshotPath = process.env.TETRIO_HEADLESS_SNAPSHOT ?? '.tetrio-selfhost/client.json'
const nativeTest = test.skipIf(!(await Bun.file(snapshotPath).exists()))
const drop: HeadlessInput[] = [
  { type: 'keydown', key: 'hardDrop' },
  { type: 'keyup', key: 'hardDrop' },
]

function packet(socket: WebSocket, command?: number): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    function onMessage({ data }: MessageEvent) {
      if (!(data instanceof ArrayBuffer)) return
      const bytes = new Uint8Array(data)
      const match =
        command === undefined
          ? bytes[0] === 7
          : (bytes[0] & 63) === 43 && bytes[bytes[0] & 128 ? 4 : 1] === command
      if (!match) return
      clearTimeout(timer)
      socket.removeEventListener('message', onMessage)
      resolve(bytes)
    }
    const timer = setTimeout(() => {
      socket.removeEventListener('message', onMessage)
      reject(new Error(`Timed out receiving Ribbon command ${command}`))
    }, 2000)
    socket.addEventListener('message', onMessage)
  })
}

nativeTest(
  'a headless player joins a real mock room and relays native replay and topout',
  async () => {
    const engine = await loadHeadlessEngine(snapshotPath)
    const server = startServer({ html: '', scripts: [], warnings: [] }, 0, true, {
      onDemandAssets: false,
    })
    const rooms: Awaited<ReturnType<typeof connectHeadlessRoom>>[] = []
    let host: WebSocket | undefined
    try {
      const response = await fetch(`http://127.0.0.1:${server.port}/api/users/anonymousJoin`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ username: 'headless-host' }),
      })
      const { token, userid } = await response.json()
      host = new WebSocket(`ws://127.0.0.1:${server.port}/ribbon/local`)
      host.binaryType = 'arraybuffer'
      await new Promise<void>((resolve, reject) => {
        host!.onopen = () => resolve()
        host!.onerror = reject
      })

      const hello = packet(host)
      host.send(new Uint8Array([25]))
      await hello
      const auth = packet(host, 210)
      host.send(encodeRibbonCommand(210, { token }, 1))
      await auth
      const created = packet(host, 128)
      host.send(encodeRibbonCommand(128, false, 2))
      const data = decodeRibbonPacket(await created).data
      if (!data || typeof data !== 'object' || !('room' in data)) throw new Error('No room')
      const roomId = (data.room as { id: string }).id
      const room = await connectHeadlessRoom(engine, { port: server.port, roomId })
      rooms.push(room)
      expect(room.status()).toMatchObject({ phase: 'lobby', roomId })
      expect(() => room.advance(1)).toThrow('Room game is not running')

      const codec = engine.createRoomCodec()
      const roster = packet(host, 51)
      const starting = packet(host, 62)
      host.send(encodeRibbonCommand(132, {}, 3))
      const initial = codec.decode(await starting)
      expect(initial).toMatchObject({
        gameid: room.status().gameId,
        frames: [
          { type: 'start', frame: 0 },
          { type: 'full', frame: 0 },
        ],
      })
      const dropping = packet(host, 62)
      expect(room.advance(1, drop).piecesPlaced).toBe(1)
      expect(codec.decode(await dropping)).toMatchObject({
        frames: expect.arrayContaining([
          expect.objectContaining({ type: 'keydown' }),
          expect.objectContaining({ type: 'keyup' }),
        ]),
      })
      const ready = decodeRibbonPacket(await roster).data as {
        players: { userid: string; gameid: number }[]
      }
      const hostPlayer = ready.players.find((player) => player.userid === userid)
      if (!hostPlayer) throw new Error('Host did not receive game ID')
      const hostGame = await engine.createRoomGame({ gameid: hostPlayer.gameid })
      const target = packet(host, 64)
      host.send(hostGame.takeReplayPacket(4))
      await target
      host.send(
        encodeRibbonCommand(58, ['dsh-attack-v1', room.status().gameId, 2, 1, 0, 4, 20, 0], 5),
      )
      for (let frame = 0; frame < 50 && room.snapshot().garbageReceived === 0; frame++) {
        await Bun.sleep(5)
        room.advance(1)
      }
      expect(room.snapshot().garbageReceived).toBe(2)

      const result = packet(host, 57)
      for (let frame = 0; frame < 100 && room.status().phase === 'playing'; frame++) {
        room.advance(1, drop)
      }
      expect(room.status()).toMatchObject({ phase: 'ended', outcome: 'topout' })
      expect(room.exportReplay().events.at(-1)?.type).toBe('end')
      expect(decodeRibbonPacket(await result).data).toMatchObject({
        scoreboard: [
          { id: userid, alive: true },
          { id: room.status().userId, alive: false },
        ],
      })

      const rematch = packet(host, 62)
      const firstGameId = room.status().gameId
      host.send(encodeRibbonCommand(132, {}, 6))
      await rematch
      expect(room.status()).toMatchObject({ phase: 'playing' })
      expect(room.status().gameId).not.toBe(firstGameId)
      const forfeit = packet(host, 57)
      room.forfeit()
      await forfeit
      expect(room.status()).toMatchObject({ phase: 'ended', outcome: 'forfeit' })
      expect(room.exportReplay().events.at(-1)?.type).toBe('end')
    } finally {
      for (const room of rooms) room.close()
      host?.close()
      server.stop(true)
    }
  },
)

nativeTest('native room game applies target and incoming garbage interactions', async () => {
  const engine = await loadHeadlessEngine(snapshotPath)
  const game = await engine.createRoomGame({ seed: 11, gameid: 1, boardwidth: 4, hasgarbage: true })
  game.queueInteractions([{ id: 1, frame: 0, type: 'target', data: { targets: [2] } }])
  expect(game.advance(1, drop)).toMatchObject({ linesCleared: 1, garbageSent: 5 })
  expect(game.takeAttacks()).toEqual([['dsh-attack-v1', 2, 5, 1, 0, 1, 39, 0]])
  game.queueInteractions([
    {
      id: 2,
      frame: 0,
      type: 'interaction',
      data: { type: 'garbage', gameid: 2, amt: 2, iid: 1, ackiid: 1, x: 2, y: 39 },
    },
  ])
  expect(game.advance(1).garbageReceived).toBe(2)
})
