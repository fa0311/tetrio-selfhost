# tetrio-selfhost

An **experimental, incomplete** local TETR.IO-compatible mock backend. It is not an official server. The project targets Bun and uses Hono, Vite+ and the OXC parser. It is intended for local protocol experiments, not access to the official service.

## Headless bot SDK

Run the client engine from your local snapshot with Bun. The SDK needs Bun and `client.json`. It loads the engine and Ribbon codec from client build `87d8835cc.0b7c2d482899.20261118T194502` at runtime. It verifies each code section before running it. Offline play makes no network requests.

```sh
bun examples/headless-bot.ts .tetrio-selfhost/client.json 42 100
```

The arguments are the snapshot path, seed, and turn limit. The example uses the repository's board planner and prints the resulting board and counters. Supply an existing `client.json` snapshot whose build matches the supported engine. The web app uses its own on-demand cache.

After `bun run build`, import the SDK from `tetrio-selfhost/headless`.

```ts
import { loadHeadlessEngine } from 'tetrio-selfhost/headless'

const engine = await loadHeadlessEngine()
const game = await engine.createGame({ seed: 42 })

const state = game.advance(1, [
  { type: 'keydown', key: 'hardDrop' },
  { type: 'keyup', key: 'hardDrop' },
])
console.log(state.piecesPlaced, state.falling, state.next)
```

- `createGame(options)` accepts a seed, custom room rules and optional handling settings. You can pass the local mock's player options from `game.ready`.
- `snapshot()` returns a detached copy of the board, falling piece, hold, queue, and counters.
- `advance(frames, inputs)` applies inputs to the first frame and advances up to 600 frames. Supply input subframes in order between 0 inclusive and 1 exclusive. With no inputs, the engine advances gravity and other timers.
- `exportReplay()` returns the client's native replay data as a JavaScript object.

### Join a local custom room

Start the compatible backend with game setup enabled, then create a custom room. Pass its ID to `connectHeadlessRoom` and have the host start the match. The bot connects to `127.0.0.1` on the specified port. Its game initializes from the room's assigned rules, seed, and game ID.

```ts
import { connectHeadlessRoom, loadHeadlessEngine } from 'tetrio-selfhost/headless'

const engine = await loadHeadlessEngine()
const room = await connectHeadlessRoom(engine, { roomId: 'ABCD', port: 3000 })

try {
  while (['lobby', 'ready', 'starting'].includes(room.status().phase)) await Bun.sleep(50)
  if (room.status().phase === 'playing') {
    room.advance(1, [
      { type: 'keydown', key: 'hardDrop' },
      { type: 'keyup', key: 'hardDrop' },
    ])
    room.forfeit()
  }
} finally {
  room.close()
}
```

Advance live matches at 60 frames per second. The caller drives the clock. The SDK sends native replay frames to other room members and exchanges garbage through the backend's attack bridge. After a match ends, `status()` reports the outcome. Read the bot's game statistics from its snapshot or replay. The backend's result board uses its default statistics for the bot. A host-started rematch initializes a fresh game.

### Play local Quick Play

Use the same SDK to join the `X-QP` lobby and start a Zenith practice game directly.

```ts
const room = await connectHeadlessRoom(engine, { roomId: 'X-QP', port: 3000 })
try {
  await room.startQuickPlay()
  const state = room.advance(60)
  console.log(state.zenith, room.status().quickPlay?.rival?.state)
  room.forfeit()
  console.log(room.exportReplay().results)
} finally {
  room.close()
}
```

Use `startQuickPlay({ mods, tutorial })` to select modifiers or enable the native tutorial option. The local server accepts any combination of `nohold`, `gravity`, `messy`, `volatile`, `doublehole`, and `allspin`. Use `startQuickPlay()` again after a run ends.

`snapshot().zenith` returns your live altitude, floor, rank, peak rank, and bonus. `status().quickPlay` returns the local scoreboard and the virtual rival's reconstructed board once its replay arrives. The rival follows a recording with its original rules. Runs produce local replays and remain `submitted: false`. The web server runs one shared Quick Play round with one virtual rival. START enters only the player who pressed it, with that player's own mods. The first START opens the round; anyone in the lobby can enter it while it runs, and an eliminated player can press START again without waiting for the others. Everyone in a round climbs the same tower seed. The round ends when its last human player leaves or tops out.

### JSON-RPC over stdio

Run `bun run headless:rpc --snapshot .tetrio-selfhost/client.json`. A program can start the RPC process directly with `bun apps/headless-rpc/src/headless-rpc-cli.ts`. After building, you can run `bun dist/headless-rpc-cli.mjs` or use the `tetrio-headless-rpc` executable. Send one UTF-8 JSON-RPC 2.0 request per line to stdin. Each line can be up to 1 MiB. Read responses from stdout and logs from stderr. Requests run in order. Notifications do not produce a response. Close stdin to stop the process and release any room connection.

| Method                | Named parameters                               | Result                    |
| --------------------- | ---------------------------------------------- | ------------------------- |
| `engine.info`         | —                                              | Supported client build    |
| `game.create`         | `options` optional                             | New offline game state    |
| `game.snapshot`       | —                                              | Current game state        |
| `game.advance`        | `frames`, `inputs` optional                    | Game state after the step |
| `game.exportReplay`   | —                                              | Native replay object      |
| `room.connect`        | `roomId`, `port` optional, `username` optional | Room status               |
| `room.startQuickPlay` | `mods` and `tutorial` optional                 | Started Quick Play status |
| `room.status`         | —                                              | Room status or `null`     |
| `room.forfeit`        | —                                              | `null`                    |
| `room.close`          | —                                              | `null`                    |

Each process tracks one offline game and at most one room. When connected to a room, `game.snapshot`, `game.advance`, and `game.exportReplay` address that room's game. Poll `room.status` until its phase is `playing` before advancing it.

```python
import json
import subprocess

with subprocess.Popen(
    ["bun", "apps/headless-rpc/src/headless-rpc-cli.ts"],
    stdin=subprocess.PIPE,
    stdout=subprocess.PIPE,
    text=True,
) as bot:
    def call(id, method, **params):
        request = {"jsonrpc": "2.0", "id": id, "method": method, "params": params}
        bot.stdin.write(json.dumps(request) + "\n")
        bot.stdin.flush()
        reply = json.loads(bot.stdout.readline())
        if "error" in reply:
            raise RuntimeError(reply["error"])
        return reply["result"]

    call(1, "game.create", options={"seed": 42})
    state = call(2, "game.advance", frames=1, inputs=[
        {"type": "keydown", "key": "hardDrop"},
        {"type": "keyup", "key": "hardDrop"},
    ])
    print(state["piecesPlaced"])
```

## Setup

```sh
bun install
bun run web:dev
```

Open `http://127.0.0.1:3000`. The web app fetches public HTML, JavaScript, and supported static assets from the upstream origin on first request. The proxy caches them in memory and under `.tetrio-selfhost/frontend-cache`, and applies JavaScript patches when serving them. Use `--dir PATH` to set the data directory for the asset cache and SQLite database. Use `--no-on-demand-assets` to serve using only the populated cache.

The server CLI stores custom room IDs, visibility, and settings in `.tetrio-selfhost/selfhost.sqlite` using Drizzle and Bun SQLite. Saved rooms survive when all players leave and across server restarts. Join by room ID to reopen a saved room. The first player to join becomes host, and the server starts a fresh lobby. In Docker, mount a volume at `/app/.tetrio-selfhost` to keep the database when replacing the container.

When signed in through OIDC, ZEN saves your board, level, progress, and score. Your 40 Lines and Blitz submissions appear in your personal records, and your best results are loaded when you sign in. Scores are client-reported, and the server keeps replays private to their owners. Sign in with the same OIDC account to access your saves after a restart. Guest play uses the client's local behavior.

Use `bun run web:dev --local-backend http://localhost:4100` to set the loopback host and port used in patched client URLs. An explicit `--port` must match the port in `--local-backend`. The board observer is enabled when the backend host is `127.0.0.1`. The standalone server can also be built with `bun run build` and run with `bun dist/index.mjs`.

For a tunnel that terminates TLS, set the public browser origin with repeatable `--allow-origin https://<public-host>`. The mock is designed for local guest sessions and binds to loopback. Use guest sessions or configure a separate OIDC provider.

- `packages/compatible-api` exports Hono middleware through `createCompatibleApi(options).middleware` and provides the shared user lookup for Ribbon.
- `packages/frontend-proxy` exports the caching Hono router through `createFrontendProxy(options)`.
- `apps/web` mounts both and starts the Bun HTTP and Ribbon WebSocket server.
- `apps/headless-rpc` runs the JSON-RPC command over standard input and output.
- `apps/browser-tools` runs the CDP-based bot and board commands.
- `packages/headless` provides the headless engine and local room client.
- `packages/board-planner` provides the board model, metrics, and placement algorithms.

Use `bun run headless:rpc` for the RPC process and `bun run browser:bot-board --help` for the board bot. Other browser commands are `browser:bot`, `browser:observe-board`, `browser:play-l`, and `browser:play-initial`.

## OIDC sign-in

Configure an OpenID Connect client for Authorization Code flow with PKCE (S256).
Register the web app's public callback URL with the provider, then set:

```dotenv
OIDC_ISSUER=https://id.example.com
OIDC_CLIENT_ID=tetrio-selfhost
OIDC_CLIENT_SECRET=your-client-secret
OIDC_REDIRECT_URI=http://127.0.0.1:3000/api/oidc/callback
```

Bun loads these variables from the environment or a local `.env` file. Omit
`OIDC_CLIENT_SECRET` for a public client. Confidential clients default to
`client_secret_basic`; set `OIDC_TOKEN_ENDPOINT_AUTH_METHOD=client_secret_post` if
the provider requires it. The issuer uses HTTPS. The callback uses HTTPS for
public deployments and can use HTTP on loopback. For a TLS-terminating tunnel,
use its public callback URL and pass the same public origin with `--allow-origin`.

When configured, the welcome screen offers **Login with OIDC**. The backend
requires OIDC sign-in for players and disables guest and password sign-in and fixture tokens.
After sign-in, the provider's issuer and subject identify the local player.
The web app saves OIDC accounts and game sessions in its SQLite database.
Sessions survive a server restart when it uses the same database and OIDC configuration.
The standalone middleware keeps sessions in memory unless an OIDC store is provided.

To configure the backend independently of `apps/web`, pass `oidc` in the
`createCompatibleApi` middleware options:

```ts
const api = createCompatibleApi({
  ribbonEndpoint: '/ribbon/local',
  oidc: {
    issuer: 'https://id.example.com',
    clientId: 'tetrio-selfhost',
    redirectUri: 'https://game.example.com/api/oidc/callback',
    // Set clientSecret for a confidential client.
  },
})
app.use('/api/*', api.middleware)
```

The middleware accepts `POST /api/oidc/start` with a JSON object. The optional
`email` field pre-fills the provider’s sign-in form. Navigate to the returned `authorizationUrl` in the same browser. The callback
sets up the bundled client's session and returns to `/`.

## Mock API

The HTTP API implements a small subset of the game API and Channel API, including `/api/server/environment`, `/api/server/ribbon`, `/api/users/me`, mock authentication and anonymous join. JSON and theorypack are supported. A local fixture bot can authenticate with username `LocalBot` and password `local-bot` (token `local-bot-token`); these are insecure test values. Users and rooms are memory-only and disappear on restart.

`/api/users/authenticate`, `/api/users/anonymousJoin`, and the optional OIDC start route read request bodies through a shared bounded reader (64 KiB, 65,536 reads; empty chunks count but are not retained). The two mock user endpoints return static `413 { success: false, ... }` for over-limit bytes/chunks with no user created; empty/unreadable/malformed bodies keep the existing static `400`. `Content-Length` is only an early reject when safely parsed above the limit and is otherwise still stream-enforced. Observed request aborts are checked around body reads and before handling; cancellation is best-effort and cannot interrupt a read that never resolves or undo an already committed response. This bounds buffered memory for local mock users only; it is not a full slow-client/deadline defense (slow streaming can still hold a connection) and claims no upstream/network protection. In a disconnected browser, a build with the size cap returned HTTP 200 for anonymous join and reached HOME; this trial preceded the later request-abort checks.

Requests to exactly `/api` or below `/api/` carry a narrow advisory browser-origin guard: when an HTTP `Origin` header is present, it must exactly equal the request URL origin (same-origin, so the same-port local frontend passes on any loopback hostname such as `127.0.0.1` or `localhost`), otherwise the server returns a static `403` before any body decode, with no CORS headers, cookies, or echoed origin/body. Requests without `Origin` (non-browser bots, same as the existing WebSocket rule) still proceed. This only blunts simple cross-origin browser writes such as a `text/plain` JSON `anonymousJoin` that would otherwise create fixture accounts; it is not authentication and promises no DNS-rebinding immunity for arbitrary non-browsers (which can spoof or omit headers), no network isolation, and no full CSRF protection. The Ribbon WebSocket upgrade applies the equivalent same-origin host check (the upgrade URL uses a `ws(s)` scheme while `Origin` carries the `http(s)` page origin, so hostname plus port are compared); non-API asset routes keep their existing behavior. A disconnected anonymous-browser trial of this guard received HTTP 200 from `anonymousJoin` and reached the home screen; its network event did not establish whether an Origin header was present on the wire.

`/api/rooms/` lists public custom rooms with connected members; `/api/rooms/menu` counts those rooms, while quickplay and royale counts remain zero fixtures. Listing fields are limited to those consumed by the bundled snapshot; room names and rank/access defaults are mock values, not a complete or verified upstream schema. Private rooms and empty saved rooms are excluded. Public listing is not access control: private rooms can still be joined by their room ID. No official authentication or live server data is used.

The experimental Ribbon WebSocket (`/ribbon/local`) implements a subset of framing, handshake, authorization, ping, rooms, player/spectator bracket switching, chat, mock match start/abort, and room-scoped replay relay. Replay command 62 is forwarded as opaque MessagePack so self-contained NetCodec extension bytes are preserved; references to per-connection MessagePack structures may not be decodable by other clients. Commands 65 and 67 use a mock client-to-client relay with `{gameid, data}` envelopes; this does not establish official routing semantics or authoritative outcomes. It does **not** implement complete replay decoding, authoritative game simulation, complete client payload shapes, session recovery, complete bot API, or all TETR.IO APIs. Wire and gameplay compatibility with the current official client is not established. The environment signature is a placeholder. Some endpoints deliberately return 404 rather than pretending to implement missing functionality.

For protocol experiments only, `bun run web:dev --port 3000` sends `game.ready` and `game.start` payloads with the client's DEFAULT preset game rules (`options.presets=default`, including `allow180`) on room start. In a disposable two-browser test of the experimental early-sync build, both clients moved and dropped pieces, received the other's replay frames, and displayed corresponding opponent stacks. This test included the delivery safeguards but preceded the synthetic forfeit change; a complete two-player match is not verified. Game rules mirror the DEFAULT preset but remain unverified mock values, not authoritative settings; full readiness handling, scoring and authoritative simulation are absent, and garbage requires the separate experimental bridge described below. For exactly two active players, a recognized self-reported topout or forfeit replay triggers an experimental mock `game.end` with zero-placeholder statistics; disconnected two-browser tests reached results after topout and, separately, showed the surviving player the results after native ESC-forfeit; the players could then rejoin and start another match. This is not server-verified scoring or proof of complete rules. A later winner replay with a recognized terminal marker is relayed at most once; after ESC-forfeit a browser sent its winner replay without an error, but the forfeiter had already left, so peer delivery was not observed. An explicit mock `game.forfeit` emits a synthetic `game.replay.end` and, in an eligible 1v1 match, a placeholder result; one matching final replay per original player can be relayed afterward. This explicit command path is covered by synthetic tests but not yet browser-verified. In a disconnected two-browser baseline test, the native ESC-forfeit produced a terminal replay and room leave rather than `game.forfeit`; that test preceded this fix. For original experimental participants, the first scope request can receive an `early` sync marker while uninterrupted replay forwarding is available. Late joins, re-scopes and state-snapshot catch-up are not supported. The experimental flag also exposes an `X-QP` lobby with an empty mock spectator view and a single-player, no-mods practice START. The client runs with fallback Zenith settings; the server does not simulate the tower, enemies, score, statistics or results, and only one practice session can run in the local lobby at a time. A disconnected browser test displayed a controllable board and accepted hard drops. A topout releases the server-side practice slot. For the specifically matched client build, the server can apply an experimental OXC patch to its in-memory script response: when no submission arrives, the local result screen uses the client's own replay statistics with `submitted:false`, without persisting or submitting a record. A disconnected browser test of the integrated build reached the local result screen after topout and started a fresh board with AGAIN; the result is not an authoritative or submitted Zenith record. In custom rooms, the host's `/abort` command sends `game.abort` to both players and returns the mock room to the lobby. The flag is off by default.

Synchronous mock-socket tests also cover simultaneous terminal reports, `/abort` or restart during result or start delivery, nested membership updates, and failing recipient sockets. Start recipients are fenced to the initial roster, and a newer room update stops the stale update's remaining fan-out. These tests verify local state handling rather than official server behavior. A recipient that already received an old event cannot have it retracted if another recipient restarts during delivery. In a later disconnected two-browser test, `/abort` returned both clients to the lobby and a rematch started with new game IDs; replay and target messages continued. That test did not verify a full rematch to completion. A later disconnected test using the separate candidate snapshot reached a two-player custom game and showed boards and blocks in both browsers; gravity was active, so the individual Space inputs could not be attributed to specific changes on the opponent's board, and audio was not verified.

With the experimental flag, custom rooms of 3–16 original players also record recognized self-reported topout/garbagesmash/forfeit replays and issue a mock result when one player remains. Ranking is reverse order of observed losses and all statistics are placeholders, not authoritative scoring. A player who leaves after reporting a loss remains in the ranking. Explicit `game.forfeit` in a 3+ room is supported by synthetic tests but not yet verified in a browser. Because session recovery is not implemented, an active player's unreported disconnect, room leave, or switch to spectator aborts the experimental custom match for all remaining players without declaring a winner; the room can then be restarted. This is a local fallback, not official disconnect behavior. In a disconnected two-browser test, closing one player's tab sent abort then lobby update to the survivor; a new guest could join and start another match. Duplicate usernames and unsupported identities also fail closed. A disconnected three-browser test displayed the survivor first and the two forfeiting players in reverse elimination order; larger rooms have only synthetic coverage.

Custom rooms persist a validated subset of the settings screen: the DEFAULT preset game options (`options.*`, including `allow180`), closely-related game rules (`infinite_*`, `messiness_*`, extra garbage fields), the `options.presets` label, basic `match.*` fields (`ft`/`wb`/`gp`/`modename`/`gamemode`, versus only), and display-only room-tab rows (`name`, `userLimit`, `autoStart`, `useBestRankAsLimit`, `gamebgm`; `public` is wired live). Access-control rows (`allowAnonymous`, `allowQueued`, `allowUnranked`, `userRankLimit`) are rejected fail-closed because the mock does not enforce them. New rooms start at neutral defaults so the settings screen and the started game agree; the host's save merges validated rows, broadcasts them to all members, and applies them to subsequent starts. Anything else fails closed with no state change. Versus HUD (usernames, attack/pieces/VS counters, garbage meter) is server-provided with every custom start. Mock results carry self-reported statistics when the local client sent them (roughly every 5 seconds during play, localhost only), and zero placeholders otherwise: APM/PPS/VS are never measured server-side.

Synthetic tests also cover a corrupted FFA roster at the final elimination: if a result cannot safely be built, the server retires the match and sends an abort rather than inventing a winner. A subsequent start is possible after the roster is corrected. This covers injected malformed or mutable authentication data; no corresponding ordinary-browser failure was reproduced, and a permanently throwing injected identity can still disrupt the later lobby snapshot.

In both mock start modes, a second START while the room is already playing is rejected. Without the experimental game-setup flag, a disconnected player's departure does not automatically abort the mock match; the transferred host must explicitly abort it before starting again. This is local mock behavior, not verified official semantics.

### Solo 40 LINES observation

A disconnected anonymous browser reached the 40 LINES start screen and a board with NEXT, PIECES 0, LINES 0/40, and “REPLAY WILL NOT BE SAVED.” After one Space input the screen showed PIECES 4, but about 58 seconds had elapsed with gravity running, so the change cannot be attributed to that input. Up to just before Space, monitoring saw one local WebSocket and no `/api/games/submit` or `/api/games/zen` requests; monitoring had stopped before the input. In a later disconnected trial, the screen reached a RETRY / BACK TO TITLE menu after three Space inputs while gravity was running, again showing “REPLAY WILL NOT BE SAVED.” Monitoring remained active from navigation through that menu and saw one local WebSocket, no `/api/games/submit` or `/api/games/zen` requests, and four other HTTP 404s. This does not establish successful 40-line completion, saved results, or a causal attribution to those inputs; audio was not verified.

### Solo BLITZ observation

In one disconnected anonymous-browser trial, BLITZ started with a two-minute timer and “REPLAY WILL NOT BE SAVED”; after one Space input and natural gravity it reached a RESULTS screen showing FINAL SCORE 4. Monitoring from navigation through the result saw one local WebSocket, no `/api/games/submit` or `/api/games/zen` requests, and five other HTTP 404s. Neither result persistence nor leaderboard updates were established; audio was not verified. Gravity also prevents attributing the displayed score to the one input.

### Solo ZEN observation

In a disconnected anonymous-browser trial, ZEN reached a board; after one Space input the display changed, although natural gravity prevents attributing the change to the input. One ESC did not reveal a confirmed exit menu, so the test stopped. Monitoring from navigation through the stop saw one local WebSocket, no `/api/games/zen` or `/api/games/submit` requests, and three other HTTP 404s. Save, exit flow, score persistence and audio remain unverified.

### Experimental Quick Play practice

Quick Play starts a local Zenith practice with a local-only result fallback. The lobby always lists a virtual rival (`VirtualRival`) so a lone visitor has an opponent on the roster; on START both the player and the rival receive `game.replay.enter` (63) with client-fallback tower options, then the server streams the rival's prerecorded match (one full snapshot plus live replay frames at recorded pacing, ending in the recording's natural topout). The frames are real observed official Quick Play traffic, scrubbed (identity substituted, targets/enemies cleared, killer nulled) and stamped with the runtime bot gameid; they are intended to be rendered like relayed opponent traffic, but rival animation is not yet verified in a browser. No authoritative simulation, no garbage exchange (the rival neither receives attacks nor targets the player; outgoing IGEs reference absent games and are dropped client-side), no submitted records, and no fabricated win/lose result: when the player tops out or forfeits, the terminal is relayed and the session retires, and the local fallback shows the client's own replay statistics with `submitted:false`. Per-live-room practice IDs are not reused (two per start: player plus rival), so recognized stale terminal replays from the previous run are rejected. Presentation values verified against real official traffic are used where they apply (`song: "none"` with `bgmnoreset`/`neverstopbgm` so the lobby theme continues into the game, HAR-shaped countdown/zoom/forfeit timings); tower mechanics mirror the saved bundle's solo Zenith setup, handling is deliberately omitted so the player's own config applies, and personal tower state is omitted so each session starts fresh. The 1s fallback timer is guarded by resolver identity (`t._submitResolve!==resolve`) as a defensive synthetic fence for overlapping local runs sharing one controller; a stale timer simply returns; if an unresolved older wait was overwritten, it may remain unresolved. No in-flight timer cancellation is needed. Rival stream timers are unref'd and re-check the match generation before every step, so aborts, leaves and rematches stop the old stream without explicit cancellation. This is local-only with `submitted:false`, not official scoring, and carries no session ID. No reuse of one controller across runs has been observed in the real client and no such browser race has been observed. In one disconnected browser trial after the ID change, the first run reached its local result screen, AGAIN opened a second board, and a piece was seen at the bottom after Space. Natural gravity was active, some images were missing, and neither the second result nor its wire game ID was observed.

In one disconnected browser trial of a later build with the virtual rival, START produced `WEBGL CRASHED`; no board or rival display was confirmed, and the cause was not established. A separate retry of that same pre-framing-fix build reached a board and a virtual-rival display without reproducing the crash; monitoring counted no received replay-command 62 frames during its observation window. The runs do not establish a cause for the earlier context loss. A later framing fix adds the missing Ribbon replay command to rival frames; a real loopback WebSocket test confirms the command and runtime game ID, but browser rendering after this fix remains unverified. The recorded rival snapshot retains its recorded seed and settings, which can differ from the settings sent when the match is entered; the saved client merges snapshot options into game state, so modifier consistency remains unverified. Rival replay and scoreboard timers are cancelled when the local Quick Play match retires, and old generations cannot re-arm them. This is covered by synthetic timer and reentrancy tests, not a full official-protocol proof. The saved rival fixture contains opaque HAR-derived replay bytes: although known identity fields were replaced and a preliminary scan found no obvious identifier strings, complete anonymization has not been independently established. Treat the fixture as potentially sensitive and do not redistribute it without reviewing its provenance and contents.

### Local Quick Play modifiers

The server advertises Zenith floor 8 locally and accepts any combination of
`nohold`, `gravity`, `messy`, `volatile`, `doublehole`, and `allspin`, each at most once.
The client receives these settings for the run. Cards for other modifiers may
appear unlocked. The server rejects unsupported modifiers and reversed variants.
Quick Play results stay local and do not save rank or progress.

### Fresh lobby rejoin (no session/match resume)

A dropped socket never holds a seat: lobby membership follows live transports, host moves to the oldest survivor immediately, and the last transport close deletes the room id with no reserve or reclaim. A replacement socket is an entirely new connection — it must reauthenticate with a fresh hello/auth handshake and explicit `129` join on the same room id, restarts its inbound sequence from 1 (reusing an old id closes with `1002`), and receives only the current lobby snapshot, never replayed ready/start/abort state. There is no stable seat hold, no host restoration for the rejoiner, and no simulated reconnect: an explicit leave likewise needs a normal join, and an active unreported disconnect still aborts without a winner while the fresh connection cannot reclaim the retired game or its old ids (a survivor restart allocates fresh monotonic game ids, and stale pre-disconnect replay/terminal bytes cannot decide the new match). This covers mock lobby bookkeeping only — no authoritative gameplay, scoring, browser behavior, or upstream identity security is claimed, and same-token mock sockets are distinct connections, not proof of identity. Covered by synthetic `src/lobby-rejoin.integration.test.ts` mock-socket tests.

For an additional **untrusted, experimental attack bridge**, run with `bun run web:dev --port 3000`. This patches the served client in memory, enables garbage for custom rooms with two or more players, and relays bounded client-reported attacks. In a two-player room they go to the other original player; with three or more, each player targets the next living player in roster order and targets are reassigned when someone is eliminated. Reports are not verified against game physics and can be forged; this is neither anti-cheat nor official protocol behavior. Amounts above 20 and reports beyond 20 per fixed one-second window per player are rejected; bursts can straddle window boundaries. Game IDs are not reused between experimental custom matches within the same room, so stale bound ext10 replays and replay state/end envelopes are rejected in a later match. Unknown replay encodings remain opaque and are not identity-checked. Starting another match fails closed if the 13-bit ID space is exhausted; Quick Play practice also allocates per-live-room monotonic IDs 1..8191 (initial START uses 1, restarts allocate 2, 3, ...; aborted/failed IDs are never reused, and a fresh X-QP room after empty deletion restarts at 1 with no cross-room guarantee). Quick Play practice has no authoritative scoring/tower and never fabricates game.end. Quick Play and rooms with three or more players do not use the bridge. In a disconnected two-browser test, the saved client was instrumented only to expose its local game state; an artificially prepared board and O piece were then cleared using the actual Space key. A double plus all-clear produced two client reports totalling 11 lines, which reached the other board. This demonstrates that one artificially prepared real-key clear traversed the bridge, not that natural play, attack cancellation, or official combat rules are correct. The test preceded the later general match-ID fencing. If the exact client patch cannot be applied, the bridge stays disabled.

The package exports `inspectReplayIGEHeaders(body)` and `inspectReplayTargetEvents(body)` for offline protocol experiments. The first reads only replay and IGE header prefixes; the second additionally decodes bounded target/targeted events. Neither decodes or validates attack data, authorizes events, or implements garbage routing. `buildMockIncomingGarbage(options)` builds an artificial, bounded incoming-event payload for offline tests; it does not send or route the event. In a disconnected sandbox with `hasgarbage` enabled, manually unicasting the tested shape caused four garbage lines to appear. This does not establish native attack generation, authoritative damage, or routing. Custom matches enable the local garbage system (`hasgarbage`), while delivery to opponents still needs the 1v1 bridge; rooms with three or more players generate attacks locally but do not deliver them.

The server binds only to loopback. Never expose the mock server to an untrusted network. This is not a way to use bots or automation against official TETR.IO services.

For a minimal local bot that authenticates, opens Ribbon, and creates a mock room, run `bun examples/create-room.ts 3000` in a second terminal while the server is running. To join an existing room as a passive bot, run `bun examples/join-room.ts ROOM 3000`; it ignores replay frames and does not play. In a loopback-only network namespace, two locally redirected tetrio-tui sessions have also been verified to authenticate, create and join a room, and receive its two-player update. TUI gameplay and unmodified clients have not been verified; tetrio-tui's hardcoded upstream API host required local redirection for that test.

The `bot` command can send a small, deterministic sequence of keyboard inputs to a **manually started local game in an existing Chrome page**. Launch a disposable Chrome with loopback-only remote debugging, join a local match manually, and obtain that page's target ID from `http://127.0.0.1:9222/json/list`; then, for example, run `bun run browser:bot --debug-port 9222 --target-id TARGET_ID --server-port 43893 --cycles 3 --interval-ms 1000 --seed 1 --require-custom-game`. To let it enter anonymously and join an existing four-letter custom room before waiting for the host to start, add `--join-room ABCD --wait-ms 60000`; this snapshot-specific path is experimental. In one disconnected two-browser test, the bundled CLI joined the intended room, sent no gameplay keys before the host started, and completed three input cycles after the host started; a browser notification prompt was blocked manually. The driver checks the page origin before each keydown and opens its CDP connection only to `127.0.0.1`; it does not create a room, launch Chrome, inspect the board, or authoritatively detect game end. The optional `--require-custom-game` guard, also enabled by `--join-room`, checks focus, the known app-dialog container, and snapshot-specific custom-game UI state before each keydown. Its earlier menu-state conditions matched an active game and rejected its lobby after `/abort` in one disconnected browser test; the added dialog check has synthetic coverage. The guard remains a heuristic: it does not detect all overlays, may reject valid states, and can race a transition. The bot can stack out; without the guard it may continue typing on a lobby or result screen. In a disconnected two-browser test, the actual driver ran three cycles, the expected key events were observed, the local placement counter advanced from 1 to 4 in temporal correspondence with the drops, and the opponent's board updated; natural gravity was also active. The optional read-only board diagnostic below does not make the bot board-aware or establish the full client schema. CDP is unauthenticated and grants complete browser control to local processes; use only a dedicated disposable browser, never a real account. Origin checks can race navigation and neither they nor `--no-on-demand-assets` guarantee network isolation. Use an independently network-isolated environment for both server and browser when offline behavior is required.

## Experimental board observation

Start the server on `127.0.0.1`.

```sh
bun run web:dev --port 43893 --no-on-demand-assets
```

The server patches the client in memory and preserves the saved snapshot. With a custom match running and the local Chrome page focused, obtain its target ID from `http://127.0.0.1:9222/json/list`, then run:

```sh
bun run browser:observe-board --debug-port 9222 --target-id TARGET_ID --server-port 43893
```

The command prints the observed piece count, falling-piece type, occupied cells, complete rows, holes and column heights. Adding `--plan-l` requests a read-only, static vertical-drop approximation for an L piece in rotation 0; other pieces return `lPlan: null`. Alternatively, `--plan-initial` covers the seven observed initial orientations of J, L, S, I, T, O and Z (all r0 only); q/uppercase/other types, rotations, or out-of-footprint x currently return `initialPlan: null`. All seven shapes rest on exactly one isolated one-match observation each with gravity active and 5-7s gravity gaps (5.2-7.2s in the source snapshots; ~6.6s for the later z trial: z/r0/x4, one manual Space, count+1, exactly four new z cells/no clear, row association approximate, nonauthoritative), and remain provisional with no actual official physics/timing/scoring/reachability/clears. The approximation does not check whether lateral movement reaches the target, simulate line clears, or send keys. These measurements and plans are structural heuristics based on a limited client snapshot, not authoritative game state or scoring. The separate one-piece `play-l` and `play-initial` commands use these approximations; the continuous `bot` command does not use them. In disconnected two-browser tests, the bundled CLI read an empty game board with the server flag enabled and returned `lPlan: null` for a non-L piece. An earlier sandbox-only test of the underlying reader observed the board before and after a key press with natural gravity active. The L-plan output itself has synthetic tests but has not been verified end-to-end in a browser. The CLI and server flag remain experimental.

### Experimental one-piece action

With the same server flags and a focused local custom match, `bun run browser:play-l --debug-port 9222 --target-id TARGET_ID --server-port 43893` attempts **one** falling L piece in rotation 0. Unlike `observe-board`, this command sends keyboard input: up to seven horizontal key pairs and one hard drop. It rejects other pieces without input, checks the observed board before each keydown, and stops on detected changes. The plan is approximate, does not model full movement reachability or line clears, and its placement result is heuristic because gravity continues. A sandbox test of the underlying driver observed a guarded non-L rejection and one L placement. The separate `bun run browser:play-initial --debug-port 9222 --target-id TARGET_ID --server-port 43893` command attempts exactly one J, L, S, I, T, O or Z piece in its initial r0 orientation (shape-specific ranges: i 1..7, o 0..8, j/l/s/t/z 1..8), using seven provisional ONE-observation shapes with 5-7s gravity gaps and uncertain association; q/uppercase/rotations/bad x and other orientations are rejected without input, with no extra rotates, no fallback, at most eight moves, and no automatic loop. Its underlying driver had earlier isolated one-action tests for T/S/L in isolated browsers with natural gravity active and races; Z action real-browser is not yet tested (no claim). Timing leaves room for the observed state to change during any test, and there is no claim of actual official physics/timing/scoring/reachability/clears. Neither command implements continuous board-aware play; both send keys by design and require an explicitly user-invoked, independently network-isolated disposable local browser, never official accounts.

### Experimental bounded board-aware bot

With the same server flags and an already focused custom match, `bun run browser:bot-board --debug-port 9222 --target-id TARGET_ID --server-port 43893 --cycles 3 --interval-ms 1000` attempts up to three pieces. This sends keys and hard drops, stops on unconfirmed placement or a detected change in the local attachment token, and does not retry. The token is a page-provided hint, not a match identifier or security boundary: some rematches may reuse it, and page changes can race input. Ctrl-C requests cancellation at the next guard, but cannot interrupt an already in-flight CDP operation. One isolated sandbox trial of an earlier built CLI sent three sets of inputs and reported three placements; gravity was active, so the placements cannot be attributed to the inputs with certainty. In another isolated trial, the host entered `/abort` after the first hard drop; the bot returned `unconfirmed` and no guest key events were observed during the seven seconds after host input completed. This does not guarantee stopping across races or rematches; a rematch was not tested. It is not a complete game engine. An isolated two-browser trial of the optional join/wait mode below confirmed joining the room and waiting for host START without gameplay keys. After START it sent one Right key pair and stopped with `aborted` before dropping a piece; the cause was not established. The trial used an earlier build before subsequent cancellation-race hardening. A separate isolated trial with a temporary, sandbox-only diagnostic observed the same outcome and reported `timeout` waiting for the expected horizontal position; the underlying cause was not established.

The board bot can also join a local custom room anonymously and wait before driving: `bun run browser:bot-board --debug-port 9222 --target-id TARGET_ID --server-port 43893 --cycles 3 --join-room ABCD --wait-ms 60000`. The room id is optional and local only (exactly 4 ASCII letters, case-insensitive); `--wait-ms` applies only with `--join-room` (default 60000, bounds 1000..300000); it is one total budget for joining and waiting for START, not a fresh timer after joining. The host must still separately and manually press START; this mode never starts a match, never rotates, is not a full game, and never match-authenticates. Dismiss any blocking browser or in-game dialogs before starting the bot; it fails closed rather than granting permissions. The initial room/playing checks reuse the tested snapshot-specific heuristic and do not establish official compatibility. Possible network isolation risks remain: origin checks race navigation and provide no egress guarantee, a transport call already in flight and the read-to-input race cannot be interrupted, and there is no strong safety guarantee. Use only a disposable, independently network-isolated local browser, never official accounts or services.

An explicitly opt-in EXPERIMENTAL horizontal hold is also available: add `--horizontal-hold-ms N` (integer decimal 1..100; for example `bun run browser:bot-board --debug-port 9222 --target-id TARGET_ID --server-port 43893 --cycles 3 --horizontal-hold-ms 100`). Absent, the driver sends the existing immediate ArrowLeft/ArrowRight down/up exactly with no extra async delay or output/shape change. When present, each horizontal Left/Right is held once per confirmed position (keydown, one bounded awaited delay, keyup with best-effort release); Enter and Space are never held and the hard drop stays immediate. `moves`/`movesCompleted` count cells moved, not key pairs, so accepted multicells make actual held pairs fewer; counts never claim delivery or provenance. Evidence is weak and independent only: one network-isolated anonymous manual trial held left for 100ms and moved one cell with focus true, while a separate earlier CLI trial with the immediate pair timed out; this is not a controlled comparison, not proof of cause, and claims no official timings, so no timeout fix is claimed. No strict key-latency/OS precision is promised; the CDP call may hang and a signal cannot interrupt the hold timer (<=100ms) or an in-flight dispatch. Early repeat/DAS can move more than one cell; the bot fails closed on unexpected x but can still move more before the guard observes it. In one subsequent isolated two-browser trial, the 100ms option joined and waited for START, then sent four Right pairs, Space, and one more Right pair; it reported one placed piece before stopping with `unexpected-x`. Gravity was active, and this does not establish why it stopped or prove a general improvement. Exact `x`/cause were not recorded, so this report proves nothing about hold-repeat/DAS versus concurrent input, stale snapshots, gravity/lock/respawn, focus/dialog/navigation races, or CDP races. A further explicit opt-in `--accept-observed-multicell` (standalone, no value; requires `--horizontal-hold-ms N`; duplicate or hold-less use rejected before any socket; never added to legacy `play-l`/`play-initial`) tolerates only a freshly observed integer `x` strictly forward from the last confirmed `x` up to the planned target, with the same piece type/rotation/count/board revision and within the same per-key step deadline; unchanged `x` only waits within that deadline. For example `x4->x6` toward `x7` consumes two cells and sends at most one more held pair from `x6`; reaching the target sends no extra horizontal key (reread guard and Space once). Reverse or beyond-target `x`, floating/fractional `x`, revision change, invalid read, or timeout still stop immediately as `aborted` (`unexpected-x` or the existing reason) with no further keyDown/Space and never retried; pre-drop still requires `x==target` and confirmation still requires `piecesPlaced+1` (heuristic-only, never repeated). The page/CDP are untrusted and concurrent manual input is indistinguishable from hold repeat, so the flag needs an isolated no-user disposable page; it claims no request/delivery provenance, no physics/wall-kick/line-clear/auth/rematch guarantee, and no timeout fix. Synthetic tests cover 1- and 2-cell advances in both directions, exact-target with no extra input, and beyond-target/reverse/other-piece/board-mutation/timeout aborts with bounded key counts; the new flag has no browser proof. Use only a disposable, independently network-isolated local browser; never use official accounts or services.

A disconnected two-browser trial of `--accept-observed-multicell` joined the room and waited without gameplay keys, but exited with a generic failure during the START/focus transition before any gameplay key. The guest displayed OUT OF FOCUS afterward; this observation does not establish why it failed or whether the multicell option would help. In a later trial with join diagnostics, the bot again joined and waited without gameplay keys, then reported `active-timeout` and exited before gameplay; the relative timing of host START and timeout was not established, so this does not prove a focus-related cause. A separate trial with a 300-second total wait budget reached gameplay: after the host START attempt at about 51 seconds, two Left key pairs were observed and the bot stopped at about 55 seconds with `aborted` / `timeout` before any placement. The cause remains unverified. The driver already requests a 30ms confirmation-poll delay between successful horizontal pairs by default; actual scheduling is not guaranteed. A later one-run experiment added 50ms after each key release in a disposable sandbox copy; it sent two Right pairs and still stopped with `timeout` before any placement. Differences in game state, timing and focus prevent causal conclusions, and the extra delay is not a shipped option. A subsequent planned two-key manual comparison was not attempted because the guest displayed OUT OF FOCUS after START; no gameplay keys were sent. In a later synchronized one-run probe, a single held Right pair was followed by an observed horizontal change that was neither unchanged nor exactly one cell; its direction and cause were not recorded, and the second pair was not sent.

An experimental `--estimate-line-clears` flag selects a different placement estimate for `bot-board`. It compares provisional vertical drops using a structural, simultaneous full-row removal and post-clear holes and heights; without the flag the existing planner is unchanged. The flag is not a simulation of movement reachability, rotation, garbage, scoring or official game rules, and it does not fix the observed input timeouts. This command still sends real keys: use only an independently network-isolated disposable local browser. The corresponding `observe-board --plan-initial --estimate-line-clears` is read-only and prints both estimates for comparison. In one disconnected two-browser trial with a separately built copy, both players reached boards and one `bot-board --cycles 1 --estimate-line-clears` run reported `placed`; four keydown and four keyup events were observed. Gravity and observer races prevent attributing the placement to those keys or explaining earlier timeouts, and a single run does not establish reliability.

Optional standalone `--diagnostics` (no value) adds only a sanitized stderr hint for a terminal aborted piece: `bot-board abort detail: <reason>` where `<reason>` is one of `unavailable-read/piece-changed/count-changed/board-changed/unexpected-x/timeout`. The detail is heuristic only and `unavailable-read` merges many causes (missing board, malformed snapshot, transport failure); it does not promise focus, authentication, or a complete game, does not intentionally change stdout JSON, exit codes, retries, or key selection, and never appears for completed/cancelled/unconfirmed/error or when the run throws. When the optional automatic join fails before driving, the same flag separately adds only `bot-board join detail: <category>` where `<category>` is one of `active-focus/active-timeout/setup-timeout/room-changed/origin-check/join-field/unsupported-screen/other`, classified from an exact own-data `Error.message` literal only (anything else maps to `other` without raw text). The join hint is heuristic only: a forged message can spoof the category, so it is not an authenticated cause, not a focus proof, and not production browser proof; it never changes input/focus, never retries, and never appears without the flag, on cancellation, on connect failure, after a successful join, or for gameplay failures. Use only a disposable, independently network-isolated local browser, never official accounts or services.

**Privacy and safety:** the flag exposes a page-global read-only observer to scripts in that page. Its data can be stale or manipulated; it is not an authentication or security boundary. Use only a disposable, independently network-isolated local browser, and never use official accounts or services. CDP is unauthenticated. Neither the origin checks nor `--no-on-demand-assets` guarantee network isolation. The snapshot-specific patch fails closed if it cannot be applied.

A member who joins a custom room while a match is running can press SPECTATE: the server replays each living board from its first frame and then relays it live. The joiner plays from the next round.

Set `TETRIO_SELFHOST_TRACE=1` to log every decoded Ribbon command to stdout while debugging a client.

## Development

```sh
bun test
bunx --no-install tsc --noEmit
bun run check
bun run build
```

Protocol references: [Ribbon research](https://zenn.dev/lirais/scraps/5c57ccb99e8a9c), [newer community protocol research](https://github.com/twaldin/tetrio-tui/blob/main/docs/PROTOCOL.md), and [TETRA CHANNEL API documentation](https://tetr.io/about/api/). These descriptions are community research and may be outdated or incomplete.
