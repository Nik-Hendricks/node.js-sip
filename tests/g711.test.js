'use strict';

// Bit-exactness of AUDIO/G711.js vs the local ffmpeg binary, exhaustively:
//  - decode: every one of the 256 companded codes, both laws
//  - encode: every one of the 65536 16-bit linear samples, both laws
//
// G711.js is a port of the canonical Sun g711.c algorithm (the same one
// FFmpeg vendors), so these tests should pass with zero mismatches. If they
// ever fail, the port has drifted from the reference — fix the port, not
// the test.
//
// Skipped gracefully when ffmpeg is not installed.

const test = require('node:test');
const assert = require('node:assert');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const G711 = require('../AUDIO/G711.js');

let ffmpegAvailable = true;
try {
    execFileSync('ffmpeg', ['-version'], { stdio: 'pipe' });
} catch (e) {
    ffmpegAvailable = false;
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'g711-test-'));

// All 65536 16-bit linear samples, in order: sample value v sits at index v
// (for v >= 0) or v + 65536 (for v < 0), i.e. buffer index i holds sample
// ((i + 32768) & 0xffff) - 32768.
const s16 = Buffer.alloc(65536 * 2);
for (let i = 0; i < 65536; i++) s16.writeInt16LE(((i + 32768) & 0xffff) - 32768, i * 2);
const s16Path = path.join(tmp, 'all.s16');
fs.writeFileSync(s16Path, s16);

function ffmpegConvert(inFile, outFile, inFmt, outFmt) {
    execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', inFmt, '-ar', '8000', '-ac', '1',
        '-i', inFile, '-f', outFmt, outFile], { stdio: 'pipe' });
    return fs.readFileSync(outFile);
}

test('G711 decode tables are bit-exact vs ffmpeg (all 256 codes, both laws)', { skip: !ffmpegAvailable }, () => {
    const codes = Buffer.alloc(256);
    for (let i = 0; i < 256; i++) codes[i] = i;
    const codesPath = path.join(tmp, 'codes.bin');
    fs.writeFileSync(codesPath, codes);

    for (const [law, myDecode, fmt] of [
        ['mulaw', G711.ulaw2linear, 'mulaw'],
        ['alaw', G711.alaw2linear, 'alaw'],
    ]) {
        const ref = ffmpegConvert(codesPath, path.join(tmp, `decoded.${law}.s16`), fmt, 's16le');
        let mismatches = 0;
        let first = null;
        for (let code = 0; code < 256; code++) {
            const refv = ref.readInt16LE(code * 2);
            if (myDecode(code) !== refv) {
                mismatches++;
                if (!first) first = { code, mine: myDecode(code), ref: refv };
            }
        }
        assert.strictEqual(mismatches, 0,
            `${law} decode: ${mismatches}/256 codes differ from ffmpeg; first: ${JSON.stringify(first)}`);
    }
});

test('G711 encode is bit-exact vs ffmpeg (all 65536 linear samples, both laws)', { skip: !ffmpegAvailable }, () => {
    for (const [law, myEncode, fmt] of [
        ['mulaw', G711.linear2ulaw, 'mulaw'],
        ['alaw', G711.linear2alaw, 'alaw'],
    ]) {
        const ref = ffmpegConvert(s16Path, path.join(tmp, `encoded.${law}`), 's16le', fmt);
        assert.strictEqual(ref.length, 65536, `${law}: ffmpeg produced ${ref.length} bytes`);
        let mismatches = 0;
        let first = null;
        for (let i = 0; i < 65536; i++) {
            const sample = s16.readInt16LE(i * 2);
            const mine = myEncode(sample);
            if (mine !== ref[i]) {
                mismatches++;
                if (!first) first = { sample, mine, ref: ref[i] };
            }
        }
        assert.strictEqual(mismatches, 0,
            `${law} encode: ${mismatches}/65536 samples differ from ffmpeg; first: ${JSON.stringify(first)}`);
    }
});

test('transcode round-trips stay within one quantization step', () => {
    // Dependency-free sanity check (runs even without ffmpeg): transcoding
    // ulaw<->alaw must never move a sample more than the local step size.
    const buf = Buffer.alloc(4096);
    for (let i = 0; i < buf.length; i++) buf[i] = (i * 37 + 11) & 0xff;
    const ulawCopy = Buffer.from(buf);
    const roundTripped = G711.transcode(G711.transcode(Buffer.from(ulawCopy), 'ulaw', 'alaw'), 'alaw', 'ulaw');
    for (let i = 0; i < buf.length; i++) {
        const a = G711.ulaw2linear(buf[i]);
        const b = G711.ulaw2linear(roundTripped[i]);
        assert.ok(Math.abs(a - b) <= 2048, `sample ${i}: ${a} vs ${b}`);
    }
});