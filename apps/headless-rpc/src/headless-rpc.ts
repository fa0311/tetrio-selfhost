import {
  loadHeadlessEngine,
  type HeadlessGame,
  type HeadlessGameOptions,
  type HeadlessInput,
} from '@tetrio-selfhost/headless'
import {
  connectHeadlessRoom,
  type HeadlessQuickPlayMod,
  type HeadlessRoom,
} from '@tetrio-selfhost/headless/headless-room'
import { DEFAULT_PRESET_GAME_OPTIONS } from '@tetrio-selfhost/compatible-api/match'

const MAX_REQUEST_BYTES = 1024 * 1024

type RpcId = string | number | null
type RpcErrorCode = -32700 | -32600 | -32601 | -32602 | -32603 | -32000

type RpcResponse = { jsonrpc: '2.0'; id: RpcId } & (
  | { result: unknown }
  | { error: { code: RpcErrorCode; message: string } }
)

class RpcError extends Error {
  constructor(
    readonly code: RpcErrorCode,
    message: string,
  ) {
    super(message)
  }
}

const inputKeys = {
  moveLeft: true,
  moveRight: true,
  rotateCW: true,
  rotateCCW: true,
  rotate180: true,
  softDrop: true,
  hardDrop: true,
  hold: true,
} satisfies Record<HeadlessInput['key'], true>

const quickPlayMods = {
  nohold: true,
  gravity: true,
  messy: true,
  volatile: true,
  doublehole: true,
  allspin: true,
} satisfies Record<HeadlessQuickPlayMod, true>

const gameOptionTypes = {
  ...DEFAULT_PRESET_GAME_OPTIONS,
  version: 0,
  gameid: 0,
  username: '',
  seed: 0,
  hasgarbage: false,
} satisfies Required<Omit<HeadlessGameOptions, 'handling'>>

const handlingOptionTypes = {
  arr: 0,
  das: 0,
  dcd: 0,
  sdf: 0,
  safelock: false,
  cancel: false,
  may20g: false,
  irs: 'off',
  ihs: 'off',
} satisfies Required<NonNullable<HeadlessGameOptions['handling']>>

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isId(value: unknown): value is RpcId {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value))
  )
}

function isInputKey(value: unknown): value is HeadlessInput['key'] {
  return typeof value === 'string' && Object.hasOwn(inputKeys, value)
}

function matchesOption(
  defaults: Record<string, string | number | boolean>,
  key: string,
  value: unknown,
): boolean {
  return (
    Object.hasOwn(defaults, key) &&
    typeof value === typeof defaults[key] &&
    (typeof value !== 'number' || Number.isFinite(value))
  )
}

function isHandlingOptions(value: unknown): value is NonNullable<HeadlessGameOptions['handling']> {
  return (
    isObject(value) &&
    Object.entries(value).every(([key, option]) =>
      key === 'irs' || key === 'ihs'
        ? option === 'off' || option === 'hold' || option === 'tap'
        : matchesOption(handlingOptionTypes, key, option),
    )
  )
}

function isGameOptions(value: unknown): value is HeadlessGameOptions {
  return (
    isObject(value) &&
    Object.entries(value).every(([key, option]) =>
      key === 'handling' ? isHandlingOptions(option) : matchesOption(gameOptionTypes, key, option),
    )
  )
}

function readInputs(value: unknown): HeadlessInput[] | undefined {
  if (value === undefined) return
  if (!Array.isArray(value)) throw new RpcError(-32602, 'inputs must be an array')
  const entries: unknown[] = value
  let previousSubframe = 0
  return entries.map((entry) => {
    if (!isObject(entry)) throw new RpcError(-32602, 'Invalid headless input')
    const { key, type, subframe = 0 } = entry
    if (!isInputKey(key) || (type !== 'keydown' && type !== 'keyup')) {
      throw new RpcError(-32602, 'Invalid headless input')
    }
    if (
      typeof subframe !== 'number' ||
      !Number.isFinite(subframe) ||
      subframe < previousSubframe ||
      subframe >= 1
    ) {
      throw new RpcError(-32602, 'Input subframes must be ordered and in [0, 1)')
    }
    previousSubframe = subframe
    return { type, key, subframe }
  })
}

function readRoomOptions(
  params: Record<string, unknown>,
): Parameters<typeof connectHeadlessRoom>[1] {
  const { port, roomId, username } = params
  if (typeof roomId !== 'string' || roomId.length === 0) {
    throw new RpcError(-32602, 'roomId must be a nonempty string')
  }
  if (
    port !== undefined &&
    (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535)
  ) {
    throw new RpcError(-32602, 'port must be an integer in [1, 65535]')
  }
  if (username !== undefined && (typeof username !== 'string' || username.length === 0)) {
    throw new RpcError(-32602, 'username must be a nonempty string')
  }
  return { port, roomId, username }
}

function readQuickPlayOptions(
  params: Record<string, unknown>,
): NonNullable<Parameters<HeadlessRoom['startQuickPlay']>[0]> {
  if (Object.keys(params).some((key) => key !== 'mods' && key !== 'tutorial')) {
    throw new RpcError(-32602, 'Quick Play params accept only mods and tutorial')
  }
  const { mods, tutorial } = params
  if (
    mods !== undefined &&
    (!Array.isArray(mods) ||
      !mods.every(
        (mod: unknown): mod is HeadlessQuickPlayMod =>
          typeof mod === 'string' && Object.hasOwn(quickPlayMods, mod),
      ) ||
      new Set(mods).size !== mods.length)
  ) {
    throw new RpcError(-32602, 'mods must be an array of distinct Quick Play modifiers')
  }
  if (tutorial !== undefined && typeof tutorial !== 'boolean') {
    throw new RpcError(-32602, 'tutorial must be a boolean')
  }
  return { mods, tutorial }
}

async function* readRequests(): AsyncGenerator<Uint8Array | null> {
  const buffer = new Uint8Array(MAX_REQUEST_BYTES)
  let length = 0
  let oversized = false
  for await (const chunk of Bun.stdin.stream()) {
    for (let offset = 0; offset < chunk.length;) {
      const newline = chunk.indexOf(10, offset)
      const end = newline === -1 ? chunk.length : newline
      if (length + end - offset > buffer.length) oversized = true
      if (!oversized) {
        buffer.set(chunk.subarray(offset, end), length)
        length += end - offset
      }
      if (newline === -1) break
      yield oversized ? null : buffer.subarray(0, length)
      length = 0
      oversized = false
      offset = newline + 1
    }
  }
  if (oversized || length > 0) yield oversized ? null : buffer.subarray(0, length)
}

function errorResponse(id: RpcId, code: RpcErrorCode, message: string): RpcResponse {
  return { jsonrpc: '2.0', id, error: { code, message } }
}

const decoder = new TextDecoder('utf-8', { fatal: true })

async function handleRequest(
  line: Uint8Array | null,
  dispatch: (method: string, params: Record<string, unknown>) => Promise<unknown>,
): Promise<string | undefined> {
  if (line === null) {
    return JSON.stringify(errorResponse(null, -32700, 'Request line exceeds 1 MiB'))
  }

  let request: unknown
  try {
    request = JSON.parse(decoder.decode(line))
  } catch {
    return JSON.stringify(errorResponse(null, -32700, 'Parse error'))
  }
  if (!isObject(request) || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return JSON.stringify(errorResponse(null, -32600, 'Invalid Request'))
  }
  const { id, method, params = {} } = request
  if (id !== undefined && !isId(id)) {
    return JSON.stringify(errorResponse(null, -32600, 'Invalid Request'))
  }

  try {
    if (!isObject(params)) throw new RpcError(-32602, 'params must be an object')
    const result = await dispatch(method, params)
    if (id !== undefined) {
      return JSON.stringify({ jsonrpc: '2.0', id, result: result ?? null } satisfies RpcResponse)
    }
  } catch (error) {
    if (id === undefined) return
    if (error instanceof RpcError)
      return JSON.stringify(errorResponse(id, error.code, error.message))
    const message = error instanceof Error ? error.message : 'Internal error'
    return JSON.stringify(errorResponse(id, error instanceof RangeError ? -32602 : -32603, message))
  }
}

export async function runHeadlessRpc(snapshotPath?: string): Promise<void> {
  const engine = await loadHeadlessEngine(snapshotPath)
  let game: HeadlessGame | undefined
  let room: HeadlessRoom | undefined

  function activeGame() {
    const active = room ?? game
    if (!active) throw new RpcError(-32000, 'No active game')
    return active
  }

  async function closeRoom() {
    if (!room) return
    await room.close()
    room = undefined
  }

  async function dispatch(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'engine.info':
        return { clientBuild: engine.clientBuild }
      case 'game.create': {
        if (room) throw new RpcError(-32000, 'Close the active room before creating a game')
        const { options } = params
        if (options !== undefined && !isGameOptions(options)) {
          throw new RpcError(-32602, 'Invalid game options')
        }
        const created = await engine.createGame(options)
        const snapshot = created.snapshot()
        game = created
        return snapshot
      }
      case 'game.snapshot':
        return activeGame().snapshot()
      case 'game.advance': {
        const { frames } = params
        if (typeof frames !== 'number' || !Number.isInteger(frames) || frames < 1 || frames > 600) {
          throw new RpcError(-32602, 'frames must be an integer in [1, 600]')
        }
        const inputs = readInputs(params.inputs)
        return activeGame().advance(frames, inputs)
      }
      case 'game.exportReplay':
        return activeGame().exportReplay()
      case 'room.connect':
        if (room) throw new RpcError(-32000, 'A room is already active')
        room = await connectHeadlessRoom(engine, readRoomOptions(params))
        return room.status()
      case 'room.status':
        return room?.status() ?? null
      case 'room.startQuickPlay': {
        const options = readQuickPlayOptions(params)
        if (!room) throw new RpcError(-32000, 'No active room')
        return room.startQuickPlay(options)
      }
      case 'room.forfeit':
        if (!room) throw new RpcError(-32000, 'No active room')
        return room.forfeit()
      case 'room.close':
        return closeRoom()
      default:
        throw new RpcError(-32601, 'Method not found')
    }
  }

  try {
    for await (const line of readRequests()) {
      const response = await handleRequest(line, dispatch)
      if (response !== undefined) {
        await new Promise<void>((resolve, reject) => {
          process.stdout.write(response + '\n', (error) => {
            if (error) reject(error)
            else resolve()
          })
        })
      }
    }
  } finally {
    await closeRoom()
  }
}
