import { describe, expect, test } from 'bun:test'
import {
  DEFAULT_JOIN_WAIT_MS,
  autoJoinRoom,
  normalizeJoinRoom,
  normalizeJoinWaitMs,
} from './bot-autojoin'
import { parseBotArgs as keyboardParse, runBot as keyboardRun } from './keyboard-bot'
import { planBotPiece } from './bot-input'
import type { ServerWebSocket } from 'bun'

const SERVER_PORT = 43893
const ORIGIN = `http://127.0.0.1:${SERVER_PORT}`
type Request = { id: number; method: string; params: Record<string, unknown> }

interface MockState {
  origin: string
  screen: 'entry' | 'home' | 'multi' | 'lobby' | 'blank' | 'victory'
  roomText: string | null
  hidden: boolean
  display: string
  spectating: boolean
  visibility: string
  focused: boolean
  pendingInsert: string | null
  activePolls: number
  autoActivate: boolean
  failInsert: boolean
  failEnterDown: boolean
  failEnterUp: boolean
  malformedOrigin: boolean
  malformedDom: boolean
  activeJoin: boolean
  joinValue: string
  fakeFocus: boolean
  loseFocus: boolean
  hiddenAncestor: boolean
  disabledInput: boolean
  refuseFront: boolean
  dialog:
    | 'hidden'
    | 'visible'
    | 'missing'
    | 'closed-rendered'
    | 'closed-with-child'
    | 'closed-interactive'
  afterInsert: 'none' | 'focus' | 'value' | 'menu' | 'dialog'
}

function baseState(patch: Partial<MockState> = {}): MockState {
  return {
    origin: ORIGIN,
    screen: 'entry',
    roomText: null,
    hidden: false,
    display: 'block',
    spectating: false,
    visibility: 'visible',
    focused: false,
    pendingInsert: null,
    activePolls: 0,
    autoActivate: true,
    failInsert: false,
    failEnterDown: false,
    failEnterUp: false,
    malformedOrigin: false,
    malformedDom: false,
    activeJoin: false,
    joinValue: 'stale',
    fakeFocus: false,
    loseFocus: false,
    hiddenAncestor: false,
    disabledInput: false,
    refuseFront: false,
    dialog: 'hidden',
    afterInsert: 'none',
    ...patch,
  }
}

function menuTypeFor(state: MockState): string | null {
  if (state.screen === 'entry') return 'none'
  if (state.screen === 'home') return 'home'
  if (state.screen === 'multi') return 'playmulti'
  if (state.screen === 'lobby') return 'lobby'
  if (state.screen === 'victory') return 'victory'
  return null
}

function evaluateInMock(expression: string, state: MockState): unknown {
  const location = { origin: state.origin }
  const makeMenus = () => {
    const menuType = menuTypeFor(state)
    if (menuType === null) return null
    return {
      classList: { contains: (c: string) => (c === 'hidden' ? state.hidden : false) },
      getAttribute: (n: string) => (n === 'data-menu-type' ? menuType : null),
    }
  }
  const joinEl = {
    tagName: 'INPUT',
    disabled: state.disabledInput,
    get value() {
      return state.joinValue
    },
    set value(value: string) {
      state.joinValue = value
    },
    getClientRects: () => (state.hiddenAncestor ? [] : [{}]),
    focus: () => {
      if (!state.fakeFocus) state.activeJoin = true
    },
  }
  const document: Record<string, unknown> = {
    get activeElement() {
      return state.activeJoin ? joinEl : null
    },
    visibilityState: state.visibility,
    hasFocus: () => state.focused,
    body: {
      classList: { contains: (c: string) => (c === 'room_spectating' ? state.spectating : false) },
    },
    querySelector: (selector: string) => {
      if (selector === '#dialogs')
        return state.dialog === 'missing'
          ? null
          : {
              isDialog: true,
              classList: { contains: () => state.dialog.startsWith('closed-') },
              children: state.dialog === 'closed-with-child' ? [{}] : [],
              getClientRects: () => (state.dialog === 'hidden' ? [] : [{}]),
            }
      if (selector === '#entry_button') {
        if (state.screen !== 'entry' && state.screen !== 'victory') return null
        return {
          getClientRects: () => (state.hiddenAncestor ? [] : [{}]),
          click: () => {
            state.screen = 'home'
          },
        }
      }
      if (selector === '#play_multi') {
        if (state.screen !== 'home') return null
        return {
          getClientRects: () => (state.hiddenAncestor ? [] : [{}]),
          click: () => {
            state.screen = 'multi'
          },
        }
      }
      if (selector === '#multi_join') {
        if (state.screen !== 'multi') return null
        return joinEl
      }
      if (selector === '#menus') return makeMenus()
      if (selector === '#roomid') {
        if (state.screen !== 'lobby') return null
        return { textContent: state.roomText }
      }
      return null
    },
  }
  const getComputedStyle = (el: unknown) => {
    if (el === null || el === undefined) return { display: '', visibility: '' }
    // Reproduce the actual rendered-but-hidden empty dialog container.
    if ((el as Record<string, unknown>).isDialog) {
      return {
        display: 'block',
        visibility: 'visible',
        opacity: state.dialog.startsWith('closed-') ? '0' : '1',
        pointerEvents: state.dialog === 'closed-interactive' ? 'auto' : 'none',
      }
    }
    // Menus element carries hidden/display; buttons are always visible when present.
    if (state.screen === 'lobby' && (el as Record<string, unknown>).getAttribute) {
      return { display: state.display, visibility: 'visible' }
    }
    return { display: 'block', visibility: 'visible' }
  }
  const fn = new Function('location', 'document', 'getComputedStyle', `return ${expression}`)
  return fn(location, document, getComputedStyle)
}

async function withStateMachine(
  state: MockState,
  run: (port: number, requests: Request[]) => Promise<void>,
): Promise<Request[]> {
  const requests: Request[] = []
  let peer: ServerWebSocket<unknown> | undefined
  let enterUpFailures = 0
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req, s) {
      return s.upgrade(req) ? undefined : new Response('upgrade required', { status: 426 })
    },
    websocket: {
      open(ws) {
        peer = ws
      },
      message(ws, message) {
        const request = JSON.parse(String(message)) as Request
        requests.push(request)
        const params = (request.params ?? {}) as Record<string, unknown>
        if (request.method === 'Page.bringToFront') {
          if (!state.refuseFront) {
            state.focused = true
            state.visibility = 'visible'
          }
          ws.send(JSON.stringify({ id: request.id, result: {} }))
          return
        }
        if (request.method === 'Input.insertText') {
          if (state.failInsert) {
            ws.send(JSON.stringify({ id: request.id, error: { message: 'insert failed' } }))
            return
          }
          state.pendingInsert = state.joinValue + String(params.text ?? '')
          state.joinValue = state.pendingInsert
          if (state.afterInsert === 'focus') state.activeJoin = false
          if (state.afterInsert === 'value') state.joinValue = 'WXYZ'
          if (state.afterInsert === 'menu') state.screen = 'home'
          if (state.afterInsert === 'dialog') state.dialog = 'visible'
          ws.send(JSON.stringify({ id: request.id, result: {} }))
          return
        }
        if (request.method === 'Input.dispatchKeyEvent') {
          const type = params.type
          const key = params.key
          if (key === 'Enter' && type === 'keyDown' && state.failEnterDown) {
            ws.send(JSON.stringify({ id: request.id, error: { message: 'down failed' } }))
            return
          }
          if (key === 'Enter' && type === 'keyUp' && state.failEnterUp && enterUpFailures === 0) {
            enterUpFailures += 1
            ws.send(JSON.stringify({ id: request.id, error: { message: 'release failed' } }))
            return
          }
          if (key === 'Enter' && type === 'keyDown' && state.screen === 'multi') {
            const text = (state.pendingInsert ?? '').toUpperCase()
            state.screen = 'lobby'
            state.roomText = `#${text}`
            state.hidden = false
            state.display = 'block'
            ws.send(JSON.stringify({ id: request.id, result: {} }))
            return
          }
          ws.send(JSON.stringify({ id: request.id, result: {} }))
          return
        }
        if (request.method === 'Runtime.evaluate') {
          const expression = String((params as Record<string, unknown>).expression ?? '')
          if (expression === 'location.origin') {
            if (state.malformedOrigin) {
              ws.send(JSON.stringify({ id: request.id, result: {} }))
              return
            }
            ws.send(
              JSON.stringify({
                id: request.id,
                result: { result: { type: 'string', value: state.origin } },
              }),
            )
            return
          }
          if (state.malformedDom) {
            ws.send(JSON.stringify({ id: request.id, result: {} }))
            return
          }
          // Count active polls to simulate the host pressing START shortly
          // after the lobby appears. Only the dedicated active expression
          // carries the `return ok ?` marker.
          if (expression.includes('return ok ?')) {
            state.activePolls += 1
            if (
              state.autoActivate &&
              state.screen === 'lobby' &&
              state.activePolls >= 2 &&
              !state.hidden &&
              !state.spectating
            ) {
              state.hidden = true
              state.display = 'none'
              state.visibility = 'visible'
              state.focused = false
            }
          }
          // Self-contained expressions must check location.origin inside.
          if (!expression.includes('location.origin')) {
            ws.send(JSON.stringify({ id: request.id, result: {} }))
            return
          }
          let value: unknown
          try {
            if (state.loseFocus && expression.includes('if (false)')) state.activeJoin = false
            value = evaluateInMock(expression, state)
          } catch {
            ws.send(JSON.stringify({ id: request.id, result: {} }))
            return
          }
          const result =
            typeof value === 'boolean'
              ? { type: 'boolean', value }
              : { type: 'string', value: String(value) }
          ws.send(JSON.stringify({ id: request.id, result: { result } }))
          return
        }
        ws.send(JSON.stringify({ id: request.id, result: {} }))
      },
    },
  })
  try {
    if (!server.port) throw new Error('mock CDP failed to bind')
    await run(server.port, requests)
    return requests
  } finally {
    peer?.close()
    server.stop(true)
  }
}

describe('bot autojoin', () => {
  test('dialog blocks clicks and join input', async () => {
    for (const screen of ['entry', 'home', 'multi'] as const)
      for (const dialog of [
        'missing',
        'visible',
        'closed-with-child',
        'closed-interactive',
      ] as const) {
        const state = baseState({ screen, dialog })
        await withStateMachine(state, async (debugPort, requests) => {
          await expect(
            keyboardRun({
              debugPort,
              targetId: 'ABC',
              serverPort: SERVER_PORT,
              cycles: 1,
              intervalMs: 250,
              seed: 1,
              joinRoom: 'ABCD',
              joinWaitMs: 1000,
            }),
          ).rejects.toThrow()
          expect(state.screen).toBe(screen)
          expect(
            requests.some(
              (r) => r.method === 'Input.insertText' || r.method === 'Input.dispatchKeyEvent',
            ),
          ).toBe(false)
        })
      }
  })

  test('post-insert focus, value, menu or dialog changes prevent Enter', async () => {
    for (const afterInsert of ['focus', 'value', 'menu', 'dialog'] as const) {
      const state = baseState({ screen: 'multi', afterInsert })
      await withStateMachine(state, async (debugPort, requests) => {
        await expect(
          keyboardRun({
            debugPort,
            targetId: 'ABC',
            serverPort: SERVER_PORT,
            cycles: 1,
            intervalMs: 250,
            seed: 1,
            joinRoom: 'ABCD',
            joinWaitMs: 1000,
          }),
        ).rejects.toThrow()
        expect(requests.some((r) => r.method === 'Input.insertText')).toBe(true)
        expect(requests.some((r) => r.method === 'Input.dispatchKeyEvent')).toBe(false)
      })
    }
  })

  test('deadline after origin check prevents bringToFront', async () => {
    const calls: string[] = []
    await expect(
      autoJoinRoom(
        {
          send: async (method) => {
            calls.push(method)
            await new Promise((resolve) => setTimeout(resolve, 1010))
            return { result: { type: 'string', value: ORIGIN } }
          },
        },
        { serverPort: SERVER_PORT, joinRoom: 'ABCD', joinWaitMs: 1000 },
      ),
    ).rejects.toThrow(/timed out/)
    expect(calls.every((method) => method === 'Runtime.evaluate')).toBe(true)
  })
  test('a late final focus response cannot start driving after the deadline', async () => {
    let delayed = false
    await expect(
      autoJoinRoom(
        {
          send: async (method, params) => {
            if (method === 'Page.bringToFront') return {}
            const expression = String(params?.expression ?? '')
            if (expression === 'location.origin')
              return { result: { type: 'string', value: ORIGIN } }
            if (expression.includes('return "active-same"'))
              return { result: { type: 'string', value: 'active-same' } }
            if (expression.includes('(!true ||')) {
              delayed = true
              await new Promise((resolve) => setTimeout(resolve, 1010))
            }
            return { result: { type: 'string', value: 'ready' } }
          },
        },
        { serverPort: SERVER_PORT, joinRoom: 'ABCD', joinWaitMs: 1000 },
      ),
    ).rejects.toThrow(/timed out/)
    expect(delayed).toBe(true)
  })

  test('entry->home->multi->lobby->active action order with exact room match', async () => {
    // The actual client renders an empty, transparent, pointer-inert closed container.
    const state = baseState({ dialog: 'closed-rendered' })
    const requests = await withStateMachine(state, async (debugPort) => {
      await keyboardRun({
        debugPort,
        targetId: 'ABC',
        serverPort: SERVER_PORT,
        cycles: 1,
        intervalMs: 250,
        seed: 1,
        joinRoom: 'ABCD',
        joinWaitMs: 5000,
      })
    })
    expect(state.screen).toBe('lobby')
    expect(state.roomText).toBe('#ABCD')
    expect(state.hidden).toBe(true)
    const seq = requests.map((r) => r.method)
    const order = [
      'Runtime.evaluate',
      'Page.bringToFront',
      'Input.insertText',
      'Input.dispatchKeyEvent',
    ]
    let cursor = -1
    for (const m of order) {
      const next = seq.indexOf(m, cursor + 1)
      expect(next).toBeGreaterThan(cursor)
      cursor = next
    }
    // Click expressions target only known visible selectors and carry an
    // in-page origin check; the room hash appears exactly.
    const evals = requests
      .filter((r) => r.method === 'Runtime.evaluate')
      .map((r) => String((r.params as Record<string, unknown>).expression ?? ''))
    expect(evals.length).toBeGreaterThan(0)
    expect(evals[0]).toBe('location.origin')
    const domEvals = evals.slice(1)
    for (const expr of domEvals) expect(expr).toContain('location.origin')
    expect(domEvals.some((e) => e.includes('#entry_button'))).toBe(true)
    expect(domEvals.some((e) => e.includes('#play_multi'))).toBe(true)
    expect(domEvals.some((e) => e.includes('#multi_join'))).toBe(true)
    expect(domEvals.some((e) => e.includes('"#ABCD"'))).toBe(true)
    // Focus then exact insert then balanced Enter.
    const insert = requests.find((r) => r.method === 'Input.insertText')
    expect(insert?.params).toMatchObject({ text: 'ABCD' })
    const enters = requests.filter(
      (r) =>
        r.method === 'Input.dispatchKeyEvent' &&
        (r.params as Record<string, unknown>).key === 'Enter',
    )
    expect(enters.map((r) => (r.params as Record<string, unknown>).type)).toEqual([
      'keyDown',
      'keyUp',
    ])
    // After active, driving enforces custom-game checks before every keyDown.
    const driving = requests.filter(
      (r) =>
        r.method === 'Input.dispatchKeyEvent' &&
        (r.params as Record<string, unknown>).key !== 'Enter',
    )
    expect(driving.length).toBe(planBotPiece(1, 0).length)
    // Origin + custom-game boolean gate precedes the first driving keyDown.
    const firstDownIndex = requests.findIndex(
      (r) =>
        r.method === 'Input.dispatchKeyEvent' &&
        (r.params as Record<string, unknown>).key !== 'Enter',
    )
    const before = requests.slice(Math.max(0, firstDownIndex - 3), firstDownIndex)
    expect(before.map((r) => r.method)).toContain('Runtime.evaluate')
  })

  test('start loses focus, then foreground restores it before driving', async () => {
    const state = baseState()
    await withStateMachine(state, async (debugPort, requests) => {
      await keyboardRun({
        debugPort,
        targetId: 'ABC',
        serverPort: SERVER_PORT,
        cycles: 1,
        intervalMs: 250,
        seed: 1,
        joinRoom: 'ABCD',
        joinWaitMs: 3000,
      })
      const fronts = requests.flatMap((r, i) => (r.method === 'Page.bringToFront' ? [i] : []))
      const driving = requests.findIndex(
        (r) => r.method === 'Input.dispatchKeyEvent' && r.params.key !== 'Enter',
      )
      expect(fronts.length).toBe(2)
      expect(driving).toBeGreaterThan(fronts[1]!)
      expect(state.focused).toBe(true)
      expect(state.pendingInsert).toBe('ABCD')
    })
  })

  test('rejects unfocused, disabled, hidden and unrecognized screens without input', async () => {
    for (const patch of [
      { screen: 'multi' as const, fakeFocus: true },
      { screen: 'multi' as const, loseFocus: true },
      { screen: 'multi' as const, disabledInput: true },
      { screen: 'multi' as const, hiddenAncestor: true },
      { screen: 'victory' as const },
      { screen: 'entry' as const, hiddenAncestor: true },
      {
        screen: 'lobby' as const,
        roomText: '#ABCD',
        hidden: true,
        display: 'none',
        refuseFront: true,
      },
    ]) {
      const state = baseState(patch)
      await withStateMachine(state, async (debugPort, requests) => {
        await expect(
          keyboardRun({
            debugPort,
            targetId: 'ABC',
            serverPort: SERVER_PORT,
            cycles: 1,
            intervalMs: 250,
            seed: 1,
            joinRoom: 'ABCD',
            joinWaitMs: 1000,
          }),
        ).rejects.toThrow()
        expect(
          requests.some(
            (r) => r.method === 'Input.insertText' || r.method === 'Input.dispatchKeyEvent',
          ),
        ).toBe(false)
        if (patch.screen === 'victory' || (patch.screen === 'entry' && patch.hiddenAncestor))
          expect(state.screen).toBe(patch.screen)
      })
    }
  })

  test('already in the same lobby skips clicks and insert', async () => {
    const state = baseState({ screen: 'lobby', roomText: '#ABCD', focused: true })
    // Host has already started: lobby is active.
    state.hidden = true
    state.display = 'none'
    const requests = await withStateMachine(state, async (debugPort) => {
      await keyboardRun({
        debugPort,
        targetId: 'ABC',
        serverPort: SERVER_PORT,
        cycles: 1,
        intervalMs: 250,
        seed: 1,
        joinRoom: 'ABCD',
        joinWaitMs: 2000,
      })
    })
    const evalTexts = requests
      .filter((r) => r.method === 'Runtime.evaluate')
      .map((r) => String((r.params as Record<string, unknown>).expression ?? ''))
    expect(evalTexts.some((e) => e.includes('#entry_button') && e.includes('click'))).toBe(false)
    expect(evalTexts.some((e) => e.includes('#play_multi') && e.includes('click'))).toBe(false)
    expect(requests.some((r) => r.method === 'Input.insertText')).toBe(false)
    expect(requests.some((r) => r.method === 'Page.bringToFront')).toBe(true)
  })

  test('already in a different room stops with no clicks, no insert, no leave', async () => {
    const state = baseState({ screen: 'lobby', roomText: '#WXYZ', hidden: false, display: 'block' })
    let requests: Request[] = []
    await withStateMachine(state, async (debugPort, seen) => {
      await expect(
        keyboardRun({
          debugPort,
          targetId: 'ABC',
          serverPort: SERVER_PORT,
          cycles: 1,
          intervalMs: 250,
          seed: 1,
          joinRoom: 'ABCD',
          joinWaitMs: 2000,
        }),
      ).rejects.toThrow(/different room/)
      requests = seen
    })
    const evalTexts = requests
      .filter((r) => r.method === 'Runtime.evaluate')
      .map((r) => String((r.params as Record<string, unknown>).expression ?? ''))
    // Probe only; never clicks, never types, never releases.
    expect(evalTexts.some((e) => e.includes('.click('))).toBe(false)
    expect(requests.some((r) => r.method === 'Input.insertText')).toBe(false)
    expect(requests.some((r) => r.method === 'Input.dispatchKeyEvent')).toBe(false)
    expect(state.roomText).toBe('#WXYZ')
    expect(state.screen).toBe('lobby')
  })

  test('foreign origin performs no page actions', async () => {
    const state = baseState({ origin: 'https://example.com' })
    let requests: Request[] = []
    await withStateMachine(state, async (debugPort, seen) => {
      await expect(
        keyboardRun({
          debugPort,
          targetId: 'ABC',
          serverPort: SERVER_PORT,
          cycles: 1,
          intervalMs: 250,
          seed: 1,
          joinRoom: 'ABCD',
          joinWaitMs: 2000,
        }),
      ).rejects.toThrow(/origin/)
      requests = seen
    })
    expect(requests.map((r) => r.method)).toEqual(['Runtime.evaluate'])
    expect(state.screen).toBe('entry')
  })

  test('malformed origin evaluation fails closed with no actions', async () => {
    const state = baseState({ malformedOrigin: true })
    let requests: Request[] = []
    await withStateMachine(state, async (debugPort, seen) => {
      await expect(
        autoJoinRoom(
          {
            send: async (method: string, params?: Record<string, unknown>) => {
              const { connectLocalCdp } = await import('./local-cdp')
              void connectLocalCdp
              void method
              void params
              throw new Error('unreachable')
            },
          },
          { serverPort: SERVER_PORT, joinRoom: 'ABCD', joinWaitMs: 1000 },
        ),
      ).rejects.toThrow()
      requests = seen
    })
    void requests
    // Direct malformed path through the real transport mock:
    await withStateMachine(baseState({ malformedOrigin: true }), async (debugPort, seen2) => {
      await expect(
        keyboardRun({
          debugPort,
          targetId: 'ABC',
          serverPort: SERVER_PORT,
          cycles: 1,
          intervalMs: 250,
          seed: 1,
          joinRoom: 'ABCD',
          joinWaitMs: 1000,
        }),
      ).rejects.toThrow()
      expect(seen2.map((r) => r.method)).toEqual(['Runtime.evaluate'])
    })
  })

  test('missing selectors time out boundedly', async () => {
    const state = baseState({ screen: 'blank' })
    const start = Date.now()
    await withStateMachine(state, async (debugPort) => {
      await expect(
        keyboardRun({
          debugPort,
          targetId: 'ABC',
          serverPort: SERVER_PORT,
          cycles: 1,
          intervalMs: 250,
          seed: 1,
          joinRoom: 'ABCD',
          joinWaitMs: 1000,
        }),
      ).rejects.toThrow(/timed out|unsupported/)
    })
    expect(Date.now() - start).toBeLessThan(8000)
    expect(state.screen).toBe('blank')
  })

  test('spectator and focus loss never become active', async () => {
    for (const patch of [{ spectating: true }, { focused: false, autoActivate: false }]) {
      const state = baseState({
        screen: 'lobby',
        roomText: '#ABCD',
        hidden: false,
        display: 'block',
        autoActivate: false,
        ...patch,
      })
      if (patch.spectating) {
        state.spectating = true
      } else {
        state.focused = false
      }
      await withStateMachine(state, async (debugPort) => {
        await expect(
          keyboardRun({
            debugPort,
            targetId: 'ABC',
            serverPort: SERVER_PORT,
            cycles: 1,
            intervalMs: 250,
            seed: 1,
            joinRoom: 'ABCD',
            joinWaitMs: 1000,
          }),
        ).rejects.toThrow(/timed out|custom game|active/)
      })
    }
  })

  test('insert failure aborts without Enter; down failure still releases; up failure retries', async () => {
    // Insert failure: no Enter dispatched.
    await withStateMachine(baseState({ failInsert: true }), async (debugPort, requests) => {
      await expect(
        keyboardRun({
          debugPort,
          targetId: 'ABC',
          serverPort: SERVER_PORT,
          cycles: 1,
          intervalMs: 250,
          seed: 1,
          joinRoom: 'ABCD',
          joinWaitMs: 3000,
        }),
      ).rejects.toThrow(/insert/)
      expect(requests.some((r) => r.method === 'Input.insertText')).toBe(true)
      expect(
        requests.some(
          (r) =>
            r.method === 'Input.dispatchKeyEvent' &&
            (r.params as Record<string, unknown>).key === 'Enter',
        ),
      ).toBe(false)
    })
    // Down failure: best-effort keyUp still attempted.
    await withStateMachine(baseState({ failEnterDown: true }), async (debugPort, requests) => {
      await expect(
        keyboardRun({
          debugPort,
          targetId: 'ABC',
          serverPort: SERVER_PORT,
          cycles: 1,
          intervalMs: 250,
          seed: 1,
          joinRoom: 'ABCD',
          joinWaitMs: 3000,
        }),
      ).rejects.toThrow(/down/)
      const enters = requests.filter(
        (r) =>
          r.method === 'Input.dispatchKeyEvent' &&
          (r.params as Record<string, unknown>).key === 'Enter',
      )
      expect(enters.map((r) => (r.params as Record<string, unknown>).type)).toEqual([
        'keyDown',
        'keyUp',
      ])
    })
    // Up failure: retried once, then stops.
    await withStateMachine(baseState({ failEnterUp: true }), async (debugPort, requests) => {
      await expect(
        keyboardRun({
          debugPort,
          targetId: 'ABC',
          serverPort: SERVER_PORT,
          cycles: 1,
          intervalMs: 250,
          seed: 1,
          joinRoom: 'ABCD',
          joinWaitMs: 3000,
        }),
      ).rejects.toThrow(/release/)
      const enters = requests.filter(
        (r) =>
          r.method === 'Input.dispatchKeyEvent' &&
          (r.params as Record<string, unknown>).key === 'Enter',
      )
      expect(enters.map((r) => (r.params as Record<string, unknown>).type)).toEqual([
        'keyDown',
        'keyUp',
        'keyUp',
      ])
    })
  })

  test('default bot without join-room keeps the exact event sequence', async () => {
    const state = baseState()
    const requests = await withStateMachine(state, async (debugPort) => {
      await keyboardRun({
        debugPort,
        targetId: 'ABC',
        serverPort: SERVER_PORT,
        cycles: 1,
        intervalMs: 250,
        seed: 1,
      })
    })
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
  })

  test('join-room CLI validation: normalize, ranges, duplicates, wait-ms gating', () => {
    const base = [
      '--debug-port',
      '9222',
      '--target-id',
      'ABC',
      '--server-port',
      String(SERVER_PORT),
      '--interval-ms',
      '250',
      '--seed',
      '1',
    ]
    expect(keyboardParse([...base, '--join-room', 'abcd'])).toMatchObject({
      joinRoom: 'ABCD',
      joinWaitMs: DEFAULT_JOIN_WAIT_MS,
    })
    expect(keyboardParse([...base, '--join-room', 'ABCD', '--wait-ms', '1000'])).toMatchObject({
      joinRoom: 'ABCD',
      joinWaitMs: 1000,
    })
    // Defaults preserved when join is absent.
    expect(keyboardParse(base)).toEqual({
      debugPort: 9222,
      targetId: 'ABC',
      serverPort: SERVER_PORT,
      cycles: 1,
      intervalMs: 250,
      seed: 1,
    })
    for (const bad of [
      [...base, '--join-room', 'ABC'],
      [...base, '--join-room', 'ABCDE'],
      [...base, '--join-room', 'AB12'],
      [...base, '--join-room', 'AB C'],
      [...base, '--join-room', 'ABCD', '--wait-ms', '999'],
      [...base, '--join-room', 'ABCD', '--wait-ms', '300001'],
      [...base, '--join-room', 'ABCD', '--wait-ms', 'abc'],
      [...base, '--wait-ms', '2000'],
      [...base, '--join-room', 'ABCD', '--join-room', 'WXYZ'],
      [...base, '--join-room', 'ABCD', '--wait-ms', '2000', '--wait-ms', '3000'],
    ]) {
      expect(() => keyboardParse(bad)).toThrow()
    }
    expect(() => normalizeJoinRoom('abc')).toThrow()
    expect(() => normalizeJoinRoom('AB12')).toThrow()
    expect(normalizeJoinRoom('wxyz')).toBe('WXYZ')
    expect(() => normalizeJoinWaitMs('999')).toThrow()
    expect(() => normalizeJoinWaitMs('300001')).toThrow()
  })

  test('programmatic join options validate before any socket', async () => {
    await expect(
      keyboardRun({
        debugPort: 1,
        targetId: 'ABC',
        serverPort: SERVER_PORT,
        cycles: 1,
        intervalMs: 250,
        seed: 1,
        joinRoom: 'abc' as never,
      }),
    ).rejects.toThrow()
    await expect(
      keyboardRun({
        debugPort: 1,
        targetId: 'ABC',
        serverPort: SERVER_PORT,
        cycles: 1,
        intervalMs: 250,
        seed: 1,
        joinWaitMs: 2000,
      }),
    ).rejects.toThrow()
    await expect(
      keyboardRun({
        debugPort: 1,
        targetId: 'ABC',
        serverPort: SERVER_PORT,
        cycles: 1,
        intervalMs: 250,
        seed: 1,
        joinRoom: 'ABCD',
        joinWaitMs: 999,
      }),
    ).rejects.toThrow()
  })

  test('module has no import side effects, no egress, and documents limits', async () => {
    const text = await Bun.file(new URL('./bot-autojoin.ts', import.meta.url)).text()
    expect(text).not.toMatch(/fetch\s*\(/)
    expect(text).not.toMatch(/XMLHttpRequest/)
    expect(text).not.toMatch(/connectLocalCdp\s*\(/)
    expect(text).not.toMatch(/console\.(log|error|warn)/)
    expect(text).toMatch(/snapshot-specific/i)
    expect(text).toMatch(/no official compatibility/i)
    expect(text).toMatch(/no egress guarantee/i)
    expect(text).toMatch(/Quick ?Play/i)
    expect(text).toMatch(/room_spectating/)
    expect(text).toMatch(/START/i)
    expect(text).toMatch(/JSON\.stringify/)
    expect(text).toMatch(/location\.origin/)
    const core = text
    expect(core).not.toContain('process.argv')
    expect(core).not.toContain('import.meta.main')
  })
})
