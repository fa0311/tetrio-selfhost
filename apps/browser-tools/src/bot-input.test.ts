import { describe, expect, test } from 'bun:test'
import {
  BOT_INPUT_MAX_KEY_EVENTS,
  BOT_INPUT_MAX_PIECE_NUMBER,
  planBotPiece,
  type BotKeyIntent,
} from './bot-input'

const VALID_KEYS = new Map<string, { code: string; vk: number }>([
  ['ArrowLeft|ArrowLeft', { code: 'ArrowLeft', vk: 37 }],
  ['ArrowRight|ArrowRight', { code: 'ArrowRight', vk: 39 }],
  ['ArrowUp|ArrowUp', { code: 'ArrowUp', vk: 38 }],
  [' |Space', { code: 'Space', vk: 32 }],
])

function keyId(intent: BotKeyIntent): string {
  return `${intent.key}|${intent.code}`
}

function pressKind(intent: BotKeyIntent): string {
  return keyId(intent)
}

/** Count logical presses (down/up pairs) for a given key identity. */
function countPresses(plan: readonly BotKeyIntent[], key: string, code: string): number {
  let downs = 0
  for (const e of plan) {
    if (e.type === 'keyDown' && e.key === key && e.code === code) downs += 1
  }
  return downs
}

describe('bot-input shape', () => {
  test('every event carries exactly the CDP key fields with guideline mapping', () => {
    for (let piece = 0; piece < 50; piece += 1) {
      const plan = planBotPiece(12345, piece)
      expect(plan.length).toBeGreaterThan(0)
      for (const e of plan) {
        expect(['keyDown', 'keyUp']).toContain(e.type)
        expect(Object.keys(e).sort()).toEqual(['code', 'key', 'type', 'windowsVirtualKeyCode'])
        const mapping = VALID_KEYS.get(keyId(e))
        expect(mapping).toBeDefined()
        expect(e.windowsVirtualKeyCode).toBe(mapping!.vk)
        expect(typeof e.key).toBe('string')
        expect(typeof e.code).toBe('string')
      }
    }
  })

  test('guideline spot values: arrows and hard drop', () => {
    // Sweep until each physical key has been observed at least once.
    const seen = new Set<string>()
    for (let piece = 0; piece < 2000 && seen.size < 4; piece += 1) {
      for (const e of planBotPiece(999, piece)) seen.add(pressKind(e))
    }
    expect(seen.has('ArrowLeft|ArrowLeft')).toBe(true)
    expect(seen.has('ArrowRight|ArrowRight')).toBe(true)
    expect(seen.has('ArrowUp|ArrowUp')).toBe(true)
    expect(seen.has(' |Space')).toBe(true)
  })
})

describe('bot-input balanced presses (never holds a key)', () => {
  test('thousands of candidates: strict down/up alternation, ends released', () => {
    const seeds = [0, 1, 7, 12345, 0xdeadbeef, 0xffffffff]
    let checked = 0
    for (const seed of seeds) {
      for (let piece = 0; piece < 800; piece += 1) {
        const plan = planBotPiece(seed, piece)
        expect(plan.length % 2).toBe(0)
        const downs = plan.filter((e) => e.type === 'keyDown').length
        const ups = plan.filter((e) => e.type === 'keyUp').length
        expect(downs).toBe(ups)
        for (let i = 0; i < plan.length; i += 2) {
          expect(plan[i]!.type).toBe('keyDown')
          expect(plan[i + 1]!.type).toBe('keyUp')
          // Paired: same physical key, never held across events.
          expect(plan[i + 1]!.key).toBe(plan[i]!.key)
          expect(plan[i + 1]!.code).toBe(plan[i]!.code)
          expect(plan[i + 1]!.windowsVirtualKeyCode).toBe(plan[i]!.windowsVirtualKeyCode)
        }
        checked += 1
      }
    }
    expect(checked).toBe(seeds.length * 800) // 4800 candidates
  })
})

describe('bot-input order and counts', () => {
  test('thousands of candidates: move -> rotate -> exactly one trailing hard drop', () => {
    const seeds = [0, 42, 123456789, 0xffffffff]
    let checked = 0
    for (const seed of seeds) {
      for (let piece = 0; piece < 1000; piece += 1) {
        const plan = planBotPiece(seed, piece)
        // Bounded and non-empty (at minimum the hard drop pair).
        expect(plan.length).toBeGreaterThanOrEqual(2)
        expect(plan.length).toBeLessThanOrEqual(BOT_INPUT_MAX_KEY_EVENTS)
        expect(plan.length).toBeLessThanOrEqual(12)

        // Exactly one hard-drop press: the final pair.
        expect(countPresses(plan, ' ', 'Space')).toBe(1)
        const last = plan.slice(-2)
        expect(last[0]).toMatchObject({ type: 'keyDown', key: ' ', code: 'Space' })
        expect(last[1]).toMatchObject({ type: 'keyUp', key: ' ', code: 'Space' })

        // Lateral / rotate budgets.
        const lefts = countPresses(plan, 'ArrowLeft', 'ArrowLeft')
        const rights = countPresses(plan, 'ArrowRight', 'ArrowRight')
        const rotates = countPresses(plan, 'ArrowUp', 'ArrowUp')
        expect(lefts + rights).toBeLessThanOrEqual(3)
        expect(rotates).toBeLessThanOrEqual(2)
        // Single direction only: never both left and right in one piece.
        expect(lefts === 0 || rights === 0).toBe(true)

        // Phase order: lateral presses, then rotates, then the drop.
        const kinds: string[] = []
        for (let i = 0; i < plan.length; i += 2) kinds.push(pressKind(plan[i]!))
        const firstRotate = kinds.findIndex((k) => k === 'ArrowUp|ArrowUp')
        const firstDrop = kinds.findIndex((k) => k === ' |Space')
        const lastMove = Math.max(
          kinds.lastIndexOf('ArrowLeft|ArrowLeft'),
          kinds.lastIndexOf('ArrowRight|ArrowRight'),
        )
        if (firstRotate >= 0) expect(lastMove).toBeLessThan(firstRotate)
        expect(Math.max(lastMove, firstRotate)).toBeLessThan(firstDrop)
        expect(firstDrop).toBe(kinds.length - 1)
        checked += 1
      }
    }
    expect(checked).toBe(4000)
  })

  test('all actions are exercised across the sweep (balanced coverage)', () => {
    const moveCounts = new Set<number>()
    const rotateCounts = new Set<number>()
    const directions = new Set<string>()
    const lengths = new Set<number>()
    for (let piece = 0; piece < 3000; piece += 1) {
      const plan = planBotPiece(20240501, piece)
      const lefts = countPresses(plan, 'ArrowLeft', 'ArrowLeft')
      const rights = countPresses(plan, 'ArrowRight', 'ArrowRight')
      moveCounts.add(lefts + rights)
      rotateCounts.add(countPresses(plan, 'ArrowUp', 'ArrowUp'))
      if (lefts > 0) directions.add('left')
      if (rights > 0) directions.add('right')
      lengths.add(plan.length)
    }
    expect([...moveCounts].sort()).toEqual([0, 1, 2, 3])
    expect([...rotateCounts].sort()).toEqual([0, 1, 2])
    expect([...directions].sort()).toEqual(['left', 'right'])
    expect(lengths.size).toBeGreaterThan(3)
  })
})

describe('bot-input determinism and immutability', () => {
  test('seed reproducible: same inputs give deeply equal plans', () => {
    for (const [seed, piece] of [
      [0, 0],
      [1, 0],
      [0xffffffff, 1_000_000],
      [12345, 999],
      [0xdeadbeef, 777],
    ] as const) {
      expect(planBotPiece(seed, piece)).toEqual(planBotPiece(seed, piece))
    }
  })

  test('different seeds/pieces vary the plan', () => {
    const base = JSON.stringify(planBotPiece(1, 0))
    let differed = 0
    for (let piece = 1; piece < 200; piece += 1) {
      if (JSON.stringify(planBotPiece(1, piece)) !== base) differed += 1
    }
    expect(differed).toBeGreaterThan(0)
  })

  test('output is frozen and detached: no shared or mutable state', () => {
    const first = planBotPiece(7, 3)
    const second = planBotPiece(7, 3)
    expect(first).toEqual(second)
    expect(first).not.toBe(second)
    expect(Object.isFrozen(first)).toBe(true)
    for (const e of first) expect(Object.isFrozen(e)).toBe(true)
    for (let i = 0; i < first.length; i += 1) {
      expect(first[i]).not.toBe(second[i])
    }
    // Mutating a shallow copy must not affect fresh plans.
    const copy = [...first] as BotKeyIntent[]
    copy.pop()
    expect(planBotPiece(7, 3)).toEqual(second)
    expect(planBotPiece(7, 3).length).toBe(first.length)
  })
})

describe('bot-input validation', () => {
  test('accepts domain boundaries', () => {
    expect(() => planBotPiece(0, 0)).not.toThrow()
    expect(() => planBotPiece(0xffffffff, 0)).not.toThrow()
    expect(() => planBotPiece(0, BOT_INPUT_MAX_PIECE_NUMBER)).not.toThrow()
    expect(() => planBotPiece(0xffffffff, BOT_INPUT_MAX_PIECE_NUMBER)).not.toThrow()
  })

  test('rejects invalid seeds', () => {
    for (const seed of [-1, 1.5, NaN, Infinity, -Infinity, 0x1_0000_0000, 4294967296]) {
      expect(() => planBotPiece(seed, 0)).toThrow()
    }
    for (const seed of ['1', null, undefined, {}, []] as unknown as number[]) {
      expect(() => planBotPiece(seed, 0)).toThrow()
    }
  })

  test('rejects invalid piece numbers', () => {
    for (const piece of [
      -1,
      1.5,
      NaN,
      Infinity,
      -Infinity,
      BOT_INPUT_MAX_PIECE_NUMBER + 1,
      1_000_001,
      Number.MAX_SAFE_INTEGER + 1,
    ]) {
      expect(() => planBotPiece(1, piece)).toThrow()
    }
    for (const piece of ['0', null, undefined, {}, []] as unknown as number[]) {
      expect(() => planBotPiece(1, piece)).toThrow()
    }
  })
})

describe('bot-input source constraints and honesty', () => {
  test('source is dependency-free: no imports or host effects', async () => {
    const text = await Bun.file(new URL('./bot-input.ts', import.meta.url)).text()
    expect(text).not.toMatch(/^\s*import\s/m)
    expect(text).not.toMatch(/require\s*\(/)
    expect(text).not.toMatch(/Math\.random/)
    expect(text).not.toMatch(/crypto/)
    expect(text).not.toMatch(/Date\./)
    expect(text).not.toMatch(/process\./)
    expect(text).not.toMatch(/fetch\s*\(/)
    expect(text).not.toMatch(/XMLHttpRequest/)
  })

  test('source reports naive limits: no board visibility, no play claim until browser verification', async () => {
    const text = await Bun.file(new URL('./bot-input.ts', import.meta.url)).text()
    expect(text).toMatch(/no board visibility/i)
    expect(text).toMatch(/browser verification/i)
  })
})
