#!/usr/bin/env python3
"""Transcribe raw 8 kHz mu-law call recordings with vosk.

Usage: transcribe.py <model-dir> <file.ulaw> [--seconds N]
Prints the recognized text (lowercased, no punctuation) to stdout.
"""
import json
import sys

from vosk import Model, KaldiRecognizer, SetLogLevel

SetLogLevel(-1)

model_dir, path = sys.argv[1], sys.argv[2]
seconds = None
if '--seconds' in sys.argv:
    seconds = float(sys.argv[sys.argv.index('--seconds') + 1])

with open(path, 'rb') as f:
    data = f.read()

if seconds is not None:
    cut = int(seconds * 8000)  # mu-law: 1 byte per 8 kHz sample
    if len(data) > cut:
        data = data[-cut:]

model = Model(model_dir)
rec = KaldiRecognizer(model, 8000)
rec.AcceptWaveform(data)
final = json.loads(rec.FinalResult())
print(final.get('text', '').strip())