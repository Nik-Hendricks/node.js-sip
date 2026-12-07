#!/usr/bin/env bash
# Regenerate the IVR prompt media in this directory.
#
# Quality pipeline: flite TTS (16 kHz) -> ffmpeg cleanup (de-ess/noise gate,
# mild low-pass to the telephony band, loudness normalization) -> 8 kHz mono
# G.711 uLaw. The .ulaw files are raw mu-law payload (no WAV header) because
# RTP/Session streams them directly as RTP payloads.
set -euo pipefail
cd "$(dirname "$0")"

generate() {
  local name="$1"; shift
  local text="$*"
  flite -voice awb -o "${name}.tmp.wav" -t "${text}"
  ffmpeg -y -v error -i "${name}.tmp.wav" \
    -af "highpass=f=120,lowpass=f=3600,afftdn=nf=-25,loudnorm=I=-18:TP=-2:LRA=7" \
    -ar 8000 -ac 1 -c:a pcm_s16le "${name}.wav"
  # Raw G.711 uLaw payload (what the RTP session streams): 1 byte per sample.
  ffmpeg -y -v error -i "${name}.wav" -c:a pcm_mulaw -f mulaw "${name}.ulaw"
  rm -f "${name}.tmp.wav"
  echo "generated ${name}.wav / ${name}.ulaw"
}

generate main "Thanks for calling. For sales, press 1. For technical support, press 2. For billing, press 3. For accounting, press 4. Press star for help, or zero to hang up."
generate sales "You have reached sales. An agent will be with you shortly. Press pound to return to the main menu, or zero to hang up."
generate support "You have reached technical support. Please hold and the next available technician will answer. Press pound to return to the main menu, or zero to hang up."
generate billing "You have reached billing. For automated balance information, stay on the line. Press pound to return to the main menu, or zero to hang up."
generate accounting "You have reached accounting. For invoice questions, please have your account number ready. Press pound to return to the main menu, or zero to hang up."
generate help "You requested help. From the main menu, press 1 for sales, 2 for support, 3 for billing, or 4 for accounting. Press pound to return to the main menu at any time."
generate invalid "I'm sorry, that entry was not recognized. Please try again, or press pound for the main menu."
