import { parseSync } from 'oxc-parser'

/** A snapshot script keyed by its original path and query. */
export interface ClientScript {
  url: string
  path: string
  source: string
  replacements: number
}

export interface ClientResource {
  url: string
  /** Exact request path and query; callers must not treat this as a proxy target. */
  path: string
  /** Base64-encoded original bytes, suitable for JSON snapshots. */
  bodyBase64: string
  contentType: string
}

export interface DownloadedClient {
  html: string
  scripts: ClientScript[]
  warnings: string[]
  /** Optional captured resources in legacy snapshots. */
  resources?: ClientResource[]
}

export interface ClientOptions {
  /** Origin hosting the upstream client, normally https://tetr.io. */
  upstream?: string
  /** Local HTTP origin; websocket URLs use the corresponding ws/wss scheme. */
  localOrigin: string
  /** Additional upstream hostnames whose absolute URLs should be routed locally. */
  backendHosts?: string[]
}

interface AstNode {
  type?: string
  start?: number
  end?: number
  value?: unknown
  [key: string]: unknown
}

/**
 * Replace absolute backend URLs occurring in JavaScript string literals.
 * The AST is used to avoid modifying comments or arbitrary source text. This
 * also removes the verified snapshot's pair of environment domain guards.
 * It does not attempt to decode packed code or computed URLs.
 */
export function patchClientJavaScript(
  source: string,
  options: ClientOptions,
): { code: string; replacements: number } {
  const local = new URL(options.localOrigin)
  if (
    !['http:', 'https:'].includes(local.protocol) ||
    local.pathname !== '/' ||
    local.search ||
    local.hash ||
    local.username ||
    local.password
  ) {
    throw new Error('localOrigin must be an HTTP(S) origin without a path or credentials')
  }
  const upstream = new URL(options.upstream ?? 'https://tetr.io')
  const backendHosts = new Set(
    ['api.tetr.io', 'ch.tetr.io', ...(options.backendHosts ?? [])].map((host) =>
      host.toLowerCase(),
    ),
  )
  const parsed = parseSync('client.js', source)
  if (parsed.errors.length)
    throw new Error(`Cannot parse client JavaScript: ${parsed.errors[0].message}`)
  const edits: { start: number; end: number; text: string }[] = []
  // This exact guard was observed twice around the environment request in the
  // saved 20261113T221312 bundle. Do not generalize to other domain checks.
  const guardSource =
    'async function f(){if(c.domain){if(Array.from(new Uint8Array(await crypto.subtle.digest("SHA-1",(new TextEncoder).encode(`TETR.IO:${c.serverCycle}>>DOMAIN>>${c.domain}<<KagarinSoCute`)))).map((e=>e.toString(16).padStart(2,"0"))).join("")!==c.domain_hash||c.domain!==window.location.host)return u()}}'
  const guardProgram = parseSync('guard.js', guardSource).program as unknown as AstNode
  const normalize = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalize)
    if (!value || typeof value !== 'object') return value
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !['start', 'end', 'raw'].includes(key))
        .map(([key, child]) => [key, normalize(child)]),
    )
  }
  const guardFunction = (guardProgram.body as AstNode[])[0]
  const guard = ((guardFunction.body as AstNode).body as AstNode[])[0]
  const guardShape = JSON.stringify(normalize(guard))
  const guards: AstNode[] = []
  const environmentCalls: AstNode[] = []
  let replacements = 0
  const seen = new Set<object>()
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    const node = value as AstNode
    const test = node.test as AstNode | undefined
    if (
      node.type === 'IfStatement' &&
      test?.type === 'MemberExpression' &&
      (test.object as AstNode)?.name === 'c' &&
      (test.property as AstNode)?.name === 'domain' &&
      JSON.stringify(normalize(node)) === guardShape
    )
      guards.push(node)
    if (node.type === 'CallExpression') {
      const callee = node.callee as AstNode | undefined
      const args = node.arguments as AstNode[] | undefined
      if (
        callee?.type === 'MemberExpression' &&
        !callee.computed &&
        (callee.object as AstNode)?.type === 'Identifier' &&
        (callee.property as AstNode)?.type === 'Identifier' &&
        (callee.property as AstNode)?.name === 'get' &&
        args?.[0]?.type === 'Literal' &&
        args[0].value === '/api/server/environment'
      )
        environmentCalls.push(node)
    }
    if (
      node.type === 'Literal' &&
      typeof node.value === 'string' &&
      typeof node.start === 'number' &&
      typeof node.end === 'number'
    ) {
      const original = node.value
      const updated = original.replace(/\b(?:https?|wss?):\/\/[^\s"'`<>\\]+/gi, (candidate) => {
        let url: URL
        try {
          url = new URL(candidate)
        } catch {
          return candidate
        }
        const upstreamBackend =
          url.hostname.toLowerCase() === upstream.hostname.toLowerCase() &&
          (/^\/api(?:\/|$)/.test(url.pathname) ||
            /^\/socket\.io(?:\/|$)/.test(url.pathname) ||
            url.protocol === 'ws:' ||
            url.protocol === 'wss:')
        if (!backendHosts.has(url.hostname.toLowerCase()) && !upstreamBackend) return candidate
        if (url.username || url.password) return candidate
        const websocket = url.protocol === 'ws:' || url.protocol === 'wss:'
        url.protocol = websocket ? (local.protocol === 'https:' ? 'wss:' : 'ws:') : local.protocol
        url.hostname = local.hostname
        url.port = local.port
        replacements++
        return url.toString()
      })
      if (updated !== original)
        edits.push({ start: node.start, end: node.end, text: JSON.stringify(updated) })
    }
    for (const child of Object.values(node)) visit(child)
  }
  visit(parsed.program)
  // Fail closed on changed or ambiguous layouts, rather than disabling a
  // potentially unrelated guard. The environment request separates the pair.
  if (
    guards.length === 2 &&
    guards.every((node) => typeof node.start === 'number' && typeof node.end === 'number')
  ) {
    const [first, second] = guards.sort((a, b) => a.start! - b.start!)
    if (
      environmentCalls.filter(
        (call) =>
          typeof call.start === 'number' && call.start >= first.end! && call.start < second.start!,
      ).length === 1
    ) {
      for (const node of guards) {
        edits.push({ start: node.start!, end: node.end!, text: ';' })
        replacements++
      }
    }
  }
  // The JavaScript OXC binding returns ESTree positions in UTF-16 code units.
  let code = source
  for (const edit of edits.sort((a, b) => b.start - a.start)) {
    code = code.slice(0, edit.start) + edit.text + code.slice(edit.end)
  }
  return { code, replacements }
}

/**
 * Rewrite custom-room / replay invite links to the currently opened origin.
 *
 * The snapshot game bundle builds share links as `https://${c.domain}/...`
 * (upstream `tetr.io`) and parses pasted links by stripping that same
 * prefix. On a selfhosted origin (e.g. `http://127.0.0.1:PORT`) the copied
 * link would point at the live site. Room/replay copy and replay share
 * text should carry the scheme, host and port of the opened origin.
 * Quick find, the multiplayer join box and desktop `goto` must accept links
 * from both the upstream and the current origin.
 *
 * Fail-closed: unparsable input, missing anchors, or an ambiguous layout
 * returns the original source with `applied:false` and modifies nothing.
 */
export function patchInviteLinkOrigin(source: string): {
  code: string
  applied: boolean
  replacements: number
} {
  const unchanged = { code: source, applied: false as const, replacements: 0 }
  let program: unknown
  try {
    const parsed = parseSync('client.js', source)
    if (parsed.errors.length) return unchanged
    program = parsed.program
  } catch {
    return unchanged
  }
  // Verify the expected shape exists before touching any text: at least one
  // `https://${c.domain}` template pair and the room-copy call site.
  let templatePairs = 0
  const roomCopies = new Map([
    ['Oi(`https://${c.domain}/${xt("roomid").innerHTML}`,"link")', 'xt'],
    ['Ri(`https://${c.domain}/${vt("roomid").innerHTML}`,"link")', 'vt'],
  ])
  const roomLookups: string[] = []
  {
    const seen = new Set<object>()
    const visit = (value: unknown): void => {
      if (!value || typeof value !== 'object' || seen.has(value)) return
      seen.add(value)
      if (Array.isArray(value)) {
        for (const item of value) visit(item)
        return
      }
      const node = value as AstNode
      if (node.type === 'TemplateLiteral') {
        const quasis = (node.quasis ?? node.children ?? []) as AstNode[]
        const expressions = (node.expressions ?? []) as AstNode[]
        // oxc ESTree: quasis are TemplateElement, expressions are Expression.
        const elements = quasis.filter((q) => q?.type === 'TemplateElement')
        const list = elements.length ? elements : quasis
        for (let i = 0; i < expressions.length; i++) {
          const expr = expressions[i] as AstNode
          const quasi = list[i] as AstNode | undefined
          const cooked = (quasi?.value as { cooked?: unknown } | undefined)?.cooked
          if (
            typeof cooked === 'string' &&
            cooked.endsWith('https://') &&
            expr?.type === 'MemberExpression' &&
            !expr.computed &&
            (expr.object as AstNode)?.type === 'Identifier' &&
            ((expr.object as AstNode).name as unknown) === 'c' &&
            (expr.property as AstNode)?.type === 'Identifier' &&
            ((expr.property as AstNode).name as unknown) === 'domain'
          )
            templatePairs++
        }
      }
      if (node.type === 'CallExpression') {
        const callee = node.callee as AstNode
        if (callee.type === 'Identifier' && (callee.name === 'Oi' || callee.name === 'Ri')) {
          const lookup = roomCopies.get(source.slice(node.start, node.end))
          if (lookup) roomLookups.push(lookup)
        }
      }
      for (const child of Object.values(node)) visit(child)
    }
    visit(program)
  }
  if (templatePairs < 2 || roomLookups.length !== 1) return unchanged
  const [lookup] = roomLookups
  const GEN_PREFIX = 'https://${c.domain}'
  const GEN_REPLACEMENT = '${location.origin}'
  // Exact parsing helpers that must keep accepting the upstream prefix.
  const STARTS_WITH_ANCHOR = 't.startsWith(`https://${c.domain}/#`)'
  const GOTO_REPLACE_ANCHOR = 'const n=t.replace(`https://${c.domain}/#`,"")'
  const FIND_REPLACE_ANCHOR = lookup + '("tetra_find").value.replace(`https://${c.domain}/#`,"")'
  const JOIN_REPLACE_ANCHOR =
    lookup + '("multi_join").value.replace("#","").replace(`https://${c.domain}/`,"")'
  const countOf = (haystack: string, needle: string): number => haystack.split(needle).length - 1
  if (
    countOf(source, STARTS_WITH_ANCHOR) !== 1 ||
    countOf(source, GOTO_REPLACE_ANCHOR) !== 1 ||
    countOf(source, FIND_REPLACE_ANCHOR) !== 1 ||
    countOf(source, JOIN_REPLACE_ANCHOR) !== 1
  )
    return unchanged
  let code = source
  let replacements = 0
  if (lookup === 'vt') {
    // 20261129: only the room/replay URLs embedded in copy and share text.
    const shareSuffixes = [
      '/${vt("roomid").innerHTML}`',
      '/#${e.target.textContent}`',
      '/#R:${e.id}`',
      '/#R:${e.replayid}`',
    ]
    for (const suffix of shareSuffixes) {
      code = code.replaceAll(GEN_PREFIX + suffix, () => {
        replacements++
        return GEN_REPLACEMENT + suffix
      })
    }
  } else {
    // Preserve the original bundle's generation rewrites.
    const pattern = /https:\/\/\$\{c\.domain\}(?!\/#`|\/`)/g
    code = code.replace(pattern, () => {
      replacements++
      return GEN_REPLACEMENT
    })
  }
  if (replacements < 1) return unchanged
  // Generation must not have touched the parsing helpers.
  for (const anchor of [
    STARTS_WITH_ANCHOR,
    GOTO_REPLACE_ANCHOR,
    FIND_REPLACE_ANCHOR,
    JOIN_REPLACE_ANCHOR,
  ])
    if (!code.includes(anchor)) return unchanged
  // 2. Parsing: accept the current origin in addition to the upstream prefix.
  const parsingEdits: Array<[string, string]> = [
    [
      STARTS_WITH_ANCHOR,
      '(t.startsWith(`https://${c.domain}/#`)||t.startsWith(location.origin+"/#"))',
    ],
    [GOTO_REPLACE_ANCHOR, GOTO_REPLACE_ANCHOR + '.replace(location.origin+"/#","")'],
    [FIND_REPLACE_ANCHOR, FIND_REPLACE_ANCHOR + '.replace(location.origin+"/#","")'],
    [JOIN_REPLACE_ANCHOR, JOIN_REPLACE_ANCHOR + '.replace(location.origin+"/","")'],
  ]
  for (const [anchor, replacement] of parsingEdits) {
    if (countOf(code, anchor) !== 1) return unchanged
    code = code.replace(anchor, () => {
      replacements++
      return replacement
    })
  }
  try {
    const reparsed = parseSync('client.js', code)
    if (reparsed.errors.length) return unchanged
  } catch {
    return unchanged
  }
  return { code, applied: true, replacements }
}

/**
 * Experimental local-only Quick Play results fallback for selfhost practice UI.
 * Replaces only the `new Promise(...)` expression awaited in
 * the known Zenith result handler (`er(e,t)`, `ir(e,t)`, or `tr(e,t)`)
 * with a local-only fallback that reuses the real local `e.replay.results`
 * when `game.submit` is unavailable. The self-hosted client reports
 * `submitted:false` for Zenith games, including on custom domains.
 * Returns the original source with `applied:false` when the target is
 * missing, ambiguous, or unparsable; no other text is modified.
 */
export function patchQuickPlayResultFallback(source: string): {
  code: string
  applied: boolean
} {
  const unchanged = { code: source, applied: false as const }
  const TARGET_AWAIT = 'await new Promise((e=>{t._submitResolve=e}))'
  const TARGET_NEW = 'new Promise((e=>{t._submitResolve=e}))'
  const REPLACEMENT_NEW =
    'new Promise((resolve=>{t._submitResolve=resolve;if(location.hostname!=="tetr.io"&&e?.options?.zenith===true)setTimeout(()=>{if(t._submitResolve!==resolve)return;const x=e.replay?.results;if(x?.stats&&x?.aggregatestats)t.HasSubmitted({xp:0,ranks:null,ally:null,submitted:false,record:{gamemode:"zenith",results:x,extras:{zenith:{mods:e.options.zenith_mods??[],peakPos:0,finalPos:0}}}})},1000)}))'
  let program: unknown
  try {
    const parsed = parseSync('client.js', source)
    if (parsed.errors.length) return unchanged
    program = parsed.program
  } catch {
    return unchanged
  }
  const legacyHandlers: AstNode[] = []
  const renamedHandlers: AstNode[] = []
  const visitFunctions = (value: unknown, seen: Set<object>): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visitFunctions(item, seen)
      return
    }
    const node = value as AstNode
    if (
      node.type === 'FunctionDeclaration' &&
      (node.async as unknown) === true &&
      (node.id as AstNode | undefined)?.type === 'Identifier' &&
      Array.isArray(node.params) &&
      (node.params as AstNode[]).length === 2 &&
      (node.params as AstNode[])[0]?.type === 'Identifier' &&
      ((node.params as AstNode[])[0].name as unknown) === 'e' &&
      (node.params as AstNode[])[1]?.type === 'Identifier' &&
      ((node.params as AstNode[])[1].name as unknown) === 't'
    ) {
      const name = (node.id as AstNode).name
      if (name === 'er') legacyHandlers.push(node)
      if (name === 'ir' || name === 'tr') renamedHandlers.push(node)
    }
    for (const child of Object.values(node)) visitFunctions(child, seen)
  }
  visitFunctions(program, new Set())
  const handlers = legacyHandlers.length ? legacyHandlers : renamedHandlers
  if (handlers.length !== 1) return unchanged
  const handler = handlers[0]
  if (typeof handler.start !== 'number' || typeof handler.end !== 'number') return unchanged
  if (!legacyHandlers.length) {
    const name = (handler.id as AstNode).name
    const transition = name === 'tr' ? 'er' : 'sr'
    const stats = name === 'tr' ? 'Js' : 'ni'
    const zenithPrefix =
      `async function ${name}(e,t){${transition}.TRANSITION_LOCK=!0,document.body.classList.add("multiplextransitionlock"),t._Refresh();` +
      `const n=Date.now(),s=${TARGET_AWAIT};s.stats&&${stats}.setZenithStats(s.stats),t.lastZenith=s,`
    if (!source.startsWith(zenithPrefix, handler.start)) return unchanged
  }
  const unwrap = (node: AstNode): AstNode => {
    let current = node
    while (current?.type === 'ParenthesizedExpression') {
      const inner = (current as AstNode).expression as AstNode | undefined
      if (!inner || typeof inner !== 'object') break
      current = inner
    }
    return current
  }
  const matches: { awaitNode: AstNode; newNode: AstNode }[] = []
  const visitTargets = (value: unknown, seen: Set<object>): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visitTargets(item, seen)
      return
    }
    const node = value as AstNode
    if (node.type === 'AwaitExpression') {
      const arg = node.argument as AstNode | undefined
      if (
        arg?.type === 'NewExpression' &&
        (arg.callee as AstNode | undefined)?.type === 'Identifier' &&
        ((arg.callee as AstNode).name as unknown) === 'Promise' &&
        Array.isArray(arg.arguments) &&
        (arg.arguments as AstNode[]).length === 1
      ) {
        const inner = unwrap((arg.arguments as AstNode[])[0] as AstNode)
        const params = inner.params as AstNode[] | undefined
        const body = inner.body as AstNode | undefined
        const statements = body && (body.body as AstNode[] | undefined)
        const statement = statements?.length === 1 ? statements[0] : undefined
        const expression = statement && (statement.expression as AstNode | undefined)
        const left = expression && (expression.left as AstNode | undefined)
        if (
          inner.type === 'ArrowFunctionExpression' &&
          params?.length === 1 &&
          params[0]?.type === 'Identifier' &&
          (params[0].name as unknown) === 'e' &&
          body?.type === 'BlockStatement' &&
          statement?.type === 'ExpressionStatement' &&
          expression?.type === 'AssignmentExpression' &&
          (expression.operator as unknown) === '=' &&
          left?.type === 'MemberExpression' &&
          !left.computed &&
          (left.object as AstNode)?.type === 'Identifier' &&
          ((left.object as AstNode).name as unknown) === 't' &&
          (left.property as AstNode)?.type === 'Identifier' &&
          ((left.property as AstNode).name as unknown) === '_submitResolve' &&
          (expression.right as AstNode)?.type === 'Identifier' &&
          ((expression.right as AstNode).name as unknown) === 'e' &&
          typeof node.start === 'number' &&
          typeof node.end === 'number' &&
          typeof arg.start === 'number' &&
          typeof arg.end === 'number' &&
          source.slice(node.start, node.end) === TARGET_AWAIT &&
          source.slice(arg.start, arg.end) === TARGET_NEW
        )
          matches.push({ awaitNode: node, newNode: arg })
      }
    }
    for (const child of Object.values(node)) visitTargets(child, seen)
  }
  visitTargets(program, new Set())
  if (matches.length !== 1) return unchanged
  const target = matches[0]
  // The single target must live inside the verified handler declaration so
  // identical text in other functions, strings, or comments never applies.
  if (
    typeof target.awaitNode.start !== 'number' ||
    typeof target.awaitNode.end !== 'number' ||
    target.awaitNode.start < handler.start ||
    target.awaitNode.end > handler.end
  )
    return unchanged
  const start = target.newNode.start as number
  const end = target.newNode.end as number
  return { code: source.slice(0, start) + REPLACEMENT_NEW + source.slice(end), applied: true }
}

/**
 * Experimental local-only self-reported attack tap for the saved game bundle.
 *
 * An isolated sandbox copy of the attack loop was edited with this hook and a
 * DIRECT ARTIFICIAL `FightLines(4)` emitted `game.score`, reaching the
 * receiving browser after a manual target `cmd64`. Real line-clear behavior
 * has NOT been validated.
 *
 * The inserted statement is a proposed local extension (`dsh-attack-v1`,
 * shaped like the validated tuple in `attack-report.ts`): it is NOT part of
 * the official protocol, makes no claim about native line clears, performs no
 * HTTP, keeps no global state, and opens no new connection. It reuses the
 * existing `e.iom.replay._rollingTarget._ws` socket only when that object
 * already points at the page host over the matching WebSocket protocol
 * under `/ribbon/` with `readyState === 1`.
 *
 * Fail-closed: any parse error, missing/ambiguous target, or modified AST
 * returns the original source with `applied:false` and modifies nothing.
 */
export function patchSelfReportedAttackTap(source: string): {
  code: string
  applied: boolean
} {
  const unchanged = { code: source, applied: false as const }
  const ANCHOR = 'for(const s of e.tm.GetTargets()){const i=++t.interactionid;'
  const DECL_TEXT = 'const i=++t.interactionid;'
  // Guarded tap inserted immediately after the first declaration. All names
  // except `location`, `URL`, `r`, `w`, `u`, and `_dsh` already exist in the loop
  // scope (`e` engine, `t` gsm, `n` amount, `s` target gameid, `i` iid).
  const INSERT =
    'try{if(location.hostname!=="tetr.io"&&e.iom.IsLocal()&&!e.c.IsServer()){' +
    'const r=e.iom.replay._rollingTarget,w=r._ws;' +
    'if(w&&w.readyState===1&&typeof w.url==="string"){' +
    'const u=new URL(w.url);' +
    'if(u.host===location.host&&u.protocol===(location.protocol==="https:"?"wss:":"ws:")&&u.pathname.indexOf("/ribbon/")===0){' +
    'r.send("game.score",["dsh-attack-v1",s,n,i,t.garbageacknowledgements.incoming[s]??0,t.lastoffensive.x,t.lastoffensive.y,e.esm.frame])' +
    '}}}}catch(_dsh){}'
  // Already tapped (or foreign tag): never double-insert.
  if (source.includes('dsh-attack-v1')) return unchanged
  // Exact source anchor must occur exactly once; comments/strings that happen
  // to contain it still fail closed below via the AST range check.
  const firstAnchor = source.indexOf(ANCHOR)
  if (firstAnchor === -1 || source.indexOf(ANCHOR, firstAnchor + 1) !== -1) return unchanged
  let program: unknown
  try {
    const parsed = parseSync('client.js', source)
    if (parsed.errors.length) return unchanged
    program = parsed.program
  } catch {
    return unchanged
  }
  const isIdentifier = (node: unknown, name: string): boolean =>
    !!node &&
    typeof node === 'object' &&
    (node as AstNode).type === 'Identifier' &&
    ((node as AstNode).name as unknown) === name
  const functions: AstNode[] = []
  const collectFunctions = (value: unknown, seen: Set<object>): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) collectFunctions(item, seen)
      return
    }
    const node = value as AstNode
    if (
      node.type === 'FunctionDeclaration' &&
      (node.id as AstNode | undefined)?.type === 'Identifier' &&
      ((node.id as AstNode).name as unknown) === 'l' &&
      Array.isArray(node.params) &&
      (node.params as AstNode[]).length === 1 &&
      (node.params as AstNode[])[0]?.type === 'Identifier' &&
      (((node.params as AstNode[])[0] as AstNode).name as unknown) === 'n'
    )
      functions.push(node)
    for (const child of Object.values(node)) collectFunctions(child, seen)
  }
  collectFunctions(program, new Set())
  if (functions.length !== 1) return unchanged
  const fn = functions[0]
  if (typeof fn.start !== 'number' || typeof fn.end !== 'number') return unchanged
  const forOfs: AstNode[] = []
  const collectForOfs = (value: unknown, seen: Set<object>): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) collectForOfs(item, seen)
      return
    }
    const node = value as AstNode
    if (node.type === 'ForOfStatement') {
      const left = node.left as AstNode | undefined
      const right = node.right as AstNode | undefined
      const body = node.body as AstNode | undefined
      const declarator = (left?.declarations as AstNode[] | undefined)?.[0] as AstNode | undefined
      const statements = body && (body.body as AstNode[] | undefined)
      const first = statements?.[0] as AstNode | undefined
      const firstDeclarator = (first?.declarations as AstNode[] | undefined)?.[0] as
        | AstNode
        | undefined
      const init = firstDeclarator?.init as AstNode | undefined
      const target = init?.argument as AstNode | undefined
      const callee = right?.callee as AstNode | undefined
      const calleeObject = callee?.object as AstNode | undefined
      if (
        left?.type === 'VariableDeclaration' &&
        (left.kind as unknown) === 'const' &&
        Array.isArray(left.declarations) &&
        (left.declarations as AstNode[]).length === 1 &&
        declarator?.type === 'VariableDeclarator' &&
        (declarator.id as AstNode | undefined)?.type === 'Identifier' &&
        ((declarator.id as AstNode).name as unknown) === 's' &&
        (declarator.init as unknown) == null &&
        right?.type === 'CallExpression' &&
        Array.isArray(right.arguments) &&
        (right.arguments as AstNode[]).length === 0 &&
        callee?.type === 'MemberExpression' &&
        !callee.computed &&
        (callee.property as AstNode)?.type === 'Identifier' &&
        ((callee.property as AstNode).name as unknown) === 'GetTargets' &&
        calleeObject?.type === 'MemberExpression' &&
        !calleeObject.computed &&
        isIdentifier(calleeObject.object, 'e') &&
        (calleeObject.property as AstNode)?.type === 'Identifier' &&
        ((calleeObject.property as AstNode).name as unknown) === 'tm' &&
        body?.type === 'BlockStatement' &&
        Array.isArray(statements) &&
        statements.length >= 1 &&
        first?.type === 'VariableDeclaration' &&
        (first.kind as unknown) === 'const' &&
        Array.isArray(first.declarations) &&
        (first.declarations as AstNode[]).length === 1 &&
        firstDeclarator?.type === 'VariableDeclarator' &&
        (firstDeclarator.id as AstNode | undefined)?.type === 'Identifier' &&
        ((firstDeclarator.id as AstNode).name as unknown) === 'i' &&
        init?.type === 'UpdateExpression' &&
        (init.operator as unknown) === '++' &&
        (init.prefix as unknown) === true &&
        target?.type === 'MemberExpression' &&
        !target.computed &&
        isIdentifier(target.object, 't') &&
        (target.property as AstNode)?.type === 'Identifier' &&
        ((target.property as AstNode).name as unknown) === 'interactionid' &&
        typeof node.start === 'number' &&
        typeof node.end === 'number' &&
        typeof first.start === 'number' &&
        typeof first.end === 'number'
      )
        forOfs.push(node)
    }
    for (const child of Object.values(node)) collectForOfs(child, seen)
  }
  collectForOfs(program, new Set())
  if (forOfs.length !== 1) return unchanged
  const loop = forOfs[0]
  const loopStart = loop.start as number
  const loopEnd = loop.end as number
  if (loopStart < (fn.start as number) || loopEnd > (fn.end as number)) return unchanged
  const body = loop.body as AstNode
  const statements = body.body as AstNode[]
  const firstDecl = statements[0] as AstNode
  const firstStart = firstDecl.start as number
  const firstEnd = firstDecl.end as number
  // The AST match must correspond to the exact minified anchor text.
  if (source.slice(loopStart, firstEnd) !== ANCHOR) return unchanged
  if (source.slice(firstStart, firstEnd) !== DECL_TEXT) return unchanged
  const contains = (root: unknown, predicate: (node: AstNode) => boolean): boolean => {
    const seen = new Set<object>()
    let found = false
    const visit = (value: unknown): void => {
      if (found || !value || typeof value !== 'object' || seen.has(value)) return
      seen.add(value)
      if (Array.isArray(value)) {
        for (const item of value) visit(item)
        return
      }
      const node = value as AstNode
      if (predicate(node)) {
        found = true
        return
      }
      for (const child of Object.values(node)) visit(child)
    }
    visit(root)
    return found
  }
  const isHasGarbage = (node: AstNode): boolean =>
    node.type === 'MemberExpression' &&
    (((node.property as AstNode)?.type === 'Identifier' &&
      ((node.property as AstNode).name as unknown) === 'hasgarbage') ||
      ((node.property as AstNode)?.type === 'Literal' &&
        (node.property as AstNode).value === 'hasgarbage'))
  const isServerCall = (node: AstNode): boolean => {
    if (node.type !== 'CallExpression') return false
    const callee = node.callee as AstNode | undefined
    if (!callee || callee.type !== 'MemberExpression' || callee.computed) return false
    const object = callee.object as AstNode | undefined
    if (!object || object.type !== 'MemberExpression' || object.computed) return false
    const args = node.arguments as AstNode[] | undefined
    return (
      (callee.property as AstNode)?.type === 'Identifier' &&
      ((callee.property as AstNode).name as unknown) === 'IsServer' &&
      isIdentifier(object.object, 'e') &&
      (object.property as AstNode)?.type === 'Identifier' &&
      ((object.property as AstNode).name as unknown) === 'c' &&
      Array.isArray(args) &&
      args.length === 0
    )
  }
  const isLocalTap = (node: AstNode): boolean => {
    if (node.type !== 'CallExpression') return false
    const callee = node.callee as AstNode | undefined
    const args = node.arguments as AstNode[] | undefined
    return (
      callee?.type === 'Identifier' &&
      (callee.name as unknown) === '_' &&
      Array.isArray(args) &&
      args.length === 2 &&
      args[0]?.type === 'Identifier' &&
      ((args[0] as AstNode).name as unknown) === 'n' &&
      args[1]?.type === 'Identifier' &&
      ((args[1] as AstNode).name as unknown) === 's'
    )
  }
  // Relevant `hasgarbage` gate lives in the enclosing `l(n)`.
  if (!contains(fn, isHasGarbage)) return unchanged
  // Server-vs-local branch lives inside the loop: an `if` testing
  // `e.c.IsServer()` whose alternate reaches the local `_(n,s)` tap.
  const ifs: AstNode[] = []
  {
    const seen = new Set<object>()
    const visit = (value: unknown): void => {
      if (!value || typeof value !== 'object' || seen.has(value)) return
      seen.add(value)
      if (Array.isArray(value)) {
        for (const item of value) visit(item)
        return
      }
      const node = value as AstNode
      if (node.type === 'IfStatement') ifs.push(node)
      for (const child of Object.values(node)) visit(child)
    }
    visit(loop)
  }
  const branched = ifs.some(
    (node) =>
      contains(node.test, isServerCall) &&
      node.alternate !== undefined &&
      node.alternate !== null &&
      contains(node.alternate, isLocalTap),
  )
  if (!branched) return unchanged
  if (!contains(loop, isServerCall) || !contains(loop, isLocalTap)) return unchanged
  const code = source.slice(0, firstEnd) + INSERT + source.slice(firstEnd)
  // The patched output must remain parsable JavaScript.
  try {
    const reparsed = parseSync('client.js', code)
    if (reparsed.errors.length) return unchanged
  } catch {
    return unchanged
  }
  return { code, applied: true }
}

/**
 * Tap periodic local stats reports (`game.score ["dsh-stats-v1", ...]`).
 *
 * The mock server performs no authoritative simulation, so official
 * end-of-match statistics are unknowable server-side. The local engine
 * already computes these exact numbers for its own HUD/replay export, so
 * this patch piggybacks the replay `full`-snapshot cadence (every
 * `fullinterval` frames after `fulloffset`) to also send the current
 * aggregatestats plus counters to the local ribbon server, which keeps the
 * latest report per player and merges it into mock results. Cheat-able
 * client self-report, like the attack tap; the localhost and ribbon-path
 * guards are identical.
 *
 * Insertion point is the statement following the game-loop
 * `if(!setoptions.noreplay){...PushEvent("full",siom.Snapshot())}` block,
 * so reports fire exactly when replay full snapshots do. Computed formulas
 * mirror the client's own replay export: apm from garbage.attack over
 * frames, pps from pieces placed, vsscore from attack+cleared over pieces.
 *
 * Fail-closed: any parse error, missing/ambiguous target, or modified AST
 * returns the original source with `applied:false` and modifies nothing.
 */
export function patchSelfReportedStatsTap(source: string): {
  code: string
  applied: boolean
} {
  const unchanged = { code: source, applied: false as const }
  // Already tapped (or foreign tag): never double-insert.
  if (source.includes('dsh-stats-v1')) return unchanged
  const PUSH_TEXT = 'e.iom.replay.PushEvent("full",e.siom.Snapshot())'
  const firstAnchor = source.indexOf(PUSH_TEXT)
  if (firstAnchor === -1 || source.indexOf(PUSH_TEXT, firstAnchor + 1) !== -1) return unchanged
  let program: unknown
  try {
    const parsed = parseSync('client.js', source)
    if (parsed.errors.length) return unchanged
    program = parsed.program
  } catch {
    return unchanged
  }
  const isFullPush = (node: unknown): boolean => {
    if (!node || typeof node !== 'object') return false
    const call = node as AstNode
    if (call.type !== 'CallExpression') return false
    const callee = call.callee as AstNode | undefined
    if (
      callee?.type !== 'MemberExpression' ||
      callee.computed ||
      (callee.property as AstNode)?.type !== 'Identifier' ||
      ((callee.property as AstNode).name as unknown) !== 'PushEvent'
    )
      return false
    const args = call.arguments as AstNode[] | undefined
    if (!Array.isArray(args) || args.length !== 2) return false
    if (args[0]?.type !== 'Literal' || args[0].value !== 'full') return false
    const snapshot = args[1]
    if (snapshot?.type !== 'CallExpression') return false
    const snapCallee = snapshot.callee as AstNode | undefined
    return (
      snapCallee?.type === 'MemberExpression' &&
      !snapCallee.computed &&
      (snapCallee.property as AstNode)?.type === 'Identifier' &&
      ((snapCallee.property as AstNode).name as unknown) === 'Snapshot'
    )
  }
  const isNoreplayGate = (node: unknown): boolean => {
    if (!node || typeof node !== 'object') return false
    const test = node as AstNode
    if (test.type !== 'UnaryExpression' || (test.operator as unknown) !== '!') return false
    const inner = test.argument as AstNode | undefined
    if (inner?.type !== 'MemberExpression' || inner.computed) return false
    return (
      (inner.property as AstNode)?.type === 'Identifier' &&
      ((inner.property as AstNode).name as unknown) === 'noreplay'
    )
  }
  // The observed game loop guards replay work with one comma-chained `if`
  // whose final condition is `!...noreplay`.
  const isNoreplayTest = (node: unknown): boolean => {
    if (!node || typeof node !== 'object') return false
    const test = node as AstNode
    if (isNoreplayGate(test)) return true
    if (test.type !== 'SequenceExpression' || !Array.isArray(test.expressions)) return false
    const expressions = test.expressions as AstNode[]
    if (expressions.length === 0) return false
    return isNoreplayGate(expressions[expressions.length - 1])
  }
  const blocks: AstNode[] = []
  const seen = new Set<object>()
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    const node = value as AstNode
    if (
      node.type === 'IfStatement' &&
      isNoreplayTest(node.test) &&
      typeof node.start === 'number' &&
      typeof node.end === 'number'
    )
      blocks.push(node)
    for (const child of Object.values(node)) visit(child)
  }
  visit(program)
  // The replay-full block must be unique: exactly one `if(!...noreplay)`
  // containing the full-snapshot push.
  const matches = blocks.filter((node) => {
    const found = { hit: false }
    const inner = new Set<object>()
    const walk = (value: unknown): void => {
      if (found.hit || !value || typeof value !== 'object' || inner.has(value)) return
      inner.add(value)
      if (Array.isArray(value)) {
        for (const item of value) walk(item)
        return
      }
      const current = value as AstNode
      if (
        current.type === 'LogicalExpression' &&
        (current.operator as unknown) === '||' &&
        isFullPush((current.right as AstNode | undefined) ?? null)
      ) {
        found.hit = true
        return
      }
      // Direct push without the modulo guard would be a different layout.
      if (isFullPush(current)) {
        found.hit = true
        return
      }
      for (const child of Object.values(current)) walk(child)
    }
    walk(node.consequent)
    return found.hit
  })
  if (matches.length !== 1) return unchanged
  const block = matches[0]!
  const blockEnd = block.end as number
  // The AST match must correspond to the exact minified anchor text.
  const blockSource = source.slice(block.start as number, blockEnd)
  if (!blockSource.includes(PUSH_TEXT)) return unchanged
  if (!blockSource.includes('fullinterval') || !blockSource.includes('fulloffset')) return unchanged
  const INSERT =
    'try{if(location.hostname!=="tetr.io"&&e.iom.IsLocal()&&!e.c.IsServer()){' +
    'var _dshF=e.esm.frame;' +
    'if(_dshF>0){' +
    'var _dshN=_dshF-t.setoptions.fulloffset;' +
    'if(t.setoptions.zenith?_dshF%60===0:(0===_dshN||_dshN%t.setoptions.fullinterval===0)){' +
    'var _dshR=e.iom.replay._rollingTarget,_dshW=_dshR&&_dshR._ws;' +
    'if(_dshW&&_dshW.readyState===1&&typeof _dshW.url==="string"){' +
    'var _dshU=new URL(_dshW.url);' +
    'if(_dshU.host===location.host&&_dshU.protocol===(location.protocol==="https:"?"wss:":"ws:")&&_dshU.pathname.indexOf("/ribbon/")===0){' +
    'if(t.setoptions.zenith){_dshR.send("game.score",["dsh-zenith-altitude-v1",e.esm.gameid,t.stats.zenith.altitude]);}else{' +
    'var _dshG=t.stats.garbage,_dshP=t.stats.piecesplaced,' +
    '_dshM=Math.max(1,_dshF/60),' +
    '_dshI=(_dshG.attack+_dshG.cleared)/Math.max(1,_dshP),' +
    '_dshA=(_dshG.attack||0)/(_dshF/3600||1),' +
    '_dshC=(_dshP||0)/(_dshF/60||1);' +
    '_dshR.send("game.score",["dsh-stats-v1",e.esm.gameid,_dshA,_dshC,_dshI*(_dshP/_dshM)*100,t.stats.kills,_dshG.sent,_dshG.received]);' +
    '}}}}}}}catch(_dshS){}'
  const code = source.slice(0, blockEnd) + INSERT + source.slice(blockEnd)
  // The patched output must remain parsable JavaScript.
  try {
    const reparsed = parseSync('client.js', code)
    if (reparsed.errors.length) return unchanged
  } catch {
    return unchanged
  }
  return { code, applied: true }
}

/**
 * Disable the client anti-debug `debugger` trip (`function p(){...}` + `setInterval(p,1e3)`).
 *
 * The saved bundle runs a `new Function` debugger template inside
 * a parameterless `function p`, invoked every second via `setInterval(p,1e3)`.
 * With DevTools open this pauses execution once per second, which blocks local
 * debugging of the selfhosted client. The patch empties only that `p` body to
 * `function p(){}` so the interval becomes a harmless no-op; game logic is
 * untouched.
 *
 * Fail-closed: any parse error, missing/ambiguous target, or modified AST
 * returns the original source with `applied:false` and modifies nothing.
 */
export function patchDisableDebuggerLoop(source: string): {
  code: string
  applied: boolean
} {
  const unchanged = { code: source, applied: false as const }
  let program: unknown
  try {
    const parsed = parseSync('client.js', source)
    if (parsed.errors.length) return unchanged
    program = parsed.program
  } catch {
    return unchanged
  }
  const debuggerNews: AstNode[] = []
  const intervalCalls: AstNode[] = []
  const pFunctions: AstNode[] = []
  const seen = new Set<object>()
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) visit(item)
      return
    }
    const node = value as AstNode
    if (
      node.type === 'NewExpression' &&
      (node.callee as AstNode | undefined)?.type === 'Identifier' &&
      ((node.callee as AstNode).name as unknown) === 'Function' &&
      Array.isArray(node.arguments) &&
      (node.arguments as AstNode[]).length === 1 &&
      (node.arguments as AstNode[])[0]?.type === 'TemplateLiteral'
    ) {
      const template = (node.arguments as AstNode[])[0] as AstNode
      const quasis = (template.quasis as AstNode[] | undefined) ?? []
      const first = quasis[0] as AstNode | undefined
      const cooked = (first?.value as { cooked?: unknown } | undefined)?.cooked
      // The observed template embeds one `${(new Date).getFullYear()}`
      // expression, so any expression count is accepted; the `debugger;`
      // prefix plus the single overall occurrence keeps this specific.
      if (
        first?.type === 'TemplateElement' &&
        typeof cooked === 'string' &&
        cooked.startsWith('debugger;')
      )
        debuggerNews.push(node)
    }
    if (
      node.type === 'CallExpression' &&
      (node.callee as AstNode | undefined)?.type === 'Identifier' &&
      ((node.callee as AstNode).name as unknown) === 'setInterval' &&
      Array.isArray(node.arguments) &&
      (node.arguments as AstNode[]).length === 2 &&
      (node.arguments as AstNode[])[0]?.type === 'Identifier' &&
      (((node.arguments as AstNode[])[0] as AstNode).name as unknown) === 'p' &&
      (node.arguments as AstNode[])[1]?.type === 'Literal' &&
      ((node.arguments as AstNode[])[1] as AstNode).value === 1000
    )
      intervalCalls.push(node)
    if (
      node.type === 'FunctionDeclaration' &&
      (node.id as AstNode | undefined)?.type === 'Identifier' &&
      ((node.id as AstNode).name as unknown) === 'p' &&
      Array.isArray(node.params) &&
      (node.params as AstNode[]).length === 0 &&
      (node.body as AstNode | undefined)?.type === 'BlockStatement'
    )
      pFunctions.push(node)
    for (const child of Object.values(node)) visit(child)
  }
  visit(program)
  // Exactly one debugger template and one setInterval(p,1e3) overall; the
  // template must live inside exactly one parameterless `function p`
  // (minified bundles contain other same-named functions).
  if (debuggerNews.length !== 1 || intervalCalls.length !== 1 || pFunctions.length < 1)
    return unchanged
  const contains = (root: unknown): boolean => {
    const innerSeen = new Set<object>()
    let found = false
    const innerVisit = (value: unknown): void => {
      if (found || !value || typeof value !== 'object' || innerSeen.has(value)) return
      innerSeen.add(value)
      if (value === debuggerNews[0]) {
        found = true
        return
      }
      if (Array.isArray(value)) {
        for (const item of value) innerVisit(item)
        return
      }
      for (const child of Object.values(value)) innerVisit(child)
    }
    innerVisit(root)
    return found
  }
  const candidates = pFunctions.filter((fn) => contains(fn))
  if (candidates.length !== 1) return unchanged
  const fn = candidates[0]
  const body = fn.body as AstNode
  if (typeof body.start !== 'number' || typeof body.end !== 'number') return unchanged
  const code = source.slice(0, body.start) + '{}' + source.slice(body.end)
  // The patched output must remain parsable JavaScript.
  try {
    const reparsed = parseSync('client.js', code)
    if (reparsed.errors.length) return unchanged
  } catch {
    return unchanged
  }
  return { code, applied: true }
}

/** Public asset extensions observed for optional resources. */
