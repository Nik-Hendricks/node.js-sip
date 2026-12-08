# Changelog

## Unreleased

### Fixed
- Discord bridge music pause/resume: pausing no longer starves the Discord
  audio player. While paused the pump now pushes silence frames instead of
  stalling the stream, so resuming is instant and the voice connection stays
  healthy. Added `$state` (chat/phone-shell) and a log line on every pause
  toggle to make future control-flow bugs obvious.

### Added
- Discord bridge music mode: queue Spotify/YouTube tracks (`$play <url|search>`),
  controlled from the phone keypad in-channel (1 pause, 2 skip, 3 stop, 0 loop),
  from Discord chat (`$play`, `$skip`, `$pause`, `$stop`, `$loop`, `$volume`,
  `$remove`, `$queue`), or from the shell (`play.sh`). Tracks auto-advance;
  music keeps playing after hanging up until stopped. Spotify links resolve via
  spotDL, everything else via yt-dlp; resolved audio is cached on disk (instant
  replays), the queue survives restarts, plain-text `$play` searches YouTube,
  and `$play` from chat auto-joins your voice channel.
### Added
- `examples/discord_bridge/`: call your SIP number to join a Discord voice
  channel through a bot. A spoken keypad IVR picks the server and channel
  (skipping either when there is only one choice), with `*` to go back and
  `#` to hang up. Self-contained, with its own `package.json`; the library
  gains no dependencies.

## 1.1.0

### Added
- `AUDIO.G711`: pure-JS G.711 codec (mu-law + A-law), a faithful port of the
  canonical public-domain Sun g711.c algorithm. Bit-exact vs ffmpeg for every
  possible input, enforced exhaustively by `tests/g711.test.js` in `npm test`.
  Zero runtime dependencies — no npm packages, no native builds.
- Raw `.ulaw` outbound media now honors the negotiated G.711 codec: the real
  payload type is stamped into the RTP header, and PCMA-only providers get
  A-law bytes transcoded in pure JS (previously mu-law bytes were sent
  regardless of what was negotiated).
- GitHub Actions CI runs the full test suite (Node 18/20/22) on every push/PR.
- `.env.example` template.

### Removed
- Legacy in-band DTMF detection (`IVRManager.handle_dtmf`, the ffmpeg+sox
  frequency-guessing path). RFC 2833 detection via `RTP/Session` is the only
  DTMF path now.
- `IVRManager.start_stream`/`stop_stream` (dead duplicate of the Session
  outbound path) and the `Listener`/`Listener_old` RTP aliases.
- Dead code: `Session.listen()`, `Session.pick_codec()`, `utils.split_channels`,
  and the examples that called the long-gone `Listener_old`/`start_stream` APIs.

### Changed
- `RTP/Session` ffmpeg teardown consolidated into a single `_killFfmpeg()`;
  outbound state machine behavior unchanged.