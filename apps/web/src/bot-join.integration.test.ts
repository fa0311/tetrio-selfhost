import { expect, test } from 'bun:test'
import { startServer } from './index'
import { decodeRibbonPacket, encodeRibbonCommand } from '@tetrio-selfhost/compatible-api/ribbon'

const LOOPBACK = '127.0.0.1'
const TIMEOUT_MS = 5000

function wsUrl(port: number, endpoint = '/ribbon/local'): string {
  return `ws://${LOOPBACK}:${port}${endpoint}`
}

/** Single-reader stdout capture: one reader per process, many waiters. */
function captureOutput(child: ReturnType<typeof Bun.spawn>) {
  const stdout = child.stdout
  if (!(stdout instanceof ReadableStream)) throw new Error('Bot stdout is not piped')
  const reader = stdout.getReader()
  const decoder = new TextDecoder()
  let output = ''
  let finished = false
  const pump = (async () => {
    try {
      for (;;) {
        const result = await reader.read()
        if (result.done) break
        output += decoder.decode(result.value, { stream: true })
      }
      output += decoder.decode()
    } finally {
      finished = true
    }
  })()
  return {
    async waitFor(pattern: RegExp, timeoutMs = TIMEOUT_MS): Promise<string> {
      const deadline = Date.now() + timeoutMs
      for (;;) {
        if (pattern.test(output)) return output
        if (finished) throw new Error(`Bot exited before printing ${pattern}: ${output}`)
        if (Date.now() > deadline) throw new Error(`Timed out waiting for ${pattern}: ${output}`)
        await Bun.sleep(25)
      }
    },
    async close(): Promise<string> {
      try {
        await reader.cancel()
      } catch {
        // Ignore cancellation races during teardown.
      }
      try {
        reader.releaseLock()
      } catch {
        // Ignore already-released locks.
      }
      await pump
      return output
    },
  }
}

async function readStderr(child: ReturnType<typeof Bun.spawn>): Promise<string> {
  const stderr = child.stderr
  if (!(stderr instanceof ReadableStream)) throw new Error('Bot stderr is not piped')
  const reader = stderr.getReader()
  const decoder = new TextDecoder()
  let output = ''
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      output += decoder.decode(result.value, { stream: true })
    }
    return output + decoder.decode()
  } finally {
    try {
      await reader.cancel()
    } catch {
      // Ignore cancellation races during teardown.
    }
    try {
      reader.releaseLock()
    } catch {
      // Ignore already-released locks.
    }
  }
}

/** Wait for a single Ribbon generic command on an open socket. */
function waitForCommand(
  socket: WebSocket,
  command: number,
  timeoutMs = TIMEOUT_MS,
  match?: (packet: ReturnType<typeof decodeRibbonPacket>) => boolean,
) {
  return new Promise<ReturnType<typeof decodeRibbonPacket>>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.removeEventListener('message', onMessage)
      reject(new Error(`Timed out waiting for command ${command}`))
    }, timeoutMs)
    const onMessage = (event: MessageEvent) => {
      let packet: ReturnType<typeof decodeRibbonPacket>
      try {
        packet = decodeRibbonPacket(new Uint8Array(event.data as ArrayBuffer))
      } catch {
        return
      }
      if (packet.code === 43 && packet.command === command && (!match || match(packet))) {
        clearTimeout(timer)
        socket.removeEventListener('message', onMessage)
        resolve(packet)
      }
    }
    socket.addEventListener('message', onMessage)
  })
}

async function openHostSocket(port: number, username: string): Promise<WebSocket> {
  const base = `http://${LOOPBACK}:${port}`
  const login = await fetch(`${base}/api/users/anonymousJoin`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ username }),
  })
  expect(login.status).toBe(200)
  const { token } = (await login.json()) as { token: string }
  const socket = new WebSocket(wsUrl(port))
  socket.binaryType = 'arraybuffer'
  await new Promise<void>((resolve, reject) => {
    socket.onopen = () => resolve()
    socket.onerror = () => reject(new Error('Loopback WebSocket connection failed'))
  })
  const hello = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Hello timeout')), TIMEOUT_MS)
    const onMessage = (event: MessageEvent) => {
      if (new Uint8Array(event.data as ArrayBuffer)[0] === 7) {
        clearTimeout(timer)
        socket.removeEventListener('message', onMessage)
        resolve()
      }
    }
    socket.addEventListener('message', onMessage)
  })
  socket.send(new Uint8Array([25]))
  await hello
  const authorized = waitForCommand(socket, 210)
  socket.send(encodeRibbonCommand(210, { token }, 1))
  expect((await authorized).data).toMatchObject({ success: true })
  return socket
}

test('passive example bot joins an existing mock room and survives relayed frames', async () => {
  // Experimental setup lets the host start the match so the bot also observes
  // game.ready/game.start over the same loopback server.
  const server = startServer({ html: '', scripts: [], warnings: [] }, 0, true)
  const port = server.port
  if (!port) throw new Error('Loopback server did not bind a port')
  expect(port).toBeGreaterThan(0)
  const sockets: WebSocket[] = []
  let bot: ReturnType<typeof Bun.spawn> | undefined
  try {
    const host = await openHostSocket(port, 'host')
    sockets.push(host)

    const created = waitForCommand(host, 128)
    host.send(encodeRibbonCommand(128, false, 2))
    const room = (await created).data as { room: { id: string } }
    expect(room.room.id).toMatch(/^[A-Z]{4}$/)

    bot = Bun.spawn([process.execPath, 'examples/join-room.ts', room.room.id, String(port)], {
      stdout: 'pipe',
      stderr: 'pipe',
    })
    const output = captureOutput(bot)

    // The bot prints exactly one join line; match it against the accumulated
    // stdout instead of assuming it arrives in the first chunk.
    // The host's own creation already queued a 1-player update, so wait
    // specifically for the 2-player update triggered by the bot's join.
    const roomUpdate = waitForCommand(
      host,
      138,
      TIMEOUT_MS,
      (packet) => ((packet.data as { players?: unknown[] }).players ?? []).length === 2,
    )
    expect(await output.waitFor(new RegExp(`Joined local mock room ${room.room.id}`))).toContain(
      `Joined local mock room ${room.room.id}`,
    )
    const update = (await roomUpdate).data as { id: string; players: unknown[] }
    expect(update.id).toBe(room.room.id)
    expect(update.players).toHaveLength(2)

    // Starting the match exercises the bot's game.ready/game.start logging.
    // Register listeners before sending so the broadcast cannot be missed.
    const ready = waitForCommand(host, 51)
    const started = waitForCommand(host, 52)
    host.send(encodeRibbonCommand(132, {}, 3))
    await started
    expect((await ready).data).toMatchObject({ players: expect.any(Array) })
    expect(await output.waitFor(/Mock game (ready|start) received/)).toMatch(
      /Mock game (ready|start) received/,
    )

    // The passive bot consumes replay opaquely: a relayed frame must neither
    // crash it nor disconnect it.
    host.send(encodeRibbonCommand(62, { gameid: 'local', frames: [{ frame: 7 }] }, 4))
    await Bun.sleep(250)
    expect(bot.exitCode).toBeNull()
    expect(bot.signalCode).toBeNull()
    await output.close()
  } finally {
    bot?.kill()
    if (bot) await bot.exited
    for (const socket of sockets) socket.close()
    server.stop(true)
  }
})

test('join-room example rejects an invalid room id without network access', async () => {
  const child = Bun.spawn([process.execPath, 'examples/join-room.ts', 'bogus', '3000'], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  try {
    const [stderr] = await Promise.all([readStderr(child), child.exited])
    expect(child.exitCode).not.toBe(0)
    expect(stderr).toMatch(/Usage: bun examples\/join-room\.ts ROOM/)
  } finally {
    child.kill()
    await child.exited
  }
})
