#!/usr/bin/env bash
# talk.sh — speak text into the live call with the neural (piper) voice.
#
# Usage: talk.sh "some words"   (fast: resident piper process, ~0.2s/sentence)
#        talk.sh -f notes.txt   (speak each line)
# Falls back to espeak-ng if the voice daemon's TTS port is unreachable.
set -euo pipefail

TTS_HOST="${PHONE_TTS_HOST:-127.0.0.1}"
TTS_PORT="${PHONE_TTS_PORT:-8101}"

lines=()
if [ "${1:-}" = "-f" ]; then
    mapfile -t lines < "$2"
else
    lines=("$*")
fi

tts_available() {
    (exec 3<>"/dev/tcp/$TTS_HOST/$TTS_PORT") 2>/dev/null && { exec 3>&- 3<&-; return 0; }
    return 1
}

if tts_available; then
    for line in "${lines[@]}"; do
        printf '%s\n' "$line" > "/dev/tcp/$TTS_HOST/$TTS_PORT"
    done
else
    # Fallback: espeak straight into the bridge audio socket (robotic but alive).
    HOST="${PHONE_AUDIO_HOST:-127.0.0.1}"
    PORT="${PHONE_AUDIO_PORT:-8100}"
    for line in "${lines[@]}"; do
        TMP=$(mktemp /tmp/talk_XXXX.wav)
        espeak-ng -v "${ESPEAK_VOICE:-en-us}" --stdout -w "$TMP" -- "$line"
        ffmpeg -y -v error -i "$TMP" -ar 8000 -ac 1 -c:a pcm_mulaw -f mulaw "$TMP.ulaw"
        cat "$TMP.ulaw" > "/dev/tcp/$HOST/$PORT"
        rm -f "$TMP" "$TMP.ulaw"
    done
fi
echo "said: ${lines[*]}"