import { createHash } from 'node:crypto'

export interface ZenProgress {
  map: string
  level: number
  progress: number
  score: number
  b2b: number
  cycle: number
}

export type SoloMode = '40l' | 'blitz'

export interface SoloRecord {
  id: string
  mode: SoloMode
  ts: string
  results: {
    stats: {
      finaltime: number
      score: number
      lines: number
      level: number
      piecesplaced: number
      inputs: number
      finesse?: { faults: number }
    }
    aggregatestats: { pps: number }
  }
}

export interface SoloStore {
  zen(userId: string): ZenProgress | undefined
  saveZen(userId: string, progress: ZenProgress): void
  saveRecord(userId: string, record: SoloRecord, replay: object): SoloRecord
  best(userId: string, mode: SoloMode): SoloRecord | undefined
  recent(userId: string): SoloRecord[]
  replay(userId: string, id: string): { record: SoloRecord; replay: unknown } | undefined
}

function object(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(value instanceof Map ? value : Object.entries(value))
  }
}

function number(value: unknown, min = 0, max = Number.MAX_SAFE_INTEGER): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max
}

export function parseZen(value: unknown): ZenProgress | undefined {
  const fields = object(value)
  if (!fields) return
  const { map, level, progress, score, b2b, cycle } = fields
  if (
    typeof map === 'string' &&
    map.length <= 2048 &&
    /^[ijloszt_#@]+(?:\?[ijloszt,]*){0,2}$/i.test(map) &&
    number(level, 1) &&
    Number.isSafeInteger(level) &&
    number(progress) &&
    number(score) &&
    Number.isSafeInteger(score) &&
    number(b2b, -1) &&
    Number.isSafeInteger(b2b) &&
    number(cycle, 1) &&
    Number.isSafeInteger(cycle)
  )
    return { map, level, progress, score, b2b, cycle }
}

export function parseSolo(userId: string, value: unknown) {
  const body = object(value)
  if (!body) return
  const { type } = body
  if (type !== '40l' && type !== 'blitz') return
  const replay = object(body.replay)
  const results = object(replay?.results)
  const stats = object(results?.stats)
  const aggregate = object(results?.aggregatestats)
  if (!replay || !stats || !aggregate || !object(replay.options)) return
  if (!number(replay.frames, 1) || !Array.isArray(replay.events)) return
  const { finaltime, score, lines, level, piecesplaced, inputs } = stats
  const { pps } = aggregate
  if (
    !number(finaltime, 1) ||
    !number(score) ||
    !number(lines) ||
    !number(level) ||
    !number(piecesplaced) ||
    !number(inputs) ||
    !number(pps) ||
    (type === '40l' && lines < 40)
  )
    return
  const faults = object(stats.finesse)?.faults
  let serialized: string
  try {
    serialized = JSON.stringify(replay, (_key, value: unknown) =>
      value instanceof Map ? Object.fromEntries(value) : value,
    )
  } catch {
    return
  }
  if (Buffer.byteLength(serialized) > 2 * 1024 * 1024) return
  const id = createHash('sha256')
    .update(JSON.stringify([userId, type, serialized]))
    .digest('hex')
    .slice(0, 24)
  const record: SoloRecord = {
    id,
    mode: type,
    ts: new Date().toISOString(),
    results: {
      stats: {
        finaltime,
        score,
        lines,
        level,
        piecesplaced,
        inputs,
        ...(number(faults) ? { finesse: { faults } } : {}),
      },
      aggregatestats: { pps },
    },
  }
  const normalized = object(JSON.parse(serialized))
  if (normalized) return { record, replay: normalized }
}
