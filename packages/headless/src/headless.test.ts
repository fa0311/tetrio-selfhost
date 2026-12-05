import { expect, test } from 'bun:test'
import { createContext, runInContext } from 'node:vm'
import { compileHeadlessRuntime } from './headless-runtime'
import { loadHeadlessEngine, type HeadlessInput, type HeadlessKey } from './headless'
import { buildMockMatch } from '@tetrio-selfhost/compatible-api/match'

const snapshotPath = process.env.TETRIO_HEADLESS_SNAPSHOT ?? '.tetrio-selfhost/client.json'
const nativeTest = test.skipIf(!(await Bun.file(snapshotPath).exists()))

function tap(key: HeadlessKey): HeadlessInput[] {
  return [
    { type: 'keydown', key },
    { type: 'keyup', key },
  ]
}

test('rejects unrecognized client source before execution', () => {
  expect(() =>
    compileHeadlessRuntime('(() => { throw new Error("unexpected execution") })()'),
  ).toThrow('Unsupported headless client bundle')
})

nativeTest('runs a fixed seed with native movement, rotation, hold, and drop', async () => {
  const engine = await loadHeadlessEngine(snapshotPath)
  const game = await engine.createGame({ seed: 1 })
  const peer = await engine.createGame({ seed: 1 })
  const initial = game.snapshot()
  expect(initial.falling).toMatchObject({ type: 'o', x: 4, r: 0 })
  expect(game.advance(1, tap('moveLeft')).falling?.x).toBe(3)
  expect(game.advance(1, tap('rotateCW')).falling?.r).toBe(1)
  expect(game.advance(1, tap('hold')).hold).toBe('o')
  const dropped = game.advance(1, tap('hardDrop'))
  expect(dropped.piecesPlaced).toBe(1)
  expect(dropped.board.flat().filter(Boolean)).toHaveLength(4)
  expect(initial.board.flat().filter(Boolean)).toHaveLength(0)

  for (const key of ['moveLeft', 'rotateCW', 'hold', 'hardDrop'] as const) {
    peer.advance(1, tap(key))
  }
  expect(peer.snapshot()).toEqual(dropped)
  expect(peer.advance(600).frame).toBe(dropped.frame + 600)
})

nativeTest('honors mock room options and clears a row with the native engine', async () => {
  const engine = await loadHeadlessEngine(snapshotPath)
  const { ready } = buildMockMatch({
    players: [{ userid: '0123456789abcdef01234567', username: 'Headless', gameid: 1 }],
    seed: 11,
    gameOptions: { boardwidth: 4 },
  })
  const game = await engine.createGame(ready.players[0].options)
  expect(game.snapshot().falling?.type).toBe('i')
  const state = game.advance(1, tap('hardDrop'))
  expect(state.linesCleared).toBe(1)
  expect(state.board.flat().filter(Boolean)).toHaveLength(0)
})

nativeTest('replays the SDK recording through the original replay reader', async () => {
  const engine = await loadHeadlessEngine(snapshotPath)
  const game = await engine.createGame()
  expect(() => game.advance(2, [{ type: 'keydown', key: 'hold', subframe: 1 }])).toThrow(
    'Input subframes',
  )
  const sparseInputs: HeadlessInput[] = []
  sparseInputs.length = 1
  expect(() => game.advance(1, sparseInputs)).toThrow('Invalid headless input')
  expect(game.snapshot().frame).toBe(0)
  for (let frame = 0; frame < 100 && game.snapshot().playing; frame++) {
    game.advance(1, tap(frame % 2 === 0 ? 'hardDrop' : 'hold'))
  }
  const state = game.snapshot()
  expect(state.playing).toBe(false)
  expect(game.advance(3)).toEqual(state)
  const replay = game.exportReplay()
  expect(replay.events.at(-1)?.type).toBe('end')

  const { client } = await Bun.file(snapshotPath).json()
  const source = client.scripts.find(
    ({ path }: { path: string }) => path.split('?')[0] === '/js/tetrio.js',
  ).source
  const context = createContext(Object.create(null))
  const vmOptions = { timeout: 1000 }
  compileHeadlessRuntime(source).runInContext(context, vmOptions)
  await runInContext(
    `
      const record = JSON.parse(${JSON.stringify(JSON.stringify(replay))});
      const peer = k('replay', { replay: new L(record) });
      peer.setHeadless(true);
      peer.setGame(record.options);
      peer.startGame();
    `,
    context,
    vmOptions,
  )
  const result = runInContext(
    `
      for (let i = 0; i < record.frames && peer.isPlaying(); i++) peer.doFrame();
      JSON.stringify({
        board: peer.state.board,
        piecesPlaced: peer.state.stats.piecesplaced,
        gameoverreason: peer.state.gameoverreason
      });
    `,
    context,
    vmOptions,
  )
  expect(JSON.parse(result)).toEqual({
    board: state.board,
    piecesPlaced: state.piecesPlaced,
    gameoverreason: 'topout',
  })
})
