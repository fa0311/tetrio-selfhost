/**
 * Standalone limited NetCodec replay end-frame detection.
 *
 * Scope: decode ONLY the outer cmd62 ext10 header (13-bit gameid + DInt
 * provisioned(min18/max26)), the byte-aligned MessagePack array of ext13
 * replay frames, and each frame's leading (4-bit table type + DInt
 * frame(min18/max26)) prefix. For `end` frames, read ONLY the leading
 * (success bool + 4-bit gameoverreason table) prefix. All remaining
 * NetCodec payload bytes (killer, options, FullState, IGE, ...) are opaque
 * and never decoded. No network, no dependencies, no generic MessagePack
 * record/map decoding.
 *
 * Validation (no upstream code copied):
 * - 13-bit gameid: `replayGameId` in `src/ribbon.ts` plus captured bodies in
 *   `src/ribbon.test.ts` (`c7050afa10151790` empty array, `c7330afa...` 3
 *   x ext13 `ige` frames with increasing frame counters 5464/5471/5472).
 *   A local anonymous-client topout capture also yielded the expected prefix.
 * - Outer `gameid UInt(13) + provisioned DInt(min18,max26) + pack(frames)`,
 *   frame `type Table + frame DInt(min18,max26)`, `end` = `successful Bool +
 *   gameoverreason Table`, `FRAME_TYPES` order
 *   (keydown,keyup,start,full,end,ige,strategy,manual_target), and
 *   `GAMEOVER_REASONS` order
 *   (null,topout,garbagesmash,zenith,clear,topout_clear,winner,forfeit,
 *   retry,drop,dropnow,disconnect) against community research
 *   (tetrio-tui `src/net/structures.ts`, `src/net/netcodec.ts`,
 *   `docs/PROTOCOL.md`): 8-entry tables measure 4 bits, 12-entry tables
 *   measure 4 bits, DInt is 1 flag bit selecting min/max bit widths, and
 *   registration order puts Replay at ext 10 and ReplayFrame at ext 13.
 * - Bit-level re-check of the captured bodies: 13 + 1 + 18 = 32 header bits
 *   (byte-aligned, zero padding) followed by `0x90` / `0x93`, and each ext13
 *   payload opening with type index 6 (`ige`) plus a canonical flag-0 DInt.
 *
 * A terminal reason is returned only when outer and frame envelopes are
 * well-formed: one ext10 value containing an array of ext13 frames, canonical
 * parsed headers, monotonically non-decreasing frame counters, and exactly
 * one final `end` frame. Frame bodies beyond the prefix remain unvalidated.
 * Anything else (truncation, unknown tags/types/indexes, non-canonical
 * DInts, nonzero alignment padding, trailing bytes, maps/records/nested
 * values, missing/misplaced/duplicate ends) yields `undefined` and never
 * throws for byte inputs.
 */

export const REPLAY_EXT_TYPE = 10
export const REPLAY_FRAME_EXT_TYPE = 13

/** Frame type table, wire order. Index on the wire is position + 1 (index 0 reserved). */
export const FRAME_TYPES = [
  'keydown',
  'keyup',
  'start',
  'full',
  'end',
  'ige',
  'strategy',
  'manual_target',
] as const
export type FrameType = (typeof FRAME_TYPES)[number]

/**
 * Game-over reason table, wire order. Index on the wire is position + 1
 * (index 0 reserved, so `topout` is index 2).
 */
export const GAMEOVER_REASONS = [
  null,
  'topout',
  'garbagesmash',
  'zenith',
  'clear',
  'topout_clear',
  'winner',
  'forfeit',
  'retry',
  'drop',
  'dropnow',
  'disconnect',
] as const
export type GameoverReason = (typeof GAMEOVER_REASONS)[number]

/** `undefined` = no valid terminal end; `null` = valid end with null reason. */
export type TerminalReason = GameoverReason | undefined

const PROV_MIN_BITS = 18
const PROV_MAX_BITS = 26
const FRAME_MIN_BITS = 18
const FRAME_MAX_BITS = 26
const GAMEOVER_TABLE_ENTRIES = GAMEOVER_REASONS.length
const FRAME_TABLE_ENTRIES = FRAME_TYPES.length

/** Hard bounds so hostile lengths cannot cause large allocations or long loops. */
const MAX_REPLAY_BYTES = 2 * 1024 * 1024
const MAX_FRAMES = 100_000

function tableBits(entries: number): number {
  if (!Number.isInteger(entries) || entries < 1) throw new RangeError('Invalid table size')
  return Math.max(32 - Math.clz32(entries), 1)
}

const FRAME_TYPE_BITS = tableBits(FRAME_TABLE_ENTRIES)
const GAMEOVER_BITS = tableBits(GAMEOVER_TABLE_ENTRIES)

class BitReader {
  private offset = 0
  constructor(private readonly bytes: Uint8Array) {}
  get bitOffset(): number {
    return this.offset
  }
  get totalBits(): number {
    return this.bytes.length * 8
  }
  get bitsLeft(): number {
    return this.totalBits - this.offset
  }
  read(n: number): number {
    if (!Number.isInteger(n) || n < 1 || n > 32) throw new RangeError('Invalid bit width')
    if (n > this.bitsLeft) throw new RangeError('Truncated bitstream')
    let value = 0
    for (let i = 0; i < n; i++) {
      const at = this.offset + i
      value = value * 2 + ((this.bytes[at >>> 3]! >>> (7 - (at & 7))) & 1)
    }
    this.offset += n
    return value
  }
}

/**
 * Read a NetCodec DInt(min,max): 1 flag bit selects the min (0) or max (1)
 * bit width, then the unsigned value in that width. Non-canonical max-width
 * encodings of values that fit in the min width are rejected.
 */
function readDInt(reader: BitReader, minBits: number, maxBits: number): number {
  const flag = reader.read(1)
  const width = flag === 0 ? minBits : maxBits
  const value = reader.read(width)
  if (flag === 1 && value < 2 ** minBits) throw new RangeError('Non-canonical DInt')
  if (value >= 2 ** maxBits) throw new RangeError('DInt out of range')
  return value
}

interface ExtSlice {
  type: number
  data: Uint8Array
  next: number
}

function parseExtValue(buf: Uint8Array, pos: number): ExtSlice {
  if (pos >= buf.length) throw new RangeError('Truncated MessagePack value')
  const tag = buf[pos]!
  if (tag >= 0xd4 && tag <= 0xd8) {
    const fixed = [1, 2, 4, 8, 16][tag - 0xd4]!
    if (pos + 2 + fixed > buf.length) throw new RangeError('Truncated fixext')
    return {
      type: buf[pos + 1]!,
      data: buf.subarray(pos + 2, pos + 2 + fixed),
      next: pos + 2 + fixed,
    }
  }
  if (tag === 0xc7) {
    if (pos + 3 > buf.length) throw new RangeError('Truncated ext8 header')
    const len = buf[pos + 1]!
    if (len > buf.length || pos + 3 + len > buf.length) throw new RangeError('Truncated ext8 data')
    return { type: buf[pos + 2]!, data: buf.subarray(pos + 3, pos + 3 + len), next: pos + 3 + len }
  }
  if (tag === 0xc8) {
    if (pos + 4 > buf.length) throw new RangeError('Truncated ext16 header')
    const len = (buf[pos + 1]! << 8) | buf[pos + 2]!
    if (len > buf.length || pos + 4 + len > buf.length) throw new RangeError('Truncated ext16 data')
    return { type: buf[pos + 3]!, data: buf.subarray(pos + 4, pos + 4 + len), next: pos + 4 + len }
  }
  if (tag === 0xc9) {
    if (pos + 6 > buf.length) throw new RangeError('Truncated ext32 header')
    const len =
      (buf[pos + 1]! * 2 ** 24 + (buf[pos + 2]! << 16) + (buf[pos + 3]! << 8) + buf[pos + 4]!) >>> 0
    if (len > buf.length || pos + 6 + len > buf.length) throw new RangeError('Truncated ext32 data')
    return { type: buf[pos + 5]!, data: buf.subarray(pos + 6, pos + 6 + len), next: pos + 6 + len }
  }
  throw new RangeError('Not a MessagePack ext value')
}

function parseArrayHeader(buf: Uint8Array, pos: number): { length: number; next: number } {
  if (pos >= buf.length) throw new RangeError('Truncated MessagePack array')
  const tag = buf[pos]!
  if (tag >= 0x90 && tag <= 0x9f) return { length: tag & 15, next: pos + 1 }
  if (tag === 0xdc) {
    if (pos + 3 > buf.length) throw new RangeError('Truncated array16 header')
    return { length: (buf[pos + 1]! << 8) | buf[pos + 2]!, next: pos + 3 }
  }
  if (tag === 0xdd) {
    if (pos + 5 > buf.length) throw new RangeError('Truncated array32 header')
    const length =
      (buf[pos + 1]! * 2 ** 24 + (buf[pos + 2]! << 16) + (buf[pos + 3]! << 8) + buf[pos + 4]!) >>> 0
    return { length, next: pos + 5 }
  }
  throw new RangeError('Not a MessagePack array')
}

function scan(body: Uint8Array): TerminalReason {
  if (body.length === 0 || body.length > MAX_REPLAY_BYTES) return undefined
  const outer = parseExtValue(body, 0)
  if (outer.type !== REPLAY_EXT_TYPE || outer.next !== body.length) return undefined

  const bits = new BitReader(outer.data)
  bits.read(13)
  readDInt(bits, PROV_MIN_BITS, PROV_MAX_BITS)
  const pad = (8 - (bits.bitOffset % 8)) % 8
  if (pad !== 0) {
    if (bits.read(pad) !== 0) return undefined
  }
  const byteOffset = bits.bitOffset / 8
  if (!Number.isInteger(byteOffset) || byteOffset > outer.data.length) return undefined
  const packed = outer.data.subarray(byteOffset)
  if (packed.length === 0) return undefined

  const { length: frames, next: first } = parseArrayHeader(packed, 0)
  if (frames < 1 || frames > MAX_FRAMES) return undefined

  let pos = first
  let previous = -1
  let endCount = 0
  let lastIsEnd = false
  let reason: GameoverReason | undefined
  for (let i = 0; i < frames; i++) {
    const frame = parseExtValue(packed, pos)
    if (frame.type !== REPLAY_FRAME_EXT_TYPE) return undefined
    pos = frame.next

    const fbits = new BitReader(frame.data)
    const typeIndex = fbits.read(FRAME_TYPE_BITS)
    if (typeIndex < 1 || typeIndex > FRAME_TABLE_ENTRIES) return undefined
    const kind = FRAME_TYPES[typeIndex - 1]!
    const counter = readDInt(fbits, FRAME_MIN_BITS, FRAME_MAX_BITS)
    if (counter < previous) return undefined
    previous = counter

    const isEnd = kind === 'end'
    lastIsEnd = isEnd
    if (!isEnd) continue
    endCount++
    if (fbits.bitsLeft < 1 + GAMEOVER_BITS) return undefined
    fbits.read(1)
    const gorIndex = fbits.read(GAMEOVER_BITS)
    if (gorIndex < 1 || gorIndex > GAMEOVER_TABLE_ENTRIES) return undefined
    // Additional fields must follow: real EndStats always continues with at
    // least the 13-bit killer gameid, so demand a full byte rather than
    // accepting a bare prefix with only alignment padding.
    if (fbits.bitsLeft < 8) return undefined
    reason = GAMEOVER_REASONS[gorIndex - 1]
  }
  if (pos !== packed.length) return undefined
  if (endCount !== 1 || !lastIsEnd) return undefined
  return reason
}

/**
 * Whether a self-reported terminal reason means that the player lost the
 * round. `garbagesmash` is a top-out caused by incoming garbage, so it counts
 * exactly like `topout`.
 */
export function isLossReason(reason: TerminalReason): boolean {
  return reason === 'topout' || reason === 'garbagesmash' || reason === 'forfeit'
}

/**
 * Detect the terminal `gameoverreason` of a cmd62 replay body (the
 * MessagePack ext10 value, without the leading command byte).
 *
 * Returns the reason string (or `null` for a valid null reason) only when
 * the parsed envelopes contain exactly one final `end` frame; otherwise
 * returns `undefined`. The remaining frame body is not validated. Never throws
 * for byte inputs.
 * Callers gating auto-progress should use `isLossReason`.
 */
export function detectReplayEndReason(body: Uint8Array): TerminalReason {
  if (!(body instanceof Uint8Array)) throw new TypeError('Replay body must be a Uint8Array')
  try {
    return scan(body)
  } catch {
    return undefined
  }
}

/**
 * IGE event type table, wire order. Index on the wire is position + 1
 * (index 0 reserved).
 *
 * Independently derived schema (no upstream code copied): an ext13 frame
 * whose 4-bit type index is 6 (`ige`) continues with `eventId DInt(min8,
 * max24) + eventFrame DInt(min8,max24) + 3-bit event type index`. All bytes
 * after this header prefix (targeting vectors, garbage payloads, ...) are
 * opaque and never decoded or validated here.
 */
export const IGE_EVENT_TYPES = [
  'interaction',
  'interaction_confirm',
  'target',
  'targeted',
  'allow_targeting',
  'kev',
  'custom',
] as const
export type IGEEventType = (typeof IGE_EVENT_TYPES)[number]

/** Decoded IGE header prefix only; frame payload beyond it is opaque. */
export interface IGEHeaderEvent {
  eventId: number
  eventFrame: number
  replayFrame: number
  type: IGEEventType
}

/** Outer replay header plus one entry per `ige` frame prefix. */
export interface ReplayIGEHeaders {
  gameid: number
  provisioned: number
  events: IGEHeaderEvent[]
}

const EVENT_MIN_BITS = 8
const EVENT_MAX_BITS = 24
const GAMEID_BITS = 13

const IGE_EVENT_BITS = tableBits(IGE_EVENT_TYPES.length)

function scanIGEHeaders(body: Uint8Array): ReplayIGEHeaders | undefined {
  if (body.length === 0 || body.length > MAX_REPLAY_BYTES) return undefined
  const outer = parseExtValue(body, 0)
  if (outer.type !== REPLAY_EXT_TYPE || outer.next !== body.length) return undefined

  const bits = new BitReader(outer.data)
  const gameid = bits.read(GAMEID_BITS)
  const provisioned = readDInt(bits, PROV_MIN_BITS, PROV_MAX_BITS)
  const pad = (8 - (bits.bitOffset % 8)) % 8
  if (pad !== 0) {
    if (bits.read(pad) !== 0) return undefined
  }
  const byteOffset = bits.bitOffset / 8
  if (!Number.isInteger(byteOffset) || byteOffset > outer.data.length) return undefined
  const packed = outer.data.subarray(byteOffset)
  if (packed.length === 0) return undefined

  const { length: frames, next: first } = parseArrayHeader(packed, 0)
  if (frames < 0 || frames > MAX_FRAMES) return undefined
  // Input-backed allocation bound: every frame occupies at least one byte of
  // `packed`, so a declared count above the available bytes is malformed.
  // The `events` array below only grows once per consumed frame, hence never
  // exceeds the input length.
  if (frames > packed.length) return undefined

  let pos = first
  let previous = -1
  const events: IGEHeaderEvent[] = []
  for (let i = 0; i < frames; i++) {
    const frame = parseExtValue(packed, pos)
    if (frame.type !== REPLAY_FRAME_EXT_TYPE) return undefined
    pos = frame.next

    const fbits = new BitReader(frame.data)
    const typeIndex = fbits.read(FRAME_TYPE_BITS)
    if (typeIndex < 1 || typeIndex > FRAME_TABLE_ENTRIES) return undefined
    const kind = FRAME_TYPES[typeIndex - 1]!
    const counter = readDInt(fbits, FRAME_MIN_BITS, FRAME_MAX_BITS)
    if (counter < previous) return undefined
    previous = counter

    if (kind !== 'ige') continue
    const eventId = readDInt(fbits, EVENT_MIN_BITS, EVENT_MAX_BITS)
    const eventFrame = readDInt(fbits, EVENT_MIN_BITS, EVENT_MAX_BITS)
    if (fbits.bitsLeft < IGE_EVENT_BITS) return undefined
    const eventIndex = fbits.read(IGE_EVENT_BITS)
    if (eventIndex < 1 || eventIndex > IGE_EVENT_TYPES.length) return undefined
    events.push({
      eventId,
      eventFrame,
      replayFrame: counter,
      type: IGE_EVENT_TYPES[eventIndex - 1]!,
    })
  }
  if (pos !== packed.length) return undefined
  return { gameid, provisioned, events }
}

/**
 * Inspect only the read-only headers of a cmd62 replay body (the MessagePack
 * ext10 value, without the leading command byte).
 *
 * Returns `{gameid, provisioned, events}` only when the outer ext10 envelope,
 * the byte-aligned MessagePack array of ext13 frames, every frame's leading
 * (4-bit type + DInt frame) prefix, and every `ige` frame's leading
 * (DInt eventId + DInt eventFrame + 3-bit event type) prefix are fully
 * well-formed: canonical DInts, zero alignment padding, known table indexes,
 * monotonically non-decreasing frame counters, and no trailing bytes.
 * Replays without `ige` frames yield zero events. Anything else (truncation,
 * unknown tags/types/indexes, non-canonical DInts, nonzero padding, trailing
 * bytes, hostile lengths, counter decrease) yields `undefined` and never
 * throws for byte inputs. Bytes after each decoded prefix (including full
 * IGE/garbage payloads) are opaque and not validated; this is header
 * inspection only, not authorization.
 */
export function inspectReplayIGEHeaders(body: Uint8Array): ReplayIGEHeaders | undefined {
  if (!(body instanceof Uint8Array)) throw new TypeError('Replay body must be a Uint8Array')
  try {
    return scanIGEHeaders(body)
  } catch {
    return undefined
  }
}

/** `target` IGE event with its fully decoded target list. */
export interface TargetTargetsEvent {
  type: 'target'
  eventId: number
  eventFrame: number
  replayFrame: number
  targets: number[]
}

/** `targeted` IGE event with its fully decoded single-target body. */
export interface TargetTargetedEvent {
  type: 'targeted'
  eventId: number
  eventFrame: number
  replayFrame: number
  value: boolean
  targetGameid: number
  targetFrame: number
}

/** Decoded `target`/`targeted` IGE events only; other IGE types are ignored. */
export type TargetEvent = TargetTargetsEvent | TargetTargetedEvent

/** Outer replay header plus one entry per decoded `target`/`targeted` frame. */
export interface ReplayTargetEvents {
  gameid: number
  provisioned: number
  events: TargetEvent[]
}

const TARGET_COUNT_BITS = 13
const TARGET_GAMEID_BITS = 13

/** Hard bounds so a hostile count cannot cause large allocations or long loops. */
const MAX_TARGETS_PER_EVENT = 1024
const MAX_TARGETS_TOTAL = 16384

function scanTargetEvents(body: Uint8Array): ReplayTargetEvents | undefined {
  if (body.length === 0 || body.length > MAX_REPLAY_BYTES) return undefined
  const outer = parseExtValue(body, 0)
  if (outer.type !== REPLAY_EXT_TYPE || outer.next !== body.length) return undefined

  const bits = new BitReader(outer.data)
  const gameid = bits.read(GAMEID_BITS)
  const provisioned = readDInt(bits, PROV_MIN_BITS, PROV_MAX_BITS)
  const pad = (8 - (bits.bitOffset % 8)) % 8
  if (pad !== 0) {
    if (bits.read(pad) !== 0) return undefined
  }
  const byteOffset = bits.bitOffset / 8
  if (!Number.isInteger(byteOffset) || byteOffset > outer.data.length) return undefined
  const packed = outer.data.subarray(byteOffset)
  if (packed.length === 0) return undefined

  const { length: frames, next: first } = parseArrayHeader(packed, 0)
  if (frames < 0 || frames > MAX_FRAMES) return undefined
  // Input-backed allocation bound: every frame occupies at least one byte of
  // `packed`, so a declared count above the available bytes is malformed.
  if (frames > packed.length) return undefined

  let pos = first
  let previous = -1
  let totalTargets = 0
  const events: TargetEvent[] = []
  for (let i = 0; i < frames; i++) {
    const frame = parseExtValue(packed, pos)
    if (frame.type !== REPLAY_FRAME_EXT_TYPE) return undefined
    pos = frame.next

    const fbits = new BitReader(frame.data)
    const typeIndex = fbits.read(FRAME_TYPE_BITS)
    if (typeIndex < 1 || typeIndex > FRAME_TABLE_ENTRIES) return undefined
    const kind = FRAME_TYPES[typeIndex - 1]!
    const counter = readDInt(fbits, FRAME_MIN_BITS, FRAME_MAX_BITS)
    if (counter < previous) return undefined
    previous = counter

    if (kind !== 'ige') continue
    const eventId = readDInt(fbits, EVENT_MIN_BITS, EVENT_MAX_BITS)
    const eventFrame = readDInt(fbits, EVENT_MIN_BITS, EVENT_MAX_BITS)
    if (fbits.bitsLeft < IGE_EVENT_BITS) return undefined
    const eventIndex = fbits.read(IGE_EVENT_BITS)
    if (eventIndex < 1 || eventIndex > IGE_EVENT_TYPES.length) return undefined
    const eventType = IGE_EVENT_TYPES[eventIndex - 1]!

    if (eventType === 'target') {
      if (fbits.bitsLeft < TARGET_COUNT_BITS) return undefined
      const count = fbits.read(TARGET_COUNT_BITS)
      if (count > MAX_TARGETS_PER_EVENT) return undefined
      if (totalTargets + count > MAX_TARGETS_TOTAL) return undefined
      // Count amplification guard: the declared gameids must fit in the
      // remaining frame bits (excluding final byte-alignment padding).
      if (count * TARGET_GAMEID_BITS > fbits.bitsLeft) return undefined
      const targets: number[] = []
      for (let t = 0; t < count; t++) {
        targets.push(fbits.read(TARGET_GAMEID_BITS))
      }
      totalTargets += count
      // Fully decoded: no trailing bytes are allowed, only zero padding to
      // the byte boundary. Other (opaque) IGE types skip this check.
      const tailPad = (8 - (fbits.bitOffset % 8)) % 8
      if (fbits.bitsLeft !== tailPad) return undefined
      if (tailPad !== 0 && fbits.read(tailPad) !== 0) return undefined
      events.push({ type: 'target', eventId, eventFrame, replayFrame: counter, targets })
    } else if (eventType === 'targeted') {
      if (fbits.bitsLeft < 1 + TARGET_GAMEID_BITS + 1) return undefined
      const value = fbits.read(1) === 1
      const targetGameid = fbits.read(TARGET_GAMEID_BITS)
      const targetFrame = readDInt(fbits, EVENT_MIN_BITS, EVENT_MAX_BITS)
      // Fully decoded: no trailing bytes are allowed, only zero padding to
      // the byte boundary. Other (opaque) IGE types skip this check.
      const tailPad = (8 - (fbits.bitOffset % 8)) % 8
      if (fbits.bitsLeft !== tailPad) return undefined
      if (tailPad !== 0 && fbits.read(tailPad) !== 0) return undefined
      events.push({
        type: 'targeted',
        eventId,
        eventFrame,
        replayFrame: counter,
        value,
        targetGameid,
        targetFrame,
      })
    }
    // All other IGE event types stay opaque: their headers were validated
    // above, but their bodies are never decoded, skipped, or guessed.
  }
  if (pos !== packed.length) return undefined
  return { gameid, provisioned, events }
}

/**
 * Inspect only the read-only `target`/`targeted` IGE events of a cmd62 replay
 * body (the MessagePack ext10 value, without the leading command byte).
 *
 * Returns `{gameid, provisioned, events}` only when the outer ext10 envelope,
 * the byte-aligned MessagePack array of ext13 frames, every frame's leading
 * (4-bit type + DInt frame) prefix, and every `ige` frame's leading
 * (DInt eventId + DInt eventFrame + 3-bit event type) prefix are fully
 * well-formed exactly as `inspectReplayIGEHeaders` requires: canonical DInts,
 * zero alignment padding, known table indexes, monotonically non-decreasing
 * frame counters, and no trailing bytes.
 *
 * Recognized body, limited to these two types only:
 * - `target` (index 3): unsigned 13-bit count + that many unsigned 13-bit
 *   gameids (at most 1024 per event, at most 16384 across the packet).
 * - `targeted` (index 4): 1-bit boolean + unsigned 13-bit gameid +
 *   DInt(min8,max24) source frame.
 * Both bodies are fully decoded with every bit checked: truncated bodies,
 * over-cap counts, and any trailing bytes or nonzero alignment padding yield
 * `undefined`. All other IGE event types emit no events and their opaque
 * bodies are never decoded, skipped, or guessed; only their headers are
 * inspected. Replays without `target`/`targeted` frames yield zero events.
 * Anything else yields `undefined` and never throws for byte inputs. This is
 * read-only inspection only, not authorization.
 */
export function inspectReplayTargetEvents(body: Uint8Array): ReplayTargetEvents | undefined {
  if (!(body instanceof Uint8Array)) throw new TypeError('Replay body must be a Uint8Array')
  try {
    return scanTargetEvents(body)
  } catch {
    return undefined
  }
}
