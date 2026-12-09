# SIP to Discord voice bridge + music bot

Call your SIP number, choose a server and a voice channel on the keypad, and a Discord bot joins that channel for you. You hear everyone in the channel, and they hear you. It doubles as a music bot: queue tracks from Spotify or YouTube and the bot plays them in the channel, controlled from your phone or the shell.

This example registers as a SIP client with your provider and uses node.js-sip for signalling and G.711 encoding. It has its own `package.json`, so the Discord packages it needs are never installed with the library.

## How a call works

1. **Choose a server.** A spoken menu lists the servers the bot is in. This step is skipped if there is only one.
2. **Choose a voice channel.** A spoken menu lists the voice channels where the bot can view, connect and speak. This step is skipped if there is only one.
3. **Talk.** The bot joins the channel and passes audio both ways. Queued music plays underneath and is controlled by the keypad.

| Key | In a menu | In a channel |
| --- | --- | --- |
| 1–9 | Choose an option. Menus repeat until you press a key. | 1 pause/resume music, 2 skip track, 3 stop music and clear the queue |
| `0` | (ignored) | Loop the current track |
| `*` | Go back one screen. In a channel, the bot leaves it and you return to the channel list. | same |
| `#` | Hang up. The bot leaves the channel. | Hang up the call — but music keeps playing in the channel until you stop it |

## Music

Queue tracks with `play.sh` ( talks to the bot's local control endpoint on `127.0.0.1:8102` ), or by typing the same `$commands` in any Discord text channel the bot can read:

```bash
./play.sh '$play https://open.spotify.com/track/...'   # Spotify (resolved via spotDL)
./play.sh '$play https://www.youtube.com/watch?v=...'  # YouTube and anything yt-dlp supports
./play.sh '$play daft punk one more time'              # plain text = YouTube search
./play.sh '$volume 80'         # 0-200%
./play.sh '$remove 2'          # drop queue position 2
./play.sh '$queue'             # what's queued / now playing
./play.sh '$skip'              # next track
./play.sh '$pause'             # pause/resume
./play.sh '$loop'              # repeat the current track
./play.sh '$stop'              # clear the queue
./play.sh '$say hello everyone' # the bot speaks this in the voice channel
./play.sh '$state'             # music/connection/call state at a glance
```

The bot also talks in the voice channel itself: when a new track starts it
speaks "Now playing …" out loud (TTS), posts a rich embed with the title,
link and album art in the server's first text channel, and shows
"Listening to Now playing: …" as its status. `$say <text>` (chat command or
`/say` slash command) makes it say anything on demand.

Resolved audio is cached on disk (`~/cache/node-js-sip-music/`), so re-queueing a track is instant. The queue itself survives restarts. Typing `$play` in a text channel while you're sitting in a voice channel makes the bot join you — no phone call needed. After 10 minutes with no call and no music (`IDLE_LEAVE_MS`), the bot leaves the channel.

Spotify links are resolved to their YouTube audio by [spotDL](https://github.com/spotDL/spotify-downloader); every other URL is fetched by yt-dlp. Tracks auto-advance through the queue. Music only plays while the bot is in a voice channel: queue tracks any time, and they start when you call in and bridge (or keep playing after you hang up until `$stop` / key 3).

Install the resolvers once: `pip install yt-dlp spotdl` (plus `--break-system-packages` on PEP-668 distros).

## Requirements

- **Node.js 22.12 or newer.** `@discordjs/voice` requires it, although the library itself supports Node 18.
- **A speech engine for the menus and voice-channel speech.** The bot uses
  [edge-tts](https://github.com/rany2/edge-tts) neural voices when available
  (`pip install edge-tts`) — human-like, no API key, needs network — and falls
  back to espeak-ng offline. Pick a voice with `TTS_VOICE` in `.env`
  (e.g. `en-US-AvaNeural` female, `en-US-AndrewNeural` male default,
  `en-US-GuyNeural`, `en-US-AriaNeural`; see `edge-tts --list-voices`).
  Windows and macOS use their built-in engines.
- **A SIP account** that can receive calls, such as a number from a SIP provider.
- **A Discord bot.** In the [Discord Developer Portal](https://discord.com/developers/applications), create an application, add a bot and copy its token. Invite it to your servers with the `bot` scope and the **View Channels**, **Connect** and **Speak** permissions. It needs no privileged intents.

## Setup

From this folder:

```bash
npm install
cp .env.example .env
```

Fill in `.env`:

| Variable | What it is |
| --- | --- |
| `SIP_USERNAME`, `SIP_PASSWORD` | Your SIP account login |
| `SIP_SERVER` | Your SIP provider's server, for example `sip.callcentric.net` |
| `SIP_PORT` | The provider's SIP port, usually `5060` |
| `SIP_LOCAL_IP` | This computer's IP address on your network. The caller's audio is sent here. |
| `RTP_PORT` | Optional. The UDP port for call audio. If unset, a random port from 20000–29999 is used. |
| `DISCORD_TOKEN` | Your bot's token |

## Run

```bash
npm start
```

Wait until both of these lines appear, then call your SIP number:

```
Discord: logged in as YourBot#1234
SIP: registered as <your username>. Call that number to start.
```

## Files

| File | What it does |
| --- | --- |
| `index.js` | Registers with your SIP provider, answers calls, runs the menus and handles keypad presses. |
| `rtp.js` | Sends and receives the call audio (G.711 µ-law RTP) and decodes keypad presses (RFC 2833). |
| `discord-bridge.js` | Joins the voice channel, sends the caller's audio into it, and mixes everyone speaking into one stream for the phone. |
| `music.js` | The music queue: resolves Spotify/YouTube links to audio and streams it into the channel. |
| `play.sh` | Shell client for the music queue (`$play <url>`, `$skip`, `$pause`, `$stop`, `$queue`). |
| `tts.js` | Turns menu text into speech (neural edge-tts voices, espeak fallback) and caches each prompt after its first use. |

Call audio is handled in `rtp.js` instead of `RTP.Session`, because the bridge needs live two-way audio and has to switch between menu prompts and the channel. `RTP.Session` plays a file on a loop.

## Limitations

- One call at a time. A second caller is answered and then hung up straight away.
- Each menu lists at most 9 servers or channels.
- Stage channels are not offered.
- Spotify plays via spotDL's YouTube resolution, not Spotify's own stream.
- When you press `#`, the hangup message is built the same way as in `examples/ivr_env_test.js`. If your provider rejects it, the bot still leaves Discord, but the phone line may stay open until you hang up.
- If no audio reaches you on a call, check that `SIP_LOCAL_IP` is correct and that your firewall allows UDP on `RTP_PORT`.
