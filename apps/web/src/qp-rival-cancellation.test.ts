import { afterEach, describe, expect, test } from 'bun:test'
import {
  RIVAL_BOT_USERID,
  RIVAL_LIVE_MATCH,
  rewriteExt10GameId,
  scheduleRivalStream,
} from '@tetrio-selfhost/compatible-api/qp-rival'
import {
  createRibbonServer,
  decodeRibbonPacket,
  encodeRibbonCommand,
  type RibbonSocket,
} from '@tetrio-selfhost/compatible-api/ribbon'

type FakeEntry = { id: number; at: number; fn: () => void }

function installFakeClock() {
  const origSet = globalThis.setTimeout
  const origClear = globalThis.clearTimeout
  let now = 0
  let seq = 1
  const pending = new Map<number, FakeEntry>()
  const setFake = ((fn: (...args: unknown[]) => void, ms?: number, ...args: unknown[]) => {
    const id = seq++
    const delay = typeof ms === 'number' && ms >= 0 ? ms : 0
    const entry: FakeEntry = {
      id,
      at: now + delay,
      fn: () => (fn as (...a: unknown[]) => void)(...args),
    }
    pending.set(id, entry)
    const handle = {
      __fakeId: id,
      unref() {
        return handle
      },
      ref() {
        return handle
      },
      [Symbol.toPrimitive]() {
        return id
      },
    }
    return handle as unknown as ReturnType<typeof setTimeout>
  }) as unknown as typeof setTimeout
  const clearFake = ((handle: unknown) => {
    if (
      handle !== null &&
      typeof handle === 'object' &&
      '__fakeId' in (handle as Record<string, unknown>)
    ) {
      pending.delete((handle as { __fakeId: number }).__fakeId)
      return
    }
    if (typeof handle === 'number') pending.delete(handle)
  }) as unknown as typeof clearTimeout
  globalThis.setTimeout = setFake
  globalThis.clearTimeout = clearFake
  return {
    pendingCount: () => pending.size,
    now: () => now,
    advance(ms: number) {
      const target = now + ms
      for (;;) {
        let next: FakeEntry | undefined
        for (const entry of pending.values()) {
          if (
            entry.at <= target &&
            (!next || entry.at < next.at || (entry.at === next.at && entry.id < next.id))
          )
            next = entry
        }
        if (!next) break
        pending.delete(next.id)
        now = next.at
        next.fn()
      }
      now = target
    },
    runAll(maxSteps = 100000) {
      let steps = 0
      while (pending.size > 0) {
        if (++steps > maxSteps) throw new Error('runaway fake timers')
        let next: FakeEntry | undefined
        for (const entry of pending.values()) {
          if (!next || entry.at < next.at || (entry.at === next.at && entry.id < next.id))
            next = entry
        }
        pending.delete(next!.id)
        now = next!.at
        next!.fn()
      }
    },
    restore() {
      globalThis.setTimeout = origSet
      globalThis.clearTimeout = origClear
    },
  }
}

let clock: ReturnType<typeof installFakeClock> | undefined
afterEach(() => {
  clock?.restore()
  clock = undefined
})

function unitCallbacks(overrides: {
  live?: boolean
  onSnapshot?: (gameid: number) => boolean
  onFrame?: (index: number) => boolean
  sends: string[]
}) {
  let frames = 0
  return {
    sendSnapshot: (data: { gameid: number; data: unknown }) => {
      overrides.sends.push(`snapshot:${(data.data as { game?: { gameid?: unknown } }).game}`)
      if (overrides.onSnapshot) return overrides.onSnapshot(data.gameid)
      overrides.sends[overrides.sends.length - 1] = `snapshot:${data.gameid}`
      return true
    },
    sendLiveFrame: () => {
      const index = frames++
      overrides.sends.push(`live:${index}`)
      if (overrides.onFrame) return overrides.onFrame(index)
      return true
    },
    isLive: () => overrides.live !== false,
  }
}

describe('qp rival cancellation (unit)', () => {
  test('100 start/abort with huge scale leaves zero pending and sends nothing', () => {
    clock = installFakeClock()
    for (let i = 0; i < 100; i++) {
      const sends: string[] = []
      const cancel = scheduleRivalStream(7, unitCallbacks({ sends }), 60000)
      expect(clock.pendingCount()).toBe(1)
      cancel()
      cancel()
      expect(clock.pendingCount()).toBe(0)
      clock.runAll()
      expect(sends).toEqual([])
      expect(clock.pendingCount()).toBe(0)
    }
  })

  test('long scale is respected without large waits (virtual spacing)', () => {
    clock = installFakeClock()
    const sends: string[] = []
    const seenAt: number[] = []
    let frames = 0
    const scale = 60000
    const cancel = scheduleRivalStream(
      9,
      {
        sendSnapshot: () => {
          sends.push('snapshot')
          seenAt.push(clock!.now())
          return true
        },
        sendLiveFrame: () => {
          sends.push(`live:${frames++}`)
          seenAt.push(clock!.now())
          return frames >= 2 ? false : true
        },
        isLive: () => true,
      },
      scale,
    )
    const firstDelay = RIVAL_LIVE_MATCH.frames[0]!.delayMs * scale
    const secondDelay = RIVAL_LIVE_MATCH.frames[1]!.delayMs * scale
    expect(clock.pendingCount()).toBe(1)
    clock.advance(firstDelay)
    expect(sends).toEqual(['snapshot', 'live:0'])
    // The first live frame follows the snapshot in the same tick; the
    // recorded pacing applies between the snapshot tick and later frames.
    expect(seenAt[0]).toBe(firstDelay)
    expect(seenAt[1]).toBe(firstDelay)
    expect(clock.pendingCount()).toBe(1)
    clock.advance(secondDelay)
    expect(sends).toEqual(['snapshot', 'live:0', 'live:1'])
    expect(seenAt[2]! - seenAt[1]!).toBe(secondDelay)
    expect(clock.pendingCount()).toBe(0)
    cancel()
    expect(clock.pendingCount()).toBe(0)
  })

  test('snapshot then frames in order; terminal stops with no extra timer', () => {
    clock = installFakeClock()
    const sends: string[] = []
    let frames = 0
    const cancel = scheduleRivalStream(
      11,
      {
        sendSnapshot: (data) => {
          sends.push(`snapshot:${data.gameid}`)
          return true
        },
        sendLiveFrame: () => {
          sends.push(`live:${frames++}`)
          return true
        },
        isLive: () => true,
      },
      1,
    )
    void cancel
    clock.runAll()
    expect(sends[0]).toBe('snapshot:11')
    expect(sends.length).toBe(1 + RIVAL_LIVE_MATCH.frames.length)
    expect(sends[1]).toBe('live:0')
    expect(sends.at(-1)).toBe(`live:${RIVAL_LIVE_MATCH.frames.length - 1}`)
    expect(clock.pendingCount()).toBe(0)
  })

  test('cancel before first tick sends nothing; idempotent; cancel after complete is a no-op', () => {
    clock = installFakeClock()
    const sends: string[] = []
    const cancel = scheduleRivalStream(5, unitCallbacks({ sends }), 1)
    cancel()
    cancel()
    clock.runAll()
    expect(sends).toEqual([])
    // Complete a stream then cancel: no effect, no throw.
    const sends2: string[] = []
    const done = scheduleRivalStream(5, unitCallbacks({ sends: sends2 }), 1)
    clock.runAll()
    expect(sends2.length).toBeGreaterThan(1)
    expect(() => {
      done()
      done()
    }).not.toThrow()
    expect(clock.pendingCount()).toBe(0)
  })

  test('throwing timer cancellation leaves later callbacks inert', () => {
    clock = installFakeClock()
    const sends: string[] = []
    const cancel = scheduleRivalStream(5, unitCallbacks({ sends }), 1)
    globalThis.clearTimeout = (() => {
      throw new Error('timer failure')
    }) as typeof clearTimeout
    expect(() => cancel()).not.toThrow()
    expect(clock.pendingCount()).toBe(1)
    clock.runAll()
    expect(clock.pendingCount()).toBe(0)
    expect(sends).toEqual([])
  })

  test('no post-cancel sends after snapshot', () => {
    clock = installFakeClock()
    const sends: string[] = []
    let frames = 0
    const cancel = scheduleRivalStream(
      5,
      {
        sendSnapshot: () => {
          sends.push('snapshot')
          return true
        },
        sendLiveFrame: () => {
          sends.push(`live:${frames++}`)
          return true
        },
        isLive: () => true,
      },
      1,
    )
    clock.advance(RIVAL_LIVE_MATCH.frames[0]!.delayMs)
    expect(sends).toEqual(['snapshot', 'live:0'])
    cancel()
    clock.runAll()
    expect(sends).toEqual(['snapshot', 'live:0'])
  })

  test('synchronous reentrant cancel inside send stops the stream without revival', () => {
    clock = installFakeClock()
    const sends: string[] = []
    let cancel: (() => void) | undefined
    let frames = 0
    cancel = scheduleRivalStream(
      5,
      {
        sendSnapshot: () => {
          sends.push('snapshot')
          return true
        },
        sendLiveFrame: () => {
          sends.push(`live:${frames++}`)
          cancel!()
          return true
        },
        isLive: () => true,
      },
      1,
    )
    clock.advance(RIVAL_LIVE_MATCH.frames[0]!.delayMs)
    expect(sends).toEqual(['snapshot', 'live:0'])
    clock.runAll()
    expect(sends).toEqual(['snapshot', 'live:0'])
    expect(clock.pendingCount()).toBe(0)
  })

  test('isLive false stops promptly with no leak', () => {
    clock = installFakeClock()
    const sends: string[] = []
    let live = true
    let frames = 0
    const cancel = scheduleRivalStream(
      5,
      {
        sendSnapshot: () => {
          sends.push('snapshot')
          return true
        },
        sendLiveFrame: () => {
          sends.push(`live:${frames++}`)
          if (frames >= 2) live = false
          return true
        },
        isLive: () => live,
      },
      1,
    )
    void cancel
    clock.runAll()
    expect(sends).toEqual(['snapshot', 'live:0', 'live:1'])
    expect(clock.pendingCount()).toBe(0)
  })

  test('send failures and throwing guards fail closed with no timer leak', () => {
    clock = installFakeClock()
    // Snapshot refusal: no frames follow.
    const refused: string[] = []
    scheduleRivalStream(
      5,
      {
        sendSnapshot: () => {
          refused.push('snapshot')
          return false
        },
        sendLiveFrame: () => {
          refused.push('live')
          return true
        },
        isLive: () => true,
      },
      1,
    )
    clock.runAll()
    expect(refused).toEqual(['snapshot'])
    expect(clock.pendingCount()).toBe(0)
    // Live refusal stops after one frame.
    const stopped: string[] = []
    scheduleRivalStream(
      5,
      {
        sendSnapshot: () => {
          stopped.push('snapshot')
          return true
        },
        sendLiveFrame: () => {
          stopped.push('live')
          return false
        },
        isLive: () => true,
      },
      1,
    )
    clock.runAll()
    expect(stopped).toEqual(['snapshot', 'live'])
    expect(clock.pendingCount()).toBe(0)
    // Throwing callbacks settle without escaping.
    for (const throwing of [
      {
        sendSnapshot: () => {
          throw new Error('boom')
        },
        sendLiveFrame: () => true,
        isLive: () => true,
      },
      {
        sendSnapshot: () => true,
        sendLiveFrame: () => {
          throw new Error('boom')
        },
        isLive: () => true,
      },
      {
        sendSnapshot: () => true,
        sendLiveFrame: () => true,
        isLive: () => {
          throw new Error('boom')
        },
      },
    ]) {
      scheduleRivalStream(5, throwing as never, 1)
      clock.runAll()
      expect(clock.pendingCount()).toBe(0)
    }
  })

  test('replaced match is not torn down by a stale cancel', () => {
    clock = installFakeClock()
    const aSends: string[] = []
    const bSends: string[] = []
    const cancelA = scheduleRivalStream(21, unitCallbacks({ sends: aSends }), 1)
    const cancelB = scheduleRivalStream(22, unitCallbacks({ sends: bSends }), 1)
    void cancelB
    cancelA()
    cancelA()
    clock.runAll()
    expect(aSends).toEqual([])
    expect(bSends.length).toBe(1 + RIVAL_LIVE_MATCH.frames.length)
    expect(clock.pendingCount()).toBe(0)
  })

  test('invalid inputs throw before any timer', () => {
    clock = installFakeClock()
    const good = { sendSnapshot: () => true, sendLiveFrame: () => true, isLive: () => true }
    expect(() => scheduleRivalStream(-1, good)).toThrow(RangeError)
    expect(() => scheduleRivalStream(1, null as never)).toThrow(TypeError)
    expect(() => scheduleRivalStream(1, { ...good, sendSnapshot: 1 as never })).toThrow(TypeError)
    expect(() => scheduleRivalStream(1, good, -1)).toThrow(RangeError)
    expect(() => scheduleRivalStream(1, good, 60001)).toThrow(RangeError)
    expect(clock.pendingCount()).toBe(0)
  })
})

const HEXID = (n: number) => String(n).padStart(24, '0')

function qpClient(server: ReturnType<typeof createRibbonServer>, token: string) {
  const messages: Uint8Array[] = []
  const socket: RibbonSocket & { closed?: number } = {
    data: {},
    send(data) {
      messages.push(new Uint8Array(data))
    },
    close(code) {
      this.closed = code
    },
  }
  server.websocket.open(socket)
  server.websocket.message(socket, new Uint8Array([25]))
  let id = 0
  const send = (cmd: number, data: unknown) =>
    server.websocket.message(socket, encodeRibbonCommand(cmd, data, ++id))
  const sendRaw = (body: Uint8Array, cmd = 62) => {
    const n = ++id
    server.websocket.message(socket, new Uint8Array([0xab, n >>> 16, n >>> 8, n, cmd, ...body]))
  }
  send(210, { token })
  const safeCommands = () =>
    messages
      .filter((x) => (x[0]! & 63) === 43)
      .map((m) => {
        try {
          return decodeRibbonPacket(m)
        } catch {
          return undefined
        }
      })
      .filter((p) => p !== undefined)
  return { socket, messages, send, sendRaw, commands: safeCommands }
}

function qpGameId(peer: ReturnType<typeof qpClient>): number {
  const humans = peer
    .commands()
    .filter((p) => p.command === 63 && (p.data as any)?.player?.userid !== RIVAL_BOT_USERID)
  return (humans.at(-1)!.data as { player: { gameid: number } }).player.gameid
}

function countCommand(peer: ReturnType<typeof qpClient>, cmd: number): number {
  return peer.commands().filter((p) => p.command === cmd).length
}

function hasCommand(peer: ReturnType<typeof qpClient>, cmd: number): boolean {
  return peer.commands().some((p) => p.command === cmd)
}

function reencodeGameId(body: Uint8Array, newId: number): Uint8Array {
  const tag = body[0]
  let off: number | undefined
  if (tag === 0xc7) off = 2
  else if (tag === 0xc8) off = 3
  else if (tag === 0xc9) off = 5
  else if (tag !== undefined && tag >= 0xd4 && tag <= 0xd8) off = 1
  else return body
  if (body[off] !== 10 || body.length < off + 3) return body
  const out = new Uint8Array(body)
  const preserve = body[off + 2]! & 0x07
  out[off + 1] = (newId >>> 5) & 0xff
  out[off + 2] = ((newId & 0x1f) << 3) | preserve
  return out
}

describe('qp rival cancellation (room lifecycle)', () => {
  test('throwing clearTimeout leaves both retired callbacks inert', () => {
    clock = installFakeClock()
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 1 })
    const peer = qpClient(server, HEXID(1))
    peer.send(129, 'X-QP')
    peer.send(48, { mods: [], tutorial: true })
    expect(clock.pendingCount()).toBe(2)
    globalThis.clearTimeout = (() => {
      throw new Error('timer failure')
    }) as typeof clearTimeout
    expect(() => peer.send(131, null)).not.toThrow()
    const sent = peer.messages.length
    expect(clock.pendingCount()).toBe(2)
    clock.runAll()
    expect(clock.pendingCount()).toBe(0)
    expect(peer.messages.length).toBe(sent)
  })

  test('backward clock adjustment keeps scoreboard callbacks safe', () => {
    clock = installFakeClock()
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 1 })
    const peer = qpClient(server, HEXID(1))
    peer.send(129, 'X-QP')
    peer.send(48, { mods: [], tutorial: true })
    const now = Date.now
    try {
      const before = now()
      Date.now = () => before - 60000
      expect(() => clock!.advance(2000)).not.toThrow()
      expect(countCommand(peer, 61)).toBe(1)
    } finally {
      Date.now = now
    }
    peer.send(131, null)
    expect(clock.pendingCount()).toBe(0)
  })

  test('malformed injected scoreboard identity stops the score loop without throwing', () => {
    clock = installFakeClock()
    const user = { id: HEXID(1), username: 'initial' }
    const server = createRibbonServer({
      experimentalGameSetup: true,
      qpRivalDelayScale: 1,
      authenticate: () => user,
    })
    const peer = qpClient(server, HEXID(1))
    peer.send(129, 'X-QP')
    peer.send(48, { mods: [], tutorial: true })
    user.username = ''
    expect(() => clock!.advance(2000)).not.toThrow()
    expect(countCommand(peer, 61)).toBe(0)
    peer.send(131, null)
    expect(clock.pendingCount()).toBe(0)
  })

  test('zero replay delay does not spin the recurring scoreboard', () => {
    clock = installFakeClock()
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 0 })
    const peer = qpClient(server, HEXID(1))
    peer.send(129, 'X-QP')
    const baseline = clock.pendingCount()
    peer.send(48, { mods: [], tutorial: true })
    clock.advance(0)
    const initial = countCommand(peer, 61)
    expect(initial).toBe(1)
    clock.advance(49)
    expect(countCommand(peer, 61)).toBe(initial)
    clock.advance(1)
    expect(countCommand(peer, 61)).toBe(initial + 1)
    peer.send(131, null)
    expect(clock.pendingCount()).toBe(baseline)
  })

  test('100 start/abort cycles leave zero pending and no post-cancel sends', () => {
    clock = installFakeClock()
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 60000 })
    const a = qpClient(server, HEXID(1))
    const b = qpClient(server, HEXID(2))
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    const baseline = clock.pendingCount()
    for (let i = 0; i < 100; i++) {
      a.send(48, { mods: [], tutorial: true })
      expect(qpGameId(a)).toBeGreaterThanOrEqual(1)
      // Rival snapshot timer + live scoreboard timer.
      expect(clock.pendingCount()).toBe(baseline + 2)
      a.send(131, null)
      expect(clock.pendingCount()).toBe(baseline)
      const before = a.messages.length + b.messages.length
      clock.runAll()
      expect(a.messages.length + b.messages.length).toBe(before)
      expect(countCommand(a, 65)).toBe(0)
    }
    expect(clock.pendingCount()).toBe(baseline)
  })

  test('abort, leave, disconnect and spectator each cancel promptly', () => {
    clock = installFakeClock()
    // Abort.
    {
      const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 60000 })
      const a = qpClient(server, HEXID(11))
      const b = qpClient(server, HEXID(12))
      a.send(129, 'X-QP')
      b.send(129, 'X-QP')
      const baseline = clock.pendingCount()
      a.send(48, { mods: [], tutorial: true })
      expect(clock.pendingCount()).toBe(baseline + 2)
      a.send(131, null)
      expect(clock.pendingCount()).toBe(baseline)
      const before = a.messages.length
      clock.runAll()
      expect(a.messages.length).toBe(before)
    }
    // Leave (cmd 130).
    {
      const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 60000 })
      const a = qpClient(server, HEXID(21))
      const b = qpClient(server, HEXID(22))
      a.send(129, 'X-QP')
      b.send(129, 'X-QP')
      const baseline = clock.pendingCount()
      a.send(48, { mods: [], tutorial: true })
      expect(clock.pendingCount()).toBe(baseline + 2)
      a.send(130, null)
      expect(clock.pendingCount()).toBe(baseline)
      clock.runAll()
    }
    // Disconnect (socket close) retires the session.
    {
      const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 60000 })
      const a = qpClient(server, HEXID(31))
      const b = qpClient(server, HEXID(32))
      a.send(129, 'X-QP')
      b.send(129, 'X-QP')
      const baseline = clock.pendingCount()
      a.send(48, { mods: [], tutorial: true })
      expect(clock.pendingCount()).toBe(baseline + 2)
      server.websocket.close(a.socket)
      expect(clock.pendingCount()).toBe(baseline)
      clock.runAll()
    }
    // Spectator switch retires when only the bot stays active.
    {
      const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 60000 })
      const a = qpClient(server, HEXID(41))
      const b = qpClient(server, HEXID(42))
      a.send(129, 'X-QP')
      b.send(129, 'X-QP')
      const baseline = clock.pendingCount()
      a.send(48, { mods: [], tutorial: true })
      expect(clock.pendingCount()).toBe(baseline + 2)
      a.send(145, 'spectator')
      expect(clock.pendingCount()).toBe(baseline)
      const before = b.messages.length
      clock.runAll()
      expect(b.messages.length).toBe(before)
    }
    expect(clock.pendingCount()).toBe(0)
  })

  test('explicit forfeit and human terminal cancel without extra sends', () => {
    clock = installFakeClock()
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 60000 })
    const a = qpClient(server, HEXID(51))
    const b = qpClient(server, HEXID(52))
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    const baseline = clock.pendingCount()
    a.send(48, { mods: [], tutorial: true })
    const gid = qpGameId(a)
    expect(clock.pendingCount()).toBe(baseline + 2)
    a.send(50, null)
    expect(clock.pendingCount()).toBe(baseline)
    const before = a.messages.length + b.messages.length
    clock.runAll()
    expect(a.messages.length + b.messages.length).toBe(before)
    // Restart works after the forfeit retire (no guard escalation).
    b.send(48, { mods: [], tutorial: false })
    expect(qpGameId(b)).toBe(gid + 2)
    expect(clock.pendingCount()).toBe(baseline + 2)
    // Human terminal retires the replacement without inventing a result.
    const topout = reencodeGameId(
      Uint8Array.from(Buffer.from('c70e0a0008000091c7060d50000020abcd', 'hex')),
      qpGameId(b),
    )
    b.sendRaw(topout)
    expect(hasCommand(b, 57)).toBe(false)
    expect(clock.pendingCount()).toBe(baseline)
    const afterTerminal = a.messages.length + b.messages.length
    clock.runAll()
    expect(a.messages.length + b.messages.length).toBe(afterTerminal)
    expect(countCommand(b, 65)).toBe(0)
  })

  test('reentrant terminal delivery keeps the new tower session alive', () => {
    clock = installFakeClock()
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 60000 })
    const a = qpClient(server, HEXID(61))
    const observer = qpClient(server, HEXID(62))
    a.send(129, 'X-QP')
    observer.send(129, 'X-QP')
    const baseline = clock.pendingCount()
    a.send(48, { mods: [], tutorial: true })
    const first = qpGameId(a)
    expect(clock.pendingCount()).toBe(baseline + 2)
    const original = observer.socket.send.bind(observer.socket)
    let started = false
    observer.socket.send = (packet) => {
      const result = original(packet)
      if (!started && packet[4] === 62) {
        started = true
        observer.send(48, { mods: [], tutorial: false })
      }
      return result
    }
    const topout = reencodeGameId(
      Uint8Array.from(Buffer.from('c70e0a0008000091c7060d50000020abcd', 'hex')),
      first,
    )
    a.sendRaw(topout)
    observer.socket.send = original
    expect(started).toBe(true)
    // Old stream is gone; only the replacement holds timers.
    expect(clock.pendingCount()).toBe(baseline + 2)
    const replacement = qpGameId(observer)
    expect(replacement).toBe(first + 2)
    // Bounded advance fires only the replacement snapshot; no stale teardown.
    const firstDelay = RIVAL_LIVE_MATCH.frames[0]!.delayMs * 60000
    clock.advance(firstDelay)
    const snapshots = observer.commands().filter((p) => p.command === 65)
    expect(snapshots.length).toBe(1)
    const snapshot = snapshots.at(-1)!.data as { gameid: number }
    expect(snapshot.gameid).toBe(replacement + 1)
    observer.send(131, null)
    expect(clock.pendingCount()).toBe(baseline)
  })

  test('failed 63 send retires without leaking the rival timer', () => {
    clock = installFakeClock()
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 60000 })
    const a = qpClient(server, HEXID(71))
    const b = qpClient(server, HEXID(72))
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    const baseline = clock.pendingCount()
    let calls = 0
    const original = a.socket.send.bind(a.socket)
    a.socket.send = (packet) => {
      calls++
      // Fail the first game.replay.enter delivery.
      if (calls === 1) return 0
      return original(packet)
    }
    a.send(48, { mods: [], tutorial: true })
    a.socket.send = original
    expect(clock.pendingCount()).toBe(baseline)
    clock.runAll()
    expect(countCommand(a, 65)).toBe(0)
  })

  test('rival live replay carries the Ribbon replay command before its extension', () => {
    clock = installFakeClock()
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 1 })
    const peer = qpClient(server, HEXID(80))
    peer.send(129, 'X-QP')
    peer.send(48, { mods: [], tutorial: true })
    clock.advance(RIVAL_LIVE_MATCH.frames[0]!.delayMs)
    const replays = peer.messages.filter(
      (packet) => packet.length > 6 && (packet[0]! & 63) === 43 && packet[4] === 62,
    )
    expect(replays.length).toBe(1)
    const tag = replays[0]![5]!
    expect((tag >= 0xc7 && tag <= 0xc9) || (tag >= 0xd4 && tag <= 0xd8)).toBe(true)
    const expected = rewriteExt10GameId(
      Buffer.from(RIVAL_LIVE_MATCH.frames[0]!.b64, 'base64'),
      qpGameId(peer) + 1,
    )
    // Compare only a boolean so opaque HAR-derived bytes are never test output.
    expect(Buffer.from(replays[0]!.subarray(5)).equals(Buffer.from(expected))).toBe(true)
    peer.send(131, null)
    expect(clock.pendingCount()).toBe(0)
  })

  test('all rival replay frames retain their stamped opaque bodies and order', () => {
    clock = installFakeClock()
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 1 })
    const peer = qpClient(server, HEXID(80))
    peer.send(129, 'X-QP')
    peer.send(48, { mods: [], tutorial: true })
    const rivalGameId = qpGameId(peer) + 1
    clock.advance(120000)
    const replays = peer.messages.filter(
      (packet) => packet.length > 6 && (packet[0]! & 63) === 43 && packet[4] === 62,
    )
    expect(replays.length).toBe(RIVAL_LIVE_MATCH.frames.length)
    let previousId = 0
    for (let i = 0; i < replays.length; i++) {
      const packet = replays[i]!
      const messageId = (packet[1]! << 16) | (packet[2]! << 8) | packet[3]!
      expect(messageId > previousId).toBe(true)
      previousId = messageId
      const expected = rewriteExt10GameId(
        Buffer.from(RIVAL_LIVE_MATCH.frames[i]!.b64, 'base64'),
        rivalGameId,
      )
      // Compare booleans only; never put opaque recorded bytes in test output.
      expect(Buffer.from(packet.subarray(5)).equals(Buffer.from(expected))).toBe(true)
    }
    peer.send(131, null)
    expect(clock.pendingCount()).toBe(0)
  })

  test('normal pacing keeps snapshot/frame order then abort settles both timers', () => {
    clock = installFakeClock()
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 1 })
    const a = qpClient(server, HEXID(81))
    const b = qpClient(server, HEXID(82))
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    const baseline = clock.pendingCount()
    a.send(48, { mods: [], tutorial: true })
    const gid = qpGameId(a)
    expect(clock.pendingCount()).toBe(baseline + 2)
    // Bounded advance: snapshot + first live frame only, score push untouched.
    clock.advance(RIVAL_LIVE_MATCH.frames[0]!.delayMs)
    const snapshots = a.commands().filter((p) => p.command === 65)
    expect(snapshots.length).toBe(1)
    expect(snapshots[0]!.data).toMatchObject({ gameid: gid + 1 })
    // Abort settles both the replay stream and the scoreboard timer.
    a.send(131, null)
    expect(clock.pendingCount()).toBe(baseline)
    const before = a.messages.length + b.messages.length
    clock.runAll()
    expect(a.messages.length + b.messages.length).toBe(before)
    // Replacement starts cleanly after abort (no guard escalation).
    a.send(48, { mods: [], tutorial: true })
    expect(qpGameId(a)).toBe(gid + 2)
    expect(clock.pendingCount()).toBe(baseline + 2)
    a.send(131, null)
    expect(clock.pendingCount()).toBe(baseline)
  })

  test('abort stops the live scoreboard loop: no 61 after cancel', () => {
    clock = installFakeClock()
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 1 })
    const a = qpClient(server, HEXID(91))
    const b = qpClient(server, HEXID(92))
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    const baseline = clock.pendingCount()
    a.send(48, { mods: [], tutorial: true })
    expect(clock.pendingCount()).toBe(baseline + 2)
    // Bounded advance past the first score push: snapshot present, 61 alive.
    clock.advance(2500)
    expect(countCommand(a, 65)).toBe(1)
    const pushed = countCommand(a, 61)
    expect(pushed).toBeGreaterThanOrEqual(1)
    a.send(131, null)
    expect(clock.pendingCount()).toBe(baseline)
    clock.advance(120000)
    expect(countCommand(a, 61)).toBe(pushed)
    expect(countCommand(a, 65)).toBe(1)
    // Restart re-arms a fresh loop for the new generation.
    a.send(48, { mods: [], tutorial: true })
    expect(clock.pendingCount()).toBe(baseline + 2)
    clock.advance(2500)
    expect(countCommand(a, 61)).toBeGreaterThan(pushed)
    a.send(131, null)
    expect(clock.pendingCount()).toBe(baseline)
  })

  test('a scoreboard callback cannot rearm an old generation after reentrant restart', () => {
    clock = installFakeClock()
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 1 })
    const a = qpClient(server, HEXID(95))
    const b = qpClient(server, HEXID(96))
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    const baseline = clock.pendingCount()
    a.send(48, { mods: [], tutorial: true })
    let restarted = false
    const original = a.socket.send.bind(a.socket)
    a.socket.send = (packet) => {
      try {
        if (!restarted && (packet[0]! & 63) === 43 && decodeRibbonPacket(packet)?.command === 61) {
          restarted = true
          a.send(131, null)
          b.send(48, { mods: [], tutorial: true })
        }
      } catch {
        // Replay extensions are not decoded by this helper.
      }
      return original(packet)
    }
    clock.advance(2000)
    a.socket.send = original
    expect(restarted).toBe(true)
    expect(clock.pendingCount()).toBe(baseline + 2)
    b.send(131, null)
    expect(clock.pendingCount()).toBe(baseline)
  })

  test('synchronous reentrant abort during start leaves no timer and allows restart', () => {
    clock = installFakeClock()
    const server = createRibbonServer({ experimentalGameSetup: true, qpRivalDelayScale: 60000 })
    const a = qpClient(server, HEXID(93))
    const b = qpClient(server, HEXID(94))
    a.send(129, 'X-QP')
    b.send(129, 'X-QP')
    const baseline = clock.pendingCount()
    let intercepted = false
    const original = a.socket.send.bind(a.socket)
    a.socket.send = (packet) => {
      if (!intercepted) {
        intercepted = true
        // Reentrant abort while the first game.replay.enter is in flight,
        // before any rival/score timer is armed.
        a.send(131, null)
      }
      return original(packet)
    }
    a.send(48, { mods: [], tutorial: true })
    a.socket.send = original
    expect(intercepted).toBe(true)
    // The stale start scheduled nothing; the abort retired the session.
    expect(clock.pendingCount()).toBe(baseline)
    const before = a.messages.length + b.messages.length
    clock.runAll()
    expect(a.messages.length + b.messages.length).toBe(before)
    expect(countCommand(a, 65)).toBe(0)
    expect(countCommand(a, 61)).toBe(0)
    // Restart is healthy: timers arm for the new generation only.
    b.send(48, { mods: [], tutorial: false })
    expect(clock.pendingCount()).toBe(baseline + 2)
    clock.advance(RIVAL_LIVE_MATCH.frames[0]!.delayMs * 60000)
    expect(countCommand(b, 65)).toBe(1)
    b.send(131, null)
    expect(clock.pendingCount()).toBe(baseline)
  })
})
