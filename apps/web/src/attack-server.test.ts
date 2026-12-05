import { describe, expect, test, spyOn } from 'bun:test'
import { main, startServer } from './index'

const script = (path: string, source = 'const localGame = true;') => ({
  path,
  source,
  url: `https://tetr.io${path}`,
  replacements: 0,
})
const snapshot = (scripts = [script('/js/tetrio.js')]) => ({
  html: '<html></html>',
  scripts,
  warnings: [],
})

describe('self-reported attacks server opt-in', () => {
  test('CLI rejects removed flag and programmatic API requires game setup', async () => {
    await expect(main(['serve', '--experimental-self-reported-attacks'])).rejects.toThrow(
      'Unknown option: --experimental-self-reported-attacks',
    )
    expect(() =>
      startServer(snapshot(), 0, false, {
        experimentalSelfReportedAttacks: true,
        onDemandAssets: false,
      }),
    ).toThrow('experimentalSelfReportedAttacks requires experimentalGameSetup')
  })

  test('defaults to serving original script without attack warnings', async () => {
    const warnings = spyOn(console, 'warn').mockImplementation(() => {})
    const client = snapshot()
    const server = startServer(client, 0, false, { onDemandAssets: false })
    try {
      expect(await (await fetch(`http://127.0.0.1:${server.port}/js/tetrio.js`)).text()).toBe(
        client.scripts[0]!.source,
      )
      expect(warnings.mock.calls.flat().join(' ')).not.toMatch(/self-reported attack|1v1 garbage/i)
    } finally {
      server.stop(true)
      warnings.mockRestore()
    }
  })

  test('patches an eligible bundle in memory even when Quick Play patch does not match', async () => {
    const warnings = spyOn(console, 'warn').mockImplementation(() => {})
    const source =
      'function l(n){if(e.hasgarbage)for(const s of e.tm.GetTargets()){const i=++t.interactionid;if(e.c.IsServer()){send()}else{_(n,s)}}}'
    const client = snapshot([script('/js/tetrio.js', source)])
    const original = JSON.stringify(client)
    const server = startServer(client, 0, true, {
      onDemandAssets: false,
      experimentalSelfReportedAttacks: true,
    })
    try {
      const served = await (await fetch(`http://127.0.0.1:${server.port}/js/tetrio.js`)).text()
      expect(served).toContain('dsh-attack-v1')
      expect(JSON.stringify(client)).toBe(original)
      expect(warnings.mock.calls.flat().join(' ')).toContain(
        'Quick Play local results fallback unavailable',
      )
      expect(warnings.mock.calls.flat().join(' ')).not.toContain(
        'Self-reported attack patch unavailable',
      )
    } finally {
      server.stop(true)
      warnings.mockRestore()
    }
  })

  test('fails closed and warns for a missing patch without changing the snapshot', async () => {
    const warnings = spyOn(console, 'warn').mockImplementation(() => {})
    const client = snapshot()
    const original = JSON.stringify(client)
    const server = startServer(client, 0, true, {
      onDemandAssets: false,
      experimentalSelfReportedAttacks: true,
    })
    try {
      expect(await (await fetch(`http://127.0.0.1:${server.port}/js/tetrio.js`)).text()).toBe(
        client.scripts[0]!.source,
      )
      expect(JSON.stringify(client)).toBe(original)
      expect(warnings.mock.calls.flat().join(' ')).toContain(
        'Self-reported attack patch unavailable',
      )
      expect(warnings.mock.calls.flat().join(' ')).toContain('cheat-able')
    } finally {
      server.stop(true)
      warnings.mockRestore()
    }
  })

  test('fails closed on missing or duplicate game script pathnames', () => {
    for (const scripts of [[], [script('/js/tetrio.js'), script('/js/tetrio.js?v=2')]]) {
      const warnings = spyOn(console, 'warn').mockImplementation(() => {})
      const server = startServer(snapshot(scripts), 0, true, {
        onDemandAssets: false,
        experimentalSelfReportedAttacks: true,
      })
      try {
        expect(warnings.mock.calls.flat().join(' ')).toContain('expected exactly one game script')
      } finally {
        server.stop(true)
        warnings.mockRestore()
      }
    }
  })
})
