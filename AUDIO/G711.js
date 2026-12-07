'use strict';

// Pure-JS G.711 codec (ITU-T G.711): mu-law (PCMU, RTP payload 0) and
// A-law (PCMA, RTP payload 8), 8 kHz mono, 1 byte per sample.
//
// This is a faithful port of the canonical public-domain C implementation
// "g711.c by SUN microsystems (unrestricted use)" — the same algorithm
// FFmpeg vendors in libavcodec/pcm_tablegen.h. Keeping it in-tree means:
//
//   - zero runtime dependencies (no npm packages, no native/node-gyp builds)
//   - bit-exact compatibility with ffmpeg's pcm_mulaw / pcm_alaw codecs for
//     EVERY possible input, enforced exhaustively by tests/g711.test.js
//     (which runs as part of `npm test` and compares against the local
//     ffmpeg binary).
//
// Why own it instead of depending on something: G.711 is the one codec small
// enough that "write our own" is obviously right — it is table-driven by
// definition (two 256-entry decode tables + bit twiddling). The encode side
// is a 16384-entry lookup table built once at load time with FFmpeg's exact
// build_xlaw_table algorithm, including its 14-bit input downshift
// ((sample + 32768) >> 2), which is what makes our encoder bit-exact vs
// ffmpeg rather than merely G.711-conformant.

// ---------- decode (Sun g711.c algorithms, verbatim) ----------

const SIGN_BIT = 0x80;      // sign bit of the companded byte
const QUANT_MASK = 0x0f;    // mantissa field
const SEG_SHIFT = 4;        // segment field shift
const SEG_MASK = 0x70;      // segment field mask
const BIAS = 0x84;          // 132: linear-code bias

function ulaw2linearC(u_val) {
    u_val = ~u_val & 0xff; // complement to obtain the normal mu-law value
    const t = (((u_val & QUANT_MASK) << 3) + BIAS) << ((u_val & SEG_MASK) >> SEG_SHIFT);
    return (u_val & SIGN_BIT) ? (BIAS - t) : (t - BIAS);
}

function alaw2linearC(a_val) {
    a_val ^= 0x55; // de-interleave the odd/even bits
    let t = a_val & QUANT_MASK;
    const seg = (a_val & SEG_MASK) >> SEG_SHIFT;
    if (seg) t = (t + t + 1 + 32) << (seg + 2);
    else t = (t + t + 1) << 3;
    return (a_val & SIGN_BIT) ? t : -t;
}

// FFmpeg's build_xlaw_table() (libavcodec/pcm_tablegen.h), verbatim.
// Builds a 16384-entry table mapping a 14-bit index (sample value centered
// at 8192) to the wire code whose decode value is nearest. `mask` is the
// law's "silence" code with the sign convention baked in: 0xff for mu-law,
// 0xd5 for A-law.
function buildXlawTable(xlaw2linear, mask) {
    const table = new Uint8Array(16384);
    let j = 1;
    table[8192] = mask;
    for (let i = 0; i < 127; i++) {
        const v1 = xlaw2linear(i ^ mask);
        const v2 = xlaw2linear((i + 1) ^ mask);
        const v = (v1 + v2 + 4) >> 3;
        for (; j < v; j++) {
            table[8192 - j] = i ^ (mask ^ 0x80);
            table[8192 + j] = i ^ mask;
        }
    }
    for (; j < 8192; j++) {
        table[8192 - j] = 127 ^ (mask ^ 0x80);
        table[8192 + j] = 127 ^ mask;
    }
    table[0] = table[1];
    return table;
}

// ---------- public codec objects ----------

const MU_DECODE = new Int16Array(256);
const ALAW_DECODE = new Int16Array(256);
for (let code = 0; code < 256; code++) {
    MU_DECODE[code] = ulaw2linearC(code);
    ALAW_DECODE[code] = alaw2linearC(code);
}

const MU_ENCODE = buildXlawTable(ulaw2linearC, 0xff);
const ALAW_ENCODE = buildXlawTable(alaw2linearC, 0xd5);

function ulaw2linear(u) {
    return MU_DECODE[u & 0xff];
}

function alaw2linear(a) {
    return ALAW_DECODE[a & 0xff];
}

// FFmpeg's encoder entry point: libavcodec/pcm.c does
//     *dst++ = linear_to_ulaw[(v + 32768) >> 2];
// i.e. the quantizer sees a 14-bit value. Reproduce that exactly.
function linear2ulaw(sample) {
    let s = sample | 0;
    if (s < -32768) s = -32768;
    else if (s > 32767) s = 32767;
    return MU_ENCODE[(s + 32768) >> 2];
}

function linear2alaw(sample) {
    let s = sample | 0;
    if (s < -32768) s = -32768;
    else if (s > 32767) s = 32767;
    return ALAW_ENCODE[(s + 32768) >> 2];
}

// ---------- transcoding ----------

function transcode(buf, from, to) {
    if (from === to) return buf;
    if (from === 'ulaw' && to === 'alaw') {
        for (let i = 0; i < buf.length; i++) {
            buf[i] = linear2alaw(ulaw2linear(buf[i]));
        }
        return buf;
    }
    if (from === 'alaw' && to === 'ulaw') {
        for (let i = 0; i < buf.length; i++) {
            buf[i] = linear2ulaw(alaw2linear(buf[i]));
        }
        return buf;
    }
    throw new Error(`unsupported transcode: ${from} -> ${to}`);
}

module.exports = {
    ulaw2linear,
    linear2ulaw,
    alaw2linear,
    linear2alaw,
    transcode,
    MU_DECODE,
    ALAW_DECODE,
};