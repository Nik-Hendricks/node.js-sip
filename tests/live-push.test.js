'use strict';

// Live-audio tests for RTP/Session push mode:
//   - pushUlaw() frames must reach a loopback session and decode to PCM
//   - PCMA-only negotiation must be transcoded in pure JS and still decode

const test = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const Session = require('../RTP/Session.js');
const G711 = require('../AUDIO/G711.js');

// The starved-queue test asserts pure silence; comfort noise is disabled there
// so the documented silence behavior is what gets verified.
process.env.LIVE_COMFORT_NOISE = '0';

function freeUdpPort() {
    return new Promise((resolve, reject) => {
        const s = dgram.createSocket('udp4');
        s.once('error', reject);
        s.bind(0, '127.0.0.1', () => {
            const { port } = s.address();
            s.close(() => resolve(port));
        });
    });
}

function sdpFor(ip, port, audioPt) {
    // audioPt: 0 = PCMU, 8 = PCMA
    return [
        'v=0',
        'o=test 0 1 IN IP4 ' + ip,
        's=test',
        'c=IN IP4 ' + ip,
        't=0 0',
        'm=audio ' + port + ' RTP/AVP ' + audioPt + ' 101',
        'a=rtpmap:' + audioPt + ' ' + (audioPt === 8 ? 'PCMA' : 'PCMU') + '/8000',
        'a=rtpmap:101 telephone-event/8000',
    ].join('\r\n') + '\r\n';
}

// 440 Hz tone as raw 8 kHz mu-law, chunked like the wire (160 bytes / 20 ms).
function toneUlaw(totalBytes) {
    const out = Buffer.alloc(totalBytes);
    for (let i = 0; i < totalBytes; i++) {
        const t = i / 8000;
        const sample = Math.round(Math.sin(2 * Math.PI * 440 * t) * 16000);
        out[i] = G711.linear2ulaw(sample);
    }
    return out;
}

function pcmEnergy(pcm) {
    let sum = 0;
    for (let i = 0; i + 1 < pcm.length; i += 2) {
        const v = pcm.readInt16LE(i);
        sum += v * v;
    }
    return sum;
}

function collectAudio(session, collected) {
    session.audioInput((evt) => {
        collected.push(evt);
    });
}

function startSession(props) {
    return new Promise((resolve, reject) => {
        const session = new Session(Object.assign({
            callback: (evt) => {
                if (evt && evt.type === 'SESSION_ERROR') reject(evt.error);
                if (evt && evt.type === 'SESSION_STARTED') resolve(session);
            },
        }, props));
        session.start();
        setTimeout(() => resolve(session), 150); // fallback: SESSION_STARTED ordering
    });
}

async function withSessions(audioPt, run) {
    const portA = await freeUdpPort();
    const portB = await freeUdpPort();
    // A pushes; B receives. Each session's "remote SDP" points at the other.
    const A = await startSession({
        call_id: 'live-a',
        sdp: sdpFor('127.0.0.1', portB, audioPt),
        listen_sdp: sdpFor('127.0.0.1', portA, audioPt),
        audio_source: 'live',
        listen_bind_ip: '127.0.0.1',
    });
    const collected = [];
    const B = await startSession({
        call_id: 'live-b',
        sdp: sdpFor('127.0.0.1', portA, audioPt),
        listen_sdp: sdpFor('127.0.0.1', portB, audioPt),
        audio_source: 'live',
        listen_bind_ip: '127.0.0.1',
    });
    collectAudio(B, collected);
    try {
        await run(A, B, collected);
    } finally {
        A.stop();
        B.stop();
    }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('live push: pushUlaw() frames reach a loopback session as decoded PCM', async () => {
    await withSessions(0, async (A, B, collected) => {
        const started = A.startLivePush();
        assert.strictEqual(started.type, 'SESSION_LIVE_STARTED');
        // ~1 second of tone, pushed in 20 ms frames.
        const tone = toneUlaw(8000);
        for (let off = 0; off < tone.length; off += 160) {
            A.pushUlaw(tone.slice(off, off + 160));
        }
        await sleep(1400);
        assert.ok(collected.length > 20, 'expected inbound audio frames, got ' + collected.length);
        const energy = collected.reduce((acc, evt) => acc + pcmEnergy(evt.pcm), 0);
        assert.ok(energy > 0, 'expected non-silent decoded PCM');
        assert.ok(collected.every((evt) => evt.codec === 'ulaw'));
    });
});

test('live push: PCMA-only negotiation transcodes pushed uLaw and decodes back', async () => {
    await withSessions(8, async (A, B, collected) => {
        const started = A.startLivePush();
        assert.strictEqual(started.type, 'SESSION_LIVE_STARTED');
        assert.strictEqual(started.codec, 'PCMA');
        const tone = toneUlaw(8000);
        A.pushUlaw(tone);
        await sleep(1400);
        assert.ok(collected.length > 20, 'expected inbound audio frames, got ' + collected.length);
        assert.ok(collected.every((evt) => evt.codec === 'alaw'));
        const energy = collected.reduce((acc, evt) => acc + pcmEnergy(evt.pcm), 0);
        assert.ok(energy > 0, 'expected non-silent decoded PCM');
    });
});

test('live push: starved queue emits silence instead of stalling', async () => {
    await withSessions(0, async (A, B, collected) => {
        A.startLivePush();
        await sleep(300);
        assert.ok(collected.length >= 10, 'expected silence frames while starved, got ' + collected.length);
        const energy = collected.reduce((acc, evt) => acc + pcmEnergy(evt.pcm), 0);
        assert.ok(energy === 0, 'expected pure silence while starved');
    });
});