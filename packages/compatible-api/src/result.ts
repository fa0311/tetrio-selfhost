/**
 * Experimental mock `game.end` payload for precisely two players.
 *
 * Scope: a self-reported topout or forfeit from one of two local participants. This
 * builder performs no authoritative simulation, no replay verification, and no
 * real stat measurement. All `stats` values are explicit zero placeholders and
 * must not be presented as measured gameplay.
 *
 * Offline client shape consumed here:
 * `game.end { leaderboard, scoreboard, xpPerUser, leaguedata }`.
 * - `Stop()` iterates scoreboard entries checking `alive` and `username`.
 * - Result UI (room match `ft = wb = 1`) renders the scoreboard ordered winner
 *   first, loser second, reading `id`, `username`, `active`, `wins`,
 *   `lifetime`, and `stats.{ kills, garbagesent, garbagereceived, apm, pps,
 *   vsscore }`.
 *
 * Ordering contract: winner entry first (`alive: true`, `wins: 1`), loser entry
 * second (`alive: false`, `wins: 0`). Both `leaderboard` and `scoreboard`
 * carry the same ordering as detached arrays of detached entries.
 */

/** One of exactly two distinct participants. `id` is a 24-char hex identity. */
export interface MockGameEndPlayer {
  id: string
  username: string
}

export interface MockGameEndParameters {
  /** Exactly two distinct players. */
  players: readonly MockGameEndPlayer[]
  /** `id` of the player that self-reported a loss (the loser). */
  loserId: string
}

/** Zero placeholders only; not measured gameplay. */
export interface MockGameEndStats {
  kills: number
  garbagesent: number
  garbagereceived: number
  apm: number
  pps: number
  vsscore: number
}

export interface MockGameEndEntry {
  id: string
  username: string
  active: boolean
  alive: boolean
  wins: number
  lifetime: number
  stats: MockGameEndStats
}

export interface MockGameEnd {
  leaderboard: MockGameEndEntry[]
  scoreboard: MockGameEndEntry[]
  xpPerUser: 0
  leaguedata: null
}

const ID_PATTERN = /^[0-9a-f]{24}$/i
/** Matches the local anonymous-join cap; prevents unbounded mock strings. */
const MAX_USERNAME_LENGTH = 32

function assertPlayer(player: unknown, index: number): asserts player is MockGameEndPlayer {
  if (!player || typeof player !== 'object')
    throw new TypeError(`players[${index}] must be an object`)
  const { id, username } = player as Record<string, unknown>
  if (typeof id !== 'string' || !ID_PATTERN.test(id))
    throw new TypeError(`players[${index}].id must be a 24-character hexadecimal identity`)
  if (typeof username !== 'string' || !username.trim())
    throw new TypeError(`players[${index}].username must be a nonempty string`)
  if (username.length > MAX_USERNAME_LENGTH)
    throw new RangeError(
      `players[${index}].username must be at most ${MAX_USERNAME_LENGTH} characters`,
    )
}

function makeEntry(player: MockGameEndPlayer, alive: boolean): MockGameEndEntry {
  return {
    id: player.id,
    username: player.username,
    active: true,
    alive,
    wins: alive ? 1 : 0,
    lifetime: 0,
    stats: {
      kills: 0,
      garbagesent: 0,
      garbagereceived: 0,
      apm: 0,
      pps: 0,
      vsscore: 0,
    },
  }
}

/**
 * Build a detached mock `game.end` payload for exactly two players.
 *
 * @param players exactly two distinct `{ id, username }` participants.
 * @param loserId id of the self-reported loser (must equal one player's id,
 *   case-insensitive). The other player is reported as winner.
 * @returns fresh `{ leaderboard, scoreboard, xpPerUser: 0, leaguedata: null }`
 *   with winner first and loser second in both arrays. Arrays and entries are
 *   detached from each other, from the input, and across calls.
 * @throws on any invalid id, duplicate ids, unknown loser, wrong player count,
 *   invalid/capped username, or mutated/sparse input.
 */
export function buildMockGameEnd({ players, loserId }: MockGameEndParameters): MockGameEnd {
  if (!Array.isArray(players) || players.length !== 2)
    throw new RangeError('players must contain exactly two players')
  for (let i = 0; i < players.length; i++) assertPlayer(players[i], i)
  if (typeof loserId !== 'string' || !ID_PATTERN.test(loserId))
    throw new TypeError('loserId must be a 24-character hexadecimal identity')

  const [first, second] = players as [MockGameEndPlayer, MockGameEndPlayer]
  if (first.id.toLowerCase() === second.id.toLowerCase())
    throw new Error('player ids must be distinct')

  const loserKey = loserId.toLowerCase()
  const loser =
    first.id.toLowerCase() === loserKey
      ? first
      : second.id.toLowerCase() === loserKey
        ? second
        : undefined
  if (!loser) throw new Error('loserId must match one of the two players')
  const winner = loser === first ? second : first

  // Snapshot strings up front so later input mutation cannot leak in.
  const winnerSnapshot: MockGameEndPlayer = { id: winner.id, username: winner.username }
  const loserSnapshot: MockGameEndPlayer = { id: loser.id, username: loser.username }

  return {
    leaderboard: [makeEntry(winnerSnapshot, true), makeEntry(loserSnapshot, false)],
    scoreboard: [makeEntry(winnerSnapshot, true), makeEntry(loserSnapshot, false)],
    xpPerUser: 0,
    leaguedata: null,
  }
}

/**
 * One exact winner-first ordering for {@link buildMockMultiGameEnd}.
 * `ranking` holds player `id`s from winner to last place.
 */
export interface MockGameEndMultiParameters {
  /** Three to sixteen distinct `{ id, username }` participants. */
  players: readonly MockGameEndPlayer[]
  /** Exact winner-first permutation of `players` ids (case-insensitive). */
  ranking: readonly string[]
}

/** Experimental multi-player mock lower bound (rank order needs 3+). */
const MULTI_MIN_PLAYERS = 3
/** Experimental multi-player mock cap; larger rooms are rejected. */
const MULTI_MAX_PLAYERS = 16

/**
 * Build a detached mock `game.end` payload for 3..16 players in rank order.
 *
 * Experimental scope: formats a server-observed termination order for local
 * mock rooms. `ranking[0]` is reported as the sole winner (`alive: true`,
 * `wins: 1`); every later entry is reported as placed (`alive: false`,
 * `wins: 0`). All entries carry `active: true`, `lifetime: 0`, and zeroed
 * `stats.{ kills, garbagesent, garbagereceived, apm, pps, vsscore }`
 * placeholders. The rank is server-observed termination order, NOT official
 * scoring: this builder performs no authoritative simulation, no replay
 * verification, and no real stat measurement, and its output must not be
 * presented as measured gameplay.
 *
 * Experimental cap: at most 16 players are accepted. A disconnected browser
 * test rendered a three-player mock scoreboard; larger rooms remain unverified.
 *
 * Validation (strict, no input mutation):
 * - `players` and `ranking` must both be dense arrays (`i in array` for every
 *   index; holes are rejected). Lengths are captured once; `players` must hold
 *   3..16 entries and `ranking` must hold exactly as many entries as `players`.
 * - Every player `id` must be a 24-character hexadecimal identity and every
 *   `username` a nonempty (non-blank) string of at most 32 UTF-16 code units.
 *   Player ids must be distinct case-insensitively.
 * - Every `ranking` entry must be a 24-character hexadecimal identity, and the
 *   lowercased `ranking` set must equal the lowercased `players` set exactly
 *   (no duplicates, no missing ids, no unknown ids). Matching is
 *   case-insensitive; output preserves the stored player `id`/`username` case.
 * - Each `id`/`username`/`ranking` value is read exactly once into a snapshot
 *   before validation so a changing/mutating getter cannot yield inconsistent
 *   copies; a length change observed after validation is rejected.
 *
 * @param players 3..16 distinct participants (dense, unmutated).
 * @param ranking exact winner-first permutation of the player ids
 *   (dense, case-insensitive, unmutated).
 * @returns fresh `{ leaderboard, scoreboard, xpPerUser: 0, leaguedata: null }`
 *   in `ranking` order. `leaderboard` and `scoreboard` are distinct arrays of
 *   distinct entries with distinct `stats` objects, detached from the input,
 *   from each other, and across calls.
 * @throws on any invalid id, duplicate player ids, non-permutation ranking,
 *   wrong player/ranking count, invalid/capped username, sparse input, or
 *   input mutated during validation.
 */
export function buildMockMultiGameEnd({
  players,
  ranking,
}: MockGameEndMultiParameters): MockGameEnd {
  if (!Array.isArray(players)) throw new TypeError('players must be an array')
  if (!Array.isArray(ranking)) throw new TypeError('ranking must be an array')
  const playerCount = players.length
  const rankingCount = ranking.length
  if (playerCount < MULTI_MIN_PLAYERS || playerCount > MULTI_MAX_PLAYERS)
    throw new RangeError(
      `players must contain between ${MULTI_MIN_PLAYERS} and ${MULTI_MAX_PLAYERS} players`,
    )
  if (rankingCount !== playerCount)
    throw new Error('ranking must be an exact winner-first permutation of the player ids')

  // Single-read snapshots: each property is read exactly once so a mutating
  // getter cannot leak different values into validation vs output.
  const snapshots: MockGameEndPlayer[] = []
  const playerKeys = new Set<string>()
  for (let i = 0; i < playerCount; i++) {
    if (!(i in players)) throw new TypeError(`players[${i}] must be an object`)
    const raw: unknown = players[i]
    if (!raw || typeof raw !== 'object') throw new TypeError(`players[${i}] must be an object`)
    const record = raw as Record<string, unknown>
    const idSnapshot: unknown = record.id
    const usernameSnapshot: unknown = record.username
    if (typeof idSnapshot !== 'string' || !ID_PATTERN.test(idSnapshot))
      throw new TypeError(`players[${i}].id must be a 24-character hexadecimal identity`)
    if (typeof usernameSnapshot !== 'string' || !usernameSnapshot.trim())
      throw new TypeError(`players[${i}].username must be a nonempty string`)
    if (usernameSnapshot.length > MAX_USERNAME_LENGTH)
      throw new RangeError(
        `players[${i}].username must be at most ${MAX_USERNAME_LENGTH} characters`,
      )
    const key = idSnapshot.toLowerCase()
    if (playerKeys.has(key)) throw new Error('player ids must be distinct')
    playerKeys.add(key)
    snapshots.push({ id: idSnapshot, username: usernameSnapshot })
  }

  const rankingSnapshots: string[] = []
  const rankingKeys = new Set<string>()
  for (let j = 0; j < rankingCount; j++) {
    if (!(j in ranking))
      throw new TypeError(`ranking[${j}] must be a 24-character hexadecimal identity`)
    const rawRank: unknown = ranking[j]
    if (typeof rawRank !== 'string' || !ID_PATTERN.test(rawRank))
      throw new TypeError(`ranking[${j}] must be a 24-character hexadecimal identity`)
    rankingSnapshots.push(rawRank)
    const key = rawRank.toLowerCase()
    if (rankingKeys.has(key))
      throw new Error('ranking must be an exact winner-first permutation of the player ids')
    rankingKeys.add(key)
  }
  for (const key of rankingKeys) {
    if (!playerKeys.has(key))
      throw new Error('ranking must be an exact winner-first permutation of the player ids')
  }

  // Reject input mutated midway through validation (length side effects).
  if (players.length !== playerCount || ranking.length !== rankingCount)
    throw new Error('input mutated during validation')

  const byId = new Map<string, MockGameEndPlayer>()
  for (const snapshot of snapshots) byId.set(snapshot.id.toLowerCase(), snapshot)
  const ordered: MockGameEndPlayer[] = rankingSnapshots.map(
    (entry) => byId.get(entry.toLowerCase()) as MockGameEndPlayer,
  )

  return {
    leaderboard: ordered.map((player, index) => makeEntry(player, index === 0)),
    scoreboard: ordered.map((player, index) => makeEntry(player, index === 0)),
    xpPerUser: 0,
    leaguedata: null,
  }
}
