import { expect, test } from 'bun:test'
import { Hono } from 'hono'
import { createApi } from '@tetrio-selfhost/compatible-api/api'
import {
  connectHeadlessRoom,
  loadHeadlessEngine,
  type HeadlessInput,
} from '@tetrio-selfhost/headless'
import { createRibbonServer, type RibbonSocketData } from '@tetrio-selfhost/compatible-api/ribbon'

const snapshotPath = process.env.TETRIO_HEADLESS_SNAPSHOT ?? '.tetrio-selfhost/client.json'
const nativeTest = test.skipIf(!(await Bun.file(snapshotPath).exists()))
const drop: HeadlessInput[] = [
  { type: 'keydown', key: 'hardDrop' },
  { type: 'keyup', key: 'hardDrop' },
]

nativeTest(
  'plays Zenith and reconstructs the recorded rival through the local Ribbon server',
  async () => {
    const api = createApi({ ribbonEndpoint: '/ribbon/local' })
    const http = new Hono().route('/api', api)
    const ribbon = createRibbonServer({
      authenticate: (token) => api.findUserByToken(token) ?? null,
      experimentalGameSetup: true,
      sharedQuickPlay: true,
      experimentalZenithStandardMods: true,
      qpRivalDelayScale: 0,
    })
    const server = Bun.serve<RibbonSocketData>({
      hostname: '127.0.0.1',
      port: 0,
      fetch(request, server) {
        return new URL(request.url).pathname === '/ribbon/local'
          ? ribbon.upgrade(request, server)
          : http.fetch(request)
      },
      websocket: ribbon.websocket,
    })
    const engine = await loadHeadlessEngine(snapshotPath)
    const room = await connectHeadlessRoom(engine, { roomId: 'X-QP', port: server.port! })
    try {
      const mods = ['nohold', 'gravity', 'messy', 'volatile', 'doublehole', 'allspin'] as const
      const first = await room.startQuickPlay({ mods, tutorial: true })
      expect(first).toMatchObject({ phase: 'playing', quickPlay: { mods, submitted: false } })
      expect(room.exportReplay().options.tutorial).toBe(true)
      await expect(room.startQuickPlay()).rejects.toThrow('already starting or running')

      const held = room.advance(1, [
        { type: 'keydown', key: 'hold' },
        { type: 'keyup', key: 'hold' },
      ])
      expect(held.hold).toBeNull()
      expect(held.zenith).toMatchObject({ floor: 1, altitude: expect.any(Number) })
      expect(room.advance(1, drop).piecesPlaced).toBe(1)

      for (let attempt = 0; attempt < 100 && !room.status().quickPlay?.rival?.ended; attempt++) {
        await Bun.sleep(10)
      }
      expect(room.status()).toMatchObject({
        phase: 'playing',
        quickPlay: {
          rival: { ended: true, state: { piecesPlaced: 40, gameoverReason: 'garbagesmash' } },
          scoreboard: expect.any(Array),
        },
      })
      expect(room.status().quickPlay?.scoreboard.length).toBeGreaterThan(0)

      room.forfeit()
      expect(room.exportReplay().results.gameoverreason).toBe('forfeit')
      const second = await room.startQuickPlay()
      expect(second.gameId).not.toBe(first.gameId)
      expect(second.quickPlay?.mods).toEqual([])
      for (let turn = 0; turn < 100 && room.status().phase === 'playing'; turn++) {
        room.advance(1, drop)
      }
      expect(room.status()).toMatchObject({ phase: 'ended', outcome: 'topout' })
      expect(room.snapshot().gameoverReason).toBe('topout')
      const peer = await connectHeadlessRoom(engine, { roomId: 'X-QP', port: server.port! })
      try {
        const shared = await room.startQuickPlay()
        expect(shared.gameId).toBeGreaterThan(second.gameId!)
        // START is per player: the peer enters the round that is already live.
        expect(peer.status().phase).toBe('lobby')
        await peer.startQuickPlay()
        for (
          let attempt = 0;
          attempt < 100 && !peer.status().quickPlay?.scoreboard.length;
          attempt++
        ) {
          await Bun.sleep(10)
        }
        expect(peer.status().phase).toBe('playing')
        expect(peer.status().gameId).not.toBe(shared.gameId)
        expect(peer.status().quickPlay?.rival?.gameId).toBe(room.status().quickPlay?.rival?.gameId)
        expect(peer.status().quickPlay?.scoreboard).toHaveLength(3)
        expect(room.status().quickPlay?.scoreboard).toEqual(peer.status().quickPlay?.scoreboard)
        room.forfeit()
        expect(peer.advance(1, drop).piecesPlaced).toBe(1)
      } finally {
        peer.close()
      }
    } finally {
      room.close()
      server.stop(true)
    }
  },
)
