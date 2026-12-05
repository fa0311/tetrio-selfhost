import { describe, expect, test } from 'bun:test'
import { patchClientJavaScript } from './client'

const guard =
  'if(c.domain){if(Array.from(new Uint8Array(await crypto.subtle.digest("SHA-1",(new TextEncoder).encode(`TETR.IO:${c.serverCycle}>>DOMAIN>>${c.domain}<<KagarinSoCute`)))).map((e=>e.toString(16).padStart(2,"0"))).join("")!==c.domain_hash||c.domain!==window.location.host)return u()}'
const options = { localOrigin: 'http://localhost:3000' }
const fixture = (first = guard, second = guard, request = '/api/server/environment') =>
  `async function f(){if(proxy)return u();${first}xn.get("${request}",void 0,{headers:{"X-Session-ID":e}}).then(async e=>{${second}finish(e)})}`

describe('snapshot domain guards', () => {
  test('removes only the exact pair around the environment call', () => {
    const source = fixture()
    const patched = patchClientJavaScript(source, options)
    expect(patched.replacements).toBe(2)
    expect(patched.code).toBe(source.replace(guard, ';').replace(guard, ';'))
    expect(patched.code).toContain('if(proxy)return u()')
  })
  test('removes the pair around a renamed environment client (An.get)', () => {
    const source = `async function g(){return Ut((async()=>{if(window["%hammerhead%"])return u();${guard}An.get("/api/server/environment",void 0,{headers:{"X-Session-ID":e}}).then((async e=>{${guard}t=1}))}))}`
    const patched = patchClientJavaScript(source, options)
    expect(patched.replacements).toBe(2)
    expect(patched.code).not.toContain('c.domain!==window.location.host')
    expect(patched.code).toContain('/api/server/environment')
  })
  test('leaves altered, missing, ambiguous, and unrelated guards intact', () => {
    for (const source of [
      fixture(guard.replace('SHA-1', 'SHA-256')),
      fixture(guard, ''),
      fixture(guard, guard, '/api/other'),
      fixture() + `async function g(){${guard}}`,
    ]) {
      const patched = patchClientJavaScript(source, options)
      expect(patched.code).toBe(source)
      expect(patched.replacements).toBe(0)
    }
  })
})
