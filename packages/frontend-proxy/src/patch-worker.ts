import { patchClientJavaScript } from './client'
import { patchGameScript, type GamePatchOptions } from './game-patch'

export interface PatchWorkerRequest {
  source: string
  options: GamePatchOptions
}

export type PatchWorkerResponse = { ok: true; source: string } | { ok: false; message: string }

self.addEventListener('message', (event: MessageEvent<PatchWorkerRequest>) => {
  const { source, options } = event.data
  let response: PatchWorkerResponse
  try {
    const patched = patchClientJavaScript(source, options)
    response = { ok: true, source: patchGameScript(patched.code, options, true, true) }
  } catch (error) {
    response = { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
  self.postMessage(response)
})
