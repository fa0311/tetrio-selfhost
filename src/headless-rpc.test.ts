import { expect, test } from 'bun:test'

const snapshotPath = process.env.TETRIO_HEADLESS_SNAPSHOT ?? '.tetrio-selfhost/client.json'
const snapshotTest = test.skipIf(!(await Bun.file(snapshotPath).exists()))

function request(method: string, id?: string | number | null, params?: object) {
  return JSON.stringify({ jsonrpc: '2.0', method, id, params })
}

snapshotTest(
  'serves serial JSON-RPC requests and recovers after malformed and oversized lines',
  async () => {
    const input = [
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
    ].join('\n')

    const child = Bun.spawn(
      [
        process.execPath,
        '-e',
        'const { runHeadlessRpc } = await import(process.argv[1]); await runHeadlessRpc(process.argv[2])',
        `${import.meta.dir}/headless-rpc.ts`,
        snapshotPath,
      ],
      { stdin: new Blob([input]), stdout: 'pipe', stderr: 'pipe' },
    )
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ])

    expect(stderr).toBe('')
    expect(exitCode).toBe(0)
    expect(stdout.endsWith('\n')).toBe(true)
    const responses: unknown[] = stdout
      .slice(0, -1)
      .split('\n')
      .map((line) => JSON.parse(line))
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
