// Local mock bot: authenticates over loopback and creates a mock room.
// This never connects to the official service.
//
// Usage:
//   bun examples/create-room.ts [PORT] [private|public]
//
// PORT defaults to 3000. Rooms default to private so they stay out of the
// public listing; pass `public` to list the room under /api/rooms/.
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

const port = parsePort(process.argv[2], 3000)
const visibility = (process.argv[3] ?? 'private').toLowerCase()
if (visibility !== 'private' && visibility !== 'public') {
  fail('Usage: bun examples/create-room.ts [PORT] [private|public]')
}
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
  let packet: ReturnType<typeof decodeRibbonPacket>
  try {
    packet = decodeRibbonPacket(new Uint8Array(data as ArrayBuffer))
  } catch (error) {
    console.error(
      `Ignoring malformed Ribbon packet: ${error instanceof Error ? error.message : error}`,
    )
    return
  }
  if (packet.code === 7) {
    send(210, { token })
  } else if (packet.command === 210) {
    if ((packet.data as { success?: boolean })?.success) {
      // The mock server treats exactly `true` as public; anything else is private.
      send(128, visibility === 'public')
    } else {
      console.error('Mock authorization failed')
      socket.close()
    }
  } else if (packet.command === 128) {
    const result = packet.data as { success: boolean; room?: { id: string } }
    if (!result.success) {
      console.error('Room creation failed')
      socket.close()
      return
    }
    console.log(`Local mock room: ${result.room?.id}; press Ctrl-C to exit`)
  } else if (packet.command === 138) {
    console.log('Room state:', packet.data)
  } else if (packet.command === 149) {
    const chat = packet.data as { user?: { username?: string }; content?: unknown }
    console.log(`Chat from ${chat.user?.username ?? 'unknown'}: ${chat.content}`)
  } else if (packet.command === 51 || packet.command === 52) {
    console.log(packet.command === 51 ? 'Mock game ready received' : 'Mock game start received')
  }
}
