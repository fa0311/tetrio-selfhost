import { Script } from 'node:vm'

export const HEADLESS_CLIENT_BUILD = '87d8835cc.0b7c2d482899.20261118T194502'

function unsupportedBundle(): Error {
  return new Error(`Unsupported headless client bundle. Expected build ${HEADLESS_CLIENT_BUILD}`)
}

function verifiedScript(code: string, hash: string, suffix: string, filename: string): Script {
  if (Bun.CryptoHasher.hash('sha256', code, 'hex') !== hash) throw unsupportedBundle()
  return new Script(code + suffix, { filename })
}

const utilities = 'var t=function(t){'
const codecStart = 'fe.init(),function'

function locate(source: string, marker: string, before = source.length): number {
  const index = source.lastIndexOf(marker, before)
  if (index < 0) throw unsupportedBundle()
  return index
}

export function compileHeadlessRuntime(source: string): Script {
  const util = locate(source, utilities) + 'var '.length
  const defaults = locate(source, 'const at={controls:') + 'const '.length
  const engine = locate(source, 'C.cached={};class y{') + 'C.cached={};'.length
  const typeOf = locate(source, 'function C(e){', engine)
  const helpers = locate(source, 'function Xt(e){')
  const code = [
    `const ${source.slice(util, util + 5291)};`,
    `const ${source.slice(defaults, defaults + 1799)};`,
    source.slice(typeOf, typeOf + 139),
    source.slice(helpers + 58, helpers + 123),
    source.slice(helpers, helpers + 19),
    source.slice(helpers + 19, helpers + 35),
    source.slice(helpers + 35, helpers + 58),
    source.slice(engine, locate(source, codecStart)),
  ].join('\n')
  return verifiedScript(
    code,
    '8b9ee5fb4efe32f1140d59fd409abb97265816ea3aeb35bcb6a58464e8cedae2',
    '\nC.cached = {}; fe.init();',
    'headless-client.js',
  )
}

export function compileHeadlessCodec(source: string): Script {
  const libraries = locate(source, utilities) + 'var '.length + 5292
  const codec = locate(source, codecStart) + 'fe.init(),'.length
  const code = `var ${source.slice(libraries, libraries + 57966)};\nvoid ${source.slice(codec, codec + 163216)}\n`
  return verifiedScript(
    code,
    '9bf029d9fc5be1f03feffdc0ff6ba6e6a06891c012e1f1f2847aab472bc9e802',
    '',
    'headless-codec.js',
  )
}
