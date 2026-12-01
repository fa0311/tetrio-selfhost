import type {
  HeadlessEngine,
  HeadlessGame,
  HeadlessGameOptions,
  HeadlessRoomGame,
} from './headless'

export interface HeadlessRoomOptions {
  readonly roomId: string
  readonly port?: number
  readonly username?: string
}

type Outcome = 'winner' | 'lost' | 'topout' | 'forfeit' | 'aborted'

export interface HeadlessRoomStatus {
  readonly phase: 'lobby' | 'ready' | 'starting' | 'playing' | 'ended' | 'closed'
  readonly roomId: string
  readonly userId: string
  readonly gameId?: number
  readonly outcome?: Outcome
  readonly error?: string
}

export interface HeadlessRoom extends HeadlessGame {
  status(): HeadlessRoomStatus
  forfeit(): void
  close(): void
}

type State =
  | { phase: 'hello' | 'auth' | 'join' | 'lobby' }
  | { phase: 'ready' | 'starting'; gameId: number; options: HeadlessGameOptions }
  | { phase: 'playing'; gameId: number; game: HeadlessRoomGame }
  | { phase: 'ended'; gameId: number; game: HeadlessRoomGame; outcome: Outcome }
  | { phase: 'closed'; error?: string }

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {}
}

function readyPlayer(value: unknown, userId: string) {
  const { players } = record(value)
  if (!Array.isArray(players)) throw new Error('Invalid game.ready roster')
  const player = players.map(record).find((entry) => entry.userid === userId)
  if (!player) return undefined
  const options = record(player.options)
  const gameId = player.gameid
  if (
    typeof gameId !== 'number' ||
    !Number.isInteger(gameId) ||
    gameId < 0 ||
    gameId > 8191 ||
    options.gameid !== gameId ||
    typeof options.seed !== 'number'
  ) {
    throw new Error('Invalid game.ready options')
  }
  return { gameId, options: { ...options, gameid: gameId, seed: options.seed } }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export async function connectHeadlessRoom(
  engine: HeadlessEngine,
  {
    roomId: rawRoomId,
    port = 3000,
    username = `guest-bot-${crypto.randomUUID().slice(0, 8)}`,
  }: HeadlessRoomOptions,
): Promise<HeadlessRoom> {
  const roomId = rawRoomId.toUpperCase()
  if (!/^[A-Z]{4}$/.test(roomId)) throw new RangeError('Expected a four-letter custom room ID')
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new RangeError('Invalid port')
  if (!username.trim() || username.length > 32) throw new RangeError('Invalid username')

  const codec = engine.createRoomCodec()
  const http = `http://127.0.0.1:${port}`
  const signal = AbortSignal.timeout(5000)
  const [auth, discovery] = await Promise.all([
    fetch(`${http}/api/users/anonymousJoin`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ username }),
      redirect: 'error',
      signal,
    }),
    fetch(`${http}/api/server/ribbon`, { redirect: 'error', signal }),
  ])
  const { token, userid } = record(await auth.json())
  if (!auth.ok || typeof token !== 'string' || typeof userid !== 'string') {
    throw new Error(`Local anonymous login failed (HTTP ${auth.status})`)
  }
  const userId = userid
  const { endpoint } = record(await discovery.json())
  if (!discovery.ok || endpoint !== '/ribbon/local') {
    throw new Error('Expected this project’s local Ribbon endpoint')
  }

  const socket = new WebSocket(`ws://127.0.0.1:${port}${endpoint}`)
  socket.binaryType = 'arraybuffer'
  const joined = Promise.withResolvers<void>()
  const handshakeTimeout = setTimeout(() => shutdown('Local Ribbon handshake timed out'), 5000)
  const heartbeat = setInterval(() => {
    if (socket.readyState === WebSocket.OPEN) socket.send(new Uint8Array([9, 0, 0, 0, 0]))
  }, 20_000)
  let state: State = { phase: 'hello' }
  let sequence = 0

  function shutdown(error?: string) {
    if (state.phase === 'closed') return
    state = { phase: 'closed', error }
    clearTimeout(handshakeTimeout)
    clearInterval(heartbeat)
    joined.reject(new Error(error ?? 'Local Ribbon connection closed'))
    socket.close()
  }

  function send(command: Parameters<typeof codec.encode>[0], data: unknown) {
    socket.send(codec.encode(command, data, sequence + 1))
    sequence++
  }
  function publish(game: HeadlessRoomGame) {
    for (const attack of game.takeAttacks()) send('game.score', attack)
    socket.send(game.takeReplayPacket(sequence + 1))
    sequence++
  }

  async function receive(data: unknown) {
    if (!(data instanceof ArrayBuffer) || data.byteLength < 1 || data.byteLength > 1024 * 1024) {
      throw new Error('Invalid local Ribbon packet')
    }
    const bytes = new Uint8Array(data)
    if ((bytes[0] & 63) === 7 && state.phase === 'hello') {
      state = { phase: 'auth' }
      send('server.authorize', { token })
      return
    }
    if ((bytes[0] & 63) !== 43) return
    const command = bytes[bytes[0] & 128 ? 4 : 1]
    switch (command) {
      case 210:
        if (state.phase !== 'auth') return
        if (record(codec.decode(bytes)).success !== true)
          throw new Error('Ribbon authorization failed')
        state = { phase: 'join' }
        send('room.join', roomId)
        break
      case 129: {
        if (state.phase !== 'join') return
        const response = record(codec.decode(bytes))
        if (response.success !== true || response.id !== roomId) {
          throw new Error(typeof response.error === 'string' ? response.error : 'Room join failed')
        }
        state = { phase: 'lobby' }
        clearTimeout(handshakeTimeout)
        joined.resolve()
        break
      }
      case 51: {
        if (state.phase !== 'lobby' && state.phase !== 'ended') return
        const ready = readyPlayer(codec.decode(bytes), userId)
        if (ready) state = { phase: 'ready', ...ready }
        break
      }
      case 52: {
        if (state.phase !== 'ready') return
        const starting: State = { ...state, phase: 'starting' }
        state = starting
        const game = await engine.createRoomGame(starting.options)
        if (state !== starting) return
        state = { phase: 'playing', gameId: starting.gameId, game }
        publish(game)
        break
      }
      case 64: {
        if (state.phase !== 'playing') return
        const { iges } = record(codec.decode(bytes))
        if (!Array.isArray(iges)) throw new Error('Invalid game.replay.ige payload')
        state.game.queueInteractions(iges)
        break
      }
      case 56:
        if (state.phase === 'playing') {
          state.game.end('disconnect')
          state = { ...state, phase: 'ended', outcome: 'aborted' }
        } else if (state.phase === 'ready' || state.phase === 'starting') {
          state = { phase: 'lobby' }
        }
        break
      case 57: {
        if (state.phase === 'ready' || state.phase === 'starting') {
          state = { phase: 'lobby' }
          return
        }
        if (state.phase !== 'playing') return
        const { scoreboard } = record(codec.decode(bytes))
        const mine = Array.isArray(scoreboard)
          ? scoreboard.map(record).find((entry) => entry.id === userId)
          : undefined
        const won = mine?.alive === true
        state.game.end(won ? 'winner' : 'disconnect')
        state = { ...state, phase: 'ended', outcome: won ? 'winner' : 'lost' }
        if (won) publish(state.game)
        break
      }
    }
  }

  socket.onopen = () => socket.send(new Uint8Array([25]))
  socket.onmessage = ({ data }) =>
    void receive(data).catch((error: unknown) => shutdown(message(error)))
  socket.onerror = () => shutdown('Local Ribbon connection failed')
  socket.onclose = () => shutdown('Local Ribbon socket closed')
  await joined.promise

  function game(): HeadlessRoomGame {
    if (state.phase !== 'playing' && state.phase !== 'ended') {
      throw new Error('Room does not have a started game')
    }
    return state.game
  }

  return {
    status() {
      const { phase } = state
      if (phase === 'hello' || phase === 'auth' || phase === 'join') {
        throw new Error('Room handshake is incomplete')
      }
      return {
        phase,
        roomId,
        userId,
        gameId: 'gameId' in state ? state.gameId : undefined,
        outcome: 'outcome' in state ? state.outcome : undefined,
        error: 'error' in state ? state.error : undefined,
      }
    },
    snapshot: () => game().snapshot(),
    exportReplay: () => game().exportReplay(),
    advance(frames, inputs) {
      if (state.phase !== 'playing') throw new Error('Room game is not running')
      const next = state.game.advance(frames, inputs)
      try {
        publish(state.game)
      } catch (error) {
        shutdown(message(error))
        throw error
      }
      if (!next.playing) state = { ...state, phase: 'ended', outcome: 'topout' }
      return next
    },
    forfeit() {
      if (state.phase !== 'playing') throw new Error('Room game is not running')
      state.game.end('forfeit')
      try {
        send('game.forfeit', null)
        publish(state.game)
        state = { ...state, phase: 'ended', outcome: 'forfeit' }
      } catch (error) {
        shutdown(message(error))
        throw error
      }
    },
    close: () => shutdown(),
  }
}
