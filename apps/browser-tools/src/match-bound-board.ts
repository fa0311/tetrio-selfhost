/**
 * Experimental client-side liveness hint, not authentication or security.
 * A token can be forged, and does not prevent page races, reloads or
 * cryptographic collisions; it is not an authoritative match ID. This adapter
 * is not a complete bot or an egress guarantee. Use only independently
 * network-isolated, disposable local Chrome. A hostile source can itself
 * perform arbitrary actions; this adapter cannot make it safe.
 */
import {
  parseObservedBotBoard,
  type ObservedBotBoard,
} from '@tetrio-selfhost/board-planner/bot-board'
import type { PlayLActionCdp, PlayLReader } from './bot-play-l'

/** Independent contract for a future tokenized reader. */
export type TokenizedBoardReader = (
  cdp: PlayLActionCdp,
  serverPort: number,
) => Promise<{ snapshot: unknown; token: unknown } | undefined>

function validPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isSafeInteger(port) && port >= 1 && port <= 65535
}

/**
 * Create a one-way, per-instance fence compatible with the single-piece bot.
 * Invalid factory arguments throw a static error. Any read failure or overlap
 * permanently disables the fence, including an already pending read. No reset
 * is provided. Result envelope properties must be own data properties; getters
 * are never invoked intentionally. Proxy traps can have arbitrary side effects.
 */
export function createMatchBoundBoardReader(
  tokenizedReader: TokenizedBoardReader,
  expectedPort: number,
): PlayLReader {
  if (typeof tokenizedReader !== 'function' || !validPort(expectedPort)) {
    throw new TypeError('Invalid match-bound reader configuration')
  }
  let failed = false
  let busy = false
  let boundToken: string | undefined

  return async (cdp, port): Promise<ObservedBotBoard | undefined> => {
    if (failed) return undefined
    if (busy || !validPort(port) || port !== expectedPort) {
      failed = true
      return undefined
    }
    busy = true
    try {
      const result = await tokenizedReader(cdp, port)
      if (failed) return undefined
      if (typeof result !== 'object' || result === null) {
        failed = true
        return undefined
      }
      const tokenSlot = Object.getOwnPropertyDescriptor(result, 'token')
      const snapshotSlot = Object.getOwnPropertyDescriptor(result, 'snapshot')
      if (!tokenSlot || !('value' in tokenSlot) || !snapshotSlot || !('value' in snapshotSlot)) {
        failed = true
        return undefined
      }
      const token: unknown = tokenSlot.value
      if (
        typeof token !== 'string' ||
        token.length !== 32 ||
        !/^[0-9a-f]{32}$/.test(token) ||
        (boundToken !== undefined && token !== boundToken)
      ) {
        failed = true
        return undefined
      }
      const snapshot = parseObservedBotBoard(snapshotSlot.value)
      if (failed || snapshot === undefined) {
        failed = true
        return undefined
      }
      boundToken = token
      return snapshot
    } catch {
      failed = true
      return undefined
    } finally {
      busy = false
    }
  }
}
