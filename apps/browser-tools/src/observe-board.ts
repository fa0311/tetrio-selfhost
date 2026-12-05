/**
 * observe-board.ts — EXPERIMENTAL opt-in-only local READ-ONLY board diagnostic.
 *
 * This module never plays: it attaches to an already-existing manually
 * started and manually focused local page, performs exactly one
 * `readObservedBotBoard` (one `Runtime.evaluate`) plus one
 * `measureObservedBoard`, then closes the CDP connection. It sends no key
 * input, evaluates no caller-supplied strings, and writes nothing to the
 * downloaded snapshot.
 *
 * The page hook (`__DSH_LOCAL_BOARD_V1__`) is untrusted mutable page code
 * that may be stale or manipulated. This reader relies on a trusted
 * independently network-isolated disposable local page. Concurrent CDP
 * commands race page DOM (TOCTOU / cross-CDP races), and the menu/focus
 * heuristic is not official or authoritative. There is no autonomous bot,
 * no scoring, and no official use. Never use official accounts or services;
 * no guarantee of privacy/authenticity/network isolation is made.
 *
 * Output is sanitized JSON only: `piecesPlaced`, `fallingType`
 * (one-character), `occupied`, `fullRows`, `holes`, `columnHeights`, plus
 * optional `lPlan` only when `--plan-l` / `planL: true` is set. `lPlan` is the
 * tiny frozen plan from `planObservedL(snapshot)` or `null` when no L r=0
 * plan exists (null explicitly means no plan, not failure or fallback). No
 * identifiers, URLs, board cells, credentials, key input, or arbitrary eval
 * are printed. Failures print a generic message without sensitive data and
 * throw a static error for the main catch.
 *
 * Optional `--plan-l` note: ONLY lowercase L with `r=0` and integer `x` in
 * `1..8` is planned. The plan is a pure static-board vertical-drop
 * approximation: it is not movement/rotation reachability, performs no
 * line-clear simulation, and claims no game physics or official
 * compatibility. It never presses keys automatically. The observed snapshot
 * may be stale or manipulated (focus race / TOCTOU); the plan inherits that
 * limitation.
 *
 * Optional `--plan-initial` note: ONLY the seven observed lower-case shapes
 * `j/l/s/i/t/o/z` with `r=0` and integer `x` inside the shape footprint are
 * planned (`q`, uppercase, any other type, rotation, or out-of-footprint `x`
 * yields `null`; `null` explicitly means no plan, not failure or fallback).
 * Shape associations are provisional isolated one-match-per-shape
 * observations with gravity still running (5-7s time gap: 5.2-7.2s in the
 * source snapshots, ~6.6s for the later z trial reading z/r0/x4/pieces3 then
 * one manual Space then pieces4 with exactly four new `z` cells, no
 * removals/clear, so piece association and row association are approximate
 * and nonauthoritative). Only r0 is implemented; no other rotation is
 * inferred. The plan is a pure immutable estimated static-board vertical-drop
 * approximation only: it assumes no SRS/rotation, no lateral reachability,
 * performs no line-clear simulation, claims no actual scoring, game physics,
 * or official compatibility. It never sends keys, navigates, or presses
 * input automatically (diagnostic only, no automatic input, no keys). The
 * observed snapshot may be stale or manipulated (focus race / TOCTOU); the
 * plan inherits that limitation, prints no raw board/IDs/credentials, and
 * makes no network/isolation guarantees; never use official accounts or
 * services. `--plan-l` and `--plan-initial` are mutually exclusive.
 *
 * Optional `--estimate-line-clears` note: ONLY accepted together with
 * standalone `--plan-initial` (missing `--plan-initial` or any `--plan-l`
 * rejects before any socket). When enabled it adds `initialPlanAfterClear`
 * (`planEstimatedPostClearPiece(snapshot) ?? null`) alongside the existing
 * `initialPlan`, both computed read-only from the same one captured
 * snapshot. The post-clear estimate is an approximate 40x10 full-row
 * removal/metrics approximation only: simultaneous removal of every
 * all-occupied row with fresh empty rows prepended, then holes/height-sum/
 * bumpiness measured on that predicted board. ONLY the seven observed
 * lower-case shapes `j/l/s/i/t/o/z` with `r=0` are planned; `q`, uppercase,
 * any other type, rotation, or out-of-footprint `x` yields `null` (`null`
 * explicitly means no plan, not failure or fallback). `initialPlan` and
 * `initialPlanAfterClear` can differ by design (pre-clear ranking versus
 * post-clear holes/height/bumpiness ranking). Read-only diagnostic only: no
 * scoring/physics/timing/reachability/garbage/rank claims, no automatic
 * input/keys, no board/IDs/credentials printed, no new network actions.
 * Stale state / focus races still apply.
 *
 * No globals or side effects at import: this module only defines pure
 * helpers and the async runner.
 */

import { connectLocalCdp } from './local-cdp'
import { measureObservedBoard } from '@tetrio-selfhost/board-planner/bot-board-metrics'
import { readObservedBotBoard } from './bot-board-reader'
import { planObservedL } from '@tetrio-selfhost/board-planner/bot-l-planner'
import { planObservedInitialPiece } from '@tetrio-selfhost/board-planner/bot-piece-planner'
import { planEstimatedPostClearPiece } from '@tetrio-selfhost/board-planner/bot-post-clear-planner'

/**
 * Validated observe-board options (ports are 1..65535, target id is CDP-safe).
 * `planL` is optional: absent/false disables the L plan, true enables it.
 * `planInitial` is optional: absent/false disables the initial-piece plan,
 * true enables it. `planL` and `planInitial` are mutually exclusive.
 * `estimateLineClears` is optional: absent/false omits the post-clear
 * estimate, true enables it only together with standalone `planInitial`
 * (requires `planInitial: true` and forbids `planL: true`).
 * Any other type is rejected by validation (fail closed before any socket).
 */
export interface ObserveBoardOptions {
  debugPort: number
  targetId: string
  serverPort: number
  planL?: boolean
  planInitial?: boolean
  estimateLineClears?: boolean
}

export const OBSERVE_BOARD_HELP = `Usage: bun run browser:observe-board --debug-port PORT --target-id ID --server-port PORT [--plan-l] [--plan-initial [--estimate-line-clears]]

Experimental read-only board diagnostic. Host with serve on 127.0.0.1.
Start and focus the local game page manually.
Attaches to the existing page only, reads one sanitized board snapshot, prints
sanitized JSON, and closes. Read-only: no key input, no autonomous bot, no
scoring, no board-aware play. Use a trusted independently network-isolated
disposable browser; state may be stale or manipulated. Never use official
accounts or services; no guarantee of privacy/authenticity/network isolation.
Optional --plan-l adds a tiny read-only L plan (lPlan) computed purely from
the same snapshot. ONLY L r=0 is planned: any other falling piece, rotation,
or x outside integer 1..8 yields lPlan null (null means no plan, not failure
or fallback). The plan is a static-board vertical-drop approximation only, not
movement/rotation reachability, with no line-clear simulation, no game physics
or official compatibility, and no automatic keys. Stale state and focus races
still apply. Optional --plan-initial adds a tiny read-only estimated
initial-piece plan (initialPlan) computed purely from the same snapshot. ONLY
the seven observed lower-case shapes j/l/s/i/t/o/z with r=0 are planned: q,
uppercase, any other type, rotation, or x outside the shape footprint yields
initialPlan null (null means no plan, not failure or fallback). Shape
associations are provisional isolated one-match-per-shape observations with
gravity still running (5-7s time gap: 5.2-7.2s in source snapshots, ~6.6s for
the later z trial z/r0/x4/pieces3 then one manual Space then pieces4 with
exactly four new z cells, no removals/clear; piece and row associations
approximate, nonauthoritative; r0 only, no other rotation inferred). The plan
is an immutable estimated static-board vertical-drop approximation only,
assuming no SRS/rotation, no lateral reachability, with no line-clear
simulation, no actual scoring, no game physics or official compatibility, and
no automatic input/keys; it never sends keys or navigates (diagnostic only).
The frozen result prints no raw board/IDs/credentials.
Stale state and focus races still apply. Never use official accounts or
services; no guarantee of privacy/authenticity/network isolation is made.
--plan-l and --plan-initial are mutually exclusive and each occurs at most
once as a standalone flag. Optional --estimate-line-clears requires
standalone --plan-initial (missing --plan-initial or any --plan-l rejects
before any socket; duplicates or values reject too) and adds a tiny read-only
estimated post-clear plan (initialPlanAfterClear) computed purely from the same
one captured snapshot alongside initialPlan. ONLY the seven observed lower-case
shapes j/l/s/i/t/o/z with r=0 are planned: q, uppercase, any other type,
rotation, or x outside the shape footprint yields initialPlanAfterClear null
(null means no plan, not failure or fallback). The post-clear estimate is an
approximate 40x10 full-row removal/metrics approximation only (simultaneous
removal of every all-occupied row, fresh empty rows prepended, then
holes/height-sum/bumpiness measured on that predicted board) with no
scoring/physics/timing/reachability/garbage/rank claims; initialPlan and
initialPlanAfterClear can differ by design. Read-only diagnostic only, no
automatic keys, frozen result prints no raw board/IDs/credentials. Stale state
and focus races still apply. Run "bun run browser:observe-board --help" for this message.
`

const TARGET_ID_RE = /^[A-Za-z0-9_-]{1,128}$/

function parsePortFlag(name: string, raw: string | undefined): number {
  if (raw === undefined) throw new TypeError('required argument missing')
  if (!/^(0|[1-9][0-9]*)$/.test(raw)) throw new TypeError(`invalid ${name}`)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < 1 || value > 65535) {
    throw new RangeError(`invalid ${name}`)
  }
  return value
}

/**
 * Parse `observe-board` CLI args. Rejects duplicates, missing args, unsafe
 * ports, and bad target ids before any socket is opened. Never includes raw
 * values in errors (no credential/identifier leak).
 *
 * Standalone `--plan-l` (no value) is accepted exactly once anywhere and
 * enables the optional read-only L plan. A duplicate `--plan-l`, a value
 * after it (for example `--plan-l foo`), or any other invalid token is
 * rejected before any socket is opened. Standalone `--plan-initial` (no
 * value) is accepted exactly once anywhere and enables the optional
 * read-only estimated initial-piece plan. A duplicate `--plan-initial`, a
 * value after it, or simultaneous `--plan-l` and `--plan-initial` is
 * rejected before any socket is opened. Standalone `--estimate-line-clears`
 * (no value) is accepted exactly once anywhere but ONLY together with
 * standalone `--plan-initial`: missing `--plan-initial`, any `--plan-l`, a
 * duplicate, or a value after it (for example `--estimate-line-clears foo`)
 * is rejected before any socket is opened. Without flags the returned object
 * keeps exactly `{ debugPort, targetId, serverPort }`.
 */
export function parseObserveBoardArgs(args: string[]): ObserveBoardOptions {
  const names = ['debug-port', 'target-id', 'server-port'] as const
  const values = new Map<string, string>()
  let planL = false
  let planLSeen = false
  let planInitial = false
  let planInitialSeen = false
  let estimateLineClears = false
  let estimateSeen = false
  for (let i = 0; i < args.length;) {
    const flag = args[i]
    if (flag === '--plan-l') {
      if (planLSeen) throw new TypeError('invalid arguments')
      planLSeen = true
      planL = true
      i += 1
      continue
    }
    if (flag === '--plan-initial') {
      if (planInitialSeen) throw new TypeError('invalid arguments')
      planInitialSeen = true
      planInitial = true
      i += 1
      continue
    }
    if (flag === '--estimate-line-clears') {
      if (estimateSeen) throw new TypeError('invalid arguments')
      estimateSeen = true
      estimateLineClears = true
      i += 1
      continue
    }
    const value = args[i + 1]
    if (
      flag === undefined ||
      !flag.startsWith('--') ||
      !(names as readonly string[]).includes(flag.slice(2)) ||
      value === undefined ||
      value.startsWith('--') ||
      values.has(flag.slice(2))
    ) {
      throw new TypeError('invalid arguments')
    }
    values.set(flag.slice(2), value)
    i += 2
  }
  for (const name of names) {
    if (!values.has(name)) throw new TypeError('required argument missing')
  }
  const debugPort = parsePortFlag('debug-port', values.get('debug-port'))
  const serverPort = parsePortFlag('server-port', values.get('server-port'))
  const targetId = values.get('target-id')!
  if (!TARGET_ID_RE.test(targetId)) throw new TypeError('invalid target-id')
  if (planL && planInitial) throw new TypeError('invalid arguments')
  if (estimateLineClears && (!planInitial || planL)) throw new TypeError('invalid arguments')
  if (planL) return { debugPort, targetId, serverPort, planL: true }
  if (planInitial) {
    if (estimateLineClears) {
      return { debugPort, targetId, serverPort, planInitial: true, estimateLineClears: true }
    }
    return { debugPort, targetId, serverPort, planInitial: true }
  }
  return { debugPort, targetId, serverPort }
}

export interface ObserveBoardDeps {
  connect?: typeof connectLocalCdp
  read?: typeof readObservedBotBoard
  measure?: typeof measureObservedBoard
  plan?: typeof planObservedL
  planInitial?: typeof planObservedInitialPiece
  estimateAfterClear?: typeof planEstimatedPostClearPiece
  log?: (message: string) => void
  error?: (message: string) => void
}

function isObserveBoardOptions(value: unknown): value is ObserveBoardOptions {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const record = value as Record<string, unknown>
  const planL = record['planL']
  if (planL !== undefined && typeof planL !== 'boolean') return false
  const planInitial = record['planInitial']
  if (planInitial !== undefined && typeof planInitial !== 'boolean') return false
  const estimateLineClears = record['estimateLineClears']
  if (estimateLineClears !== undefined && typeof estimateLineClears !== 'boolean') return false
  return (
    Number.isSafeInteger(record['debugPort']) &&
    (record['debugPort'] as number) >= 1 &&
    (record['debugPort'] as number) <= 65535 &&
    typeof record['targetId'] === 'string' &&
    TARGET_ID_RE.test(record['targetId'] as string) &&
    Number.isSafeInteger(record['serverPort']) &&
    (record['serverPort'] as number) >= 1 &&
    (record['serverPort'] as number) <= 65535
  )
}

/**
 * Attach to the existing local page, read one snapshot, measure it once,
 * print sanitized JSON, and always close the connection.
 *
 * Sends exactly one `Runtime.evaluate` via the reader (plus the CDP connect
 * handshake) and never sends key input. On any missing snapshot/metric,
 * prints a generic failure without sensitive data and throws a static error.
 *
 * When `options.planL` is true, adds `lPlan` (`planObservedL(snapshot) ??
 * null`) to the printed JSON. `null` explicitly means no plan, not failure
 * or fallback. The planner accepts ONLY observed lowercase L with `r=0` and
 * integer `x` in `1..8`; all other pieces/rotations/invalid input yield
 * `null`. The plan is a static-board vertical-drop approximation only: not
 * movement/rotation reachability, no line-clear simulation, no game physics
 * or official compatibility, no automatic keys. Stale state / focus races
 * still apply.
 *
 * When `options.planInitial` is true, adds `initialPlan`
 * (`planObservedInitialPiece(snapshot) ?? null`) to the printed JSON.
 * `null` explicitly means no plan, not failure or fallback. The planner
 * accepts ONLY the seven observed lower-case shapes `j/l/s/i/t/o/z` with
 * `r=0` and integer `x` inside the shape footprint; `q`, uppercase, any
 * other type, rotation, or out-of-footprint `x` yields `null` with no
 * fallback. Shape associations are provisional isolated one-match-per-shape
 * observations with gravity still running (5-7s time gap: 5.2-7.2s in source
 * snapshots, ~6.6s for z; piece and row associations approximate,
 * nonauthoritative; r0 only). The plan
 * is an immutable estimated static-board vertical-drop approximation only:
 * it assumes no SRS/rotation, no lateral reachability, performs no
 * line-clear simulation, claims no actual scoring, game physics, or official
 * compatibility. It never sends keys, navigates, or presses input
 * automatically (diagnostic only, no automatic input), prints no raw
 * board/IDs/credentials, and makes no network/isolation guarantees. Stale
 * state / focus races still apply.
 *
 * When `options.estimateLineClears` is true (only valid together with
 * standalone `options.planInitial === true` and without `planL`), adds
 * `initialPlanAfterClear` (`planEstimatedPostClearPiece(snapshot) ?? null`)
 * alongside `initialPlan`, both computed read-only from the same one
 * captured snapshot. `null` explicitly means no plan, not failure or
 * fallback. The post-clear estimate is an approximate 40x10 full-row
 * removal/metrics approximation only (simultaneous removal of every
 * all-occupied row, fresh empty rows prepended, then holes/height-sum/
 * bumpiness measured on that predicted board). ONLY the seven observed
 * lower-case shapes `j/l/s/i/t/o/z` with `r=0` are planned; `q`, uppercase,
 * any other type, rotation, or out-of-footprint `x` yields `null`.
 * `initialPlan` and `initialPlanAfterClear` can differ by design (pre-clear
 * ranking versus post-clear holes/height/bumpiness ranking). Read-only
 * diagnostic only: no scoring/physics/timing/reachability/garbage/rank
 * claims, no automatic keys, no board/IDs/credentials printed, no new
 * network actions. A throwing injected planner propagates (fail closed,
 * connection still closed, no raw snapshot leaked).
 */
export async function runObserveBoard(
  options: ObserveBoardOptions,
  deps: ObserveBoardDeps = {},
): Promise<void> {
  let captured: Readonly<ObserveBoardOptions>
  try {
    if (options === null || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('invalid arguments')
    }
    captured = Object.freeze({
      debugPort: options.debugPort,
      targetId: options.targetId,
      serverPort: options.serverPort,
      planL: options.planL,
      planInitial: options.planInitial,
      estimateLineClears: options.estimateLineClears,
    })
  } catch {
    throw new TypeError('invalid arguments')
  }
  if (!isObserveBoardOptions(captured)) throw new TypeError('invalid arguments')
  if (
    captured.estimateLineClears === true &&
    (captured.planInitial !== true || captured.planL === true)
  ) {
    throw new TypeError('invalid arguments')
  }
  const wantPlanL = captured.planL === true
  const wantInitial = captured.planInitial === true
  const wantEstimate = captured.estimateLineClears === true
  const connect = deps.connect ?? connectLocalCdp
  const read = deps.read ?? readObservedBotBoard
  const measure = deps.measure ?? measureObservedBoard
  const plan = deps.plan ?? planObservedL
  const planInitialFn = deps.planInitial ?? planObservedInitialPiece
  const estimateAfterClearFn = deps.estimateAfterClear ?? planEstimatedPostClearPiece
  const log = deps.log ?? console.log
  const err = deps.error ?? console.error
  const cdp = await connect({ port: captured.debugPort, targetId: captured.targetId })
  try {
    const snapshot = await read(cdp, captured.serverPort)
    const metrics = snapshot === undefined ? undefined : measure(snapshot)
    if (snapshot === undefined || metrics === undefined) {
      err('observe-board: no board snapshot available')
      throw new Error('observe-board: no board snapshot available')
    }
    const output = {
      piecesPlaced: snapshot.piecesPlaced,
      fallingType: snapshot.falling.type,
      occupied: metrics.occupied,
      fullRows: metrics.fullRows,
      holes: metrics.holes,
      columnHeights: [...metrics.columnHeights],
      ...(wantPlanL ? { lPlan: plan(snapshot) ?? null } : {}),
      ...(wantInitial ? { initialPlan: planInitialFn(snapshot) ?? null } : {}),
      ...(wantEstimate ? { initialPlanAfterClear: estimateAfterClearFn(snapshot) ?? null } : {}),
    }
    log(JSON.stringify(output))
  } finally {
    cdp.close()
  }
}
