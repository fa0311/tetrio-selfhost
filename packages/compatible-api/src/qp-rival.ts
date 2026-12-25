import { RIVAL_BOT_USERID, RIVAL_BOT_USERNAME, RIVAL_LIVE_MATCH } from './qp-rival-live'

export { RIVAL_BOT_USERID, RIVAL_BOT_USERNAME }
export { RIVAL_LIVE_MATCH }

export interface RivalModFlags {
  readonly nohold?: boolean
  readonly gravity?: boolean
  readonly messy?: boolean
  readonly volatile?: boolean
  readonly doublehole?: boolean
  readonly allspin?: boolean
}

export interface RivalTowerOptionsInput {
  readonly gameid: number
  readonly username: string
  readonly seed: number
  readonly mods?: readonly string[]
  readonly flags?: RivalModFlags
}

/**
 * Build local Quick Play tower options. Presentation/timing values marked
 * HAR were verified against real official Quick Play traffic (X-QP room,
 * version 19): song "none" with bgmnoreset/neverstopbgm keeps the "zenith"
 * lobby theme playing into the game with no switch. Use the multiplayer
 * Zenith HUD and rules, not solo ZEN's display and configuration options.
 * Handling is omitted so the player's own configuration applies; replay-sync
 * internals and personal tower state are not implemented.
 */
export function buildRivalTowerOptions(input: RivalTowerOptionsInput): Record<string, unknown> {
  if (!input || typeof input !== 'object') throw new TypeError('invalid rival options input')
  const gameid: unknown = (input as { gameid?: unknown }).gameid
  const username: unknown = (input as { username?: unknown }).username
  const seed: unknown = (input as { seed?: unknown }).seed
  if (!Number.isInteger(gameid) || (gameid as number) < 0 || (gameid as number) > 8191) {
    throw new RangeError('gameid must be an integer between 0 and 8191')
  }
  if (typeof username !== 'string' || !username.trim() || username.length > 32) {
    throw new TypeError('username must be a nonempty string up to 32 characters')
  }
  if (!Number.isSafeInteger(seed) || (seed as number) < 0 || (seed as number) > 0x7fffffff) {
    throw new RangeError('seed must be an integer between 0 and 2147483647')
  }
  const mods = Array.isArray(input.mods) ? [...input.mods] : []
  const flags = input.flags ?? {}
  const has = (name: string): boolean =>
    mods.includes(name) || (flags as Record<string, unknown>)[name] === true
  const options: Record<string, unknown> = {
    version: 19,
    seed_random: false,
    seed,
    zenith: true,
    allow180: true,
    spinbonuses: 'all-mini+',
    kickset: 'SRS+',
    song: 'none', // HAR
    bgmnoreset: true, // HAR
    neverstopbgm: true, // HAR
    nosiren: true,
    hasgarbage: true,
    display_username: true,
    slot_counter1: 'stopwatch',
    slot_counter2: 'attack',
    slot_counter3: 'pieces',
    slot_counter4: 'kills',
    slot_bar1: 'impending',
    bagtype: 'zenith',
    zoominto: 'slow', // HAR
    mission: '', // HAR
    mission_type: 'mission_versus',
    objective_type: 'none',
    countdown: false, // HAR
    countdown_count: 3, // HAR
    countdown_interval: 1000, // HAR
    precountdown: 1000, // HAR
    prestart: 850, // HAR
    garbagemultiplier: 1,
    pro: true,
    b2bcharging: true,
    b2bcharge_at: 4,
    b2bcharge_base: 3,
    allclear_garbage: 5,
    allclear_b2b: 1,
    allclear_b2b_sends: true,
    allclear_b2b_dupes: false,
    allclear_charges: false,
    b2bextras: false,
    garbagespecialbonus: true,
    clutch: true,
    forfeit_time: 150, // HAR
    can_retry: true,
    can_undo: true,
    nolockout: true,
    retryisclear: true,
    // display_hold defaults to true client-side; only nohold turns it off.
    zenith_mods: mods,
    gameid,
    username,
  }
  if (has('nohold')) options.display_hold = false
  if (has('gravity')) options.zenith_gravity = true
  if (has('messy')) options.zenith_messy = true
  if (has('volatile')) options.zenith_volatile = true
  if (has('doublehole')) options.zenith_doublehole = true
  if (has('allspin')) options.zenith_allspin = true
  return options
}

/**
 * Rewrite the 13-bit gameid prefix of an opaque ext10 replay body, preserving
 * every other byte (mirrors the synthetic-test helper; the client decodes the
 * rest). Supports ext8/ext16/ext32/fixext bodies carrying extension type 10.
 * Returns a fresh buffer; non-ext10 input is returned unchanged.
 */
export function rewriteExt10GameId(body: Uint8Array, newId: number): Uint8Array {
  if (!(body instanceof Uint8Array)) throw new TypeError('body must be a Uint8Array')
  if (!Number.isInteger(newId) || newId < 0 || newId > 8191) {
    throw new RangeError('newId must be an integer between 0 and 8191')
  }
  const tag = body[0]
  let typeOffset: number | undefined
  if (tag === 0xc7) typeOffset = 2
  else if (tag === 0xc8) typeOffset = 3
  else if (tag === 0xc9) typeOffset = 5
  else if (tag !== undefined && tag >= 0xd4 && tag <= 0xd8) typeOffset = 1
  else return body
  if (body[typeOffset] !== 10) return body
  if (body.length < typeOffset + 3) return body
  const out = new Uint8Array(body)
  const preserve = body[typeOffset + 2]! & 0x07
  out[typeOffset + 1] = (newId >>> 5) & 0xff
  out[typeOffset + 2] = ((newId & 0x1f) << 3) | preserve
  return out
}

/**
 * Stamp the prerecorded snapshot with the runtime bot gameid.
 * Identity fields only; the fixture is never mutated.
 */
export function rewriteRivalSnapshot(gameid: number): {
  frame: number
  game: unknown
  overrides: unknown
} {
  if (!Number.isInteger(gameid) || gameid < 0 || gameid > 8191) {
    throw new RangeError('gameid must be an integer between 0 and 8191')
  }
  const game = JSON.parse(JSON.stringify(RIVAL_LIVE_MATCH.snapshot.game))
  if (!game || typeof game !== 'object') throw new TypeError('invalid snapshot game')
  ;(game as Record<string, unknown>).gameid = gameid
  const setoptions = (game as Record<string, unknown>).setoptions
  if (!setoptions || typeof setoptions !== 'object') throw new TypeError('invalid snapshot options')
  ;(setoptions as Record<string, unknown>).gameid = gameid
  return {
    frame: RIVAL_LIVE_MATCH.snapshot.frame,
    game,
    overrides: JSON.parse(JSON.stringify(RIVAL_LIVE_MATCH.snapshot.overrides ?? {})),
  }
}

export interface RivalStreamCallbacks {
  /** Full-state snapshot (cmd65 data); return false to stop the stream. */
  readonly sendSnapshot: (data: { gameid: number; data: unknown }) => boolean
  /** Opaque live replay body with the bot gameid already stamped. */
  readonly sendLiveFrame: (body: Uint8Array) => boolean
  /** Guard re-checked before every step; stale generations stop silently. */
  readonly isLive: () => boolean
}

/**
 * Stream the prerecorded rival match: one full snapshot, then live replay
 * frames at recorded pacing, ending in the recording's natural topout. The
 * client renders these exactly like relayed opponent traffic. Timers are
 * unref'd so stray streams never hold a test process open; every step
 * re-checks `isLive` so aborts, leaves and rematches stop the old stream
 * even before the returned cancel runs, and cancel clears the pending
 * timeout promptly.
 *
 * Returns an idempotent cancel function: the first call clears any pending
 * timeout promptly and clears the held mutable references to the copied
 * snapshot/frames and callback guards so aborted streams drop ~75 copied
 * frames instead of retaining them for the full pacing (up to ~41.7h at
 * delayScale 60000). The `callbacks` argument and its destructured consts
 * may still be reachable from the closure environment, so prompt GC of
 * every capture is not promised. Cancel sends nothing and never schedules
 * another step, including when cancel runs reentrantly inside a
 * send/isLive callback (the following step is skipped via the settled
 * flag). Same-tick delivery by a hostile fake timer is out of scope;
 * only the settled flag is guaranteed. Natural completion, `isLive() === false`,
 * a `false` send return, or a throwing guard/callback settles the stream
 * the same way (timer cleared, refs released) without affecting any room.
 * Late cancel calls after settlement are no-ops. Spacing, order, unref and
 * `delayScale` bounds are unchanged; invalid inputs still throw before any
 * send or timer.
 */
export function scheduleRivalStream(
  gameid: number,
  callbacks: RivalStreamCallbacks,
  delayScale = 1,
): () => void {
  if (!Number.isInteger(gameid) || gameid < 0 || gameid > 8191) {
    throw new RangeError('gameid must be an integer between 0 and 8191')
  }
  if (!callbacks || typeof callbacks !== 'object') throw new TypeError('invalid callbacks')
  const { sendSnapshot, sendLiveFrame, isLive } = callbacks
  if (
    typeof sendSnapshot !== 'function' ||
    typeof sendLiveFrame !== 'function' ||
    typeof isLive !== 'function'
  ) {
    throw new TypeError('invalid callbacks')
  }
  if (typeof delayScale !== 'number' || !(delayScale >= 0) || delayScale > 60000) {
    throw new RangeError('delayScale must be a number between 0 and 60000')
  }
  let snapshot: { frame: number; game: unknown; overrides: unknown } | undefined =
    rewriteRivalSnapshot(gameid)
  let frames: { delayMs: number; body: Uint8Array }[] | undefined = RIVAL_LIVE_MATCH.frames.map(
    (entry) => ({
      delayMs: entry.delayMs * delayScale,
      body: rewriteExt10GameId(Buffer.from(entry.b64, 'base64'), gameid),
    }),
  )
  let sendSnapshotRef: RivalStreamCallbacks['sendSnapshot'] | undefined = sendSnapshot
  let sendLiveFrameRef: RivalStreamCallbacks['sendLiveFrame'] | undefined = sendLiveFrame
  let isLiveRef: RivalStreamCallbacks['isLive'] | undefined = isLive
  let timer: ReturnType<typeof setTimeout> | undefined
  let settled = false
  const release = (): void => {
    snapshot = undefined
    frames = undefined
    sendSnapshotRef = undefined
    sendLiveFrameRef = undefined
    isLiveRef = undefined
  }
  const clearTimer = (): void => {
    const pending = timer
    timer = undefined
    if (pending !== undefined) {
      try {
        clearTimeout(pending)
      } catch {
        // A hostile timer implementation may keep its handle; references to
        // replay data are still released and late callbacks remain inert.
      }
    }
  }
  const settle = (): void => {
    if (settled) return
    settled = true
    clearTimer()
    release()
  }
  const cancel = (): void => {
    settle()
  }
  const isAlive = (): boolean => {
    try {
      return isLiveRef?.() === true
    } catch {
      return false
    }
  }
  const later = (ms: number, fn: () => void): void => {
    if (settled) return
    const handle = setTimeout(() => {
      if (timer === handle) timer = undefined
      if (settled) return
      fn()
    }, ms)
    timer = handle
    ;(handle as unknown as { unref?: () => void }).unref?.()
  }
  // frames[i].delayMs is the wait AFTER the previous send (frames[0] follows
  // the snapshot).
  const sendFrames = (index: number): void => {
    if (settled) return
    if (!isAlive()) {
      settle()
      return
    }
    const current = frames
    if (!current || index >= current.length) {
      settle()
      return
    }
    const frame = current[index]!
    let ok: boolean
    try {
      ok = sendLiveFrameRef!(frame.body)
    } catch {
      settle()
      return
    }
    if (!ok) {
      settle()
      return
    }
    if (settled) return
    const next = current[index + 1]
    if (!next) {
      settle()
      return
    }
    later(next.delayMs, () => sendFrames(index + 1))
  }
  later(frames[0]?.delayMs ?? 0, () => {
    if (settled) return
    if (!isAlive()) {
      settle()
      return
    }
    const snap = snapshot
    if (!snap) {
      settle()
      return
    }
    let ok: boolean
    try {
      ok = sendSnapshotRef!({
        gameid,
        data: { game: snap.game, frame: snap.frame, overrides: snap.overrides },
      })
    } catch {
      settle()
      return
    }
    if (!ok) {
      settle()
      return
    }
    if (settled) return
    sendFrames(0)
  })
  return cancel
}

/** Tower leaderboard row shape consumed by the client's zenith panel. */
export interface RivalScoreboardRow {
  readonly id: string
  readonly username: string
  /** Bound attached game: the client resolves identity/mods from it. */
  readonly gameid: number
  readonly allies: readonly unknown[]
  readonly stats: {
    readonly altitude: number
    readonly rank: number
    readonly btb: number
    readonly revives: number
    readonly escapeartist: number
    readonly blockrationing_app: number
    readonly blockrationing_final: number
  }
  readonly mods: readonly string[]
  readonly shadows: readonly unknown[]
  readonly specCount: number
  readonly friend: false
}

/**
 * Build one leaderboard row. The bundled panel looks each row up by gameid
 * in its attached games and overwrites id/username/mods from the live game
 * (unknown gameids become "UNKNOWN"), so gameid must match an attached
 * game. stats.altitude/rank are kept as sent and drive the displayed score.
 */
export function buildScoreboardRow(
  id: string,
  username: string,
  gameid: number,
  altitude: number,
  rank: number,
): RivalScoreboardRow {
  if (typeof id !== 'string' || !id) throw new TypeError('id must be a nonempty string')
  if (typeof username !== 'string' || !username)
    throw new TypeError('username must be a nonempty string')
  if (!Number.isInteger(gameid) || gameid < 0 || gameid > 8191) {
    throw new TypeError('gameid must be an integer between 0 and 8191')
  }
  if (typeof altitude !== 'number' || !(altitude >= 0))
    throw new TypeError('altitude must be a nonnegative number')
  if (typeof rank !== 'number' || !(rank >= 0))
    throw new TypeError('rank must be a nonnegative number')
  return {
    id,
    username,
    gameid,
    allies: [],
    stats: {
      altitude,
      rank,
      btb: 0,
      revives: 0,
      escapeartist: 0,
      blockrationing_app: 0,
      blockrationing_final: 0,
    },
    mods: [],
    shadows: [],
    specCount: 0,
    friend: false as const,
  }
}

/**
 * The virtual rival's seeded leaderboard altitude, taken from its recorded
 * snapshot (frame 1149) rather than invented.
 */
export function rivalBaseline(): { altitude: number; rank: number } {
  const stats = (RIVAL_LIVE_MATCH.snapshot.game as any)?.stats?.zenith
  const altitude = typeof stats?.altitude === 'number' && stats.altitude >= 0 ? stats.altitude : 0
  const rank = typeof stats?.rank === 'number' && stats.rank >= 0 ? stats.rank : 1
  return { altitude, rank }
}

/**
 * Resampled virtual-rival climb track, derived from real observed tower
 * traffic (frame, altitude) points across several games: early-game pairs
 * (1049,4.62) (1449,7.20) (1699,9.17) plus a mid-game rate of ~0.55 m/s.
 * Times are seconds since match start; altitudes are meters. The mock never
 * simulates the rival; it replays this observed shape.
 */
const RIVAL_CLIMB_TRACK: readonly (readonly [number, number])[] = [
  [0, 4.79],
  [6.7, 7.37],
  [10.9, 9.92],
  [20, 14.9],
  [30, 20.4],
  [40, 25.9],
  [50, 31.4],
  [60, 36.9],
]

/** Piecewise-linear climb altitude (meters) for elapsed seconds. */
export function rivalAltitudeAt(elapsedSec: number): number {
  if (!(elapsedSec >= 0)) throw new TypeError('elapsedSec must be a nonnegative number')
  const track = RIVAL_CLIMB_TRACK
  const last = track[track.length - 1]!
  if (elapsedSec >= last[0]) {
    const prev = track[track.length - 2]!
    const slope = (last[1] - prev[1]) / Math.max(1, last[0] - prev[0])
    return last[1] + slope * (elapsedSec - last[0])
  }
  for (let i = 1; i < track.length; i++) {
    const [t1, a1] = track[i]!
    if (elapsedSec <= t1) {
      const [t0, a0] = track[i - 1]!
      return a0 + ((a1 - a0) * (elapsedSec - t0)) / Math.max(1e-9, t1 - t0)
    }
  }
  return track[0]![1]
}

/** Approximate rank from altitude, matching the observed altitude/rank slope. */
export function rivalRankAt(altitude: number): number {
  if (typeof altitude !== 'number' || !(altitude >= 0))
    throw new TypeError('altitude must be nonnegative')
  return 1 + 0.085 * Math.max(0, altitude - 4.79)
}
