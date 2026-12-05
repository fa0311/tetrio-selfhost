import { describe, expect, test } from 'bun:test'
import {
  inspectReplayIGEHeaders as publicIGEInspector,
  inspectReplayTargetEvents as publicTargetInspector,
} from './index'
import {
  detectReplayEndReason,
  FRAME_TYPES,
  GAMEOVER_REASONS,
  IGE_EVENT_TYPES,
  inspectReplayIGEHeaders,
  inspectReplayTargetEvents,
} from '@tetrio-selfhost/compatible-api/replay-end'

const hex = (s: string): Uint8Array => Uint8Array.from(Buffer.from(s, 'hex'))
const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) {
    out.set(p, at)
    at += p.length
  }
  return out
}

/** Minimal MSB-first bit writer (test-only synthetic fixture builder). */
function bitWriter() {
  const bytes: number[] = [0]
  let bits = 0
  const put = (value: number, width: number) => {
    if (!Number.isInteger(value) || value < 0 || value >= 2 ** width)
      throw new RangeError(`Unrepresentable ${value} in ${width} bits`)
    for (let i = width - 1; i >= 0; i--) {
      while (bytes.length * 8 <= bits) bytes.push(0)
      if (Math.floor(value / 2 ** i) % 2 !== 0) bytes[bits >>> 3]! |= 1 << (7 - (bits % 8))
      bits++
    }
  }
  return {
    put,
    dint(value: number, min: number, max: number) {
      if (!Number.isInteger(value) || value < 0 || value >= 2 ** max)
        throw new RangeError(`Unrepresentable DInt ${value}`)
      put(value >= 2 ** min ? 1 : 0, 1)
      put(value, value >= 2 ** min ? max : min)
    },
    bytes(): Uint8Array {
      return Uint8Array.from(bytes)
    },
  }
}

const frameIndex = (kind: string): number => {
  const i = FRAME_TYPES.indexOf(kind as (typeof FRAME_TYPES)[number])
  if (i < 0) throw new Error(`Unknown frame kind ${kind}`)
  return i + 1
}
const gorIndex = (reason: string | null): number => {
  const i = (GAMEOVER_REASONS as readonly unknown[]).indexOf(reason)
  if (i < 0) throw new Error(`Unknown reason ${reason}`)
  return i + 1
}

const msgpackExt8 = (type: number, payload: Uint8Array): Uint8Array =>
  concat(Uint8Array.of(0xc7, payload.length, type), payload)
const msgpackExt16 = (type: number, payload: Uint8Array): Uint8Array => {
  const out = new Uint8Array([0xc8, payload.length >>> 8, payload.length & 255, type])
  return concat(out, payload)
}

/** ext13 frame payload: 4-bit type + canonical DInt frame + optional extra bits. */
function framePayload(
  kind: string,
  frame: number,
  extra?: (w: ReturnType<typeof bitWriter>) => void,
): Uint8Array {
  const w = bitWriter()
  w.put(frameIndex(kind), 4)
  w.dint(frame, 18, 26)
  extra?.(w)
  return w.bytes()
}

function endPayload(frame: number, reason: string | null, success: boolean): Uint8Array {
  return framePayload('end', frame, (w) => {
    w.put(success ? 1 : 0, 1)
    w.put(gorIndex(reason), 4)
    // Opaque additional fields (killer/options/stats/... are never decoded).
    w.put(0xab, 8)
    w.put(0xcd, 8)
  })
}

function replayBody(gameid: number, provisioned: number, frames: Uint8Array[]): Uint8Array {
  const w = bitWriter()
  w.put(gameid, 13)
  w.dint(provisioned, 18, 26)
  const header = w.bytes()
  const items = frames.map((payload) => msgpackExt8(13, payload))
  const array = concat(Uint8Array.of(0x90 | items.length), ...items)
  return concat(msgpackExt8(10, concat(header, array)))
}

const topoutBody = (): Uint8Array =>
  replayBody(7, 100, [
    framePayload('start', 0),
    framePayload('keydown', 10),
    framePayload('keyup', 12),
    endPayload(20, 'topout', false),
  ])

describe('detectReplayEndReason offline fixtures', () => {
  test('captured empty replay (ext10 with empty array) has no terminal reason', () => {
    expect(detectReplayEndReason(hex('c7050afa10151790'))).toBeUndefined()
  })
  test('local ESC-forfeit prefix reports forfeit, without validating the redacted frame body', () => {
    // The outer/frame envelope and terminal prefix were observed in a local,
    // disconnected test; the remaining body is deliberately zero-filled and
    // is not a real replay or a validated end-state fixture.
    const body = new Uint8Array(316)
    body.set(hex('c801380a000801c991c8012f0d50039280'))
    expect(detectReplayEndReason(body)).toBe('forfeit')
  })
  test('captured ige-only replay (3 ext13 frames, no end) has no terminal reason', () => {
    expect(
      detectReplayEndReason(
        hex(
          'c7330afa10157b93c70d0d602ab093800a8bc7cfa002a2e0c70d0d602abe94800a8bcfcf6002a2e0c70b0d602ac095800aa4b000fcfc',
        ),
      ),
    ).toBeUndefined()
  })
})

describe('detectReplayEndReason synthetic replays', () => {
  test('normal replay without an end frame yields undefined', () => {
    const body = replayBody(1, 0, [
      framePayload('start', 0),
      framePayload('keydown', 10),
      framePayload('keyup', 12),
      framePayload('ige', 12),
    ])
    expect(detectReplayEndReason(body)).toBeUndefined()
  })
  test('empty array and missing end yield undefined', () => {
    const w = bitWriter()
    w.put(3, 13)
    w.dint(9, 18, 26)
    expect(
      detectReplayEndReason(concat(msgpackExt8(10, concat(w.bytes(), Uint8Array.of(0x90))))),
    ).toBeUndefined()
    expect(detectReplayEndReason(new Uint8Array(0))).toBeUndefined()
  })
  test('final topout end returns topout regardless of success flag', () => {
    expect(detectReplayEndReason(topoutBody())).toBe('topout')
    const won = replayBody(7, 100, [framePayload('start', 0), endPayload(20, 'topout', true)])
    expect(detectReplayEndReason(won)).toBe('topout')
  })
  test('other terminal reasons are reported so callers can gate on topout', () => {
    for (const reason of ['forfeit', 'winner', 'garbagesmash', 'disconnect'] as const) {
      const body = replayBody(2, 5, [framePayload('start', 0), endPayload(9, reason, false)])
      expect(detectReplayEndReason(body)).toBe(reason)
    }
    const nullReason = replayBody(2, 5, [framePayload('start', 0), endPayload(9, null, false)])
    expect(detectReplayEndReason(nullReason)).toBeNull()
  })
  test('equal counters are accepted but decreasing counters are rejected', () => {
    const same = replayBody(1, 1, [framePayload('ige', 12), endPayload(12, 'topout', false)])
    expect(detectReplayEndReason(same)).toBe('topout')
    const decreasing = replayBody(1, 1, [framePayload('ige', 50), endPayload(12, 'topout', false)])
    expect(detectReplayEndReason(decreasing)).toBeUndefined()
  })
  test('end must be the single final frame', () => {
    const middle = replayBody(1, 1, [endPayload(5, 'topout', false), framePayload('ige', 6)])
    expect(detectReplayEndReason(middle)).toBeUndefined()
    const two = replayBody(1, 1, [endPayload(5, 'topout', false), endPayload(6, 'forfeit', false)])
    expect(detectReplayEndReason(two)).toBeUndefined()
  })
  test('tolerates array16/ext16 framing of the same valid topout', () => {
    const frames = [framePayload('start', 0), endPayload(20, 'topout', false)].map((p) =>
      msgpackExt16(13, p),
    )
    const packed = concat(Uint8Array.of(0xdc, 0, 2), ...frames)
    const w = bitWriter()
    w.put(7, 13)
    w.dint(100, 18, 26)
    const body = concat(msgpackExt16(10, concat(w.bytes(), packed)))
    expect(detectReplayEndReason(body)).toBe('topout')
  })
})

describe('detectReplayEndReason rejects malformed input without throwing', () => {
  test('truncations of a valid topout yield undefined', () => {
    const valid = topoutBody()
    expect(valid.length).toBeGreaterThan(8)
    for (const cut of [1, 2, 5, valid.length - 1]) {
      expect(detectReplayEndReason(valid.subarray(0, valid.length - cut))).toBeUndefined()
    }
    // Truncated NetCodec headers inside ext payloads.
    expect(detectReplayEndReason(msgpackExt8(10, new Uint8Array([0x00])))).toBeUndefined()
    expect(detectReplayEndReason(replayBody(1, 1, [new Uint8Array([0x60])]))).toBeUndefined()
  })
  test('wrong MessagePack types and trailing bytes yield undefined', () => {
    const valid = topoutBody()
    expect(detectReplayEndReason(concat(valid, Uint8Array.of(0x00)))).toBeUndefined()
    // Outer map instead of ext10.
    expect(detectReplayEndReason(Uint8Array.of(0x80))).toBeUndefined()
    // Outer ext with the wrong type.
    const w = bitWriter()
    w.put(1, 13)
    w.dint(1, 18, 26)
    const other = concat(msgpackExt8(11, concat(w.bytes(), Uint8Array.of(0x90))))
    expect(detectReplayEndReason(other)).toBeUndefined()
    // Array element that is not ext13 (fixstr, map, record-style ext).
    const header = (() => {
      const h = bitWriter()
      h.put(1, 13)
      h.dint(1, 18, 26)
      return h.bytes()
    })()
    const badElements: Uint8Array[][] = [
      [Uint8Array.of(0x91, 0xa1, 0x61)],
      [Uint8Array.of(0x91, 0x80)],
      [msgpackExt8(14, framePayload('ige', 3))],
      [concat(Uint8Array.of(0x91), msgpackExt8(13, framePayload('ige', 3)), Uint8Array.of(0x00))],
    ]
    for (const [packed] of badElements) {
      expect(
        detectReplayEndReason(concat(msgpackExt8(10, concat(header, packed!)))),
      ).toBeUndefined()
    }
  })
  test('unknown table indexes, non-canonical DInts and nonzero padding yield undefined', () => {
    // Frame type index 0 (escape) and 9 (out of range for 8 entries).
    for (const typeBits of [0, 9]) {
      const w = bitWriter()
      w.put(typeBits, 4)
      w.dint(3, 18, 26)
      expect(detectReplayEndReason(replayBody(1, 1, [w.bytes()]))).toBeUndefined()
    }
    // Gameover index 0 and 13 (out of range for 12 entries).
    for (const gorBits of [0, 13]) {
      const w = bitWriter()
      w.put(frameIndex('end'), 4)
      w.dint(3, 18, 26)
      w.put(0, 1)
      w.put(gorBits, 4)
      w.put(0xff, 8)
      expect(detectReplayEndReason(replayBody(1, 1, [w.bytes()]))).toBeUndefined()
    }
    // Bare end prefix with no additional fields.
    const bare = framePayload('end', 3, (w) => {
      w.put(0, 1)
      w.put(gorIndex('topout'), 4)
    })
    expect(detectReplayEndReason(replayBody(1, 1, [bare]))).toBeUndefined()
    // Non-canonical DInt: max-width flag with a value that fits in min width.
    const nonCanonical = (() => {
      const w = bitWriter()
      w.put(frameIndex('ige'), 4)
      w.put(1, 1)
      w.put(7, 26)
      return w.bytes()
    })()
    expect(detectReplayEndReason(replayBody(1, 1, [nonCanonical]))).toBeUndefined()
    // Corrupting the outer gameid bits must not change end detection:
    // the gameid is opaque to terminal-reason scanning.
    const valid = topoutBody()
    const flip = valid.slice()
    flip[3]! ^= 0x01
    expect(detectReplayEndReason(flip)).toBe('topout')
    // Corrupting the array header into a non-array rejects the value.
    const broken = valid.slice()
    broken[7]! = 0x81
    expect(detectReplayEndReason(broken)).toBeUndefined()
  })
  test('non-Uint8Array input throws a TypeError', () => {
    expect(() => detectReplayEndReason('c7050afa10151790' as unknown as Uint8Array)).toThrow(
      TypeError,
    )
  })
})

describe('detectReplayEndReason fuzz bounded', () => {
  test('single-byte mutations and hostile lengths never throw and stay bounded', () => {
    const valid = topoutBody()
    let seed = 0x12345678
    const next = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 2 ** 32
    }
    const started = Date.now()
    for (let i = 0; i < 400; i++) {
      const mutated = valid.slice()
      mutated[Math.floor(next() * mutated.length)]! = Math.floor(next() * 256)
      const result = detectReplayEndReason(mutated)
      expect(
        result === undefined ||
          result === 'topout' ||
          (GAMEOVER_REASONS as readonly unknown[]).includes(result),
      ).toBe(true)
      const cut = valid.subarray(0, Math.floor(next() * valid.length))
      expect(() => detectReplayEndReason(cut)).not.toThrow()
    }
    // Hostile declared lengths far beyond the available bytes.
    expect(detectReplayEndReason(Uint8Array.of(0xc9, 0xff, 0xff, 0xff, 0xff, 10))).toBeUndefined()
    expect(
      detectReplayEndReason(
        concat(
          msgpackExt8(10, concat(bitWriterHeader(), Uint8Array.of(0xdd, 0xff, 0xff, 0xff, 0xff))),
        ),
      ),
    ).toBeUndefined()
    // Declared-but-absent frames cannot hang the scan.
    expect(Date.now() - started).toBeLessThan(5000)
    function bitWriterHeader(): Uint8Array {
      const h = bitWriter()
      h.put(1, 13)
      h.dint(1, 18, 26)
      return h.bytes()
    }
  })
})

/** Synthetic IGE encoder (test-only): ige header prefix + opaque tail. */
const igeIndex = (kind: string): number => {
  const i = (IGE_EVENT_TYPES as readonly string[]).indexOf(kind)
  if (i < 0) throw new Error(`Unknown IGE kind ${kind}`)
  return i + 1
}
function igePayload(
  replayFrame: number,
  eventId: number,
  eventFrame: number,
  kind: string,
  extra?: (w: ReturnType<typeof bitWriter>) => void,
): Uint8Array {
  return framePayload('ige', replayFrame, (w) => {
    w.dint(eventId, 8, 24)
    w.dint(eventFrame, 8, 24)
    w.put(igeIndex(kind), 3)
    extra?.(w)
  })
}
function igeBody(gameid: number, provisioned: number, frames: Uint8Array[]): Uint8Array {
  return replayBody(gameid, provisioned, frames)
}

describe('inspectReplayIGEHeaders captured fixture', () => {
  test('package entry point exports the same read-only inspector', () => {
    expect(publicIGEInspector).toBe(inspectReplayIGEHeaders)
  })
  const IGE_ONLY =
    'c7330afa10157b93c70d0d602ab093800a8bc7cfa002a2e0c70d0d602abe94800a8bcfcf6002a2e0c70b0d602ac095800aa4b000fcfc'
  test('ige-only synthetic-sanitized capture decodes headers only', () => {
    const found = inspectReplayIGEHeaders(hex(IGE_ONLY))
    expect(found).toEqual({
      gameid: 8002,
      provisioned: 5499,
      events: [
        { eventId: 147, eventFrame: 5399, replayFrame: 5464, type: 'targeted' },
        { eventId: 148, eventFrame: 5399, replayFrame: 5471, type: 'targeted' },
        { eventId: 149, eventFrame: 5449, replayFrame: 5472, type: 'target' },
      ],
    })
    // Evidence called out in the task: types and replay frames.
    expect(found!.events.map((e) => e.type)).toEqual(['targeted', 'targeted', 'target'])
    expect(found!.events.map((e) => e.replayFrame)).toEqual([5464, 5471, 5472])
  })
  test('empty array capture yields zero events with outer header', () => {
    expect(inspectReplayIGEHeaders(hex('c7050afa10151790'))).toEqual({
      gameid: 8002,
      provisioned: 5399,
      events: [],
    })
  })
  test(' captured ige-only replay has no terminal end (source behavior check)', () => {
    expect(detectReplayEndReason(hex(IGE_ONLY))).toBeUndefined()
  })
  test('read-only: input bytes are unchanged', () => {
    const body = hex(IGE_ONLY)
    const before = body.slice()
    inspectReplayIGEHeaders(body)
    expect(body).toEqual(before)
  })
  test('non-Uint8Array input throws a TypeError', () => {
    expect(() => inspectReplayIGEHeaders('c7050afa10151790' as unknown as Uint8Array)).toThrow(
      TypeError,
    )
  })
})

describe('inspectReplayIGEHeaders synthetic encoders', () => {
  test('all 7 event types round-trip', () => {
    const kinds = [...IGE_EVENT_TYPES]
    expect(kinds).toHaveLength(7)
    kinds.forEach((kind, i) => {
      const body = igeBody(5, 9, [igePayload(100 + i, 10 + i, 20 + i, kind)])
      const found = inspectReplayIGEHeaders(body)
      expect(found).toEqual({
        gameid: 5,
        provisioned: 9,
        events: [{ eventId: 10 + i, eventFrame: 20 + i, replayFrame: 100 + i, type: kind }],
      })
    })
  })
  test('frames of other types are skipped, zero events allowed', () => {
    const body = igeBody(1, 2, [
      framePayload('start', 0),
      framePayload('keydown', 3),
      framePayload('keyup', 4),
      endPayload(9, 'topout', false),
    ])
    expect(inspectReplayIGEHeaders(body)).toEqual({ gameid: 1, provisioned: 2, events: [] })
    // Empty array is also well-formed with zero events.
    const w = bitWriter()
    w.put(3, 13)
    w.dint(9, 18, 26)
    expect(
      inspectReplayIGEHeaders(concat(msgpackExt8(10, concat(w.bytes(), Uint8Array.of(0x90))))),
    ).toEqual({ gameid: 3, provisioned: 9, events: [] })
  })
  test('mixed ige and opaque frames preserve order', () => {
    const body = igeBody(7, 100, [
      framePayload('start', 0),
      igePayload(10, 1, 2, 'interaction'),
      framePayload('keydown', 10),
      igePayload(12, 300, 400, 'custom', (w) => {
        w.put(0xde, 8)
        w.put(0xad, 8)
      }),
      framePayload('full', 12),
    ])
    expect(inspectReplayIGEHeaders(body)).toEqual({
      gameid: 7,
      provisioned: 100,
      events: [
        { eventId: 1, eventFrame: 2, replayFrame: 10, type: 'interaction' },
        { eventId: 300, eventFrame: 400, replayFrame: 12, type: 'custom' },
      ],
    })
  })
  test('opaque tails do not affect headers (no full IGE/garbage validation claimed)', () => {
    // Same header prefix with different garbage tails decodes identically.
    // Only the leading (eventId, eventFrame, 3-bit type) prefix is decoded;
    // everything after it is opaque and never validated here.
    const a = igeBody(1, 1, [
      igePayload(50, 7, 8, 'kev', (w) => {
        w.put(0x00, 8)
      }),
    ])
    const b = igeBody(1, 1, [
      igePayload(50, 7, 8, 'kev', (w) => {
        w.put(0xff, 8)
        w.put(0x00, 8)
        w.put(0x11, 8)
      }),
    ])
    expect(inspectReplayIGEHeaders(a)).toEqual(inspectReplayIGEHeaders(b))
    expect(inspectReplayIGEHeaders(a)!.events).toHaveLength(1)
  })
  test('canonical max-width DInts are accepted (provisioned and eventFrame)', () => {
    // provisioned >= 2**18 forces the max-width flag; eventFrame 5399 >= 256
    // forces its max-width flag, as in the captured fixture.
    const body = igeBody(9, 300_000, [igePayload(5, 500, 5399, 'targeted')])
    expect(inspectReplayIGEHeaders(body)).toEqual({
      gameid: 9,
      provisioned: 300_000,
      events: [{ eventId: 500, eventFrame: 5399, replayFrame: 5, type: 'targeted' }],
    })
  })
  test('tolerates array16/ext16 and array32/ext32 framing of the same headers', () => {
    const frames = [igePayload(10, 1, 2, 'target'), framePayload('start', 10)]
    const packed16 = concat(
      Uint8Array.of(0xdc, 0, frames.length),
      ...frames.map((p) => msgpackExt16(13, p)),
    )
    const w16 = bitWriter()
    w16.put(7, 13)
    w16.dint(100, 18, 26)
    const body16 = concat(msgpackExt16(10, concat(w16.bytes(), packed16)))
    expect(inspectReplayIGEHeaders(body16)).toEqual({
      gameid: 7,
      provisioned: 100,
      events: [{ eventId: 1, eventFrame: 2, replayFrame: 10, type: 'target' }],
    })
    // array32/ext32 framing of the identical logical value.
    const array32 = concat(
      Uint8Array.of(
        0xdd,
        (frames.length >>> 24) & 255,
        (frames.length >>> 16) & 255,
        (frames.length >>> 8) & 255,
        frames.length & 255,
      ),
      ...frames.map((p) =>
        concat(
          Uint8Array.of(
            0xc9,
            (p.length >>> 24) & 255,
            (p.length >>> 16) & 255,
            (p.length >>> 8) & 255,
            p.length & 255,
            13,
          ),
          p,
        ),
      ),
    )
    const w32 = bitWriter()
    w32.put(7, 13)
    w32.dint(100, 18, 26)
    const inner32 = concat(w32.bytes(), array32)
    const body32 = concat(
      Uint8Array.of(
        0xc9,
        (inner32.length >>> 24) & 255,
        (inner32.length >>> 16) & 255,
        (inner32.length >>> 8) & 255,
        inner32.length & 255,
        10,
      ),
      inner32,
    )
    expect(inspectReplayIGEHeaders(body32)).toEqual({
      gameid: 7,
      provisioned: 100,
      events: [{ eventId: 1, eventFrame: 2, replayFrame: 10, type: 'target' }],
    })
  })
})

describe('inspectReplayIGEHeaders rejects malformed input without throwing', () => {
  test('zero and out-of-range table indexes yield undefined', () => {
    // Frame type index 0 (reserved) and 9 (only 8 entries).
    for (const typeBits of [0, 9, 15]) {
      const w = bitWriter()
      w.put(typeBits, 4)
      w.dint(3, 18, 26)
      expect(inspectReplayIGEHeaders(igeBody(1, 1, [w.bytes()]))).toBeUndefined()
    }
    // IGE event type index 0 (reserved); 3 bits only encode 0..7.
    const zeroEvent = framePayload('ige', 3, (w) => {
      w.dint(1, 8, 24)
      w.dint(2, 8, 24)
      w.put(0, 3)
      w.put(0xff, 8)
    })
    expect(inspectReplayIGEHeaders(igeBody(1, 1, [zeroEvent]))).toBeUndefined()
  })
  test('non-ige unknown envelopes yield undefined', () => {
    const header = (() => {
      const h = bitWriter()
      h.put(1, 13)
      h.dint(1, 18, 26)
      return h.bytes()
    })()
    // Wrong frame ext type.
    expect(
      inspectReplayIGEHeaders(
        concat(
          msgpackExt8(
            10,
            concat(
              header,
              concat(Uint8Array.of(0x91), msgpackExt8(14, igePayload(1, 1, 1, 'target'))),
            ),
          ),
        ),
      ),
    ).toBeUndefined()
    // Non-ext array element and trailing bytes.
    for (const packed of [
      Uint8Array.of(0x91, 0xa1, 0x61),
      concat(
        Uint8Array.of(0x91),
        msgpackExt8(13, igePayload(1, 1, 1, 'target')),
        Uint8Array.of(0x00),
      ),
    ]) {
      expect(
        inspectReplayIGEHeaders(concat(msgpackExt8(10, concat(header, packed)))),
      ).toBeUndefined()
    }
    // Wrong outer ext type and trailing bytes after outer.
    const valid = igeBody(1, 1, [igePayload(1, 1, 1, 'target')])
    expect(inspectReplayIGEHeaders(concat(valid, Uint8Array.of(0x00)))).toBeUndefined()
    const w = bitWriter()
    w.put(1, 13)
    w.dint(1, 18, 26)
    expect(
      inspectReplayIGEHeaders(concat(msgpackExt8(11, concat(w.bytes(), Uint8Array.of(0x90))))),
    ).toBeUndefined()
    expect(inspectReplayIGEHeaders(new Uint8Array(0))).toBeUndefined()
  })
  test('little-endian dynamic headers are rejected', () => {
    // Valid array16 uses big-endian length; a byte-swapped (little-endian)
    // length must not decode to the same headers.
    const frames = [igePayload(10, 1, 2, 'target'), framePayload('start', 10)]
    const good = concat(
      Uint8Array.of(0xdc, 0, frames.length),
      ...frames.map((p) => msgpackExt16(13, p)),
    )
    const w = bitWriter()
    w.put(7, 13)
    w.dint(100, 18, 26)
    const goodBody = concat(msgpackExt16(10, concat(w.bytes(), good)))
    expect(inspectReplayIGEHeaders(goodBody)!.events).toHaveLength(1)
    const badPacked = concat(
      Uint8Array.of(0xdc, frames.length, 0),
      ...frames.map((p) => msgpackExt16(13, p)),
    )
    const badBody = concat(msgpackExt16(10, concat(w.bytes(), badPacked)))
    expect(inspectReplayIGEHeaders(badBody)).toBeUndefined()
  })
  test('non-canonical DInts yield undefined', () => {
    // Max-width flag with a value that fits in the min width.
    const nonCanonicalFrame = (() => {
      const w = bitWriter()
      w.put(6, 4)
      w.put(1, 1)
      w.put(7, 26)
      return w.bytes()
    })()
    expect(inspectReplayIGEHeaders(igeBody(1, 1, [nonCanonicalFrame]))).toBeUndefined()
    for (const field of ['eventId', 'eventFrame'] as const) {
      const payload = framePayload('ige', 5, (w) => {
        if (field === 'eventId') {
          w.put(1, 1)
          w.put(7, 24)
          w.dint(9, 8, 24)
        } else {
          w.dint(9, 8, 24)
          w.put(1, 1)
          w.put(7, 24)
        }
        w.put(1, 3)
        w.put(0xff, 8)
      })
      expect(inspectReplayIGEHeaders(igeBody(1, 1, [payload]))).toBeUndefined()
    }
    // Non-canonical provisioned in the outer header.
    const w = bitWriter()
    w.put(1, 13)
    w.put(1, 1)
    w.put(9, 26)
    expect(
      inspectReplayIGEHeaders(concat(msgpackExt8(10, concat(w.bytes(), Uint8Array.of(0x90))))),
    ).toBeUndefined()
  })
  test('truncations of a valid ige replay yield undefined', () => {
    const valid = igeBody(7, 100, [
      igePayload(10, 1, 2, 'interaction'),
      igePayload(12, 3, 4, 'custom'),
    ])
    expect(valid.length).toBeGreaterThan(8)
    for (const cut of [1, 2, 5, valid.length - 1]) {
      expect(inspectReplayIGEHeaders(valid.subarray(0, valid.length - cut))).toBeUndefined()
    }
    // Bare ige prefix without the event header.
    const bare = framePayload('ige', 3)
    expect(inspectReplayIGEHeaders(igeBody(1, 1, [bare]))).toBeUndefined()
    // Cut inside the eventId DInt.
    const partial = framePayload('ige', 3, (w) => {
      w.put(0, 1)
      w.put(0x1, 4)
    })
    expect(inspectReplayIGEHeaders(igeBody(1, 1, [partial]))).toBeUndefined()
  })
  test('decreasing replay counters are rejected, equal counters accepted', () => {
    const same = igeBody(1, 1, [igePayload(12, 1, 1, 'target'), igePayload(12, 2, 2, 'target')])
    expect(inspectReplayIGEHeaders(same)!.events).toHaveLength(2)
    const decreasing = igeBody(1, 1, [
      igePayload(50, 1, 1, 'target'),
      igePayload(12, 2, 2, 'target'),
    ])
    expect(inspectReplayIGEHeaders(decreasing)).toBeUndefined()
    // Decrease across mixed ige/non-ige frames is also rejected.
    const mixedDecrease = igeBody(1, 1, [igePayload(50, 1, 1, 'target'), framePayload('start', 12)])
    expect(inspectReplayIGEHeaders(mixedDecrease)).toBeUndefined()
  })
})

describe('inspectReplayIGEHeaders bounds and fuzz', () => {
  test('hostile lengths and oversized bodies never throw and stay bounded', () => {
    const valid = igeBody(7, 100, [igePayload(10, 1, 2, 'target')])
    let seed = 0x1badf00d
    const next = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 2 ** 32
    }
    const started = Date.now()
    for (let i = 0; i < 400; i++) {
      const mutated = valid.slice()
      mutated[Math.floor(next() * mutated.length)]! = Math.floor(next() * 256)
      expect(() => inspectReplayIGEHeaders(mutated)).not.toThrow()
      const cut = valid.subarray(0, Math.floor(next() * valid.length))
      expect(() => inspectReplayIGEHeaders(cut)).not.toThrow()
    }
    // Hostile declared lengths far beyond available bytes.
    expect(inspectReplayIGEHeaders(Uint8Array.of(0xc9, 0xff, 0xff, 0xff, 0xff, 10))).toBeUndefined()
    const header = (() => {
      const h = bitWriter()
      h.put(1, 13)
      h.dint(1, 18, 26)
      return h.bytes()
    })()
    expect(
      inspectReplayIGEHeaders(
        concat(msgpackExt8(10, concat(header, Uint8Array.of(0xdd, 0xff, 0xff, 0xff, 0xff)))),
      ),
    ).toBeUndefined()
    // Declared frame count larger than the available bytes cannot allocate.
    const lying = concat(header, Uint8Array.of(0xdc, 0, 50))
    expect(inspectReplayIGEHeaders(concat(msgpackExt8(10, lying)))).toBeUndefined()
    // Body beyond the 2 MiB bound is rejected without scanning.
    expect(inspectReplayIGEHeaders(new Uint8Array(2 * 1024 * 1024 + 1))).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

describe('detectReplayEndReason behavior preserved', () => {
  test('existing terminal detection is unchanged by header inspection', () => {
    // Same synthetic topout used above for detectReplayEndReason.
    const body = replayBody(7, 100, [
      framePayload('start', 0),
      framePayload('keydown', 10),
      framePayload('keyup', 12),
      endPayload(20, 'topout', false),
    ])
    expect(detectReplayEndReason(body)).toBe('topout')
    expect(detectReplayEndReason(hex('c7050afa10151790'))).toBeUndefined()
    // IGE inspection and end detection agree on shared envelopes.
    const mixed = replayBody(1, 1, [framePayload('start', 0), endPayload(9, 'forfeit', false)])
    expect(detectReplayEndReason(mixed)).toBe('forfeit')
    expect(inspectReplayIGEHeaders(mixed)).toEqual({ gameid: 1, provisioned: 1, events: [] })
  })
})

/** Synthetic `target`/`targeted` body encoders (test-only, mirror the observed schema). */
function targetPayload(
  replayFrame: number,
  eventId: number,
  eventFrame: number,
  targets: number[],
): Uint8Array {
  return framePayload('ige', replayFrame, (w) => {
    w.dint(eventId, 8, 24)
    w.dint(eventFrame, 8, 24)
    w.put(igeIndex('target'), 3)
    w.put(targets.length, 13)
    for (const t of targets) w.put(t, 13)
  })
}
function targetedPayload(
  replayFrame: number,
  eventId: number,
  eventFrame: number,
  value: boolean,
  targetGameid: number,
  targetFrame: number,
): Uint8Array {
  return framePayload('ige', replayFrame, (w) => {
    w.dint(eventId, 8, 24)
    w.dint(eventFrame, 8, 24)
    w.put(igeIndex('targeted'), 3)
    w.put(value ? 1 : 0, 1)
    w.put(targetGameid, 13)
    w.dint(targetFrame, 8, 24)
  })
}
function targetBody(gameid: number, provisioned: number, frames: Uint8Array[]): Uint8Array {
  return replayBody(gameid, provisioned, frames)
}

describe('inspectReplayTargetEvents captured fixture', () => {
  test('package entry point exports the target inspector', () => {
    expect(publicTargetInspector).toBe(inspectReplayTargetEvents)
  })
  const FIXTURE =
    'c7330afa10157b93c70d0d602ab093800a8bc7cfa002a2e0c70d0d602abe94800a8bcfcf6002a2e0c70b0d602ac095800aa4b000fcfc'
  test('captured bytes decode to the observed target events (entire values compared)', () => {
    const found = inspectReplayTargetEvents(hex(FIXTURE))
    expect(found).toEqual({
      gameid: 8002,
      provisioned: 5499,
      events: [
        {
          type: 'targeted',
          eventId: 147,
          eventFrame: 5399,
          replayFrame: 5464,
          value: false,
          targetGameid: 7998,
          targetFrame: 5399,
        },
        {
          type: 'targeted',
          eventId: 148,
          eventFrame: 5399,
          replayFrame: 5471,
          value: true,
          targetGameid: 7997,
          targetFrame: 5399,
        },
        {
          type: 'target',
          eventId: 149,
          eventFrame: 5449,
          replayFrame: 5472,
          targets: [7999],
        },
      ],
    })
    // Evidence called out alongside the fixture.
    expect(found!.events.map((e) => e.type)).toEqual(['targeted', 'targeted', 'target'])
    expect(found!.events.map((e) => (e.type === 'targeted' ? e.value : null))).toEqual([
      false,
      true,
      null,
    ])
    expect(found!.events.map((e) => (e.type === 'targeted' ? e.targetGameid : null))).toEqual([
      7998,
      7997,
      null,
    ])
    expect(found!.events.map((e) => (e.type === 'targeted' ? e.targetFrame : null))).toEqual([
      5399,
      5399,
      null,
    ])
    expect(found!.events.map((e) => (e.type === 'target' ? e.targets : null))).toEqual([
      null,
      null,
      [7999],
    ])
  })
  test('headers agree with the header-only inspector on the same bytes', () => {
    const headers = inspectReplayIGEHeaders(hex(FIXTURE))!
    const targets = inspectReplayTargetEvents(hex(FIXTURE))!
    expect(targets.gameid).toBe(headers.gameid)
    expect(targets.provisioned).toBe(headers.provisioned)
    expect(targets.events.map((e) => [e.eventId, e.eventFrame, e.replayFrame])).toEqual(
      headers.events.map((e) => [e.eventId, e.eventFrame, e.replayFrame]),
    )
  })
  test('captured bytes have no terminal end', () => {
    expect(detectReplayEndReason(hex(FIXTURE))).toBeUndefined()
  })
  test('read-only: input bytes are unchanged', () => {
    const body = hex(FIXTURE)
    const before = body.slice()
    inspectReplayTargetEvents(body)
    expect(body).toEqual(before)
  })
  test('non-Uint8Array input throws a TypeError', () => {
    expect(() => inspectReplayTargetEvents('c7330a' as unknown as Uint8Array)).toThrow(TypeError)
  })
})

describe('inspectReplayTargetEvents synthetic targets', () => {
  test('0, 1 and many targets round-trip', () => {
    const empty = targetBody(5, 9, [targetPayload(100, 10, 20, [])])
    expect(inspectReplayTargetEvents(empty)).toEqual({
      gameid: 5,
      provisioned: 9,
      events: [{ type: 'target', eventId: 10, eventFrame: 20, replayFrame: 100, targets: [] }],
    })
    const one = targetBody(5, 9, [targetPayload(101, 11, 21, [42])])
    expect(inspectReplayTargetEvents(one)!.events).toEqual([
      { type: 'target', eventId: 11, eventFrame: 21, replayFrame: 101, targets: [42] },
    ])
    const manyTargets = Array.from({ length: 64 }, (_, i) => (i * 131) % 8192)
    const many = targetBody(5, 9, [targetPayload(102, 12, 22, manyTargets)])
    expect(inspectReplayTargetEvents(many)!.events).toEqual([
      { type: 'target', eventId: 12, eventFrame: 22, replayFrame: 102, targets: manyTargets },
    ])
  })
  test('targeted false/true round-trip with boundary gameids', () => {
    const body = targetBody(1, 2, [
      targetedPayload(10, 1, 2, false, 0, 0),
      targetedPayload(11, 3, 4, true, 8191, 5),
    ])
    expect(inspectReplayTargetEvents(body)).toEqual({
      gameid: 1,
      provisioned: 2,
      events: [
        {
          type: 'targeted',
          eventId: 1,
          eventFrame: 2,
          replayFrame: 10,
          value: false,
          targetGameid: 0,
          targetFrame: 0,
        },
        {
          type: 'targeted',
          eventId: 3,
          eventFrame: 4,
          replayFrame: 11,
          value: true,
          targetGameid: 8191,
          targetFrame: 5,
        },
      ],
    })
  })
  test('mixed target/targeted preserve packet order', () => {
    const body = targetBody(7, 100, [
      framePayload('start', 0),
      targetedPayload(10, 1, 2, true, 100, 200),
      targetPayload(11, 2, 3, [7, 8]),
      targetedPayload(12, 3, 4, false, 9, 10),
    ])
    const found = inspectReplayTargetEvents(body)!
    expect(found.events.map((e) => e.type)).toEqual(['targeted', 'target', 'targeted'])
    expect(found.events[1]).toMatchObject({ targets: [7, 8] })
  })
  test('duplicates in the target list are preserved', () => {
    const body = targetBody(1, 1, [targetPayload(5, 1, 1, [9, 9, 9, 4, 9])])
    expect(inspectReplayTargetEvents(body)!.events).toEqual([
      { type: 'target', eventId: 1, eventFrame: 1, replayFrame: 5, targets: [9, 9, 9, 4, 9] },
    ])
  })
  test('byte-aligned count (3 targets) round-trips with zero padding', () => {
    // 60 header bits + 13 count + 3*13 gameids = 112 bits (14 bytes, no padding).
    const body = targetBody(1, 1, [targetPayload(9, 2, 3, [1, 2, 3])])
    expect(inspectReplayTargetEvents(body)!.events).toEqual([
      { type: 'target', eventId: 2, eventFrame: 3, replayFrame: 9, targets: [1, 2, 3] },
    ])
  })
  test('large dynamic counters round-trip (max-width DInts)', () => {
    const maxProv = 2 ** 26 - 1
    const maxFrame = 2 ** 26 - 1
    const maxEvent = 2 ** 24 - 1
    const body = targetBody(maxProv % 8192, maxProv, [
      targetedPayload(maxFrame, maxEvent, maxEvent, true, 8191, maxEvent),
      targetPayload(maxFrame, maxEvent, maxEvent, [8191, 0]),
    ])
    const found = inspectReplayTargetEvents(body)!
    expect(found.provisioned).toBe(maxProv)
    expect(found.events).toEqual([
      {
        type: 'targeted',
        eventId: maxEvent,
        eventFrame: maxEvent,
        replayFrame: maxFrame,
        value: true,
        targetGameid: 8191,
        targetFrame: maxEvent,
      },
      {
        type: 'target',
        eventId: maxEvent,
        eventFrame: maxEvent,
        replayFrame: maxFrame,
        targets: [8191, 0],
      },
    ])
  })
})

/** Size-agnostic body builder for large target lists (ext16/array16 as needed). */
function largeBody(gameid: number, provisioned: number, frames: Uint8Array[]): Uint8Array {
  const h = bitWriter()
  h.put(gameid, 13)
  h.dint(provisioned, 18, 26)
  const header = h.bytes()
  const items = frames.map((p) => (p.length < 256 ? msgpackExt8(13, p) : msgpackExt16(13, p)))
  const array =
    items.length < 16
      ? concat(Uint8Array.of(0x90 | items.length), ...items)
      : concat(Uint8Array.of(0xdc, items.length >>> 8, items.length & 255), ...items)
  const inner = concat(header, array)
  return inner.length < 256 ? msgpackExt8(10, inner) : msgpackExt16(10, inner)
}

describe('inspectReplayTargetEvents caps and alignment', () => {
  test('1024 targets per event accepted, 1025 rejected', () => {
    const okTargets = Array.from({ length: 1024 }, (_, i) => i % 8192)
    const ok = largeBody(1, 1, [targetPayload(10, 1, 1, okTargets)])
    expect(inspectReplayTargetEvents(ok)!.events[0]).toMatchObject({ targets: okTargets })
    const tooMany = Array.from({ length: 1025 }, (_, i) => i % 8192)
    expect(
      inspectReplayTargetEvents(largeBody(1, 1, [targetPayload(10, 1, 1, tooMany)])),
    ).toBeUndefined()
  })
  test('16384 total targets accepted, 16385 rejected', () => {
    const frames: Uint8Array[] = []
    for (let i = 0; i < 16; i++) {
      frames.push(
        targetPayload(
          100 + i,
          i + 1,
          i + 1,
          Array.from({ length: 1024 }, (_, j) => (i + j) % 8192),
        ),
      )
    }
    const ok = largeBody(1, 1, frames)
    expect(inspectReplayTargetEvents(ok)!.events).toHaveLength(16)
    const over = largeBody(1, 1, [...frames, targetPayload(200, 99, 99, [1])])
    expect(inspectReplayTargetEvents(over)).toBeUndefined()
  })
  test('count amplification (declared count beyond available bits) is rejected', () => {
    const amplified = framePayload('ige', 5, (w) => {
      w.dint(1, 8, 24)
      w.dint(2, 8, 24)
      w.put(igeIndex('target'), 3)
      w.put(500, 13)
      w.put(7, 13)
      w.put(8, 13)
    })
    expect(inspectReplayTargetEvents(targetBody(1, 1, [amplified]))).toBeUndefined()
    // Max 13-bit count with a tiny body must not hang or allocate.
    const huge = framePayload('ige', 5, (w) => {
      w.dint(1, 8, 24)
      w.dint(2, 8, 24)
      w.put(igeIndex('target'), 3)
      w.put(8191, 13)
    })
    expect(inspectReplayTargetEvents(targetBody(1, 1, [huge]))).toBeUndefined()
  })
  test('nonzero trailing padding for fully decoded bodies is rejected', () => {
    const validTarget = targetBody(1, 1, [targetPayload(9, 2, 3, [10])])
    const badTarget = validTarget.slice()
    // Single-target body ends with 2 zero pad bits; setting them is invalid.
    badTarget[badTarget.length - 1]! |= 0x03
    expect(inspectReplayTargetEvents(badTarget)).toBeUndefined()
    // Header-only inspection ignores opaque tails, so it still decodes.
    expect(inspectReplayIGEHeaders(badTarget)).toBeDefined()

    const validTargeted = targetBody(1, 1, [targetedPayload(9, 2, 3, false, 10, 11)])
    const badTargeted = validTargeted.slice()
    // Targeted bodies end with 5 zero pad bits.
    badTargeted[badTargeted.length - 1]! |= 0x1f
    expect(inspectReplayTargetEvents(badTargeted)).toBeUndefined()
    expect(inspectReplayIGEHeaders(badTargeted)).toBeDefined()
  })
  test('extra trailing bytes after a fully decoded body are rejected', () => {
    const withExtra = framePayload('ige', 9, (w) => {
      w.dint(2, 8, 24)
      w.dint(3, 8, 24)
      w.put(igeIndex('target'), 3)
      w.put(1, 13)
      w.put(10, 13)
      w.put(0xab, 8)
    })
    expect(inspectReplayTargetEvents(targetBody(1, 1, [withExtra]))).toBeUndefined()
    const targetedExtra = framePayload('ige', 9, (w) => {
      w.dint(2, 8, 24)
      w.dint(3, 8, 24)
      w.put(igeIndex('targeted'), 3)
      w.put(0, 1)
      w.put(10, 13)
      w.dint(11, 8, 24)
      w.put(0x00, 8)
    })
    expect(inspectReplayTargetEvents(targetBody(1, 1, [targetedExtra]))).toBeUndefined()
  })
})

describe('inspectReplayTargetEvents ignores other IGE types', () => {
  test('opaque tails of other types never affect target decoding', () => {
    const body = targetBody(7, 100, [
      framePayload('start', 0),
      igePayload(10, 1, 2, 'interaction'),
      targetedPayload(11, 2, 3, true, 55, 66),
      igePayload(12, 3, 4, 'kev', (w) => {
        w.put(0xff, 8)
        w.put(0x00, 8)
      }),
      igePayload(13, 4, 5, 'custom', (w) => {
        w.put(0xde, 8)
        w.put(0xad, 8)
      }),
      targetPayload(14, 5, 6, [1, 2]),
      igePayload(15, 6, 7, 'allow_targeting', (w) => {
        w.put(0x03, 8)
      }),
      framePayload('full', 15),
    ])
    expect(inspectReplayTargetEvents(body)).toEqual({
      gameid: 7,
      provisioned: 100,
      events: [
        {
          type: 'targeted',
          eventId: 2,
          eventFrame: 3,
          replayFrame: 11,
          value: true,
          targetGameid: 55,
          targetFrame: 66,
        },
        { type: 'target', eventId: 5, eventFrame: 6, replayFrame: 14, targets: [1, 2] },
      ],
    })
  })
  test('only other IGE types yields zero events', () => {
    const body = targetBody(1, 2, [igePayload(3, 1, 1, 'interaction'), igePayload(4, 2, 2, 'kev')])
    expect(inspectReplayTargetEvents(body)).toEqual({ gameid: 1, provisioned: 2, events: [] })
  })
})

describe('inspectReplayTargetEvents rejects malformed input without throwing', () => {
  test('container validation matches the header inspector', () => {
    expect(inspectReplayTargetEvents(new Uint8Array(0))).toBeUndefined()
    expect(inspectReplayTargetEvents(new Uint8Array(2 * 1024 * 1024 + 1))).toBeUndefined()
    const valid = targetBody(7, 100, [targetPayload(10, 1, 2, [3])])
    expect(valid.length).toBeGreaterThan(8)
    for (const cut of [1, 2, 5, valid.length - 1]) {
      expect(inspectReplayTargetEvents(valid.subarray(0, valid.length - cut))).toBeUndefined()
    }
    // Trailing outer bytes and wrong ext types.
    expect(inspectReplayTargetEvents(concat(valid, Uint8Array.of(0x00)))).toBeUndefined()
    const w = bitWriter()
    w.put(1, 13)
    w.dint(1, 18, 26)
    expect(
      inspectReplayTargetEvents(concat(msgpackExt8(11, concat(w.bytes(), Uint8Array.of(0x90))))),
    ).toBeUndefined()
    // Unknown frame indexes and non-ext elements.
    for (const typeBits of [0, 9]) {
      const bad = bitWriter()
      bad.put(typeBits, 4)
      bad.dint(3, 18, 26)
      expect(inspectReplayTargetEvents(targetBody(1, 1, [bad.bytes()]))).toBeUndefined()
    }
    // Unknown IGE event index 0 is rejected, never skipped.
    const zeroEvent = framePayload('ige', 3, (w2) => {
      w2.dint(1, 8, 24)
      w2.dint(2, 8, 24)
      w2.put(0, 3)
      w2.put(0xff, 8)
    })
    expect(inspectReplayTargetEvents(targetBody(1, 1, [zeroEvent]))).toBeUndefined()
    // Decreasing replay counters rejected, equal accepted.
    const same = targetBody(1, 1, [
      targetPayload(12, 1, 1, [2]),
      targetedPayload(12, 2, 2, false, 3, 4),
    ])
    expect(inspectReplayTargetEvents(same)!.events).toHaveLength(2)
    const decreasing = targetBody(1, 1, [
      targetPayload(50, 1, 1, [2]),
      targetedPayload(12, 2, 2, false, 3, 4),
    ])
    expect(inspectReplayTargetEvents(decreasing)).toBeUndefined()
  })
  test('non-canonical DInts yield undefined', () => {
    // Non-canonical replay frame.
    const badFrame = (() => {
      const ww = bitWriter()
      ww.put(6, 4)
      ww.put(1, 1)
      ww.put(7, 26)
      return ww.bytes()
    })()
    expect(inspectReplayTargetEvents(targetBody(1, 1, [badFrame]))).toBeUndefined()
    // Non-canonical eventId / eventFrame / targetFrame.
    for (const field of ['eventId', 'eventFrame'] as const) {
      const payload = framePayload('ige', 5, (w2) => {
        if (field === 'eventId') {
          w2.put(1, 1)
          w2.put(7, 24)
          w2.dint(9, 8, 24)
        } else {
          w2.dint(9, 8, 24)
          w2.put(1, 1)
          w2.put(7, 24)
        }
        w2.put(igeIndex('target'), 3)
        w2.put(0, 13)
      })
      expect(inspectReplayTargetEvents(targetBody(1, 1, [payload]))).toBeUndefined()
    }
    const badTargetFrame = framePayload('ige', 5, (w2) => {
      w2.dint(1, 8, 24)
      w2.dint(2, 8, 24)
      w2.put(igeIndex('targeted'), 3)
      w2.put(0, 1)
      w2.put(9, 13)
      w2.put(1, 1)
      w2.put(7, 24)
    })
    expect(inspectReplayTargetEvents(targetBody(1, 1, [badTargetFrame]))).toBeUndefined()
    // Truncated DInt inside a targeted body.
    const cutTargeted = framePayload('ige', 5, (w2) => {
      w2.put(0, 1)
      w2.put(0x1, 4)
    })
    expect(inspectReplayTargetEvents(targetBody(1, 1, [cutTargeted]))).toBeUndefined()
  })
})

describe('inspectReplayTargetEvents bounds and fuzz', () => {
  test('hostile lengths and mutations never throw and stay bounded', () => {
    const valid = targetBody(7, 100, [
      targetedPayload(10, 1, 2, true, 55, 66),
      targetPayload(12, 3, 4, [5, 6, 7]),
    ])
    let seed = 0x5eed
    const next = (): number => {
      seed = (seed * 1664525 + 1013904223) >>> 0
      return seed / 2 ** 32
    }
    const started = Date.now()
    for (let i = 0; i < 400; i++) {
      const mutated = valid.slice()
      mutated[Math.floor(next() * mutated.length)]! = Math.floor(next() * 256)
      expect(() => inspectReplayTargetEvents(mutated)).not.toThrow()
      const cut = valid.subarray(0, Math.floor(next() * valid.length))
      expect(() => inspectReplayTargetEvents(cut)).not.toThrow()
    }
    expect(
      inspectReplayTargetEvents(Uint8Array.of(0xc9, 0xff, 0xff, 0xff, 0xff, 10)),
    ).toBeUndefined()
    const header = (() => {
      const h = bitWriter()
      h.put(1, 13)
      h.dint(1, 18, 26)
      return h.bytes()
    })()
    expect(
      inspectReplayTargetEvents(
        concat(msgpackExt8(10, concat(header, Uint8Array.of(0xdd, 0xff, 0xff, 0xff, 0xff)))),
      ),
    ).toBeUndefined()
    const lying = concat(header, Uint8Array.of(0xdc, 0, 50))
    expect(inspectReplayTargetEvents(concat(msgpackExt8(10, lying)))).toBeUndefined()
    expect(Date.now() - started).toBeLessThan(5000)
  })
})

describe('inspectReplayTargetEvents regression', () => {
  test('header and terminal inspectors are byte-for-byte preserved', () => {
    const topout = replayBody(7, 100, [
      framePayload('start', 0),
      framePayload('keydown', 10),
      endPayload(20, 'topout', false),
    ])
    expect(detectReplayEndReason(topout)).toBe('topout')
    expect(inspectReplayIGEHeaders(topout)).toEqual({ gameid: 7, provisioned: 100, events: [] })
    expect(inspectReplayTargetEvents(topout)).toEqual({ gameid: 7, provisioned: 100, events: [] })
    expect(inspectReplayIGEHeaders(hex('c7050afa10151790'))).toEqual({
      gameid: 8002,
      provisioned: 5399,
      events: [],
    })
    expect(inspectReplayTargetEvents(hex('c7050afa10151790'))).toEqual({
      gameid: 8002,
      provisioned: 5399,
      events: [],
    })
    // Target bodies are opaque to the header inspector: flipping only the
    // fully decoded tail keeps headers identical while target decoding fails.
    const valid = targetBody(1, 1, [targetPayload(9, 2, 3, [10])])
    const beforeHeaders = inspectReplayIGEHeaders(valid)
    const bad = valid.slice()
    bad[bad.length - 1]! |= 0x03
    expect(inspectReplayIGEHeaders(bad)).toEqual(beforeHeaders)
    expect(inspectReplayTargetEvents(bad)).toBeUndefined()
  })
})
