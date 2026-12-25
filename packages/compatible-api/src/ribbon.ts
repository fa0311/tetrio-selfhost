import { Packr, Unpackr } from 'msgpackr'
import { parseSelfReportedAttack } from './attack-report'
import { parseSelfReportedStats, type SelfReportedStats } from './stats-report'
import { buildMockIncomingGarbage } from './garbage'
import { buildMockMatch } from './match'
import {
  applyRoomConfigEntries,
  defaultRoomConfig,
  snapshotRoomConfig,
  type RoomConfigState,
} from './room-config'
import {
  RIVAL_BOT_USERID,
  RIVAL_BOT_USERNAME,
  buildRivalTowerOptions,
  buildScoreboardRow,
  rivalAltitudeAt,
  rivalRankAt,
  scheduleRivalStream,
} from './qp-rival'
import { detectReplayEndReason, isLossReason } from './replay-end'
import { buildMockGameEnd, buildMockMultiGameEnd, type MockGameEnd } from './result'

/** Experimental, in-memory Ribbon subset; room and game payloads are mock shapes. */
type QuickPlayPlayer = Omit<
  ReturnType<typeof buildMockMatch>['ready']['players'][number],
  'options'
> & { options: ReturnType<typeof buildRivalTowerOptions> }

export interface RibbonUser {
  id: string
  username: string
  role?: 'user' | 'bot' | 'anon'
}
export interface RoomStore {
  create(id: string, config: RoomConfigState): boolean
  get(id: string): RoomConfigState | undefined
  save(id: string, config: RoomConfigState): void
}

export interface RibbonOptions {
  roomStore?: RoomStore
  /** Mock default accepts any nonempty token as both id and username. Supply real verification for untrusted networks. */
  authenticate?: (token: string) => RibbonUser | null
  maxPacketBytes?: number
  maxRoomSize?: number
  /**
   * Receives one line per Ribbon command received or sent, for debugging a
   * match. Payloads are truncated; replay frames are summarised by size.
   */
  trace?: (line: string) => void
  /** Opt in to unverified engine-fallback game.ready/start, without simulation. */
  experimentalGameSetup?: boolean
  /** Start one Zenith match for the eligible players in the Quick Play lobby. */
  sharedQuickPlay?: boolean
  /**
   * Opt-in local self-reported garbage experiment. Requires
   * experimentalGameSetup; the original active players of a non-system
   * custom room with at least 2 of them become eligible. This is a client self-report and is
   * cheat-able: the server never claims authoritative attack validation.
   */
  experimentalSelfReportedAttacks?: boolean
  /**
   * Opt-in local-only Quick Play NO HOLD practice fragment. Requires
   * experimentalGameSetup. When true, Quick Play cmd48 additionally accepts
   * exactly `mods: ['nohold']` (own data string, length 1) and replies with
   * `zenith_mods: ['nohold']` plus `display_hold: false`. Other mod shapes
   * stay unsupported unless separately enabled. No tower/enemy, scoring, persistence, ranks,
   * or official option proof.
   */
  experimentalZenithNohold?: boolean
  /** Opt-in local-only GRAVITY practice fragment; no authoritative rules or scoring. */
  experimentalZenithGravity?: boolean
  /**
   * Opt-in local-only standard-mods practice fragments (explicit serve-only,
   * requires experimentalGameSetup). When true, Quick Play cmd48 additionally
   * accepts nonempty fresh arrays of {nohold,gravity,messy,volatile,
   * doublehole,allspin} at most once each (max 6, any order) and maps each
   * entry to a local client boolean in cmd63. These are deliberately local,
   * unverified client config fragments: no authoritative tower/score/result/
   * opponent/ranking/persistence, no claim of complete/official combinations,
   * and no guarantee the client performs any effect.
   */
  experimentalZenithStandardMods?: boolean
  /**
   * Delay-scale override for the virtual Quick Play rival live stream
   * (tests only; multiplies the recorded pacing, 0 runs flat-out).
   * Invalid values fall back to real-time pacing.
   */
  qpRivalDelayScale?: number
}
/** Fields observed in the bundled client's public-room listing, not a complete API schema. */
export interface PublicRoomListing {
  readonly id: string
  readonly name: string
  readonly players: number
  readonly count: number
  readonly userLimit: number
  readonly type: 'custom'
  readonly state: 'ingame' | 'lobby'
  readonly userRankLimit: 'z'
  readonly allowAnonymous: true
  readonly allowUnranked: true
}

export interface RibbonSocket {
  data: RibbonSocketData
  send(data: Uint8Array): unknown
  close(code?: number, reason?: string): unknown
}
export interface RibbonSocketData {
  ribbon?: Connection
}
interface Connection {
  socket: RibbonSocket
  hello: boolean
  user?: RibbonUser
  room?: string
  bracket?: 'player' | 'spectator'
  received: number
  sent: number
  ribbonid: Uint8Array
  tokenid: Uint8Array
}
interface Room {
  id: string
  host: Connection
  members: Set<Connection>
  playing: boolean
  /** Invalidates in-flight native replay delivery across aborts and starts. */
  generation?: symbol
  /**
   * Separate room.update (138) revision, independent of the match lifecycle
   * generation. Bumped on every guardedUpdate that passes its caller guard;
   * the in-flight 138 fan-out aborts when it is superseded, so pure
   * membership changes (join/leave/bracket) converge on the newest snapshot
   * without touching generation, gameids, or timers.
   */
  updateRevision?: symbol
  public: boolean
  /** System lobby marker. Only 'qp' is used: the strictly local X-QP lobby. */
  system?: 'qp'
  /**
   * Stored room settings (room config screen). New rooms start at the
   * DEFAULT preset; the host merges validated cmd137 entries into it.
   * Custom starts build game.ready from these game rules.
   */
  roomConfig: RoomConfigState
  /** Monotonic non-reused 13-bit game IDs for experimental custom and QP starts. */
  nextGameId?: number
  /**
   * Virtual Quick Play rival. Present in the lobby roster and in versus
   * match bookkeeping only; never a transport. It is not in `members`,
   * never host, and never sent to.
   */
  qpBot?: Connection
  /**
   * Lifecycle binding for the prerecorded Quick Play rival stream. The
   * cancel closure belongs to one specific QP match generation only; it is
   * invoked when that match retires and never for a newer generation.
   * Custom matches never set these fields.
   */
  qpRivalCancel?: () => void
  qpRivalMatch?: Room['match']
  qpRivalGeneration?: symbol
  /** Allocations remain reserved for the whole experimental match, including departures. */
  match?: {
    gameids: Map<Connection, number>
    active: Set<Connection>
    /** Recognized self-reported losses in order, for 3..16 FFA ranking. */
    eliminated: Connection[]
    /** When the match was created and when each eliminated player lost (`performance.now()`). */
    startedAt?: number
    lostAt?: Map<Connection, number>
    /** Each pair remains eligible only until its first scope or scope stop. */
    early: Map<Connection, Set<Connection>>
    quickPlay?: {
      /** Tower seed of the round; players who enter later climb the same tower. */
      seed: number
      players: Map<Connection, QuickPlayPlayer>
      viewers: Set<Connection>
      history: Map<Connection, { bytes: number; packets: Uint8Array[] }>
      altitude: Map<Connection, number>
    }
    /**
     * Custom rooms only: what a member who joined after the start needs to
     * watch the match. `players` are the `game.ready` entries, `history` the
     * replay frames each player has sent so far, and `viewers` the members
     * watching, each with the boards that entered its view with their history.
     * `present` are the members who were in the room at the start and so
     * received `game.ready`; everyone else must ask to watch first.
     */
    spectate?: {
      present: Set<Connection>
      players: Map<Connection, unknown>
      history: Map<Connection, { bytes: number; packets: Uint8Array[] }>
      viewers: Map<Connection, Set<Connection>>
    }
    /** Match-scoped self-reported garbage for custom 1v1 and shared Quick Play. */
    attack?: {
      /** Next outgoing ige id per recipient, shared by target + garbage. */
      nextIgeId: Map<Connection, number>
      /** Sources with target unicast in flight or sent. */
      targetAssigned: Set<Connection>
      /** Sources whose target unicast has returned successfully. */
      targetReady: Set<Connection>
      /** Last accepted interaction id per source (strictly increasing). */
      lastIid: Map<Connection, number>
      /** Rate window per source for the <=20 per 1s cap. */
      window: Map<Connection, { start: number; count: number }>
    }
    /**
     * Latest self-reported end-of-match statistics per original player.
     * Match-scoped like `attack`: vanishes with `match`, so no cross-match
     * leaks. Cheat-able client self-report merged into mock results only;
     * never authoritative. Latest report per connection wins.
     */
    finalStats?: Map<Connection, SelfReportedStats>
  }
  /**
   * Experimental 1v1 post-result grace: at most one cmd62 end frame per
   * eligible original player, keyed by the same Connection object with the
   * allocated ext10 gameid and the single accepted terminal reason.
   * The native topout/forfeit result grants the survivor a `winner` slot;
   * the explicit forfeit result grants the survivor a `winner` slot and the
   * forfeiter a `forfeit` slot. Consumed after validation and before the
   * relay attempt. Cleared per-connection on leave/spectator change and
   * wholly on host abort, any new match, or room deletion. Never resurrects
   * play/scope and never re-emits 57.
   */
  postResult?: Map<Connection, { gameid: number; reason: 'winner' | 'forfeit' }>
  /**
   * Experimental FFA explicit-forfeit grace: one recognized own cmd62
   * forfeit frame while playing, keyed by the same original Connection
   * object with its bound ext10 gameid. Set once when a non-final explicit
   * cmd50 eliminates its sender; consumed single-use on the first matching
   * forfeit relay, which relays byte-identical only and never eliminates or
   * re-emits 57. Cleared per-connection on leave/spectator change and
   * wholly on host abort, any new match, final progression, or room deletion.
   */
  forfeitGrace?: Map<Connection, { gameid: number }>
}

/**
 * Reserved local Quick Play lobby id evidenced by the bundled client
 * (`multi_quickplay -> xr.joinRoom("X-QP")`, `room.join` handler keyed on
 * `"X-QP"`, `room.update` switch on `"X-QP"`).
 * Strictly experimental and lobby-only: joining only creates this in-memory
 * room when `experimentalGameSetup` is on. No Zenith tower/score/options are
 * simulated, and the room is excluded from the public custom list.
 */
const QUICK_PLAY_ROOM_ID = 'X-QP'

/**
 * Strict local-only NO HOLD mods check: exactly one own data-string element
 * `'nohold'` at index 0, no extra own properties, no accessors, no nesting.
 * Fresh-input safe: reads the single validated descriptor only and never
 * mutates the input. `'nohold_reversed'`, duplicates, combined arrays, Maps,
 * String objects, and nested arrays all return false.
 */
function isExactSingleMod(mods: unknown, expected: 'nohold' | 'gravity'): boolean {
  try {
    if (!Array.isArray(mods)) return false
    const keys = Reflect.ownKeys(mods)
    if (keys.length !== 2 || !keys.includes('0') || !keys.includes('length')) return false
    const length = Object.getOwnPropertyDescriptor(mods, 'length')
    const item = Object.getOwnPropertyDescriptor(mods, '0')
    return (
      !!length &&
      'value' in length &&
      length.value === 1 &&
      !!item &&
      'value' in item &&
      item.value === expected
    )
  } catch {
    return false
  }
}

export function isExactSingleNoholdMods(mods: unknown): boolean {
  return isExactSingleMod(mods, 'nohold')
}

/** Strict single-GRAVITY selection; this checks shape, not game authenticity. */
export function isExactSingleGravityMods(mods: unknown): boolean {
  return isExactSingleMod(mods, 'gravity')
}

/**
 * Deliberately local, unverified client config fragments for Quick Play
 * practice only: the bundled client declares these `zenith_*` booleans with
 * default `false` (see `OptionsList`), but their real gameplay effects,
 * official combinations, and tower/scoring behavior remain unverified here.
 * No authoritative tower/score/result/opponent/ranking/persistence is
 * claimed, and no guarantee the client performs any effect.
 */
const STANDARD_ZENITH_MODS = new Set([
  'nohold',
  'gravity',
  'messy',
  'volatile',
  'doublehole',
  'allspin',
])

/**
 * Validate a nonempty local standard-mods selection and return a fresh
 * array preserving input order, or `undefined` when invalid. Accepts each of
 * exactly {nohold,gravity,messy,volatile,doublehole,allspin} at most once,
 * length 1..6, any order. Rejects sparse/accessor/symbol/extra-prop/proxy
 * failures, duplicates, unknown, reversed (`*_reversed`), expert, duo,
 * invisible, nested, non-string, and length >6. Reads only own data
 * descriptors (never invokes element getters) and never mutates the input.
 */
export function cloneStandardZenithMods(mods: unknown): string[] | undefined {
  try {
    if (!Array.isArray(mods)) return undefined
    const lengthDesc = Object.getOwnPropertyDescriptor(mods, 'length')
    if (!lengthDesc || !('value' in lengthDesc)) return undefined
    const n = (lengthDesc as { value: unknown }).value
    if (!Number.isInteger(n) || (n as number) < 1 || (n as number) > 6) return undefined
    const count = n as number
    const keys = Reflect.ownKeys(mods)
    if (keys.length !== count + 1 || !keys.includes('length')) return undefined
    const out: string[] = []
    const seen = new Set<string>()
    for (let i = 0; i < count; i++) {
      const key = String(i)
      if (!keys.includes(key)) return undefined
      const item = Object.getOwnPropertyDescriptor(mods, key)
      if (!item || !('value' in item)) return undefined
      const value = (item as { value: unknown }).value
      if (typeof value !== 'string' || !STANDARD_ZENITH_MODS.has(value)) return undefined
      if (seen.has(value)) return undefined
      seen.add(value)
      out.push(value)
    }
    return out
  } catch {
    return undefined
  }
}

/** Boolean shape check for local standard-mods fragments; see clone helper. */
export function isStandardZenithMods(mods: unknown): boolean {
  return cloneStandardZenithMods(mods) !== undefined
}

const packr = new Packr()
const unpackr = new Unpackr()
const MAX_ID = 0xffffff
const bytes = (n: number) => crypto.getRandomValues(new Uint8Array(n))
const concat = (...parts: Uint8Array[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let offset = 0
  for (const p of parts) {
    out.set(p, offset)
    offset += p.length
  }
  return out
}
const u32 = (n: number) => new Uint8Array([n >>> 24, n >>> 16, n >>> 8, n])
const number32 = (a: Uint8Array, i: number) =>
  new DataView(a.buffer, a.byteOffset, a.byteLength).getUint32(i)
const MAX_QP_REPLAY_HISTORY_BYTES = 1024 * 1024
const header = (code: number, id?: number) =>
  id === undefined ? new Uint8Array([code]) : new Uint8Array([code | 0x80, id >>> 16, id >>> 8, id])

// Check the framing of one MessagePack value without interpreting extensions. NetCodec
// replay extensions are opaque to this server; unpacking/repacking would lose their wire form.
function validateReplayValue(buf: Uint8Array) {
  let pos = 0
  let remaining = 1
  const take = (n: number) => {
    if (n > buf.length - pos) throw new Error('Truncated replay value')
    pos += n
  }
  const length = (n: number) => {
    if (n > buf.length - pos) throw new Error('Truncated replay length')
    let value = 0
    for (let i = 0; i < n; i++) value = value * 256 + buf[pos++]!
    return value
  }
  while (remaining) {
    take(1)
    const tag = buf[pos - 1]!
    remaining--
    if (tag <= 0x7f || tag >= 0xe0 || tag === 0xc0 || tag === 0xc2 || tag === 0xc3) continue
    if (tag >= 0x80 && tag <= 0x8f) remaining += (tag & 15) * 2
    else if (tag >= 0x90 && tag <= 0x9f) remaining += tag & 15
    else if (tag >= 0xa0 && tag <= 0xbf) take(tag & 31)
    else if (tag === 0xc1) throw new Error('Invalid MessagePack tag')
    else if (tag >= 0xc4 && tag <= 0xc6) take(length(1 << (tag - 0xc4)))
    else if (tag >= 0xc7 && tag <= 0xc9) take(length(1 << (tag - 0xc7)) + 1)
    else if (tag === 0xca || tag === 0xce || tag === 0xd2) take(4)
    else if (tag === 0xcb || tag === 0xcf || tag === 0xd3) take(8)
    else if (tag === 0xcc || tag === 0xd0) take(1)
    else if (tag === 0xcd || tag === 0xd1) take(2)
    else if (tag >= 0xd4 && tag <= 0xd8) take((1 << (tag - 0xd4)) + 1)
    else if (tag >= 0xd9 && tag <= 0xdb) take(length(1 << (tag - 0xd9)))
    else if (tag === 0xdc || tag === 0xdd) remaining += length(tag === 0xdc ? 2 : 4)
    else if (tag === 0xde || tag === 0xdf) remaining += 2 * length(tag === 0xde ? 2 : 4)
    else throw new Error('Invalid MessagePack tag')
    // Every remaining value requires at least one byte; also bounds work on hostile counts.
    if (remaining > buf.length - pos) throw new Error('Truncated replay container')
  }
  if (pos !== buf.length) throw new Error('Trailing replay data')
}
// Public tetrio-tui src/net/structures.ts Replay: ext 10 begins with a 13-bit
// MSB-first gameid. Other encodings remain opaque and cannot be identity-checked.
function replayGameId(body: Uint8Array): number | undefined {
  const tag = body[0]
  let typeOffset: number
  if (tag === 0xc7) typeOffset = 2
  else if (tag === 0xc8) typeOffset = 3
  else if (tag === 0xc9) typeOffset = 5
  else if (tag !== undefined && tag >= 0xd4 && tag <= 0xd8) typeOffset = 1
  else return undefined
  if (body[typeOffset] !== 10) return undefined
  if (body.length < typeOffset + 3) throw new Error('Truncated replay gameid')
  return (body[typeOffset + 1]! << 5) | (body[typeOffset + 2]! >>> 3)
}
/** Encode a Ribbon generic/theorypack message, useful for mock clients and tests. */
export function encodeRibbonCommand(command: number, data: unknown, id?: number): Uint8Array {
  if (
    !Number.isInteger(command) ||
    command < 0 ||
    command > 255 ||
    (id !== undefined && (!Number.isInteger(id) || id < 1 || id > MAX_ID))
  )
    throw new RangeError('Invalid Ribbon command or id')
  // Generic commands with no data use MessagePack nil, not msgpackr's undefined extension.
  return concat(
    header(43, id),
    new Uint8Array([command]),
    packr.pack(data === undefined ? null : data),
  )
}
/** Parse a single Ribbon packet. Nested packet contents remain bytes. Throws on malformed input. */
export function decodeRibbonPacket(input: Uint8Array): ReturnType<typeof parseRibbonPacket> {
  return parseRibbonPacket(input)
}
function parseRibbonPacket(
  input: Uint8Array,
  rawReplay = false,
): {
  code: number
  id?: number
  payload: Uint8Array
  command?: number
  data?: unknown
} {
  if (!input.length) throw new Error('Empty packet')
  const code = input[0]! & 0x3f,
    hasId = !!(input[0]! & 0x80)
  if (hasId && input.length < 4) throw new Error('Truncated id')
  const id = hasId ? (input[1]! << 16) | (input[2]! << 8) | input[3]! : undefined
  if (hasId && id === 0) throw new Error('Invalid id')
  const payload = input.subarray(hasId ? 4 : 1)
  if (code === 43) {
    if (payload.length < 2) throw new Error('Truncated command')
    if (rawReplay && payload[0] === 62) {
      // Record extensions can contain additional values outside standard MessagePack
      // framing. Only structurally validate a top-level ext; relay other encodings
      // opaquely rather than rejecting valid theorypack record variants.
      const tag = payload[1]!
      if ((tag >= 0xc7 && tag <= 0xc9) || (tag >= 0xd4 && tag <= 0xd8 && payload[2] !== 0x72))
        validateReplayValue(payload.subarray(1))
      return { code, id, payload, command: payload[0] }
    }
    return { code, id, payload, command: payload[0], data: unpackr.unpack(payload.subarray(1)) }
  }
  return { code, id, payload }
}

/**
 * Pass `websocket` to Bun.serve and call `upgrade(request, server)` from its fetch handler.
 * For example: `fetch(req, server) { if (new URL(req.url).pathname.startsWith('/ribbon/')) return ribbon.upgrade(req, server); return new Response('Not found', {status:404}); }`.
 * One instance holds its own rooms. Paths beginning /ribbon/ are upgraded; all other paths return undefined.
 */
export function createRibbonServer(options: RibbonOptions = {}) {
  const rooms = new Map<string, Room>()
  const connections = new Set<Connection>()
  const maxPacket = options.maxPacketBytes ?? 1024 * 1024
  const maxRoomSize = options.maxRoomSize ?? 16
  const authenticate =
    options.authenticate ?? ((token: string) => (token ? { id: token, username: token } : null))
  function safeClose(c: Connection, code: number, reason: string) {
    try {
      c.socket.close(code, reason)
    } catch {
      // A broken recipient must not affect the sender or other recipients.
    }
  }
  const trace = options.trace
  function traceLine(direction: '<-' | '->', c: Connection, cmd: number, data: unknown) {
    if (!trace) return
    let body: string
    try {
      body =
        data instanceof Uint8Array
          ? `<${data.length} bytes>`
          : (JSON.stringify(data) ?? 'undefined')
    } catch {
      body = '<unserialisable>'
    }
    if (body.length > 240) body = `${body.slice(0, 240)}…`
    trace(`${direction} ${c.user?.username ?? '?'} ${cmd} ${body}`)
  }
  function send(c: Connection, command: number, data: unknown) {
    traceLine('->', c, command, data)
    if (c.sent >= MAX_ID) {
      try {
        c.socket.close(1008, 'Message sequence exhausted')
      } catch {
        // A broken recipient must not interrupt other room members.
      }
      return false
    }
    const packet = encodeRibbonCommand(command, data, ++c.sent)
    try {
      // Bun queues a nonempty packet on -1 and drops it on 0.
      const result = c.socket.send(packet)
      return result !== 0
    } catch {
      // A delivery failure belongs to the recipient, not the command sender.
      try {
        c.socket.close(1011, 'Message delivery failed')
      } catch {
        // The transport is already unusable.
      }
      return false
    }
  }
  function sendReplay(member: Connection, payload: Uint8Array): boolean {
    traceLine('->', member, payload[0] ?? 0, payload.subarray(1))
    if (member.sent >= MAX_ID) {
      safeClose(member, 1008, 'Message sequence exhausted')
      return false
    }
    try {
      return member.socket.send(concat(header(43, ++member.sent), payload)) !== 0
    } catch {
      safeClose(member, 1011, 'Replay delivery failed')
      return false
    }
  }
  /**
   * Relay a sender's raw replay frame to the other members as they stood
   * when the relay began. Returns false once `current` stops holding, which
   * a recipient's socket callback can cause mid-relay.
   */
  function relayReplay(
    room: Room,
    sender: Connection,
    payload: Uint8Array,
    current: () => boolean,
    undelivered?: (member: Connection) => void,
  ): boolean {
    for (const member of [...room.members]) {
      if (!current()) return false
      if (member === sender || !room.members.has(member)) continue
      if (!sendReplay(member, payload)) undelivered?.(member)
    }
    return current()
  }
  function rememberQpReplay(
    qp: { history: Map<Connection, { bytes: number; packets: Uint8Array[] }> },
    member: Connection,
    payload: Uint8Array,
  ) {
    let history = qp.history.get(member)
    if (!history) {
      history = { bytes: 0, packets: [] }
      qp.history.set(member, history)
    }
    // Late spectators need the complete prefix. Stop retaining it if the
    // per-player limit is exceeded; connected viewers keep their live stream.
    if (history.bytes > MAX_QP_REPLAY_HISTORY_BYTES) return
    history.bytes += payload.byteLength
    if (history.bytes > MAX_QP_REPLAY_HISTORY_BYTES || history.packets.length >= 4096) {
      history.bytes = MAX_QP_REPLAY_HISTORY_BYTES + 1
      history.packets = []
      return
    }
    history.packets.push(Uint8Array.from(payload))
  }
  function broadcast(room: Room, command: number, data: unknown, except?: Connection) {
    for (const member of room.members) if (member !== except) send(member, command, data)
  }
  // A send can synchronously abort, replace, or delete the room. Grace maps
  // are intentionally not part of this identity: recipients may consume them.
  function matchGuard(room: Room, match: Room['match'], playing: boolean) {
    const generation = room.generation
    return () =>
      rooms.get(room.id) === room &&
      room.generation === generation &&
      room.playing === playing &&
      room.match === match
  }
  function guardedBroadcast(
    room: Room,
    command: number,
    data: unknown,
    current: () => boolean,
    recipients?: Connection[],
  ) {
    // Shared snapshot when the caller fans out several phases (start
    // 132/51/52): a synchronous join during one phase must not join the
    // older phases. Defaults to a fresh snapshot for single-phase callers.
    const targets = recipients ?? [...room.members] // Snapshot before synchronous socket callbacks.
    for (const member of targets) {
      if (!current()) return false
      if (room.members.has(member)) send(member, command, data)
    }
    return current()
  }
  function guardedUpdate(room: Room, current: () => boolean) {
    // Ordinary lobby fan-out guard, separate from the match lifecycle
    // generation: the guard stops a stale in-flight 138 when a synchronous
    // callback replaces/removes the room, retires the match, OR supersedes
    // the snapshot with a newer room update. The snapshot is
    // taken once; a nested guardedUpdate overwrites updateRevision and sends
    // the latest snapshot to all current members, while the outer aborts
    // before any stale tail. No generation, timer, auth, or ordering change
    // for nonreentrant flows.
    if (!current()) return
    if (rooms.get(room.id) !== room) return
    const revision = Symbol()
    room.updateRevision = revision
    const state = snapshot(room)
    const combined = () =>
      current() && rooms.get(room.id) === room && room.updateRevision === revision
    guardedBroadcast(room, 138, state, combined)
  }
  // Opt-in self-reported attack helpers. Intentional limits: no authoritative
  // validation, cheat-able client self-report, silent rejects (a cmd58 reply
  // would trigger the client scoreboard handler), per-target unique ids.
  // The CLI flag is accepted for back-compat; with game setup on, 1v1 custom
  // rooms route self-reported garbage without it.
  function makeAttackState(): NonNullable<NonNullable<Room['match']>['attack']> {
    return {
      nextIgeId: new Map(),
      targetAssigned: new Set(),
      targetReady: new Set(),
      lastIid: new Map(),
      window: new Map(),
    }
  }
  function attackOpponents(room: Room, sender: Connection): [Connection, number][] {
    const match = room.match
    if (!options.experimentalGameSetup || !room.playing || !match?.attack) return []
    if (!match.active.has(sender) || !room.members.has(sender)) return []
    const opponents = [...match.gameids].filter(
      ([conn]) => conn !== sender && match.active.has(conn) && room.members.has(conn),
    )
    if (match.quickPlay || match.gameids.size <= 2) return opponents
    // Custom free-for-all: each player attacks one opponent, the next living
    // player after it in roster order. Sending every attack to every
    // opponent would multiply the garbage by the size of the room.
    const roster = [...match.gameids.keys()]
    const from = roster.indexOf(sender)
    for (let step = 1; step < roster.length; step++) {
      const next = roster[(from + step) % roster.length]!
      const found = opponents.find(([conn]) => conn === next)
      if (found) return [found]
    }
    return []
  }
  function handleSelfReportedAttack(c: Connection, room: Room, data: unknown) {
    const match = room.match
    const attack = match?.attack
    // All rejects are silent: no ack, no fail, no authoritative claim.
    if (!match || !attack?.targetReady.has(c)) return
    let report: ReturnType<typeof parseSelfReportedAttack>
    try {
      report = parseSelfReportedAttack(data)
    } catch {
      return
    }
    if (!report) return
    const target = attackOpponents(room, c).find(([, id]) => id === report.targetGameId)?.[0]
    if (!target) return
    // Wait for both listeners to have started before routing to either player.
    if (!attack.targetReady.has(target)) return
    // Strictly increasing interaction id per sender; stale/duplicates rejected.
    const last = attack.lastIid.get(c) ?? 0
    if (report.interactionId <= last) return
    // At most 20 reports in each fixed 1s window per source; bursts can
    // straddle a window boundary. This is a local safety cap, not anti-cheat.
    const now = performance.now()
    let win = attack.window.get(c)
    if (!win || now - win.start >= 1000) {
      win = { start: now, count: 0 }
      attack.window.set(c, win)
    }
    if (win.count >= 20) return
    // Event id is unique per target, sharing the namespace with the target
    // assignment unicast so retried unicasts are not conflated.
    const eventId = attack.nextIgeId.get(target) ?? 1
    if (!Number.isSafeInteger(eventId) || eventId < 1 || eventId > 16777215) return
    let sourceGameId = match.gameids.get(c)
    if (!Number.isInteger(sourceGameId)) return
    // Consume counters before sending to prevent reentrancy/replays: a
    // synchronous re-enter with the same iid sees the updated lastIid.
    attack.lastIid.set(c, report.interactionId)
    win.count += 1
    attack.nextIgeId.set(target, eventId + 1)
    let message: ReturnType<typeof buildMockIncomingGarbage>
    try {
      message = buildMockIncomingGarbage({
        eventId,
        eventFrame: 0,
        sourceGameId: sourceGameId!,
        amount: report.amount,
        interactionId: report.interactionId,
        acknowledgedInteractionId: report.acknowledgedInteractionId,
        x: report.x,
        y: report.y,
      })
    } catch {
      return
    }
    // Unicast garbage to the target only; sender and third parties see nothing.
    send(target, 64, message)
  }
  // Self-reported end-of-match statistics. Always silent: no ack, no fail,
  // never authoritative. Accepted from any active original member of a live
  // custom match whose bound gameid matches; latest report per connection
  // wins. Applied to mock results at build time; missing players keep zeros.
  function handleSelfReportedStats(c: Connection, room: Room, data: unknown) {
    const match = room.match
    if (options.experimentalGameSetup !== true) return
    if (room.system === 'qp') return
    if (!room.playing || !match) return
    let report: ReturnType<typeof parseSelfReportedStats>
    try {
      report = parseSelfReportedStats(data)
    } catch {
      return
    }
    if (!report) return
    // Source is bound to the sender connection, never from the packet.
    if (!match.gameids.has(c) || !match.active.has(c) || !room.members.has(c)) return
    if (report.gameId !== match.gameids.get(c)) return
    if (!match.finalStats) match.finalStats = new Map()
    match.finalStats.set(c, report)
  }
  function eliminate(match: NonNullable<Room['match']>, c: Connection) {
    if (match.eliminated.includes(c)) return
    match.eliminated.push(c)
    match.lostAt?.set(c, performance.now())
  }
  // Merge stored self-reported stats into a mock result before broadcast.
  // Players without a report keep zero placeholders. Must run before the
  // match transition clears room.match.
  function applyFinalStats(result: MockGameEnd, room: Room): void {
    const statsById = new Map<string, SelfReportedStats>()
    const stored = room.match?.finalStats
    if (stored) {
      for (const [conn, stats] of stored) {
        const id = conn.user?.id
        if (typeof id === 'string') statsById.set(id.toLowerCase(), stats)
      }
    }
    // Time survived: from the match being created (a few seconds before the
    // countdown ends) to the player's recorded loss, or to now for the
    // winner and for the loss that is ending the match.
    const match = room.match
    const lifetimeById = new Map<string, number>()
    if (match?.startedAt !== undefined) {
      const now = performance.now()
      for (const conn of match.gameids.keys()) {
        const id = conn.user?.id
        if (typeof id !== 'string') continue
        const end = match.lostAt?.get(conn) ?? now
        lifetimeById.set(id.toLowerCase(), Math.max(0, Math.round(end - match.startedAt)))
      }
    }
    for (const board of [result.leaderboard, result.scoreboard]) {
      for (const entry of board) {
        const lifetime = lifetimeById.get(entry.id.toLowerCase())
        if (lifetime !== undefined) entry.lifetime = lifetime
        const stats = statsById.get(entry.id.toLowerCase())
        if (!stats) continue
        entry.stats = {
          ...entry.stats,
          kills: stats.kills,
          garbagesent: stats.garbageSent,
          garbagereceived: stats.garbageReceived,
          apm: stats.apm,
          pps: stats.pps,
          vsscore: stats.vsscore,
        }
      }
    }
  }
  function maybeAssignAttackTarget(c: Connection, room: Room, rawPayload: Uint8Array | undefined) {
    const match = room.match
    const attack = match?.attack
    if (!match || !attack) return
    if (attack.targetAssigned.has(c)) return
    if (!match.gameids.has(c) || !match.active.has(c) || !room.members.has(c)) return
    if (!rawPayload || rawPayload.length < 1) return
    let gid: number | undefined
    try {
      gid = replayGameId(rawPayload.subarray(1))
    } catch {
      return
    }
    // First structurally valid bound-id cmd62 replay after match started.
    if (gid === undefined || gid !== match.gameids.get(c)) return
    const targets = attackOpponents(room, c).map(([, id]) => id)
    if (!targets.length) return
    // Record assignment before send to handle synchronous reentrancy.
    attack.targetAssigned.add(c)
    const id = attack.nextIgeId.get(c) ?? 1
    if (!Number.isSafeInteger(id) || id < 1 || id > 16777215) {
      attack.targetAssigned.delete(c)
      return
    }
    attack.nextIgeId.set(c, id + 1)
    const ok = send(c, 64, {
      iges: [{ id, frame: 0, type: 'target', data: { targets } }],
    })
    if (!ok) {
      // On send failure the target never arrived, so do not attempt attacks
      // from this source (revoke until a later replay re-arms). The id stays
      // consumed to keep per-target uniqueness. Intentional limit.
      attack.targetAssigned.delete(c)
    } else if (room.match === match && room.playing && match.active.has(c) && room.members.has(c)) {
      attack.targetReady.add(c)
    }
  }
  /**
   * Attach every live Quick Play board except the recipient's own, each
   * followed by its retained replay prefix. Returns false once the round or
   * the recipient's membership is gone.
   */
  function sendQuickPlayBoards(
    c: Connection,
    room: Room,
    match: NonNullable<Room['match']>,
    current: () => boolean,
  ): boolean {
    const qp = match.quickPlay
    if (!qp) return false
    const available = [...qp.players].filter(
      ([member]) =>
        member !== c &&
        match.active.has(member) &&
        (qp.history.get(member)?.bytes ?? 0) <= MAX_QP_REPLAY_HISTORY_BYTES,
    )
    for (const [member, player] of available) {
      if (!current() || !room.members.has(c)) return false
      if (!match.active.has(member) || !send(c, 63, { player })) continue
      for (const payload of qp.history.get(member)?.packets ?? []) {
        if (!current() || !room.members.has(c) || !match.active.has(member)) break
        if (!sendReplay(c, payload)) break
      }
    }
    return current() && room.members.has(c)
  }
  // The roster of a Quick Play round or a custom free-for-all changes while
  // it runs. Players whose target listener is running get their current
  // opponents again, so a late entrant can be attacked and an eliminated
  // player stops absorbing garbage.
  function refreshAttackTargets(room: Room, match: NonNullable<Room['match']>) {
    const attack = match.attack
    if (!attack || (!match.quickPlay && match.gameids.size <= 2)) return
    for (const member of [...attack.targetReady]) {
      if (room.match !== match || !room.playing) return
      if (!match.active.has(member) || !room.members.has(member)) continue
      const targets = attackOpponents(room, member).map(([, id]) => id)
      // An empty list is never sent: the last survivor keeps its stale
      // target, and reports against it are dropped by attackOpponents.
      if (!targets.length) continue
      const id = attack.nextIgeId.get(member) ?? 1
      if (!Number.isSafeInteger(id) || id < 1 || id > 16777215) continue
      attack.nextIgeId.set(member, id + 1)
      send(member, 64, { iges: [{ id, frame: 0, type: 'target', data: { targets } }] })
    }
  }
  function snapshot(room: Room) {
    const configured = room.system === 'qp' ? undefined : snapshotRoomConfig(room.roomConfig)
    return {
      id: room.id,
      // Add the fields consumed by tetrio-tui while retaining the original mock fields.
      host: room.host.user!.id,
      playing: room.playing,
      name:
        room.system === 'qp'
          ? 'Quick Play'
          : configured!.room.name.trim() || `${room.host.user!.username}'s room`,
      type: 'custom',
      state: room.playing ? 'ingame' : 'lobby',
      public: room.public,
      owner: room.host.user!.id,
      // Stored room settings for custom rooms so the settings screen shows
      // the saved values (the client looks up `options.allow180` etc. here).
      // The QP lobby has no settings screen; keep its shape unchanged.
      options: configured?.options ?? {},
      // Minimal rendering defaults, not an authoritative TETR.IO room configuration.
      match:
        room.system === 'qp'
          ? { gamemode: 'zenith', modename: 'ZENITH', ft: 1, wb: 1, gp: 0 }
          : {
              gamemode: room.roomConfig.match.gamemode,
              modename: room.roomConfig.match.modename,
              ft: room.roomConfig.match.ft,
              wb: room.roomConfig.match.wb,
              gp: room.roomConfig.match.gp,
            },
      // Room-tab rows echoed display-only (the client reads them by bare id).
      ...(configured === undefined
        ? {}
        : {
            userLimit: configured.room.userLimit,
            autoStart: configured.room.autoStart,
            allowAnonymous: configured.room.allowAnonymous,
            allowQueued: configured.room.allowQueued,
            allowUnranked: configured.room.allowUnranked,
            useBestRankAsLimit: configured.room.useBestRankAsLimit,
            gamebgm: configured.room.gamebgm,
          }),
      ...(room.system === 'qp' ? { constants: {} } : {}),
      auto: { enabled: false },
      bgmList: [],
      allowChat: true,
      players: [
        ...[...room.members].map((member) => ({
          ...member.user!,
          _id: member.user!.id,
          anon: member.user!.role === 'anon',
          bot: member.user!.role === 'bot',
          role: member.user!.role ?? 'user',
          xp: 0,
          record: { games: 0, wins: 0, streak: 0 },
          bracket: member.bracket ?? 'player',
          ready: false,
          supporter: false,
          country: null,
        })),
        // The virtual rival is always present in the Quick Play lobby so a
        // lone visitor still has an opponent. It is bookkeeping-only: never
        // a transport, never host, never sent to.
        ...(room.system === 'qp' && room.qpBot
          ? [
              {
                id: RIVAL_BOT_USERID,
                _id: RIVAL_BOT_USERID,
                anon: false,
                bot: true,
                role: 'bot' as const,
                username: RIVAL_BOT_USERNAME,
                xp: 0,
                record: { games: 0, wins: 0, streak: 0 },
                bracket: 'player',
                ready: false,
                supporter: false,
                country: null,
              },
            ]
          : []),
      ],
    }
  }
  /** Virtual rival connection stub. No socket traffic ever flows through it. */
  function makeQpBotConn(): Connection {
    return {
      socket: {
        data: {},
        send: () => 1,
        close: () => {},
      },
      hello: true,
      user: { id: RIVAL_BOT_USERID, username: RIVAL_BOT_USERNAME, role: 'bot' },
      room: undefined,
      bracket: 'player',
      received: 0,
      sent: 0,
      ribbonid: new Uint8Array(16),
      tokenid: new Uint8Array(16),
    }
  }
  /**
   * Tower leaderboard rows for the bundled zenith panel: every lobby member
   * plus the virtual rival, sorted by altitude descending (the panel derives
   * placement from array order). The mock has no authoritative live altitude
   * for real players, so theirs reads 0; the panel still lists the rival
   * climbing and the local game renders the player's real values.
   */
  function qpScoreboard(room: Room, rivalAltitude: number, rivalRank: number) {
    const rows = []
    if (room.match) {
      // Human members first (their bound gameids); the client resolves each
      // row's identity/mods from its attached game and drops unknown ids.
      for (const [conn, gameid] of room.match.gameids) {
        if (conn === room.qpBot || !room.match.active.has(conn) || !room.members.has(conn)) continue
        const altitude = room.match.quickPlay?.altitude.get(conn) ?? 0
        rows.push(
          buildScoreboardRow(
            conn.user!.id,
            conn.user!.username,
            gameid,
            altitude,
            rivalRankAt(altitude),
          ),
        )
      }
      const botGameid = room.qpBot !== undefined ? room.match.gameids.get(room.qpBot) : undefined
      if (
        room.qpBot !== undefined &&
        botGameid !== undefined &&
        room.match.active.has(room.qpBot)
      ) {
        rows.push(
          buildScoreboardRow(
            RIVAL_BOT_USERID,
            RIVAL_BOT_USERNAME,
            botGameid,
            rivalAltitude,
            rivalRank,
          ),
        )
      }
    }
    return rows.sort((a, b) => b.stats.altitude - a.stats.altitude)
  }
  /**
   * Retire a Quick Play match when no real participant remains. The virtual
   * rival is bookkeeping-only, so a lobby with only the bot left retires
   * exactly like an empty one.
   */
  function qpShouldRetire(room: Room): boolean {
    return (
      room.system === 'qp' &&
      !!room.match &&
      ![...room.match.active].some((m) => room.members.has(m))
    )
  }
  /**
   * Bind a rival-stream cancel closure to one specific QP match generation.
   * Only that generation's retirement may invoke it.
   */
  function bindQpRivalCancel(
    room: Room,
    match: Room['match'],
    generation: symbol | undefined,
    cancel: () => void,
  ): void {
    room.qpRivalCancel = cancel
    room.qpRivalMatch = match
    room.qpRivalGeneration = generation
  }
  /**
   * Cancel the rival stream only when the stored binding still belongs to
   * the retiring generation. A stale retire never tears down a newer match;
   * a newer binding is left intact. Fail-closed: a throwing cancel still
   * clears the matching binding without touching room liveness.
   */
  function cancelQpRivalFor(
    room: Room,
    match: Room['match'],
    generation: symbol | undefined,
  ): void {
    const cancel = room.qpRivalCancel
    if (
      cancel !== undefined &&
      room.qpRivalMatch === match &&
      room.qpRivalGeneration === generation
    ) {
      // Clear the checked binding before invoking: a synchronous reentrant
      // bind for a newer generation must survive; never erase a binding
      // this check did not approve.
      room.qpRivalCancel = undefined
      room.qpRivalMatch = undefined
      room.qpRivalGeneration = undefined
      try {
        cancel()
      } catch {
        // A hostile timer implementation can fail cancellation; keep the
        // retired binding cleared and do not alter room state here.
      }
    }
  }
  /**
   * End the room's match, leaving `grace` as the only post-result frames
   * still accepted. The retired state is written before the Quick Play rival
   * stream is cancelled, so a start that re-enters during the cancel is not
   * overwritten by this retire.
   */
  function retireMatch(room: Room, grace?: Room['postResult']) {
    const retiring = room.match
    const generation = room.generation
    room.playing = false
    room.match = undefined
    room.forfeitGrace = undefined
    room.postResult = grace
    cancelQpRivalFor(room, retiring, generation)
  }
  /** Revoke the frames a departing or spectating player could still send. */
  function dropGrace(room: Room, c: Connection) {
    room.postResult?.delete(c)
    if (room.postResult?.size === 0) room.postResult = undefined
    room.forfeitGrace?.delete(c)
    if (room.forfeitGrace?.size === 0) room.forfeitGrace = undefined
  }
  /** A player who is out neither gives nor receives further early markers. */
  function dropEarlyPairs(match: NonNullable<Room['match']>, c: Connection) {
    match.early.get(c)?.clear()
    for (const eligible of match.early.values()) eligible.delete(c)
  }
  function update(room: Room) {
    // Ordinary lobby fan-out, guarded by the match identity plus the
    // separate update revision (see guardedUpdate). Pure membership changes
    // bump only the revision, so a nested update supersedes the outer and
    // the outer aborts before any stale tail. The match generation is never
    // repurposed for membership revisions.
    guardedUpdate(room, matchGuard(room, room.match, room.playing))
  }
  // There is no match reconnection protocol yet. If an active custom-room
  // player disappears without a recognized terminal replay, abort rather than
  // invent a winner or leave the remaining players stuck in-game.
  function abortUnreportedDeparture(room: Room, c: Connection): boolean {
    if (
      !options.experimentalGameSetup ||
      room.system === 'qp' ||
      !room.playing ||
      !room.match?.active.has(c)
    )
      return false
    retireMatch(room)
    return true
  }
  function leave(c: Connection) {
    if (!c.room) return
    const room = rooms.get(c.room)
    c.room = undefined
    c.bracket = undefined
    if (!room) return
    const aborted = abortUnreportedDeparture(room, c)
    const departedMatch = room.match
    const departedGameId =
      options.sharedQuickPlay && room.system === 'qp' && room.match?.active.has(c)
        ? room.match.gameids.get(c)
        : undefined
    room.members.delete(c)
    room.match?.quickPlay?.viewers.delete(c)
    room.match?.quickPlay?.history.delete(c)
    room.match?.active.delete(c)
    dropGrace(room, c)
    // QP is a single room-wide session: retire when no real participant
    // stays active (the virtual rival alone does not hold the session).
    // retire it so a later START (restart) is allowed. No winner/result.
    // No generation bump here: the captured matchGuard below observes the
    // retired (playing=false, match=undefined) identity, so a synchronous
    // restart (new generation/playing/match) or room deletion stops the old
    // 138 fanout via guardedUpdate.
    const qpRetired = qpShouldRetire(room)
    if (qpRetired) {
      retireMatch(room)
    }
    if (!room.members.size) rooms.delete(room.id)
    else {
      if (room.host === c) room.host = room.members.values().next().value!
      if (aborted) {
        const current = matchGuard(room, undefined, false)
        if (guardedBroadcast(room, 56, null, current)) guardedUpdate(room, current)
      } else if (departedGameId !== undefined && departedMatch?.quickPlay) {
        const current = matchGuard(room, room.match, !qpRetired)
        const viewers = [...departedMatch.quickPlay.viewers]
        if (
          guardedBroadcast(
            room,
            67,
            {
              gameid: departedGameId,
              data: { gameoverreason: 'forfeit', fire: 0, killer: { gameid: 0, type: 'sizzle' } },
            },
            current,
            viewers,
          )
        ) {
          if (qpRetired) guardedBroadcast(room, 61, { sb: [] }, current, viewers)
          else refreshAttackTargets(room, departedMatch)
          guardedUpdate(room, current)
        }
      } else if (qpRetired) {
        const current = matchGuard(room, undefined, false)
        guardedUpdate(room, current)
      } else update(room)
    }
  }
  function fail(c: Connection, command: number, reason: string) {
    send(c, command, { success: false, error: reason })
  }
  function command(c: Connection, cmd: number, data: any, rawPayload?: Uint8Array) {
    traceLine('<-', c, cmd, data === undefined && rawPayload ? rawPayload : data)
    if (cmd === 210) {
      if (c.user) return fail(c, cmd, 'Already authorized')
      const token = typeof data?.token === 'string' ? data.token : ''
      const user = authenticate(token)
      if (!user || typeof user.id !== 'string' || !user.id || typeof user.username !== 'string')
        return send(c, cmd, { success: false })
      c.user = user
      return send(c, cmd, {
        success: true,
        maintenance: false,
        worker: { name: 'selfhost', flag: 'XX' },
        social: {
          total_online: [...connections].filter((x) => x.user).length,
          notifications: [],
          presences: {},
          relationships: [],
        },
      })
    }
    if (!c.user) return fail(c, cmd, 'Unauthorized')
    if (cmd === 16 || cmd === 1) return
    if (cmd === 128) {
      if (c.room) return fail(c, cmd, 'Already in a room')
      const roomConfig = defaultRoomConfig()
      roomConfig.room.public = data === true
      let room: Room | undefined
      try {
        for (let attempt = 0; attempt < 32; attempt++) {
          const id = Array.from(bytes(4), (x) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'[x % 26]).join('')
          if (rooms.has(id) || options.roomStore?.create(id, roomConfig) === false) continue
          room = {
            id,
            host: c,
            members: new Set([c]),
            playing: false,
            public: roomConfig.room.public,
            roomConfig,
          }
          break
        }
      } catch {
        return fail(c, cmd, 'Could not save the room')
      }
      if (!room) return fail(c, cmd, 'Could not allocate a room ID')
      rooms.set(room.id, room)
      c.room = room.id
      // Keep the mock create ack for existing consumers; the web client enters
      // the lobby on room.join, not on room.create.
      send(c, cmd, { success: true, room: snapshot(room) })
      send(c, 129, { id: room.id, banner: null, silent: false })
      update(room)
      return
    }
    if (cmd === 129) {
      const roomId = typeof data === 'string' ? data : data?.id
      const upper = typeof roomId === 'string' ? roomId.toUpperCase() : undefined
      if (c.room) return fail(c, cmd, 'Already in a room')
      // Strictly local experimental Quick Play lobby. The bundled client sends
      // room.join (129) with "X-QP", then on room.join ({id,banner,silent})
      // emits game.spectate (53) and renders room.update (138) with the
      // current mock shape. This only joins/creates the reserved system id when
      // experimentalGameSetup is on; otherwise it falls through to the normal
      // fail-closed lookup. Excluded from publicRooms; host-transfer and
      // last-leave cleanup reuse the shared leave() path. No Zenith gameplay,
      // options, score or tower mechanics are simulated here.
      if (upper === QUICK_PLAY_ROOM_ID && options.experimentalGameSetup) {
        let room = rooms.get(QUICK_PLAY_ROOM_ID)
        if (!room) {
          room = {
            id: QUICK_PLAY_ROOM_ID,
            host: c,
            members: new Set([c]),
            playing: false,
            public: false,
            system: 'qp',
            roomConfig: defaultRoomConfig(),
          }
          rooms.set(room.id, room)
        } else {
          if (room.members.size >= maxRoomSize) return fail(c, cmd, 'Room not found or full')
          room.members.add(c)
        }
        room.qpBot ??= makeQpBotConn()
        c.room = room.id
        // Keep the same envelope the web client already consumes for custom
        // rooms: success ack plus {id,banner,silent}. No spectate payload here.
        send(c, cmd, {
          success: true,
          room: snapshot(room),
          id: room.id,
          banner: null,
          silent: false,
        })
        update(room)
        return
      }
      if (!upper) return fail(c, cmd, 'Room not found or full')
      let room = rooms.get(upper)
      if (!room && /^[A-Z]{4}$/.test(upper)) {
        let roomConfig: RoomConfigState | undefined
        try {
          roomConfig = options.roomStore?.get(upper)
        } catch {
          return fail(c, cmd, 'Could not load the room')
        }
        if (roomConfig) {
          room = {
            id: upper,
            host: c,
            members: new Set(),
            playing: false,
            public: roomConfig.room.public,
            roomConfig,
          }
        }
      }
      if (!room || room.members.size >= maxRoomSize) return fail(c, cmd, 'Room not found or full')
      rooms.set(room.id, room)
      room.members.add(c)
      c.room = room.id
      // Captured modern room.join includes id, banner and silent; retain mock ack too.
      send(c, cmd, {
        success: true,
        room: snapshot(room),
        id: room.id,
        banner: null,
        silent: false,
      })
      update(room)
      return
    }
    if (cmd === 130) {
      if (!c.room) return fail(c, cmd, 'Not in a room')
      leave(c)
      send(c, cmd, { success: true })
      return
    }
    const room = c.room && rooms.get(c.room)
    // Local proposed private self-report extensions (cmd58): always silent.
    // A cmd58 failure response would trigger the client scoreboard handler,
    // so malformed/unknown/stale/post-match reports are ignored without any
    // reply. Sources are bound to the sender connection, never from packets.
    if (cmd === 58) {
      if (typeof room !== 'object' || !room) return
      const match = room.match
      if (
        match?.quickPlay &&
        match.active.has(c) &&
        room.members.has(c) &&
        Array.isArray(data) &&
        data.length === 3 &&
        data[0] === 'dsh-zenith-altitude-v1' &&
        match.gameids.get(c) === data[1] &&
        typeof data[2] === 'number' &&
        Number.isFinite(data[2]) &&
        data[2] >= 0 &&
        data[2] <= 100000
      ) {
        match.quickPlay.altitude.set(c, data[2])
        return
      }
      handleSelfReportedAttack(c, room, data)
      handleSelfReportedStats(c, room, data)
      return
    }
    // A native client may stop an old scope after its room.leave succeeds.
    // With no room there is no subscription to change, so ignore valid stops.
    if (!room && cmd === 69 && options.experimentalGameSetup) {
      if (!Number.isInteger(data) || data < 0 || data > 8191) return fail(c, cmd, 'Invalid game ID')
      return
    }
    if (!room) return fail(c, cmd, 'Not in a room')
    if (cmd === 53 && options.experimentalGameSetup && room.system !== 'qp') {
      // A member who joined a custom room after the start asks to watch the
      // match in progress. The client's game.spectate handler dereferences the
      // payload without checking it, so a request that cannot be served gets
      // no reply rather than a failure object.
      const match = room.match
      const spectate = match?.spectate
      if (!room.playing || !match || !spectate) return
      if (match.active.has(c) || spectate.viewers.has(c)) return
      // A board whose replay prefix outgrew the limit cannot be reconstructed.
      const available = [...spectate.players].filter(
        ([member]) =>
          match.active.has(member) &&
          room.members.has(member) &&
          (spectate.history.get(member)?.bytes ?? 0) <= MAX_QP_REPLAY_HISTORY_BYTES,
      )
      // Same sequence as a late Quick Play viewer: an empty spectator view,
      // then each board entering (63) followed by its replay prefix. A board
      // listed in the spectate payload itself would wait for a full engine
      // state, which only an authoritative server could supply; a board that
      // enters starts at frame 0 and catches up through its replay.
      const current = matchGuard(room, match, true)
      const attached = new Set<Connection>()
      spectate.viewers.set(c, attached)
      if (
        !send(c, 53, {
          players: [],
          match: { rb: { type: 'elimination' }, rrb: { type: 'elimination', scoreboard: [] } },
        })
      ) {
        spectate.viewers.delete(c)
        return
      }
      for (const [member, player] of available) {
        if (!current() || !room.members.has(c)) return
        if (!match.active.has(member) || !send(c, 63, { player })) continue
        attached.add(member)
        for (const payload of spectate.history.get(member)?.packets ?? []) {
          if (!current() || !room.members.has(c) || !match.active.has(member)) break
          if (!sendReplay(c, payload)) break
        }
      }
      return
    }
    if (cmd === 53) {
      if (!options.experimentalGameSetup || room.system !== 'qp')
        return fail(c, cmd, 'Unsupported command')
      const match = room.match
      const qp = match?.quickPlay
      const current = matchGuard(room, match, room.playing)
      update(room)
      if (!current() || !room.members.has(c) || qp?.viewers.has(c)) return
      if (
        !send(c, 53, {
          players: [],
          match: { rb: { type: 'zenith' }, rrb: { type: 'zenith', scoreboard: [] } },
        }) ||
        !current() ||
        !match ||
        !qp
      )
        return
      if (sendQuickPlayBoards(c, room, match, current)) qp.viewers.add(c)
      return
    }
    // The replay stream already includes every attached board.
    if (cmd === 70 && room.system === 'qp') {
      if (
        data === 0 ||
        (Number.isInteger(data) && [...(room.match?.gameids.values() ?? [])].includes(data))
      )
        return
      return fail(c, cmd, 'Invalid game ID')
    }
    // Experimental, LOCAL Quick Play tower practice alongside a virtual
    // rival. Evidence: X-QP join + empty cmd53 spectator state, then START
    // sends cmd48 {mods:[],tutorial:boolean}. Presentation below (song
    // "none" + bgmnoreset/neverstopbgm, countdown shape) was verified against
    // real official Quick Play traffic: the "zenith" lobby theme keeps
    // playing into the game with no switch. Tower mechanics mirror the saved
    // bundle's solo Zenith setup. The rival is prerecorded observed traffic
    // (scrubbed): one full snapshot plus live replay frames that the client
    // renders exactly like relayed opponent traffic, ending in the
    // recording's natural topout. No authoritative simulation, no garbage
    // exchange, no submitted records. Scoped to experimentalGameSetup + room
    // system 'qp'; custom rooms stay fail-closed. The local-only mod
    // fragments (nohold/gravity/standard-mods) keep working as client config.
    // With experimentalZenithNohold, exactly ['nohold'] is additionally
    // accepted as a local-only fragment (zenith_mods ['nohold'],
    // display_hold false). Exact upstream nohold options, scoring, and tower
    // simulation remain UNKNOWN; no official-compatible proof is claimed.
    // With experimentalZenithGravity, exactly ['gravity'] receives the
    // client-only zenith_gravity flag. Other mods and combinations remain unsupported.
    // With experimentalZenithStandardMods, nonempty descriptor-validated
    // subsets of {nohold,gravity,messy,volatile,doublehole,allspin} (max 6,
    // any order) are local client config fragments only; each entry maps to
    // its client boolean in cmd63 with input-order zenith_mods. No
    // authoritative tower/score/result or official combination is claimed.
    if (cmd === 48) {
      if (!options.experimentalGameSetup || room.system !== 'qp')
        return fail(c, cmd, 'Unsupported command')
      // msgpackr decodes ordinary maps as Map and records as objects.
      let mods: unknown
      let tutorial: unknown
      let modsContainerIsMap = false
      if (data instanceof Map) {
        if (data.size !== 2 || !data.has('mods') || !data.has('tutorial'))
          return fail(c, cmd, 'Invalid Quick Play start')
        mods = data.get('mods')
        tutorial = data.get('tutorial')
        modsContainerIsMap = true
      } else if (!!data && typeof data === 'object' && !Array.isArray(data)) {
        if (
          !Object.hasOwn(data, 'mods') ||
          !Object.hasOwn(data, 'tutorial') ||
          Object.keys(data).length !== 2
        )
          return fail(c, cmd, 'Invalid Quick Play start')
        mods = (data as { mods?: unknown }).mods
        tutorial = (data as { tutorial?: unknown }).tutorial
      } else return fail(c, cmd, 'Invalid Quick Play start')
      let selectedMod: 'nohold' | 'gravity' | undefined
      let selectedStandardMods: string[] | undefined
      if (Array.isArray(mods) && mods.length === 0) {
        // Normal empty-mod path remains exactly current.
      } else if (options.experimentalZenithStandardMods === true) {
        // Local standard-mods fragments only: old single-mod flags neither
        // widen nor narrow acceptance here; validity comes solely from the
        // descriptor-validated fresh clone below.
        const clone = cloneStandardZenithMods(mods)
        if (!clone) return fail(c, cmd, 'Unsupported Quick Play mods')
        // Require the decoded container to retain the validated array as
        // an own data value. Normal MessagePack payloads have data fields.
        if (!modsContainerIsMap) {
          const containerDescriptor = Object.getOwnPropertyDescriptor(data as object, 'mods')
          if (
            !containerDescriptor ||
            !('value' in containerDescriptor) ||
            containerDescriptor.value !== mods
          )
            return fail(c, cmd, 'Unsupported Quick Play mods')
        }
        selectedStandardMods = clone
      } else {
        if (options.experimentalZenithNohold === true && isExactSingleNoholdMods(mods))
          selectedMod = 'nohold'
        else if (options.experimentalZenithGravity === true && isExactSingleGravityMods(mods))
          selectedMod = 'gravity'
        else return fail(c, cmd, 'Unsupported Quick Play mods')
        // Require the decoded container to retain the validated array as
        // an own data value. Normal MessagePack payloads have data fields.
        if (!modsContainerIsMap) {
          const containerDescriptor = Object.getOwnPropertyDescriptor(data as object, 'mods')
          if (
            !containerDescriptor ||
            !('value' in containerDescriptor) ||
            containerDescriptor.value !== mods
          )
            return fail(c, cmd, 'Unsupported Quick Play mods')
        }
      }
      if (typeof tutorial !== 'boolean') return fail(c, cmd, 'Invalid Quick Play start')
      const userid = c.user?.id
      const username = c.user?.username
      if (
        typeof userid !== 'string' ||
        !/^[0-9a-f]{24}$/i.test(userid) ||
        typeof username !== 'string' ||
        !username.trim()
      )
        return fail(c, cmd, 'Cannot build experimental game setup for this player')
      // Fresh arrays per start: never share the inbound mods reference and
      // never reuse a cached zenith_mods array across sessions.
      const standardHas = (name: string) => selectedStandardMods?.includes(name) === true
      const hasNohold = selectedStandardMods ? standardHas('nohold') : selectedMod === 'nohold'
      const hasGravity = selectedStandardMods ? standardHas('gravity') : selectedMod === 'gravity'
      const modArray = selectedStandardMods
        ? [...selectedStandardMods]
        : selectedMod
          ? [selectedMod]
          : []
      const modFlags = {
        nohold: hasNohold,
        gravity: hasGravity,
        messy: standardHas('messy'),
        volatile: standardHas('volatile'),
        doublehole: standardHas('doublehole'),
        allspin: standardHas('allspin'),
      }
      /** Mods are per player; the tower seed is shared by one round. */
      const towerPlayers = (
        entries: { userid: string; username: string; gameid: number }[],
        seed: number,
      ): QuickPlayPlayer[] =>
        buildMockMatch({ players: entries, seed }).ready.players.map((player) => ({
          ...player,
          options: {
            ...buildRivalTowerOptions({
              gameid: player.gameid,
              username: player.options.username,
              seed,
              mods: modArray,
              flags: modFlags,
            }),
            ...(tutorial && player.userid === userid ? { tutorial: true } : {}),
          },
        }))
      if (room.playing || room.match) {
        // A reload can join before the old tab's close reaches Ribbon.
        // Only a newer connection for the same player may replace that run.
        const members = [...room.members]
        const previous = members
          .slice(0, members.indexOf(c))
          .find((member) => member.user?.id === userid && room.match?.active.has(member))
        if (c.bracket === 'spectator') return fail(c, cmd, 'Match already started')
        if (previous) {
          leave(previous)
          send(previous, 130, { success: true })
          if (rooms.get(room.id) !== room || !room.members.has(c)) return
        } else if (!options.sharedQuickPlay) return fail(c, cmd, 'Match already started')
      }
      if (room.playing || room.match) {
        // Shared Quick Play has no round boundary for players: START during
        // a live round enters it with a fresh game ID, like the official
        // lobby where everyone climbs on their own schedule.
        const match = room.match
        const qp = match?.quickPlay
        if (!match || !qp || match.active.has(c)) return fail(c, cmd, 'Match already started')
        const gameid = room.nextGameId ?? 1
        if (gameid < 1 || gameid > 8191)
          return fail(c, cmd, 'Experimental game IDs exhausted for this room')
        room.nextGameId = gameid + 1
        let player: QuickPlayPlayer
        try {
          player = towerPlayers([{ userid, username, gameid }], qp.seed)[0]!
        } catch {
          return fail(c, cmd, 'Cannot build experimental game setup for this player')
        }
        const opponents = [...match.active].filter((member) => member !== c)
        match.gameids.set(c, gameid)
        match.active.add(c)
        match.early.set(c, new Set(opponents))
        for (const opponent of opponents) match.early.get(opponent)?.add(c)
        qp.players.set(c, player)
        qp.history.delete(c)
        qp.altitude.delete(c)
        // A previous run on this connection must not leak into the new game.
        if (match.attack) {
          match.attack.targetAssigned.delete(c)
          match.attack.targetReady.delete(c)
          match.attack.nextIgeId.delete(c)
          match.attack.lastIid.delete(c)
          match.attack.window.delete(c)
        }
        const current = matchGuard(room, match, true)
        if (!send(c, 63, { player })) {
          if (!current()) return
          leave(c)
          safeClose(c, 1011, 'Game setup delivery failed')
          return
        }
        // The bundled client keeps the boards it was spectating when its own
        // game begins (OnReplayEnter attaches, never replaces), so only an
        // entrant that never subscribed gets the live boards here.
        if (!qp.viewers.has(c)) {
          if (!sendQuickPlayBoards(c, room, match, current) || !match.active.has(c)) return
          qp.viewers.add(c)
        }
        for (const viewer of [...qp.viewers]) {
          if (!current() || !match.active.has(c)) return
          if (viewer !== c && room.members.has(viewer)) send(viewer, 63, { player })
        }
        if (!current() || !match.active.has(c)) return
        refreshAttackTargets(room, match)
        return
      }
      if (c.bracket === 'spectator') return fail(c, cmd, 'Spectators cannot start practice')
      // Per-live-room monotonic non-reused 13-bit game IDs, mirroring
      // custom starts: one for the starter, one for the virtual rival.
      // Validate input/user first; reject exhaustion before touching
      // playing/match/send. Both IDs are reserved (burned) here, before
      // building or sending, so builder and send failures never reuse
      // them. A fresh X-QP room object after empty deletion restarts at 1;
      // there is no cross-room global guarantee, no authentication/security
      // claim, and raw unsupported replay formats stay opaque. No result is
      // ever fabricated for Quick Play: the tower ends open-ended and the
      // local client falls back to its own replay statistics.
      const humans = [c]
      const chosenGameId = room.nextGameId ?? 1
      const rivalGameId = chosenGameId + humans.length
      if (chosenGameId < 1 || rivalGameId > 8191)
        return fail(c, cmd, 'Experimental game IDs exhausted for this room')
      room.nextGameId = rivalGameId + 1
      const rival = room.qpBot ?? makeQpBotConn()
      room.qpBot = rival
      const towerSeed = new DataView(bytes(4).buffer).getUint32(0) & 0x7fffffff
      let players: QuickPlayPlayer[]
      try {
        players = towerPlayers(
          [
            { userid, username, gameid: chosenGameId },
            { userid: RIVAL_BOT_USERID, username: RIVAL_BOT_USERNAME, gameid: rivalGameId },
          ],
          towerSeed,
        )
      } catch {
        return fail(c, cmd, 'Cannot build experimental game setup for this player')
      }
      const participants = [...humans, rival]
      room.generation = Symbol()
      room.playing = true
      room.match = {
        gameids: new Map(participants.map((member, index) => [member, chosenGameId + index])),
        active: new Set(participants),
        eliminated: [],
        ...(options.sharedQuickPlay
          ? {
              attack: makeAttackState(),
              quickPlay: {
                seed: towerSeed,
                players: new Map(participants.map((member, index) => [member, players[index]!])),
                viewers: new Set(room.members),
                history: new Map(),
                altitude: new Map(),
              },
            }
          : {}),
        early: new Map(
          humans.map((member) => [
            member,
            new Set(participants.filter((opponent) => opponent !== member)),
          ]),
        ),
      }
      room.postResult = undefined
      room.forfeitGrace = undefined
      const startedMatch = room.match
      const startedGeneration = room.generation
      const delayScaleOption = options.qpRivalDelayScale
      const delayScale =
        typeof delayScaleOption === 'number' && delayScaleOption >= 0 && delayScaleOption <= 60000
          ? delayScaleOption
          : 1
      const current = matchGuard(room, startedMatch, true)
      for (const [index, member] of humans.entries()) {
        if (!current()) return
        if (!startedMatch.active.has(member) || !room.members.has(member)) continue
        const orderedPlayers = [players[index]!, ...players.filter((_, i) => i !== index)]
        for (const player of orderedPlayers) {
          if (!current()) return
          if (!startedMatch.active.has(member) || !room.members.has(member)) break
          if (send(member, 63, { player })) continue
          if (!current()) return
          retireMatch(room)
          break
        }
      }
      if (startedMatch.quickPlay) {
        for (const member of startedMatch.quickPlay.viewers) {
          if (humans.includes(member)) continue
          for (const player of players) {
            if (!current() || !room.members.has(member)) break
            send(member, 63, { player })
          }
        }
      }
      if (room.match !== startedMatch || room.generation !== startedGeneration) return
      // Prerecorded rival: one full snapshot, then live replay frames at
      // recorded pacing, ending in the recording's natural topout. The
      // client renders these exactly like relayed opponent traffic.
      const viewers = startedMatch.quickPlay?.viewers ?? new Set(humans)
      const canWatch = (member: Connection) =>
        room.members.has(member) && (startedMatch.quickPlay || startedMatch.active.has(member))
      const sendToHumans = (deliver: (member: Connection) => boolean) => {
        let delivered = false
        for (const member of [...viewers]) {
          if (!current()) return false
          if (canWatch(member) && deliver(member)) delivered = true
        }
        return delivered && current()
      }
      const cancelRivalStream = scheduleRivalStream(
        rivalGameId,
        {
          sendSnapshot: (data) => {
            if (startedMatch.quickPlay)
              rememberQpReplay(
                startedMatch.quickPlay,
                rival,
                encodeRibbonCommand(65, data).subarray(1),
              )
            return sendToHumans((member) => send(member, 65, data))
          },
          sendLiveFrame: (body) => {
            const payload = concat(new Uint8Array([62]), body)
            if (startedMatch.quickPlay) {
              if (detectReplayEndReason(body) != null) {
                startedMatch.active.delete(rival)
                startedMatch.quickPlay.history.delete(rival)
              } else rememberQpReplay(startedMatch.quickPlay, rival, payload)
            }
            return sendToHumans((member) => sendReplay(member, payload))
          },
          isLive: () => current() && [...viewers].some(canWatch),
        },
        delayScale,
      )
      if (room.match !== startedMatch || room.generation !== startedGeneration) {
        try {
          cancelRivalStream()
        } catch {
          // Fail closed: a synchronous reentrant retire already cleared state.
        }
        return
      }
      // Live tower scoreboard pushes (cmd 61 {sb}): the bundled panel only
      // re-reads match.rrb via game.match.score. The rival follows the replay
      // track and humans report altitude from their local board.
      const matchStartMs = Date.now()
      let scoreTimer: ReturnType<typeof setTimeout> | undefined
      // Latch for this generation's scoreboard loop. Set before clearing so
      // a synchronous reentrant arm during clearTimeout cannot revive it.
      let scoreStopped = false
      const stopScore = (): void => {
        scoreStopped = true
        const pending = scoreTimer
        scoreTimer = undefined
        if (pending !== undefined) {
          try {
            clearTimeout(pending)
          } catch {
            // A hostile timer can keep its handle, but the latch prevents sends.
          }
        }
      }
      const armScore = (ms: number): void => {
        if (scoreStopped) return
        if (room.match !== startedMatch || room.generation !== startedGeneration) return
        let fired = false
        const t = setTimeout(() => {
          fired = true
          if (scoreTimer === t) scoreTimer = undefined
          pushScoreboard()
        }, ms)
        ;(t as unknown as { unref?: () => void }).unref?.()
        if (fired) return // Synchronously delivered: the tick already ran.
        if (scoreStopped) {
          clearTimeout(t)
          return
        }
        if (room.match !== startedMatch || room.generation !== startedGeneration) {
          clearTimeout(t)
          return
        }
        if (scoreTimer !== undefined) {
          // A reentrant arm installed a newer timer; drop ours.
          clearTimeout(t)
          return
        }
        scoreTimer = t
      }
      const pushScoreboard = (): void => {
        if (scoreStopped) return
        if (
          room.match !== startedMatch ||
          room.generation !== startedGeneration ||
          ![...viewers].some(canWatch)
        )
          return
        let scoreboard: ReturnType<typeof qpScoreboard>
        try {
          // Wall-clock adjustments can move time backwards during a match.
          const elapsed = Math.max(0, Math.min(65, (Date.now() - matchStartMs) / 1000))
          const altitude = rivalAltitudeAt(elapsed)
          scoreboard = qpScoreboard(room, altitude, rivalRankAt(altitude))
        } catch {
          // A malformed injected identity or clock must not escape an async
          // timer callback and crash the local server. Stop this score loop.
          stopScore()
          return
        }
        if (!sendToHumans((member) => send(member, 61, { sb: scoreboard }))) return
        // The send above can synchronously retire (and cancel) this loop or
        // replace it; re-check the latch and the generation guard so the old
        // tick never re-arms itself over a newer state.
        if (scoreStopped) return
        if (
          room.match !== startedMatch ||
          room.generation !== startedGeneration ||
          ![...viewers].some(canWatch)
        )
          return
        // Keep accelerated tests from spinning a zero-delay loop.
        armScore(Math.max(50, (startedMatch.quickPlay ? 1000 : 5000) * delayScale))
      }
      const cancelBoth = (): void => {
        try {
          cancelRivalStream()
        } finally {
          stopScore()
        }
      }
      bindQpRivalCancel(room, startedMatch, startedGeneration, cancelBoth)
      armScore(2000 * delayScale)
      return
    }
    // tetrio-tui sends room.bracket.switch as the literal bracket string:
    // https://github.com/twaldin/tetrio-tui/blob/main/src/net/session.ts
    // Only self-switching is evidenced here; room.update (138) is our mock
    // synchronization, not a claim about the official server's response.
    if (cmd === 145) {
      if (data !== 'player' && data !== 'spectator') return fail(c, cmd, 'Invalid bracket')
      c.bracket = data
      const aborted = data === 'spectator' && abortUnreportedDeparture(room, c)
      // Switching back cannot rejoin a match that was already in progress.
      if (data === 'spectator') room.match?.active.delete(c)
      dropGrace(room, c)
      const qpRetired = qpShouldRetire(room)
      if (qpRetired) {
        retireMatch(room)
      }
      if (aborted) {
        const current = matchGuard(room, undefined, false)
        if (guardedBroadcast(room, 56, null, current)) guardedUpdate(room, current)
      } else if (qpRetired) {
        const current = matchGuard(room, undefined, false)
        guardedUpdate(room, current)
      } else update(room)
      return
    }
    // The observed client sends [] when saving with no changed options.
    // Nonempty saves carry [{ index, value }] rows (dotted paths such as
    // options.allow180); validated rows merge into the stored room config,
    // broadcast to all members, and apply to subsequent custom starts.
    if (cmd === 137) {
      if (room.host !== c) return fail(c, cmd, 'Only the host may configure the room')
      if (!Array.isArray(data)) return fail(c, cmd, 'Unsupported room configuration')
      if (data.length === 0) return
      if (room.system === 'qp') return fail(c, cmd, 'Quick Play has no room configuration')
      let next: RoomConfigState
      try {
        next = applyRoomConfigEntries(room.roomConfig, data)
      } catch {
        return fail(c, cmd, 'Unsupported room configuration')
      }
      try {
        options.roomStore?.save(room.id, next)
      } catch {
        return fail(c, cmd, 'Could not save the room')
      }
      room.roomConfig = next
      room.public = next.room.public
      update(room)
      return
    }
    // Experimental setup uses the observed envelope with the client's
    // DEFAULT preset game rules; it is not an authoritative match.
    if (cmd === 132 || cmd === 131) {
      if (room.system === 'qp') {
        if (cmd === 132) return fail(c, cmd, 'Quick Play games are not implemented')
        // Experimental QP abort retires the requester's own versus session
        // so a later START (restart) is allowed. No winner/result is invented.
        if (!options.experimentalGameSetup) return fail(c, cmd, 'Unsupported command')
        if (!room.playing || !room.match || !room.match.active.has(c))
          return fail(c, cmd, 'Not an active match player')
        retireMatch(room)
        const current = matchGuard(room, undefined, false)
        if (!guardedBroadcast(room, 131, { room: room.id, by: c.user.id }, current)) return
        if (!guardedBroadcast(room, 56, null, current)) return
        guardedUpdate(room, current)
        return
      }
      if (room.host !== c) return fail(c, cmd, 'Only the host may control the match')
      // Both mock start modes reject retries while the current match is active.
      if (cmd === 132 && room.playing) return fail(c, cmd, 'Match already started')
      let setup: ReturnType<typeof buildMockMatch> | undefined
      let match: Room['match']
      if (cmd === 132 && options.experimentalGameSetup) {
        const players = [...room.members].filter((member) => member.bracket !== 'spectator')
        // Preflight 2..16 active players before reserving game IDs or sending
        // ready/start. Reject identities the pure result builders cannot use.
        // Also reject exact duplicate usernames to avoid ambiguous name-based
        // result displays: the FFA result path rejects them, and 1v1 is
        // restricted even though its result builder accepts them. The static
        // error leaks no tokens or names. Solo, >16, nonexperimental, QP and
        // spectator-excluded rosters keep prior behavior.
        if (players.length >= 2 && players.length <= 16) {
          try {
            const detached = players.map((member) => ({
              id: member.user!.id,
              username: member.user!.username,
            }))
            if (new Set(detached.map((entry) => entry.username)).size !== detached.length)
              throw new Error('duplicate usernames')
            if (detached.length === 2) {
              buildMockGameEnd({ players: detached, loserId: detached[0]!.id })
            } else {
              buildMockMultiGameEnd({
                players: detached,
                ranking: detached.map((entry) => entry.id),
              })
            }
          } catch {
            return fail(c, cmd, 'Cannot build experimental game setup for these players')
          }
        }
        // Room-scoped monotonic non-reused 13-bit IDs for ALL experimental
        // custom starts. First custom start allocates from 1; contiguous N
        // IDs are reserved before building/any send and burned on failed
        // builds, aborts, losses, roster changes or attack-mode switches.
        const firstGameId = room.nextGameId ?? 1
        if (players.length > 0) {
          if (firstGameId + players.length - 1 > 8191)
            return fail(c, cmd, 'Experimental game IDs exhausted for this room')
          room.nextGameId = firstGameId + players.length
        }
        match = {
          gameids: new Map(players.map((member, index) => [member, index + firstGameId])),
          active: new Set(players),
          eliminated: [],
          startedAt: performance.now(),
          lostAt: new Map(),
          early: new Map(
            players.map((recipient) => [
              recipient,
              new Set(players.filter((p) => p !== recipient)),
            ]),
          ),
        }
        try {
          setup = buildMockMatch({
            players: players.map((member) => ({
              userid: member.user!.id,
              username: member.user!.username,
              gameid: match!.gameids.get(member)!,
            })),
            seed: new DataView(bytes(4).buffer).getUint32(0) & 0x7fffffff,
            gameOptions: { ...room.roomConfig.game },
          })
        } catch {
          return fail(c, cmd, 'Cannot build experimental game setup for these players')
        }
        // Garbage system on for every custom match: without hasgarbage the
        // engine generates no attacks at all (no sends, stats, or sounds).
        // Delivery still needs the self-report bridge below (1v1 only).
        // Versus HUD (usernames, attack/pieces/VS counters, garbage meter)
        // is likewise server-provided: the client hides these at schema
        // defaults and the settings screen has no rows for them.
        if (match && setup) {
          for (const player of setup.ready.players) {
            Object.assign(player.options, {
              hasgarbage: true,
              display_username: true,
              slot_counter1: 'attack',
              slot_counter2: 'pieces',
              slot_counter5: 'vs',
              slot_bar1: 'impending',
              ...room.roomConfig.extras,
            })
          }
        }
        // Self-reported attacks: game setup, non-system room, at least 2
        // original players. The flag is accepted for back-compat but no
        // longer required. With 3 or more players each one targets the next
        // living player in roster order. Solo and QP keep the stock ready
        // shape without this routing. Intentional limit: the bridge is
        // cheat-able client self-report, never authoritative.
        const attackEligible = room.system !== 'qp' && players.length >= 2
        if (attackEligible && match) match.attack = makeAttackState()
        if (match && setup && room.system !== 'qp') {
          const ready = setup.ready.players as { userid?: unknown }[]
          match.spectate = {
            present: new Set(room.members),
            players: new Map(
              players.flatMap((member) => {
                const entry = ready.find((player) => player.userid === member.user!.id)
                return entry ? [[member, entry] as const] : []
              }),
            ),
            history: new Map(),
            viewers: new Map(),
          }
        }
      }
      const wasPlaying = room.playing
      room.generation = Symbol()
      room.playing = cmd === 132
      room.match = match
      // Any host abort or new match invalidates all per-match grants.
      room.postResult = undefined
      room.forfeitGrace = undefined
      if (cmd === 131) {
        const current = matchGuard(room, undefined, false)
        if (!guardedBroadcast(room, cmd, { room: room.id, by: c.user.id }, current)) return
        // The native client tears down the game on the distinct game.abort event.
        if (wasPlaying && !guardedBroadcast(room, 56, null, current)) return
        guardedUpdate(room, current)
        return
      }
      if (setup && match) {
        // Experimental start only: one recipient snapshot shared by the
        // 132/51/52 phases, guarded by the new match identity. A synchronous
        // abort/restart/close/delete during any phase stops the stale
        // remainder; a synchronous join stays out of the old phases (it keeps
        // its own join ack plus the latest 138). 51 failure still only clears
        // that recipient's early eligibility. No new commands/results/timers.
        const current = matchGuard(room, match, true)
        const recipients = [...room.members] // Single snapshot for 132/51/52.
        if (!guardedBroadcast(room, cmd, { room: room.id, by: c.user.id }, current, recipients))
          return
        for (const member of recipients) {
          if (!current()) return
          if (!room.members.has(member)) continue
          if (!send(member, 51, setup.ready)) match?.early.get(member)?.clear()
        }
        if (!current()) return
        guardedUpdate(room, current)
        if (!current()) return
        guardedBroadcast(room, 52, setup.start, current, recipients)
        return
      }
      // Default start only (room.match stays undefined): one recipient
      // snapshot for the 132/update phases, guarded by the new playing
      // identity. A synchronous abort/restart/close/delete during 132 stops
      // the stale remainder; a synchronous join stays out of the old 132
      // (it keeps its own join ack plus the latest 138). No new
      // commands/results/timers.
      const current = matchGuard(room, undefined, true)
      const recipients = [...room.members] // Single snapshot for default 132.
      if (!guardedBroadcast(room, cmd, { room: room.id, by: c.user.id }, current, recipients))
        return
      guardedUpdate(room, current)
      return
    }
    if (cmd === 150) {
      const text = typeof data === 'string' ? data : data?.content
      if (typeof text !== 'string' || text.length > 1000)
        return fail(c, cmd, 'Invalid chat message')
      broadcast(room, 149, { user: c.user, content: text })
      return
    }
    // Replay relay is unconditional, not a real scope subscription. Only original
    // active players can receive an experimental early marker on the first scope.
    if (cmd === 68 || cmd === 69) {
      // The client can unsubscribe after the result has already retired the
      // match. A valid stop is harmless, but a new scope still needs a match.
      if (!room.playing && cmd === 69 && options.experimentalGameSetup) {
        if (!Number.isInteger(data) || data < 0 || data > 8191)
          return fail(c, cmd, 'Invalid game ID')
        return
      }
      if (!room.playing) return fail(c, cmd, 'Match not started')
      if (!Number.isInteger(data) || data < 0 || data > 8191) return fail(c, cmd, 'Invalid game ID')
      const match = room.match
      if (!match) return
      const target = [...match.gameids].find(([, id]) => id === data)?.[0]
      if (!target || target === c) return
      const eligible = match.early.get(c)
      // A stop permanently consumes the pair even if the target has departed.
      if (cmd === 69) {
        eligible?.delete(target)
        return
      }
      if (!match.active.has(target)) return
      if (match.quickPlay) {
        if (!match.quickPlay.viewers.has(c)) return
      } else if (match.spectate?.viewers.has(c)) {
        // A late spectator's boards start from their replayed prefix.
        if (!match.spectate.viewers.get(c)!.has(target)) return
      } else if (!match.active.has(c) || !eligible?.delete(target)) return
      send(c, 65, { gameid: data, data: 'early' })
      return
    }
    // Experimental explicit forfeit. For exactly two original active member
    // connections under experimentalGameSetup in a non-QP room, resolve a
    // mock 1v1 result. For 3..16-player non-QP FFA under experimentalGameSetup,
    // recognize the forfeiter as eliminated (active removal + single eliminated
    // append before any socket send) and relay the existing synthetic cmd67
    // once; while >=2 remain the match continues with a single-use forfeit
    // grace, while a final single survivor with full accounting emits a
    // detached winner-first multi result. Otherwise retire without a result.
    if (cmd === 50 && room.match) {
      const gameid = room.match.gameids.get(c)
      if (!room.playing || gameid === undefined || !room.match.active.has(c))
        return fail(c, cmd, 'Not an active match player')
      const match = room.match
      const candidates = [...match.gameids.keys()]
      const isExperimental1v1 =
        options.experimentalGameSetup &&
        room.system !== 'qp' &&
        match.gameids.size === 2 &&
        match.active.size === 2 &&
        candidates.every((player) => match.active.has(player) && room.members.has(player))
      let result: ReturnType<typeof buildMockGameEnd> | undefined
      if (isExperimental1v1) {
        try {
          result = buildMockGameEnd({
            players: candidates.map((player) => ({
              id: player.user!.id,
              username: player.user!.username,
            })),
            loserId: c.user.id,
          })
          if (result) applyFinalStats(result, room)
        } catch {
          result = undefined
        }
      }
      if (isExperimental1v1 && result) {
        const forfeiterGameid = match.gameids.get(c)
        const survivor = candidates.find((player) => player !== c)
        const survivorGameid = survivor ? match.gameids.get(survivor) : undefined
        // Mark the forfeiter inactive before relaying the synthetic event.
        match.active.delete(c)
        dropEarlyPairs(match, c)
        // Transition before fan-out so synchronous socket adapters cannot
        // re-enter a half-retired match and trigger a second forfeit event.
        retireMatch(
          room,
          survivor !== undefined && survivorGameid !== undefined && forfeiterGameid !== undefined
            ? new Map([
                [survivor, { gameid: survivorGameid, reason: 'winner' }],
                [c, { gameid: forfeiterGameid, reason: 'forfeit' }],
              ])
            : undefined,
        )
        const current = matchGuard(room, undefined, false)
        if (
          !guardedBroadcast(
            room,
            67,
            {
              gameid,
              data: { gameoverreason: 'forfeit', fire: 0, killer: { gameid: 0, type: 'sizzle' } },
            },
            current,
          )
        )
          return
        if (!guardedBroadcast(room, 57, result, current)) return
        guardedUpdate(room, current)
        return
      }
      const isExperimentalFfaExplicit =
        options.experimentalGameSetup &&
        room.system !== 'qp' &&
        match.gameids.size >= 3 &&
        match.gameids.size <= 16 &&
        room.members.has(c)
      if (isExperimentalFfaExplicit) {
        const ffaGuardBefore = matchGuard(room, match, true)
        const eliminatedAfter = match.eliminated.includes(c)
          ? [...match.eliminated]
          : [...match.eliminated, c]
        const activeAfter = [...match.active].filter((p) => p !== c)
        const accounted =
          activeAfter.length === 1 &&
          eliminatedAfter.length + activeAfter.length === match.gameids.size &&
          [...match.gameids.keys()].every(
            (k) => activeAfter.includes(k) || eliminatedAfter.includes(k),
          )
        let finalResult: ReturnType<typeof buildMockMultiGameEnd> | undefined
        let finalWinner: Connection | undefined
        let finalWinnerGameid: number | undefined
        if (accounted) {
          try {
            const winner = activeAfter[0]!
            if (room.members.has(winner) && winner.user) {
              const roster = [...match.gameids.keys()]
              const hasUser = roster.every(
                (p) => typeof p.user?.id === 'string' && typeof p.user?.username === 'string',
              )
              const players = hasUser
                ? roster.map((p) => ({ id: p.user!.id, username: p.user!.username }))
                : []
              const usernames = new Set(players.map((p) => p.username))
              if (hasUser && usernames.size === players.length) {
                const ranking = [
                  winner.user!.id,
                  ...eliminatedAfter
                    .slice()
                    .reverse()
                    .map((p) => p.user!.id),
                ]
                const built = buildMockMultiGameEnd({ players, ranking })
                const departedById = new Map<string, boolean>()
                for (const conn of roster)
                  departedById.set(conn.user!.id.toLowerCase(), !room.members.has(conn))
                for (const board of [built.leaderboard, built.scoreboard] as const) {
                  for (const entry of board) {
                    if (departedById.get(entry.id.toLowerCase())) entry.active = false
                  }
                }
                finalResult = built
                finalWinner = winner
                finalWinnerGameid = match.gameids.get(winner)
                applyFinalStats(finalResult, room)
              }
            }
          } catch {
            finalResult = undefined
            finalWinner = undefined
            finalWinnerGameid = undefined
          }
        }
        if (finalResult && finalWinner && finalWinnerGameid !== undefined) {
          if (!ffaGuardBefore()) return
          // Full state transition before any socket send: eliminate, clear
          // grants, retire the match, then bind survivor winner + forfeiter
          // forfeit one-shot slots (the native terminal may arrive after the
          // synthetic 67). Expected fan-out ordering is 67 -> 57 -> 138.
          match.active.delete(c)
          eliminate(match, c)
          dropEarlyPairs(match, c)
          const forfeiterGameid = match.gameids.get(c)
          retireMatch(
            room,
            forfeiterGameid !== undefined
              ? new Map([
                  [finalWinner, { gameid: finalWinnerGameid, reason: 'winner' }],
                  [c, { gameid: forfeiterGameid, reason: 'forfeit' }],
                ])
              : new Map([[finalWinner, { gameid: finalWinnerGameid, reason: 'winner' }]]),
          )
          const current = matchGuard(room, undefined, false)
          if (
            !guardedBroadcast(
              room,
              67,
              {
                gameid,
                data: { gameoverreason: 'forfeit', fire: 0, killer: { gameid: 0, type: 'sizzle' } },
              },
              current,
            )
          )
            return
          if (!guardedBroadcast(room, 57, finalResult, current)) return
          guardedUpdate(room, current)
          return
        }
        if (activeAfter.length === 1) {
          if (!ffaGuardBefore()) return
          retireMatch(room)
          const current = matchGuard(room, undefined, false)
          if (!guardedBroadcast(room, 56, null, current)) return
          guardedUpdate(room, current)
          return
        }
        // Non-final (or invalid ranking fail-closed): eliminate once before
        // the single synthetic relay, grant one relay-only forfeit frame while
        // playing, and continue the match with no 57 and no lobby update.
        match.active.delete(c)
        eliminate(match, c)
        dropEarlyPairs(match, c)
        if (!room.forfeitGrace) room.forfeitGrace = new Map()
        room.forfeitGrace.set(c, { gameid })
        guardedBroadcast(
          room,
          67,
          {
            gameid,
            data: { gameoverreason: 'forfeit', fire: 0, killer: { gameid: 0, type: 'sizzle' } },
          },
          matchGuard(room, match, true),
        )
        refreshAttackTargets(room, match)
        return
      }
      // Fallback retirement: no winner or match result.
      match.active.delete(c)
      match.quickPlay?.history.delete(c)
      dropEarlyPairs(match, c)
      // Retire QP before delivery, so a callback cannot replace a session that
      // this old command then accidentally tears down.
      const retireQp = qpShouldRetire(room)
      if (retireQp) {
        retireMatch(room)
      }
      const current = matchGuard(room, retireQp ? undefined : match, !retireQp)
      if (
        !guardedBroadcast(
          room,
          67,
          {
            gameid,
            data: { gameoverreason: 'forfeit', fire: 0, killer: { gameid: 0, type: 'sizzle' } },
          },
          current,
        )
      )
        return
      if (retireQp) {
        if (match.quickPlay)
          guardedBroadcast(room, 61, { sb: [] }, current, [...match.quickPlay.viewers])
        guardedUpdate(room, current)
      } else refreshAttackTargets(room, match)
      return
    }
    // Relay client-owned game events, not authoritative game simulation or replay verification.
    if ((cmd >= 62 && cmd <= 67) || cmd === 51 || cmd === 50 || cmd === 54) {
      if (!room.playing) {
        // Experimental 1v1 post-result grace: each eligible original player
        // may send at most one cmd62 end frame with its bound gameid and
        // reason after the 1v1 result was broadcast. Results are not
        // authoritative and the body beyond the parsed prefix is not validated.
        if (cmd === 62 && rawPayload) {
          const allowed = room.postResult?.get(c)
          if (allowed !== undefined && room.members.has(c)) {
            const body = rawPayload.subarray(1)
            // Truncated gameid closes the sender, which also revokes the slot.
            const gid = replayGameId(body)
            if (
              gid !== undefined &&
              gid === allowed.gameid &&
              detectReplayEndReason(body) === allowed.reason
            ) {
              // Consume before fan-out even if a recipient drops the packet;
              // socket adapters may synchronously re-enter or close connections.
              room.postResult?.delete(c)
              if (room.postResult?.size === 0) room.postResult = undefined
              const current = matchGuard(room, undefined, false)
              relayReplay(room, c, rawPayload!, current)
              return
            }
          }
        }
        return fail(c, cmd, 'Match not started')
      }
      if (cmd === 62) {
        if (room.match) {
          const grace = room.forfeitGrace?.get(c)
          if (grace !== undefined) {
            // Single-use relay-only forfeit grace from a non-final explicit 50:
            // same original connection and bound gameid, forfeit reason only.
            // Wrong id/reason preserves the grant; unrelated frames never relay.
            const bound = room.match.gameids.get(c)
            const rawGid = replayGameId(rawPayload!.subarray(1))
            if (rawGid !== undefined && rawGid !== bound)
              return fail(c, cmd, 'Replay game ID does not match player')
            if (rawGid !== grace.gameid || rawGid !== bound)
              return fail(c, cmd, 'Replay game ID does not match player')
            const graceReason = detectReplayEndReason(rawPayload!.subarray(1))
            if (graceReason !== 'forfeit') return fail(c, cmd, 'Not an active match player')
            // Consume single-use before fan-out to block reentrant duplicates.
            room.forfeitGrace?.delete(c)
            if (room.forfeitGrace && room.forfeitGrace.size === 0) room.forfeitGrace = undefined
            const current = matchGuard(room, room.match, true)
            relayReplay(room, c, rawPayload!, current)
            return
          }
          if (!room.match.active.has(c)) return fail(c, cmd, 'Not an active match player')
          const gameid = replayGameId(rawPayload!.subarray(1))
          if (gameid !== undefined && gameid !== room.match.gameids.get(c))
            return fail(c, cmd, 'Replay game ID does not match player')
        }
        // Opt-in target handshake: first bound-id replay per sender unicasts
        // its target. Runs before the opaque relay below so the receiver's
        // listener already exists; existing relay bytes/order are unchanged.
        const matchBeforeTarget = room.match
        // A first replay may already be terminal. Do not send a target event
        // before retiring it: delivery can synchronously re-enter the server.
        const attack = matchBeforeTarget?.attack
        const terminal =
          attack && !attack.targetAssigned.has(c)
            ? detectReplayEndReason(rawPayload!.subarray(1))
            : undefined
        if (!isLossReason(terminal)) maybeAssignAttackTarget(c, room, rawPayload)
        // Delivery can synchronously re-enter and abort or replace the match.
        if (room.match !== matchBeforeTarget || !room.playing) return
      }
      if (cmd === 65 || cmd === 67) {
        // msgpackr decodes ordinary MessagePack maps as Map and records as objects.
        const gameid = data instanceof Map ? data.get('gameid') : data?.gameid
        const hasData =
          data instanceof Map
            ? data.has('data')
            : !!data &&
              typeof data === 'object' &&
              !Array.isArray(data) &&
              Object.hasOwn(data, 'data')
        if (!hasData || !Number.isInteger(gameid) || gameid < 0 || gameid > 8191)
          return fail(c, cmd, 'Invalid replay envelope')
        if (room.match) {
          if (!room.match.active.has(c)) return fail(c, cmd, 'Not an active match player')
          if (gameid !== room.match.gameids.get(c))
            return fail(c, cmd, 'Replay game ID does not match player')
        }
      }
      // Narrow experimental 3..16 FFA self-reported cmd62 topout/forfeit
      // lifecycle only. First recognized bound-gameid terminal on an active
      // connection removes it from active and appends once to eliminated;
      // relay stays byte-identical with NO 57 while >=2 active. When the next
      // recognized loss leaves exactly one active and every original
      // allocation is accounted for (active or previously recognized
      // eliminated, including explicit cmd50 forfeiters), build a detached
      // winner-first multi result in reverse elimination order. Departed
      // eliminated players keep their recognized elimination; winner/active
      // must still belong to the room. Scoreboard and leaderboard mark
      // departed connections active:false. Unaccounted departures (malicious
      // disconnect without terminal) still fail closed via nonaccounting.
      // Cap 16 regardless maxRoomSize.
      if (cmd === 62 && room.match) {
        const ffa = room.match
        const ffaEligible =
          options.experimentalGameSetup &&
          room.system !== 'qp' &&
          ffa.gameids.size >= 3 &&
          ffa.gameids.size <= 16
        if (ffaEligible && ffa.active.has(c)) {
          const ffaGid = replayGameId(rawPayload!.subarray(1))
          const ffaReason =
            ffaGid === ffa.gameids.get(c)
              ? detectReplayEndReason(rawPayload!.subarray(1))
              : undefined
          if (isLossReason(ffaReason)) {
            const ffaGuardBefore = matchGuard(room, ffa, true)
            const eliminatedAfter = ffa.eliminated.includes(c)
              ? [...ffa.eliminated]
              : [...ffa.eliminated, c]
            const activeAfter = [...ffa.active].filter((p) => p !== c)
            const accounted =
              activeAfter.length === 1 &&
              eliminatedAfter.length + activeAfter.length === ffa.gameids.size &&
              [...ffa.gameids.keys()].every(
                (k) => activeAfter.includes(k) || eliminatedAfter.includes(k),
              )
            let finalResult: ReturnType<typeof buildMockMultiGameEnd> | undefined
            let finalWinner: Connection | undefined
            let finalWinnerGameid: number | undefined
            if (accounted) {
              try {
                const winner = activeAfter[0]!
                if (room.members.has(winner) && winner.user) {
                  const roster = [...ffa.gameids.keys()]
                  const hasUser = roster.every(
                    (p) => typeof p.user?.id === 'string' && typeof p.user?.username === 'string',
                  )
                  const players = hasUser
                    ? roster.map((p) => ({ id: p.user!.id, username: p.user!.username }))
                    : []
                  const usernames = new Set(players.map((p) => p.username))
                  if (hasUser && usernames.size === players.length) {
                    const ranking = [
                      winner.user!.id,
                      ...eliminatedAfter
                        .slice()
                        .reverse()
                        .map((p) => p.user!.id),
                    ]
                    const built = buildMockMultiGameEnd({ players, ranking })
                    // Patch active:false for departed original connections.
                    const departedById = new Map<string, boolean>()
                    for (const conn of roster)
                      departedById.set(conn.user!.id.toLowerCase(), !room.members.has(conn))
                    for (const board of [built.leaderboard, built.scoreboard] as const) {
                      for (const entry of board) {
                        if (departedById.get(entry.id.toLowerCase())) entry.active = false
                      }
                    }
                    finalResult = built
                    finalWinner = winner
                    finalWinnerGameid = ffa.gameids.get(winner)
                    applyFinalStats(finalResult, room)
                  }
                }
              } catch {
                finalResult = undefined
                finalWinner = undefined
                finalWinnerGameid = undefined
              }
            }
            if (finalResult && finalWinner && finalWinnerGameid !== undefined) {
              if (!ffaGuardBefore()) return
              // Full state transition before any socket send.
              ffa.active.delete(c)
              eliminate(ffa, c)
              dropEarlyPairs(ffa, c)
              retireMatch(
                room,
                new Map([[finalWinner, { gameid: finalWinnerGameid, reason: 'winner' }]]),
              )
              const current = matchGuard(room, undefined, false)
              if (!relayReplay(room, c, rawPayload!, current)) return
              if (!guardedBroadcast(room, 57, finalResult, current)) return
              guardedUpdate(room, current)
              return
            }
            if (activeAfter.length === 1) {
              if (!ffaGuardBefore()) return
              retireMatch(room)
              const current = matchGuard(room, undefined, false)
              if (!guardedBroadcast(room, 56, null, current)) return
              guardedUpdate(room, current)
              return
            }
            // Non-final (or invalid ranking): elimination before relay, no 57.
            ffa.active.delete(c)
            eliminate(ffa, c)
            dropEarlyPairs(ffa, c)
            const current = matchGuard(room, ffa, true)
            if (
              relayReplay(room, c, rawPayload!, current, (member) =>
                ffa.early.get(member)?.delete(c),
              )
            )
              refreshAttackTargets(room, ffa)
            return
          }
        }
      }
      if (cmd === 62 || cmd === 65 || cmd === 67) {
        const match = room.match
        const terminalReason =
          cmd === 62 &&
          match?.active.has(c) &&
          replayGameId(rawPayload!.subarray(1)) === match.gameids.get(c)
            ? detectReplayEndReason(rawPayload!.subarray(1))
            : undefined
        const selfReportedLoss = isLossReason(terminalReason)
        let result: ReturnType<typeof buildMockGameEnd> | undefined
        let retired = false
        if (room.system === 'qp' && terminalReason != null) {
          match!.active.delete(c)
          match!.quickPlay?.history.delete(c)
          dropEarlyPairs(match!, c)
          retired = qpShouldRetire(room)
        } else if (match?.gameids.size === 2 && match.active.size === 2 && selfReportedLoss) {
          const players = [...match.gameids.keys()]
          if (players.every((player) => match.active.has(player) && room.members.has(player))) {
            try {
              result = buildMockGameEnd({
                players: players.map((player) => ({
                  id: player.user!.id,
                  username: player.user!.username,
                })),
                loserId: c.user.id,
              })
              if (result) applyFinalStats(result, room)
            } catch {
              // Invalid identities retain the match and the opaque relay.
            }
            if (result) {
              retired = true
              const winner = players.find((player) => player !== c)
              const winnerGameid = winner ? match.gameids.get(winner) : undefined
              room.postResult =
                winner !== undefined && winnerGameid !== undefined
                  ? new Map([[winner, { gameid: winnerGameid, reason: 'winner' }]])
                  : undefined
            }
          }
        }
        if (retired) {
          // The guard below observes the retired identity.
          retireMatch(room, result ? room.postResult : undefined)
        }
        if (match?.quickPlay && terminalReason === undefined && cmd !== 67)
          rememberQpReplay(match.quickPlay, c, rawPayload!)
        else if (match?.spectate && match.active.has(c) && terminalReason == null && cmd === 62)
          rememberQpReplay(match.spectate, c, rawPayload!)
        const generation = room.generation
        const current = () =>
          rooms.get(room.id) === room &&
          room.generation === generation &&
          (retired ? !room.playing && !room.match : room.playing && room.match === match)
        // The transition and grace grant precede sends; the replay still precedes 57.
        const recipients = [...room.members] // Snapshot before synchronous socket callbacks.
        for (const member of recipients) {
          if (!current()) return
          if (member === c || !room.members.has(member)) continue
          if (match?.quickPlay && !match.quickPlay.viewers.has(member)) continue
          // A late spectator gets a board's live frames only after its prefix.
          if (
            match?.spectate &&
            !match.spectate.present.has(member) &&
            !match.spectate.viewers.get(member)?.has(c)
          )
            continue
          if (!sendReplay(member, rawPayload!)) match?.early.get(member)?.delete(c)
        }
        if (!retired && match && room.system === 'qp' && terminalReason != null && current())
          refreshAttackTargets(room, match)
        if (retired && current()) {
          if (match?.quickPlay)
            guardedBroadcast(room, 61, { sb: [] }, current, [...match.quickPlay.viewers])
          if (result) {
            const recipients = [...room.members] // Snapshot before synchronous socket callbacks.
            for (const member of recipients) {
              if (!current()) return
              if (room.members.has(member)) send(member, 57, result)
            }
          }
          // Terminal lobby fan-out uses the same revision-guarded path as
          // every other 138: the snapshot is taken once and a nested
          // membership change supersedes this fan-out. 62/57 order and the
          // winner grace above are unchanged.
          if (!current()) return
          guardedUpdate(room, current)
        }
      } else broadcast(room, cmd, { user: c.user.id, data }, c)
      return
    }
    fail(c, cmd, 'Unsupported command')
  }
  function receive(c: Connection, input: Uint8Array, depth = 0) {
    if (input.length > maxPacket || depth > 4)
      throw new Error('Packet too large or nested too deeply')
    const p = parseRibbonPacket(input, true)
    if (!c.hello && (p.code !== 25 || p.id !== undefined)) throw new Error('Expected hello')
    if (p.id !== undefined) {
      if (p.id !== c.received + 1) throw new Error('Out-of-order packet')
      c.received = p.id
    }
    if (p.code === 25) {
      if (c.hello || p.payload.length) throw new Error('Invalid hello')
      c.hello = true
      const session = concat(new Uint8Array([44]), c.ribbonid, c.tokenid)
      c.socket.send(concat(new Uint8Array([7]), u32(session.length), session))
      return
    }
    if (!c.hello) throw new Error('Expected hello')
    if (p.code === 9) {
      if (p.payload.length !== 4) throw new Error('Invalid ping')
      c.socket.send(concat(new Uint8Array([9]), u32(c.received)))
      return
    }
    if (p.code === 63) {
      if (p.payload.length) throw new Error('Invalid goodbye')
      c.socket.close(1000, 'Goodbye')
      return
    }
    if (p.code === 7) {
      for (let i = 0; i < p.payload.length;) {
        if (i + 4 > p.payload.length) throw new Error('Invalid batch')
        const length = number32(p.payload, i)
        i += 4
        if (!length || i + length > p.payload.length) throw new Error('Invalid batch')
        receive(c, p.payload.subarray(i, i + length), depth + 1)
        i += length
      }
      return
    }
    if (p.code === 43) {
      command(c, p.command!, p.data, p.payload)
      return
    }
    throw new Error('Unsupported packet')
  }
  const websocket = {
    open(socket: RibbonSocket) {
      const c: Connection = {
        socket,
        hello: false,
        received: 0,
        sent: 0,
        ribbonid: bytes(8),
        tokenid: bytes(8),
      }
      socket.data.ribbon = c
      connections.add(c)
    },
    message(socket: RibbonSocket, message: string | Uint8Array | ArrayBuffer) {
      const c = socket.data.ribbon
      if (!c) {
        socket.close(1002, 'Missing connection state')
        return
      }
      try {
        if (typeof message === 'string') throw new Error('Binary packets required')
        receive(c, message instanceof Uint8Array ? message : new Uint8Array(message))
      } catch {
        socket.close(1002, 'Invalid Ribbon packet')
      }
    },
    close(socket: RibbonSocket) {
      const c = socket.data.ribbon
      if (!c) return
      leave(c)
      connections.delete(c)
      delete socket.data.ribbon
    },
  }
  return {
    websocket,
    /** Fresh public-only values; never expose internal rooms, connections, or credentials. */
    publicRooms(): readonly PublicRoomListing[] {
      return (
        [...rooms.values()]
          // The reserved X-QP system lobby is never a public custom room, even
          // though it reuses the same in-memory room shape and leave() cleanup.
          .filter((room) => room.public && room.id !== QUICK_PLAY_ROOM_ID && room.system !== 'qp')
          .map((room) => ({
            id: room.id,
            name: `${room.host.user!.username}'s room`,
            players: [...room.members].filter((member) => member.bracket !== 'spectator').length,
            count: room.members.size,
            userLimit: maxRoomSize,
            type: 'custom',
            state: room.playing ? 'ingame' : 'lobby',
            userRankLimit: 'z',
            allowAnonymous: true,
            allowUnranked: true,
          }))
      )
    },
    upgrade(
      request: Request,
      server: { upgrade(request: Request, options: { data: RibbonSocketData }): boolean },
    ): Response | undefined {
      if (!new URL(request.url).pathname.startsWith('/ribbon/')) return undefined
      if (server.upgrade(request, { data: {} })) return undefined
      return new Response('WebSocket upgrade failed', { status: 400 })
    },
  }
}
