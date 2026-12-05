#!/usr/bin/env bun
import { OBSERVE_BOARD_HELP, parseObserveBoardArgs, runObserveBoard } from './observe-board'
import { PLAY_L_HELP, parsePlayLArgs, runPlayL } from './play-l-cli'
import { PLAY_INITIAL_HELP, parsePlayInitialArgs, runPlayInitial } from './play-initial-cli'
import { BOARD_BOT_HELP, parseBoardBotArgs, runBoardBot } from './board-bot-cli'
import { parseBotArgs, runBot } from './keyboard-bot'

const botHelp = `Usage: bun run browser:bot --debug-port PORT --target-id ID --server-port PORT --interval-ms MS --seed N [--cycles N] [--require-custom-game] [--join-room ABCD] [--wait-ms MS]

Launch an isolated Chrome page with local remote debugging first. With --join-room,
the bot may enter anonymously and join that custom room, then waits for the host
to start the match. Without it, join and start the game manually. The command never
starts a browser or a match. --wait-ms applies only to --join-room (default 60000).

Weak naive strategy with no board visibility and no skill claim. There is no
authoritative end detection: the custom-game UI guard used by --join-room or
--require-custom-game is a snapshot-specific heuristic and may reject valid play
or race transitions. Without it, input may continue on lobby/results screens.

Origin checks race navigation and provide no hard egress guarantee. Never use
official accounts or services; use independently network-isolated, disposable Chrome.
`

const BOT_WARNING =
  'Use only manually started, independently network-isolated disposable Chrome; never official accounts or services. Origin checks can race navigation and are not an egress guarantee. Input may continue on lobby/results screens until cycles end.'

export async function runBrowserTools(argv = process.argv.slice(2)) {
  if (argv[0] === 'bot') {
    const rest = argv.slice(1)
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h' || rest[0] === 'help')) {
      console.log(botHelp)
      return
    }
    console.error(BOT_WARNING)
    await runBot(parseBotArgs(rest))
    return
  }
  if (argv[0] === 'observe-board') {
    const rest = argv.slice(1)
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h' || rest[0] === 'help')) {
      console.log(OBSERVE_BOARD_HELP)
      return
    }
    await runObserveBoard(parseObserveBoardArgs(rest))
    return
  }
  if (argv[0] === 'play-l') {
    const rest = argv.slice(1)
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h' || rest[0] === 'help')) {
      console.log(PLAY_L_HELP)
      return
    }
    await runPlayL(parsePlayLArgs(rest))
    return
  }
  if (argv[0] === 'play-initial') {
    const rest = argv.slice(1)
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h' || rest[0] === 'help')) {
      console.log(PLAY_INITIAL_HELP)
      return
    }
    await runPlayInitial(parsePlayInitialArgs(rest))
    return
  }
  if (argv[0] === 'bot-board') {
    const rest = argv.slice(1)
    if (rest.length === 1 && (rest[0] === '--help' || rest[0] === '-h' || rest[0] === 'help')) {
      console.log(BOARD_BOT_HELP)
      return
    }
    await runBoardBot(parseBoardBotArgs(rest))
    return
  }
  throw new Error(`Unknown command: ${argv[0] ?? '(missing)'}`)
}

if (import.meta.main)
  runBrowserTools().catch((error) => {
    console.error(error instanceof Error ? error.message : error)
    process.exitCode = 1
  })
