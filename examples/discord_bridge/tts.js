// Text-to-speech for IVR prompts and voice-channel announcements.
// Backends, best first:
//   edge-tts (neural, needs network)  TTS_ENGINE=edge | auto
//   espeak-ng / espeak (offline robot) TTS_ENGINE=espeak
//   Windows System.Speech / macOS say are used on those platforms.
// TTS_VOICE picks the voice, e.g. en-US-AndrewNeural (male, warm),
// en-US-AvaNeural (female, friendly), en-US-GuyNeural, en-US-AriaNeural.
// Returns 8 kHz G.711 uLaw audio for the phone; speak48k() for Discord.
import { execFile, spawnSync } from "node:child_process";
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
const cache48 = new Map();
let counter = 0;

// TTS backend selection
const ENGINE = (process.env.TTS_ENGINE || "auto").toLowerCase();
const VOICE = process.env.TTS_VOICE || "en-US-AndrewNeural";
let edgeAvailable = null;
function haveEdge() {
    if (edgeAvailable === null) {
        try {
            edgeAvailable = spawnSync("edge-tts", ["--version"], { windowsHide: true }).status === 0;
        } catch {
            edgeAvailable = false;
        }
        console.log(`TTS: engine=${ENGINE === "auto" ? (edgeAvailable ? "edge-tts (neural)" : "espeak-ng") : ENGINE}, voice=${VOICE}`);
    }
    return edgeAvailable;
}

// 8 kHz G.711 uLaw for the phone line.
export function speak(text) {
    if (!cache.has(text)) {
        const audio = synthesize8k(text).then(toUlaw);
        audio.catch(() => cache.delete(text));
        cache.set(text, audio);
    }
    return cache.get(text);
}

// 48 kHz stereo s16le Buffer for Discord voice playback.
export function speak48k(text) {
    if (!cache48.has(text)) {
        const audio = synthesize8k(text).then(to48kStereo);
        audio.catch(() => cache48.delete(text));
        cache48.set(text, audio);
    }
    return cache48.get(text);
}

function toUlaw(pcm8k) {
    const ulaw = Buffer.alloc(pcm8k.length);
    for (let i = 0; i < pcm8k.length; i++) ulaw[i] = G711.linear2ulaw(pcm8k[i]);
    return ulaw;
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
    // Linux: prefer neural edge-tts voices when available/enabled.
    if (ENGINE !== "espeak" && (ENGINE === "edge" || ENGINE === "auto") && haveEdge()) {
        try {
            return await writeSpeechEdge(text, file);
        } catch (err) {
            console.warn(`edge-tts failed (${err.message.slice(0, 120)}); falling back to espeak-ng`);
        }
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

// Neural speech via Microsoft's edge-tts: synthesize to mp3, then decode to
// 16-bit PCM WAV (24 kHz mono) that parseWav() can read like any other WAV.
async function writeSpeechEdge(text, file) {
    const mp3 = `${file}.mp3`;
    await run("edge-tts", ["--voice", VOICE, "--text", text, "--write-media", mp3]);
    await run("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-i", mp3, "-ar", "24000", "-ac", "1", "-c:a", "pcm_s16le", file]);
    await fs.unlink(mp3).catch(() => {});
}

// Synthesize text and return it as 8 kHz mono Int16 samples.
async function synthesize8k(text) {
    const file = path.join(os.tmpdir(), `sip-tts-${process.pid}-${counter++}.wav`);
    await writeSpeech(text, file);
    const wav = await fs.readFile(file);
    await fs.unlink(file).catch(() => {});
    return toMono8k(parseWav(wav));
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

// 8 kHz mono -> 48 kHz stereo s16le Buffer (linear interpolation, duplicated
// channels) for the Discord voice player.
function to48kStereo(pcm8k) {
    const out = new Int16Array((pcm8k.length * 48000) / RATE);
    const step = 8000 / 48000;
    for (let i = 0; i < out.length; i++) {
        const pos = i * step;
        const j = Math.floor(pos);
        const next = pcm8k[Math.min(j + 1, pcm8k.length - 1)];
        const v = Math.round(pcm8k[j] + (next - pcm8k[j]) * (pos - j));
        out[i * 2] = v;
        out[i * 2 + 1] = v;
    }
    return Buffer.from(out.buffer, out.byteOffset, out.byteLength);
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
