#!/usr/bin/env bun
import { runHeadlessRpc } from './headless-rpc'

const usage = 'Usage: tetrio-headless-rpc [--snapshot PATH]'

export async function runHeadlessRpcCli(args: readonly string[]): Promise<void> {
  if (args.length === 1 && (args[0] === '--help' || args[0] === '-h')) {
    console.log(usage)
    return
  }
  if (args.length > 0 && (args.length !== 2 || args[0] !== '--snapshot' || !args[1])) {
    throw new Error(usage)
  }
  await runHeadlessRpc(args[1])
}

if (import.meta.main) {
  try {
    await runHeadlessRpcCli(process.argv.slice(2))
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  }
}
