/**
 * Opt-in naive keyboard driver for a local match. Launch an isolated Chrome
 * with local remote debugging; join manually or opt in to --join-room.
 * Example: bun examples/drive-bot.ts --debug-port 9222 --target-id ABC
 *   --server-port 43893 --cycles 10 --interval-ms 1000 --seed 1
 *
 * Origin checks race navigation and provide no hard egress guarantee. Never
 * use official accounts or services; use independently network-isolated,
 * disposable Chrome. This does not inspect the board, simulate rotation
 * physics, or detect game completion. If the game stops or transitions to a
 * lobby/results screen, it may continue sending keys until cycles end or an
 * error occurs. Use only a manually started sandbox. No browser, target,
 * or game is started by this script; --join-room may enter anonymously.
 */
export type { BotOptions } from '@tetrio-selfhost/browser-tools/keyboard-bot'
export { parseBotArgs, runBot } from '@tetrio-selfhost/browser-tools/keyboard-bot'
import { parseBotArgs, runBot } from '@tetrio-selfhost/browser-tools/keyboard-bot'
import type { BotOptions } from '@tetrio-selfhost/browser-tools/keyboard-bot'

if (import.meta.main) {
  if (process.argv.length === 3 && process.argv[2] === '--help') {
    console.log(
      'Usage: bun examples/drive-bot.ts --debug-port PORT --target-id ID --server-port PORT --interval-ms MS --seed N [--cycles N] [--require-custom-game] [--join-room ABCD] [--wait-ms MS]',
    )
  } else {
    console.error(
      'Use only manually started, independently network-isolated disposable Chrome; never official accounts or services. Origin checks can race navigation and are not an egress guarantee. Input may continue on lobby/results screens until cycles end.',
    )
    runBot(parseBotArgsSafe()).catch(() => {
      console.error('Bot stopped: invalid arguments, origin, or CDP failure.')
      process.exitCode = 1
    })
  }
}

function parseBotArgsSafe(): BotOptions {
  try {
    return parseBotArgs(process.argv.slice(2))
  } catch {
    console.error('Bot stopped: invalid arguments, origin, or CDP failure.')
    process.exit(1)
  }
}
