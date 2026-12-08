#!/usr/bin/env bash
# hear.sh — transcribe what the caller said on the live call.
#
# Usage: hear.sh [seconds]     (default: whole current recording)
# Reads the newest /tmp/call_in_*.ulaw recording, transcodes the tail to 8 kHz
# PCM, and runs the vosk small-en model.
set -euo pipefail
SECS="${1:-}"
MODEL="${VOSK_MODEL:-/tmp/voskmodel/vosk-model-small-en-us-0.4}"

F=$(ls -t /tmp/call_in_*.ulaw 2>/dev/null | head -1)
[ -n "$F" ] || { echo "no call recording yet — call in first" >&2; exit 1; }

if [ -n "$SECS" ]; then
    tail -c $(( SECS * 8000 )) "$F" > /tmp/hear_tail.ulaw
else
    cp "$F" /tmp/hear_tail.ulaw
fi

ffmpeg -y -v error -f mulaw -ar 8000 -ac 1 -i /tmp/hear_tail.ulaw -ar 16000 -f s16le -acodec pcm_s16le /tmp/hear_tail.pcm
/tmp/vosk-venv/bin/python - "$MODEL" /tmp/hear_tail.pcm <<'EOF'
import json, sys
from vosk import Model, KaldiRecognizer, SetLogLevel
SetLogLevel(-1)
model = Model(sys.argv[1])
rec = KaldiRecognizer(model, 16000)
with open(sys.argv[2], 'rb') as f:
    data = f.read()
data = data[:len(data) - (len(data) % 2)]  # whole 16-bit samples only
rec.AcceptWaveform(data)
print(json.loads(rec.FinalResult()).get('text', '').strip())
EOF