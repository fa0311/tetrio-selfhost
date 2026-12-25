import { describe, expect, test } from 'bun:test'
import { patchClientJavaScript, patchQuickPlayResultFallback } from './client'

const options = { localOrigin: 'https://localhost:3000' }

describe('patchClientJavaScript', () => {
  test('rewrites backend literals with UTF-16 offsets without touching comments or assets', () => {
    const source = [
      '// 日本語 😀 https://api.tetr.io/comment',
      'const label = "日本語 😀";',
      'const api = "https://api.tetr.io/users?q=1";',
      'const socket = "wss://tetr.io/socket.io/?v=1";',
      'const asset = "https://tetr.io/res/image.png";',
      'const other = "https://example.com/api/test";',
      '/* https://ch.tetr.io/comment */',
    ].join('\n')
    const result = patchClientJavaScript(source, options)
    expect(result.replacements).toBe(2)
    expect(result.code).toBe(
      [
        '// 日本語 😀 https://api.tetr.io/comment',
        'const label = "日本語 😀";',
        'const api = "https://localhost:3000/users?q=1";',
        'const socket = "wss://localhost:3000/socket.io/?v=1";',
        'const asset = "https://tetr.io/res/image.png";',
        'const other = "https://example.com/api/test";',
        '/* https://ch.tetr.io/comment */',
      ].join('\n'),
    )
  })

  test('handles custom backend hosts and rejects invalid origins and JavaScript', () => {
    const result = patchClientJavaScript('const x = "wss://custom.example/path"', {
      localOrigin: 'http://127.0.0.1:8080',
      backendHosts: ['CUSTOM.EXAMPLE'],
    })
    expect(result.code).toBe('const x = "ws://127.0.0.1:8080/path"')
    expect(result.replacements).toBe(1)
    expect(() =>
      patchClientJavaScript('const x = 1', { localOrigin: 'http://localhost/path' }),
    ).toThrow('localOrigin')
    expect(() => patchClientJavaScript('const =', options)).toThrow(
      'Cannot parse client JavaScript',
    )
  })
})

describe('patchQuickPlayResultFallback', () => {
  const minimal =
    'async function er(e,t){const s=await new Promise((e=>{t._submitResolve=e}));return s}'
  const replacement =
    'new Promise((resolve=>{t._submitResolve=resolve;if(location.hostname!=="tetr.io"&&e?.options?.zenith===true)setTimeout(()=>{if(t._submitResolve!==resolve)return;const x=e.replay?.results;if(x?.stats&&x?.aggregatestats)t.HasSubmitted({xp:0,ranks:null,ally:null,submitted:false,record:{gamemode:"zenith",results:x,extras:{zenith:{mods:e.options.zenith_mods??[],peakPos:0,finalPos:0}}}})},1000)}))'

  function loadEr(
    code: string,
    location: { hostname: string },
    setTimeoutFn: (cb: () => void, ms: number) => unknown,
  ): (e: unknown, t: unknown) => Promise<unknown> {
    const factory = new Function('location', 'setTimeout', `${code}\nreturn er;`) as (
      loc: unknown,
      st: unknown,
    ) => (e: unknown, t: unknown) => Promise<unknown>
    return factory(location, setTimeoutFn)
  }

  test('applies the single Promise replacement inside async er(e,t)', () => {
    const result = patchQuickPlayResultFallback(minimal)
    expect(result.applied).toBe(true)
    expect(result.code).toBe(minimal.replace('new Promise((e=>{t._submitResolve=e}))', replacement))
    expect(result.code).toContain('await ' + replacement)
    expect(result.code).toContain('location.hostname!=="tetr.io"')
    expect(result.code).toContain('submitted:false')
    // The target is gone, so a second pass must not apply.
    expect(patchQuickPlayResultFallback(result.code).applied).toBe(false)
    expect(patchQuickPlayResultFallback(result.code).code).toBe(result.code)
  })

  test('recognizes the 20261129 Zenith result handler and only replaces its Promise', () => {
    const wait = 'new Promise((e=>{t._submitResolve=e}))'
    const source =
      'async function ir(e,t){sr.TRANSITION_LOCK=!0,document.body.classList.add("multiplextransitionlock"),t._Refresh();' +
      `const n=Date.now(),s=await ${wait};s.stats&&ni.setZenithStats(s.stats),t.lastZenith=s,` +
      'await new Promise((e=>ni.setUnsafeTimeout(e,n+1500-Date.now())));return s}'
    const patched = patchQuickPlayResultFallback(source)
    expect(patched).toEqual({ applied: true, code: source.replace(wait, replacement) })
    const renamed = source
      .replace('ir(e,t)', 'tr(e,t)')
      .replace('sr.TRANSITION_LOCK', 'er.TRANSITION_LOCK')
      .replaceAll('ni.', 'Js.')
    expect(patchQuickPlayResultFallback(renamed)).toEqual({
      applied: true,
      code: renamed.replace(wait, replacement),
    })
    for (const variant of [
      patched.code,
      source.replace('_submitResolve=e', '_submitResolve = e'),
      source + 'async function other(e,t){return await ' + wait + '}',
      source + minimal,
    ]) {
      expect(patchQuickPlayResultFallback(variant)).toEqual({ applied: false, code: variant })
    }
    const legacy = minimal + 'async function ir(e,t){return t}'
    expect(patchQuickPlayResultFallback(legacy)).toEqual({
      applied: true,
      code: legacy.replace(wait, replacement),
    })
  })

  test('follows the minifier renames of the 20261220 client', () => {
    // 20261220 renamed the handler to `ar`, its class to `or`, and swapped
    // the two locals; the room parameter is what the patch keys on.
    const wait = 'new Promise((e=>{t._submitResolve=e}))'
    const source =
      'async function ar(e,t){or.TRANSITION_LOCK=!0,document.body.classList.add("multiplextransitionlock"),t._Refresh();' +
      `const s=Date.now(),n=await ${wait};n.stats&&ni.setZenithStats(n.stats),t.lastZenith=n,` +
      'await new Promise((e=>ni.setUnsafeTimeout(e,s+1500-Date.now())));return n}'
    expect(patchQuickPlayResultFallback(source)).toEqual({
      applied: true,
      code: source.replace(wait, replacement),
    })
    // Other parameter names are carried into the replacement.
    const renamed =
      'async function zz(g,r){const s=await new Promise((q=>{r._submitResolve=q}));return s}'
    const patched = patchQuickPlayResultFallback(renamed)
    expect(patched.applied).toBe(true)
    expect(patched.code).toContain('r._submitResolve=resolve;')
    expect(patched.code).toContain('g?.options?.zenith===true')
    expect(patched.code).toContain('r.HasSubmitted({')
    // A parameter the replacement would shadow fails closed.
    const shadowed = renamed.replace('zz(g,r)', 'zz(x,r)')
    expect(patchQuickPlayResultFallback(shadowed)).toEqual({ applied: false, code: shadowed })
  })

  test('rejects near misses without changing text', () => {
    const variants = [
      // Not async.
      'function er(e,t){const s=await new Promise((e=>{t._submitResolve=e}));return s}',
      // Wrong params.
      'async function er(a,b){const s=await new Promise((e=>{t._submitResolve=e}));return s}',
      'async function er(e){const s=await new Promise((e=>{t._submitResolve=e}));return s}',
      'async function er(e,t,u){const s=await new Promise((e=>{t._submitResolve=e}));return s}',
      // Not a declaration.
      'const er=async(e,t)=>{const s=await new Promise((e=>{t._submitResolve=e}));return s}',
      // Same AST shape but different original text (spacing / semicolon).
      'async function er(e,t){const s=await new Promise((e => {t._submitResolve=e}));return s}',
      'async function er(e,t){const s=await new Promise((e=>{t._submitResolve = e}));return s}',
      'async function er(e,t){const s=await new Promise((e=>{t._submitResolve=e;}));return s}',
      // Missing await.
      'async function er(e,t){const s=new Promise((e=>{t._submitResolve=e}));return s}',
      // Unparsable.
      'async function er(e,t){const s=await new Promise((e=>{',
    ]
    for (const source of variants) {
      const result = patchQuickPlayResultFallback(source)
      expect(result.applied).toBe(false)
      expect(result.code).toBe(source)
    }
  })

  test('rejects duplicates and leaves other functions alone', () => {
    const twiceInside =
      'async function er(e,t){const a=await new Promise((e=>{t._submitResolve=e}));const b=await new Promise((e=>{t._submitResolve=e}));return b}'
    expect(patchQuickPlayResultFallback(twiceInside).applied).toBe(false)
    expect(patchQuickPlayResultFallback(twiceInside).code).toBe(twiceInside)
    const twiceFunctions =
      'async function er(e,t){const s=await new Promise((e=>{t._submitResolve=e}));return s}async function er(e,t){const s=await new Promise((e=>{t._submitResolve=e}));return s}'
    expect(patchQuickPlayResultFallback(twiceFunctions).applied).toBe(false)
    const otherFunction =
      minimal +
      'async function other(e,t){const s=await new Promise((e=>{t._submitResolve=e}));return s}'
    const otherResult = patchQuickPlayResultFallback(otherFunction)
    expect(otherResult.applied).toBe(false)
    expect(otherResult.code).toBe(otherFunction)
  })

  test('ignores the target inside comments and string literals', () => {
    const commentOnly =
      '// await new Promise((e=>{t._submitResolve=e}))\nasync function er(e,t){return 1}'
    expect(patchQuickPlayResultFallback(commentOnly).applied).toBe(false)
    const stringOnly =
      'async function er(e,t){const s="await new Promise((e=>{t._submitResolve=e}))";return s}'
    const stringResult = patchQuickPlayResultFallback(stringOnly)
    expect(stringResult.applied).toBe(false)
    expect(stringResult.code).toBe(stringOnly)
    const blockComment = '/* await new Promise((e=>{t._submitResolve=e})) */\n' + minimal
    const blockResult = patchQuickPlayResultFallback(blockComment)
    // The real target still applies exactly once; the comment text is untouched.
    expect(blockResult.applied).toBe(true)
    expect(
      blockResult.code.startsWith('/* await new Promise((e=>{t._submitResolve=e})) */\n'),
    ).toBe(true)
    expect(blockResult.code).toContain(replacement)
  })

  test.each(['127.0.0.1', 'localhost', 'play.example.com'])(
    'local fallback on %s reuses real e.replay.results with submitted:false',
    async (hostname) => {
      const patched = patchQuickPlayResultFallback(minimal)
      expect(patched.applied).toBe(true)
      const results = { stats: { score: 7 }, aggregatestats: { pieces: 9 }, marker: 'real' }
      const e = { options: { zenith: true, zenith_mods: ['glass'] }, replay: { results } }
      let timer: { cb: () => void; ms: number } | null = null
      const fakeSetTimeout = ((cb: () => void, ms: number) => {
        timer = { cb, ms }
        return 0 as unknown
      }) as unknown as (cb: () => void, ms: number) => unknown
      const calls: unknown[] = []
      const t = {
        _submitResolve: null as null | ((value: unknown) => void),
        HasSubmitted(value: unknown) {
          calls.push(value)
          this._submitResolve?.(value)
          this._submitResolve = null
        },
      }
      const er = loadEr(patched.code, { hostname }, fakeSetTimeout)
      const pending = er(e, t)
      expect(typeof t._submitResolve).toBe('function')
      expect(timer).not.toBeNull()
      expect(timer!.ms).toBe(1000)
      timer!.cb()
      expect(calls).toHaveLength(1)
      const submitted = calls[0] as {
        submitted: boolean
        record: { gamemode: string; results: unknown; extras: { zenith: { mods: unknown } } }
      }
      expect(submitted.submitted).toBe(false)
      expect(submitted.record.gamemode).toBe('zenith')
      // Real local data flows through by identity; nothing is hardcoded.
      expect(submitted.record.results).toBe(results)
      expect((submitted.record.results as typeof results).stats).toBe(results.stats)
      expect(submitted.record.extras.zenith.mods).toEqual(['glass'])
      expect(await pending).toBe(submitted)
      expect(t._submitResolve).toBeNull()
    },
  )

  test('fallback respects an earlier server response and stays quiet on tetr.io', async () => {
    const patched = patchQuickPlayResultFallback(minimal)
    expect(patched.applied).toBe(true)
    const results = { stats: {}, aggregatestats: {} }
    const makeHarness = (hostname: string, zenith: boolean) => {
      let timer: { cb: () => void; ms: number } | null = null
      const fakeSetTimeout = ((cb: () => void, ms: number) => {
        timer = { cb, ms }
        return 0 as unknown
      }) as unknown as (cb: () => void, ms: number) => unknown
      const calls: unknown[] = []
      const t = {
        _submitResolve: null as null | ((value: unknown) => void),
        HasSubmitted(value: unknown) {
          calls.push(value)
        },
      }
      const e = { options: { zenith }, replay: { results } }
      const er = loadEr(patched.code, { hostname }, fakeSetTimeout)
      return { timer: () => timer, calls, t, e, er }
    }
    // Server wins: resolve and clear before the 1s timer fires.
    {
      const h = makeHarness('127.0.0.1', true)
      const pending = h.er(h.e, h.t)
      const resolve = h.t._submitResolve
      expect(typeof resolve).toBe('function')
      const serverValue = { server: true }
      resolve!(serverValue)
      h.t._submitResolve = null
      h.timer()!.cb()
      expect(h.calls).toHaveLength(0)
      expect(await pending).toBe(serverValue)
    }
    // Official hostname never arms the timer.
    {
      const h = makeHarness('tetr.io', true)
      const pending = h.er(h.e, h.t)
      // Let the microtask run so the executor has executed.
      await Promise.resolve()
      await Promise.resolve()
      expect(h.timer()).toBeNull()
      expect(h.calls).toHaveLength(0)
      h.t._submitResolve?.(null)
      await pending
    }
    // Non-zenith practice never arms the timer.
    {
      const h = makeHarness('127.0.0.1', false)
      const pending = h.er(h.e, h.t)
      await Promise.resolve()
      await Promise.resolve()
      expect(h.timer()).toBeNull()
      expect(h.calls).toHaveLength(0)
      h.t._submitResolve?.(null)
      await pending
    }
    // Results without stats never submit.
    {
      let timer: { cb: () => void; ms: number } | null = null
      const fakeSetTimeout = ((cb: () => void, ms: number) => {
        timer = { cb, ms }
        return 0 as unknown
      }) as unknown as (cb: () => void, ms: number) => unknown
      const calls: unknown[] = []
      const t = {
        _submitResolve: null as null | ((value: unknown) => void),
        HasSubmitted(value: unknown) {
          calls.push(value)
        },
      }
      const e = { options: { zenith: true }, replay: { results: { stats: {} } } }
      const er = loadEr(patched.code, { hostname: '127.0.0.1' }, fakeSetTimeout)
      const pending = er(e, t)
      expect(timer).not.toBeNull()
      timer!.cb()
      expect(calls).toHaveLength(0)
      t._submitResolve?.(null)
      await pending
    }
  })

  test('stale timer after a server-completed first run cannot complete the next run', async () => {
    const patched = patchQuickPlayResultFallback(minimal)
    expect(patched.applied).toBe(true)
    const results1 = { stats: { score: 1 }, aggregatestats: { pieces: 11 }, marker: 'first' }
    const results2 = { stats: { score: 2 }, aggregatestats: { pieces: 22 }, marker: 'second' }
    const e1 = { options: { zenith: true, zenith_mods: [] }, replay: { results: results1 } }
    const e2 = { options: { zenith: true, zenith_mods: [] }, replay: { results: results2 } }
    const timers: { cb: () => void; ms: number }[] = []
    const fakeSetTimeout = ((cb: () => void, ms: number) => {
      timers.push({ cb, ms })
      return timers.length as unknown
    }) as unknown as (cb: () => void, ms: number) => unknown
    const calls: unknown[] = []
    const t = {
      _submitResolve: null as null | ((value: unknown) => void),
      HasSubmitted(value: unknown) {
        calls.push(value)
        this._submitResolve?.(value)
        this._submitResolve = null
      },
    }
    const er = loadEr(patched.code, { hostname: '127.0.0.1' }, fakeSetTimeout)
    // Defensive synthetic fence only: no claim the real client reuses one
    // controller across runs or that this browser race was observed.
    const pending1 = er(e1, t)
    const resolve1 = t._submitResolve
    expect(typeof resolve1).toBe('function')
    const serverValue = { server: true }
    resolve1!(serverValue)
    t._submitResolve = null
    expect(await pending1).toBe(serverValue)
    const pending2 = er(e2, t)
    const resolve2 = t._submitResolve
    expect(typeof resolve2).toBe('function')
    expect(resolve2).not.toBe(resolve1)
    expect(timers).toHaveLength(2)
    expect(timers[0].ms).toBe(1000)
    expect(timers[1].ms).toBe(1000)
    // Stale first timer must not complete the newer pending run.
    timers[0].cb()
    expect(calls).toHaveLength(0)
    let settled2 = false
    void pending2.then(
      () => {
        settled2 = true
      },
      () => {
        settled2 = true
      },
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(settled2).toBe(false)
    expect(t._submitResolve).toBe(resolve2)
    // Current timer completes exactly one local fallback for the second results.
    timers[1].cb()
    expect(calls).toHaveLength(1)
    const submitted = calls[0] as { submitted: boolean; record: { results: unknown } }
    expect(submitted.submitted).toBe(false)
    expect(submitted.record.results).toBe(results2)
    expect(await pending2).toBe(submitted)
    expect(t._submitResolve).toBeNull()
    // Duplicate firing after the clearing HasSubmitted stays quiet.
    timers[1].cb()
    expect(calls).toHaveLength(1)
  })

  test('stale timer from an unresolved first run cannot complete the next run', async () => {
    const patched = patchQuickPlayResultFallback(minimal)
    expect(patched.applied).toBe(true)
    const results1 = { stats: { score: 1 }, aggregatestats: { pieces: 11 }, marker: 'first' }
    const results2 = { stats: { score: 2 }, aggregatestats: { pieces: 22 }, marker: 'second' }
    const e1 = { options: { zenith: true, zenith_mods: [] }, replay: { results: results1 } }
    const e2 = { options: { zenith: true, zenith_mods: [] }, replay: { results: results2 } }
    const timers: { cb: () => void; ms: number }[] = []
    const fakeSetTimeout = ((cb: () => void, ms: number) => {
      timers.push({ cb, ms })
      return timers.length as unknown
    }) as unknown as (cb: () => void, ms: number) => unknown
    const calls: unknown[] = []
    const t = {
      _submitResolve: null as null | ((value: unknown) => void),
      HasSubmitted(value: unknown) {
        calls.push(value)
        this._submitResolve?.(value)
        this._submitResolve = null
      },
    }
    const er = loadEr(patched.code, { hostname: '127.0.0.1' }, fakeSetTimeout)
    // Same defensive synthetic setup: one shared controller, two overlapping runs.
    const pending1 = er(e1, t)
    const resolve1 = t._submitResolve
    expect(typeof resolve1).toBe('function')
    const pending2 = er(e2, t)
    const resolve2 = t._submitResolve
    expect(typeof resolve2).toBe('function')
    expect(resolve2).not.toBe(resolve1)
    expect(timers).toHaveLength(2)
    // Stale first timer must not resolve the second run with first results.
    timers[0].cb()
    expect(calls).toHaveLength(0)
    let settled2 = false
    void pending2.then(
      () => {
        settled2 = true
      },
      () => {
        settled2 = true
      },
    )
    await Promise.resolve()
    await Promise.resolve()
    expect(settled2).toBe(false)
    expect(t._submitResolve).toBe(resolve2)
    // Explicit cleanup of the orphaned first run so the test never hangs.
    resolve1!(null)
    await pending1
    expect(calls).toHaveLength(0)
    // Current timer completes exactly one local fallback for the second results.
    timers[1].cb()
    expect(calls).toHaveLength(1)
    const submitted = calls[0] as { submitted: boolean; record: { results: unknown } }
    expect(submitted.submitted).toBe(false)
    expect(submitted.record.results).toBe(results2)
    expect(await pending2).toBe(submitted)
    expect(t._submitResolve).toBeNull()
    // Duplicate firing after the clearing HasSubmitted stays quiet.
    timers[1].cb()
    expect(calls).toHaveLength(1)
  })
})
