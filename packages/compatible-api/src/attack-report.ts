/**
 * Pure no-side-effect validator for a PROPOSED local-only client self-report.
 *
 * A client may submit a dense 8-element array shaped exactly as:
 * `['dsh-attack-v1', targetGameId, amount, interactionId,
 * acknowledgedInteractionId, x, y, frame]`.
 *
 * This is a proposed local extension: it is NOT part of the official
 * protocol, NOT authoritative, and never decodes or executes JavaScript
 * strings (the tag is compared with `===` only; nothing is passed to
 * `eval`, `Function`, or any decoder beyond strict field checks).
 *
 * There is deliberately no source-game-id slot: the payload cannot name its
 * own source, so a client cannot impersonate another player through this
 * value alone.
 *
 * Bounds (every numeric field must be a safe integer):
 * - `targetGameId` 1..8191
 * - `amount` 1..20 (conservative locally chosen limit, not a protocol limit)
 * - `interactionId` 1..16777215
 * - `acknowledgedInteractionId` 0..16777215
 * - `x` -256..255 (signed 9-bit), `y` 0..511 (9-bit)
 * - `frame` 0..16777215
 *
 * Caller responsibilities (NOT done here: no network, routing, or auth):
 * - Bind the authenticated WebSocket connection to the source player.
 * - Verify the target is another active original player in the same room.
 * - Dedup repeated reports and rate-limit reporters.
 *
 * Hardening: the array length is snapshotted once (huge arrays are rejected
 * before any per-element work, with no copying), each element is read
 * exactly once (shifting getters cannot desync validation from the result),
 * holes and extra entries are rejected, and any throwing getter/proxy trap
 * yields `undefined` instead of propagating.
 */

/** Exact tag expected at index 0 of a self-reported attack tuple. */
export const SELF_REPORTED_ATTACK_TAG = 'dsh-attack-v1'

/** Validated self-reported attack with named fields. Never carries a source. */
export interface SelfReportedAttack {
  targetGameId: number
  amount: number
  interactionId: number
  acknowledgedInteractionId: number
  x: number
  y: number
  frame: number
}

const MAX_24BIT = 16777215

function isRangedSafeInt(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value
}

/**
 * Validate a proposed `dsh-attack-v1` self-report tuple.
 *
 * Returns a freshly allocated {@link SelfReportedAttack} on success, or
 * `undefined` for any malformed, out-of-range, sparse, or hostile input.
 * Never throws, never mutates its input, and performs no I/O.
 */
export function parseSelfReportedAttack(value: unknown): SelfReportedAttack | undefined {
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
    const targetGameId = value[1]
    const amount = value[2]
    const interactionId = value[3]
    const acknowledgedInteractionId = value[4]
    const x = value[5]
    const y = value[6]
    const frame = value[7]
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
    if (tag !== SELF_REPORTED_ATTACK_TAG) return undefined
    if (!isRangedSafeInt(targetGameId, 1, 8191)) return undefined
    if (!isRangedSafeInt(amount, 1, 20)) return undefined
    if (!isRangedSafeInt(interactionId, 1, MAX_24BIT)) return undefined
    if (!isRangedSafeInt(acknowledgedInteractionId, 0, MAX_24BIT)) return undefined
    if (!isRangedSafeInt(x, -256, 255)) return undefined
    if (!isRangedSafeInt(y, 0, 511)) return undefined
    if (!isRangedSafeInt(frame, 0, MAX_24BIT)) return undefined
    return {
      targetGameId,
      amount,
      interactionId,
      acknowledgedInteractionId: normalizeZero(acknowledgedInteractionId),
      x: normalizeZero(x),
      y: normalizeZero(y),
      frame: normalizeZero(frame),
    }
  } catch {
    // Throwing getters and proxy traps fail closed.
    return undefined
  }
}
