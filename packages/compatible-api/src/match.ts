/** Experimental setup payloads only; these are not normal match defaults. */
export interface MockMatchPlayer {
  userid: string
  username: string
  gameid: number
}

export interface MockMatchParameters {
  players: readonly MockMatchPlayer[]
  seed: number
  /** Engine version; 19 is specific to the examined client snapshot. */
  gameVersion?: number
  /**
   * Game rule overrides merged over the DEFAULT preset (e.g. stored room
   * config). Per-player identity fields always win; unknown keys are
   * rejected. Defaults to the DEFAULT preset when omitted.
   */
  gameOptions?: Partial<GameRules>
}

/**
 * Validated custom game rules: DEFAULT preset keys with widened value types.
 * Identity fields (version/gameid/username/seed) stay per-player and can
 * never be overridden through this type.
 */
export type GameRules = {
  -readonly [K in keyof typeof DEFAULT_PRESET_GAME_OPTIONS]:
    (typeof DEFAULT_PRESET_GAME_OPTIONS)[K] extends boolean
      ? boolean
      : (typeof DEFAULT_PRESET_GAME_OPTIONS)[K] extends number
        ? number
        : (typeof DEFAULT_PRESET_GAME_OPTIONS)[K] extends string
          ? string
          : never
}

export interface MockReadyPlayerOptions {
  version: number
  gameid: number
  username: string
  seed: number
  /** DEFAULT preset game rules (from the client's `options.presets=default` string). */
  stock: number
  bagtype: string
  spinbonuses: string
  allow180: boolean
  kickset: string
  allow_harddrop: boolean
  display_next: boolean
  display_hold: boolean
  nextcount: number
  display_shadow: boolean
  are: number
  lineclear_are: number
  room_handling: boolean
  room_handling_arr: number
  room_handling_das: number
  room_handling_sdf: number
  g: number
  gincrease: number
  gmargin: number
  garbagemultiplier: number
  garbageblocking: string
  garbagemargin: number
  garbagecapmargin: number
  garbageincrease: number
  locktime: number
  garbagespeed: number
  garbagecap: number
  garbagecapincrease: number
  garbagecapmax: number
  manual_allowed: boolean
  b2bchaining: boolean
  combotable: string
  clutch: boolean
  passthrough: string
  nolockout: boolean
  boardwidth: number
  boardheight: number
  allclears: boolean
  usebombs: boolean
  openerphase: number
  b2bcharging: boolean
  allclear_garbage: number
  allclear_b2b: number
  roundmode: string
  garbagespecialbonus: boolean
  /**
   * Resync cadence for opponent boards.
   * The client quantizes key `subframe` with `writeFloat(s,4,10)` while
   * softdrop multiplies gravity (~400x when `sdf==41`), so a tiny subframe
   * error becomes a full-cell shift when moving while softdropping.
   * Sending `full` snapshots every 60 frames (~1s) instead of the client
   * default 300 (~5s) heals that drift quickly on localhost.
   */
  fullinterval: number
  fulloffset: number
}

export interface MockReadyPlayer {
  alive: true
  gameid: number
  userid: string
  naturalorder: number
  options: MockReadyPlayerOptions
}

export interface MockMatchSetup {
  ready: { players: MockReadyPlayer[]; isNew: true }
  start: null
}

/**
 * Game rules from the client's DEFAULT room preset
 * (`options.presets=default` in the game script's preset table).
 * The client deletes `presets` on the wire and falls back to schema defaults
 * (e.g. `allow180: false`) for missing fields, so these must be sent
 * explicitly for a DEFAULT-like custom game.
 */
export const DEFAULT_PRESET_GAME_OPTIONS = {
  stock: 0,
  bagtype: '7-bag',
  spinbonuses: 'all-mini+',
  allow180: true,
  kickset: 'SRS+',
  allow_harddrop: true,
  display_next: true,
  display_hold: true,
  nextcount: 5,
  display_shadow: true,
  are: 0,
  lineclear_are: 0,
  room_handling: false,
  room_handling_arr: 2,
  room_handling_das: 10,
  room_handling_sdf: 6,
  g: 0.02,
  gincrease: 0.0025,
  gmargin: 3600,
  garbagemultiplier: 1,
  garbageblocking: 'combo blocking',
  garbagemargin: 10800,
  garbagecapmargin: 0,
  garbageincrease: 0.008,
  locktime: 30,
  garbagespeed: 20,
  garbagecap: 8,
  garbagecapincrease: 0,
  garbagecapmax: 40,
  manual_allowed: false,
  b2bchaining: false,
  combotable: 'multiplier',
  clutch: true,
  passthrough: 'zero',
  nolockout: true,
  boardwidth: 10,
  boardheight: 20,
  allclears: true,
  usebombs: false,
  openerphase: 14,
  b2bcharging: true,
  allclear_garbage: 5,
  allclear_b2b: 1,
  roundmode: 'down',
  garbagespecialbonus: true,
  fullinterval: 60,
  fulloffset: 60,
} as const

/**
 * Build isolated mock game.ready and game.start data. No game simulation,
 * random generation, transport, or normal multiplayer rules are supplied.
 * Version defaults to 19 for the examined snapshot, not automatic detection;
 * callers must configure it for other client versions. Game rules follow the
 * client's DEFAULT room preset (`options.presets=default`); without them the
 * client falls back to schema defaults such as `allow180: false`, which
 * disables the 180 rotation key. Local handling is supplied by the client
 * when no handling is present.
 */
export function buildMockMatch({
  players,
  seed,
  gameVersion = 19,
  gameOptions,
}: MockMatchParameters): MockMatchSetup {
  if (!Array.isArray(players) || players.length < 1 || players.length > 8191) {
    throw new RangeError('players must contain between 1 and 8191 players')
  }
  if (!Number.isSafeInteger(gameVersion) || gameVersion < 0) {
    throw new RangeError('gameVersion must be a nonnegative safe integer')
  }
  if (!Number.isSafeInteger(seed) || seed < 0 || seed > 0x7fffffff) {
    throw new RangeError('seed must be an integer between 0 and 2147483647')
  }
  let overrides: Record<string, unknown> | undefined
  if (gameOptions !== undefined) {
    if (!gameOptions || typeof gameOptions !== 'object' || Array.isArray(gameOptions)) {
      throw new TypeError('gameOptions must be a partial game options object')
    }
    overrides = {}
    for (const [key, value] of Object.entries(gameOptions)) {
      if (!Object.hasOwn(DEFAULT_PRESET_GAME_OPTIONS, key)) {
        throw new TypeError(`gameOptions has unknown key ${key}`)
      }
      overrides[key] = value
    }
  }

  const userids = new Set<string>()
  const gameids = new Set<number>()
  const readyPlayers = Array.from(players, (player, naturalorder): MockReadyPlayer => {
    if (!player || typeof player.userid !== 'string' || !/^[0-9a-f]{24}$/i.test(player.userid)) {
      throw new TypeError('userid must be a 24-character hexadecimal identity')
    }
    if (typeof player.username !== 'string' || !player.username.trim()) {
      throw new TypeError('username must be a nonempty string')
    }
    if (!Number.isInteger(player.gameid) || player.gameid < 0 || player.gameid > 8191) {
      throw new RangeError('gameid must be an integer between 0 and 8191')
    }
    const identity = player.userid.toLowerCase()
    if (userids.has(identity) || gameids.has(player.gameid)) {
      throw new Error('userids and gameids must be unique')
    }
    userids.add(identity)
    gameids.add(player.gameid)
    return {
      alive: true,
      gameid: player.gameid,
      userid: player.userid,
      naturalorder,
      options: {
        version: gameVersion,
        gameid: player.gameid,
        username: player.username,
        seed,
        ...DEFAULT_PRESET_GAME_OPTIONS,
        ...overrides,
      },
    }
  })
  return { ready: { players: readyPlayers, isNew: true }, start: null }
}
