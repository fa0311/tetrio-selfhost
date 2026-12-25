import { describe, expect, test } from 'bun:test'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { parseSync } from 'oxc-parser'
import { patchSelfReportedAttackTap } from './client'

/**
 * Single exact fixture mirroring the saved bundle's attack loop shape:
 * `function l(n)` with a `hasgarbage` gate, one
 * `for(const s of e.tm.GetTargets()){const i=++t.interactionid;` loop, an
 * `e.c.IsServer()` branch, and a local `else _(n,s)` branch.
 */
const FIXTURE =
  'const z=function(e){const t=e.gsm;' +
  'function l(n){if(!t.setoptions.hasgarbage)return;if(n<1)return;' +
  'for(const s of e.tm.GetTargets()){const i=++t.interactionid;' +
  'if(e.c.IsServer()){e.elm.emit("interaction")}else _(n,s)}}' +
  '}'

const GUARDS = [
  'location.hostname!=="tetr.io"',
  'e.iom.IsLocal()',
  '!e.c.IsServer()',
  '$dshR=e.iom.replay._rollingTarget,$dshW=$dshR._ws',
  'readyState===1',
  'new URL(',
  'host===location.host',
  'location.protocol',
  'protocol===(location.protocol==="https:"?"wss:":"ws:")',
  '/ribbon/',
  'send("game.score"',
  '"dsh-attack-v1"',
  'garbageacknowledgements.incoming[s]??0',
  'lastoffensive.x',
  'lastoffensive.y',
  'esm.frame',
]

function parseClean(code: string): void {
  const parsed = parseSync('client.js', code)
  expect(parsed.errors).toEqual([])
}

describe('patchSelfReportedAttackTap', () => {
  test('applies exactly once to the single fixture and stays parsable', () => {
    const first = patchSelfReportedAttackTap(FIXTURE)
    expect(first.applied).toBe(true)
    expect(first.code).not.toBe(FIXTURE)
    for (const guard of GUARDS) expect(first.code).toContain(guard)
    // Original branches are retained, not replaced.
    expect(first.code).toContain('e.c.IsServer()')
    expect(first.code).toContain('else _(n,s)')
    expect(first.code).toContain('for(const s of e.tm.GetTargets()){const i=++t.interactionid;')
    parseClean(first.code)
    // Already tapped: a second pass must fail closed without changes.
    const second = patchSelfReportedAttackTap(first.code)
    expect(second.applied).toBe(false)
    expect(second.code).toBe(first.code)
  })

  test('sends through the Ribbon wrapper on the HTTPS page host', () => {
    const source = FIXTURE.replace('else _(n,s)}}}', 'else _(n,s)}}return l}')
    const patched = patchSelfReportedAttackTap(source)
    expect(patched.applied).toBe(true)
    const sent: unknown[][] = []
    const socket = {
      _ws: {
        url: 'wss://play.example.com/ribbon/local',
        readyState: 1,
        send: () => {
          throw new Error('raw socket used')
        },
      },
      send: (...args: unknown[]) => sent.push(args),
    }
    const location = new URL('https://play.example.com')
    const game = {
      gsm: {
        setoptions: { hasgarbage: true },
        interactionid: 0,
        garbageacknowledgements: { incoming: {} },
        lastoffensive: { x: 4, y: 36 },
      },
      tm: { GetTargets: () => [2] },
      iom: { IsLocal: () => true, replay: { _rollingTarget: socket } },
      c: { IsServer: () => false },
      esm: { frame: 100 },
    }
    const build = new Function('location', 'URL', '_', `${patched.code};return z`)(
      location,
      URL,
      () => {},
    )
    build(game)(4)
    expect(sent).toEqual([['game.score', ['dsh-attack-v1', 2, 4, 1, 0, 4, 36, 100]]])
    socket._ws.url = 'wss://example.invalid/ribbon/local'
    build(game)(4)
    expect(sent).toHaveLength(1)
  })

  test('rejects duplicates, absences, and unparsable input unchanged', () => {
    const duplicated = FIXTURE + FIXTURE
    const dup = patchSelfReportedAttackTap(duplicated)
    expect(dup.applied).toBe(false)
    expect(dup.code).toBe(duplicated)
    const missing = 'function l(n){if(!t.setoptions.hasgarbage)return;}'
    expect(patchSelfReportedAttackTap(missing)).toEqual({ code: missing, applied: false })
    const broken = 'function l(n){if(!t.setoptions.hasgarbage)return;for(const s of '
    const brokenResult = patchSelfReportedAttackTap(broken)
    expect(brokenResult.applied).toBe(false)
    expect(brokenResult.code).toBe(broken)
  })

  test('follows the minifier renames of the 20261220 client', () => {
    // 20261220 swapped the amount and target names: `l(s)`, `const n of`,
    // `_(s,n)`. The tap must report [target, amount, iid, ...] regardless.
    const renamed =
      'const z=function(e){const t=e.gsm;' +
      'function l(s){if(!t.setoptions.hasgarbage)return;if(s<1)return;' +
      'for(const n of e.tm.GetTargets()){const i=++t.interactionid;' +
      'if(e.c.IsServer()){e.elm.emit("interaction")}else _(s,n)}}' +
      '}'
    const result = patchSelfReportedAttackTap(renamed)
    expect(result.applied).toBe(true)
    parseClean(result.code)
    expect(result.code).toContain(
      '["dsh-attack-v1",n,s,i,t.garbageacknowledgements.incoming[n]??0,t.lastoffensive.x,t.lastoffensive.y,e.esm.frame]',
    )
    // Engine, state, counter, and function names are free as well.
    const other = renamed
      .replaceAll('e.', 'E.')
      .replace('function(e)', 'function(E)')
      .replaceAll('t.', 'G.')
      .replace('const t=', 'const G=')
      .replace('function l(s)', 'function attack(s)')
    const otherResult = patchSelfReportedAttackTap(other)
    expect(otherResult.applied).toBe(true)
    expect(otherResult.code).toContain(
      '["dsh-attack-v1",n,s,i,G.garbageacknowledgements.incoming[n]??0',
    )
    expect(otherResult.code).toContain('E.iom.IsLocal()&&!E.c.IsServer()')
  })

  test('rejects modified AST shapes without changing text', () => {
    const variants = [
      // Loop target renamed.
      FIXTURE.replace('e.tm.GetTargets()', 'e.tm.GetOther()'),
      // Loop variable renamed without the local tap following it.
      FIXTURE.replace('for(const s of e.tm.GetTargets())', 'for(const q of e.tm.GetTargets())'),
      // Counter without prefix increment.
      FIXTURE.replace('const i=++t.interactionid;', 'const i=t.interactionid;'),
      // Counter kind changed.
      FIXTURE.replace('const i=++t.interactionid;', 'let i=++t.interactionid;'),
      // Enclosing function re-parameterized without the local tap following it.
      FIXTURE.replace('function l(n)', 'function l(m)'),
      FIXTURE.replace('function l(n)', 'function l(n,m)'),
      // hasgarbage gate removed.
      FIXTURE.replace('if(!t.setoptions.hasgarbage)return;', ''),
      // Server branch removed.
      FIXTURE.replace('if(e.c.IsServer()){e.elm.emit("interaction")}else _(n,s)', '_(n,s)'),
      // Local branch signature changed.
      FIXTURE.replace('else _(n,s)', 'else _(n)'),
      // Same AST but different minified spacing breaks the exact anchor.
      FIXTURE.replace(
        'for(const s of e.tm.GetTargets()){const i=++t.interactionid;',
        'for (const s of e.tm.GetTargets()){const i=++t.interactionid;',
      ),
    ]
    for (const source of variants) {
      const result = patchSelfReportedAttackTap(source)
      expect(result.applied).toBe(false)
      expect(result.code).toBe(source)
    }
  })

  test('ignores the anchor inside comments and string literals', () => {
    const commentOnly =
      '// for(const s of e.tm.GetTargets()){const i=++t.interactionid;\nfunction l(n){return n}'
    expect(patchSelfReportedAttackTap(commentOnly).applied).toBe(false)
    const stringOnly =
      'function l(n){if(!t.setoptions.hasgarbage)return;const s="for(const s of e.tm.GetTargets()){const i=++t.interactionid;";return s}'
    const stringResult = patchSelfReportedAttackTap(stringOnly)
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
    const patched = patchSelfReportedAttackTap(bundle)
    expect(patched.applied).toBe(true)
    for (const guard of GUARDS) expect(patched.code).toContain(guard)
    expect(patched.code).toContain('else _(n,s)')
    parseClean(patched.code)
    const again = patchSelfReportedAttackTap(patched.code)
    expect(again.applied).toBe(false)
    expect(again.code).toBe(patched.code)
  })
})
