import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseSync } from 'oxc-parser'
import { patchSelfReportedStatsTap } from './client'

/**
 * Single exact fixture mirroring the saved bundle's game-loop full-push
 * shape: one comma-chained `if(subframe=0,Pull(),!setoptions.noreplay)`
 * whose block advances the replay and pushes `PushEvent("full", Snapshot())`
 * on the `fullinterval` cadence.
 */
const FIXTURE =
  'const z=function(e){const t=e.gsm;' +
  'function p(){if(e.iom.IsSynced()){' +
  'if(t.subframe=0,e.esm.Pull(),!t.setoptions.noreplay){e.iom.replay.AdvanceFrame();' +
  'const n=e.iom.replay.frame-t.setoptions.fulloffset;' +
  '0!==n&&n%t.setoptions.fullinterval!=0||e.iom.replay.PushEvent("full",e.siom.Snapshot())}' +
  'if(e.esm.IsFallingBehind()){e.esm.AmountToCatchUp()}}}' +
  'return p}'

const GUARDS = [
  'location.hostname!=="tetr.io"',
  'e.iom.IsLocal()',
  '!e.c.IsServer()',
  'e.iom.replay._rollingTarget',
  'readyState===1',
  'new URL(',
  'host===location.host',
  'location.protocol',
  'protocol===(location.protocol==="https:"?"wss:":"ws:")',
  '/ribbon/',
  'send("game.score"',
  '"dsh-stats-v1"',
  'e.esm.gameid',
  'fullinterval',
  'fulloffset',
]

function parseClean(code: string): void {
  const parsed = parseSync('client.js', code)
  expect(parsed.errors).toEqual([])
}

describe('patchSelfReportedStatsTap', () => {
  test('applies exactly once to the single fixture and stays parsable', () => {
    const first = patchSelfReportedStatsTap(FIXTURE)
    expect(first.applied).toBe(true)
    expect(first.code).not.toBe(FIXTURE)
    for (const guard of GUARDS) expect(first.code).toContain(guard)
    // The original full push is retained, not replaced.
    expect(first.code).toContain('e.iom.replay.PushEvent("full",e.siom.Snapshot())')
    parseClean(first.code)
    // Already tapped: a second pass must fail closed without changes.
    const second = patchSelfReportedStatsTap(first.code)
    expect(second.applied).toBe(false)
    expect(second.code).toBe(first.code)
  })

  test('sends computed stats through the Ribbon wrapper on full cadence', () => {
    const patched = patchSelfReportedStatsTap(FIXTURE)
    expect(patched.applied).toBe(true)
    const sent: unknown[][] = []
    const socket = {
      _ws: {
        url: 'ws://127.0.0.1:43893/ribbon/local',
        readyState: 1,
        send: () => {
          throw new Error('raw socket used')
        },
      },
      send: (...args: unknown[]) => sent.push(args),
    }
    const location = new URL('http://127.0.0.1:43893')
    const game = {
      esm: {
        frame: 3600,
        gameid: 2,
        IsFallingBehind: () => false,
        Pull: () => {},
      },
      gsm: {
        subframe: 0,
        setoptions: { noreplay: false, fulloffset: 0, fullinterval: 300, zenith: false },
        stats: {
          zenith: { altitude: 23.4 },
          piecesplaced: 60,
          kills: 1,
          garbage: { attack: 25, cleared: 5, sent: 30, received: 11 },
        },
      },
      iom: {
        IsSynced: () => true,
        IsLocal: () => true,
        replay: {
          AdvanceFrame: () => {},
          PushEvent: () => {},
          _rollingTarget: socket,
        },
      },
      c: { IsServer: () => false },
      siom: { Snapshot: () => ({}) },
    }
    const build = new Function('location', 'URL', `${patched.code};return z`)(location, URL)
    build(game)()
    // apm=25/(3600/3600)=25, pps=60/(3600/60)=1,
    // vsscore=(25+5)/60*(60/60)*100=50.
    expect(sent).toEqual([['game.score', ['dsh-stats-v1', 2, 25, 1, 50, 1, 30, 11]]])
    // Off-cadence frames send nothing.
    game.esm.frame = 3601
    build(game)()
    expect(sent).toHaveLength(1)
    game.gsm.setoptions.zenith = true
    game.esm.frame = 3660
    build(game)()
    expect(sent.at(-1)).toEqual(['game.score', ['dsh-zenith-altitude-v1', 2, 23.4]])
    expect(sent).toHaveLength(2)
    // Foreign origins stay silent.
    socket._ws.url = 'ws://example.invalid/ribbon/local'
    game.esm.frame = 3900
    build(game)()
    expect(sent).toHaveLength(2)
  })

  test('rejects duplicates, absences, and unparsable input unchanged', () => {
    const duplicated = FIXTURE + FIXTURE
    const dup = patchSelfReportedStatsTap(duplicated)
    expect(dup.applied).toBe(false)
    expect(dup.code).toBe(duplicated)
    const missing = 'function p(){e.svm.Update()}'
    expect(patchSelfReportedStatsTap(missing)).toEqual({ code: missing, applied: false })
    const broken = 'function p(){!t.setoptions.noreplay){e.iom.replay.AdvanceFrame();'
    const brokenResult = patchSelfReportedStatsTap(broken)
    expect(brokenResult.applied).toBe(false)
    expect(brokenResult.code).toBe(broken)
  })

  test('rejects modified AST shapes without changing text', () => {
    const variants = [
      // Push kind renamed.
      FIXTURE.replace('PushEvent("full"', 'PushEvent("part"'),
      // Snapshot call renamed.
      FIXTURE.replace('e.siom.Snapshot()', 'e.siom.Capture()'),
      // noreplay gate renamed.
      FIXTURE.replace('!t.setoptions.noreplay', '!t.setoptions.replay'),
      // Same AST but different minified spacing breaks the exact anchor.
      FIXTURE.replace(
        'e.iom.replay.PushEvent("full",e.siom.Snapshot())',
        'e.iom.replay.PushEvent("full", e.siom.Snapshot())',
      ),
    ]
    for (const source of variants) {
      const result = patchSelfReportedStatsTap(source)
      expect(result.applied).toBe(false)
      expect(result.code).toBe(source)
    }
  })

  test('ignores the anchor inside comments and string literals', () => {
    const commentOnly =
      '// e.iom.replay.PushEvent("full",e.siom.Snapshot())\nfunction p(){return 1}'
    expect(patchSelfReportedStatsTap(commentOnly).applied).toBe(false)
    const stringOnly =
      'function p(){const s="e.iom.replay.PushEvent(\\"full\\",e.siom.Snapshot())";return s}'
    const stringResult = patchSelfReportedStatsTap(stringOnly)
    expect(stringResult.applied).toBe(false)
    expect(stringResult.code).toBe(stringOnly)
  })

  const snapshotPath = resolve(import.meta.dir, '../../../.tetrio-selfhost/client.json')
  test.skipIf(!existsSync(snapshotPath))('taps the current downloaded snapshot', async () => {
    const snapshot = await readFile(snapshotPath, 'utf8')
    const parsed = JSON.parse(snapshot) as {
      client?: { scripts?: Array<{ path?: string; source?: string }> }
    }
    const bundle = parsed.client?.scripts?.find((script) => script.path === '/js/tetrio.js')?.source
    expect(typeof bundle).toBe('string')
    if (typeof bundle !== 'string') throw new Error('Downloaded game bundle is missing')
    // No network and no credentials are involved: the bundle above came from
    // a local snapshot file only.
    const patched = patchSelfReportedStatsTap(bundle)
    expect(patched.applied).toBe(true)
    for (const guard of GUARDS) expect(patched.code).toContain(guard)
    parseClean(patched.code)
    const again = patchSelfReportedStatsTap(patched.code)
    expect(again.applied).toBe(false)
    expect(again.code).toBe(patched.code)
  })
})
