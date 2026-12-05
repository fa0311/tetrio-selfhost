/**
 * bot-autojoin.ts — optional local automatic room join for the manual keyboard bot.
 *
 * Snapshot-specific heuristic only: no official compatibility, no network
 * isolation, and no egress guarantee. Origin checks race navigation and
 * every CDP action is a best-effort local automation step. CDP calls race DOM
 * changes (TOCTOU); no hard deadline is promised: an in-flight command can
 * extend wait-ms by its transport timeout. Other views and
 * QuickPlay are unverified; unrecognized or foreign states fail closed.
 * No authoritative end detection: the host must manually press START.
 *
 * Observed disconnected-sandbox evidence (current snapshot only, may race):
 * entry screen exposes `#entry_button`; after clicking, `#menus` reports
 * `data-menu-type=home`; clicking `#play_multi` leads to
 * `#menus[data-menu-type=playmulti]`; focusing `#multi_join`, sending
 * `Input.insertText` with the 4-letter room id, then balanced Enter
 * `keyDown`/`keyUp`, leads to `#menus[data-menu-type=lobby]` with
 * `#roomid.textContent` exactly `'#' + UPPERCASE_ID`. After the host starts,
 * `#menus.hidden` is true, `data-menu-type` stays `lobby`, computed display
 * is `none`, the matching `#roomid` persists, and `body` lacks
 * `room_spectating`. `Page.bringToFront` marks the page focused in the mock.
 *
 * Safety rules enforced here:
 * - Exact `http://127.0.0.1:<serverPort>` is required before every action,
 *   via a plain `location.origin` evaluation plus a self-contained DOM
 *   expression that re-checks `location.origin` inside the page before
 *   reading or clicking known DOM.
 * - `Page.bringToFront` runs only after a valid origin check.
 * - Clicks target only the known visible selectors `#entry_button` and
 *   `#play_multi`, at most once per phase, with 250ms polling bounded by
 *   the caller-supplied wait budget.
 * - Only `JSON.stringify` of the already-validated room id is interpolated
 *   into page expressions; no other untrusted interpolation occurs.
 * - Focus of the known `#multi_join` field precedes `Input.insertText`;
 *   Enter is sent as a balanced `keyDown`/`keyUp` pair with a best-effort
 *   release retry. Origin is rechecked before each dangerous action.
 * - Lobby wait demands exact `'#ABCD'` text plus lobby menus. A lobby that
 *   already shows a different room id stops immediately: this module never
 *   leaves a room, navigates, or registers accounts.
 * - Unsupported screens wait boundedly then throw. No credentials and no
 *   room ids are written to logs. No network beyond the local CDP socket.
 *
 * The host must manually press START; this module only waits for the active
 * custom-game heuristic (hidden lobby / display none / non-spectator /
 * visible / focused, matching the existing `--require-custom-game` check).
 */

export const JOIN_ROOM_PATTERN = /^[A-Za-z]{4}$/
export const NORMALIZED_JOIN_ROOM_PATTERN = /^[A-Z]{4}$/
export const DEFAULT_JOIN_WAIT_MS = 60_000
export const MIN_JOIN_WAIT_MS = 1_000
export const MAX_JOIN_WAIT_MS = 300_000
export const JOIN_POLL_MS = 250

const KNOWN_ENTRY_SELECTOR = '#entry_button'
const KNOWN_MULTI_SELECTOR = '#play_multi'
const KNOWN_JOIN_SELECTOR = '#multi_join'

export interface AutoJoinCdp {
  send(method: string, params?: Record<string, unknown>): Promise<unknown>
}

export interface AutoJoinOptions {
  serverPort: number
  /** Already normalized to 4 uppercase ASCII letters. */
  joinRoom: string
  /** Per-join bounded wait budget in ms (1000..300000). */
  joinWaitMs: number
}

/** Validate and case-normalize a raw `--join-room` value. */
export function normalizeJoinRoom(raw: unknown): string {
  if (typeof raw !== 'string' || !JOIN_ROOM_PATTERN.test(raw)) {
    throw new TypeError('invalid join-room')
  }
  return raw.toUpperCase()
}

/** Validate a raw `--wait-ms` value (caller must ensure `--join-room` exists). */
export function normalizeJoinWaitMs(raw: unknown): number {
  if (typeof raw !== 'string' || !/^(0|[1-9][0-9]*)$/.test(raw)) {
    throw new TypeError('invalid wait-ms')
  }
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < MIN_JOIN_WAIT_MS || value > MAX_JOIN_WAIT_MS) {
    throw new RangeError('invalid wait-ms')
  }
  return value
}

export function validateAutoJoinOptions(options: AutoJoinOptions): void {
  if (!options || typeof options !== 'object') throw new TypeError('invalid autojoin options')
  const { serverPort, joinRoom, joinWaitMs } = options
  if (!Number.isSafeInteger(serverPort) || serverPort < 1 || serverPort > 65535) {
    throw new RangeError('invalid server-port')
  }
  if (typeof joinRoom !== 'string' || !NORMALIZED_JOIN_ROOM_PATTERN.test(joinRoom)) {
    throw new TypeError('invalid join-room')
  }
  if (
    !Number.isSafeInteger(joinWaitMs) ||
    joinWaitMs < MIN_JOIN_WAIT_MS ||
    joinWaitMs > MAX_JOIN_WAIT_MS
  ) {
    throw new RangeError('invalid wait-ms')
  }
}

function expectedOrigin(serverPort: number): string {
  return `http://127.0.0.1:${serverPort}`
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

async function assertOrigin(cdp: AutoJoinCdp, expected: string): Promise<void> {
  const response = await cdp.send('Runtime.evaluate', {
    expression: 'location.origin',
    returnByValue: true,
  })
  if (!isRecord(response)) throw new Error('invalid origin evaluation')
  if ('exceptionDetails' in response) throw new Error('origin check failed')
  const result = response.result
  if (
    !isRecord(result) ||
    (result as Record<string, unknown>).type !== 'string' ||
    (result as Record<string, unknown>).value !== expected
  ) {
    throw new Error('origin check failed')
  }
}

async function evaluateString(
  cdp: AutoJoinCdp,
  expected: string,
  expression: string,
  deadline?: number,
): Promise<string> {
  await assertOrigin(cdp, expected)
  if (deadline !== undefined && performance.now() >= deadline)
    throw new Error('timed out waiting for room join')
  const response = await cdp.send('Runtime.evaluate', { expression, returnByValue: true })
  if (!isRecord(response)) throw new Error('invalid page evaluation')
  if ('exceptionDetails' in response) throw new Error('page evaluation failed')
  const result = response.result
  if (!isRecord(result) || result.type !== 'string' || typeof result.value !== 'string') {
    throw new Error('invalid page evaluation')
  }
  if (result.value === 'bad-origin') throw new Error('origin check failed')
  return result.value
}

async function bringToFrontChecked(
  cdp: AutoJoinCdp,
  expected: string,
  deadline: number,
): Promise<void> {
  await assertOrigin(cdp, expected)
  if (performance.now() >= deadline) throw new Error('timed out waiting for room join')
  await cdp.send('Page.bringToFront')
}

async function dispatchKeyChecked(
  cdp: AutoJoinCdp,
  expected: string,
  event: Record<string, unknown>,
): Promise<void> {
  await assertOrigin(cdp, expected)
  await cdp.send('Input.dispatchKeyEvent', { ...event })
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((resolve) => setTimeout(resolve, ms))
}

function stateExpression(originLit: string, roomHashLit: string): string {
  return `(() => {
    if (location.origin !== ${originLit}) return "bad-origin";
    const menus = document.querySelector('#menus');
    const roomEl = document.querySelector('#roomid');
    const roomText = roomEl ? roomEl.textContent : null;
    const menuType = menus ? menus.getAttribute('data-menu-type') : null;
    let display = "";
    try { display = getComputedStyle(menus).display; } catch (e) { display = ""; }
    const hidden = !!menus && menus.classList.contains('hidden');
    const spect = !document.body || document.body.classList.contains('room_spectating');
    const activeSame = !!menus && hidden && menuType === 'lobby' && display === 'none' && !spect && roomText === ${roomHashLit};
    if (activeSame) return "active-same";
    if (!!menus && menuType === 'lobby') {
      if (roomText === ${roomHashLit}) return "lobby-same";
      if (typeof roomText === 'string' && roomText.length > 0) return "lobby-other";
      return "lobby-unknown";
    }
    if (!!menus && menuType === 'playmulti') return "multi";
    if (!!menus && menuType === 'home') return "home";
    if ((menuType === 'none' || menuType === 'entry') && document.querySelector('${KNOWN_ENTRY_SELECTOR}')) return "entry";
    return "unknown";
  })()`
}

// The observed client leaves an empty, transparent, pointer-inert #dialogs
// container rendered even when closed. Permit only that exact closed shape,
// display:none, or an empty non-rendered container; unknown states fail closed.
const dialogGuard = `
    const dialogs = document.querySelector('#dialogs');
    if (!dialogs) return "dialog";
    try {
      const ds = getComputedStyle(dialogs);
      if (typeof ds.display !== 'string' || !['visible', 'hidden', 'collapse'].includes(ds.visibility)) return "dialog";
      if (ds.display !== 'none') {
        // Descendants can override inherited visibility, or render outside a
        // zero-sized container. Do not infer safety from the parent alone.
        if (dialogs.children.length !== 0) return "dialog";
        if (ds.visibility === 'visible' && dialogs.getClientRects().length > 0) {
          const closed = dialogs.classList.contains('hidden') &&
            ds.opacity === '0' && ds.pointerEvents === 'none';
          if (!closed) return "dialog";
        }
      }
    } catch (e) { return "dialog"; }
`

/**
 * Pure accessor for the exact `#dialogs` app-modal guard shared with the
 * keyboard driver. Returns the same constant source used by the join
 * click/focus expressions so both paths enforce an identical fail-closed
 * shape: missing/open/uninspectable containers reject, while only the
 * observed empty transparent pointer-inert rendered closed container,
 * display:none, or an empty non-rendered container passes.
 */
export function dialogGuardExpression(): string {
  return dialogGuard
}

function clickExpression(originLit: string, selector: string): string {
  return `(() => {
    if (location.origin !== ${originLit}) return "bad-origin";
    ${dialogGuardExpression()}
    const menus = document.querySelector('#menus');
    const type = menus ? menus.getAttribute('data-menu-type') : null;
    if (${JSON.stringify(selector)} === '#entry_button' ? !(type === 'none' || type === 'entry') : type !== 'home') return "unsupported";
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return "missing";
    try {
      const cs = getComputedStyle(el);
      if (cs.display === 'none' || cs.visibility !== 'visible' || el.getClientRects().length === 0 || el.disabled) return "hidden";
    } catch (e) { return "hidden"; }
    el.click();
    return "clicked";
  })()`
}

function focusExpression(
  originLit: string,
  selector: string,
  prepare: boolean,
  value: string,
): string {
  return `(() => {
    if (location.origin !== ${originLit}) return "bad-origin";
    ${dialogGuardExpression()}
    const menus = document.querySelector('#menus');
    if (!menus || menus.getAttribute('data-menu-type') !== 'playmulti') return "unsupported";
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return "missing";
    try {
      const cs = getComputedStyle(el);
      if (el.tagName !== 'INPUT' || el.disabled !== false || cs.display === 'none' ||
          cs.visibility !== 'visible' || el.getClientRects().length === 0) return "hidden";
      if (${prepare}) { el.focus(); if (document.activeElement !== el) return "unfocused"; el.value = ''; }
      if (document.activeElement !== el || el.value !== ${JSON.stringify(value)}) return "unfocused";
    } catch (e) { return "unfocused"; }
    return "focused";
  })()`
}

function lobbyExpression(originLit: string, roomHashLit: string): string {
  return `(() => {
    if (location.origin !== ${originLit}) return "bad-origin";
    const menus = document.querySelector('#menus');
    if (!menus) return "missing";
    if (menus.getAttribute('data-menu-type') !== 'lobby') return "waiting";
    const roomEl = document.querySelector('#roomid');
    const t = roomEl ? roomEl.textContent : null;
    if (t === ${roomHashLit}) return "ready";
    if (typeof t === 'string' && t.length > 0) return "other";
    return "waiting";
  })()`
}

function activeExpression(originLit: string, roomHashLit: string, strict: boolean): string {
  return `(() => {
    if (location.origin !== ${originLit}) return "bad-origin";
    const menus = document.querySelector('#menus');
    if (!menus) return "missing";
    const roomEl = document.querySelector('#roomid');
    const t = roomEl ? roomEl.textContent : null;
    if (typeof t === 'string' && t.length > 0 && t !== ${roomHashLit}) return "other";
    let display = "";
    try { display = getComputedStyle(menus).display; } catch (e) { display = ""; }
    const ok = location.origin === ${originLit} &&
      (!${strict} || (document.visibilityState === 'visible' && document.hasFocus())) &&
      !!menus && menus.classList.contains('hidden') &&
      menus.getAttribute('data-menu-type') === 'lobby' &&
      display === 'none' &&
      !!document.body && !document.body.classList.contains('room_spectating') &&
      t === ${roomHashLit};
    return ok ? "ready" : "waiting";
  })()`
}

async function clickOnceVisible(
  cdp: AutoJoinCdp,
  expected: string,
  originLit: string,
  selector: string,
  deadline: number,
): Promise<void> {
  const expression = clickExpression(originLit, selector)
  for (;;) {
    const value = await evaluateString(cdp, expected, expression, deadline)
    if (value === 'clicked') return
    if (performance.now() >= deadline) {
      throw new Error(`timed out waiting for ${selector}`)
    }
    if (value !== 'missing' && value !== 'hidden' && value !== 'waiting') {
      throw new Error(`unsupported screen waiting for ${selector}`)
    }
    await sleep(Math.min(JOIN_POLL_MS, Math.max(0, deadline - performance.now())))
  }
}

async function waitFor(
  cdp: AutoJoinCdp,
  expected: string,
  expression: string,
  readyValue: string,
  deadline: number,
  phase: string,
): Promise<void> {
  for (;;) {
    const value = await evaluateString(cdp, expected, expression)
    if (value === readyValue) return
    if (value === 'other' || value === 'lobby-other' || value === 'active-other') {
      throw new Error('already in a different room')
    }
    if (performance.now() >= deadline) {
      throw new Error(`timed out waiting for ${phase}`)
    }
    if (
      value !== 'waiting' &&
      value !== 'missing' &&
      value !== 'hidden' &&
      value !== 'unknown' &&
      value !== 'entry' &&
      value !== 'home' &&
      value !== 'multi' &&
      value !== 'lobby-unknown' &&
      value !== 'lobby-same' &&
      value !== 'active-same'
    ) {
      throw new Error(`unsupported screen waiting for ${phase}`)
    }
    await sleep(Math.min(JOIN_POLL_MS, Math.max(0, deadline - performance.now())))
  }
}

/**
 * Join a local room via CDP without leaving rooms, navigating, or registering
 * accounts. Never logs the room id. Fails closed on foreign origins and
 * unrecognized screens.
 */
export async function autoJoinRoom(cdp: AutoJoinCdp, options: AutoJoinOptions): Promise<void> {
  validateAutoJoinOptions(options)
  if (!cdp || typeof cdp.send !== 'function') throw new TypeError('invalid cdp connection')
  const expected = expectedOrigin(options.serverPort)
  const originLit = JSON.stringify(expected)
  // Only the validated uppercase room id is ever interpolated, via JSON.
  const roomHashLit = JSON.stringify(`#${options.joinRoom}`)
  const deadline = performance.now() + options.joinWaitMs

  const failIfExpired = (): void => {
    if (performance.now() >= deadline) throw new Error('timed out waiting for room join')
  }

  // Gate every dangerous action on the exact loopback origin, then mark the
  // page focused (the mock flips focus on bringToFront).
  await assertOrigin(cdp, expected)
  await bringToFrontChecked(cdp, expected, deadline)

  // Probe once so an already-joined or foreign room never triggers clicks.
  const initial = await evaluateString(cdp, expected, stateExpression(originLit, roomHashLit))
  if (initial === 'lobby-other' || initial === 'active-other') {
    throw new Error('already in a different room')
  }
  const inLobbySame = initial === 'lobby-same'
  const inActiveSame = initial === 'active-same'
  const inMulti = initial === 'multi'
  const inHome = initial === 'home'

  if (!inLobbySame && !inActiveSame) {
    if (!inHome && !inMulti) {
      if (initial !== 'entry') throw new Error('unsupported initial screen')
      await clickOnceVisible(cdp, expected, originLit, KNOWN_ENTRY_SELECTOR, deadline)
      failIfExpired()
      await waitFor(
        cdp,
        expected,
        stateExpression(originLit, roomHashLit),
        'home',
        deadline,
        'home menu',
      )
      failIfExpired()
    }
    const afterEntry = inMulti
      ? 'multi'
      : await (async () => {
          // Re-probe cheaply: if already multi/lobby, skip the play click.
          const probe = await evaluateString(cdp, expected, stateExpression(originLit, roomHashLit))
          if (probe === 'lobby-other' || probe === 'active-other') {
            throw new Error('already in a different room')
          }
          return probe
        })()
    if (afterEntry !== 'multi' && afterEntry !== 'lobby-same' && afterEntry !== 'active-same') {
      if (afterEntry !== 'home') throw new Error('unsupported screen before multiplayer')
      await clickOnceVisible(cdp, expected, originLit, KNOWN_MULTI_SELECTOR, deadline)
      failIfExpired()
      await waitFor(
        cdp,
        expected,
        stateExpression(originLit, roomHashLit),
        'multi',
        deadline,
        'multi menu',
      )
      failIfExpired()
    }
    const preJoin = await evaluateString(cdp, expected, stateExpression(originLit, roomHashLit))
    if (preJoin === 'lobby-other' || preJoin === 'active-other') {
      throw new Error('already in a different room')
    }
    if (preJoin !== 'lobby-same' && preJoin !== 'active-same') {
      if (preJoin !== 'multi') throw new Error('unsupported screen before join')
      // Focus the known field, type the validated id, then balanced Enter.
      const focused = await evaluateString(
        cdp,
        expected,
        focusExpression(originLit, KNOWN_JOIN_SELECTOR, true, ''),
        deadline,
      )
      if (focused !== 'focused') {
        throw new Error('timed out waiting for join field')
      }
      if (
        (await evaluateString(
          cdp,
          expected,
          focusExpression(originLit, KNOWN_JOIN_SELECTOR, false, ''),
          deadline,
        )) !== 'focused'
      ) {
        throw new Error('join field lost focus')
      }
      failIfExpired()
      await cdp.send('Input.insertText', { text: options.joinRoom })
      if (
        (await evaluateString(
          cdp,
          expected,
          focusExpression(originLit, KNOWN_JOIN_SELECTOR, false, options.joinRoom),
          deadline,
        )) !== 'focused'
      ) {
        throw new Error('join field changed after input')
      }
      failIfExpired()
      const down = { type: 'keyDown', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
      const up = { type: 'keyUp', key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
      let downFailed = false
      let downError: unknown
      try {
        await cdp.send('Input.dispatchKeyEvent', down)
      } catch (error) {
        downFailed = true
        downError = error
      }
      let upFailed = false
      let upError: unknown
      try {
        await dispatchKeyChecked(cdp, expected, up)
      } catch (error) {
        upFailed = true
        upError = error
        try {
          await dispatchKeyChecked(cdp, expected, up)
        } catch {
          // Best-effort release retry; still stop even on success.
        }
      }
      if (downFailed) throw downError
      if (upFailed) throw upError
      failIfExpired()
      // Exact '#ABCD' lobby match; a different room id stops here.
      for (;;) {
        const value = await evaluateString(cdp, expected, lobbyExpression(originLit, roomHashLit))
        if (value === 'ready') break
        if (value === 'other') throw new Error('already in a different room')
        if (performance.now() >= deadline) throw new Error('timed out waiting for lobby')
        if (value !== 'waiting' && value !== 'missing') {
          throw new Error('unsupported screen waiting for lobby')
        }
        await sleep(Math.min(JOIN_POLL_MS, Math.max(0, deadline - performance.now())))
      }
    }
  } else if (inLobbySame) {
    // Already in the requested lobby: verify it is still exact before driving.
    for (;;) {
      const value = await evaluateString(cdp, expected, lobbyExpression(originLit, roomHashLit))
      if (value === 'ready') break
      if (value === 'other') throw new Error('already in a different room')
      if (performance.now() >= deadline) throw new Error('timed out waiting for lobby')
      if (value !== 'waiting' && value !== 'missing') {
        throw new Error('unsupported screen waiting for lobby')
      }
      await sleep(Math.min(JOIN_POLL_MS, Math.max(0, deadline - performance.now())))
    }
  }

  // Wait for the host-started active custom-game UI using the same heuristic
  // the driver enforces before every keyDown. Spectating, hidden focus loss,
  // or navigation keeps this in "waiting" until the budget expires.
  for (;;) {
    const value = await evaluateString(
      cdp,
      expected,
      activeExpression(originLit, roomHashLit, false),
    )
    if (value === 'ready') break
    if (value === 'other') throw new Error('already in a different room')
    if (performance.now() >= deadline) throw new Error('timed out waiting for active game')
    if (value !== 'waiting' && value !== 'missing') {
      throw new Error('unsupported screen waiting for active game')
    }
    await sleep(Math.min(JOIN_POLL_MS, Math.max(0, deadline - performance.now())))
  }

  await bringToFrontChecked(cdp, expected, deadline)
  failIfExpired()
  if (
    (await evaluateString(
      cdp,
      expected,
      activeExpression(originLit, roomHashLit, true),
      deadline,
    )) !== 'ready'
  ) {
    throw new Error('active game focus verification failed')
  }
  // A response can arrive after its command started inside the wait budget.
  failIfExpired()
}
