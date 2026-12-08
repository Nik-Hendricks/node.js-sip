// Phone-side audio: sends and receives G.711 uLaw RTP and decodes RFC 2833
// keypad presses.
//
// Outgoing audio is picked every 20 ms: a prompt if one is playing, otherwise
// the live source (the Discord mix), otherwise silence.
import dgram from "node:dgram";
import { EventEmitter } from "node:events";
import AUDIO from "../../AUDIO/index.js";

const { G711 } = AUDIO;

export const FRAME = 160; // samples in 20 ms at 8 kHz
const ULAW_SILENCE = 0xff;
const DTMF_KEYS = "0123456789*#";

export class RtpStream extends EventEmitter {
    constructor({ port, bindIp = "0.0.0.0" }) {
        super();
        this.port = port;
        this.bindIp = bindIp;
        this.remote = null;
        this.timer = null;
        this.prompt = null;
        this.source = null;
        this.socket = dgram.createSocket("udp4");
        this.socket.on("message", (msg, rinfo) => this.#onPacket(msg, rinfo));
        this.socket.on("error", (err) => console.error("RTP socket error:", err.message));
    }

    listen() {
        return new Promise((resolve) => this.socket.bind(this.port, this.bindIp, resolve));
    }

    // Start (or re-point) the stream at the media address in the caller's SDP.
    start(remoteSdp) {
        const ip = remoteSdp?.match(/c=IN IP4 (\S+)/)?.[1];
        const port = Number(remoteSdp?.match(/m=audio (\d+)/)?.[1]);
        if (!ip || !port) throw new Error("Caller SDP has no audio address");

        this.remote = { ip, port };
        this.latched = false;
        this.dtmfTypes = new Set([101]);
        for (const m of remoteSdp.matchAll(/a=rtpmap:(\d+) telephone-event\//gi)) this.dtmfTypes.add(Number(m[1]));

        if (!this.timer) {
            this.ssrc = (Math.random() * 0xffffffff) >>> 0;
            this.seq = (Math.random() * 0xffff) | 0;
            this.timestamp = (Math.random() * 0xffffffff) >>> 0;
            this.startedAt = performance.now();
            this.sent = 0;
            this.lastDtmfTs = null;
            // Windows timers are coarse, so tick often and send however many
            // 20 ms frames are due rather than trusting a 20 ms interval.
            this.timer = setInterval(() => this.#tick(), 5);
        }
    }

    stop() {
        clearInterval(this.timer);
        this.timer = null;
        this.remote = null;
        this.source = null;
        this.stopPrompt();
    }

    // Play uLaw audio to the caller. Resolves true when it finishes, false
    // when it is interrupted by another prompt or stopPrompt().
    play(ulaw) {
        this.stopPrompt();
        return new Promise((resolve) => {
            this.prompt = { buf: ulaw, offset: 0, resolve };
        });
    }

    stopPrompt() {
        const prompt = this.prompt;
        this.prompt = null;
        prompt?.resolve(false);
    }

    // fn() returns an Int16Array of FRAME samples, or null for silence.
    setSource(fn) {
        this.source = fn;
    }

    #tick() {
        const due = Math.floor((performance.now() - this.startedAt) / 20);
        if (due - this.sent > 10) this.sent = due - 1; // after a stall, skip ahead instead of bursting
        while (this.sent < due && this.remote) {
            this.#sendFrame();
            this.sent++;
        }
    }

    #sendFrame() {
        const packet = Buffer.alloc(12 + FRAME, ULAW_SILENCE);
        packet[0] = 0x80;
        packet[1] = this.sent === 0 ? 0x80 : 0x00; // payload type 0 (PCMU), marker on first packet
        packet.writeUInt16BE(this.seq, 2);
        packet.writeUInt32BE(this.timestamp >>> 0, 4);
        packet.writeUInt32BE(this.ssrc, 8);
        this.seq = (this.seq + 1) & 0xffff;
        this.timestamp = (this.timestamp + FRAME) >>> 0;

        const payload = packet.subarray(12);
        if (this.prompt) {
            const p = this.prompt;
            p.buf.copy(payload, 0, p.offset, p.offset + FRAME);
            p.offset += FRAME;
            if (p.offset >= p.buf.length) {
                this.prompt = null;
                p.resolve(true);
            }
        } else if (this.source) {
            const pcm = this.source();
            if (pcm) for (let i = 0; i < FRAME; i++) payload[i] = G711.linear2ulaw(pcm[i]);
        }

        this.socket.send(packet, this.remote.port, this.remote.ip);
    }

    #onPacket(msg, rinfo) {
        if (!this.remote || msg.length < 12) return;

        // Symmetric RTP: answer to wherever the caller's audio really comes
        // from, which matters when either side is behind NAT.
        if (!this.latched) {
            this.remote = { ip: rinfo.address, port: rinfo.port };
            this.latched = true;
        }

        let offset = 12 + (msg[0] & 0x0f) * 4;
        if (msg[0] & 0x10) offset += 4 + msg.readUInt16BE(offset + 2) * 4;
        let end = msg.length;
        if (msg[0] & 0x20) end -= msg[msg.length - 1];
        const payload = msg.subarray(offset, end);
        const pt = msg[1] & 0x7f;

        if (pt === 0) {
            const pcm = new Int16Array(payload.length);
            for (let i = 0; i < payload.length; i++) pcm[i] = G711.ulaw2linear(payload[i]);
            this.emit("audio", pcm);
        } else if (this.dtmfTypes.has(pt) && payload.length >= 4) {
            // Act on the "end" packet; it is repeated, so de-duplicate by timestamp.
            const timestamp = msg.readUInt32BE(4);
            if (payload[1] & 0x80 && timestamp !== this.lastDtmfTs) {
                this.lastDtmfTs = timestamp;
                const key = DTMF_KEYS[payload[0]];
                if (key) this.emit("dtmf", key);
            }
        }
    }
}
