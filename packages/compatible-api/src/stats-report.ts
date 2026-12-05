/**
 * Pure no-side-effect validator for a PROPOSED local-only client stats report.
 *
 * A client may submit a dense 8-element array shaped exactly as:
 * `['dsh-stats-v1', gameId, apm, pps, vsscore, kills, garbageSent,
 * garbageReceived]`.
 *
 * Purpose: the mock server performs no authoritative simulation, so official
 * end-of-match statistics are unknowable server-side and the mock result
 * screens would otherwise always show zero placeholders. The local engine
 * already computes these exact numbers for its own HUD/replay export, so
 * the client may self-report them for result display. This is a proposed
 * local extension: it is NOT part of the official protocol, NOT
 * authoritative, and never decodes or executes JavaScript strings (the tag
 * is compared with `===` only).
 *
 * There is deliberately no identity slot besides the bound gameid: the
 * payload cannot name another player, so a client cannot file stats for
 * someone else through this value alone. The server binds the report to the
 * sending connection and requires the gameid to equal that connection's
 * bound gameid.
 *
 * Bounds (generous anti-absurdity caps, not anti-cheat):
 * - `gameId` 0..8191
 * - `apm`, `pps`, `vsscore` finite numbers >= 0 (<= 100000)
 * - `kills`, `garbageSent`, `garbageReceived` safe integers >= 0 (<= 1e12)
 *
 * Caller responsibilities (NOT done here: no network, routing, or auth):
 * - Bind the authenticated WebSocket connection to the source player.
 * - Verify the gameid equals the sender's bound gameid in a live match.
 * - Keep only the latest report per player; apply at result time.
 *
 * Hardening mirrors the attack-report validator: the array length is
 * snapshotted once, each element is read exactly once, holes and extra
 * entries are rejected, and any throwing getter/proxy trap yields
 * `undefined` instead of propagating.
 */

/** Exact tag expected at index 0 of a self-reported stats tuple. */
export const SELF_REPORTED_STATS_TAG = 'dsh-stats-v1'

/** Validated self-reported end-of-match statistics with named fields. */
export interface SelfReportedStats {
  gameId: number
  apm: number
  pps: number
  vsscore: number
  kills: number
  garbageSent: number
  garbageReceived: number
}

const MAX_STAT_VALUE = 100000
const MAX_STAT_COUNT = 1e12

function isRangedNumber(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

function isRangedSafeInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

/**
 * Validate a proposed `dsh-stats-v1` self-report tuple.
 *
 * Returns a freshly allocated {@link SelfReportedStats} on success, or
 * `undefined` for any malformed, out-of-range, sparse, or hostile input.
 * Never throws, never mutates its input, and performs no I/O. NaN,
 * infinities, and negative values are rejected; `-0` is normalized to `0`.
 */
export function parseSelfReportedStats(value: unknown): SelfReportedStats | undefined {
  try {
    if (!Array.isArray(value)) return undefined
    // Snapshot the length exactly once before touching any element, so huge
    // (or lying) lengths are rejected without allocating or copying.
    const length: unknown = value.length
    if (length !== 8) return undefined
    // Reject holes: every index must be an own property. This performs no
    // value reads, so each element value is still read exactly once below.
    for (let index = 0; index < 8; index += 1) {
      if (!Object.hasOwn(value, index)) return undefined
    }
    // Snapshot each element exactly once; never re-read from `value` below.
    const tag = value[0]
    const gameId = value[1]
    const apm = value[2]
    const pps = value[3]
    const vsscore = value[4]
    const kills = value[5]
    const garbageSent = value[6]
    const garbageReceived = value[7]
    // Reject unknown/extra entries without allocating proportional to the
    // input: bail out as soon as a ninth key or a foreign key appears.
    let seen = 0
    for (const key in value) {
      seen += 1
      if (seen > 8) return undefined
      if (
        key !== '0' &&
        key !== '1' &&
        key !== '2' &&
        key !== '3' &&
        key !== '4' &&
        key !== '5' &&
        key !== '6' &&
        key !== '7'
      ) {
        return undefined
      }
    }
    if (seen !== 8) return undefined
    if (Object.getOwnPropertySymbols(value).length !== 0) return undefined
    // The tag is compared by identity only: never decoded or executed.
    if (tag !== SELF_REPORTED_STATS_TAG) return undefined
    if (!isRangedSafeInt(gameId, 0, 8191)) return undefined
    if (!isRangedNumber(apm, 0, MAX_STAT_VALUE)) return undefined
    if (!isRangedNumber(pps, 0, MAX_STAT_VALUE)) return undefined
    if (!isRangedNumber(vsscore, 0, MAX_STAT_VALUE * 100)) return undefined
    if (!isRangedSafeInt(kills, 0, MAX_STAT_COUNT)) return undefined
    if (!isRangedSafeInt(garbageSent, 0, MAX_STAT_COUNT)) return undefined
    if (!isRangedSafeInt(garbageReceived, 0, MAX_STAT_COUNT)) return undefined
    return {
      gameId,
      apm: normalizeZero(apm),
      pps: normalizeZero(pps),
      vsscore: normalizeZero(vsscore),
      kills: normalizeZero(kills),
      garbageSent: normalizeZero(garbageSent),
      garbageReceived: normalizeZero(garbageReceived),
    }
  } catch {
    // Throwing getters and proxy traps fail closed.
    return undefined
  }
}
