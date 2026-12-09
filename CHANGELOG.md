# Changelog

## Unreleased

### Fixed
- Discord bridge: resilient music playback. The `@discordjs/voice` player can
  die on stream errors ("Premature close" - a destroyed audio resource takes
  its upstream stream with it); the bridge now self-heals: player errors are
  caught and the stream + player are rebuilt automatically (`$recover` forces
  a test). The idle-leave no longer abandons the channel while humans are
  still sitting in it.
- Discord bridge: the music player no longer kills itself. `@discordjs/voice`
  defaults to `maxMissedFrames: 5` - five empty 20ms polls in a row and the
  player calls `stop()` on itself permanently (this was the intermittent
  "music won't play": encoder init, TTS synthesis and queue gaps all tripped
  it). Live streams now use `maxMissedFrames: Infinity` - missed frames are
  silence glitches, not a death sentence.
- Discord bridge: `$skip` actually skips now. `finish()` guarded with
  `if (this.proc !== proc) return`, but `skip()` nulls `this.proc` before the
  killed process's close event fires, so the guard always bailed and the queue
  never advanced. Broken since the original music-bot commit.
- Discord bridge: music and TTS announcements now share ONE audio stream.
  `@discordjs/voice` does not mix multiple subscribed players — they fight
  over the connection's send stream and one is silently dropped (you always
  heard exactly one of the two). Speech is now mixed into the music pump at
  the sample level (MusicManager.injectSpeech, with the music ducked while
  the bot talks), the realtime pump runs for the whole attachment so `$say`
  works with an empty queue, and queuing a track while paused auto-resumes.
- Discord bridge music pause/resume: pausing no longer starves the Discord
  audio player. While paused the pump now pushes silence frames instead of
  stalling the stream, so resuming is instant and the voice connection stays
  healthy. Added `$state` (chat/phone-shell) and a log line on every pause
  toggle to make future control-flow bugs obvious.

### Added
- Discord bridge: human-like neural TTS. The voice-channel speech and IVR
  prompts now use edge-tts neural voices (`TTS_ENGINE`, `TTS_VOICE` in .env,
  default en-US-AndrewNeural) with automatic espeak-ng fallback when the
  network is down. `tts.js` gained a pluggable backend selection.
- Discord bridge voice-channel speech + rich presence: the bot now speaks
  TTS announcements out loud in the voice channel ("Now playing …" on every
  new track), posts a rich embed (title, link, YouTube/Spotify art) in the
  server's text channel, shows "Listening to Now playing: …" as its Discord
  status, and gained a `$say <text>` chat command / `/say` slash command to
  speak anything on demand. `tts.js` exports `speak48k()` (48 kHz stereo for
  Discord) alongside the phone-line `speak()`; `DiscordBridge.speak()` plays
  it through a dedicated audio player.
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