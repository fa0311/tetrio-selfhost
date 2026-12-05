import { expect, test } from 'bun:test'
import { startServer } from '../../web/src/index'

const snapshotPath = process.env.TETRIO_HEADLESS_SNAPSHOT ?? '.tetrio-selfhost/client.json'
const snapshotTest = test.skipIf(!(await Bun.file(snapshotPath).exists()))

function request(method: string, id?: string | number | null, params?: object) {
  return JSON.stringify({ jsonrpc: '2.0', method, id, params })
}

async function runRequests(lines: string[]): Promise<unknown[]> {
  const child = Bun.spawn(
    [
      process.execPath,
      '-e',
      'const { runHeadlessRpc } = await import(process.argv[1]); await runHeadlessRpc(process.argv[2])',
      `${import.meta.dir}/headless-rpc.ts`,
      snapshotPath,
    ],
    { stdin: new Blob([lines.join('\n')]), stdout: 'pipe', stderr: 'pipe' },
  )
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ])
  expect(stderr).toBe('')
  expect(exitCode).toBe(0)
  expect(stdout.endsWith('\n')).toBe(true)
  return stdout
    .slice(0, -1)
    .split('\n')
    .map((line) => JSON.parse(line))
}

snapshotTest(
  'serves serial JSON-RPC requests and recovers after malformed and oversized lines',
  async () => {
    const responses = await runRequests([
      request('engine.info', 'ビルド') + '\r',
      '{bad json',
      JSON.stringify({ jsonrpc: '1.0', method: 'engine.info', id: 42 }),
      request('missing.method', 0),
      request('missing.method'),
      request('game.snapshot', 'uninitialized'),
      request('game.create', undefined, { options: { seed: 1 } }),
      request('game.advance', 'invalid', { frames: '2' }),
      request('game.advance', null, {
        frames: 1,
        inputs: [
          { type: 'keydown', key: 'hardDrop' },
          { type: 'keyup', key: 'hardDrop' },
        ],
      }),
      'x'.repeat(1024 * 1024 + 1),
      request('game.snapshot', 'snapshot'),
      request('game.exportReplay', 9),
    ])
    expect(responses).toHaveLength(10)
    expect(responses[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 'ビルド',
      result: { clientBuild: expect.any(String) },
    })
    expect(responses[1]).toMatchObject({ id: null, error: { code: -32700 } })
    expect(responses[2]).toMatchObject({ id: null, error: { code: -32600 } })
    expect(responses[3]).toMatchObject({ id: 0, error: { code: -32601 } })
    expect(responses[4]).toMatchObject({ id: 'uninitialized', error: { code: -32000 } })
    expect(responses[5]).toMatchObject({ id: 'invalid', error: { code: -32602 } })
    expect(responses[6]).toMatchObject({ id: null, result: { frame: 1, piecesPlaced: 1 } })
    expect(responses[7]).toMatchObject({ id: null, error: { code: -32700 } })
    expect(responses[8]).toMatchObject({ id: 'snapshot', result: { frame: 1, piecesPlaced: 1 } })
    expect(responses[9]).toMatchObject({ id: 9, result: { frames: 1, events: expect.any(Array) } })
  },
  15_000,
)

snapshotTest(
  'validates named Quick Play parameters over stdio',
  async () => {
    const invalidStarts = [
      [],
      { mods: 'nohold' },
      { mods: ['unknown'] },
      { mods: [true] },
      { mods: ['nohold', 'nohold'] },
      { tutorial: 'true' },
      { typo: true },
    ]
    const responses = await runRequests([
      ...invalidStarts.map((params, id) => request('room.startQuickPlay', id, params)),
      request('room.startQuickPlay', 'no-room'),
    ])

    expect(responses).toMatchObject([
      ...invalidStarts.map((_, id) => ({ id, error: { code: -32602 } })),
      { id: 'no-room', error: { code: -32000 } },
    ])
  },
  15_000,
)

snapshotTest(
  'routes stdio game requests to the local Quick Play practice game',
  async () => {
    const server = startServer({ html: '', scripts: [], warnings: [] }, 0, true, {
      onDemandAssets: false,
      experimentalZenithNohold: true,
    })
    try {
      const responses = await runRequests([
        request('room.connect', 'connect', { port: server.port, roomId: 'X-QP' }),
        request('room.startQuickPlay', 'disabled-mod', { mods: ['gravity'] }),
        request('room.startQuickPlay', 'start'),
        request('game.snapshot', 'snapshot'),
        request('game.advance', 'advance', {
          frames: 1,
          inputs: [
            { type: 'keydown', key: 'hardDrop' },
            { type: 'keyup', key: 'hardDrop' },
          ],
        }),
        request('game.exportReplay', 'replay'),
        request('room.forfeit', 'forfeit'),
        request('room.status', 'ended'),
        request('room.startQuickPlay', 'restart', { mods: ['nohold'], tutorial: true }),
        request('room.close', 'close'),
        request('room.status', 'closed'),
      ])

      expect(responses).toMatchObject([
        { id: 'connect', result: { phase: 'lobby', roomId: 'X-QP' } },
        { id: 'disabled-mod', error: { message: 'Unsupported Quick Play mods' } },
        { id: 'start', result: { phase: 'playing', roomId: 'X-QP' } },
        { id: 'snapshot', result: { frame: 0, piecesPlaced: 0 } },
        { id: 'advance', result: { frame: 1, piecesPlaced: 1 } },
        { id: 'replay', result: { frames: 1, events: expect.any(Array) } },
        { id: 'forfeit', result: null },
        { id: 'ended', result: { phase: 'ended', outcome: 'forfeit' } },
        { id: 'restart', result: { phase: 'playing', roomId: 'X-QP' } },
        { id: 'close', result: null },
        { id: 'closed', result: null },
      ])
    } finally {
      server.stop(true)
    }
  },
  15_000,
)
