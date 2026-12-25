/**
 * bot-board-patch.ts — EXPERIMENTAL opt-in-only pure OXC source transformer.
 *
 * Pure function `patchLocalBoardObservation(source, expectedOrigin)` inserts a
 * tiny origin-gated board observer immediately after the keyboard declaration
 * in the single class method `_AttachLocal(e)`. The two known minified
 * constructor names are `v` and `k` (client 20261129). It performs no I/O, makes
 * no network requests, and modifies nothing except that one splice. The server
 * uses it when serving on `127.0.0.1`; the downloaded
 * snapshot is never modified by the server.
 *
 * Browser sandbox research (evidence only, single disconnected anonymous local
 * match): the unique exact anchor
 * `_AttachLocal(e){const t=new v("keyboard",{socket:this._socket});` appeared
 * once, and a sandbox-only injection of `window.__sandboxGame=t;` immediately
 * after the anchor exposed an observed live `game.state` getter whose
 * `state.board` and `state.falling` were own data properties, with
 * `t.state.stats.piecesplaced` moving 0 -> 1 after one T hard drop. That anchor
 * is evidence only: game semantics and the whole lifecycle (rematch, host
 * migration, reload) are unverified, and no claim is made about any other
 * bundle version. Private-game evidence only: in one custom-match test an
 * `/abort` followed by rematch created a different game reference than the
 * first `_AttachLocal` game object; `_AttachLocal`/socket reuse, other modes,
 * and other lifecycles remain unverified.
 *
 * Real-browser fact (single local Ribbon session): at `_AttachLocal` time
 * `this._socket` is a wrapper object whose own `_ws` is the WebSocket, and
 * `_ws.url` matches the local Ribbon endpoint. The injection therefore limits
 * itself to local use: both at install time and on every callback invocation
 * it strictly verifies that the wrapper's own `_ws` is an object with
 * `_ws.readyState===1` and that `new URL(_ws.url)` is exactly
 * `ws://127.0.0.1:<expected port>/ribbon/...` (the real server path, including
 * any query part, is accepted; only the origin plus `/ribbon/` prefix are
 * pinned). Official, unconnected, foreign, or malformed URLs publish no hook
 * (install time) or yield `null` (invocation time).
 *
 * Injected behavior (runs in the page, only when
 * `location.origin === expectedOrigin` inside a `try/catch`):
 * - Installs a configurable `globalThis.__DSH_LOCAL_BOARD_V1__` zero-argument
 *   function and nothing else. It makes no network calls, opens no socket,
 *   transmits nothing, and synthesizes no key input.
 * - At install time the injection captures `this._socket` and publishes the
 *   hook only if the wrapper's own `_ws` passes the strict local-Ribbon check
 *   (`readyState===1`, `ws://127.0.0.1:<expected port>/ribbon/...`). Each
 *   invocation rechecks `location.origin` and re-validates the same socket
 *   wrapper before touching game state.
 * - Each invocation reads the retained game reference's `t.state` getter
 *   exactly once inside `try/catch` (reading that getter can have effects on
 *   the live game object), then copies only `board`, `falling`
 *   (`type`/`r`/`x`/`y`/`hy`) and `stats.piecesplaced` (with a `piecesPlaced`
 *   alias read) through `Object.getOwnPropertyDescriptor` — getters are
 *   rejected without invocation, missing fields fail closed, extra properties
 *   are ignored, and no other game data is read.
 * - Rejects boards that are absent, non-arrays, or not exactly 40x10 before
 *   bounded copying of the 400 cells. Only primitives are copied: cells and
 *   `type` must be `null` or a one-character ASCII string, and `r`/`x`/`y`/
 *   `hy`/`piecesPlaced` must be finite numbers in range; anything else is
 *   treated as invalid and the call returns `null`.
 * - Returns only a newly allocated normalized copy
 *   `{board, falling, piecesPlaced}` (fresh arrays/objects every call) or
 *   `null`. It never returns the internal game object, `t`, `state`, rows, or
 *   `falling` references and never exposes the mutable game graph.
 * - Stale-hook safety: every installed hook carries an ownership mark. A later
 *   attach whose socket fails the check deletes the tag only when the current
 *   value is an owned hook, so a stale owned hook never stays observable;
 *   foreign globals are never deleted or overwritten (a foreign occupant also
 *   blocks installation). A later valid attach replaces an owned hook with a
 *   fresh closure over the new game and socket.
 * - Match attach token (liveness hint only, not authentication and not an
 *   authoritative match id): each successfully installed owned hook gets one
 *   fresh opaque 128-bit random token generated once per attach via
 *   `globalThis.crypto.getRandomValues(new Uint8Array(16))`, encoded as fixed
 *   32 lowercase hex and attached as an own non-writable data property named
 *   `__DSH_LOCAL_ATTACH_TOKEN__` on that function object only. No extra
 *   globals are created and the token is never printed or transmitted by the
 *   injection. The existing exact localhost page origin and local Ribbon
 *   socket guard are enforced before install and on every callback; when
 *   `crypto` is absent, throws, or returns an invalid 16-byte sequence, no new
 *   hook is installed and any previously-owned stale hook is removed. Foreign
 *   hooks are never overwritten or removed. Tokens prove nothing: page
 *   scripts can forge or overwrite the function object, `getRandomValues`
 *   may itself be intercepted by page scripts, and crypto collisions,
 *   reloads, and install/invocation races remain possible. The public hook
 *   result shape stays exactly `{board, falling, piecesPlaced}` (or `null`);
 *   the token lives only on the function object, never inside the snapshot.
 *
 * Lifecycle honesty: the installed callback retains one game reference (`t`)
 * plus the `_socket` wrapper reference until reload, a neutralizing attach,
 * or the next install overwrites it; stale-reference and rematch behavior
 * beyond the owned-hook rule above are unverified, so never use game state
 * speculatively. This observer is not AI play, is not the official
 * authoritative state, and offers no physics or timing claims. No promises are
 * made about the whole lifecycle. Do not call the installed callback except
 * through a separately guarded CDP reader that re-validates the exact
 * `http://127.0.0.1:<port>` origin on its own channel — the in-page origin
 * check alone does not authorize anything.
 *
 * Fail-closed: invalid origins (rejected before any parsing), unparsable
 * input, missing/duplicate anchors, anchor text that only appears in comments
 * or strings, near-miss shapes, `_AttachLocal` definitions in any other scope,
 * a pre-existing `__DSH_LOCAL_BOARD_V1__` tag, or a patched output that no
 * longer parses all return the original source with `applied:false`.
 */

import { parseSync } from 'oxc-parser'

/** Method prefix tying the AST declaration back to the exact anchor text. */
export const LOCAL_BOARD_METHOD_PREFIX = '_AttachLocal(e){'

/** Exact declaration and anchor for the original bundle. */
export const LOCAL_BOARD_DECL_TEXT = 'const t=new v("keyboard",{socket:this._socket});'
export const LOCAL_BOARD_ANCHOR = LOCAL_BOARD_METHOD_PREFIX + LOCAL_BOARD_DECL_TEXT

/**
 * Minified identifiers change with every upstream build, so the anchor only
 * pins the shape: the method name, one parameter, and a first statement
 * that constructs the keyboard game from `this._socket`. Captures the
 * parameter, the game variable, and the game class.
 */
const LOCAL_BOARD_ANCHOR_RE =
  /_AttachLocal\(([A-Za-z_$][\w$]*)\)\{const ([A-Za-z_$][\w$]*)=new ([A-Za-z_$][\w$]*)\("keyboard",\{socket:this\._socket\}\);/g

/** Global tag installed by the injected observer (also the double-patch guard). */
export const LOCAL_BOARD_TAG = '__DSH_LOCAL_BOARD_V1__'

/**
 * Own non-writable data property installed on each owned hook function
 * holding its fresh 128-bit attach token as 32 lowercase hex chars.
 * Liveness hint only: page scripts can forge it, `getRandomValues` may be
 * intercepted, collisions/reloads/races are possible; never authentication
 * and never an authoritative match id, and never establishes a new match.
 */
export const LOCAL_ATTACH_TOKEN_TAG = '__DSH_LOCAL_ATTACH_TOKEN__'

/** Attach tokens must match exactly 32 lowercase hex chars. */
export const LOCAL_ATTACH_TOKEN_RE = /^[0-9a-f]{32}$/

/** Exact board height accepted by the injected reader. */
export const LOCAL_BOARD_ROWS = 40

/** Exact row width accepted by the injected reader. */
export const LOCAL_BOARD_COLS = 10

/** Largest `piecesplaced` value accepted by the injected reader (inclusive). */
export const LOCAL_BOARD_MAX_PIECES_PLACED = 1_000_000

/** Coordinate guard for falling `x`/`y`/`hy` (inclusive, finite). */
export const LOCAL_BOARD_COORD_MIN = -512
export const LOCAL_BOARD_COORD_MAX = 512

interface AstNode {
  type?: string
  start?: number
  end?: number
  [key: string]: unknown
}

const LOCAL_ORIGIN_RE = /^http:\/\/127\.0\.0\.1:([0-9]+)$/
const CANONICAL_DIGITS_RE = /^(0|[1-9][0-9]*)$/

/**
 * Accept only the syntactically-valid exact loopback origin
 * `http://127.0.0.1:<port>` (port 1..65535, canonical digits, no path,
 * query, hash, or credentials).
 */
export function isValidLocalBoardOrigin(origin: unknown): origin is string {
  if (typeof origin !== 'string') return false
  const match = LOCAL_ORIGIN_RE.exec(origin)
  if (!match) return false
  const digits = match[1] as string
  if (!CANONICAL_DIGITS_RE.test(digits)) return false
  const port = Number(digits)
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) return false
  if (String(port) !== digits) return false
  let url: URL
  try {
    url = new URL(origin)
  } catch {
    return false
  }
  return (
    url.origin === origin &&
    url.protocol === 'http:' &&
    url.hostname === '127.0.0.1' &&
    url.port === digits
  )
}

function walkAst(root: unknown, visit: (node: AstNode) => void): void {
  const seen = new Set<object>()
  const walk = (value: unknown): void => {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    const node = value as AstNode
    visit(node)
    for (const child of Object.values(node)) walk(child)
  }
  walk(root)
}

function methodKeyName(node: AstNode): string | null {
  if (node.computed === true) return null
  const key = node.key as AstNode | undefined
  if (!key || typeof key !== 'object') return null
  if (key.type === 'Identifier' && typeof key.name === 'string') return key.name
  return null
}

/** Minified names captured from the anchor; they differ between client builds. */
interface AttachNames {
  param: string
  game: string
  gameClass: string
}

/** Match the keyboard declaration for the captured game variable and class. */
function isKeyboardDeclaration(node: AstNode, names: AttachNames): boolean {
  if (node.type !== 'VariableDeclaration' || node.kind !== 'const') return false
  const declarations = node.declarations as AstNode[] | undefined
  if (!Array.isArray(declarations) || declarations.length !== 1) return false
  const declarator = declarations[0] as AstNode
  if (declarator.type !== 'VariableDeclarator') return false
  const id = declarator.id as AstNode | undefined
  if (id?.type !== 'Identifier' || id.name !== names.game) return false
  const init = declarator.init as AstNode | undefined
  if (init?.type !== 'NewExpression') return false
  const callee = init.callee as AstNode | undefined
  if (callee?.type !== 'Identifier' || callee.name !== names.gameClass) return false
  const args = init.arguments as AstNode[] | undefined
  if (!Array.isArray(args) || args.length !== 2) return false
  const first = args[0] as AstNode
  const second = args[1] as AstNode
  if (first.type !== 'Literal' || first.value !== 'keyboard') return false
  if (second.type !== 'ObjectExpression') return false
  const properties = second.properties as AstNode[] | undefined
  if (!Array.isArray(properties) || properties.length !== 1) return false
  const property = properties[0] as AstNode
  if (
    property.type !== 'Property' ||
    property.kind !== 'init' ||
    property.computed !== false ||
    property.method === true
  )
    return false
  const key = property.key as AstNode | undefined
  if (key?.type !== 'Identifier' || key.name !== 'socket') return false
  const value = property.value as AstNode | undefined
  if (value?.type !== 'MemberExpression' || value.computed !== false) return false
  const object = value.object as AstNode | undefined
  const prop = value.property as AstNode | undefined
  if (object?.type !== 'ThisExpression') return false
  if (prop?.type !== 'Identifier' || prop.name !== '_socket') return false
  return true
}

function checkAttachMethod(node: AstNode, names: AttachNames): AstNode | null {
  if (node.type !== 'MethodDefinition') return null
  if (node.kind !== 'method' || node.computed === true || node.static === true) return null
  if (methodKeyName(node) !== '_AttachLocal') return null
  const fn = node.value as AstNode | undefined
  if (!fn || fn.type !== 'FunctionExpression') return null
  if (fn.async === true || fn.generator === true) return null
  const params = fn.params as AstNode[] | undefined
  if (!Array.isArray(params) || params.length !== 1) return null
  const param = params[0] as AstNode
  if (param.type !== 'Identifier' || param.name !== names.param) return null
  const body = fn.body as AstNode | undefined
  if (body?.type !== 'BlockStatement') return null
  const statements = body.body as AstNode[] | undefined
  if (!Array.isArray(statements) || statements.length < 1) return null
  const first = statements[0] as AstNode
  if (!isKeyboardDeclaration(first, names)) return null
  if (typeof node.start !== 'number' || typeof node.end !== 'number') return null
  if (typeof first.start !== 'number' || typeof first.end !== 'number') return null
  return first
}

/**
 * Build the origin-gated observer installed immediately after the declaration.
 * The reader keeps one game reference (`t`) plus the `_socket` wrapper,
 * rechecks the exact origin on every call, re-validates the strict
 * local-Ribbon socket check on every call, touches `t.state` exactly once,
 * copies only the documented primitive fields through own data descriptors,
 * and returns a fresh `{board, falling, piecesPlaced}` copy or `null`.
 * On each successful install a fresh 128-bit token is minted once via
 * `globalThis.crypto.getRandomValues(new Uint8Array(16))`, hex-encoded, and
 * stored as an own non-writable `__DSH_LOCAL_ATTACH_TOKEN__` data property
 * on the hook function; crypto absence/failure/invalid bytes installs
 * nothing and removes a previously-owned stale hook without touching
 * foreign globals. Tokens are liveness hints only, never proof.
 */
function buildLocalBoardInsert(originLiteral: string, portLiteral: string, game: string): string {
  const sockCheck =
    'function __dshSockOk(__dshS){' +
    'try{' +
    'if(__dshS===null||typeof __dshS!=="object")return false;' +
    'var __dshD=Object.getOwnPropertyDescriptor(__dshS,"_ws");' +
    'if(!__dshD||!("value" in __dshD))return false;' +
    'if(__dshD.get!==undefined||__dshD.set!==undefined)return false;' +
    'var __dshW=__dshD.value;' +
    'if(__dshW===null||typeof __dshW!=="object")return false;' +
    'if(__dshW.readyState!==1)return false;' +
    'if(typeof __dshW.url!=="string")return false;' +
    'var __dshU;' +
    'try{__dshU=new URL(__dshW.url);}catch(__dshUE){return false;}' +
    'if(__dshU.protocol!=="ws:")return false;' +
    'if(__dshU.hostname!=="127.0.0.1")return false;' +
    'if(__dshU.port!==' +
    portLiteral +
    ')return false;' +
    'if(__dshU.pathname.indexOf("/ribbon/")!==0)return false;' +
    'return true;' +
    '}catch(__dshSE){return false;}}'
  const ownCheck =
    'function __dshOwn(__dshF){' +
    'try{' +
    'if(typeof __dshF!=="function")return false;' +
    'return __dshF["__DSH_LOCAL_BOARD_OWNER__"]==="dsh-local-board-v1";' +
    '}catch(__dshE9){return false;}}'
  return (
    sockCheck +
    ownCheck +
    'try{if(location.origin===' +
    originLiteral +
    '){' +
    'try{' +
    'var __dshSockRef=this._socket;' +
    'var __dshCur;' +
    'try{__dshCur=globalThis["' +
    LOCAL_BOARD_TAG +
    '"];}catch(__dshE6){__dshCur=undefined;}' +
    'if(__dshSockOk(__dshSockRef)){' +
    'if(__dshCur==null||__dshOwn(__dshCur)){' +
    'try{' +
    'var __dshTok="";' +
    'try{' +
    'var __dshB=globalThis.crypto.getRandomValues(new Uint8Array(16));' +
    'if(!__dshB||typeof __dshB!=="object"||__dshB.length!==16)throw 0;' +
    'var __dshHx="0123456789abcdef";' +
    'var __dshSs="";' +
    'for(var __dshK=0;__dshK<16;__dshK++){' +
    'var __dshV=__dshB[__dshK];' +
    'if(typeof __dshV!=="number"||!Number.isInteger(__dshV)||__dshV<0||__dshV>255)throw 0;' +
    '__dshSs+=__dshHx.charAt(__dshV>>4)+__dshHx.charAt(__dshV&15);}' +
    'if(__dshSs.length!==32)throw 0;' +
    '__dshTok=__dshSs;' +
    '}catch(__dshTE){' +
    'try{if(__dshOwn(__dshCur)){try{delete globalThis["' +
    LOCAL_BOARD_TAG +
    '"];}catch(__dshE8){}}}catch(__dshTE2){}' +
    'throw __dshTE;}' +
    'var __dshFn=' +
    'function(){' +
    'try{' +
    'if(location.origin!==' +
    originLiteral +
    ')return null;' +
    'if(!__dshSockOk(__dshSockRef))return null;' +
    'var __dshSt;try{__dshSt=' +
    game +
    '.state}catch(__dshE0){return null;}' +
    'if(__dshSt===null||typeof __dshSt!=="object"||Array.isArray(__dshSt))return null;' +
    'var __dshGet=Object.getOwnPropertyDescriptor;' +
    'var __dshRead=function(__dshO,__dshQ){' +
    'try{' +
    'var __dshW=__dshGet(__dshO,__dshQ);' +
    'if(!__dshW||!("value" in __dshW))return null;' +
    'if(__dshW.get!==undefined||__dshW.set!==undefined)return null;' +
    'return{value:__dshW.value};' +
    '}catch(__dshE1){return null;}};' +
    'var __dshBW=__dshRead(__dshSt,"board");' +
    'var __dshFW=__dshRead(__dshSt,"falling");' +
    'var __dshSW=__dshRead(__dshSt,"stats");' +
    'if(__dshBW===null||__dshFW===null||__dshSW===null)return null;' +
    'var __dshBoard=__dshBW.value;' +
    'var __dshFall=__dshFW.value;' +
    'var __dshStats=__dshSW.value;' +
    'if(!Array.isArray(__dshBoard))return null;' +
    'var __dshLW=__dshRead(__dshBoard,"length");' +
    'if(__dshLW===null||__dshLW.value!==40)return null;' +
    'if(__dshFall===null||typeof __dshFall!=="object"||Array.isArray(__dshFall))return null;' +
    'if(__dshStats===null||typeof __dshStats!=="object"||Array.isArray(__dshStats))return null;' +
    'var __dshTyW=__dshRead(__dshFall,"type");' +
    'var __dshR0W=__dshRead(__dshFall,"r");' +
    'var __dshXW=__dshRead(__dshFall,"x");' +
    'var __dshYW=__dshRead(__dshFall,"y");' +
    'var __dshHW=__dshRead(__dshFall,"hy");' +
    'if(__dshTyW===null||__dshR0W===null||__dshXW===null||__dshYW===null||__dshHW===null)return null;' +
    'var __dshType=__dshTyW.value;' +
    'var __dshRot=__dshR0W.value;' +
    'var __dshXv=__dshXW.value;' +
    'var __dshYv=__dshYW.value;' +
    'var __dshHv=__dshHW.value;' +
    'if(typeof __dshType!=="string"||__dshType.length!==1)return null;' +
    'var __dshTc=__dshType.charCodeAt(0);' +
    'if((__dshTc<65||__dshTc>90)&&(__dshTc<97||__dshTc>122))return null;' +
    'if(typeof __dshRot!=="number"||!Number.isInteger(__dshRot)||__dshRot<0||__dshRot>3)return null;' +
    'if(typeof __dshXv!=="number"||!Number.isFinite(__dshXv)||__dshXv<-512||__dshXv>512)return null;' +
    'if(typeof __dshYv!=="number"||!Number.isFinite(__dshYv)||__dshYv<-512||__dshYv>512)return null;' +
    'if(typeof __dshHv!=="number"||!Number.isFinite(__dshHv)||__dshHv<-512||__dshHv>512)return null;' +
    'var __dshPW=__dshRead(__dshStats,"piecesplaced");' +
    'if(__dshPW===null)__dshPW=__dshRead(__dshStats,"piecesPlaced");' +
    'if(__dshPW===null)return null;' +
    'var __dshPv=__dshPW.value;' +
    'if(typeof __dshPv!=="number"||!Number.isSafeInteger(__dshPv)||__dshPv<0||__dshPv>1000000)return null;' +
    'var __dshOut=[];' +
    'for(var __dshI=0;__dshI<40;__dshI++){' +
    'var __dshRowW=__dshRead(__dshBoard,String(__dshI));' +
    'if(__dshRowW===null)return null;' +
    'var __dshRow=__dshRowW.value;' +
    'if(!Array.isArray(__dshRow))return null;' +
    'var __dshRLW=__dshRead(__dshRow,"length");' +
    'if(__dshRLW===null||__dshRLW.value!==10)return null;' +
    'var __dshOR=[];' +
    'for(var __dshJ=0;__dshJ<10;__dshJ++){' +
    'var __dshCW=__dshRead(__dshRow,String(__dshJ));' +
    'if(__dshCW===null)return null;' +
    'var __dshCell=__dshCW.value;' +
    'if(__dshCell===null){__dshOR.push(null);}' +
    // Received garbage is stored as "gb" (dark: "gbd"); report it under the
    // client's own single-letter garbage colours so readers keep one shape.
    'else if(__dshCell==="gb"){__dshOR.push("g");}' +
    'else if(__dshCell==="gbd"){__dshOR.push("d");}else{' +
    'if(typeof __dshCell!=="string"||__dshCell.length!==1)return null;' +
    'var __dshCc=__dshCell.charCodeAt(0);' +
    'if((__dshCc>=65&&__dshCc<=90)||(__dshCc>=97&&__dshCc<=122)){__dshOR.push(__dshCell);}' +
    'else{return null;}}}' +
    '__dshOut.push(__dshOR);}' +
    'return{board:__dshOut,' +
    'falling:{type:__dshType,r:__dshRot,' +
    'x:__dshXv===0?0:__dshXv,y:__dshYv===0?0:__dshYv,hy:__dshHv===0?0:__dshHv},' +
    'piecesPlaced:__dshPv===0?0:__dshPv};' +
    '}catch(__dshE2){return null;}};' +
    'try{__dshFn["__DSH_LOCAL_BOARD_OWNER__"]="dsh-local-board-v1";}catch(__dshE7){}' +
    'try{Object.defineProperty(__dshFn,"' +
    LOCAL_ATTACH_TOKEN_TAG +
    '",{value:__dshTok,writable:false,enumerable:false,configurable:false});}catch(__dshE10){throw 0;}' +
    'Object.defineProperty(globalThis,"' +
    LOCAL_BOARD_TAG +
    '",{configurable:true,writable:true,value:__dshFn});' +
    '}catch(__dshE3){}' +
    '}' +
    '}' +
    'else{' +
    'if(__dshOwn(__dshCur)){' +
    'try{delete globalThis["' +
    LOCAL_BOARD_TAG +
    '"];}catch(__dshE8){}' +
    '}' +
    '}' +
    '}catch(__dshE4){}' +
    '}' +
    '}catch(__dshE5){}'
  )
}

/**
 * EXPERIMENTAL opt-in-only pure OXC transform inserting the local board
 * observer. Returns the patched source with `applied:true`, or the original
 * source with `applied:false` when the origin is invalid, the single exact
 * anchor cannot be verified through the AST, a conflicting tag already
 * exists, or the patched output no longer parses. Never throws on invalid
 * input shapes, never performs I/O, and never modifies the downloaded
 * snapshot.
 */
export function patchLocalBoardObservation(
  source: string,
  expectedOrigin: string,
): { source: string; applied: boolean } {
  const unchanged = { source, applied: false as const }
  // The origin gate is validated before any parsing happens.
  if (!isValidLocalBoardOrigin(expectedOrigin)) return unchanged
  if (typeof source !== 'string') return unchanged
  // Never double-install and never fight a foreign tag.
  if (source.includes(LOCAL_BOARD_TAG)) return unchanged
  // The exact anchor text must occur exactly once; comments, strings, and
  // near misses that happen to contain it still fail closed below via the
  // AST range check.
  const anchors = [...source.matchAll(LOCAL_BOARD_ANCHOR_RE)]
  if (anchors.length !== 1) return unchanged
  const anchor = anchors[0] as RegExpMatchArray
  const names: AttachNames = {
    param: anchor[1] as string,
    game: anchor[2] as string,
    gameClass: anchor[3] as string,
  }
  // The injected observer declares `__dsh*` locals next to the game variable.
  if (names.game.startsWith('__dsh')) return unchanged
  const anchorStart = anchor.index as number
  const anchorEnd = anchorStart + anchor[0].length
  const prefixLength = '_AttachLocal('.length + names.param.length + '){'.length
  let program: unknown
  try {
    const parsed = parseSync('client.js', source)
    if (parsed.errors.length) return unchanged
    program = parsed.program
  } catch {
    return unchanged
  }
  const methods: AstNode[] = []
  const others: AstNode[] = []
  walkAst(program, (node) => {
    if (node.type === 'MethodDefinition') {
      if (methodKeyName(node) === '_AttachLocal') methods.push(node)
    } else if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression') {
      const id = node.id as AstNode | undefined
      if (id?.type === 'Identifier' && id.name === '_AttachLocal') others.push(node)
    } else if (node.type === 'Property' || node.type === 'PropertyDefinition') {
      if (methodKeyName(node) === '_AttachLocal') others.push(node)
    }
  })
  // Exactly one class-method definition and no same-named definition in any
  // other scope (standalone functions, object literals, class fields).
  if (methods.length !== 1 || others.length !== 0) return unchanged
  const declaration = checkAttachMethod(methods[0] as AstNode, names)
  if (!declaration) return unchanged
  const declStart = declaration.start as number
  const declEnd = declaration.end as number
  // The verified AST declaration must correspond to the exact anchor text:
  // this excludes anchors that only live in comments or string literals.
  if (declStart !== anchorStart + prefixLength || declEnd !== anchorEnd) {
    return unchanged
  }
  const port = new URL(expectedOrigin).port
  const patched =
    source.slice(0, declEnd) +
    buildLocalBoardInsert(JSON.stringify(expectedOrigin), JSON.stringify(port), names.game) +
    source.slice(declEnd)
  // The patched output must remain parsable JavaScript.
  try {
    const reparsed = parseSync('client.js', patched)
    if (reparsed.errors.length) return unchanged
  } catch {
    return unchanged
  }
  return { source: patched, applied: true }
}
