#!/usr/bin/env bash
# Regenerate prompt media for an agent-authored IVR menu.
#
# Usage: ./generate.sh mymenu "main=Thanks for calling Acme. Press 1 for sales, or 0 to hang up." "sales=You have reached sales..."
#
# Writes <name>.wav / <name>.ulaw next to this script. The bridge resolves a
# menu state's "prompt" to <prompt>.ulaw here first, then phone-agent/ivr_prompts/.
# Pipeline: flite TTS -> ffmpeg cleanup (band-limit + loudness) -> 8 kHz mu-law.
set -euo pipefail
cd "$(dirname "$0")"

for spec in "$@"; do
  name="${spec%%=*}"
  text="${spec#*=}"
  flite -voice awb -o "${name}.tmp.wav" -t "${text}"
  ffmpeg -y -v error -i "${name}.tmp.wav" \
    -af "highpass=f=120,lowpass=f=3600,afftdn=nf=-25,loudnorm=I=-18:TP=-2:LRA=7" \
    -ar 8000 -ac 1 -c:a pcm_s16le "${name}.wav"
  ffmpeg -y -v error -i "${name}.wav" -c:a pcm_mulaw -f mulaw "${name}.ulaw"
  rm -f "${name}.tmp.wav"
  echo "generated ${name}.wav / ${name}.ulaw"
done