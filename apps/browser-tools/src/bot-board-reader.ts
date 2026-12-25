/**
 * bot-board-reader.ts — read-only observed bot board snapshot via one local CDP evaluation.
 *
 * Scope: `readObservedBotBoard(cdp, serverPort)` sends exactly ONE
 * `Runtime.evaluate` with `returnByValue: true` through the caller-supplied
 * already-connected local CDP object. No other network is used, no key
 * events are ever sent, and no CLI/game/index/client wiring is performed
 * here.
 *
 * The page expression is fixed: only `JSON.stringify("http://127.0.0.1:<port>")`
 * is interpolated. It verifies the exact loopback origin INSIDE the page
 * before anything else, runs the shared `dialogGuardExpression()` from
 * `bot-autojoin`, enforces the same custom-game menu/focus/visibility/player
 * guard as `keyboard-bot` (hidden `#menus`, `data-menu-type === "lobby"`,
 * computed display `none`, `visibilityState === "visible"`,
 * `document.hasFocus()`, non-spectator body), and only then — if and only if
 * `typeof globalThis.__DSH_LOCAL_BOARD_V1__ === "function"` — invokes that
 * hook with no arguments and returns its value. The hook is implemented only
 * by an opt-in experimental transformer; when it is absent, the reader
 * reports missing-board and returns `undefined`.
 *
 * Untrusted page code disclaimer: the browser hook is untrusted mutable page
 * code. This reader relies on a trusted independently network-isolated
 * disposable local page. The hook value may be stale or manipulated,
 * concurrent CDP commands race page DOM (TOCTOU / cross-CDP races), and the
 * menu/focus heuristic is not official or authoritative. No bot AI or
 * gameplay input is provided by this file. The separate single-piece driver
 * is experimental and is not a complete bot. Observed `_AttachLocal`
 * internals (e.g. `this._socket._ws` holding the local socket) are a
 * patch-side concern and have no effect on this reader.
 *
 * Validation: the server port (`1..65535` safe integer) is validated before
 * any `cdp.send`. The `Runtime.evaluate` response must be a record without
 * `exceptionDetails` whose `result` is a record; string sentinels
 * (`bad-origin` / `dialog` / `not-ready` / `missing-hook`) mean wrong
 * origin, blocked DOM, inactive game, or missing hook and yield `undefined`.
 * Object results are passed to `parseObservedBotBoard(value)`, which returns
 * a frozen detached structural snapshot or `undefined`. Any invalid
 * CDP object, rejected send, malformed/missing result, wrong origin/DOM/hook,
 * missing board, or validator rejection yields `undefined` (never throws for
 * page content; only the fixed expression is ever evaluated).
 *
 * Attach-token variant: `readObservedBotBoardWithToken(cdp, serverPort)`
 * sends exactly one bounded `Runtime.evaluate` with the same origin, dialog,
 * and custom-game guards, then reads the hook's OWN data descriptor named
 * `__DSH_LOCAL_ATTACH_TOKEN__` and requires exactly `^[0-9a-f]{32}$` (no
 * getter), calls that SAME function reference once, rechecks that the
 * current global still holds the identical function reference with the
 * identical token, and returns `{snapshot, token}` only when the page
 * echoes the same token alongside a validator-accepted detached snapshot.
 * String sentinels (`bad-token` / `stale-race` plus the base sentinels)
 * yield `undefined`. Tokens are liveness hints only, not authentication and
 * not authoritative match ids: page scripts can forge the function or its
 * token property, `getRandomValues` may be intercepted by page scripts, and
 * collisions/reloads/races remain possible, so the token proves nothing
 * about a new match. No URLs, keys, or token logs are emitted; malformed or
 * hostile CDP values fail closed to `undefined`. `getRandomValues` risk is
 * never described as secure.
 *
 * Bounds: board/falling/coordinate limits come from the existing
 * `bot-board` validator; transport size remains the caller-supplied
 * existing local-cdp connection's own cap (default 1MiB). No arbitrary eval
 * strings and no external URLs are constructed here.
 *
 * No globals or side effects at import: this module only defines pure
 * helpers and the async reader.
 */

import { dialogGuardExpression } from './bot-autojoin'
import {
  parseObservedBotBoard,
  type ObservedBotBoard,
} from '@tetrio-selfhost/board-planner/bot-board'

/** Minimal already-connected local CDP surface needed by the reader. */
export interface BotBoardReaderCdp {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isValidServerPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= 65535
}

function buildExpression(originLit: string): string {
  return `(() => {
    if (location.origin !== ${originLit}) return "bad-origin";
    ${dialogGuardExpression()}
    const menus = document.querySelector('#menus');
    const customGame = location.origin === ${originLit} &&
      document.visibilityState === 'visible' && document.hasFocus() &&
      !!menus && menus.classList.contains('hidden') &&
      menus.getAttribute('data-menu-type') === 'lobby' &&
      getComputedStyle(menus).display === 'none' &&
      !!document.body && !document.body.classList.contains('room_spectating');
    if (!customGame) return "not-ready";
    if (typeof globalThis.__DSH_LOCAL_BOARD_V1__ !== 'function') return "missing-hook";
    return globalThis.__DSH_LOCAL_BOARD_V1__();
  })()`
}

const ATTACH_TOKEN_PATTERN = /^[0-9a-f]{32}$/

function buildTokenExpression(originLit: string): string {
  return `(() => {
    if (location.origin !== ${originLit}) return "bad-origin";
    ${dialogGuardExpression()}
    const menus = document.querySelector('#menus');
    const customGame = location.origin === ${originLit} &&
      document.visibilityState === 'visible' && document.hasFocus() &&
      !!menus && menus.classList.contains('hidden') &&
      menus.getAttribute('data-menu-type') === 'lobby' &&
      getComputedStyle(menus).display === 'none' &&
      !!document.body && !document.body.classList.contains('room_spectating');
    if (!customGame) return "not-ready";
    var __dshFn;
    try { __dshFn = globalThis["__DSH_LOCAL_BOARD_V1__"]; } catch (__dshE0) { return "missing-hook"; }
    if (typeof __dshFn !== 'function') return "missing-hook";
    var __dshD;
    try { __dshD = Object.getOwnPropertyDescriptor(__dshFn, "__DSH_LOCAL_ATTACH_TOKEN__"); } catch (__dshE1) { return "bad-token"; }
    if (!__dshD || !("value" in __dshD)) return "bad-token";
    if (__dshD.get !== undefined || __dshD.set !== undefined) return "bad-token";
    var __dshTok = __dshD.value;
    if (typeof __dshTok !== "string" || !/^[0-9a-f]{32}$/.test(__dshTok)) return "bad-token";
    var __dshSnap = __dshFn();
    var __dshCur;
    try { __dshCur = globalThis["__DSH_LOCAL_BOARD_V1__"]; } catch (__dshE2) { return "stale-race"; }
    if (__dshCur !== __dshFn) return "stale-race";
    var __dshD2;
    try { __dshD2 = Object.getOwnPropertyDescriptor(__dshCur, "__DSH_LOCAL_ATTACH_TOKEN__"); } catch (__dshE3) { return "bad-token"; }
    if (!__dshD2 || !("value" in __dshD2)) return "bad-token";
    if (__dshD2.get !== undefined || __dshD2.set !== undefined) return "bad-token";
    if (__dshD2.value !== __dshTok) return "stale-race";
    return { snapshot: __dshSnap, token: __dshTok };
  })()`
}

/** Detached snapshot plus its opaque attach-token liveness hint. */
export interface ObservedBotBoardWithToken {
  readonly snapshot: ObservedBotBoard
  readonly token: string
}

/**
 * Read one sanitized observed bot board snapshot through the supplied CDP.
 *
 * Returns a frozen detached {@link ObservedBotBoard} on the ready path, or
 * `undefined` for any invalid port, invalid CDP object, transport throw,
 * malformed result, guard rejection, missing/throwing hook, or validator
 * rejection. Sends at most one `Runtime.evaluate` and never sends key events.
 * This ordinary reader never expects a token and keeps working with old
 * hooks that predate attach tokens.
 */
export async function readObservedBotBoard(
  cdp: BotBoardReaderCdp,
  serverPort: number,
): Promise<ObservedBotBoard | undefined> {
  if (!isValidServerPort(serverPort)) return undefined
  try {
    if (!isRecord(cdp) || typeof (cdp as { send?: unknown }).send !== 'function') {
      return undefined
    }
    const expected = `http://127.0.0.1:${serverPort}`
    const expression = buildExpression(JSON.stringify(expected))
    const response: unknown = await cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
    })
    if (!isRecord(response) || 'exceptionDetails' in response) return undefined
    const result = response.result
    if (!isRecord(result) || result.type !== 'object' || !('value' in result)) return undefined
    return parseObservedBotBoard(result.value)
  } catch {
    // Transport failures or hostile property traps must fail closed as well.
    return undefined
  }
}

/**
 * Read one sanitized snapshot plus its opaque attach-token liveness hint.
 *
 * Sends exactly one `Runtime.evaluate` with `returnByValue: true` using the
 * same origin/dialog/custom-game guards as {@link readObservedBotBoard}.
 * Returns `{snapshot, token}` only when the page echoes the hook's own
 * `__DSH_LOCAL_ATTACH_TOKEN__` data descriptor (`^[0-9a-f]{32}$`, no getter),
 * the same function reference is still installed after the single call, and
 * the snapshot validates via `parseObservedBotBoard`. The token is a
 * liveness hint only: it proves nothing about a new match, is forgeable by
 * page scripts, and `getRandomValues` may be intercepted. Any invalid port,
 * invalid CDP object, transport throw, malformed/hostile result, guard
 * rejection, missing/getter/malformed token, replacement race, throwing
 * hook, or validator rejection yields `undefined`. Never sends key events
 * and never logs tokens.
 */
export async function readObservedBotBoardWithToken(
  cdp: BotBoardReaderCdp,
  serverPort: number,
): Promise<ObservedBotBoardWithToken | undefined> {
  if (!isValidServerPort(serverPort)) return undefined
  try {
    if (!isRecord(cdp) || typeof (cdp as { send?: unknown }).send !== 'function') {
      return undefined
    }
    const expected = `http://127.0.0.1:${serverPort}`
    const expression = buildTokenExpression(JSON.stringify(expected))
    const response: unknown = await cdp.send('Runtime.evaluate', {
      expression,
      returnByValue: true,
    })
    if (!isRecord(response) || 'exceptionDetails' in response) return undefined
    const result = response.result
    if (!isRecord(result) || result.type !== 'object' || !('value' in result)) return undefined
    const wrapper = result.value
    if (!isRecord(wrapper)) return undefined
    let tokenSlot: { ok: boolean; value?: unknown } = { ok: false }
    let snapshotSlot: { ok: boolean; value?: unknown } = { ok: false }
    try {
      if (Object.getOwnPropertySymbols(wrapper).length !== 0) return undefined
      const names = Object.getOwnPropertyNames(wrapper)
      if (names.length !== 2 || !names.includes('snapshot') || !names.includes('token')) {
        return undefined
      }
      const tokenDesc = Object.getOwnPropertyDescriptor(wrapper, 'token')
      if (tokenDesc !== undefined && 'value' in tokenDesc) {
        const get = (tokenDesc as { get?: unknown }).get
        const set = (tokenDesc as { set?: unknown }).set
        if (get === undefined && set === undefined) tokenSlot = { ok: true, value: tokenDesc.value }
      }
      const snapshotDesc = Object.getOwnPropertyDescriptor(wrapper, 'snapshot')
      if (snapshotDesc !== undefined && 'value' in snapshotDesc) {
        const get = (snapshotDesc as { get?: unknown }).get
        const set = (snapshotDesc as { set?: unknown }).set
        if (get === undefined && set === undefined)
          snapshotSlot = { ok: true, value: snapshotDesc.value }
      }
    } catch {
      return undefined
    }
    if (!tokenSlot.ok || !snapshotSlot.ok) return undefined
    if (typeof tokenSlot.value !== 'string' || !ATTACH_TOKEN_PATTERN.test(tokenSlot.value)) {
      return undefined
    }
    const snapshot = parseObservedBotBoard(snapshotSlot.value)
    if (snapshot === undefined) return undefined
    return { snapshot, token: tokenSlot.value }
  } catch {
    return undefined
  }
}
