import { describe, expect, spyOn, test } from 'bun:test'
import { main, startServer } from './index'

const BOARD_FIXTURE =
  'class G{_AttachLocal(e){const t=new v("keyboard",{socket:this._socket});return t}}'
const QP_MINIMAL =
  'async function er(e,t){const s=await new Promise((e=>{t._submitResolve=e}));return s}'
const ATTACK_FIXTURE =
  'const z=function(e){const t=e.gsm;' +
  'function l(n){if(!t.setoptions.hasgarbage)return;if(n<1)return;' +
  'for(const s of e.tm.GetTargets()){const i=++t.interactionid;' +
  'if(e.c.IsServer()){e.elm.emit("interaction")}else _(n,s)}}' +
  '}'
const COMBINED = `${QP_MINIMAL}\n${ATTACK_FIXTURE}\n${BOARD_FIXTURE}`

function clientWith(source: string, extraScripts: number = 0) {
  const scripts = [
    { url: 'https://tetr.io/js/tetrio.js', path: '/js/tetrio.js', source, replacements: 0 },
  ]
  for (let i = 0; i < extraScripts; i++) {
    scripts.push({
      url: 'https://tetr.io/js/tetrio.js',
      path: `/js/tetrio.js?dup=${i}`,
      source: 'const dup = 1',
      replacements: 0,
    })
  }
  return { html: '<html>local</html>', scripts, warnings: [], resources: [] }
}

async function freePort(): Promise<number> {
  const reserve = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: () => new Response('x') })
  const port = reserve.port!
  reserve.stop(true)
  return port
}

describe('bot-board server flag (serve-only, opt-in)', () => {
  test('defaults off: no board hook without flags', async () => {
    const snapshot = clientWith(BOARD_FIXTURE)
    const before = snapshot.scripts[0]!.source
    const normal = startServer(snapshot, 0, false, { onDemandAssets: false })
    const gameOnly = startServer(snapshot, 0, true, { onDemandAssets: false })
    try {
      const normalSource = await (
        await fetch(`http://127.0.0.1:${normal.port}/js/tetrio.js`)
      ).text()
      const gameSource = await (
        await fetch(`http://127.0.0.1:${gameOnly.port}/js/tetrio.js`)
      ).text()
      expect(normalSource).toBe(before)
      expect(gameSource).toBe(before)
      expect(normalSource).not.toContain('__DSH_LOCAL_BOARD_V1__')
      expect(gameSource).not.toContain('__DSH_LOCAL_BOARD_V1__')
      // Saved snapshot identity unchanged.
      expect(snapshot.scripts[0]!.source).toBe(before)
    } finally {
      normal.stop(true)
      gameOnly.stop(true)
    }
  })

  test('requires game setup programmatically', async () => {
    const snapshot = clientWith(BOARD_FIXTURE)
    expect(() =>
      startServer(snapshot, 3000, false, {
        experimentalBotBoard: true,
        onDemandAssets: false,
      }),
    ).toThrow('experimentalBotBoard requires experimentalGameSetup')
  })

  test('CLI download with flag rejects before any fetch', async () => {
    let calls = 0
    const fetchSpy = spyOn(globalThis, 'fetch').mockImplementation(
      Object.assign(
        async () => {
          calls++
          throw new Error('unexpected fetch')
        },
        { preconnect: fetch.preconnect },
      ),
    )
    try {
      await expect(
        main(['download', '--experimental-bot-board']),
      ).rejects.toThrow('Unknown command: download')
      expect(calls).toBe(0)
    } finally {
      fetchSpy.mockRestore()
    }
  })

  test('CLI serve rejects the removed flag before file IO', async () => {
    await expect(main(['serve', '--experimental-bot-board'])).rejects.toThrow(
      'Unknown option: --experimental-bot-board',
    )
  })

  test('port 0 rejected with flag, allowed without (existing default unaffected)', async () => {
    const snapshot = clientWith(BOARD_FIXTURE)
    // Existing behavior: port 0 still binds without the flag.
    const plain = startServer(snapshot, 0, false, { onDemandAssets: false })
    plain.stop(true)
    const plainGame = startServer(snapshot, 0, true, { onDemandAssets: false })
    plainGame.stop(true)
    expect(() =>
      startServer(snapshot, 0, true, {
        experimentalBotBoard: true,
        onDemandAssets: false,
      }),
    ).toThrow()
    // Invalid ports also rejected before binding when the flag is on.
    for (const bad of [0, -1, 65536, 1.5, NaN]) {
      expect(() =>
        startServer(snapshot, bad as number, true, {
          experimentalBotBoard: true,
          onDemandAssets: false,
        }),
      ).toThrow()
    }
  })

  test('successful patch per in-memory fixture; saved client unchanged', async () => {
    const port = await freePort()
    const snapshot = clientWith(BOARD_FIXTURE)
    const before = snapshot.scripts[0]!.source
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const server = startServer(snapshot, port, true, {
      experimentalBotBoard: true,
      onDemandAssets: false,
    })
    try {
      const served = await (await fetch(`http://127.0.0.1:${server.port}/js/tetrio.js`)).text()
      expect(server.port).toBe(port)
      expect(served).toContain('__DSH_LOCAL_BOARD_V1__')
      expect(served).toContain(`http://127.0.0.1:${port}`)
      expect(served.length).toBeGreaterThan(before.length)
      // Served source remains parsable JS (server did not break the bundle).
      const { parseSync } = await import('oxc-parser')
      expect(parseSync('client.js', served).errors).toEqual([])
      // Identity of saved client unchanged: never written.
      expect(snapshot.scripts[0]!.source).toBe(before)
      expect(snapshot.scripts[0]!.source).not.toContain('__DSH_LOCAL_BOARD_V1__')
      // Board warning for success path must not claim unavailability.
      expect(warn.mock.calls.map((a) => String(a[0])).join('\n')).not.toMatch(
        /Local board observer patch unavailable/,
      )
    } finally {
      warn.mockRestore()
      server.stop(true)
    }
  })

  test('ambiguous/no-anchor keeps original with warning and no hook', async () => {
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    try {
      // No anchor.
      {
        const port = await freePort()
        const snapshot = clientWith('const a = 1')
        const server = startServer(snapshot, port, true, {
          experimentalBotBoard: true,
          onDemandAssets: false,
        })
        try {
          const served = await (await fetch(`http://127.0.0.1:${server.port}/js/tetrio.js`)).text()
          expect(served).toBe('const a = 1')
          expect(served).not.toContain('__DSH_LOCAL_BOARD_V1__')
          expect(snapshot.scripts[0]!.source).toBe('const a = 1')
        } finally {
          server.stop(true)
        }
      }
      // Duplicate anchors inside one script.
      {
        const port = await freePort()
        const snapshot = clientWith(BOARD_FIXTURE + BOARD_FIXTURE)
        const server = startServer(snapshot, port, true, {
          experimentalBotBoard: true,
          onDemandAssets: false,
        })
        try {
          const served = await (await fetch(`http://127.0.0.1:${server.port}/js/tetrio.js`)).text()
          expect(served).toBe(BOARD_FIXTURE + BOARD_FIXTURE)
          expect(served).not.toContain('__DSH_LOCAL_BOARD_V1__')
        } finally {
          server.stop(true)
        }
      }
      // Duplicate game scripts (two /js/tetrio.js paths).
      {
        const port = await freePort()
        const snapshot = clientWith(BOARD_FIXTURE, 1)
        const server = startServer(snapshot, port, true, {
          experimentalBotBoard: true,
          onDemandAssets: false,
        })
        try {
          const served = await (await fetch(`http://127.0.0.1:${server.port}/js/tetrio.js`)).text()
          expect(served).toBe(BOARD_FIXTURE)
          expect(served).not.toContain('__DSH_LOCAL_BOARD_V1__')
        } finally {
          server.stop(true)
        }
      }
      expect(warn.mock.calls.map((a) => String(a[0])).join('\n')).toMatch(
        /Local board observer patch unavailable/,
      )
    } finally {
      warn.mockRestore()
    }
  })

  test('existing attack + quickplay patches coexist with board patch', async () => {
    const port = await freePort()
    const snapshot = clientWith(COMBINED)
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const server = startServer(snapshot, port, true, {
      experimentalSelfReportedAttacks: true,
      experimentalBotBoard: true,
      onDemandAssets: false,
    })
    try {
      const served = await (await fetch(`http://127.0.0.1:${server.port}/js/tetrio.js`)).text()
      expect(served).toContain('submitted:false')
      expect(served).toContain('dsh-attack-v1')
      expect(served).toContain('__DSH_LOCAL_BOARD_V1__')
      expect(served).toContain(`http://127.0.0.1:${port}`)
      expect(snapshot.scripts[0]!.source).toBe(COMBINED)
      const { parseSync } = await import('oxc-parser')
      expect(parseSync('client.js', served).errors).toEqual([])
    } finally {
      warn.mockRestore()
      server.stop(true)
    }
    // Game setup alone keeps QP plus the self-report tap (bridge needs no flag).
    const port2 = await freePort()
    const snapshot2 = clientWith(COMBINED)
    const server2 = startServer(snapshot2, port2, true, { onDemandAssets: false })
    try {
      const served = await (await fetch(`http://127.0.0.1:${server2.port}/js/tetrio.js`)).text()
      expect(served).toContain('submitted:false')
      expect(served).toContain('dsh-attack-v1')
      expect(served).not.toContain('__DSH_LOCAL_BOARD_V1__')
      expect(snapshot2.scripts[0]!.source).toBe(COMBINED)
    } finally {
      server2.stop(true)
    }
  })

  test('serve help documents default board observation', async () => {
    const log = spyOn(console, 'log').mockImplementation(() => {})
    try {
      await main(['--help'])
      const help = log.mock.calls.map((a) => a.join(' ')).join('\n')
      expect(help).not.toContain('--experimental-bot-board')
      expect(help).toContain('With a 127.0.0.1 backend')
      expect(help).toMatch(/page-global/i)
      expect(help).toMatch(/read-only/i)
      expect(help).toMatch(/stale/i)
      expect(help).toMatch(/manipulated/i)
      expect(help).toMatch(/official/i)
      expect(help).toMatch(/privacy/i)
      expect(help).toContain('observe-board')
    } finally {
      log.mockRestore()
    }
  })

  test('runtime warns the explicit board exposure warning when enabled', async () => {
    const port = await freePort()
    const warn = spyOn(console, 'warn').mockImplementation(() => {})
    const server = startServer(clientWith(BOARD_FIXTURE), port, true, {
      experimentalBotBoard: true,
      onDemandAssets: false,
    })
    try {
      const text = warn.mock.calls.map((a) => String(a[0])).join('\n')
      expect(text).toMatch(/page-global/i)
      expect(text).toMatch(/read-only/i)
      expect(text).toMatch(/stale/i)
      expect(text).toMatch(/manipulated/i)
      expect(text).toMatch(/official/i)
      expect(text).toMatch(/privacy/i)
      expect(text).toMatch(/authenticity/i)
      expect(text).toMatch(/network isolation/i)
    } finally {
      warn.mockRestore()
      server.stop(true)
    }
  })
})
