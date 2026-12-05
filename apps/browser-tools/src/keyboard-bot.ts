import {
  DEFAULT_JOIN_WAIT_MS,
  MAX_JOIN_WAIT_MS,
  MIN_JOIN_WAIT_MS,
  autoJoinRoom,
  dialogGuardExpression,
  normalizeJoinRoom,
  normalizeJoinWaitMs,
} from './bot-autojoin'
import { connectLocalCdp } from './local-cdp'
import { planBotPiece } from './bot-input'

export interface BotOptions {
  debugPort: number
  targetId: string
  serverPort: number
  cycles: number
  intervalMs: number
  seed: number
  requireCustomGame?: boolean
  joinRoom?: string
  joinWaitMs?: number
}

function validate(options: BotOptions): void {
  if (!options || typeof options !== 'object') throw new TypeError('invalid options')
  const bounds: Array<[number, number, number, string]> = [
    [options.debugPort, 1, 65535, 'debug-port'],
    [options.serverPort, 1, 65535, 'server-port'],
    [options.cycles, 1, 1000, 'cycles'],
    [options.intervalMs, 250, 10000, 'interval-ms'],
    [options.seed, 0, 0xffffffff, 'seed'],
  ]
  for (const [value, min, max, name] of bounds) {
    if (!Number.isSafeInteger(value) || value < min || value > max) {
      throw new RangeError(`invalid ${name}`)
    }
  }
  if (options.requireCustomGame !== undefined && typeof options.requireCustomGame !== 'boolean') {
    throw new TypeError('invalid require-custom-game')
  }
  if (options.joinRoom !== undefined) {
    if (typeof options.joinRoom !== 'string' || !/^[A-Z]{4}$/.test(options.joinRoom)) {
      throw new TypeError('invalid join-room')
    }
  }
  if (options.joinWaitMs !== undefined) {
    if (options.joinRoom === undefined) throw new TypeError('invalid wait-ms')
    if (
      !Number.isSafeInteger(options.joinWaitMs) ||
      options.joinWaitMs < MIN_JOIN_WAIT_MS ||
      options.joinWaitMs > MAX_JOIN_WAIT_MS
    ) {
      throw new RangeError('invalid wait-ms')
    }
  }
  if (typeof options.targetId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(options.targetId)) {
    throw new TypeError('invalid target-id')
  }
}

export function parseBotArgs(args: string[]): BotOptions {
  const names = [
    'debug-port',
    'target-id',
    'server-port',
    'cycles',
    'interval-ms',
    'seed',
    'join-room',
    'wait-ms',
  ] as const
  const values = new Map<string, string>()
  let requireCustomGame = false
  for (let i = 0; i < args.length;) {
    const flag = args[i++]
    if (flag === '--require-custom-game') {
      if (requireCustomGame) throw new TypeError('invalid arguments')
      requireCustomGame = true
      continue
    }
    const value = args[i++]
    if (
      !flag?.startsWith('--') ||
      !names.includes(flag.slice(2) as (typeof names)[number]) ||
      value === undefined ||
      value === '--require-custom-game' ||
      values.has(flag.slice(2))
    )
      throw new TypeError('invalid arguments')
    values.set(flag.slice(2), value)
  }
  if (
    names.some(
      (name) =>
        name !== 'cycles' && name !== 'join-room' && name !== 'wait-ms' && !values.has(name),
    )
  )
    throw new TypeError('required argument missing')
  if (!values.has('cycles')) values.set('cycles', '1')
  if (values.has('wait-ms') && !values.has('join-room')) throw new TypeError('invalid arguments')
  const number = (name: string): number => {
    const value = values.get(name)!
    if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new TypeError(`invalid ${name}`)
    return Number(value)
  }
  const options: BotOptions = {
    debugPort: number('debug-port'),
    targetId: values.get('target-id')!,
    serverPort: number('server-port'),
    cycles: number('cycles'),
    intervalMs: number('interval-ms'),
    seed: number('seed'),
  }
  if (requireCustomGame) options.requireCustomGame = true
  if (values.has('join-room')) {
    options.joinRoom = normalizeJoinRoom(values.get('join-room')!)
    options.joinWaitMs = values.has('wait-ms')
      ? normalizeJoinWaitMs(values.get('wait-ms')!)
      : DEFAULT_JOIN_WAIT_MS
  }
  validate(options)
  return options
}

export async function runBot(options: BotOptions): Promise<void> {
  validate(options)
  const cdp = await connectLocalCdp({ port: options.debugPort, targetId: options.targetId })
  try {
    // Optional automatic join. Without --join-room this block runs zero extra
    // CDP commands, preserving the default event sequence. With --join-room
    // the driver below automatically enforces the custom-game heuristic
    // before EVERY keyDown: the host must manually press START, and the bot
    // stops on game end, focus loss, or navigation.
    if (options.joinRoom !== undefined) {
      await autoJoinRoom(cdp, {
        serverPort: options.serverPort,
        joinRoom: options.joinRoom,
        joinWaitMs: options.joinWaitMs ?? DEFAULT_JOIN_WAIT_MS,
      })
    }
    const needCustomGame = options.requireCustomGame === true || options.joinRoom !== undefined
    const checkOrigin = async (): Promise<void> => {
      const response = await cdp.send('Runtime.evaluate', {
        expression: 'location.origin',
        returnByValue: true,
      })
      if (response === null || typeof response !== 'object' || Array.isArray(response))
        throw new Error('invalid origin evaluation')
      const evaluation = response as Record<string, unknown>
      const result = evaluation.result
      if (
        'exceptionDetails' in evaluation ||
        result === null ||
        typeof result !== 'object' ||
        Array.isArray(result) ||
        (result as Record<string, unknown>).type !== 'string' ||
        (result as Record<string, unknown>).value !== `http://127.0.0.1:${options.serverPort}`
      ) {
        throw new Error('origin check failed')
      }
    }
    // Snapshot-specific heuristic only: it does not prove a real game is active
    // or guarantee compatibility with official clients, Quick Play, or services.
    // Navigation can race both checks and input; this is not network isolation.
    // The exact shared #dialogs app-modal guard runs synchronously first: only
    // the observed empty transparent pointer-inert rendered closed container
    // (hidden + 0 children + opacity '0' + pointerEvents 'none'), display:none,
    // or an empty non-rendered container passes; open/missing states return
    // a non-boolean and fail closed before input. Other overlays remain
    // uncovered.
    const checkCustomGame = async (): Promise<void> => {
      const expression = `(() => {
        ${dialogGuardExpression()}
        const menus = document.querySelector('#menus');
        return location.origin === ${JSON.stringify(`http://127.0.0.1:${options.serverPort}`)} &&
          document.visibilityState === 'visible' && document.hasFocus() &&
          !!menus && menus.classList.contains('hidden') &&
          menus.getAttribute('data-menu-type') === 'lobby' &&
          getComputedStyle(menus).display === 'none' &&
          !!document.body && !document.body.classList.contains('room_spectating');
      })()`
      const response = await cdp.send('Runtime.evaluate', { expression, returnByValue: true })
      if (response === null || typeof response !== 'object' || Array.isArray(response))
        throw new Error('invalid custom game evaluation')
      const evaluation = response as Record<string, unknown>
      const result = evaluation.result
      if (
        'exceptionDetails' in evaluation ||
        result === null ||
        typeof result !== 'object' ||
        Array.isArray(result) ||
        (result as Record<string, unknown>).type !== 'boolean' ||
        (result as Record<string, unknown>).value !== true
      ) {
        throw new Error('custom game check failed')
      }
    }
    for (let cycle = 0; cycle < options.cycles; cycle++) {
      const events = planBotPiece(options.seed, cycle)
      for (let i = 0; i < events.length; i += 2) {
        await checkOrigin()
        if (needCustomGame) await checkCustomGame()
        const down = events[i]!
        const up = events[i + 1]!
        // A failed or timed-out down may still have reached Chrome.
        let downFailed = false
        let downError: unknown
        try {
          await cdp.send('Input.dispatchKeyEvent', { ...down })
        } catch (error) {
          downFailed = true
          downError = error
        }
        let upFailed = false
        let upError: unknown
        try {
          await cdp.send('Input.dispatchKeyEvent', { ...up })
        } catch (error) {
          upFailed = true
          upError = error
          // A failed response does not prove the release was delivered.
          // Retry once, but still stop even if this best-effort retry succeeds.
          try {
            await cdp.send('Input.dispatchKeyEvent', { ...up })
          } catch {
            // A closed connection or navigation can still retain a held key.
          }
        }
        if (downFailed) throw downError
        if (upFailed) throw upError
      }
      if (cycle + 1 < options.cycles)
        await new Promise<void>((resolve) => setTimeout(resolve, options.intervalMs))
    }
  } finally {
    cdp.close()
  }
}
