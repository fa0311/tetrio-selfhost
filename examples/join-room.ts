// Passive local mock bot: joins a room and ignores opaque replay messages.
// It does not play the game and never connects to the official service.
//
// Usage:
//   bun examples/join-room.ts ROOM [PORT]
//
// ROOM is the 4-letter room id printed by create-room.ts. PORT defaults to 3000.
import { decodeRibbonPacket, encodeRibbonCommand } from '../packages/compatible-api/src/ribbon'
import {
  authenticateLocalBot,
  createSequence,
  discoverRibbonEndpoint,
  fail,
  httpOrigin,
  openRibbonSocket,
  parsePort,
  RIBBON_HELLO,
} from './local-bot'

const roomId = (process.argv[2] ?? '').toUpperCase()
const port = parsePort(process.argv[3], 3000)
if (!/^[A-Z]{4}$/.test(roomId)) fail('Usage: bun examples/join-room.ts ROOM [PORT]')
const origin = httpOrigin(port)
const nextId = createSequence()

const token = await authenticateLocalBot(origin, port)
const endpoint = await discoverRibbonEndpoint(origin, port)
const socket = openRibbonSocket(port, endpoint)

function send(command: number, data: unknown): void {
  socket.send(encodeRibbonCommand(command, data, nextId()))
}

socket.onopen = () => socket.send(RIBBON_HELLO)
socket.onerror = () => console.error('Local Ribbon connection failed')
socket.onclose = () => console.log('Disconnected')
socket.onmessage = ({ data }) => {
  const bytes = new Uint8Array(data as ArrayBuffer)
  if (!bytes.length) {
    console.error('Ignoring empty Ribbon packet')
    return
  }
  const code = bytes[0]! & 63
  const hasId = (bytes[0]! & 128) !== 0
  const offset = hasId ? 4 : 1
  // NetCodec replay frames (command 62) can carry MessagePack extensions that
  // a generic decoder cannot round-trip. Consume them opaquely so the bot stays
  // connected while another player is active instead of crashing on decode.
  if (code === 43 && bytes.length > offset && bytes[offset] === 62) return
  let packet: ReturnType<typeof decodeRibbonPacket>
  try {
    packet = decodeRibbonPacket(bytes)
  } catch (error) {
    console.error(
      `Ignoring malformed Ribbon packet: ${error instanceof Error ? error.message : error}`,
    )
    return
  }
  if (packet.code === 7) {
    send(210, { token })
  } else if (packet.command === 210) {
    if ((packet.data as { success?: boolean })?.success) send(129, roomId)
    else {
      console.error('Mock authorization failed')
      socket.close()
    }
  } else if (packet.command === 129) {
    const result = packet.data as { success?: boolean; id?: string }
    if (result.success === false) {
      console.error('Room join failed')
      socket.close()
      return
    }
    console.log(`Joined local mock room ${result.id ?? roomId}; press Ctrl-C to exit`)
  } else if (packet.command === 138) {
    console.log('Room state:', packet.data)
  } else if (packet.command === 149) {
    const chat = packet.data as { user?: { username?: string }; content?: unknown }
    console.log(`Chat from ${chat.user?.username ?? 'unknown'}: ${chat.content}`)
  } else if (packet.command === 51 || packet.command === 52) {
    console.log(packet.command === 51 ? 'Mock game ready received' : 'Mock game start received')
  }
}
