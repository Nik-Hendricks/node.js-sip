# node.js-sip

Node.js SIP and RTP toolbox used for building a User Agent Client (UAC), a User Agent Server (UAS), routers, IVR flows, and small VoIP test applications.

## Current status

This workspace has been hardened for the available test flow:

- `npm test` passes: 36 tests.
- Calls through the CallCentric provider work end-to-end. `examples/env_call_test.js` with `SIP_TARGET` set to your own registered number performs a provider self-loop test: register → digest auth → INVITE → the provider loops the call back → the library answers with 200 OK + ACK → two-way G.711 media flows (~50 packets/s each direction) → in-dialog BYE tears the call down.
- Client-mode UAs can now answer provider-delivered INVITEs (`accept()`); requests are routed to the request handlers instead of being swallowed by outbound-call callback matching.
- Route forwarding is supported: a route (for example a trunk route) can declare `forward_to` so incoming calls are handed to a specific user instead of being dialed out, with chained forwards, cycle protection, and a hop limit. See `examples/forward_trunk_to_user.js`.
- `examples/b2bua_local_ivr_test.js` proves a local 127.0.0.1 client-to-IVR call can be acknowledged and kept alive past the 4-second range observed on the external CallCentric test.
- The IVR environment test in `examples/ivr_env_test.js` uses UDP, direct G.711 uLaw RTP, RTCP sender reports, and loopback-safe NAT binding via the local configured `SIP_LOCAL_IP`.

## Live agent calling (phone MCP + live bridge)

### Autonomous voice conversation (the fast path)

Three supervised daemons turn the SIP bridge into a self-driving phone agent:

1. `phone-agent/live_agent_bridge.js` — SIP/UAC: registers, answers inbound, DTMF→IvrFlow, live-audio TCP socket (`:8100`, raw 8 kHz mu-law duplex).
2. `phone-agent/voice_daemon.py` — resident STT (vosk, endpointing → `/tmp/utterances.log`) + resident neural TTS (piper, control port `:8101`, one line of text = one spoken sentence).
3. `phone-agent/converse_daemon.py` — the brain: tails finalized utterances, asks the local ollama model (default `qwen4:latest`), and speaks the reply sentence-by-sentence through the TTS daemon. Logs every turn to `/tmp/conversation.log`.

Bring the stack up with `npm run phone:up` (or the individual `phone-agent/supervisors/*_supervise.sh` scripts). Call the DID; talk; answers arrive ~2–4 s after you finish speaking — no human in the loop. Swap the brain with `CONVERSE_MODEL=...`, the voice with `PIPER_VOICE=...`, the STT with `VOSK_MODEL=...`.

### Programmatic control (MCP / JSON-line)

`phone-agent/live_agent_bridge.js` also speaks a JSON-line control protocol (stdin/stdout): `status`, `dial`, `hangup`, `load_menu`, `play`, `audio_mode`, `stats`. `phone-agent/phone_mcp_server.js` wraps it for pi (tools: `phone_status`, `phone_dial`, `phone_hangup`, `phone_stats`, `phone_list_menus`, `phone_load_menu`, `phone_play`, `phone_audio_mode`); project config ships at `.pi/mcp.json`.

Arbitrary agent-authored IVR menus live in `phone-agent/ivr_menus/*.json` (`demo.json` ships a main-menu/sub-menus/collect example); prompts are raw `.ulaw` files named after states, generated with `phone-agent/ivr_menus/generate.sh`. `phone-agent/hear.sh` transcribes call recordings on demand; `phone-agent/talk.sh` speaks through the neural voice.

Audio deliberately does NOT flow through MCP (40 packets/s per direction is the wrong shape for JSON-RPC); MCP controls the call, the TCP socket carries the voice.

## Features

- UDP SIP transport.
- UAC registration and outbound calls.
- UAS handling for registration, INVITE, ACK, and BYE.
- Route-based dispatch through `SIP Router`.
- User endpoint support through `SIP UserManager`.
- IVR endpoint support through `SIP IVRManager`.
- RTP sessions that can bind to a local IPv4 address and advertise a different IPv4 RTP IP.
- Direct raw `ulaw` media streaming as RTP.
- RFC 2833 DTMF detection and duplicate-event suppression.
- DTMF decoding follows the remote SDP: telephone-event payload types are unioned from every SDP we see (our offer, the provider's 200 OK / INVITE, re-INVITEs), so DTMF works in both call directions even when the provider negotiates its own payload type (e.g. Callcentric).
- Declarative IVR state machine (`SIP.IvrFlow`): per-state digit maps, multi-digit collection with `#` terminator and inter-digit timeout, no-input retries with give-up routes, hangup routes, and RFC 2833 event-code normalization.
- Local loopback test that removes carrier/NAT/handset behavior from the SIP media test.
- Pure-JS G.711 codec (`AUDIO.G711`): port of the canonical public-domain Sun g711.c, bit-exact vs ffmpeg for every input (enforced exhaustively in `npm test`). No native deps.

## Requirements

- Node.js 18 or newer.
- `ffmpeg` for regenerating or converting prompt media (not needed for G.711 encode/decode itself — `AUDIO.G711` is pure JS).
- Shell environment variables or `examples/.env` credentials.
- Network UDP permissions for SIP and RTP.

## Quick start

Install dependencies if needed:

```bash
npm install
```

Check credentials in `examples/.env` or your `.env`:

```text
SIP_USERNAME=...
SIP_PASSWORD=...
SIP_SERVER=sip.callcentric.net
SIP_TARGET=...
SIP_PORT=5060
SIP_LOCAL_IP=192.168.1.215
```

Run the built-in test suite:

```bash
npm test
```

Run the integration suite:

```bash
node --test tests/integration.test.js
```

Run the local no-carrier IVR test:

```bash
node --test examples/b2bua_local_ivr_test.js
```

Run the external IVR environment test:

```bash
SIP_HANGUP_AFTER_MS=0 SIP_TIMEOUT_MS=60000 node examples/ivr_env_test.js 2>/dev/null
```

## Examples

### External IVR test

`examples/ivr_env_test.js` registers a UAC and runs the `SIP.IvrFlow` menu: main menu (1–4 sub-menus, `*` help, `0` goodbye), invalid-input handling, and no-input timeouts. It works in two modes:

- Outbound (default): place one call to `SIP_TARGET`, answer, stream prompts, react to DTMF via the flow engine.
- Inbound: set `INBOUND_ONLY=1`, then call the registered number from a handset; the app answers and drives the same flow.

Useful environment values:

```bash
SIP_HANGUP_AFTER_MS=0
SIP_TIMEOUT_MS=60000
SIP_LOCAL_IP=<advertised_or_local_IP>
SIP_LOCAL_PORT=0
```

### Local B2BUA-style IVR test

`examples/b2bua_local_ivr_test.js` creates a 127.0.0.1 UAS, routes a local client to an IVR endpoint, and verifies the call remains alive beyond the external 4-second symptom. This test isolates the library from carrier and handset behavior.

### SIP to Discord voice bridge

`examples/discord_bridge/` answers calls to your registered number with a spoken IVR: choose a Discord server, then a voice channel, and a bot joins it and bridges audio both ways (`*` goes back, `#` hangs up). It has its own `package.json` for the Discord dependencies and needs Node.js 22.12 or newer. See its [README](examples/discord_bridge/README.md) for setup.

## RTP notes

- Direct raw media uses 160-byte, 20 ms, 8 kHz, G.711 uLaw payloads.
- RTCP basic sender report timing is used to keep the media stream identifiable to providers.
- Inbound RTP DTMF packets are deduplicated to suppress RFC 2833 retransmission noise.
- Media examples assume PCMU for the direct IVR path.

## Troubleshooting

- `npm test` and `node --test tests/integration.test.js` are the fastest confidence checks.
- For IVR external calls, logs containing `DTMF accepted: 1` indicate that digit traffic is reaching the application.
- Logs containing `Remote BYE received` are generated by the far side. They are useful for separating carrier/handset hangs from local failures.
- Inbound packet counts help determine whether RTP is arriving even when audio is not audible.
- A local `b2bua_local_ivr_test.js` run isolates library behavior from network and phone behavior.

## Known limitations

- Transport supports UDP IPv4, TCP, and TLS (Content-Length framing; Via transport rewritten to TCP/TLS on outgoing messages; TLS uses provided certs or auto-generates a self-signed one, and verifies the peer when a CA is configured).
- SIP authentication and digest handling are basic.
- TLS, STUN/TURN, ICE, SRTP, video, and full B2BUA media bridging are not implemented.
- Multiple concurrent calls are supported by the library (covered by `tests/concurrent.test.js`); `examples/concurrent_calls_test.js` places and maintains N external calls.
- Registration and INVITE auth track issued nonces: a registrar/proxy re-issuing an already-rejected nonce fails fast, and consecutive `stale=TRUE` challenges are capped (3) on both paths.

## Architecture

- `index.js`: top-level VOIP construction in client or server mode.
- `SIP/`: SIP parsing, building, auth, routing, transport, trunk, user, and IVR support.
- `RTP/`: RTP listeners, SDP/Session handling, and raw `ulaw` streaming.
- `SDP/`: SDP parser.
- `examples/`: client, server, and IVR test programs.
- `tests/`: regression tests for auth, builders, parsers, routing, RTP, and integration behavior.

## License

MIT License.
