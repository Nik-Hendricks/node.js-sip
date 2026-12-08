#!/usr/bin/env node
'use strict';

// talk_bridge.js — connect your microphone/speaker to a live call.
//
// Talks to the bridge audio socket (examples/live_agent_bridge.js, TCP, raw
// 8 kHz mu-law duplex) and shlechs audio through ffmpeg + ALSA:
//
//   mic  -> arecord s16le 8k -> ffmpeg (s16le->mulaw) -> TCP socket -> RTP -> callee
//   callee -> RTP -> TCP socket -> ffmpeg (mulaw->s16le) -> aplay -> speaker
//
// Usage:
//   node examples/talk_bridge.js [--tx-only|--rx-only]
//   PHONE_AUDIO_HOST=127.0.0.1 PHONE_AUDIO_PORT=8100 node examples/talk_bridge.js
//
// Then, on the agent side, put the call into live mode and drive the IVR:
//   phone_audio_mode {"mode":"live"}  (or via MCP: mcp__phone__phone_audio_mode)

const { spawn } = require('child_process');
const net = require('net');

const args = process.argv.slice(2);
const txOnly = args.includes('--tx-only');
const rxOnly = args.includes('--rx-only');
const host = process.env.PHONE_AUDIO_HOST || '127.0.0.1';
const port = Number(process.env.PHONE_AUDIO_PORT || 8100);

function fail(msg) {
    console.error('talk_bridge:', msg);
    process.exit(1);
}

const sock = net.connect(port, host, () => {
    console.error(`talk_bridge: connected to ${host}:${port} (8 kHz mu-law duplex)`);
    sock.setNoDelay(true);

    // RX: socket -> ffmpeg (mulaw -> s16le) -> aplay
    if (!txOnly) {
        const ffmpeg = spawn('ffmpeg', [
            '-hide_banner', '-loglevel', 'error',
            '-f', 'mulaw', '-ar', '8000', '-ac', '1', '-i', 'pipe:0',
            '-f', 's16le', 'pipe:1',
        ], { stdio: ['pipe', 'pipe', 'inherit'] });
        const aplay = spawn('aplay', ['-q', '-f', 'S16_LE', '-r', '8000', '-c', '1', '-t', 'raw', '-'], { stdio: ['pipe', 'inherit', 'inherit'] });
        ffmpeg.stdout.pipe(aplay.stdin);
        sock.on('data', (chunk) => { if (!ffmpeg.stdin.write(chunk)) ffmpeg.stdin.once('drain', () => {}); });
        const cleanup = () => { try { aplay.kill(); ffmpeg.kill(); } catch (e) {} };
        process.on('exit', cleanup);
    }

    // TX: arecord (s16le 8k) -> ffmpeg (s16le -> mulaw) -> socket
    if (!rxOnly) {
        const arecord = spawn('arecord', [
            '-q', '-f', 'S16_LE', '-r', '8000', '-c', '1', '-t', 'raw', '-',
        ], { stdio: ['ignore', 'pipe', 'inherit'] });
        const ffmpeg = spawn('ffmpeg', [
            '-hide_banner', '-loglevel', 'error',
            '-f', 's16le', '-ar', '8000', '-ac', '1', '-i', 'pipe:0',
            '-f', 'mulaw', 'pipe:1',
        ], { stdio: ['pipe', 'pipe', 'inherit'] });
        arecord.stdout.pipe(ffmpeg.stdin);
        ffmpeg.stdout.on('data', (chunk) => {
            // Backpressure: if the socket buffer fills, stop reading ffmpeg.
            if (!sock.write(chunk)) ffmpeg.stdout.pause();
        });
        sock.on('drain', () => {
            for (const s of [ffmpeg.stdout]) if (s.isPaused && s.isPaused()) s.resume();
        });
        arecord.on('exit', (code) => { if (code !== 0) console.error('talk_bridge: arecord exited', code); });
    }
});

sock.on('error', (err) => fail('socket error: ' + err.message + ' (is the bridge running with PHONE_AUDIO_PORT=' + port + '?)'));
sock.on('close', () => { console.error('talk_bridge: connection closed'); process.exit(0); });
process.on('SIGINT', () => { sock.end(); process.exit(0); });