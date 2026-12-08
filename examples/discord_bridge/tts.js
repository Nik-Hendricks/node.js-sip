// Text-to-speech for IVR prompts, using the speech engine the OS already has:
//   Windows  built-in System.Speech
//   macOS    say
//   Linux    espeak-ng or espeak
// Returns 8 kHz G.711 uLaw audio, ready to send to the phone.
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import AUDIO from "../../AUDIO/index.js";

const { G711 } = AUDIO;
const RATE = 8000;

// Windows: text and output path go in environment variables so names with
// quotes or other special characters never reach the PowerShell parser.
const WINDOWS_SCRIPT = [
    "Add-Type -AssemblyName System.Speech",
    "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
    "$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(8000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)",
    "$s.SetOutputToWaveFile($env:TTS_OUT, $f)",
    "$s.Speak($env:TTS_TEXT)",
    "$s.Dispose()",
].join("; ");

const cache = new Map();
let counter = 0;

export function speak(text) {
    if (!cache.has(text)) {
        const audio = synthesize(text);
        audio.catch(() => cache.delete(text));
        cache.set(text, audio);
    }
    return cache.get(text);
}

function run(command, args, env) {
    return new Promise((resolve, reject) => {
        execFile(command, args, { env: { ...process.env, ...env }, windowsHide: true }, (err) => (err ? reject(err) : resolve()));
    });
}

async function writeSpeech(text, file) {
    if (process.platform === "win32") {
        return run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_SCRIPT], { TTS_TEXT: text, TTS_OUT: file });
    }
    if (process.platform === "darwin") {
        return run("say", ["-o", file, "--file-format=WAVE", `--data-format=LEI16@${RATE}`, text]);
    }
    try {
        await run("espeak-ng", ["-w", file, text]);
    } catch (err) {
        if (err.code !== "ENOENT") throw err;
        await run("espeak", ["-w", file, text]).catch((e) => {
            if (e.code === "ENOENT") throw new Error("Text-to-speech needs espeak-ng or espeak installed");
            throw e;
        });
    }
}

async function synthesize(text) {
    const file = path.join(os.tmpdir(), `sip-tts-${process.pid}-${counter++}.wav`);
    await writeSpeech(text, file);
    const wav = await fs.readFile(file);
    await fs.unlink(file).catch(() => {});

    const pcm = toMono8k(parseWav(wav));
    const ulaw = Buffer.alloc(pcm.length);
    for (let i = 0; i < pcm.length; i++) ulaw[i] = G711.linear2ulaw(pcm[i]);
    return ulaw;
}

// Read a 16-bit PCM WAV file: sample rate, channel count and samples.
function parseWav(buf) {
    let format = null;
    let offset = 12;
    while (offset + 8 <= buf.length) {
        const id = buf.toString("ascii", offset, offset + 4);
        let size = buf.readUInt32LE(offset + 4);
        const body = offset + 8;
        if (id === "fmt ") {
            format = { channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
        } else if (id === "data") {
            if (!format || format.bits !== 16) throw new Error("Speech engine did not produce 16-bit PCM WAV");
            // Some engines write the size as 0 or 0xFFFFFFFF when streaming.
            if (size === 0 || body + size > buf.length) size = buf.length - body;
            const samples = new Int16Array(size >> 1);
            for (let i = 0; i < samples.length; i++) samples[i] = buf.readInt16LE(body + i * 2);
            return { ...format, samples };
        }
        offset = body + size + (size & 1);
    }
    throw new Error("Speech engine produced an unreadable WAV file");
}

// Mix down to mono and resample to 8 kHz (linear interpolation).
function toMono8k({ rate, channels, samples }) {
    const frames = Math.floor(samples.length / channels);
    const mono = new Float32Array(frames);
    for (let i = 0; i < frames; i++) {
        let sum = 0;
        for (let c = 0; c < channels; c++) sum += samples[i * channels + c];
        mono[i] = sum / channels;
    }
    if (rate === RATE) return Int16Array.from(mono, Math.round);

    const out = new Int16Array(Math.floor((frames * RATE) / rate));
    const step = rate / RATE;
    for (let i = 0; i < out.length; i++) {
        const pos = i * step;
        const j = Math.floor(pos);
        const next = mono[Math.min(j + 1, frames - 1)];
        out[i] = Math.round(mono[j] + (next - mono[j]) * (pos - j));
    }
    return out;
}
