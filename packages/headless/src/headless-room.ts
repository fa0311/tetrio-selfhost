import { RIVAL_BOT_USERID } from '@tetrio-selfhost/compatible-api/qp-rival'
import type {
  HeadlessEngine,
  HeadlessGame,
  HeadlessGameOptions,
  HeadlessGameState,
  HeadlessRoomGame,
} from './headless'

export interface HeadlessRoomOptions {
  readonly roomId: string
  readonly port?: number
  readonly username?: string
}

type Outcome = 'winner' | 'lost' | 'topout' | 'forfeit' | 'aborted' | 'finished'
const QUICK_PLAY = 'X-QP'
const quickPlayMods = ['nohold', 'gravity', 'messy', 'volatile', 'doublehole', 'allspin'] as const
export type HeadlessQuickPlayMod = (typeof quickPlayMods)[number]

export interface HeadlessQuickPlayOptions {
  readonly mods?: readonly HeadlessQuickPlayMod[]
  readonly tutorial?: boolean
}

interface QuickPlayStatus {
  readonly mods: readonly HeadlessQuickPlayMod[]
  readonly rival?: {
    readonly gameId: number
    readonly state?: HeadlessGameState
    readonly ended: boolean
  }
  readonly scoreboard: readonly unknown[]
  readonly submitted: false
}

export interface HeadlessRoomStatus {
  readonly phase: 'lobby' | 'ready' | 'starting' | 'playing' | 'ended' | 'closed'
  readonly roomId: string
  readonly userId: string
  readonly gameId?: number
  readonly outcome?: Outcome
  readonly error?: string
  readonly quickPlay?: QuickPlayStatus
}

export interface HeadlessRoom extends HeadlessGame {
  status(): HeadlessRoomStatus
  startQuickPlay(options?: HeadlessQuickPlayOptions): Promise<HeadlessRoomStatus>
  forfeit(): void
  close(): void
}

interface GameSetup {
  gameId: number
  options: HeadlessGameOptions & { readonly zenith?: boolean }
}

type State =
  | { phase: 'hello' | 'auth' | 'join' | 'lobby' }
  | ({ phase: 'ready' | 'starting' } & GameSetup)
  | { phase: 'playing'; gameId: number; game: HeadlessRoomGame }
  | { phase: 'ended'; gameId: number; game: HeadlessRoomGame; outcome: Outcome }
  | { phase: 'closed'; error?: string }

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : {}
}

function gameSetup(player: Record<string, unknown>): GameSetup {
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
  return {
    gameId,
    options: { ...options, gameid: gameId, seed: options.seed, zenith: options.zenith === true },
  }
}

function readyPlayer(value: unknown, userId: string) {
  const { players } = record(value)
  if (!Array.isArray(players)) throw new Error('Invalid game.ready roster')
  const player = players.map(record).find((entry) => entry.userid === userId)
  return player ? gameSetup(player) : undefined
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
  const isQuickPlay = roomId === QUICK_PLAY
  if (!isQuickPlay && !/^[A-Z]{4}$/.test(roomId)) {
    throw new RangeError('Expected a four-letter custom room ID or X-QP')
  }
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
  let quickPlay: QuickPlayStatus | undefined
  // The rival is followed from the lobby too: a round can already be running
  // when this player enters it, and the server does not repeat its board.
  let rival:
    | {
        gameId: number
        game: HeadlessRoomGame
        hasSnapshot: boolean
        status: NonNullable<NonNullable<HeadlessRoomStatus['quickPlay']>['rival']>
      }
    | undefined
  let rivalSetup: object | undefined
  let entry:
    | {
        mods: readonly HeadlessQuickPlayMod[]
        done: ReturnType<typeof Promise.withResolvers<HeadlessRoomStatus>>
        timer: ReturnType<typeof setTimeout>
      }
    | undefined

  function completeEntry(error?: string) {
    if (!entry) return
    const { timer, done } = entry
    entry = undefined
    clearTimeout(timer)
    if (error) done.reject(new Error(error))
    else done.resolve(status())
  }

  function shutdown(error?: string) {
    if (state.phase === 'closed') return
    state = { phase: 'closed', error }
    clearTimeout(handshakeTimeout)
    clearInterval(heartbeat)
    completeEntry(error ?? 'Local Ribbon connection closed')
    joined.reject(new Error(error ?? 'Local Ribbon connection closed'))
    socket.close()
  }

  function send(command: Parameters<typeof codec.encode>[0], data: unknown) {
    socket.send(codec.encode(command, data, sequence + 1))
    sequence++
  }
  function publish(game: HeadlessRoomGame) {
    for (const attack of game.takeAttacks()) {
      if (!isQuickPlay) send('game.score', attack)
    }
    socket.send(game.takeReplayPacket(sequence + 1))
    sequence++
  }

  async function begin(setup: ReturnType<typeof gameSetup>) {
    const starting: State = { ...setup, phase: 'starting' }
    state = starting
    const game = await engine.createRoomGame(starting.options)
    if (state !== starting) return
    state = { phase: 'playing', gameId: starting.gameId, game }
    publish(game)
    completeEntry()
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
      case 48: {
        if (!entry) return
        const { success, error } = record(codec.decode(bytes))
        if (success === false) {
          completeEntry(typeof error === 'string' ? error : 'Quick Play start rejected')
        }
        break
      }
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
        if (isQuickPlay) return
        if (state.phase !== 'lobby' && state.phase !== 'ended') return
        const ready = readyPlayer(codec.decode(bytes), userId)
        if (ready) state = { phase: 'ready', ...ready }
        break
      }
      case 52: {
        if (state.phase !== 'ready') return
        await begin(state)
        break
      }
      case 63: {
        if (!isQuickPlay) return
        const player = record(record(codec.decode(bytes)).player)
        if (player.userid === userId && (state.phase === 'lobby' || state.phase === 'ended')) {
          const setup = gameSetup(player)
          if (setup.options.zenith !== true) throw new Error('Expected Zenith game options')
          const mods = record(player.options).zenith_mods
          quickPlay = {
            mods: Array.isArray(mods)
              ? mods.filter((mod): mod is HeadlessQuickPlayMod =>
                  quickPlayMods.some((known) => mod === known),
                )
              : [],
            scoreboard: [],
            submitted: false,
            ...(rival && { rival: rival.status }),
          }
          await begin(setup)
        } else if (player.userid === RIVAL_BOT_USERID) {
          const setup = gameSetup(player)
          const pending = (rivalSetup = setup)
          rival = undefined
          if (quickPlay) quickPlay = { ...quickPlay, rival: undefined }
          const game = await engine.createRoomGame(setup.options)
          if (rivalSetup === pending) {
            rival = {
              gameId: setup.gameId,
              game,
              hasSnapshot: false,
              status: { gameId: setup.gameId, ended: false },
            }
            if (quickPlay) quickPlay = { ...quickPlay, rival: rival.status }
          }
        }
        break
      }
      case 61: {
        if (!isQuickPlay) return
        const { sb } = record(codec.decode(bytes))
        if (!Array.isArray(sb)) return
        // The server empties the scoreboard when it retires a round.
        if (!sb.length && state.phase !== 'playing') {
          rival = undefined
          rivalSetup = undefined
        }
        if (quickPlay && state.phase === 'playing') quickPlay = { ...quickPlay, scoreboard: sb }
        break
      }
      case 62: {
        if (!rival?.hasSnapshot) return
        const replay = record(codec.decode(bytes))
        if (replay.gameid === rival.gameId && Array.isArray(replay.frames)) {
          const state = rival.game.playReplayPacket(replay)
          rival.status = { gameId: rival.gameId, state, ended: !state.playing }
          if (quickPlay) quickPlay = { ...quickPlay, rival: rival.status }
        }
        break
      }
      case 65: {
        if (!rival) return
        const { gameid, data: snapshot } = record(codec.decode(bytes))
        if (
          gameid === rival.gameId &&
          !rival.hasSnapshot &&
          typeof record(snapshot).frame === 'number'
        ) {
          const state = rival.game.restoreReplayState(snapshot)
          rival.hasSnapshot = true
          rival.status = { gameId: rival.gameId, state, ended: !state.playing }
          if (quickPlay) quickPlay = { ...quickPlay, rival: rival.status }
        }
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
        completeEntry('Quick Play aborted before start')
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
  let incoming = Promise.resolve()
  socket.onmessage = ({ data }) => {
    incoming = incoming
      .then(async () => {
        if (state.phase !== 'closed') await receive(data)
      })
      .catch((error: unknown) => shutdown(message(error)))
  }
  socket.onerror = () => shutdown('Local Ribbon connection failed')
  socket.onclose = () => shutdown('Local Ribbon socket closed')
  await joined.promise

  function game(): HeadlessRoomGame {
    if (state.phase !== 'playing' && state.phase !== 'ended') {
      throw new Error('Room does not have a started game')
    }
    return state.game
  }

  function status(): HeadlessRoomStatus {
    const { phase } = state
    if (phase === 'hello' || phase === 'auth' || phase === 'join') {
      throw new Error('Room handshake is incomplete')
    }
    return {
      phase: entry ? 'starting' : phase,
      roomId,
      userId,
      gameId: 'gameId' in state ? state.gameId : undefined,
      outcome: 'outcome' in state ? state.outcome : undefined,
      error: 'error' in state ? state.error : undefined,
      quickPlay: quickPlay && structuredClone(quickPlay),
    }
  }

  return {
    status,
    async startQuickPlay({ mods = [], tutorial = false } = {}) {
      if (!isQuickPlay) throw new Error('Join X-QP before starting Quick Play')
      if (entry || (state.phase !== 'lobby' && state.phase !== 'ended')) {
        throw new Error('A Quick Play game is already starting or running')
      }
      if (
        !Array.isArray(mods) ||
        mods.length > quickPlayMods.length ||
        new Set(mods).size !== mods.length ||
        !Array.from(mods).every((mod) => quickPlayMods.includes(mod)) ||
        typeof tutorial !== 'boolean'
      ) {
        throw new TypeError('Invalid Quick Play options')
      }
      const done = Promise.withResolvers<HeadlessRoomStatus>()
      const timer = setTimeout(() => shutdown('Quick Play start timed out'), 5000)
      entry = { mods: [...mods], done, timer }
      try {
        send('game.enter', { mods: entry.mods, tutorial })
      } catch (error) {
        shutdown(message(error))
      }
      return done.promise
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
      if (!next.playing) {
        state = {
          ...state,
          phase: 'ended',
          outcome: !isQuickPlay || next.gameoverReason === 'topout' ? 'topout' : 'finished',
        }
      }
      return next
    },
    forfeit() {
      if (state.phase !== 'playing') throw new Error('Room game is not running')
      state.game.end('forfeit')
      try {
        if (!isQuickPlay) send('game.forfeit', null)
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
