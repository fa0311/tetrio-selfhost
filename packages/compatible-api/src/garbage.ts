/**
 * Pure builder for a single artificial incoming garbage interaction.
 *
 * Local-only test helper. The returned payload is an artificial,
 * non-authoritative interaction: it only proves that a client renders queued
 * garbage supplied over unicast (for example, 4 grey lines on harddrop with
 * `stats.garbage.received` incremented). It does not prove native attack
 * creation, ACK behavior, authoritative play, or production defaults.
 *
 * Observed evidence shape (disconnected disposable two-browser test with a
 * copied server `enabled hasgarbage:true` unicast `cmd64` to `gameid2`):
 * `{ iges: [{ id: 1, frame: 0, type: 'interaction', data: { type: 'garbage',
 * amt: 4, gameid: 1, iid: 1, ackiid: 0, x: 4, y: 20 } }] }`.
 *
 * Deliberately excluded: no `target` field (the caller is responsible for
 * correct unicast delivery), no `cid`/`confirm` envelope, no automatic
 * routing, no `hasgarbage` defaults, and no upstream code copying.
 *
 * Caller responsibilities:
 * - Use a unique `eventId` per target so retried or repeated unicasts are not
 *   conflated by the receiver.
 * - Validate any attack this payload pretends to represent (damage, combo,
 *   back-to-back, scaling); this builder performs no attack validation.
 *
 * Placeholder behavior is unverified: `acknowledgedInteractionId` (ackiid)
 * acknowledgement semantics and garbage column/offset scaling behavior have
 * not been verified against upstream and must not be treated as authoritative.
 */
export interface MockIncomingGarbageOptions {
  eventId: number
  eventFrame: number
  sourceGameId: number
  amount: number
  interactionId: number
  acknowledgedInteractionId: number
  x: number
  y: number
}

export interface MockIncomingGarbageData {
  type: 'garbage'
  amt: number
  gameid: number
  iid: number
  ackiid: number
  x: number
  y: number
}

export interface MockIncomingGarbageEvent {
  id: number
  frame: number
  type: 'interaction'
  data: MockIncomingGarbageData
}

export interface MockIncomingGarbageMessage {
  iges: [MockIncomingGarbageEvent]
}

const MAX_24BIT = 16777215

function assertRangedInt(name: string, value: number, min: number, max: number): void {
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${name} must be a safe integer between ${min} and ${max}`)
  }
}

/**
 * Build an artificial `{ iges: [...] }` message with one garbage interaction.
 * Every field is validated as a safe integer within its documented bound:
 * `sourceGameId` 1..8191; `amount` 1..20 (conservative mock limit, not an
 * upstream limit); `eventId` and `interactionId` 1..16777215; `eventFrame`
 * and `acknowledgedInteractionId` 0..16777215; `x` -256..255 and `y` 0..511.
 * The result is freshly allocated on each call.
 */
export function buildMockIncomingGarbage(
  options: MockIncomingGarbageOptions,
): MockIncomingGarbageMessage {
  if (!options || typeof options !== 'object') {
    throw new TypeError('options must be an object')
  }
  const {
    eventId,
    eventFrame,
    sourceGameId,
    amount,
    interactionId,
    acknowledgedInteractionId,
    x,
    y,
  } = options
  assertRangedInt('eventId', eventId, 1, MAX_24BIT)
  assertRangedInt('eventFrame', eventFrame, 0, MAX_24BIT)
  assertRangedInt('sourceGameId', sourceGameId, 1, 8191)
  assertRangedInt('amount', amount, 1, 20)
  assertRangedInt('interactionId', interactionId, 1, MAX_24BIT)
  assertRangedInt('acknowledgedInteractionId', acknowledgedInteractionId, 0, MAX_24BIT)
  assertRangedInt('x', x, -256, 255)
  assertRangedInt('y', y, 0, 511)
  return {
    iges: [
      {
        id: eventId,
        frame: eventFrame,
        type: 'interaction',
        data: {
          type: 'garbage',
          amt: amount,
          gameid: sourceGameId,
          iid: interactionId,
          ackiid: acknowledgedInteractionId,
          x,
          y,
        },
      },
    ],
  }
}
