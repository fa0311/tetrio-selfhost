import { expect, test } from 'bun:test'
import { RIVAL_BOT_USERID } from '@tetrio-selfhost/compatible-api/qp-rival'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
} from '@tetrio-selfhost/compatible-api/ribbon'

/** Loopback-only integration: never print replay bytes or captured identities. */
test('Quick Play rival sends a correctly framed replay over a real websocket', async () => {
  const ribbon = createRibbonServer({
    experimentalGameSetup: true,
    qpRivalDelayScale: 0.001,
    authenticate: (token) =>
      token === 'fixture-token' ? { id: '000000000000000000000001', username: 'Player' } : null,
  })
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, s) {
      return ribbon.upgrade(req, s) ?? new Response('not found', { status: 404 })
    },
    websocket: ribbon.websocket,
  })
  let socket: WebSocket | undefined
  try {
    socket = new WebSocket(`ws://127.0.0.1:${server.port}/ribbon/`)
    socket.binaryType = 'arraybuffer'
    const ws = socket
    const result = await new Promise<{
      enterCount: number
      snapshotBeforeReplay: boolean
      validExtension: boolean
      rivalGameIdMatches: boolean
      increasingIds: boolean
    }>((resolve, reject) => {
      let handshaken = false
      let finished = false
      let enterCount = 0
      let rivalGameId: number | undefined
      let snapshotId: number | undefined
      const timer = setTimeout(() => finish(new Error('Timed out waiting for local replay')), 3000)
      function cleanup() {
        clearTimeout(timer)
        ws.removeEventListener('open', onOpen)
        ws.removeEventListener('message', onMessage)
        ws.removeEventListener('error', onError)
        ws.removeEventListener('close', onClose)
      }
      function finish(
        error?: Error,
        value?: {
          enterCount: number
          snapshotBeforeReplay: boolean
          validExtension: boolean
          rivalGameIdMatches: boolean
          increasingIds: boolean
        },
      ) {
        if (finished) return
        finished = true
        cleanup()
        if (error) reject(error)
        else resolve(value!)
      }
      function onOpen() {
        try {
          ws.send(new Uint8Array([25]))
        } catch {
          finish(new Error('Failed to start local websocket handshake'))
        }
      }
      function onMessage(event: MessageEvent) {
        try {
          const packet = new Uint8Array(event.data as ArrayBuffer)
          if (!handshaken && (packet[0]! & 63) === 7) {
            handshaken = true
            ws.send(encodeRibbonCommand(210, { token: 'fixture-token' }, 1))
            ws.send(encodeRibbonCommand(129, 'X-QP', 2))
            ws.send(encodeRibbonCommand(48, { mods: [], tutorial: true }, 3))
            return
          }
          if ((packet[0]! & 63) !== 43 || (packet[0]! & 0x80) === 0 || packet.length < 6) return
          const packetId = (packet[1]! << 16) | (packet[2]! << 8) | packet[3]!
          if (packet[4] === 63) {
            enterCount += 1
            const data = decodeRibbonPacket(packet).data as {
              player?: { userid?: unknown; gameid?: unknown }
            }
            if (
              data.player?.userid === RIVAL_BOT_USERID &&
              typeof data.player.gameid === 'number'
            ) {
              rivalGameId = data.player.gameid
            }
          } else if (packet[4] === 65) {
            snapshotId = packetId
          } else if (packet[4] === 62) {
            const tag = packet[5]!
            const typeOffset =
              tag === 0xc7
                ? 7
                : tag === 0xc8
                  ? 8
                  : tag === 0xc9
                    ? 10
                    : tag >= 0xd4 && tag <= 0xd8
                      ? 6
                      : undefined
            const bodyLength =
              tag === 0xc7
                ? packet[6]
                : tag === 0xc8 && packet.length >= 8
                  ? (packet[6]! << 8) | packet[7]!
                  : tag === 0xc9 && packet.length >= 10
                    ? new DataView(packet.buffer, packet.byteOffset + 6, 4).getUint32(0)
                    : tag >= 0xd4 && tag <= 0xd8
                      ? 1 << (tag - 0xd4)
                      : undefined
            const validExtension =
              typeOffset !== undefined &&
              bodyLength !== undefined &&
              bodyLength >= 2 &&
              packet.length === typeOffset + 1 + bodyLength &&
              packet[typeOffset] === 10
            const decodedId = validExtension
              ? (packet[typeOffset! + 1]! << 5) | (packet[typeOffset! + 2]! >>> 3)
              : undefined
            finish(undefined, {
              enterCount,
              snapshotBeforeReplay: snapshotId !== undefined,
              validExtension,
              rivalGameIdMatches: rivalGameId !== undefined && decodedId === rivalGameId,
              increasingIds: snapshotId !== undefined && packetId > snapshotId,
            })
          }
        } catch {
          finish(new Error('Failed to process local websocket packet'))
        }
      }
      function onError() {
        finish(new Error('Local websocket error'))
      }
      function onClose() {
        finish(new Error('Local websocket closed before replay'))
      }
      ws.addEventListener('open', onOpen)
      ws.addEventListener('message', onMessage)
      ws.addEventListener('error', onError)
      ws.addEventListener('close', onClose)
    })
    expect(result).toEqual({
      enterCount: 2,
      snapshotBeforeReplay: true,
      validExtension: true,
      rivalGameIdMatches: true,
      increasingIds: true,
    })
  } finally {
    try {
      socket?.close()
    } catch {
      // Preserve the original test failure while still stopping the server.
    }
    try {
      server.stop(true)
    } catch {
      // Cleanup must not replace the original test result.
    }
  }
})
