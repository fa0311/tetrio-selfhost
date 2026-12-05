/**
 * bot-input.ts — modest local offline bot input planner.
 *
 * This module is NOT a full engine and NOT a game policy. It is a pure,
 * deterministic, bounded finite-state generator that plans legitimate browser
 * keyboard actions for a single piece: optional lateral movement, optional
 * rotation, then exactly one hard drop.
 *
 * Determinism: output depends only on `(seed, pieceNumber)` via integer
 * mixing. No randomness, no clock, no `process`, no network, and no real game
 * simulation are used anywhere in this file.
 *
 * Explicitly naive: this planner has no board visibility and performs no SRS
 * reachability checking. Plans can stack out and lose. This module makes no
 * claim of playable lines or skill until browser verification against a real
 * browser.
 *
 * Finite-state shape: MOVE (0..3 lateral taps) -> ROTATE (0..2 taps) ->
 * DROP (exactly one hard drop) -> DONE. Each logical tap emits a balanced
 * `keyDown`/`keyUp` pair, so a key is never held across events. The worst
 * case is (3 + 2 + 1) presses = 6 events + 4 events + 2 events = 12 events.
 *
 * Key mapping follows guideline TETR.IO browser handling:
 * - ArrowLeft:  key "ArrowLeft", code "ArrowLeft", windowsVirtualKeyCode 37
 * - ArrowRight: key "ArrowRight", code "ArrowRight", windowsVirtualKeyCode 39
 * - ArrowUp (rotate clockwise): key "ArrowUp", code "ArrowUp", windowsVirtualKeyCode 38
 * - Space (hard drop): key " ", code "Space", windowsVirtualKeyCode 32
 */

/** CDP `Input.dispatchKeyEvent` event type used by this planner. */
export type BotKeyEventType = 'keyDown' | 'keyUp'

/** One immutable CDP keyboard intent. */
export interface BotKeyIntent {
  readonly type: BotKeyEventType
  readonly key: string
  readonly code: string
  readonly windowsVirtualKeyCode: number
}

/** Largest accepted piece index (inclusive). */
export const BOT_INPUT_MAX_PIECE_NUMBER = 1_000_000

/** Hard upper bound on key events returned for one piece. */
export const BOT_INPUT_MAX_KEY_EVENTS = 12

/** Largest lateral tap count (0..3). */
export const BOT_INPUT_MAX_MOVE_STEPS = 3

/** Largest rotation tap count (0..2). */
export const BOT_INPUT_MAX_ROTATES = 2

const KEY_LEFT = {
  key: 'ArrowLeft',
  code: 'ArrowLeft',
  windowsVirtualKeyCode: 37,
} as const

const KEY_RIGHT = {
  key: 'ArrowRight',
  code: 'ArrowRight',
  windowsVirtualKeyCode: 39,
} as const

const KEY_ROTATE = {
  key: 'ArrowUp',
  code: 'ArrowUp',
  windowsVirtualKeyCode: 38,
} as const

const KEY_DROP = {
  key: ' ',
  code: 'Space',
  windowsVirtualKeyCode: 32,
} as const

type KeyDef = {
  readonly key: string
  readonly code: string
  readonly windowsVirtualKeyCode: number
}

function assertValidSeed(seed: number): asserts seed is number {
  if (typeof seed !== 'number' || !Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) {
    throw new RangeError(`seed must be a uint32 integer, got ${String(seed)}`)
  }
}

function assertValidPieceNumber(pieceNumber: number): asserts pieceNumber is number {
  if (
    typeof pieceNumber !== 'number' ||
    !Number.isSafeInteger(pieceNumber) ||
    pieceNumber < 0 ||
    pieceNumber > BOT_INPUT_MAX_PIECE_NUMBER
  ) {
    throw new RangeError(
      `pieceNumber must be a safe integer in 0..${BOT_INPUT_MAX_PIECE_NUMBER}, got ${String(pieceNumber)}`,
    )
  }
}

/**
 * Pure uint32 mixer for (seed, pieceNumber). Integer `Math.imul` arithmetic
 * only; no randomness. Distinct piece numbers avalanche into distinct hashes.
 */
function mixSeed(seed: number, pieceNumber: number): number {
  let h: number =
    (seed ^ Math.imul((pieceNumber | 0) + 1, 0x9e3779b1) ^ Math.imul(pieceNumber, 0x85ebca6b)) >>> 0
  h = Math.imul(h ^ (h >>> 16), 0x21f0aaad)
  h = Math.imul(h ^ (h >>> 15), 0x735a2d97)
  h ^= h >>> 15
  return h >>> 0
}

function pushPress(out: BotKeyIntent[], def: KeyDef): void {
  const down: BotKeyIntent = Object.freeze({
    type: 'keyDown',
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.windowsVirtualKeyCode,
  })
  const up: BotKeyIntent = Object.freeze({
    type: 'keyUp',
    key: def.key,
    code: def.code,
    windowsVirtualKeyCode: def.windowsVirtualKeyCode,
  })
  out.push(down, up)
}

/**
 * Plan the keyboard intents for one piece.
 *
 * Pure, deterministic, and total over the validated domain: the same
 * `(seed, pieceNumber)` always yields a deeply equal plan. The returned array
 * and every intent object are frozen; each call allocates detached objects so
 * callers can never alias or mutate planner state.
 *
 * Finite-state emission order: all lateral moves, then all rotates, then the
 * single hard drop. A key is never held: every `keyDown` is immediately
 * followed by its matching `keyUp`.
 *
 * @param seed initial seed as uint32.
 * @param pieceNumber nonnegative safe integer up to 1e6.
 */
export function planBotPiece(seed: number, pieceNumber: number): readonly BotKeyIntent[] {
  assertValidSeed(seed)
  assertValidPieceNumber(pieceNumber)

  const h = mixSeed(seed >>> 0, pieceNumber)
  const moveSteps = h % (BOT_INPUT_MAX_MOVE_STEPS + 1)
  const moveRight = ((h >>> 2) & 1) === 1
  const rotates = ((h >>> 3) % (BOT_INPUT_MAX_ROTATES + 1)) as 0 | 1 | 2

  const moveKey: KeyDef = moveRight ? KEY_RIGHT : KEY_LEFT

  const out: BotKeyIntent[] = []
  // Bounded finite-state generator: move -> rotate -> drop -> done.
  let state: 'move' | 'rotate' | 'drop' | 'done' = 'move'
  let movesLeft = moveSteps
  let rotatesLeft = rotates
  while (state !== 'done') {
    if (state === 'move') {
      if (movesLeft > 0) {
        pushPress(out, moveKey)
        movesLeft -= 1
      } else {
        state = 'rotate'
      }
    } else if (state === 'rotate') {
      if (rotatesLeft > 0) {
        pushPress(out, KEY_ROTATE)
        rotatesLeft -= 1
      } else {
        state = 'drop'
      }
    } else {
      pushPress(out, KEY_DROP)
      state = 'done'
    }
  }

  return Object.freeze(out)
}
