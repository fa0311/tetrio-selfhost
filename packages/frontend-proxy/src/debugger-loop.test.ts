import { describe, expect, test } from 'bun:test'
import { patchDisableDebuggerLoop } from './client'

const prefix = 'at.electron.devtools||window.TETRAKARN||"devel"===c.mode||'
const antiDebug = 'new Function(`debugger;/*PRESS F12*/`).call(window)'
const fixture = (body = `${prefix}${antiDebug}`, interval = 'setInterval(p,1e3)') =>
  `const Mn=function(){function p(){${body}};return ${interval}}`

describe('debugger loop patch', () => {
  test('empties only the anti-debug p body', () => {
    const patched = patchDisableDebuggerLoop(fixture())
    expect(patched.applied).toBe(true)
    expect(patched.code).toContain('function p(){}')
    expect(patched.code).not.toContain('debugger')
    expect(patched.code).toContain('setInterval(p,1e3)')
  })
  test('tolerates unrelated same-named functions (real-bundle shape)', () => {
    const source = `const Mn=function(){function p(){a()}function p(){${prefix}${antiDebug}}return setInterval(p,1e3)}`
    const patched = patchDisableDebuggerLoop(source)
    expect(patched.applied).toBe(true)
    expect(patched.code).not.toContain('debugger')
    expect(patched.code).toContain('setInterval(p,1e3)')
  })
  test('leaves unknown layouts intact', () => {
    for (const source of [
      // No debugger template at all.
      'const Mn=function(){function p(){a()}return setInterval(p,1e3)}',
      // Template without the debugger prefix.
      fixture(`${prefix}new Function(\`console.log(1)\`).call(window)`),
      // Ambiguous: two debugger templates.
      `const Mn=function(){function p(){${antiDebug}};function q(){${antiDebug}};return setInterval(p,1e3)}`,
      // Missing interval anchor.
      'const Mn=function(){function p(){a||new Function(`debugger;`).call(window)}}',
      // Unparsable input.
      'const =',
    ]) {
      const patched = patchDisableDebuggerLoop(source)
      expect(patched.applied).toBe(false)
      expect(patched.code).toBe(source)
    }
  })
})
