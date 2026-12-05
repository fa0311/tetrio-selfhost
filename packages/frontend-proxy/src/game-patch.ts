import {
  patchDisableDebuggerLoop,
  patchInviteLinkOrigin,
  patchQuickPlayResultFallback,
  patchSelfReportedAttackTap,
  patchSelfReportedStatsTap,
  type ClientOptions,
} from './client'
import { patchLocalBoardObservation } from './bot-board-patch'

export interface GamePatchOptions extends ClientOptions {
  experimentalGameSetup?: boolean
  experimentalBotBoard?: boolean
}

export function patchGameScript(
  source: string,
  options: GamePatchOptions,
  isGameScript: boolean,
  uniqueGameScript: boolean,
) {
  const { experimentalGameSetup } = options
  // Custom-room / replay invite links always point at the opened origin,
  // not upstream tetr.io. Applied to the in-memory served copy so saved
  // snapshots need no re-download; failures keep the existing source.
  if (isGameScript) {
    try {
      const inviteResult = patchInviteLinkOrigin(source)
      if (inviteResult.applied) source = inviteResult.code
      // Silent best-effort: unknown layouts keep the original link
      // behavior instead of warning on every non-game script.
    } catch {
      /* keep the existing served source */
    }
    // Anti-debug `debugger` trip runs every second and pauses DevTools.
    // Emptying `p` keeps the interval as a no-op; game logic is untouched.
    // In-memory served copy only; failures keep the existing source.
    try {
      const debuggerResult = patchDisableDebuggerLoop(source)
      if (debuggerResult.applied) source = debuggerResult.code
      else console.warn('Debugger-loop patch unavailable for this client')
    } catch {
      console.warn('Debugger-loop patch unavailable for this client')
    }
  }
  if (experimentalGameSetup && isGameScript) {
    // Both patches operate only on the in-memory served copy.
    try {
      const result = patchQuickPlayResultFallback(source)
      if (!result.applied)
        console.warn('Quick Play local results fallback unavailable for this client')
      source = result.code
    } catch {
      console.warn('Quick Play local results fallback unavailable for this client')
    }
    if (uniqueGameScript) {
      try {
        const result = patchSelfReportedAttackTap(source)
        if (result.applied) source = result.code
        else console.warn('Self-reported attack patch unavailable for this client')
      } catch {
        console.warn('Self-reported attack patch unavailable for this client')
      }
      try {
        const result = patchSelfReportedStatsTap(source)
        if (result.applied) source = result.code
        else console.warn('Self-reported stats patch unavailable for this client')
      } catch {
        console.warn('Self-reported stats patch unavailable for this client')
      }
    }
    if (options.experimentalBotBoard && uniqueGameScript) {
      // Applied exactly once, after the other opt-in patches, only to the
      // one matching /js/tetrio.js. Failures keep the existing served
      // source with no hook; the saved snapshot is never written.
      try {
        const boardResult = patchLocalBoardObservation(source, options.localOrigin)
        if (boardResult.applied) source = boardResult.source
        else console.warn('Local board observer patch unavailable for this client')
      } catch {
        console.warn('Local board observer patch unavailable for this client')
      }
    }
  }
  return source
}
