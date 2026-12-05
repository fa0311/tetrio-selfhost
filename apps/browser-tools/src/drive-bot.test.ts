import { describe, expect, test } from 'bun:test'
import { parseBotArgs, runBot } from '../../../examples/drive-bot'
import { planBotPiece } from './bot-input'
import type { ServerWebSocket } from 'bun'

type Request = { id: number; method: string; params: Record<string, unknown> }
const base = { targetId: 'ABC', serverPort: 43893, cycles: 1, intervalMs: 250, seed: 1 }

async function mock(
  run: (port: number, requests: Request[]) => Promise<void>,
  reply: (request: Request, requests: Request[]) => unknown = () => ({
    result: { type: 'string', value: 'http://127.0.0.1:43893' },
  }),
) {
  const requests: Request[] = []
  let peer: ServerWebSocket<unknown> | undefined
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, server) {
      return server.upgrade(req) ? undefined : new Response('upgrade required', { status: 426 })
    },
    websocket: {
      open(ws) {
        peer = ws
      },
      message(ws, message) {
        const request = JSON.parse(String(message)) as Request
        requests.push(request)
        const result = reply(request, requests)
        if (result !== undefined) ws.send(JSON.stringify({ id: request.id, ...(result as object) }))
      },
    },
  })
  try {
    if (!server.port) throw new Error('server failed to bind')
    await run(server.port, requests)
  } finally {
    peer?.close()
    server.stop(true)
  }
}

describe('local keyboard bot', () => {
  test('sends deterministic balanced pairs, checking origin immediately before each down', async () => {
    await mock(
      async (debugPort, requests) => {
        await runBot({ ...base, debugPort })
        const expected = planBotPiece(1, 0).flatMap((event) =>
          event.type === 'keyDown'
            ? [
                {
                  method: 'Runtime.evaluate',
                  params: { expression: 'location.origin', returnByValue: true },
                },
                { method: 'Input.dispatchKeyEvent', params: { ...event } },
              ]
            : [{ method: 'Input.dispatchKeyEvent', params: { ...event } }],
        )
        expect(requests.map(({ method, params }) => ({ method, params }))).toEqual(expected)
      },
      (r) => ({
        result:
          r.method === 'Runtime.evaluate'
            ? { result: { type: 'string', value: 'http://127.0.0.1:43893' } }
            : {},
      }),
    )
  })

  test('rejects a wrong origin and malformed or exceptional evaluations before input', async () => {
    for (const result of [
      { result: { type: 'string', value: 'https://example.com' } },
      {},
      { result: { type: 'number', value: 'http://127.0.0.1:43893' } },
      { result: { type: 'string', value: 'http://127.0.0.1:43893' }, exceptionDetails: {} },
    ]) {
      await mock(
        async (debugPort, requests) => {
          await expect(runBot({ ...base, debugPort })).rejects.toThrow()
          expect(requests.map((r) => r.method)).toEqual(['Runtime.evaluate'])
        },
        () => ({ result }),
      )
    }
  })

  test('navigation after first pair stops all future input', async () => {
    let checks = 0
    await mock(
      async (debugPort, requests) => {
        await expect(runBot({ ...base, debugPort })).rejects.toThrow('origin')
        expect(requests.map((r) => r.method)).toEqual([
          'Runtime.evaluate',
          'Input.dispatchKeyEvent',
          'Input.dispatchKeyEvent',
          'Runtime.evaluate',
        ])
        expect(requests[1]?.params.type).toBe('keyDown')
        expect(requests[2]?.params.type).toBe('keyUp')
      },
      (r) => ({
        result:
          r.method === 'Runtime.evaluate'
            ? {
                result: {
                  type: 'string',
                  value: ++checks === 1 ? 'http://127.0.0.1:43893' : 'https://example.com',
                },
              }
            : {},
      }),
    )
  })

  test('attempts keyUp after a failed keyDown and aborts', async () => {
    await mock(
      async (debugPort, requests) => {
        await expect(runBot({ ...base, debugPort })).rejects.toThrow()
        expect(requests.map((r) => r.params.type ?? r.method)).toEqual([
          'Runtime.evaluate',
          'keyDown',
          'keyUp',
        ])
      },
      (r) =>
        r.params.type === 'keyDown'
          ? { error: { message: 'failed' } }
          : {
              result:
                r.method === 'Runtime.evaluate'
                  ? { result: { type: 'string', value: 'http://127.0.0.1:43893' } }
                  : {},
            },
    )
  })

  test('preserves the keyDown error if the release also fails', async () => {
    await mock(
      async (debugPort, requests) => {
        await expect(runBot({ ...base, debugPort })).rejects.toThrow('down failed')
        expect(requests.map((request) => request.params.type ?? request.method)).toEqual([
          'Runtime.evaluate',
          'keyDown',
          'keyUp',
          'keyUp',
        ])
      },
      (request) =>
        request.method === 'Runtime.evaluate'
          ? { result: { result: { type: 'string', value: 'http://127.0.0.1:43893' } } }
          : {
              error: {
                message: request.params.type === 'keyDown' ? 'down failed' : 'release failed',
              },
            },
    )
  })

  test('retries a failed key release once and then stops', async () => {
    let releases = 0
    await mock(
      async (debugPort, requests) => {
        await expect(runBot({ ...base, debugPort })).rejects.toThrow('release failed')
        expect(requests.map((request) => request.params.type ?? request.method)).toEqual([
          'Runtime.evaluate',
          'keyDown',
          'keyUp',
          'keyUp',
        ])
      },
      (request) => {
        if (request.params.type === 'keyUp' && ++releases === 1)
          return { error: { message: 'release failed' } }
        return {
          result:
            request.method === 'Runtime.evaluate'
              ? { result: { type: 'string', value: 'http://127.0.0.1:43893' } }
              : {},
        }
      },
    )
  })

  test('custom-game expression evaluates synchronous DOM conditions and gates every pair', async () => {
    type State = {
      origin: string
      visibility: string
      focus: boolean
      hidden: boolean
      menuType: string
      display: string
      spectating: boolean
      missing?: boolean
    }
    const good: State = {
      origin: 'http://127.0.0.1:43893',
      visibility: 'visible',
      focus: true,
      hidden: true,
      menuType: 'lobby',
      display: 'none',
      spectating: false,
    }
    const variants: Array<Partial<State>> = [
      {},
      { origin: 'https://example.com' },
      { visibility: 'hidden' },
      { focus: false },
      { hidden: false },
      { menuType: 'result' },
      { menuType: 'victory' },
      { display: 'block' },
      { spectating: true },
      { missing: true },
    ]
    for (const patch of variants) {
      const state = { ...good, ...patch }
      await mock(
        async (debugPort, requests) => {
          const run = runBot({ ...base, debugPort, requireCustomGame: true })
          if (Object.keys(patch).length) {
            await expect(run).rejects.toThrow('custom game')
            expect(requests.map((r) => r.method)).toEqual(['Runtime.evaluate', 'Runtime.evaluate'])
          } else {
            await run
            const events = planBotPiece(1, 0)
            expect(requests.length).toBe(events.length * 2)
            for (let i = 0; i < requests.length; i += 4) {
              expect(requests.slice(i, i + 4).map((r) => r.params.type ?? r.method)).toEqual([
                'Runtime.evaluate',
                'Runtime.evaluate',
                'keyDown',
                'keyUp',
              ])
            }
          }
        },
        (request) => {
          if (request.method !== 'Runtime.evaluate') return { result: {} }
          if (request.params.expression === 'location.origin')
            return { result: { result: { type: 'string', value: good.origin } } }
          const menus = {
            isMenus: true,
            classList: { contains: () => state.hidden },
            getAttribute: () => state.menuType,
          }
          // Real observed closed #dialogs: rendered container with hidden
          // class, zero children, opacity '0' and pointerEvents 'none'.
          const dialogs = {
            isDialogs: true,
            classList: { contains: (c: string) => c === 'hidden' },
            children: [],
            getClientRects: () => [{}],
          }
          const document = {
            visibilityState: state.visibility,
            hasFocus: () => state.focus,
            querySelector: (selector: string) => {
              if (selector === '#dialogs') return dialogs
              if (selector === '#menus') return state.missing ? null : menus
              return state.missing ? null : menus
            },
            body: { classList: { contains: () => state.spectating } },
          }
          const evaluate = new Function(
            'location',
            'document',
            'getComputedStyle',
            `return ${request.params.expression}`,
          )
          const getComputedStyle = (el: unknown) => {
            if ((el as Record<string, unknown>)?.isDialogs)
              return {
                display: 'block',
                visibility: 'visible',
                opacity: '0',
                pointerEvents: 'none',
              }
            return { display: state.display, visibility: 'visible' }
          }
          const value = evaluate({ origin: state.origin }, document, getComputedStyle)
          // A rejected dialog guard returns the non-boolean "dialog" string,
          // which must fail the strict boolean-true custom-game check.
          if (typeof value === 'string') return { result: { result: { type: 'string', value } } }
          return { result: { result: { type: 'boolean', value } } }
        },
      )
    }
  })

  test('custom-game invalid responses and later state change fail closed', async () => {
    for (const bad of [
      {},
      { result: { type: 'boolean' } },
      { result: { type: 'string', value: true } },
      { result: { type: 'boolean', value: true }, exceptionDetails: {} },
      { result: { type: 'boolean', value: false } },
    ]) {
      let count = 0
      await mock(
        async (debugPort, requests) => {
          await expect(runBot({ ...base, debugPort, requireCustomGame: true })).rejects.toThrow()
          expect(requests.map((r) => r.params.type ?? r.method)).toEqual([
            'Runtime.evaluate',
            'Runtime.evaluate',
            'keyDown',
            'keyUp',
            'Runtime.evaluate',
            'Runtime.evaluate',
          ])
        },
        (request) => {
          if (request.method !== 'Runtime.evaluate') return { result: {} }
          if (request.params.expression === 'location.origin')
            return { result: { result: { type: 'string', value: 'http://127.0.0.1:43893' } } }
          return { result: ++count === 1 ? { result: { type: 'boolean', value: true } } : bad }
        },
      )
    }
  })

  test('custom-game dialog guard allows closed shapes and rejects open/missing before keydown', async () => {
    type DialogKind =
      | 'closed-rendered'
      | 'non-rendered'
      | 'hidden-parent-child'
      | 'missing'
      | 'open'
      | 'child'
      | 'interactive'
      | 'uninspectable'
    const cases: Array<{ dialog: DialogKind; shouldPass: boolean }> = [
      // Real observed closed state: rendered hidden empty transparent inert.
      { dialog: 'closed-rendered', shouldPass: true },
      // A non-rendered container is allowed, matching the prior join guard.
      { dialog: 'non-rendered', shouldPass: true },
      // A descendant can override a hidden parent's visibility.
      { dialog: 'hidden-parent-child', shouldPass: false },
      { dialog: 'missing', shouldPass: false },
      { dialog: 'open', shouldPass: false },
      { dialog: 'child', shouldPass: false },
      { dialog: 'interactive', shouldPass: false },
      { dialog: 'uninspectable', shouldPass: false },
    ]
    for (const { dialog, shouldPass } of cases) {
      await mock(
        async (debugPort, requests) => {
          const run = runBot({ ...base, debugPort, requireCustomGame: true })
          if (!shouldPass) {
            await expect(run).rejects.toThrow('custom game')
            // Fail-closed before input: origin + custom-game checks only.
            expect(requests.map((r) => r.method)).toEqual(['Runtime.evaluate', 'Runtime.evaluate'])
            expect(requests.some((r) => r.method === 'Input.dispatchKeyEvent')).toBe(false)
          } else {
            await run
            const events = planBotPiece(1, 0)
            expect(requests.length).toBe(events.length * 2)
            for (let i = 0; i < requests.length; i += 4) {
              expect(requests.slice(i, i + 4).map((r) => r.params.type ?? r.method)).toEqual([
                'Runtime.evaluate',
                'Runtime.evaluate',
                'keyDown',
                'keyUp',
              ])
            }
          }
        },
        (request) => {
          if (request.method !== 'Runtime.evaluate') return { result: {} }
          if (request.params.expression === 'location.origin')
            return { result: { result: { type: 'string', value: 'http://127.0.0.1:43893' } } }
          const menus = {
            isMenus: true,
            classList: { contains: () => true },
            getAttribute: () => 'lobby',
          }
          const makeDialogs = () => {
            if (dialog === 'missing') return null
            if (dialog === 'non-rendered')
              return {
                isDialogs: true,
                classList: { contains: () => false },
                children: [],
                getClientRects: () => [],
              }
            if (dialog === 'hidden-parent-child')
              return {
                isDialogs: true,
                classList: { contains: () => true },
                children: [{}],
                getClientRects: () => [],
              }
            if (dialog === 'open')
              return {
                isDialogs: true,
                classList: { contains: () => false },
                children: [{}],
                getClientRects: () => [{}],
              }
            if (dialog === 'child')
              return {
                isDialogs: true,
                classList: { contains: (c: string) => c === 'hidden' },
                children: [{}],
                getClientRects: () => [{}],
              }
            if (dialog === 'interactive')
              return {
                isDialogs: true,
                classList: { contains: (c: string) => c === 'hidden' },
                children: [],
                getClientRects: () => [{}],
              }
            // closed-rendered and uninspectable share the rendered closed
            // shape; uninspectable throws from getComputedStyle below.
            return {
              isDialogs: true,
              classList: { contains: (c: string) => c === 'hidden' },
              children: [],
              getClientRects: () => [{}],
            }
          }
          const document = {
            visibilityState: 'visible',
            hasFocus: () => true,
            querySelector: (selector: string) => {
              if (selector === '#dialogs') return makeDialogs()
              if (selector === '#menus') return menus
              return null
            },
            body: { classList: { contains: () => false } },
          }
          const getComputedStyle = (el: unknown) => {
            if ((el as Record<string, unknown>)?.isDialogs) {
              if (dialog === 'uninspectable') throw new Error('uninspectable')
              if (dialog === 'non-rendered') return { display: 'block', visibility: 'visible' }
              if (dialog === 'hidden-parent-child')
                return { display: 'block', visibility: 'hidden' }
              if (dialog === 'open')
                return {
                  display: 'block',
                  visibility: 'visible',
                  opacity: '1',
                  pointerEvents: 'auto',
                }
              if (dialog === 'child')
                return {
                  display: 'block',
                  visibility: 'visible',
                  opacity: '0',
                  pointerEvents: 'none',
                }
              if (dialog === 'interactive')
                return {
                  display: 'block',
                  visibility: 'visible',
                  opacity: '0',
                  pointerEvents: 'auto',
                }
              // closed-rendered: empty transparent pointer-inert rendered.
              return {
                display: 'block',
                visibility: 'visible',
                opacity: '0',
                pointerEvents: 'none',
              }
            }
            return { display: 'none', visibility: 'visible' }
          }
          const evaluate = new Function(
            'location',
            'document',
            'getComputedStyle',
            `return ${request.params.expression}`,
          )
          let value: unknown
          try {
            value = evaluate({ origin: 'http://127.0.0.1:43893' }, document, getComputedStyle)
          } catch {
            return { result: { exceptionDetails: {} } }
          }
          if (typeof value === 'string') return { result: { result: { type: 'string', value } } }
          return { result: { result: { type: 'boolean', value } } }
        },
      )
    }
  })

  test('dialog appearing between key pairs stops further keys', async () => {
    let customEvals = 0
    await mock(
      async (debugPort, requests) => {
        await expect(runBot({ ...base, debugPort, requireCustomGame: true })).rejects.toThrow(
          'custom game',
        )
        const keys = requests.filter((r) => r.method === 'Input.dispatchKeyEvent')
        // Exactly the first balanced pair was emitted before the modal opened.
        expect(keys.map((r) => r.params.type)).toEqual(['keyDown', 'keyUp'])
        // No second keyDown after the dialog opened.
        expect(requests.map((r) => r.params.type ?? r.method)).toEqual([
          'Runtime.evaluate',
          'Runtime.evaluate',
          'keyDown',
          'keyUp',
          'Runtime.evaluate',
          'Runtime.evaluate',
        ])
      },
      (request) => {
        if (request.method !== 'Runtime.evaluate') return { result: {} }
        if (request.params.expression === 'location.origin')
          return { result: { result: { type: 'string', value: 'http://127.0.0.1:43893' } } }
        customEvals += 1
        const open = customEvals >= 2
        const menus = {
          isMenus: true,
          classList: { contains: () => true },
          getAttribute: () => 'lobby',
        }
        const dialogs = open
          ? {
              isDialogs: true,
              classList: { contains: () => false },
              children: [{}],
              getClientRects: () => [{}],
            }
          : {
              isDialogs: true,
              classList: { contains: (c: string) => c === 'hidden' },
              children: [],
              getClientRects: () => [{}],
            }
        const document = {
          visibilityState: 'visible',
          hasFocus: () => true,
          querySelector: (selector: string) => {
            if (selector === '#dialogs') return dialogs
            if (selector === '#menus') return menus
            return null
          },
          body: { classList: { contains: () => false } },
        }
        const getComputedStyle = (el: unknown) => {
          if ((el as Record<string, unknown>)?.isDialogs) {
            return open
              ? { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' }
              : { display: 'block', visibility: 'visible', opacity: '0', pointerEvents: 'none' }
          }
          return { display: 'none', visibility: 'visible' }
        }
        const evaluate = new Function(
          'location',
          'document',
          'getComputedStyle',
          `return ${request.params.expression}`,
        )
        const value = evaluate({ origin: 'http://127.0.0.1:43893' }, document, getComputedStyle)
        if (typeof value === 'string') return { result: { result: { type: 'string', value } } }
        return { result: { result: { type: 'boolean', value } } }
      },
    )
  })

  test('join-room driving uses the exact shared dialog guard', async () => {
    const { dialogGuardExpression } = await import('./bot-autojoin')
    const guard = dialogGuardExpression()
    expect(typeof guard).toBe('string')
    expect(guard).toContain('#dialogs')
    expect(guard).toContain('children.length !== 0')
    expect(guard).toContain('pointerEvents')
    // Purity: same value on repeated calls, no observable side effects.
    expect(dialogGuardExpression()).toBe(guard)
    // --join-room shares the same needCustomGame driving gate. Simulate an
    // already-active room so autojoin completes, then reject driving with an
    // open dialog to prove the guard runs before every game keyDown.
    await mock(
      async (debugPort, requests) => {
        await expect(
          runBot({ ...base, debugPort, joinRoom: 'ABCD', joinWaitMs: 5000 }),
        ).rejects.toThrow('custom game')
        const driving = requests
          .filter((r) => r.method === 'Runtime.evaluate')
          .map((r) => String((r.params as Record<string, unknown>).expression ?? ''))
          .filter(
            (e) =>
              e !== 'location.origin' &&
              e.includes('#dialogs') &&
              e.includes('room_spectating') &&
              !e.includes('"active-same"') &&
              !e.includes('return ok ?'),
          )
        expect(driving.length).toBeGreaterThan(0)
        for (const expr of driving) expect(expr).toContain('#dialogs')
        // Exact shared source, not a copy: the driving expression embeds the
        // exported guard verbatim (first meaningful line).
        const guardLine = "const dialogs = document.querySelector('#dialogs');"
        expect(guard).toContain(guardLine)
        for (const expr of driving) expect(expr).toContain(guardLine)
        // Fail-closed before input for the open dialog.
        expect(requests.some((r) => r.method === 'Input.dispatchKeyEvent')).toBe(false)
      },
      (request) => {
        if (request.method !== 'Runtime.evaluate') return { result: {} }
        const expression = String((request.params as Record<string, unknown>).expression ?? '')
        if (expression === 'location.origin')
          return { result: { result: { type: 'string', value: 'http://127.0.0.1:43893' } } }
        // Autojoin probes: pretend we are already in the requested active room
        // so the driver reaches the shared driving gate.
        if (expression.includes('"active-same"'))
          return { result: { result: { type: 'string', value: 'active-same' } } }
        if (expression.includes('return ok ?'))
          return { result: { result: { type: 'string', value: 'ready' } } }
        // Driving custom-game guard: evaluate for real with an open dialog
        // (rendered, non-empty, interactive) and otherwise-good lobby state.
        const menus = {
          isMenus: true,
          classList: { contains: () => true },
          getAttribute: () => 'lobby',
        }
        const dialogs = {
          isDialogs: true,
          classList: { contains: () => false },
          children: [{}],
          getClientRects: () => [{}],
        }
        const document = {
          visibilityState: 'visible',
          hasFocus: () => true,
          querySelector: (selector: string) => {
            if (selector === '#dialogs') return dialogs
            if (selector === '#menus') return menus
            return null
          },
          body: { classList: { contains: () => false } },
        }
        const getComputedStyle = (el: unknown) => {
          if ((el as Record<string, unknown>)?.isDialogs)
            return {
              display: 'block',
              visibility: 'visible',
              opacity: '1',
              pointerEvents: 'auto',
            }
          return { display: 'none', visibility: 'visible' }
        }
        const evaluate = new Function(
          'location',
          'document',
          'getComputedStyle',
          `return ${expression}`,
        )
        let value: unknown
        try {
          value = evaluate({ origin: 'http://127.0.0.1:43893' }, document, getComputedStyle)
        } catch {
          return { result: { exceptionDetails: {} } }
        }
        if (typeof value === 'string') return { result: { result: { type: 'string', value } } }
        return { result: { result: { type: 'boolean', value } } }
      },
    )
  })

  test('strictly validates CLI and programmatic arguments before connecting', async () => {
    const args = [
      '--debug-port',
      '9222',
      '--target-id',
      'ABC',
      '--server-port',
      '43893',
      '--cycles',
      '1',
      '--interval-ms',
      '250',
      '--seed',
      '1',
    ]
    expect(parseBotArgs(args)).toEqual({ ...base, debugPort: 9222 })
    expect(parseBotArgs(['--require-custom-game', ...args])).toEqual({
      ...base,
      debugPort: 9222,
      requireCustomGame: true,
    })
    expect(parseBotArgs([...args, '--require-custom-game'])).toEqual({
      ...base,
      debugPort: 9222,
      requireCustomGame: true,
    })
    for (const bad of [
      [],
      [...args, '--seed', '1'],
      [...args, '--extra', '1'],
      [...args, '--require-custom-game', '--require-custom-game'],
      [...args, '--require-custom-game', 'true'],
      args.map((x) => (x === 'ABC' ? '--require-custom-game' : x)),
      args.map((x) => (x === '9222' ? '1e3' : x)),
      args.map((x) => (x === 'ABC' ? '../bad' : x)),
      args.map((x) => (x === '250' ? '249' : x)),
      args.map((x) => (x === '43893' ? '65536' : x)),
    ]) {
      expect(() => parseBotArgs(bad)).toThrow()
    }
    for (const patch of [
      { cycles: 0 },
      { cycles: 1001 },
      { seed: -1 },
      { seed: 4294967296 },
      { intervalMs: 10001 },
      { debugPort: 0 },
      { targetId: 'bad/id' },
      { requireCustomGame: 'true' as never },
    ]) {
      await expect(runBot({ ...base, debugPort: 1, ...patch })).rejects.toThrow()
    }
  })
})

describe('local keyboard bot with autojoin', () => {
  test('parses --join-room (case-normalized) and --wait-ms strictly', () => {
    const args = [
      '--debug-port',
      '9222',
      '--target-id',
      'ABC',
      '--server-port',
      '43893',
      '--cycles',
      '1',
      '--interval-ms',
      '250',
      '--seed',
      '1',
    ]
    // Default wait applies only with --join-room; defaults otherwise preserved.
    expect(parseBotArgs(args)).toEqual({ ...base, debugPort: 9222 })
    expect(parseBotArgs([...args, '--join-room', 'abcd'])).toEqual({
      ...base,
      debugPort: 9222,
      joinRoom: 'ABCD',
      joinWaitMs: 60000,
    })
    expect(parseBotArgs([...args, '--join-room', 'ABCD', '--wait-ms', '1000'])).toEqual({
      ...base,
      debugPort: 9222,
      joinRoom: 'ABCD',
      joinWaitMs: 1000,
    })
    for (const bad of [
      [...args, '--join-room', 'ABC'],
      [...args, '--join-room', 'ABCDE'],
      [...args, '--join-room', 'AB12'],
      [...args, '--join-room', 'ABCD', '--wait-ms', '999'],
      [...args, '--join-room', 'ABCD', '--wait-ms', '300001'],
      [...args, '--wait-ms', '2000'],
      [...args, '--join-room', 'ABCD', '--join-room', 'WXYZ'],
      [...args, '--join-room', 'ABCD', '--wait-ms', '2000', '--wait-ms', '3000'],
    ]) {
      expect(() => parseBotArgs(bad)).toThrow()
    }
  })

  test('join flow reaches active lobby then gates every driving keyDown', async () => {
    type State = {
      screen: 'entry' | 'home' | 'multi' | 'lobby'
      roomText: string | null
      hidden: boolean
      display: string
      spectating: boolean
      focused: boolean
      inputFocused: boolean
      inputValue: string
      pending: string | null
      polls: number
    }
    const state: State = {
      screen: 'entry',
      roomText: null,
      hidden: false,
      display: 'block',
      spectating: false,
      focused: false,
      inputFocused: false,
      inputValue: '',
      pending: null,
      polls: 0,
    }
    await mock(
      async (debugPort, requests) => {
        await runBot({
          ...base,
          debugPort,
          joinRoom: 'ABCD',
          joinWaitMs: 5000,
        })
        const evalTexts = requests
          .filter((r) => r.method === 'Runtime.evaluate')
          .map((r) => String((r.params as Record<string, unknown>).expression ?? ''))
        // In-page origin checks plus known selectors and exact room hash.
        expect(evalTexts[0]).toBe('location.origin')
        expect(evalTexts.slice(1).every((e) => e.includes('location.origin'))).toBe(true)
        expect(evalTexts.some((e) => e.includes('#entry_button'))).toBe(true)
        expect(evalTexts.some((e) => e.includes('#play_multi'))).toBe(true)
        expect(evalTexts.some((e) => e.includes('"#ABCD"'))).toBe(true)
        const insert = requests.find((r) => r.method === 'Input.insertText')
        expect(insert?.params).toMatchObject({ text: 'ABCD' })
        // Driving still uses balanced pairs, now always gated by the
        // custom-game heuristic even though --require-custom-game was absent.
        const drivingDowns = requests.filter(
          (r) =>
            r.method === 'Input.dispatchKeyEvent' &&
            (r.params as Record<string, unknown>).type === 'keyDown' &&
            (r.params as Record<string, unknown>).key !== 'Enter',
        )
        expect(drivingDowns.length).toBeGreaterThan(0)
        for (const down of drivingDowns) {
          const idx = requests.indexOf(down)
          const window = requests.slice(Math.max(0, idx - 3), idx)
          expect(window.map((r) => r.method)).toContain('Runtime.evaluate')
        }
        // Every driving gate enforces the exact shared #dialogs app-modal
        // guard before game keyDowns, including the automatic --join-room path.
        const drivingEvals = requests
          .filter((r) => r.method === 'Runtime.evaluate')
          .map((r) => String((r.params as Record<string, unknown>).expression ?? ''))
          .filter((e) => e.includes('room_spectating') && e.includes('#dialogs'))
        expect(drivingEvals.length).toBeGreaterThan(0)
        for (const expr of drivingEvals) expect(expr).toContain('#dialogs')
        expect(state.roomText).toBe('#ABCD')
        expect(state.hidden).toBe(true)
      },
      (request) => {
        const params = (request.params ?? {}) as Record<string, unknown>
        if (request.method === 'Page.bringToFront') {
          state.focused = true
          return { result: {} }
        }
        if (request.method === 'Input.insertText') {
          state.pending = String(params.text ?? '')
          state.inputValue += state.pending
          return { result: {} }
        }
        if (request.method === 'Input.dispatchKeyEvent' && params.key === 'Enter') {
          if (params.type === 'keyDown' && state.screen === 'multi') {
            state.screen = 'lobby'
            state.roomText = `#${(state.pending ?? '').toUpperCase()}`
          }
          return { result: {} }
        }
        if (request.method !== 'Runtime.evaluate') return { result: {} }
        const expression = String(params.expression ?? '')
        if (expression === 'location.origin') {
          return { result: { result: { type: 'string', value: 'http://127.0.0.1:43893' } } }
        }
        const location = { origin: 'http://127.0.0.1:43893' }
        const menus = {
          isMenus: true,
          classList: { contains: (c: string) => (c === 'hidden' ? state.hidden : false) },
          getAttribute: () =>
            state.screen === 'entry'
              ? 'none'
              : state.screen === 'home'
                ? 'home'
                : state.screen === 'multi'
                  ? 'playmulti'
                  : 'lobby',
        }
        // Accurate closed #dialogs: rendered hidden empty transparent inert.
        const closedDialogs = {
          isDialogs: true,
          classList: { contains: (c: string) => c === 'hidden' },
          children: [],
          getClientRects: () => [{}],
        }
        const input = {
          tagName: 'INPUT',
          disabled: false,
          get value() {
            return state.inputValue
          },
          set value(value: string) {
            state.inputValue = value
          },
          getClientRects: () => [1],
          focus: () => {
            state.inputFocused = true
          },
        }
        const document = {
          get activeElement() {
            return state.inputFocused ? input : null
          },
          visibilityState: 'visible',
          hasFocus: () => state.focused,
          body: { classList: { contains: () => state.spectating } },
          querySelector: (selector: string) => {
            if (selector === '#dialogs') return closedDialogs
            if (selector === '#entry_button')
              return state.screen === 'entry'
                ? {
                    getClientRects: () => [1],
                    click: () => {
                      state.screen = 'home'
                    },
                  }
                : null
            if (selector === '#play_multi')
              return state.screen === 'home'
                ? {
                    getClientRects: () => [1],
                    click: () => {
                      state.screen = 'multi'
                    },
                  }
                : null
            if (selector === '#multi_join') return state.screen === 'multi' ? input : null
            if (selector === '#menus') return menus
            if (selector === '#roomid')
              return state.screen === 'lobby' ? { textContent: state.roomText } : null
            return null
          },
        }
        const getComputedStyle = (el: unknown) => {
          if ((el as Record<string, unknown>)?.isDialogs)
            return {
              display: 'block',
              visibility: 'visible',
              opacity: '0',
              pointerEvents: 'none',
            }
          return {
            display: state.screen === 'lobby' && state.hidden ? 'none' : 'block',
            visibility: 'visible',
          }
        }
        if (expression.includes('return ok ?')) {
          state.polls += 1
          if (state.polls >= 2) {
            state.hidden = true
            state.display = 'none'
            state.focused = true
          }
        }
        const evaluate = new Function(
          'location',
          'document',
          'getComputedStyle',
          `return ${expression}`,
        )
        const value = evaluate(location, document, getComputedStyle)
        return {
          result: {
            result:
              typeof value === 'boolean'
                ? { type: 'boolean', value }
                : { type: 'string', value: String(value) },
          },
        }
      },
    )
  })

  test('wrong room during join stops before any click or input', async () => {
    await mock(
      async (debugPort, requests) => {
        await expect(
          runBot({ ...base, debugPort, joinRoom: 'ABCD', joinWaitMs: 2000 }),
        ).rejects.toThrow(/different room/)
        expect(
          requests
            .filter((r) => r.method === 'Runtime.evaluate')
            .map((r) => String((r.params as Record<string, unknown>).expression ?? ''))
            .some((e) => e.includes('.click(')),
        ).toBe(false)
        expect(requests.some((r) => r.method === 'Input.insertText')).toBe(false)
        expect(requests.some((r) => r.method === 'Input.dispatchKeyEvent')).toBe(false)
      },
      (request) => {
        const params = (request.params ?? {}) as Record<string, unknown>
        if (request.method !== 'Runtime.evaluate') return { result: {} }
        if (String(params.expression ?? '') === 'location.origin') {
          return { result: { result: { type: 'string', value: 'http://127.0.0.1:43893' } } }
        }
        // Lobby already shows a different room.
        const value = 'lobby-other'
        void value
        const location = { origin: 'http://127.0.0.1:43893' }
        const document = {
          visibilityState: 'visible',
          hasFocus: () => true,
          body: { classList: { contains: () => false } },
          querySelector: (selector: string) => {
            if (selector === '#menus')
              return {
                classList: { contains: () => false },
                getAttribute: () => 'lobby',
              }
            if (selector === '#roomid') return { textContent: '#WXYZ' }
            if (selector === '#entry_button') return null
            return null
          },
        }
        const evaluate = new Function(
          'location',
          'document',
          'getComputedStyle',
          `return ${String(params.expression ?? '')}`,
        )
        const out = evaluate(location, document, () => ({
          display: 'block',
          visibility: 'visible',
        }))
        return {
          result: {
            result:
              typeof out === 'boolean'
                ? { type: 'boolean', value: out }
                : { type: 'string', value: String(out) },
          },
        }
      },
    )
  })
})
