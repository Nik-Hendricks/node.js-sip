#!/usr/bin/env python3
"""voice_daemon.py — low-latency voice for the phone bridge.

Two jobs in one resident process (no per-turn model loads):

  STT: connects to the bridge audio socket (PHONE_AUDIO_PORT, default 8100),
       streams the caller's voice into vosk with endpointing, and appends each
       finalized utterance to /tmp/utterances.log as:
           <epoch_ms> <text>
       (also keeps the last KEEP_SECONDS of raw audio in /tmp/voice_ring.pcm)

  TTS: listens on a control socket (PHONE_TTS_PORT, default 8101). Every line
       of text written to it is spoken by piper (neural, en-US-lessac-medium),
       resampled 22.05k -> 8k, mu-law encoded, and pushed into the call via the
       bridge audio socket (bridge is in live mode).

Both parts auto-reconnect. Run under the supervisor.
"""
import json
import asyncio
import os
import queue as queue_module
import socket
import subprocess
import sys
import threading
import time

import numpy as np

AUDIO_HOST = os.environ.get("PHONE_AUDIO_HOST", "127.0.0.1")
AUDIO_PORT = int(os.environ.get("PHONE_AUDIO_PORT", "8100"))
TTS_PORT = int(os.environ.get("PHONE_TTS_PORT", "8101"))
UTTERANCES = os.environ.get("UTTERANCES_LOG", "/tmp/utterances.log")
RING_PATH = "/tmp/voice_ring.pcm"
KEEP_SECONDS = 30
MODEL = os.environ.get("VOSK_MODEL", "/tmp/voskmodel/vosk-model-small-en-us-0.4")
PIPER_VOICE = os.environ.get("PIPER_VOICE", "/tmp/piper-voices/en_US-lessac-high.onnx")

# edge-tts (Microsoft neural voices) is the PRIMARY TTS; piper is the automatic
# fallback. Set EDGE_TTS_VOICE to ""/off/none to force piper-only.
EDGE_TTS_VOICE = os.environ.get("EDGE_TTS_VOICE", "en-US-AriaNeural").strip()
if EDGE_TTS_VOICE.lower() in ("off", "none", "disabled", "0"):
    EDGE_TTS_VOICE = ""
EDGE_TTS_CONNECT_TIMEOUT = int(os.environ.get("EDGE_TTS_CONNECT_TIMEOUT", "3"))
EDGE_TTS_RECEIVE_TIMEOUT = int(os.environ.get("EDGE_TTS_RECEIVE_TIMEOUT", "6"))
EDGE_TTS_TIMEOUT = float(os.environ.get("EDGE_TTS_TIMEOUT", "8"))      # overall per-sentence cap
EDGE_FAIL_THRESHOLD = int(os.environ.get("EDGE_FAIL_THRESHOLD", "3"))  # consecutive fails -> cooldown
EDGE_COOLDOWN_S = float(os.environ.get("EDGE_COOLDOWN_S", "60"))      # piper-only window after threshold
_edge_fail_count = 0
_edge_cooldown_until = 0.0
_piper_voice = None

SAMPLE_RATE = 8000

# Voice-activity segmentation (ours, not vosk's): speech starts when chunk RMS
# crosses the threshold; an utterance ends after VAD_HANGOVER_MS of silence.
# Whole utterances go to whisper — fragment-level transcription is what made
# "call nik" come out as "jake".
VAD_THRESHOLD = float(os.environ.get("VAD_RMS_THRESHOLD", "0.012"))
VAD_HANGOVER_MS = int(os.environ.get("VAD_HANGOVER_MS", "600"))
VAD_MIN_SPEECH_MS = int(os.environ.get("VAD_MIN_SPEECH_MS", "250"))
VAD_MAX_UTT_BYTES = 15 * SAMPLE_RATE  # cap one utterance at 15 s

# ---------------- mu-law ----------------

_MU_TABLE = np.zeros(0xfffe, dtype=np.uint8)  # indexed by linear-32768 offset


def _build_mu_table():
    # Sun g711 decode table (same algorithm as the JS G711 module).
    decode = np.zeros(256, dtype=np.int64)
    for code in range(256):
        u = (~code) & 0xFF
        t = (((u & 0x0F) << 3) + 0x84) << ((u & 0x70) >> 4)
        decode[code] = (0x84 - t) if (u & 0x80) else (t - 0x84)
    # For every possible int16 input, find the mu-law code that decodes nearest.
    linear = np.arange(-32768, 32768, dtype=np.int64)
    # chunked argmin to bound memory
    table = np.empty(linear.shape, dtype=np.uint8)
    chunk = 4096
    for start in range(0, linear.shape[0], chunk):
        seg = linear[start:start + chunk]
        table[start:start + chunk] = np.abs(seg[:, None] - decode[None, :]).argmin(axis=1)
    global _MU_TABLE
    _MU_TABLE = table


_build_mu_table()


def pcm16_to_mulaw(pcm: np.ndarray) -> bytes:
    idx = pcm.astype(np.int64) + 32768
    return _MU_TABLE[idx].tobytes()


# ---------------- shared plumbing ----------------

audio_sock = None
audio_lock = threading.Lock()


def log(msg):
    sys.stderr.write("[voice_daemon %s] %s\n" % (time.strftime("%H:%M:%S"), msg))
    sys.stderr.flush()


def connect_audio():
    while True:
        try:
            s = socket.create_connection((AUDIO_HOST, AUDIO_PORT), timeout=5)
            s.settimeout(None)
            s.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)
            return s
        except OSError as e:
            log("audio socket connect failed (%s), retrying in 2s" % e)
            time.sleep(2)


def send_audio(data: bytes):
    """Push raw mu-law bytes into the call (TTS output)."""
    global audio_sock
    with audio_lock:
        for attempt in range(3):
            try:
                if audio_sock is None:
                    audio_sock = connect_audio()
                audio_sock.sendall(data)
                return True
            except OSError:
                try:
                    if audio_sock:
                        audio_sock.close()
                finally:
                    audio_sock = None
                time.sleep(0.5)
        log("failed to send audio after 3 attempts")
        return False


# ---------------- TTS control server ----------------

_tts_ready = threading.Event()
_tts_queue = None  # set by tts_worker; control connections enqueue lines here


def tts_worker(conn):
    # piper is loaded lazily by piper_synthesize() ONLY when edge-tts falls back.
    # Loading it here per control connection (the converse daemon connects once per
    # spoken sentence!) was pure waste — removed.
    _tts_ready.set()
    buf = b""
    while True:
        try:
            chunk = conn.recv(65536)
        except OSError:
            break
        if not chunk:
            break
        buf += chunk
        while b"\n" in buf:
            line, buf = buf.split(b"\n", 1)
            text = line.decode("utf-8", "replace").strip()
            if text and _tts_queue is not None:
                _tts_queue.put(text)


# ---------------- TTS synthesis: edge-tts (primary) + piper (fallback) ----------------

def _edge_collect(text):
    """Collect MP3 bytes for one sentence via edge-tts (async, timeout-capped)."""
    import edge_tts

    async def _run():
        c = edge_tts.Communicate(
            text, EDGE_TTS_VOICE,
            connect_timeout=EDGE_TTS_CONNECT_TIMEOUT,
            receive_timeout=EDGE_TTS_RECEIVE_TIMEOUT,
            max_retries=1,
        )
        out = bytearray()
        async for chunk in c.stream():
            if chunk["type"] == "audio":
                out.extend(chunk["data"])
        return bytes(out)

    return asyncio.run(asyncio.wait_for(_run(), timeout=EDGE_TTS_TIMEOUT))


def mp3_to_pcm8k(mp3_bytes):
    """Decode MP3 -> 16-bit mono SAMPLE_RATE Hz PCM using ffmpeg."""
    proc = subprocess.run(
        ["ffmpeg", "-hide_banner", "-loglevel", "error",
         "-f", "mp3", "-i", "pipe:0",
         "-f", "s16le", "-acodec", "pcm_s16le", "-ar", str(SAMPLE_RATE), "-ac", "1",
         "pipe:1"],
        input=mp3_bytes, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        timeout=EDGE_TTS_TIMEOUT + 4)
    return np.frombuffer(proc.stdout, dtype=np.int16)


def piper_synthesize(text):
    """Local piper synthesis -> int16 mono @ SAMPLE_RATE. Loaded lazily (fallback)."""
    global _piper_voice
    if _piper_voice is None:
        from piper import PiperVoice
        _piper_voice = PiperVoice.load(PIPER_VOICE)
        log("piper fallback voice loaded (%s)" % os.path.basename(PIPER_VOICE))
    arrs = []
    rate = SAMPLE_RATE
    for c in _piper_voice.synthesize(text):
        arrs.append(np.asarray(c.audio_int16_array, dtype=np.int16))
        rate = c.sample_rate or SAMPLE_RATE
    arr = np.concatenate(arrs) if arrs else np.zeros(0, dtype=np.int16)
    if arr.size and rate != SAMPLE_RATE:
        src = np.arange(arr.size, dtype=np.float64)
        dst = np.arange(0, arr.size, rate / SAMPLE_RATE)
        arr = np.interp(dst, src, arr.astype(np.float64)).astype(np.int16)
    return arr


def synthesize_pcm8(text):
    """Return (int16 mono @ 8kHz, engine). edge-tts primary, piper fallback.

    Consecutive edge failures trip a cooldown so a network outage doesn't make
    every sentence wait on edge timeouts — piper answers during the cooldown,
    then edge is retried automatically once it clears.
    """
    global _edge_fail_count, _edge_cooldown_until
    if EDGE_TTS_VOICE and time.time() >= _edge_cooldown_until:
        try:
            mp3 = _edge_collect(text)
            if mp3:
                arr = mp3_to_pcm8k(mp3)
                if arr.size:
                    _edge_fail_count = 0
                    return arr, "edge"
            raise RuntimeError("edge-tts produced no audio")
        except Exception as e:  # noqa: BLE001
            _edge_fail_count += 1
            log("edge-tts failed (%d): %r" % (_edge_fail_count, e))
            if _edge_fail_count >= EDGE_FAIL_THRESHOLD:
                _edge_cooldown_until = time.time() + EDGE_COOLDOWN_S
                _edge_fail_count = 0
                log("edge-tts cooldown %ds — piper only until it clears" % EDGE_COOLDOWN_S)
    return piper_synthesize(text), "piper"


def tts_synth_loop():
    """Resident TTS worker: synthesizes queued sentences and pushes mu-law audio
    into the call. Sentence granularity keeps time-to-first-audio low."""
    global _tts_queue
    # Perceived-loudness gain: soft-limited (tanh) boost before mu-law encode.
    # Quiet parts get lifted, peaks are rounded off — raises average level
    # without harsh clipping. 0 disables.
    gain_db = float(os.environ.get("TTS_GAIN_DB", "6"))
    gain_lin = 10.0 ** (gain_db / 20.0)
    _tts_queue = queue_module.Queue()
    _tts_ready.set()
    while True:
        text = _tts_queue.get()
        t0 = time.time()
        try:
            arr, engine = synthesize_pcm8(text)
            if arr.size and gain_db != 0:
                x = arr.astype(np.float32) / 32768.0
                x = np.tanh(x * gain_lin) * (1.0 / np.tanh(1.0))  # soft limit to full scale
                arr = np.clip(x * 32767.0, -32768, 32767).astype(np.int16)
            send_audio(pcm16_to_mulaw(arr))
            log("said %d chars in %.2fs (%s)" % (len(text), time.time() - t0, engine))
        except Exception as e:  # noqa: BLE001
            log("TTS error: %r" % e)


def tts_server():
    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", TTS_PORT))
    srv.listen(8)
    log("TTS control listening on 127.0.0.1:%d" % TTS_PORT)
    while True:
        conn, _ = srv.accept()
        threading.Thread(target=tts_worker, args=(conn,), daemon=True).start()


# ---------------- STT listener ----------------

def stt_listener():
    # faster-whisper does both segmentation-quality transcription and (via its
    # own VAD) cleanup. Vosk is no longer in the audio path.
    whisper_model = None
    whisper_name = os.environ.get("WHISPER_MODEL", "base.en")
    try:
        from faster_whisper import WhisperModel
        whisper_model = WhisperModel(whisper_name, device="cpu", compute_type="int8")
        log("whisper '%s' loaded (cpu int8)" % whisper_name)
    except Exception as e:  # noqa: BLE001
        log("whisper unavailable (%r) — STT disabled" % e)
    log("listening for caller audio (vad threshold %.3f, hangover %dms)" % (VAD_THRESHOLD, VAD_HANGOVER_MS))
    ring = np.zeros(KEEP_SECONDS * SAMPLE_RATE, dtype=np.int16)
    ring_pos = 0
    chunks_seen = 0
    # utterance accumulation state
    utt_chunks = []
    utt_bytes = 0
    utt_speech_ms = 0.0
    silence_ms = 0.0
    in_speech = False
    recent_texts = []

    def flush_utterance():
        nonlocal utt_chunks, utt_bytes, utt_speech_ms, silence_ms, in_speech
        speech_ms = utt_speech_ms
        chunks = utt_chunks
        utt_chunks = []
        utt_bytes = 0
        utt_speech_ms = 0.0
        silence_ms = 0.0
        in_speech = False
        if whisper_model is None or speech_ms < VAD_MIN_SPEECH_MS:
            return
        try:
            t0 = time.time()
            # NB: caller audio is 8 kHz mu-law; whisper expects 16 kHz. Feeding it
            # 8k samples as-is makes everything pitch/speed-shift 2x ("call Nik"
            # becomes "I'm coming"), so upsample before transcribing.
            pcm8 = np.concatenate(chunks).astype(np.int16) if chunks else np.zeros(0, np.int16)
            pcm16 = np.repeat(pcm8, 2)
            pcm = pcm16.astype(np.float32) / 32768.0
            if pcm.size == 0:
                return
            prompt = recent_texts[-1][-160:] if recent_texts else None
            # vad_filter (silero) rejects real speech on 8 kHz phone audio —
            # the energy VAD above already gates silence, so transcribe raw.
            segments, _info = whisper_model.transcribe(pcm, language="en", beam_size=1,
                                                       vad_filter=False, initial_prompt=prompt)
            text = " ".join(s.text for s in segments).strip()
            log("whisper %.2fs (%.0fms speech): %s" % (time.time() - t0, speech_ms, text[:100]))
            if text:
                recent_texts.append(text)
                if len(recent_texts) > 6:
                    del recent_texts[:len(recent_texts) - 6]
                with open(UTTERANCES, "a") as f:
                    f.write("%d %s\n" % (int(time.time() * 1000), text))
                log("heard: %s" % text)
        except Exception as e:  # noqa: BLE001
            log("whisper error: %r" % e)

    while True:
        try:
            sock = connect_audio()
            log("STT connected to bridge audio socket")
            while True:
                data = sock.recv(65536)
                if not data:
                    log("STT: bridge closed connection")
                    break
                chunks_seen += 1
                if chunks_seen % 500 == 0:
                    log("STT heartbeat: %d chunks received" % chunks_seen)
                pcm = decode_mulaw(np.frombuffer(data, dtype=np.uint8))
                if pcm.size == 0:
                    continue
                # ring buffer of recent audio (for hear.sh / debugging)
                n = pcm.size
                if n >= ring.size:
                    ring[:] = pcm[-ring.size:]
                    ring_pos = 0
                else:
                    end = ring_pos + n
                    if end <= ring.size:
                        ring[ring_pos:end] = pcm
                    else:
                        first = ring.size - ring_pos
                        ring[ring_pos:] = pcm[:first]
                        ring[:end - ring.size] = pcm[first:]
                    ring_pos = end % ring.size
                # --- our VAD ---
                # NB: pcm is int16 — normalize to [-1,1] before comparing to the
                # threshold, or every chunk (silence included) trips VAD and no
                # utterance ever flushes.
                rms = float(np.sqrt(np.mean(pcm.astype(np.float32) ** 2))) / 32768.0 if pcm.size else 0.0
                chunk_ms = pcm.size / SAMPLE_RATE * 1000.0
                if rms >= VAD_THRESHOLD:
                    in_speech = True
                    silence_ms = 0.0
                    utt_speech_ms += chunk_ms
                    utt_chunks.append(pcm)
                    utt_bytes += pcm.size
                    while utt_bytes > VAD_MAX_UTT_BYTES and len(utt_chunks) > 1:
                        utt_bytes -= utt_chunks.pop(0).size
                elif in_speech:
                    # keep a little trailing silence for whisper context, then end
                    silence_ms += chunk_ms
                    if len(utt_chunks) < 8:
                        utt_chunks.append(pcm)
                        utt_bytes += pcm.size
                    if silence_ms >= VAD_HANGOVER_MS:
                        flush_utterance()
        except OSError as e:
            log("STT stream dropped (%s), reconnecting in 2s" % e)
            time.sleep(2)
        except Exception as e:  # noqa: BLE001
            import traceback
            log("STT thread error (%r) — continuing:\n%s" % (e, traceback.format_exc()))
            time.sleep(1)


_MU_DECODE = np.zeros(256, dtype=np.int64)


def _build_decode():
    for code in range(256):
        u = (~code) & 0xFF
        t = (((u & 0x0F) << 3) + 0x84) << ((u & 0x70) >> 4)
        _MU_DECODE[code] = (0x84 - t) if (u & 0x80) else (t - 0x84)


_build_decode()


def decode_mulaw(mu: np.ndarray) -> np.ndarray:
    return _MU_DECODE[mu.astype(np.int64)].astype(np.int16)


# ---------------- boot ----------------

if __name__ == "__main__":
    threading.Thread(target=tts_synth_loop, daemon=True).start()
    threading.Thread(target=tts_server, daemon=True).start()
    stt_listener()