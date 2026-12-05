import { createContext, runInContext } from 'node:vm'
import {
  compileHeadlessCodec,
  compileHeadlessRuntime,
  HEADLESS_CLIENT_BUILD,
} from './headless-runtime'
import {
  DEFAULT_PRESET_GAME_OPTIONS,
  type MockReadyPlayerOptions,
} from '@tetrio-selfhost/compatible-api/match'

export { HEADLESS_CLIENT_BUILD }
export {
  connectHeadlessRoom,
  type HeadlessRoom,
  type HeadlessRoomOptions,
  type HeadlessRoomStatus,
  type HeadlessQuickPlayMod,
  type HeadlessQuickPlayOptions,
} from './headless-room'

const keys = [
  'moveLeft',
  'moveRight',
  'rotateCW',
  'rotateCCW',
  'rotate180',
  'softDrop',
  'hardDrop',
  'hold',
] as const

export type HeadlessKey = (typeof keys)[number]
export interface HeadlessInput {
  readonly type: 'keydown' | 'keyup'
  readonly key: HeadlessKey
  readonly subframe?: number
}

type JsonValue = null | boolean | number | string | readonly JsonValue[] | JsonObject
interface JsonObject {
  readonly [key: string]: JsonValue
}

export interface HeadlessHandling {
  readonly arr?: number
  readonly das?: number
  readonly dcd?: number
  readonly sdf?: number
  readonly safelock?: boolean
  readonly cancel?: boolean
  readonly may20g?: boolean
  readonly irs?: 'off' | 'hold' | 'tap'
  readonly ihs?: 'off' | 'hold' | 'tap'
}

export interface HeadlessGameOptions extends Partial<MockReadyPlayerOptions> {
  readonly handling?: HeadlessHandling
  readonly hasgarbage?: boolean
}

export interface HeadlessGameState {
  readonly frame: number
  readonly playing: boolean
  readonly board: readonly (readonly (string | null)[])[]
  readonly falling: {
    readonly type: string
    readonly x: number
    readonly y: number
    readonly hy: number
    readonly r: number
  } | null
  readonly hold: string | null
  readonly next: readonly string[]
  readonly piecesPlaced: number
  readonly linesCleared: number
  readonly score: number
  readonly garbageSent: number
  readonly garbageReceived: number
  readonly gameoverReason?: string
  readonly zenith?: {
    readonly altitude: number
    readonly floor: number
    readonly rank: number
    readonly peakrank: number
    readonly totalbonus: number
  }
}

export interface HeadlessReplayEvent {
  readonly frame: number
  readonly type: string
  readonly data: JsonValue
}

export interface HeadlessReplay {
  readonly frames: number
  readonly events: readonly HeadlessReplayEvent[]
  readonly options: JsonObject
  readonly results: JsonObject
}

export interface HeadlessGame {
  snapshot(): HeadlessGameState
  advance(frames: number, inputs?: readonly HeadlessInput[]): HeadlessGameState
  exportReplay(): HeadlessReplay
}

export interface HeadlessEngine {
  readonly clientBuild: string
  createGame(options?: HeadlessGameOptions): Promise<HeadlessGame>
  createRoomGame(
    options: HeadlessGameOptions & { readonly zenith?: boolean },
  ): Promise<HeadlessRoomGame>
  createRoomCodec(): HeadlessRoomCodec
}

type RoomCommand = 'server.authorize' | 'room.join' | 'game.forfeit' | 'game.score' | 'game.enter'

interface HeadlessRoomCodec {
  encode(command: RoomCommand, data: unknown, sequence: number): Uint8Array
  decode(bytes: Uint8Array): unknown
}

export interface HeadlessRoomGame extends HeadlessGame {
  queueInteractions(events: readonly unknown[]): void
  takeAttacks(): readonly unknown[]
  takeReplayPacket(sequence: number): Uint8Array
  end(reason: 'forfeit' | 'winner' | 'disconnect'): void
  restoreReplayState(state: unknown): HeadlessGameState
  playReplayPacket(replay: unknown): HeadlessGameState
}

const VM_OPTIONS = { timeout: 1000 }
const allowedKeys = new Set<string>(keys)
const defaultHandling = { arr: 2, das: 10, dcd: 0, sdf: 6 }

function readGameSource(snapshot: unknown): string {
  if (
    !snapshot ||
    typeof snapshot !== 'object' ||
    !('client' in snapshot) ||
    !snapshot.client ||
    typeof snapshot.client !== 'object' ||
    !('scripts' in snapshot.client) ||
    !Array.isArray(snapshot.client.scripts)
  ) {
    throw new Error('Invalid client snapshot')
  }
  const bundles: unknown[] = snapshot.client.scripts.filter(
    (script: unknown) =>
      script &&
      typeof script === 'object' &&
      'path' in script &&
      typeof script.path === 'string' &&
      script.path.split('?')[0] === '/js/tetrio.js',
  )
  const [bundle] = bundles
  if (
    bundles.length !== 1 ||
    !bundle ||
    typeof bundle !== 'object' ||
    !('source' in bundle) ||
    typeof bundle.source !== 'string'
  ) {
    throw new Error('Client snapshot must contain one /js/tetrio.js bundle')
  }
  return bundle.source
}

function serializeInputs(inputs: readonly HeadlessInput[]): string {
  let previousSubframe = 0
  const events = Array.from(inputs, (input) => {
    if (!input) throw new TypeError('Invalid headless input')
    const { key, type, subframe = 0 } = input
    if (!allowedKeys.has(key) || (type !== 'keydown' && type !== 'keyup')) {
      throw new TypeError('Invalid headless input')
    }
    if (!Number.isFinite(subframe) || subframe < previousSubframe || subframe >= 1) {
      throw new RangeError('Input subframes must be ordered and in [0, 1)')
    }
    previousSubframe = subframe
    return { type, data: { key, subframe } }
  })
  return JSON.stringify(events)
}

function makeRibbonPacket(value: unknown, sequence: number): Uint8Array {
  if (!Number.isInteger(sequence) || sequence < 1 || sequence > 0xffffff)
    throw new RangeError('Invalid Ribbon sequence')
  if (!Array.isArray(value) || value.length < 5 || value[0] !== 0xab)
    throw new Error('Could not encode headless Ribbon packet')
  const packet = Uint8Array.from(value)
  packet[1] = sequence >>> 16
  packet[2] = sequence >>> 8
  packet[3] = sequence
  return packet
}

export async function loadHeadlessEngine(
  snapshotPath = '.tetrio-selfhost/client.json',
): Promise<HeadlessEngine> {
  const snapshot: unknown = await Bun.file(snapshotPath).json()
  const source = readGameSource(snapshot)
  const runtime = compileHeadlessRuntime(source)
  let codec: ReturnType<typeof compileHeadlessCodec> | undefined
  function makeEvaluator(room: boolean) {
    const context = createContext(Object.create(null), {
      codeGeneration: { strings: false, wasm: false },
    })
    runtime.runInContext(context, VM_OPTIONS)
    if (room) {
      codec ??= compileHeadlessCodec(source)
      codec.runInContext(context, VM_OPTIONS)
    }
    return (source: string): unknown => runInContext(source, context, VM_OPTIONS)
  }
  async function createGame(
    { seed = 1, handling, ...roomOptions }: HeadlessGameOptions & { readonly zenith?: boolean },
    room: boolean,
  ): Promise<HeadlessRoomGame> {
    if (!Number.isInteger(seed) || seed < 0 || seed > 0x7fffffff) {
      throw new RangeError('Seed must be an integer in [0, 2147483647]')
    }

    const evaluate = makeEvaluator(room)
    const options = JSON.stringify({
      ...(roomOptions.zenith ? {} : DEFAULT_PRESET_GAME_OPTIONS),
      ...roomOptions,
      seed,
      handling: { ...defaultHandling, ...handling },
    })
    await evaluate(`
        const game = k('pipe');
        game.setHeadless(true);
        const options = { version: x, ...JSON.parse(${JSON.stringify(options)}), seed_random: false };
        for (const key of Object.keys(options)) {
          if (!Object.hasOwn(fe.OptionsList, key)) throw new TypeError('Unknown game option: ' + key);
        }
        game.setGame(options);
        const attacks = [];
        const interactions = [];
        let replayCursor = 0;
        if (${room}) game.on('interaction', ({ amt, iid, ackiid, x, y }, targets) => {
          for (const target of targets) {
            attacks.push(['dsh-attack-v1', target, amt, iid, ackiid, x, y, game.getFrame()]);
          }
        });
        const readState = () => {
          const { board, falling, hold, bag, stats } = game.state;
          const { type, x, y, hy, r } = falling;
          const playing = game.isPlaying();
          const { altitude, floor, rank, peakrank, totalbonus } = stats.zenith;
          return JSON.stringify({
            frame: game.getFrame(),
            playing,
            board,
            falling: playing && type ? { type, x, y, hy, r } : null,
            hold,
            next: bag.slice(0, game.options.nextcount),
            piecesPlaced: stats.piecesplaced,
            linesCleared: stats.lines,
            score: stats.score,
            garbageSent: stats.garbage.sent,
            garbageReceived: stats.garbage.received,
            gameoverReason: playing ? undefined : game.state.gameoverreason ?? undefined,
            zenith: game.options.zenith ? { altitude, floor, rank, peakrank, totalbonus } : undefined
          });
        };
        game.startGame();
      `)

    const snapshot = (): HeadlessGameState => {
      const data = evaluate('readState()')
      if (typeof data !== 'string') throw new Error('Could not read headless state')
      return JSON.parse(data)
    }

    return {
      snapshot,
      advance(frames, inputs = []) {
        if (!Number.isSafeInteger(frames) || frames < 1 || frames > 600) {
          throw new RangeError('Advance between 1 and 600 frames')
        }
        const events = serializeInputs(inputs)
        evaluate(`{
            const frame = game.getFrame();
            const target = frame + ${frames};
            if (game.isPlaying()) {
              game.source.Pipe({
                frames: [
                  ...interactions.splice(0).map(data => ({ frame, type: 'ige', data })),
                  ...JSON.parse(${JSON.stringify(events)}).map(event => ({ frame, ...event }))
                ],
                provisioned: target
              });
              while (game.getFrame() < target && game.isPlaying()) game.doFrame();
            }
          }`)
        return snapshot()
      },
      exportReplay() {
        const data = evaluate('JSON.stringify(game.replay.Export())')
        if (typeof data !== 'string') throw new Error('Could not read headless replay')
        return JSON.parse(data)
      },
      queueInteractions(events) {
        evaluate(`{
            const incoming = JSON.parse(${JSON.stringify(JSON.stringify(events))});
            if (interactions.length + incoming.length > 1024) throw new RangeError('Too many interactions');
            interactions.push(...incoming);
          }`)
      },
      takeAttacks() {
        const data = evaluate('JSON.stringify(attacks.splice(0))')
        if (typeof data !== 'string') throw new Error('Could not read headless attacks')
        return JSON.parse(data)
      },
      takeReplayPacket(sequence) {
        if (!room) throw new Error('Ribbon codec is available only for room games')
        const value = evaluate(`(() => {
            const { events, frame } = game.replay;
            const packet = we.Encode('game.replay', new Me(game.id, frame, events.slice(replayCursor)));
            return Array.from(packet);
          })()`)
        const packet = makeRibbonPacket(value, sequence)
        evaluate('replayCursor = game.replay.events.length')
        return packet
      },
      end(reason) {
        evaluate(`if (game.isPlaying()) game.end(${JSON.stringify(reason)})`)
      },
      restoreReplayState(state) {
        evaluate(`game.injectState(JSON.parse(${JSON.stringify(JSON.stringify(state))}))`)
        return snapshot()
      },
      playReplayPacket(replay) {
        evaluate(`{
          const packet = JSON.parse(${JSON.stringify(JSON.stringify(replay))});
          const frame = game.getFrame();
          const end = packet.provisioned + Number(packet.frames.some(event => event.type === 'end'));
          if (end >= frame && end <= frame + 600 && game.isPlaying()) {
            game.source.Pipe(packet);
            while (game.getFrame() < end && game.isPlaying()) game.doFrame();
          }
        }`)
        return snapshot()
      },
    }
  }
  return {
    clientBuild: HEADLESS_CLIENT_BUILD,
    createGame: (options = {}) => createGame(options, false),
    createRoomGame: (options) => createGame(options, true),
    createRoomCodec() {
      const evaluate = makeEvaluator(true)
      evaluate("const WireBuffer = we.Encode('game.start', null).constructor")
      return {
        encode(command, data, sequence) {
          const json = JSON.stringify(data ?? null)
          return makeRibbonPacket(
            evaluate(
              `Array.from(we.Encode(${JSON.stringify(command)}, JSON.parse(${JSON.stringify(json)})))`,
            ),
            sequence,
          )
        },
        decode(bytes) {
          const json = evaluate(
            `JSON.stringify(we.Decode(WireBuffer.from([${bytes.join(',')}])).data)`,
          )
          return typeof json === 'string' ? JSON.parse(json) : undefined
        },
      }
    },
  }
}
