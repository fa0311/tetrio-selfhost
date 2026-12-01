import { parseSync } from 'oxc-parser'

/** An independently downloadable script, keyed by its original path and query. */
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
  /** Present only when downloadResources is enabled. */
  resources?: ClientResource[]
}

export interface ClientOptions {
  /** Origin hosting the upstream client, normally https://tetr.io. */
  upstream?: string
  /** Local HTTP origin; websocket URLs use the corresponding ws/wss scheme. */
  localOrigin: string
  /** Additional upstream hostnames whose absolute URLs should be routed locally. */
  backendHosts?: string[]
  /** Download a bounded, same-origin set of public static resources. */
  downloadResources?: boolean
  /**
   * Per-request deadline in milliseconds covering all redirect hops, the
   * response fetch, streaming reads, and the arrayBuffer fallback.
   * Safe integer 25..60000, defaults to 10000. Validated before any fetch.
   */
  requestTimeoutMs?: number
  /** Aggregate resource bytes, a safe integer from 1 MiB to 256 MiB; defaults to 20 MiB. */
  maxResourceBytes?: number
  /** Explicit extra paths (e.g. from a runtime harvest) fetched as optional resources. */
  extraResourcePaths?: string[]
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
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
 * the known Zenith result handler (`er(e,t)` or the 20261129 `ir(e,t)`)
 * with a local-only fallback that reuses the real local `e.replay.results`
 * when `game.submit` is unavailable. The fallback only runs on
 * `location.hostname === "127.0.0.1"` for zenith games and reports
 * `submitted:false`, so it never leaves the browser.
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
    'new Promise((resolve=>{t._submitResolve=resolve;if(location.hostname==="127.0.0.1"&&e?.options?.zenith===true)setTimeout(()=>{if(t._submitResolve!==resolve)return;const x=e.replay?.results;if(x?.stats&&x?.aggregatestats)t.HasSubmitted({xp:0,ranks:null,ally:null,submitted:false,record:{gamemode:"zenith",results:x,extras:{zenith:{mods:e.options.zenith_mods??[],peakPos:0,finalPos:0}}}})},1000)}))'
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
      if (name === 'ir') renamedHandlers.push(node)
    }
    for (const child of Object.values(node)) visitFunctions(child, seen)
  }
  visitFunctions(program, new Set())
  const handlers = legacyHandlers.length ? legacyHandlers : renamedHandlers
  if (handlers.length !== 1) return unchanged
  const handler = handlers[0]
  if (typeof handler.start !== 'number' || typeof handler.end !== 'number') return unchanged
  if (!legacyHandlers.length) {
    const zenithPrefix =
      'async function ir(e,t){sr.TRANSITION_LOCK=!0,document.body.classList.add("multiplextransitionlock"),t._Refresh();' +
      `const n=Date.now(),s=${TARGET_AWAIT};s.stats&&ni.setZenithStats(s.stats),t.lastZenith=s,`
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
 * already points at this server (`127.0.0.1`, `location.port`, `ws:` for local
 * HTTP, pathname under `/ribbon/`) with `readyState === 1`.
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
    'try{if(location.hostname==="127.0.0.1"&&e.iom.IsLocal()&&!e.c.IsServer()){' +
    'const r=e.iom.replay._rollingTarget,w=r._ws;' +
    'if(w&&w.readyState===1&&typeof w.url==="string"){' +
    'const u=new URL(w.url);' +
    'if(u.hostname==="127.0.0.1"&&u.port===location.port&&u.protocol==="ws:"&&u.pathname.indexOf("/ribbon/")===0){' +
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
    'try{if(location.hostname==="127.0.0.1"&&e.iom.IsLocal()&&!e.c.IsServer()){' +
    'var _dshF=e.esm.frame;' +
    'if(_dshF>0){' +
    'var _dshN=_dshF-t.setoptions.fulloffset;' +
    'if(0===_dshN||_dshN%t.setoptions.fullinterval===0){' +
    'var _dshR=e.iom.replay._rollingTarget,_dshW=_dshR&&_dshR._ws;' +
    'if(_dshW&&_dshW.readyState===1&&typeof _dshW.url==="string"){' +
    'var _dshU=new URL(_dshW.url);' +
    'if(_dshU.hostname==="127.0.0.1"&&_dshU.port===location.port&&_dshU.protocol==="ws:"&&_dshU.pathname.indexOf("/ribbon/")===0){' +
    'var _dshG=t.stats.garbage,_dshP=t.stats.piecesplaced,' +
    '_dshM=Math.max(1,_dshF/60),' +
    '_dshI=(_dshG.attack+_dshG.cleared)/Math.max(1,_dshP),' +
    '_dshA=(_dshG.attack||0)/(_dshF/3600||1),' +
    '_dshC=(_dshP||0)/(_dshF/60||1);' +
    '_dshR.send("game.score",["dsh-stats-v1",e.esm.gameid,_dshA,_dshC,_dshI*(_dshP/_dshM)*100,t.stats.kills,_dshG.sent,_dshG.received]);' +
    '}}}}}}catch(_dshS){}'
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
      (((node.id as AstNode).name as unknown) === 'p' &&
        Array.isArray(node.params) &&
        (node.params as AstNode[]).length === 0 &&
        (node.body as AstNode | undefined)?.type === 'BlockStatement')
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
const PUBLIC_ASSET_EXTENSION =
  /\.(?:css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|fnt|json|webmanifest|mp3|ogg|wav|mp4|webm)$/i

/** Exact optional descriptor observed during local Quick Play startup. */
const EXACT_RCD_PATHNAME = '/res/bgm/zenith.rcd'

/** Exact observed Zenith BGM entry buffer from the saved `/res/bgm/zenith.rcd`.
 * Single optional candidate only; no wildcards, variants, query, or `m4a` guesses.
 * The static game loader resolves `/res/bgm/${track}/${buffer}.${extension}` and
 * the browser chose ogg for Opus in the observed log. Other entry names remain
 * unavailable. */
const EXACT_ZENITH_FLOOR1_OGG_PATHNAME = '/res/bgm/zenith/floor1.ogg' as const

/** Exact versioned sound atlases already downloaded directly; redirects may target them. */
const EXACT_SFX_RSD_PATHNAMES = new Set(['/sfx/tetrio.aac.rsd', '/sfx/tetrio.opus.rsd'])

/** Nine exact optional PNGs observed as local 404s during disconnected Quick Play. */
const NEW_EXACT_PNG_PATHNAMES = new Set([
  '/res/panelsoil/stars.png',
  '/res/panelsoil/stars_mask.png',
  '/res/panelsoil/moon.png',
  '/res/panelsoil/gradient.png',
  '/res/panelsoil/edge.png',
  '/res/scoreside.png',
  '/res/ruler.png',
  '/res/rulerpb.png',
  '/res/skins/board/zenith/zenithrank.png',
])

/** Prefix A for 54 exact optional panelsoil zenith backgrounds observed missing once as 404s. */
const PANELSOIL_ZENITH_HX_PREFIX = '/res/panelsoil/zenith/hx/' as const

/** Prefix B for 34 exact optional zenith mod icons observed missing once as 404s. */
const ZENITH_MODS_PREFIX = '/res/zenith-mods/' as const

/** Exact basenames under prefix A; no wildcards, ranges, IDs, or query. */
const PANELSOIL_ZENITH_HX_BASENAMES = [
  'Arena_A1-A1.png',
  'Arena_A1-A2.png',
  'Arena_B1-A1.png',
  'Arena_B1-A2.png',
  'Arena_B2-A1.png',
  'Arena_B3-A1.png',
  'Arena_B3-A2.png',
  'Arena_C1-A1.png',
  'Casino_A1-A1.png',
  'Casino_A1-A2.png',
  'Casino_B1-A1.png',
  'Casino_B2-A1.png',
  'Core_A1-A1.png',
  'Core_A1-A2.png',
  'Core_B1-A1.png',
  'Core_B1-A2.png',
  'Core_B2-A1.png',
  'Core_C1-A1.png',
  'Corruption_A1-A1.png',
  'Corruption_A1-A2.png',
  'Corruption_B1-A1.png',
  'Corruption_B1-A2.png',
  'Corruption_B2-A1.png',
  'Corruption_B2-A2.png',
  'Corruption_C1-A1.png',
  'Corruption_C1-A2.png',
  'Corruption_C2-A1.png',
  'Corruption_C2-A2.png',
  'Corruption_D1-A1.png',
  'Corruption_D2-A1.png',
  'Hall_1A-A1.png',
  'Hotel_A1-A1.png',
  'Hotel_A1-A2.png',
  'Hotel_B1-A1.png',
  'Lab_A1-A1.png',
  'Lab_A1-A2.png',
  'Lab_A2-A1.png',
  'Lab_A2-A2.png',
  'Lab_B1-A1.png',
  'Lab_B1-A2.png',
  'Lab_C1-A1.png',
  'Lab_C1-A2.png',
  'Museum_A1-A1.png',
  'Museum_A1-A2.png',
  'Museum_B1-A1.png',
  'Museum_B1-A2.png',
  'Museum_C1-A1.png',
  'Museum_C1-A2.png',
  'Museum_C2-A1.png',
  'Museum_C2-A2.png',
  'Office_A1-A1.png',
  'Office_A1-A2.png',
  'Office_B1-A1.png',
  'Office_B2-A1.png',
] as const

/** Exact basenames for 41 additional optional panelsoil zenith backgrounds.
 * Statically derived as the exact set difference between the 95 distinct
 * literal `/res/panelsoil/zenith/hx/<basename>.png` entries in the single
 * `hx` texture table of the saved game bundle and the existing 54 exact
 * basenames above. No guessing, ranges, IDs, wildcards, or query. Pattern
 * match is NOT proof of origin, user association, nor upstream availability,
 * and these 41 are NOT claimed to correspond to any previously observed
 * additional HX 404s (those filenames were not recorded). */
const PANELSOIL_ZENITH_HX_BASENAMES_41 = [
  'Arena_Front-A1.png',
  'Arena_Front-A2.png',
  'Arena_Front-A3.png',
  'Casino_A1b-A1.png',
  'Casino_A1b-A2.png',
  'Casino_Front-A1.png',
  'Casino_Front-A2.png',
  'Casino_Front-A3.png',
  'Core_Front-A1.png',
  'Core_Front-A2.png',
  'Core_Front-A3.png',
  'Core_Front-A4.png',
  'Core_Front-A5.png',
  'Corruption_D1-A2.png',
  'Corruption_D2-A2.png',
  'Corruption_Front-A1.png',
  'Corruption_Front-A2.png',
  'Corruption_Front-A3.png',
  'Corruption_Front-A4.png',
  'Corruption_Front-A5.png',
  'Corruption_Front-A6.png',
  'Hall_Front-A1.png',
  'Hotel_Back1-A1.png',
  'Hotel_Back2-A1.png',
  'Hotel_Front-A1.png',
  'Hotel_Front-A2.png',
  'Lab_Front-A1.png',
  'Lab_Front-A2.png',
  'Lab_Front-A3.png',
  'Lab_Front-A4.png',
  'Lab_Front-A5.png',
  'Museum_Front-A1.png',
  'Museum_Front-A2.png',
  'Museum_Front-A3.png',
  'Museum_Front-A4.png',
  'Office_Front-A1.png',
  'Office_Front-A2.png',
  'Office_Front-A3.png',
  'Office_Front-A4.png',
  'Platform_Back-A1.png',
  'Platform_Front-A1.png',
] as const

/** Exact basenames under prefix B; no wildcards, ranges, IDs, or query. */
const ZENITH_MODS_BASENAMES = [
  'allspin-back.png',
  'allspin-throb.png',
  'allspin.png',
  'crystal-dark.png',
  'crystal-supporter.png',
  'crystal.png',
  'doublehole-back.png',
  'doublehole-throb.png',
  'doublehole.png',
  'duo-back.png',
  'duo.png',
  'expert-back.png',
  'expert-throb.png',
  'expert.png',
  'glass-a.png',
  'glass-b.png',
  'gravity-back.png',
  'gravity-throb.png',
  'gravity.png',
  'invisible-back.png',
  'invisible-throb.png',
  'invisible.png',
  'lockover-supporter.png',
  'messy-back.png',
  'messy-throb.png',
  'messy.png',
  'nohold-back.png',
  'nohold-throb.png',
  'nohold.png',
  'throb-a.png',
  'throb-b.png',
  'volatile-back.png',
  'volatile-throb.png',
  'volatile.png',
] as const

/**
 * Bounded immutable exact list of 88 optional PNG candidates observed missing once
 * as 404s during network-isolated anonymous Quick Play. Pattern match is NOT proof
 * of origin, user association, nor upstream availability. They are requested during
 * future resource-enabled downloads; existing snapshots are never modified.
 */
const NEW_EXACT_88_PNG_PATHS: readonly string[] = Object.freeze([
  ...PANELSOIL_ZENITH_HX_BASENAMES.map((base) => `${PANELSOIL_ZENITH_HX_PREFIX}${base}`),
  ...ZENITH_MODS_BASENAMES.map((base) => `${ZENITH_MODS_PREFIX}${base}`),
])

/**
 * Bounded immutable exact list of 41 additional optional PNG candidates.
 * Exact static set difference described on PANELSOIL_ZENITH_HX_BASENAMES_41:
 * requested only in a trailing phase after all existing pending resources,
 * only when the known game bundle is present with downloadResources. Future
 * downloads only; existing snapshots are never modified. No availability or
 * correspondence claim; up to 41 additional sequential requests with 10s per
 * request (total can be much longer). Bounded by the same 512-count and
 * aggregate byte budget; skips warn without failing required/skin/startup.
 */
const NEW_EXACT_41_PNG_PATHS: readonly string[] = Object.freeze(
  PANELSOIL_ZENITH_HX_BASENAMES_41.map((base) => `${PANELSOIL_ZENITH_HX_PREFIX}${base}`),
)

/** Observed exact candidates requiring strict MIME validation. */
const NEW_EXACT_MIME_PATHNAMES = new Set([
  ...NEW_EXACT_PNG_PATHNAMES,
  EXACT_RCD_PATHNAME,
  EXACT_ZENITH_FLOOR1_OGG_PATHNAME,
  ...NEW_EXACT_88_PNG_PATHS,
  ...NEW_EXACT_41_PNG_PATHS,
])

/** First four bytes required for the single optional ogg candidate (`OggS`). */
const OGGS_MAGIC = [0x4f, 0x67, 0x67, 0x53] as const

function hasOggsMagic(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 4 &&
    bytes[0] === OGGS_MAGIC[0] &&
    bytes[1] === OGGS_MAGIC[1] &&
    bytes[2] === OGGS_MAGIC[2] &&
    bytes[3] === OGGS_MAGIC[3]
  )
}

/** Same-origin prefixes that must never be fetched via an optional-asset redirect. */
const REDIRECT_FORBIDDEN_PREFIX = /^\/(?:api|socket\.io|users|auth|user-content)(?:\/|$)/i

/**
 * Strict public-path check for optional-asset redirect targets.
 * Mirrors the initial `allowed()` policy but stays universal on redirects:
 * direct `extraResourcePaths` keep existing behavior, redirect hops do not.
 * Pure and sanitized: callers log only `pathname`, never query/credentials.
 */
function isAllowedOptionalRedirectTarget(target: URL, upstream: URL): boolean {
  if (target.origin !== upstream.origin) return false
  if (target.username || target.password) return false
  if (!['http:', 'https:'].includes(target.protocol)) return false
  const pathname = target.pathname
  if (/%|\\/.test(pathname)) return false
  if (/(^|\/)\.\.(?:\/|$)/.test(pathname)) return false
  if (REDIRECT_FORBIDDEN_PREFIX.test(pathname)) return false
  if (
    pathname !== EXACT_RCD_PATHNAME &&
    !EXACT_SFX_RSD_PATHNAMES.has(pathname) &&
    !PUBLIC_ASSET_EXTENSION.test(pathname)
  )
    return false
  return true
}

/**
 * Fail-closed raw check on a redirect `Location` value before URL resolution.
 * URL normalization hides encoded dot segments (`%2e`) and resolves literal
 * `../`, so the raw path (query/fragment excluded) must reject `%`, `\`,
 * and dot segments. Harmless percent-encoded query/fragment stays allowed.
 */
function hasDangerousRawRedirectPath(location: string): boolean {
  const withoutFragment = (location.split('#', 1)[0] ?? '').toString()
  const pathPart = (withoutFragment.split('?', 1)[0] ?? '').toString()
  if (pathPart.includes('\\')) return true
  if (pathPart.includes('%')) return true
  if (/(^|\/)\.\.(\/|$)/.test(pathPart)) return true
  if (/(^|\/)\.(\/|$)/.test(pathPart)) return true
  return false
}

/** Fetch the public HTML and its same-origin external scripts; no credentials are sent. */
export async function downloadClient(options: ClientOptions): Promise<DownloadedClient> {
  const maxResourceBytes =
    options.maxResourceBytes === undefined ? 20 * 1024 * 1024 : options.maxResourceBytes
  if (
    !Number.isSafeInteger(maxResourceBytes) ||
    maxResourceBytes < 1024 * 1024 ||
    maxResourceBytes > 256 * 1024 * 1024
  )
    throw new Error('maxResourceBytes must be a safe integer between 1 MiB and 256 MiB')
  const requestTimeoutMs =
    options.requestTimeoutMs === undefined ? 10_000 : options.requestTimeoutMs
  if (!Number.isSafeInteger(requestTimeoutMs) || requestTimeoutMs < 25 || requestTimeoutMs > 60_000)
    throw new Error('requestTimeoutMs must be a safe integer between 25 and 60000')
  const upstream = new URL(options.upstream ?? 'https://tetr.io')
  if (!['http:', 'https:'].includes(upstream.protocol) || upstream.username || upstream.password)
    throw new Error('upstream must be an HTTP(S) URL without credentials')
  const request = options.fetch ?? fetch
  const maxBytes = 8 * 1024 * 1024
  async function getBytes(
    url: URL,
    optional = false,
    byteLimit = maxBytes,
    enforcePublicRedirect = false,
  ): Promise<{ bytes: Uint8Array; contentType: string; declaredContentType: string } | null> {
    // One deadline per getBytes invocation covering every redirect hop, the
    // response fetch, streaming reads, and the arrayBuffer fallback. The
    // AbortController signal is passed to fetch; fetch/reader.read/
    // arrayBuffer implementations that ignore the signal are still bounded by
    // Promise.race against the same timer. Limits: local cancellation only.
    // An underlying injected promise may continue in the background despite
    // the local timeout (no OS network isolation); the race keeps our wait
    // bounded and the losing promise stays handled via the race subscription.
    const controller = new AbortController()
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
    let timedOut = false
    const timeoutMessage = `Client download timed out: ${url.pathname}`
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true
        try {
          controller.abort()
        } catch {
          /* ignore */
        }
        // Cancel without unbounded waiting: do not await even if cancel
        // never settles; release the lock best effort when it settles.
        try {
          const pending = reader?.cancel()
          if (pending) {
            pending.then(
              () => {
                try {
                  reader?.releaseLock()
                } catch {
                  /* ignore */
                }
              },
              () => {
                try {
                  reader?.releaseLock()
                } catch {
                  /* ignore */
                }
              },
            )
          }
        } catch {
          try {
            reader?.releaseLock()
          } catch {
            /* ignore */
          }
        }
        reject(new Error(timeoutMessage))
      }, requestTimeoutMs)
    })
    // Observe the timeout rejection immediately so a synchronous fail-closed
    // throw before the first race never leaves it unobserved.
    timeoutPromise.then(
      () => {},
      () => {},
    )
    const race = async <T>(input: Promise<T>): Promise<T> => {
      const result = await Promise.race([input, timeoutPromise])
      // Cancelling a pending stream read can resolve it before the timeout
      // rejection wins the microtask race. Never accept that partial result.
      if (timedOut) throw new Error(timeoutMessage)
      return result
    }
    try {
      let current = url
      let response: Response | undefined
      for (let redirects = 0; redirects <= 5; redirects++) {
        if (
          current.origin !== upstream.origin ||
          current.username ||
          current.password ||
          !['http:', 'https:'].includes(current.protocol)
        )
          throw new Error(`Unexpected cross-origin or credentialed URL for ${url.pathname}`)
        // Public resources keep their direct acquisition behavior, but every
        // redirect hop must satisfy the public path policy before requesting.
        // `optional` (404 tolerance) stays separate from redirect policy so
        // script fallbacks (`/js/tetrio.js`, service workers) keep validated behavior.
        if (
          enforcePublicRedirect &&
          redirects > 0 &&
          !isAllowedOptionalRedirectTarget(current, upstream)
        )
          throw new Error(`Invalid redirect for ${url.pathname}`)
        response = await race(
          request(current.toString(), {
            redirect: 'manual',
            credentials: 'omit',
            signal: controller.signal,
          }),
        )
        if (response.url) {
          let seen: URL
          try {
            seen = new URL(response.url)
          } catch {
            throw new Error(`Invalid redirect for ${url.pathname}`)
          }
          if (seen.origin !== upstream.origin)
            throw new Error(`Unexpected cross-origin redirect for ${url.pathname}`)
          // Only a differing `response.url` hints at a followed redirect.
          // A normal 200 whose `url` equals the request (real-like fetch) must
          // not impose the public-asset policy on scripts/`.rsd`.
          if (
            enforcePublicRedirect &&
            seen.href !== current.href &&
            !isAllowedOptionalRedirectTarget(seen, upstream)
          )
            throw new Error(`Invalid redirect for ${url.pathname}`)
        }
        if (![301, 302, 303, 307, 308].includes(response.status)) break
        const location = response.headers.get('location')
        if (!location || redirects === 5) throw new Error(`Invalid redirect for ${url.pathname}`)
        if (enforcePublicRedirect && hasDangerousRawRedirectPath(location))
          throw new Error(`Invalid redirect for ${url.pathname}`)
        try {
          current = new URL(location, current)
        } catch {
          throw new Error(`Invalid redirect for ${url.pathname}`)
        }
      }
      if (!response) throw new Error('Missing response')
      if (optional && response.status === 404) {
        if (timer) clearTimeout(timer)
        return null
      }
      if (!response.ok)
        throw new Error(
          `Client download failed (${response.status}) for ${url.origin}${url.pathname}`,
        )
      const length = response.headers.get('content-length')
      if (length && Number(length) > byteLimit)
        throw new Error(`Client resource too large: ${url.pathname}`)
      reader = response.body?.getReader()
      if (!reader) {
        const buffer = await race(response.arrayBuffer())
        const fallback = new Uint8Array(buffer)
        if (fallback.byteLength > byteLimit)
          throw new Error(`Client resource too large: ${url.pathname}`)
        if (timer) clearTimeout(timer)
        return {
          bytes: fallback,
          contentType: response.headers.get('content-type') ?? 'application/octet-stream',
          declaredContentType: response.headers.get('content-type') ?? '',
        }
      }
      const chunks: Uint8Array[] = []
      let size = 0
      let chunkCount = 0
      let limitExceeded = false
      try {
        while (true) {
          const { done, value } = await race(reader.read())
          if (done) break
          // Immediately fulfilled empty chunks can starve the deadline timer;
          // count every read and do not retain empty chunks.
          if (++chunkCount > 65_536) {
            limitExceeded = true
            throw new Error(`Client resource has too many chunks: ${url.pathname}`)
          }
          size += value.byteLength
          if (size > byteLimit) {
            limitExceeded = true
            throw new Error(`Client resource too large: ${url.pathname}`)
          }
          if (value.byteLength !== 0) chunks.push(value)
        }
      } finally {
        if (!timedOut) {
          if (limitExceeded) {
            // Cancellation is advisory: a hostile stream may never settle it.
            // Keep the original size error rather than waiting for the timer.
            try {
              void reader.cancel().catch(() => {})
            } catch {
              /* ignore */
            }
          }
          try {
            reader.releaseLock()
          } catch {
            /* ignore */
          }
        }
      }
      const bytes = new Uint8Array(size)
      let offset = 0
      for (const chunk of chunks) {
        bytes.set(chunk, offset)
        offset += chunk.length
      }
      if (timer) clearTimeout(timer)
      return {
        bytes,
        contentType: response.headers.get('content-type') ?? 'application/octet-stream',
        declaredContentType: response.headers.get('content-type') ?? '',
      }
    } catch (error) {
      if (timer) clearTimeout(timer)
      if (timedOut) {
        if (optional) return null
        throw new Error(timeoutMessage)
      }
      try {
        controller.abort()
      } catch {
        /* ignore */
      }
      throw error
    }
  }
  async function get(url: URL, optional = false): Promise<string | null> {
    const result = await getBytes(url, optional)
    return result === null ? null : new TextDecoder().decode(result.bytes)
  }
  let html = (await get(upstream))!
  const urls = new Map<string, URL>()
  // Script tags are discovered from the document, rather than assuming a fixed bundle name.
  html = html.replace(
    /<script\b[^>]*\ssrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>/gi,
    (tag, doubleQuoted, singleQuoted, unquoted) => {
      const raw = doubleQuoted ?? singleQuoted ?? unquoted
      let url: URL
      try {
        url = new URL(raw, upstream)
      } catch {
        return tag
      }
      if (
        url.origin !== upstream.origin ||
        url.username ||
        url.password ||
        !['http:', 'https:'].includes(url.protocol)
      )
        return tag
      url.hash = ''
      urls.set(url.pathname + url.search, url)
      // Make absolute upstream script references resolve to this server instead.
      return tag
        .replace(
          /(\ssrc\s*=\s*)(?:"[^"]*"|'[^']*'|[^\s>]+)/i,
          (_match: string, prefix: string) => `${prefix}"${url.pathname + url.search}"`,
        )
        .replace(/\s+integrity\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/i, '')
    },
  )
  if (!urls.size)
    throw new Error(
      'No same-origin script tags found in upstream HTML; client layout may have changed',
    )
  if (urls.size > 100) throw new Error('Too many client scripts')
  const scripts = await Promise.all(
    [...urls.values()].map(async (url): Promise<ClientScript> => {
      const source = (await get(url))!
      const patched = patchClientJavaScript(source, options)
      return {
        url: url.origin + url.pathname,
        path: url.pathname + url.search,
        source: patched.code,
        replacements: patched.replacements,
      }
    }),
  )
  // The game bundle may be loaded indirectly and absent from the HTML tags.
  const bundleUrl = new URL('/js/tetrio.js', upstream)
  if (!scripts.some((script) => script.path.split('?')[0] === bundleUrl.pathname)) {
    const source = await get(bundleUrl, true)
    if (source !== null) {
      const patched = patchClientJavaScript(source, options)
      scripts.push({
        url: bundleUrl.href,
        path: bundleUrl.pathname,
        source: patched.code,
        replacements: patched.replacements,
      })
    }
  }
  let resources: ClientResource[] | undefined
  const resourceWarnings: string[] = []
  if (options.downloadResources) {
    const pending = new Map<string, URL>()
    const optionalPaths = new Set<string>()
    const requiredPaths = new Set<string>()
    const startupPaths = new Set<string>()
    const essentialSkinPaths = new Set<string>()
    const maxResources = 512
    const allowed = (raw: string, base: URL): URL | null => {
      try {
        const url = new URL(raw, base)
        if (
          url.origin !== upstream.origin ||
          url.username ||
          url.password ||
          !['http:', 'https:'].includes(url.protocol) ||
          /%|\\/.test(url.pathname) ||
          /^\/(?:api|socket\.io)(?:\/|$)/i.test(url.pathname) ||
          !(
            url.pathname === EXACT_RCD_PATHNAME ||
            /\.(?:css|png|jpe?g|gif|webp|svg|ico|woff2?|ttf|otf|fnt|json|webmanifest|mp3|ogg|wav|mp4|webm)$/i.test(
              url.pathname,
            )
          )
        )
          return null
        url.hash = ''
        return url
      } catch {
        return null
      }
    }
    const add = (raw: string, base: URL, optional = false): URL | null => {
      const url = allowed(raw, base)
      if (url) {
        const path = url.pathname + url.search
        if (!pending.has(path) && pending.size >= maxResources)
          throw new Error('Too many client resources')
        pending.set(path, url)
        if (optional) optionalPaths.add(path)
        else requiredPaths.add(path)
      }
      return url
    }
    // Only explicit public link relations, not arbitrary HTML URLs or API endpoints.
    html = html.replace(/<link\b[^>]*>/gi, (tag) => {
      const rel = /\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag)
      const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag)
      if (
        !rel ||
        !href ||
        !/^(?:stylesheet|icon|shortcut icon|manifest)$/i.test(rel[1] ?? rel[2] ?? rel[3])
      )
        return tag
      const url = add(href[1] ?? href[2] ?? href[3], upstream)
      return url ? tag.replace(href[0], `href="${url.pathname + url.search}"`) : tag
    })
    // Only media-bearing attributes, not links, forms, inline scripts or comments.
    // Leave rejected URLs untouched; localize accepted absolute same-origin URLs.
    html = html.replace(
      /<!--[\s\S]*?-->|<(script|style)\b[^>]*>[\s\S]*?<\/\1\s*>|<(?:img|source|video|audio|track|input)\b[^>]*>/gi,
      (tag) => {
        if (!/^<(?:img|source|video|audio|track|input)\b/i.test(tag)) return tag
        return tag.replace(
          /(\s)(srcset|src|poster)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
          (attribute, space, name, double, single, unquoted) => {
            const raw = double ?? single ?? unquoted
            if (name.toLowerCase() === 'srcset') {
              // Data URLs contain commas and cannot be safely split by this simple parser.
              if (/\bdata:/i.test(raw)) return attribute
              const candidates = raw.split(',').map((part: string) => {
                const match = /^(\s*)(\S+)([\s\S]*)$/.exec(part)
                if (!match) return part
                const url = add(match[2], upstream, true)
                if (!url) return part
                optionalPaths.add(url.pathname + url.search)
                return match[1] + url.pathname + url.search + match[3]
              })
              return `${space}${name}="${candidates.join(',')}"`
            }
            const url = add(raw, upstream, true)
            if (!url) return attribute
            optionalPaths.add(url.pathname + url.search)
            return `${space}${name}="${url.pathname + url.search}"`
          },
        )
      },
    )
    // Inspect only literal registrations, never serve or execute the upstream worker.
    const registrations = new Set<string>()
    for (const source of [html, ...scripts.map((script) => script.source)]) {
      for (const match of source.matchAll(
        /(?:navigator\.)?serviceWorker\s*\.\s*register\s*\(\s*(["'])([^"']+)\1/g,
      ))
        registrations.add(match[2])
    }
    if (registrations.size > 10) throw new Error('Too many service workers')
    for (const raw of registrations) {
      let worker: URL
      try {
        worker = new URL(raw, upstream)
      } catch {
        continue
      }
      if (
        worker.origin !== upstream.origin ||
        worker.username ||
        worker.password ||
        !['http:', 'https:'].includes(worker.protocol) ||
        !/\.js$/i.test(worker.pathname) ||
        /^\/(?:api|socket\.io)(?:\/|$)/i.test(worker.pathname)
      )
        continue
      const source = await get(worker, true)
      if (source === null) continue
      for (const match of source.matchAll(/["']([^"'\n\r\\]+)["']/g)) add(match[1], worker)
    }
    // Extract only the verified startup texture array and font descriptors from
    // the known game bundle. Never evaluate bundle expressions or follow APIs.
    const game = scripts.find((script) => script.path.split('?')[0] === '/js/tetrio.js')
    if (game) {
      const parsed = parseSync('tetrio.js', game.source)
      const seen = new Set<object>()
      let soundTemplate = false
      let startupMusicTemplate = false
      let startupMusicCall = false
      const visit = (value: unknown): void => {
        if (!value || typeof value !== 'object' || seen.has(value)) return
        seen.add(value)
        if (Array.isArray(value)) {
          for (const item of value) visit(item)
          return
        }
        const node = value as AstNode
        // Exact default skin literals observed in the saved bundle: HD/UHD skin
        // descriptors and generic board BaseTexture.from calls. Do not infer variants.
        if (
          node.type === 'Literal' &&
          typeof node.value === 'string' &&
          [
            '/res/skins/minos/tetrio.png',
            '/res/skins/minos/tetrio.2x.png',
            '/res/skins/ghost/tetrio.png',
            '/res/skins/ghost/tetrio.2x.png',
            '/res/skins/board/generic/board.png?v=3',
            '/res/skins/board/generic/queue.png',
            '/res/skins/board/generic/grid.png',
          ].includes(node.value)
        ) {
          const url = add(node.value, upstream, true)
          if (url) essentialSkinPaths.add(url.pathname + url.search)
        }
        // The saved bundle has thousands of texture literals. Restrict ordinary
        // literals to observed UI icon/mod directories and the audio decode files.
        if (
          node.type === 'Literal' &&
          typeof node.value === 'string' &&
          /^\/?res\/(?:icon\/[a-z0-9_-]+\.(?:svg|png)|zenith-mods\/[a-z0-9_/-]+\.png|decode-test\.ogg|silence\.ogg)$/i.test(
            node.value,
          )
        ) {
          const url = add(node.value, upstream, true)
          if (url) optionalPaths.add(url.pathname + url.search)
        }
        if (node.type === 'ArrayExpression') {
          const entries = node.elements as AstNode[] | undefined
          const paths = entries?.map((entry) => entry?.value)
          // The verified background list contains relative numbered JPEG literals;
          // resolve only entries actually present, never guess a numeric range.
          if (
            paths?.includes('../res/bg/1.jpg') &&
            paths.includes('../res/bg/27.jpg') &&
            paths.every(
              (path) => typeof path === 'string' && /^\.\.\/res\/bg\/[1-9][0-9]*\.jpg$/.test(path),
            )
          ) {
            for (const path of paths as string[]) add(path, upstream, true)
          }
          if (
            paths?.includes('/res/board-flash.png') &&
            paths.includes('/res/tutorial.png') &&
            paths.every((path) => typeof path === 'string' && /^\/res\/[\w./-]+\.png$/.test(path))
          ) {
            for (const path of paths as string[]) {
              const url = add(path, upstream, true)
              if (url) startupPaths.add(url.pathname + url.search)
            }
          }
        }
        if (node.type === 'Property' && (node.key as AstNode)?.name === 'fnt') {
          const value = (node.value as AstNode)?.value
          if (typeof value === 'string' && /^res\/font\/[a-z0-9_-]+\.fnt$/.test(value)) {
            const url = add(value, upstream, true)
            if (url) startupPaths.add(url.pathname + url.search)
          }
        }
        if (node.type === 'CallExpression') {
          const callee = node.callee as AstNode | undefined
          const args = node.arguments as AstNode[] | undefined
          if (
            callee?.type === 'MemberExpression' &&
            !callee.computed &&
            (callee.object as AstNode)?.name === 'Sa' &&
            (callee.property as AstNode)?.name === 'BgmLoadFile' &&
            args?.length === 1 &&
            args[0]?.type === 'Literal' &&
            args[0].value === 'kuchu-toshi'
          )
            startupMusicCall = true
        }
        if (node.type === 'TemplateLiteral') {
          const quasis = node.quasis as AstNode[]
          const expressions = node.expressions as AstNode[]
          if (
            quasis?.length === 2 &&
            quasis.map((q) => (q.value as { cooked?: string })?.cooked).join('|') ===
              'res/bgm/|.mp3' &&
            expressions?.length === 1 &&
            expressions[0]?.type === 'Identifier'
          )
            startupMusicTemplate = true
          if (
            quasis?.length === 3 &&
            quasis.map((q) => (q.value as { cooked?: string })?.cooked).join('|') ===
              '/sfx/tetrio.|.rsd|' &&
            expressions?.[0]?.type === 'MemberExpression' &&
            (expressions[0].property as AstNode)?.name === 'name' &&
            expressions[1]?.type === 'Identifier'
          )
            soundTemplate = true
        }
        for (const child of Object.values(node)) visit(child)
      }
      visit(parsed.program)
      // Bare filenames observed in DevTools (e.g. allspin-back.png) are built
      // dynamically; each was verified against upstream at the exact path
      // below on 2026-11-14. All are optional: missing ones only warn.
      for (const extra of [
        '/res/zenith-mods/glass-a.png',
        '/res/zenith-mods/glass-b.png',
        '/res/zenith-mods/throb-a.png',
        '/res/zenith-mods/duo-back.png',
        '/res/zenith-mods/crystal-supporter.png',
        '/res/zenith-mods/allspin-back.png',
        '/res/zenith-mods/allspin.png',
        '/res/zenith-mods/allspin-throb.png',
        '/res/zenith-mods/crystal-dark.png',
        '/res/zenith-mods/crystal.png',
        '/res/zenith-mods/invisible-back.png',
        '/res/zenith-mods/doublehole-back.png',
        '/res/zenith-mods/volatile-back.png',
        '/res/zenith-mods/volatile.png',
        '/res/zenith-mods/volatile-throb.png',
        '/res/zenith-mods/gravity-back.png',
        '/res/zenith-mods/gravity.png',
        '/res/zenith-mods/gravity-throb.png',
        '/res/zenith-mods/messy-back.png',
        '/res/zenith-mods/nohold-back.png',
        '/res/zenith-mods/expert-back.png',
        '/res/altpolicy.png',
        '/res/finalwarning.png',
        '/res/league-w.png',
        '/res/league.png',
        '/res/status/online.png',
        '/res/status/offline.png',
        '/res/status/unknown.png',
        '/res/status/blocked.png',
        '/res/social_offline.png',
        '/res/bgm/akindo.mp3',
        '/res/panelsoil/stars.png',
        '/res/panelsoil/stars_mask.png',
        '/res/panelsoil/moon.png',
        '/res/panelsoil/gradient.png',
        '/res/panelsoil/edge.png',
        '/res/scoreside.png',
        '/res/ruler.png',
        '/res/rulerpb.png',
        '/res/skins/board/zenith/zenithrank.png',
        '/res/bgm/zenith.rcd',
      ]) {
        try {
          const url = add(extra, upstream, true)
          if (url) optionalPaths.add(url.pathname + url.search)
        } catch {
          /* ignore; count cap enforced by add() */
        }
      }
      // 88 exact optional PNGs observed missing once as 404s during
      // network-isolated anonymous Quick Play. Pattern match is NOT proof of
      // origin, user association, nor upstream availability. All optional under
      // the known game bundle with downloadResources only; pending Map dedupes
      // the 21 overlaps to one request each. No wildcards, ranges, IDs, query,
      // or other paths.
      for (const extra of NEW_EXACT_88_PNG_PATHS) {
        try {
          const url = add(extra, upstream, true)
          if (url) optionalPaths.add(url.pathname + url.search)
        } catch {
          /* ignore; count cap enforced by add() */
        }
      }
      // Runtime-harvested paths (see examples/harvest-assets.ts): resources the
      // bundle builds dynamically at runtime, so static scans cannot see them.
      for (const extra of options.extraResourcePaths ?? []) {
        try {
          const url = add(extra, upstream, true)
          if (url) optionalPaths.add(url.pathname + url.search)
        } catch {
          /* ignore; count cap enforced by add() */
        }
      }
      // Only the observed startup track and its observed filename template are
      // recognized; do not enumerate dynamic music or infer arbitrary paths.
      if (startupMusicCall && startupMusicTemplate) {
        const url = add('/res/bgm/kuchu-toshi.mp3', upstream, true)
        if (url) startupPaths.add(url.pathname + url.search)
      }
      // The verified bundle defaults to AAC but switches to Opus after a decode
      // probe. Both use HARD_VER, represented by hv on the bootstrap script.
      if (soundTemplate && game.source.includes('extension:"m4a",name:"aac"')) {
        const bootstrap = scripts.find((script) => script.path.split('?')[0] === '/bootstrap.js')
        const hv = bootstrap ? new URL(bootstrap.path, upstream).searchParams.get('hv') : null
        const codecs = game.source.includes('t.extension="ogg",t.name="opus"')
          ? ['opus', 'aac']
          : ['aac']
        for (const codec of codecs) {
          const url = new URL(`/sfx/tetrio.${codec}.rsd`, upstream)
          if (hv) url.searchParams.set('hv', hv)
          const path = url.pathname + url.search
          pending.set(path, url)
          optionalPaths.add(path)
          startupPaths.add(path)
          if (pending.size > maxResources) throw new Error('Too many client resources')
        }
      }
    }
    resources = []
    let total = 0
    const processed = new Set<string>()
    // Re-evaluate priority as stylesheets and font descriptors discover children.
    // A required reference always wins if the same path also appeared as optional.
    while (processed.size < pending.size) {
      const priority = (path: string) =>
        requiredPaths.has(path)
          ? 0
          : essentialSkinPaths.has(path)
            ? 1
            : startupPaths.has(path)
              ? path.split('?')[0] === '/sfx/tetrio.aac.rsd'
                ? 3
                : 2
              : /\.svg(?:\?|$)/i.test(path) ||
                  ['/res/decode-test.ogg', '/res/silence.ogg'].includes(path.split('?')[0])
                ? 4
                : 5
      const next = [...pending]
        .filter(([path]) => !processed.has(path))
        .sort(([a], [b]) => priority(a) - priority(b))[0]
      if (!next) break
      const [path, url] = next
      processed.add(path)
      const optional = optionalPaths.has(path) && !requiredPaths.has(path)
      const soundAtlas = /^\/sfx\/tetrio\.(?:aac|opus)\.rsd$/.test(url.pathname) && optional
      const result = await getBytes(url, optional, soundAtlas ? 10 * 1024 * 1024 : maxBytes, true)
      if (!result) {
        resourceWarnings.push(`Optional resource unavailable: ${url.pathname}`)
        continue
      }
      if (NEW_EXACT_MIME_PATHNAMES.has(url.pathname)) {
        const mime = result.declaredContentType.toLowerCase().split(';')[0]?.trim() ?? ''
        const expected =
          url.pathname === EXACT_RCD_PATHNAME
            ? 'application/octet-stream'
            : url.pathname === EXACT_ZENITH_FLOOR1_OGG_PATHNAME
              ? 'audio/ogg'
              : 'image/png'
        if (mime !== expected) {
          // A direct required reference that duplicates an optional candidate
          // must fail closed, never silently drop: required wins over optional.
          if (!optional)
            throw new Error(`Client resource has unexpected content type: ${url.pathname}`)
          resourceWarnings.push(
            `Optional resource skipped: unexpected content type: ${url.pathname}`,
          )
          continue
        }
        // For the single ogg candidate, `OggS` is required; OpusHead is not
        // required to avoid overrestricting.
        if (url.pathname === EXACT_ZENITH_FLOOR1_OGG_PATHNAME && !hasOggsMagic(result.bytes)) {
          if (!optional)
            throw new Error(`Client resource has unexpected content type: ${url.pathname}`)
          resourceWarnings.push(
            `Optional resource skipped: unexpected content type: ${url.pathname}`,
          )
          continue
        }
      }
      if (total + result.bytes.length > maxResourceBytes) {
        if (!optional) throw new Error('Client resources exceed aggregate size limit')
        resourceWarnings.push(`Optional resource skipped: aggregate size limit: ${url.pathname}`)
        continue
      }
      total += result.bytes.length
      resources.push({
        url: url.origin + url.pathname,
        path,
        bodyBase64: Buffer.from(result.bytes).toString('base64'),
        contentType: result.contentType,
      })
      if (/^\/res\/font\/[a-z0-9_-]+\.fnt$/i.test(url.pathname) && optionalPaths.has(path)) {
        const descriptor = new TextDecoder().decode(result.bytes)
        for (const match of descriptor.matchAll(
          /^page\s+[^\r\n]*\bfile="([a-z0-9_.-]+\.png)"/gim,
        )) {
          const page = add(match[1], url, true)
          if (page) startupPaths.add(page.pathname + page.search)
        }
      }
      if (/\.css$/i.test(url.pathname)) {
        const css = new TextDecoder().decode(result.bytes)
        for (const match of css.matchAll(/url\(\s*(?:"([^"\n]*)"|'([^'\n]*)'|([^\s)]+))\s*\)/gi))
          add(match[1] ?? match[2] ?? match[3], url)
      }
    }
    // Trailing single-resource phase for the one observed Zenith BGM entry
    // `/res/bgm/zenith/floor1.ogg`. Runs strictly after all existing pending
    // resources so required/CSS/font/skin/startup priorities and the 512
    // pending cap are never regressed, and strictly BEFORE the trailing 41
    // HX PNGs. Single exact path, no query, no m4a guesses, no archive
    // expansion. Dedupe: a path already in pending keeps its earlier
    // required-wins handling and is not requested twice. Skips without
    // fetching when the count or aggregate budget is already exhausted.
    // Uses the same same-origin allowed+getBytes policy (credentials omit,
    // manual redirects, 10s per-request deadline), caps this optional
    // response at 8MiB (or stricter maxBytes), counts aggregate bytes, and
    // never fails the download: errors/timeouts/500/oversize/unsafe
    // redirects become sanitized pathname-only warnings. Requires declared
    // MIME exactly audio/ogg (parameters okay) and first four bytes OggS;
    // OpusHead is not required. Malformed responses only warn.
    // Trailing phase for the 41 exact HX difference. Runs strictly after all
    // existing pending resources so required/skin/startup priorities, CSS/font
    // children, and sound atlases are never starved by these candidates. Each
    // of the up to 41 sequential requests keeps the existing 10s per-request
    // deadline (total can be much longer). Failures here never throw and never
    // fail the download: 404/timeout, 500-class, oversize, invalid redirect,
    // count/budget overflow, and MIME mismatch are all limited to sanitized
    // pathname-only warnings. A path already present in pending keeps its
    // earlier required-wins handling and is not requested twice.
    if (game) {
      {
        let floorUrl: URL | null = null
        try {
          floorUrl = allowed(EXACT_ZENITH_FLOOR1_OGG_PATHNAME, upstream)
        } catch {
          floorUrl = null
        }
        if (floorUrl) {
          const floorPath = floorUrl.pathname + floorUrl.search
          if (!pending.has(floorPath)) {
            if (pending.size >= maxResources) {
              resourceWarnings.push(
                `Optional resource skipped: resource limit: ${floorUrl.pathname}`,
              )
            } else if (total >= maxResourceBytes) {
              resourceWarnings.push(
                `Optional resource skipped: aggregate size limit: ${floorUrl.pathname}`,
              )
            } else {
              pending.set(floorPath, floorUrl)
              optionalPaths.add(floorPath)
              let floorResult: {
                bytes: Uint8Array
                contentType: string
                declaredContentType: string
              } | null = null
              let floorFailed = false
              try {
                floorResult = await getBytes(
                  floorUrl,
                  true,
                  Math.min(8 * 1024 * 1024, maxBytes),
                  true,
                )
              } catch {
                floorFailed = true
              }
              if (floorFailed || !floorResult) {
                resourceWarnings.push(`Optional resource unavailable: ${floorUrl.pathname}`)
              } else {
                const mime =
                  floorResult.declaredContentType.toLowerCase().split(';')[0]?.trim() ?? ''
                if (mime !== 'audio/ogg' || !hasOggsMagic(floorResult.bytes)) {
                  resourceWarnings.push(
                    `Optional resource skipped: unexpected content type: ${floorUrl.pathname}`,
                  )
                } else if (total + floorResult.bytes.length > maxResourceBytes) {
                  resourceWarnings.push(
                    `Optional resource skipped: aggregate size limit: ${floorUrl.pathname}`,
                  )
                } else {
                  total += floorResult.bytes.length
                  resources.push({
                    url: floorUrl.origin + floorUrl.pathname,
                    path: floorPath,
                    bodyBase64: Buffer.from(floorResult.bytes).toString('base64'),
                    contentType: floorResult.contentType,
                  })
                }
              }
            }
          }
        }
      }
      for (const extra of NEW_EXACT_41_PNG_PATHS) {
        let url: URL | null
        try {
          url = allowed(extra, upstream)
        } catch {
          continue
        }
        if (!url) continue
        const path = url.pathname + url.search
        if (pending.has(path)) continue
        if (pending.size >= maxResources) {
          resourceWarnings.push(`Optional resource skipped: resource limit: ${url.pathname}`)
          continue
        }
        if (total >= maxResourceBytes) {
          resourceWarnings.push(`Optional resource skipped: aggregate size limit: ${url.pathname}`)
          continue
        }
        pending.set(path, url)
        optionalPaths.add(path)
        let result: {
          bytes: Uint8Array
          contentType: string
          declaredContentType: string
        } | null
        try {
          result = await getBytes(url, true, maxBytes, true)
        } catch {
          resourceWarnings.push(`Optional resource unavailable: ${url.pathname}`)
          continue
        }
        if (!result) {
          resourceWarnings.push(`Optional resource unavailable: ${url.pathname}`)
          continue
        }
        if (NEW_EXACT_MIME_PATHNAMES.has(url.pathname)) {
          const mime = result.declaredContentType.toLowerCase().split(';')[0]?.trim() ?? ''
          if (mime !== 'image/png') {
            resourceWarnings.push(
              `Optional resource skipped: unexpected content type: ${url.pathname}`,
            )
            continue
          }
        }
        if (total + result.bytes.length > maxResourceBytes) {
          resourceWarnings.push(`Optional resource skipped: aggregate size limit: ${url.pathname}`)
          continue
        }
        total += result.bytes.length
        resources.push({
          url: url.origin + url.pathname,
          path,
          bodyBase64: Buffer.from(result.bytes).toString('base64'),
          contentType: result.contentType,
        })
      }
    }
  }
  const warnings = [
    'HTML script tags and the optional known /js/tetrio.js bundle are downloaded; other assets and dynamically loaded scripts need separate handling.',
    'Downloading the known bundle does not establish that the bootstrap will load the local copy.',
    'Only statically visible backend URL string literals and the verified environment domain-guard pair are patched; other guards and packed, computed and template URLs may remain unchanged.',
  ]
  warnings.push(...resourceWarnings)
  if (!scripts.some((script) => script.replacements))
    warnings.push(
      'No backend URL literals or verified domain guards were patched; upstream may use a different or obfuscated client layout.',
    )
  if (resources)
    warnings.push(
      'Resources are a conservative static subset; dynamic assets and service workers are not mirrored. CSS absolute URLs are not rewritten.',
    )
  return { html, scripts, warnings, ...(resources ? { resources } : {}) }
}
