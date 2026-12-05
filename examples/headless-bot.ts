import { planEstimatedPostClearPiece } from '@tetrio-selfhost/board-planner/bot-post-clear-planner'
import { loadHeadlessEngine, type HeadlessKey } from '@tetrio-selfhost/headless'

const [path, rawSeed = '1', rawTurns = '100'] = process.argv.slice(2)
const maxTurns = Number(rawTurns)
if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) {
  throw new RangeError('Turn limit must be a positive safe integer')
}

const engine = await loadHeadlessEngine(path)
const game = await engine.createGame({ seed: Number(rawSeed) })
const tap = (key: HeadlessKey) =>
  game.advance(1, [
    { type: 'keydown', key },
    { type: 'keyup', key },
  ])

for (let turn = 0; turn < maxTurns; turn++) {
  const state = game.snapshot()
  if (!state.playing || !state.falling) break
  const plan = planEstimatedPostClearPiece({
    board: state.board,
    falling: state.falling,
    piecesPlaced: state.piecesPlaced,
  })
  if (plan) {
    const delta = plan.targetX - state.falling.x
    const key = delta < 0 ? 'moveLeft' : 'moveRight'
    for (let move = 0; move < Math.abs(delta); move++) {
      const next = tap(key)
      if (
        !next.falling ||
        next.piecesPlaced !== state.piecesPlaced ||
        next.falling.x === plan.targetX
      )
        break
    }
  }
  if (game.snapshot().piecesPlaced === state.piecesPlaced) tap('hardDrop')
}

const state = game.snapshot()
for (const row of state.board.slice(-20)) {
  console.log(row.map((cell) => cell?.[0] ?? '.').join(''))
}
console.log(
  `build=${engine.clientBuild} frame=${state.frame} playing=${state.playing} pieces=${state.piecesPlaced} lines=${state.linesCleared} score=${state.score}`,
)
