import { expect, test } from 'bun:test'
import { startServer } from './index'

test('example bot authenticates and creates a mock room', async () => {
  const server = startServer({ html: '', scripts: [], warnings: [] }, 0)
  const bot = Bun.spawn([process.execPath, 'examples/create-room.ts', String(server.port)], {
    stdout: 'pipe',
    stderr: 'pipe',
  })
  const reader = bot.stdout.getReader()
  const timeout = setTimeout(() => bot.kill(), 3000)
  try {
    const output = new TextDecoder().decode((await reader.read()).value)
    expect(output).toMatch(/Local mock room: [A-Z]{4}/)
  } finally {
    clearTimeout(timeout)
    await reader.cancel()
    bot.kill()
    await bot.exited
    server.stop(true)
  }
})
