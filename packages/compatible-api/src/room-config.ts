import { DEFAULT_PRESET_GAME_OPTIONS, type GameRules } from './match'

/**
 * Server-side custom room configuration (room settings screen).
 *
 * The client saves room settings with cmd137 as an array of
 * `{ index, value }` entries where `index` is a dotted path such as
 * `options.allow180` or `match.ft` (room-tab rows use bare ids such as
 * `name`). Manual edits send only changed rows; preset selection sends the
 * full expansion including `options.presets`. Number/text inputs arrive as
 * raw strings, checkboxes as booleans, and spinners as display names
 * (manual edits) or ids (preset expansion), so values are coerced and
 * normalized here.
 *
 * Only validated settings are implemented: the DEFAULT preset game options
 * plus closely-related game rules, the `options.presets` label, basic
 * `match.*` fields, and display-only room-tab fields (`public` is wired to
 * the live room). Anything else is rejected fail-closed (no state change).
 * New rooms start at neutral defaults so the settings UI and the started
 * game agree.
 */

export type RoomGameOptions = GameRules

/**
 * Closely-related game rules from the room settings screen that are not
 * part of any preset string. Stored with schema defaults (neutral) and
 * merged into game.ready alongside the preset game rules.
 */
export interface RoomGameExtras {
  infinite_movement: boolean
  infinite_hold: boolean
  messiness_change: number
  messiness_inner: number
  messiness_nosame: boolean
  messiness_timeout: number
  garbageabsolutecap: number
  garbagephase: number
  garbagetargetbonus: 'none' | 'defensive' | 'offensive'
  garbageentry: 'instant' | 'continuous' | 'delayed'
  garbageare: number
  garbagearebump: number
  garbagequeue: boolean
}

/** Display-only room-tab settings echoed so the settings screen stays in sync. */
export interface RoomListingConfig {
  name: string
  userLimit: number
  autoStart: number
  /** Mirrored to the live room: controls public listing. */
  public: boolean
  useBestRankAsLimit: boolean
  gamebgm: string
}

export interface RoomMatchConfig {
  gamemode: 'versus'
  modename: string
  ft: number
  wb: number
  gp: number
}

export interface RoomConfigState {
  game: RoomGameOptions
  extras: RoomGameExtras
  /** Display form for the preset spinner (`DEFAULT`, `TETRA LEAGUE`, …, `custom`). */
  presets: string
  match: RoomMatchConfig
  room: RoomListingConfig
}

const EXTRAS_DEFAULTS: RoomGameExtras = {
  infinite_movement: false,
  infinite_hold: false,
  messiness_change: 1,
  messiness_inner: 0,
  messiness_nosame: false,
  messiness_timeout: 0,
  garbageabsolutecap: 0,
  garbagephase: 0,
  garbagetargetbonus: 'none',
  garbageentry: 'instant',
  garbageare: 5,
  garbagearebump: 12,
  garbagequeue: false,
}

export function defaultRoomConfig(): RoomConfigState {
  return {
    game: { ...DEFAULT_PRESET_GAME_OPTIONS },
    extras: { ...EXTRAS_DEFAULTS },
    presets: 'DEFAULT',
    match: { gamemode: 'versus', modename: 'VERSUS', ft: 1, wb: 1, gp: 0 },
    room: {
      name: '',
      userLimit: 0,
      autoStart: 0,
      public: false,
      useBestRankAsLimit: false,
      gamebgm: '',
    },
  }
}

/** Max cmd137 entries; a full preset expansion is under 60. */
const MAX_ENTRIES = 100
/** Max raw string length for any single value. */
const MAX_VALUE_STRING = 256

const BOOLEAN_FIELDS = new Set([
  'allow180',
  'allow_harddrop',
  'display_next',
  'display_hold',
  'display_shadow',
  'room_handling',
  'manual_allowed',
  'b2bchaining',
  'b2bcharging',
  'allclears',
  'usebombs',
  'clutch',
  'nolockout',
  'garbagespecialbonus',
  'infinite_movement',
  'infinite_hold',
  'messiness_nosame',
  'garbagequeue',
])

interface NumberRule {
  integer: boolean
  min: number
  max: number
}

const NUMBER_RULES: Record<string, NumberRule> = {
  stock: { integer: true, min: 0, max: 10 },
  nextcount: { integer: true, min: 1, max: 6 },
  are: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  lineclear_are: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  room_handling_arr: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  room_handling_das: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  room_handling_sdf: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  g: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  gincrease: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  gmargin: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  garbagemultiplier: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  garbagemargin: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  garbagecapmargin: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  garbageincrease: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  locktime: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  garbagespeed: { integer: true, min: 1, max: Number.MAX_SAFE_INTEGER },
  garbagecap: { integer: true, min: 0, max: Number.MAX_SAFE_INTEGER },
  garbagecapincrease: { integer: true, min: 0, max: Number.MAX_SAFE_INTEGER },
  garbagecapmax: { integer: true, min: 0, max: Number.MAX_SAFE_INTEGER },
  allclear_garbage: { integer: true, min: 0, max: Number.MAX_SAFE_INTEGER },
  allclear_b2b: { integer: true, min: 0, max: Number.MAX_SAFE_INTEGER },
  openerphase: { integer: true, min: 0, max: Number.MAX_SAFE_INTEGER },
  boardwidth: { integer: true, min: 4, max: 100 },
  boardheight: { integer: true, min: 1, max: 100 },
  messiness_change: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  messiness_inner: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  messiness_timeout: { integer: false, min: 0, max: Number.MAX_SAFE_INTEGER },
  garbageabsolutecap: { integer: true, min: 0, max: Number.MAX_SAFE_INTEGER },
  garbagephase: { integer: true, min: 0, max: Number.MAX_SAFE_INTEGER },
  garbageare: { integer: true, min: 1, max: 1000 },
  garbagearebump: { integer: true, min: 0, max: Number.MAX_SAFE_INTEGER },
  fullinterval: { integer: true, min: 30, max: 3600 },
  fulloffset: { integer: true, min: 0, max: 3600 },
}

/** Enum ids observed in the client's preset table / spinner items. */
const ENUM_IDS: Record<string, readonly string[]> = {
  spinbonuses: [
    'T-spins',
    'T-spins+',
    'all+',
    'all',
    'all-mini+',
    'all-mini',
    'mini-only',
    'handheld',
    'stupid',
    'none',
  ],
  bagtype: [
    '7-bag',
    '14-bag',
    '7+1-bag',
    '7+2-bag',
    '7+x-bag',
    'classic',
    'pairs',
    'total mayhem',
  ],
  kickset: ['SRS+', 'SRS', 'SRS-X', 'TETRA-X', 'NRS', 'ARS', 'ASC', 'none'],
  combotable: ['none', 'multiplier', 'classic guideline', 'modern guideline'],
  garbageblocking: ['combo blocking', 'limited blocking', 'none'],
  passthrough: ['zero', 'limited', 'consistent', 'full'],
  roundmode: ['down', 'rng'],
  garbagetargetbonus: ['none', 'defensive', 'offensive'],
  garbageentry: ['instant', 'continuous', 'delayed'],
}

/** Preset id (lowercase) to spinner display form. */
const PRESET_DISPLAY: Record<string, string> = {
  default: 'DEFAULT',
  'tetra league': 'TETRA LEAGUE',
  'tetra league (season 1)': 'TETRA LEAGUE (season 1)',
  'enforced delays': 'ENFORCED DELAYS',
  '4wide': '4-WIDE',
  '100 battle royale': '100 BATTLE ROYALE',
  classic: 'CLASSIC',
  arcade: 'ARCADE',
  bombs: 'BOMBS',
  quickplay: 'LEGACY QUICK PLAY',
}

const GAME_INDEXES = new Set([
  ...Object.keys(DEFAULT_PRESET_GAME_OPTIONS),
  ...Object.keys(EXTRAS_DEFAULTS),
  'presets',
])

/** Room-tab rows stored and echoed display-only, except `public` (wired live). */
const ROOM_NUMBER_RULES: Record<string, NumberRule> = {
  userLimit: { integer: true, min: 0, max: 999 },
  autoStart: { integer: true, min: 0, max: 60 },
}

/** Room-tab settings the mock cannot enforce; rejected to avoid silent lies. */
const REJECTED_ROOM_SETTINGS = new Set([
  'allowAnonymous',
  'allowQueued',
  'allowUnranked',
  'userRankLimit',
])

function enumLookup(field: string): Map<string, string> {
  const map = new Map<string, string>()
  for (const id of ENUM_IDS[field]!) {
    map.set(id.toLowerCase(), id)
  }
  return map
}

const ENUM_LOOKUPS: Record<string, Map<string, string>> = Object.fromEntries(
  Object.keys(ENUM_IDS).map((field) => [field, enumLookup(field)]),
)

function readEntry(entry: unknown): { index: unknown; value: unknown } {
  if (entry instanceof Map) {
    if (entry.size !== 2 || !entry.has('index') || !entry.has('value')) {
      throw new TypeError('config entry must have exactly index and value')
    }
    return { index: entry.get('index'), value: entry.get('value') }
  }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
    throw new TypeError('config entry must be an object')
  }
  const keys = Reflect.ownKeys(entry)
  if (
    keys.length !== 2 ||
    !keys.includes('index') ||
    !keys.includes('value')
  ) {
    throw new TypeError('config entry must have exactly index and value')
  }
  const record = entry as Record<string, unknown>
  return { index: record.index, value: record.value }
}

function coerceNumber(field: string, rule: NumberRule, value: unknown): number {
  let num: number
  if (typeof value === 'number') {
    num = value
  } else if (typeof value === 'string') {
    if (value.length === 0 || value.length > MAX_VALUE_STRING) {
      throw new TypeError(`${field} must be a number`)
    }
    num = Number(value.trim())
  } else {
    throw new TypeError(`${field} must be a number`)
  }
  if (!Number.isFinite(num)) throw new TypeError(`${field} must be a finite number`)
  if (rule.integer && !Number.isInteger(num)) throw new TypeError(`${field} must be an integer`)
  if (num < rule.min || num > rule.max) {
    throw new RangeError(`${field} must be between ${rule.min} and ${rule.max}`)
  }
  return num
}

function coerceEnum(field: string, value: unknown): string {
  if (typeof value !== 'string') throw new TypeError(`${field} must be a string`)
  if (value.length === 0 || value.length > MAX_VALUE_STRING) {
    throw new TypeError(`${field} must be a nonempty string`)
  }
  // Manual spinner edits send display names (`7-BAG`); preset expansion sends
  // ids (`7-bag`). Accept either, case-insensitively, and store the id.
  const id = ENUM_LOOKUPS[field]!.get(value.toLowerCase())
  if (id === undefined) throw new RangeError(`${field} has an unsupported value`)
  return id
}

function coercePresets(value: unknown): string {
  if (typeof value !== 'string') throw new TypeError('options.presets must be a string')
  if (value.length === 0 || value.length > MAX_VALUE_STRING) {
    throw new TypeError('options.presets must be a nonempty string')
  }
  const key = value.toLowerCase()
  if (key === 'custom') return 'custom'
  const display = PRESET_DISPLAY[key]
  if (display === undefined) throw new RangeError('options.presets has an unsupported value')
  return display
}

/**
 * Validate cmd137 entries and merge them into a copy of the current config.
 * Throws (with no state change) on any malformed entry, unknown setting, or
 * out-of-range value. The returned state is detached from both the current
 * state and the input.
 */
export function applyRoomConfigEntries(
  current: RoomConfigState,
  data: unknown,
): RoomConfigState {
  if (!Array.isArray(data)) throw new TypeError('room config must be an array')
  if (data.length > MAX_ENTRIES) throw new RangeError('room config has too many entries')
  const draft: RoomConfigState = {
    game: { ...current.game },
    extras: { ...current.extras },
    presets: current.presets,
    match: { ...current.match },
    room: { ...current.room },
  }
  const gameTarget = (field: string): Record<string, unknown> =>
    Object.hasOwn(DEFAULT_PRESET_GAME_OPTIONS, field)
      ? (draft.game as unknown as Record<string, unknown>)
      : (draft.extras as unknown as Record<string, unknown>)
  for (let i = 0; i < data.length; i++) {
    if (!(i in data)) throw new TypeError(`room config[${i}] is missing`)
    const { index, value } = readEntry(data[i])
    if (typeof index !== 'string') throw new TypeError(`room config[${i}].index must be a string`)
    if (index.startsWith('options.')) {
      const field = index.slice('options.'.length)
      if (!GAME_INDEXES.has(field)) {
        throw new RangeError(`unsupported room setting ${index}`)
      }
      if (field === 'presets') {
        draft.presets = coercePresets(value)
      } else if (BOOLEAN_FIELDS.has(field)) {
        if (typeof value !== 'boolean') throw new TypeError(`${index} must be a boolean`)
        gameTarget(field)[field] = value
      } else if (Object.hasOwn(NUMBER_RULES, field)) {
        gameTarget(field)[field] = coerceNumber(field, NUMBER_RULES[field]!, value)
      } else if (Object.hasOwn(ENUM_IDS, field)) {
        gameTarget(field)[field] = coerceEnum(field, value)
      } else {
        throw new RangeError(`unsupported room setting ${index}`)
      }
    } else if (index.startsWith('match.')) {
      const field = index.slice('match.'.length)
      if (field === 'ft' || field === 'wb') {
        const num = coerceNumber(`match.${field}`, { integer: true, min: 1, max: 1000 }, value)
        draft.match[field] = num
      } else if (field === 'gp') {
        const num = coerceNumber('match.gp', { integer: true, min: 0, max: 1000 }, value)
        draft.match.gp = num
      } else if (field === 'modename') {
        if (typeof value !== 'string' || value.length === 0 || value.length > 64) {
          throw new TypeError('match.modename must be a nonempty string up to 64 characters')
        }
        draft.match.modename = value
      } else if (field === 'gamemode') {
        // The mock only runs versus-rule games; other modes would desync the client.
        if (typeof value !== 'string' || value.toLowerCase() !== 'versus') {
          throw new RangeError('match.gamemode supports versus only')
        }
        draft.match.gamemode = 'versus'
      } else {
        throw new RangeError(`unsupported room setting ${index}`)
      }
    } else if (index === 'name') {
      if (typeof value !== 'string' || value.length === 0 || value.length > 64) {
        throw new TypeError('name must be a nonempty string up to 64 characters')
      }
      draft.room.name = value
    } else if (index === 'gamebgm') {
      if (typeof value !== 'string' || value.length === 0 || value.length > 64) {
        throw new TypeError('gamebgm must be a nonempty string up to 64 characters')
      }
      draft.room.gamebgm = value
    } else if (index === 'public' || index === 'useBestRankAsLimit') {
      if (typeof value !== 'boolean') throw new TypeError(`${index} must be a boolean`)
      draft.room[index] = value
    } else if (Object.hasOwn(ROOM_NUMBER_RULES, index)) {
      draft.room[index as 'userLimit' | 'autoStart'] = coerceNumber(
        index,
        ROOM_NUMBER_RULES[index]!,
        value,
      )
    } else if (REJECTED_ROOM_SETTINGS.has(index)) {
      throw new RangeError(`${index} is not enforced by this mock server`)
    } else {
      throw new RangeError(`unsupported room setting ${index}`)
    }
  }
  return draft
}

/**
 * Room.update (138) shape consumed by the settings screen: the client looks
 * up each row by dotted path, so `options.allow180` reads `options.allow180`
 * (short keys under `options`), `match.ft` reads `match.ft`, and bare room
 * rows (`name`, `userLimit`, …) read room root keys.
 */
export function snapshotRoomConfig(config: RoomConfigState): {
  options: Record<string, unknown>
  match: { gamemode: string; modename: string; ft: number; wb: number; gp: number }
  room: {
    name: string
    userLimit: number
    autoStart: number
    public: boolean
    allowAnonymous: boolean
    allowQueued: boolean
    allowUnranked: boolean
    useBestRankAsLimit: boolean
    gamebgm: string
  }
} {
  return {
    options: { ...config.game, ...config.extras, presets: config.presets },
    match: { ...config.match },
    room: {
      name: config.room.name,
      userLimit: config.room.userLimit,
      autoStart: config.room.autoStart,
      public: config.room.public,
      // Access control is not enforced by this mock; always shown as allowed.
      allowAnonymous: true,
      allowQueued: true,
      allowUnranked: true,
      useBestRankAsLimit: config.room.useBestRankAsLimit,
      gamebgm: config.room.gamebgm,
    },
  }
}
