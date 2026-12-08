const fs = require('fs');
const path = require('path');
const dgram = require('dgram');
const { spawn } = require('child_process');
const Parser = require('../SDP').Parser;
const G711 = require('../AUDIO/G711.js');

class Session{
    constructor(props){
        this.call_id = props.call_id;
        this.sdp = props.sdp;
        // audio_source: 'live' = outbound frames come from pushUlaw(), not a file.
        this.audio_source = props.audio_source || null;
        this.audio_file = props.audio_file || path.join(__dirname, '..', 'sounds', 'test.mp3');
        this.loop = (props.loop === undefined) ? true : (props.loop !== false && props.loop !== 0 && props.loop !== 'false');
        this.listen_sdp = props.listen_sdp;
        this.callback = props.callback;
        this.listen_ip = null;
        this.listen_port = null;
        if (this.listen_sdp) {
            const portMatch = this.listen_sdp.match(/m=audio (\d+) RTP/);
            const ipMatch = this.listen_sdp.match(/c=IN IP4 (\d+\.\d+\.\d+\.\d+)/);
            this.listen_port = portMatch ? parseInt(portMatch[1], 10) : null;
            this.listen_ip = ipMatch ? ipMatch[1] : null;
        }
        this.rtp_socket = null;
        this.outbound_socket = null;
        this.outbound_interval = null;
        this.rtcp_timer = null;
        this.outbound_ssrc = (Math.random() * 0xffffffff) >>> 0;
        this.outbound_seq = 0;
        this.outbound_timestamp = 0;
        this.outbound_packet_count = 0;
        this.outbound_octet_count = 0;
        this.outbound_send_count = 0;
        this.outbound_rtcp_port = null;
        this.outbound_offset = 0;
        this.outbound_source = null;
        this.received_packets = 0;
        this.received_bytes = 0;
        this.received_payload_types = new Map();
        this.last_packet_at = null;
        this.on_packet = null;
        this._last_dtmf_end = null;
        this.telephone_event_payload_types = new Set();
        this.dtmf_events = [];
        this.on_dtmf = null;
        // Live-audio plumbing:
        //   on_audio: callback for decoded inbound G.711 voice ({pcm: s16le 8k mono})
        //   _inbound_audio_pts: payload types seen in any remote SDP -> 'ulaw'|'alaw'
        //   _live_out: live outbound push state (see startLivePush/pushUlaw)
        this.on_audio = null;
        this._inbound_audio_pts = new Map();
        this._audio_sdp_cache = null;
        this._live_out = null;
        this._live_pending = Buffer.alloc(0);
        this._live_warned = false;
        this.listen_bind_ip = props.listen_bind_ip || require('../utils').getLocalIpAddress();
        if (typeof props.dtmf_callback === 'function') {
            this.on_dtmf = props.dtmf_callback;
        }
        this._parseTelephoneEventTypes(this.listen_sdp);
    }

    start(){
        this._killOutboundSync();


        this.rtp_socket = require('dgram').createSocket('udp4');
        this.rtp_socket.on('error', (err) => {
            console.error('RTP receive socket error:', err && err.message ? err.message : err);
        });
        this.rtp_socket.on('message', (msg, rinfo) => {
            this.received_packets++;
            this.received_bytes += msg.length;
            this.last_packet_at = Date.now();
            if (typeof this.on_packet === 'function') {
                try { this.on_packet({type:'RTP_PACKET', size: msg.length, from: rinfo.address, port: rinfo.port, time: this.last_packet_at}); } catch(e) {}
            }
            this._handleRtpPacket(msg, rinfo);
        });

        const finishStart = () => {
            if (this.callback) this.callback({type: 'SESSION_STARTED'});
        };

        // Bind the listener first, then start outbound: the raw outbound stream
        // sends from this same socket, so our RTP source port equals the
        // advertised listen port.
        if (this.listen_ip && this.listen_port) {
            this.rtp_socket.bind(this.listen_port, this.listen_bind_ip, () => {
                if (this.audio_source !== 'live') this._spawnOutbound();
                finishStart();
            });
        } else {
            if (this.audio_source !== 'live') this._spawnOutbound();
            finishStart();
        }
    }

    setAudioFile(file){
        this.audio_file = file || this.audio_file;
        return this._spawnOutbound();
    }

    // Kill the ffmpeg outbound process, if any, and reset ffmpeg-related state.
    // Single teardown point for _spawnOutbound/stop_outbound/stop.
    // Returns the killed pid (or null) so callers can wait for it to exit.
    _killFfmpeg(){
        const pid = (this.ffmpeg && typeof this.ffmpeg.pid === 'number') ? this.ffmpeg.pid : null;
        if (this.ffmpeg) {
            if (pid !== null) {
                try { process.kill(pid, 'SIGKILL'); } catch (e) { /* ignore */ }
            }
            try { if (this.ffmpeg.stdout) this.ffmpeg.stdout.destroy(); } catch (e) { /* ignore */ }
            try { if (this.ffmpeg.stderr) this.ffmpeg.stderr.destroy(); } catch (e) { /* ignore */ }
            try { this.ffmpeg.unref(); } catch (e) { /* ignore */ }
        }
        this.ffmpeg = null;
        return pid;
    }

    _killOutboundSync(){
        const pid = this._killFfmpeg();
        // Wait (briefly) for the killed process to disappear so its port is
        // released before we rebind.
        if (pid) {
            const deadline = Date.now() + 100;
            while (true) {
                try {
                    process.kill(pid, 0);
                } catch (e) {
                    // Process no longer exists.
                    break;
                }
                if (Date.now() >= deadline) {
                    try { process.kill(pid, 'SIGKILL'); } catch (e) { /* ignore */ }
                    break;
                }
            }
        }
        if (this.outbound_interval) { clearInterval(this.outbound_interval); this.outbound_interval = null; }
        if (this.rtcp_timer) { clearInterval(this.rtcp_timer); this.rtcp_timer = null; }
        this._live_out = null;
        this._live_pending = Buffer.alloc(0);
        if (this.outbound_socket && !this._outbound_shared) {
            try { this.outbound_socket.close(); } catch (e) { /* ignore */ }
        }
        this.outbound_socket = null;
        this.outbound_offset = 0;
        this.outbound_send_count = 0;
    }

    _startRawOutbound(parsed_sdp, g711_codec){
        let audio;
        try { audio = fs.readFileSync(this.audio_file); } catch (e) {
            console.error('Unable to read raw uLaw media data:', e && e.message ? e.message : e);
            if (this.callback) this.callback({type: 'SESSION_ERROR', error: e});
            return;
        }
        if (!Buffer.isBuffer(audio) || audio.length === 0) {
            console.error('Raw uLaw media file is empty:', this.audio_file);
            return;
        }
        // Honor the negotiated G.711 codec: PCMA providers get A-law bytes
        // (transcoded in pure JS, no ffmpeg); PCMU passes through 1:1.
        const wants_pcma = g711_codec && String(g711_codec.name).toUpperCase() === 'PCMA';
        if (wants_pcma) {
            G711.transcode(audio, 'ulaw', 'alaw');
        }
        this.outbound_offset = 0;
        this.outbound_packet_count = 0;
        this.outbound_octet_count = 0;
        // Share the session's listener socket when available: the outbound source
        // port then equals our advertised RTP port, so providers that latch the
        // media destination from our RTP source (symmetric RTP) send media back
        // to the port we actually read on.
        const socket = this.rtp_socket || dgram.createSocket('udp4');
        this._outbound_shared = Boolean(this.rtp_socket);
        this.outbound_socket = socket;
        const targetIp = parsed_sdp.ip;
        const targetPort = parsed_sdp.port;
        // Pre-allocate the packet once; only the payload window changes per
        // packet. Avoids a 12+N byte allocation plus a byte-at-a-time copy
        // 50x/sec/call.
        const payloadSize = 160;
        const payload = Buffer.allocUnsafe(payloadSize);
        const packet = Buffer.allocUnsafe(12 + payload.length);
        packet[0] = 0x80;
        // RTP payload type from the negotiated SDP (default 0 = PCMU).
        packet[1] = g711_codec ? (parseInt(g711_codec.id, 10) & 0x7f) : 0;
        packet.writeUInt32BE(this.outbound_ssrc >>> 0, 8);
        const sendOne = () => {
            if (!this.outbound_socket || !Buffer.isBuffer(audio) || audio.length === 0) return;
            // Copy the audio window for this packet (handles wraparound with two
            // bulk copies instead of a per-byte loop).
            const off = this.outbound_offset;
            const end = off + payloadSize;
            if (end <= audio.length) {
                audio.copy(payload, 0, off, end);
            } else {
                const first = audio.length - off;
                audio.copy(payload, 0, off, audio.length);
                audio.copy(payload, first, 0, end - audio.length);
            }
            this.outbound_offset = end % audio.length;
            packet.writeUInt16BE(this.outbound_seq & 0xffff, 2);
            packet.writeUInt32BE(this.outbound_timestamp >>> 0, 4);
            payload.copy(packet, 12);
            try { socket.send(packet, 0, packet.length, targetPort, targetIp); } catch (e) { /* ignore */ }
            this.outbound_seq = (this.outbound_seq + 1) & 0xffff;
            this.outbound_timestamp = (this.outbound_timestamp + 160) >>> 0;
            this.outbound_packet_count++;
            this.outbound_send_count++;
            this.outbound_octet_count += payload.length;
        };
        sendOne();
        this.outbound_interval = setInterval(sendOne, 20);
        console.log('[RTP] outbound raw stream started:', {
            target: `${targetIp}:${targetPort}`,
            rtcp: this.outbound_rtcp_port,
            audio: this.audio_file,
            codec: g711_codec ? String(g711_codec.name).toUpperCase() : 'PCMU',
            payload_type: packet[1],
            bytes: Buffer.isBuffer(audio) ? audio.length : 0,
        });
        if (typeof this.outbound_interval?.unref === 'function') this.outbound_interval.unref();
        if (this.outbound_rtcp_port && this.outbound_rtcp_port > 0) {
            this._startRtcpSenderReport(socket, targetIp);
        }
    }

    // Periodic RTCP sender reports for whatever outbound stream is running
    // (file mode and live-push mode share this).
    _startRtcpSenderReport(socket, targetIp){
            this.rtcp_timer = setInterval(() => {
                if (!this.outbound_socket) return;
                const rtcp = Buffer.allocUnsafe(28);
                rtcp[0] = 0x80;
                rtcp[1] = 200;
                rtcp.writeUInt16BE(6, 2);
                rtcp.writeUInt32BE(this.outbound_ssrc >>> 0, 4);
                const now = Date.now();
                const ntpSeconds = Math.floor(now / 1000) + 2208988800;
                const ntpFraction = Math.floor(((now % 1000) / 1000) * 4294967296);
                rtcp.writeUInt32BE(ntpSeconds >>> 0, 8);
                rtcp.writeUInt32BE(ntpFraction >>> 0, 12);
                rtcp.writeUInt32BE(this.outbound_timestamp >>> 0, 16);
                rtcp.writeUInt32BE(this.outbound_packet_count >>> 0, 20);
                rtcp.writeUInt32BE(this.outbound_octet_count >>> 0, 24);
                try { socket.send(rtcp, 0, rtcp.length, this.outbound_rtcp_port, targetIp); } catch (e) { /* ignore */ }
            }, 5000);
            if (typeof this.rtcp_timer?.unref === 'function') this.rtcp_timer.unref();
        }

    // ---------- Live (agent-driven) audio ----------
    //
    // File mode streams a fixed prompt; live mode sends exactly what the app
    // pushes via pushUlaw() (e.g. TTS output), paced at one 160-byte (20 ms)
    // frame per tick, with G.711 silence when starved. Inbound voice is
    // decoded to 16-bit PCM through audioInput().

    // Map RTP payload types -> G.711 law, unioned across every SDP we see
    // (our offer, the provider's 200 OK / INVITE, re-INVITEs).
    _parseAudioPayloadTypes(sdp){
        if (typeof sdp !== 'string') return;
        const re = /a=rtpmap:(\d+)\s+(PCMU|ULAW|PCMA|ALAW)\b/gi;
        let m;
        while ((m = re.exec(sdp)) !== null) {
            const name = m[2].toUpperCase();
            this._inbound_audio_pts.set(parseInt(m[1], 10), (name === 'PCMA' || name === 'ALAW') ? 'alaw' : 'ulaw');
        }
    }

    // Subscribe to decoded inbound voice. callback receives
    // {codec:'ulaw'|'alaw', payload: Buffer (wire bytes), pcm: Buffer (s16le 8k mono), sequence, from, port, time}.
    audioInput(callback){
        this.on_audio = (typeof callback === 'function') ? callback : null;
        return this;
    }

    _handleRtpAudio(msg, pt, payload_offset, rinfo){
        if (msg.length < payload_offset) return;
        const law = this._inbound_audio_pts.get(pt) || 'ulaw';
        const table = law === 'alaw' ? G711.ALAW_DECODE : G711.MU_DECODE;
        const payload = msg.slice(payload_offset);
        const pcm = Buffer.allocUnsafe(payload.length * 2);
        for (let i = 0; i < payload.length; i++) {
            pcm.writeInt16LE(table[payload[i] & 0xff], i * 2);
        }
        if (typeof this.on_audio === 'function') {
            try {
                this.on_audio({
                    codec: law,
                    payload,
                    pcm,
                    sequence: (msg[2] << 8) | msg[3],
                    from: rinfo.address,
                    port: rinfo.port,
                    time: this.last_packet_at,
                });
            } catch (e) {
                // A broken app callback must be visible, not silent.
                console.error('[RTP] on_audio callback error:', e && e.message ? e.message : e);
            }
        }
    }

    // Start live outbound mode: RTP frames are sourced from pushUlaw() instead
    // of a file. Requires the remote SDP (this.sdp) so we know where to send.
    startLivePush(){
        this._killOutboundSync();
        if (typeof this.sdp !== 'string' || !this.sdp.trim()) {
            throw new Error('startLivePush requires the remote SDP (session.sdp) to know where to send media');
        }
        let parsed_sdp;
        try { parsed_sdp = Parser.parse(this.sdp); } catch (e) {
            console.error('[RTP] live push failed to parse SDP:', e && e.message ? e.message : e);
            return {type: 'SESSION_ERROR', error: e};
        }
        if (!parsed_sdp || !parsed_sdp.ip || !parsed_sdp.port) {
            return {type: 'SESSION_ERROR', error: new Error('invalid remote SDP for live push')};
        }
        const rtcpMatch = this.sdp.match(/a=rtcp:(\d+)/i);
        this.outbound_rtcp_port = rtcpMatch ? parseInt(rtcpMatch[1], 10) : parsed_sdp.port + 1;
        const g711_codec = this._pickG711Codec(parsed_sdp.codecs) || {name: 'PCMU', id: 0};
        const wants_pcma = String(g711_codec.name).toUpperCase() === 'PCMA';
        // Share the listener socket when available so our RTP source port equals
        // the advertised port (symmetric-RTP friendly), same as file mode.
        const socket = this.rtp_socket || require('dgram').createSocket('udp4');
        this._outbound_shared = Boolean(this.rtp_socket);
        this.outbound_socket = socket;
        this.outbound_offset = 0;
        this.outbound_packet_count = 0;
        this.outbound_octet_count = 0;
        this.outbound_send_count = 0;
        const payloadSize = 160;
        const payload = Buffer.allocUnsafe(payloadSize);
        const packet = Buffer.allocUnsafe(12 + payload.length);
        packet[0] = 0x80;
        packet[1] = parseInt(g711_codec.id, 10) & 0x7f;
        packet.writeUInt32BE(this.outbound_ssrc >>> 0, 8);
        // G.711 silence codes: mu-law 0xff, A-law 0xd5. When
        // LIVE_COMFORT_NOISE != '0', fill the starved path with low-level noise
        // instead of pure silence: many providers silence-suppress consecutive
        // silence packets and clip the first ~100-300 ms of real speech that
        // follows. Low-level comfort noise keeps the media path "active".
        const silence = Buffer.alloc(payloadSize, wants_pcma ? 0xd5 : 0xff);
        const comfort = this._makeComfortNoise(payloadSize, wants_pcma);
        this._live_out = {target_ip: parsed_sdp.ip, target_port: parsed_sdp.port, wants_pcma, silence, comfort};
        const sendOne = () => {
            if (!this.outbound_socket || !this._live_out) return;
            let frame;
            if (this._live_pending.length >= payloadSize) {
                frame = this._live_pending.slice(0, payloadSize);
                this._live_pending = this._live_pending.length > payloadSize ? this._live_pending.slice(payloadSize) : Buffer.alloc(0);
            } else if (comfort && String(process.env.LIVE_COMFORT_NOISE || '1') !== '0') {
                // cycle through the 1 s noise buffer in exact payloadSize frames
                const off = this._comfort_offset || 0;
                if (off + payloadSize <= comfort.length) {
                    frame = comfort.slice(off, off + payloadSize);
                } else {
                    frame = Buffer.concat([comfort.slice(off), comfort.slice(0, payloadSize - (comfort.length - off))]);
                }
                this._comfort_offset = (off + payloadSize) % comfort.length;
            } else {
                frame = silence;
            }
            if (wants_pcma) frame = G711.transcode(frame, 'ulaw', 'alaw');
            payload.set(frame.length === payloadSize ? frame : Buffer.concat([frame, silence.slice(0, payloadSize - frame.length)]));
            packet.writeUInt16BE(this.outbound_seq & 0xffff, 2);
            packet.writeUInt32BE(this.outbound_timestamp >>> 0, 4);
            payload.copy(packet, 12);
            try { socket.send(packet, 0, packet.length, this._live_out.target_port, this._live_out.target_ip); } catch (e) { /* ignore */ }
            this.outbound_seq = (this.outbound_seq + 1) & 0xffff;
            this.outbound_timestamp = (this.outbound_timestamp + 160) >>> 0;
            this.outbound_packet_count++;
            this.outbound_send_count++;
            this.outbound_octet_count += payload.length;
        };
        sendOne();
        this.outbound_interval = setInterval(sendOne, 20);
        if (typeof this.outbound_interval?.unref === 'function') this.outbound_interval.unref();
        if (this.outbound_rtcp_port && this.outbound_rtcp_port > 0) {
            this._startRtcpSenderReport(socket, parsed_sdp.ip);
        }
        console.log('[RTP] live outbound push started:', {
            target: `${parsed_sdp.ip}:${parsed_sdp.port}`,
            codec: String(g711_codec.name).toUpperCase(),
            payload_type: packet[1],
        });
        return {type: 'SESSION_LIVE_STARTED', remote_ip: parsed_sdp.ip, remote_port: parsed_sdp.port, codec: String(g711_codec.name).toUpperCase()};
    }

    // Queue live outbound audio (raw 8 kHz mu-law, any chunking). Oldest audio
    // beyond ~4 s is dropped so a bursty producer can't inflate latency forever.
    pushUlaw(chunk){
        if (!this._live_out) {
            if (!this._live_warned) {
                this._live_warned = true;
                console.warn('[RTP] pushUlaw() before startLivePush(); audio dropped. Call startLivePush() once the remote SDP is known.');
            }
            return 0;
        }
        if (!Buffer.isBuffer(chunk) || chunk.length === 0) return 0;
        let pending = this._live_pending.length ? Buffer.concat([this._live_pending, chunk]) : chunk;
        const MAX_PENDING = 4 * 8000; // ~4 s of G.711
        if (pending.length > MAX_PENDING) pending = pending.slice(pending.length - MAX_PENDING);
        this._live_pending = pending;
        return chunk.length;
    }

    // Low-level noise buffer (~-45 dBFS) used to keep the provider's media path
    // "active" during dead air (defeats silence suppression clipping). Returns
    // null when disabled.
    _makeComfortNoise(payloadSize, wants_pcma){
        if (String(process.env.LIVE_COMFORT_NOISE || '1') === '0') return null;
        const n = 8000; // 1 s at 8 kHz, cycled — avoids an audible 20 ms loop
        const buf = Buffer.alloc(n);
        let prev = 0;
        for (let i = 0; i < n; i++) {
            // lightly smoothed white noise at ~-48 dBFS (barely-there room tone;
            // hot enough to keep providers from silence-suppressing the path)
            const white = (Math.random() * 2 - 1) * 0.004;
            prev = prev * 0.7 + white * 0.3;
            const s16 = Math.max(-32768, Math.min(32767, Math.round(prev * 32767)));
            buf[i] = wants_pcma ? G711.linear2alaw(s16) : G711.linear2ulaw(s16);
        }
        return buf;
    }

    stopLivePush(){
        if (this.outbound_interval) { clearInterval(this.outbound_interval); this.outbound_interval = null; }
        if (this.rtcp_timer) { clearInterval(this.rtcp_timer); this.rtcp_timer = null; }
        this._live_out = null;
        this._live_pending = Buffer.alloc(0);
    }

    // Pick the G.711 codec the remote SDP negotiated for our raw .ulaw
    // media: PCMU passes through 1:1; PCMA is transcoded in pure JS.
    // Prefers PCMU; returns null when the SDP has no G.711 at all (the
    // raw path then falls back to PT 0, as it always has).
    _pickG711Codec(codecs){
        let pcma = null;
        for (const codec of codecs) {
            const name = String(codec.name || '').toUpperCase();
            if (name === 'PCMU' || name === 'ULAW' || name === 'MU') return codec;
            if (!pcma && (name === 'PCMA' || name === 'ALAW')) pcma = codec;
        }
        return pcma;
    }

    _spawnOutbound(){
        this._killOutboundSync();

        if (this.audio_source === 'live' && !this.audio_file) {
            // Live mode: outbound frames are pushed by the app via pushUlaw()
            // once the remote SDP is known (startLivePush()).
            return {type: 'SESSION_OUTBOUND_LIVE'};
        }

        if (typeof this.audio_file === 'string' && this.audio_file.endsWith('.ulaw')) {
            let parsed_sdp;
            try { parsed_sdp = Parser.parse(this.sdp); } catch (e) { return {type:'SESSION_ERROR', error:e}; }
            if (!parsed_sdp || !parsed_sdp.ip || !parsed_sdp.port || !Array.isArray(parsed_sdp.codecs) || parsed_sdp.codecs.length === 0) {
                return {type:'SESSION_ERROR', error:new Error('invalid SDP')};
            }
            const rtcpMatch = this.sdp.match(/a=rtcp:(\d+)/i);
            this.outbound_rtcp_port = rtcpMatch ? parseInt(rtcpMatch[1],10) : parsed_sdp.port + 1;
            const g711_codec = this._pickG711Codec(parsed_sdp.codecs);
            this._startRawOutbound(parsed_sdp, g711_codec);
            return {type: 'SESSION_OUTBOUND_STARTED', remote_ip: parsed_sdp.ip, remote_port: parsed_sdp.port, codec: g711_codec ? String(g711_codec.name).toUpperCase() : 'PCMU', audio_file: this.audio_file};
        }

        let parsed_sdp;
        try {
            parsed_sdp = Parser.parse(this.sdp);
        } catch (e) {
            console.error('Session outbound failed to parse SDP:', e && e.message ? e.message : e);
            if (this.callback) this.callback({type: 'SESSION_ERROR', error: e});
            return {type: 'SESSION_ERROR', error: e};
        }
        if(!parsed_sdp || !parsed_sdp.ip || !parsed_sdp.port || !Array.isArray(parsed_sdp.codecs) || parsed_sdp.codecs.length === 0){
            console.error('Session outbound failed: invalid SDP');
            if (this.callback) this.callback({type: 'SESSION_ERROR', error: new Error('invalid SDP')});
            return {type: 'SESSION_ERROR', error: new Error('invalid SDP')};
        }

        let selected_codec = parsed_sdp.codecs[0];
        if (selected_codec && selected_codec.name == 'telephone-event' && parsed_sdp.codecs[1]) {
            selected_codec = parsed_sdp.codecs[1];
        }
        parsed_sdp.codecs.forEach(codec => {
            if(codec.name == 'opus') selected_codec = codec;
        });
        if (!selected_codec || selected_codec.name != 'opus') {
            parsed_sdp.codecs.forEach(codec => {
                if (codec.name == 'G729') selected_codec = codec;
            });
        }
        if (!selected_codec) selected_codec = parsed_sdp.codecs[0];

        const args = [];
        if (this.loop) args.push('-stream_loop', '-1');
        args.push('-re', '-i', this.audio_file);
        args.push('-acodec', selected_codec.codec,
            '-ar', selected_codec.rate,
            '-ac', selected_codec.channels,
            '-payload_type', selected_codec.id,
            '-f', 'rtp', `rtp://${parsed_sdp.ip}:${parsed_sdp.port}`);

        console.log(`[RTP] outbound target=${parsed_sdp.ip}:${parsed_sdp.port} codec=${selected_codec.name} audio=${this.audio_file}`);
        let ffmpeg = spawn('ffmpeg', args, {stdio: ['ignore', 'ignore', 'pipe']});
        // Without an 'error' listener a missing/broken ffmpeg binary crashes
        // the process (uncaught 'error' event). Report it as a session error
        // instead; inbound media keeps working regardless.
        ffmpeg.on('error', (err) => {
            console.error('[RTP] ffmpeg spawn failed:', err && err.message ? err.message : err);
            if (this.callback) this.callback({type: 'SESSION_ERROR', error: err});
        });
        ffmpeg.stderr.on('data', (data) => { if (process.env.SIP_DEBUG) console.error('ffmpeg:', data.toString().trim()); });
        this.ffmpeg = ffmpeg;
        if (this.ffmpeg && typeof this.ffmpeg.unref === 'function') this.ffmpeg.unref();

        return {type: 'SESSION_OUTBOUND_STARTED', remote_ip: parsed_sdp.ip, remote_port: parsed_sdp.port, codec: selected_codec.name, audio_file: this.audio_file};
    }

    // Stop outbound media (prompt playback / RTP streamer) while KEEPING the
    // inbound listener socket open, so the session can serve the next call
    // without rebinding. stop() tears everything down; this is the between-calls
    // variant used by PBX examples that reuse one session across calls.
    stop_outbound(){
        this._killFfmpeg();
        if (this.outbound_interval) { clearInterval(this.outbound_interval); this.outbound_interval = null; }
        if (this.rtcp_timer) { clearInterval(this.rtcp_timer); this.rtcp_timer = null; }
        this.outbound_socket = null;
        this.outbound_offset = 0;
        this.outbound_send_count = 0;
    }

    stop(){
        if (this.rtp_socket) {
            try { this.rtp_socket.close(); } catch (e) { /* ignore */ }
            this.rtp_socket = null;
        }
        this.on_packet = null;
        this._last_dtmf_end = null;
        this.on_audio = null;
        this._killFfmpeg();
        if (this.outbound_interval) { clearInterval(this.outbound_interval); this.outbound_interval = null; }
        if (this.rtcp_timer) { clearInterval(this.rtcp_timer); this.rtcp_timer = null; }
        if (this.outbound_socket) {
            try { this.outbound_socket.close(); } catch (e) { /* ignore */ }
        }
        this.outbound_socket = null;
        this.outbound_offset = 0;
        this.outbound_send_count = 0;
    }

    receive(callback){
        this.on_packet = (typeof callback === 'function') ? callback : null;
        return this;
    }

    update(new_sdp){
        if (typeof new_sdp === 'string' && new_sdp.trim()) {
            this.sdp = new_sdp;
        }
        const result = this._spawnOutbound();
        if (result && result.type === 'SESSION_OUTBOUND_STARTED') {
            return {type: 'SESSION_UPDATED', remote_ip: result.remote_ip, remote_port: result.remote_port, codec: result.codec, audio_file: result.audio_file};
        }
        return result;
    }


    rtpStats(){
        return {
            received_packets: this.received_packets,
            received_bytes: this.received_bytes,
            last_packet_at: this.last_packet_at,
            received_payload_types: Object.fromEntries(this.received_payload_types),
            listen_ip: this.listen_ip,
            listen_bind_ip: this.listen_bind_ip,
            listen_port: this.listen_port,
        };
    }

    outboundStats(){
        return {
            outbound_socket: !!this.outbound_socket,
            outbound_send_count: this.outbound_send_count,
            outbound_packet_count: this.outbound_packet_count,
            outbound_octet_count: this.outbound_octet_count,
            outbound_target: `${this.sdp.match(/c=IN IP4 ([0-9]+[.][0-9]+[.][0-9]+[.][0-9]+)/)?.[1] || '0.0.0.0'}:${this.sdp.match(/m=audio ([0-9]+) RTP/)?.[1] || 0}`,
            outbound_rtcp_port: this.outbound_rtcp_port,
        };
    }
    _parseTelephoneEventTypes(sdp){
        // Additive: providers may answer with a different telephone-event payload
        // type than our offer negotiated, and providers may also change it mid-call
        // (re-INVITE). Union everything we have ever seen so DTMF keeps working.
        if (typeof sdp !== 'string') return;
        const re = /a=rtpmap:(\d+)\s+telephone-event\//gi;
        let m;
        while ((m = re.exec(sdp)) !== null) {
            this.telephone_event_payload_types.add(parseInt(m[1], 10));
        }
    }

    setRemoteSdp(new_sdp){
        if (typeof new_sdp !== 'string' || !new_sdp.trim()) {
            return this.update(this.sdp);
        }
        this._parseTelephoneEventTypes(new_sdp);
        this._dtmf_sdp_cache = null;
        return this.update(new_sdp);
    }

    _handleRtpPacket(msg, rinfo){
        if (!Buffer.isBuffer(msg) || msg.length < 16) return;
        // Payload-type histogram of everything we receive: tells us whether the
        // provider sends RFC 2833 at all, and under which payload type.
        {
            const pt = msg[1] & 0x7f;
            this.received_payload_types.set(pt, (this.received_payload_types.get(pt) || 0) + 1);
        }
        // Lazily absorb any telephone-event / audio payload types the current
        // remote SDP declares, so a direct `session.sdp = ...` assignment or a
        // mid-call re-INVITE with different PT numbering still decodes.
        if (this.sdp !== this._dtmf_sdp_cache) {
            this._dtmf_sdp_cache = this.sdp;
            this._parseTelephoneEventTypes(this.sdp);
            this._parseAudioPayloadTypes(this.sdp);
        }
        const pt = msg[1] & 0x7f;
        const is_dtmf = this.telephone_event_payload_types.has(pt);
        const is_audio = Boolean(this.on_audio) && this._inbound_audio_pts.has(pt);
        if (!is_dtmf && !is_audio) return;

        // RFC 3550 header: CC field adds 4 bytes of CSRC before the payload.
        const cc = msg[0] & 0x0f;
        const payloadOffset = 12 + cc * 4;
        if (is_audio) this._handleRtpAudio(msg, pt, payloadOffset, rinfo);
        if (!is_dtmf) return;
        if (msg.length < payloadOffset + 4) return;

        const eventCode = msg[payloadOffset];
        const endBit = (msg[payloadOffset + 1] & 0x80) !== 0;
        const volume = msg[payloadOffset + 1] & 0x3f;
        const duration = (msg[payloadOffset + 2] << 8) | msg[payloadOffset + 3];
        const seq = (msg[2] << 8) | msg[3];
        const event = {
            type: 'DTMF',
            eventCode,
            digit: this._dtmfDigit(eventCode),
            end: endBit,
            volume,
            duration,
            sequence: seq,
            from: rinfo.address,
            port: rinfo.port,
        };

        const rtpTimestamp = (msg.length > 7)
            ? ((msg[4] << 24) >>> 0) + ((msg[5] << 16) >>> 0) + ((msg[6] << 8) >>> 0) + (msg[7] >>> 0)
            : 0;
        const signature = `${eventCode}:${duration}:${rtpTimestamp}`;
        event.rtpTimestamp = rtpTimestamp;
        event.signature = signature;

        // RFC 2833 repeats completed events; suppress exact retransmissions while allowing
        // genuinely separate presses of the same digit.
        if (endBit) {
            const now = Date.now();
            if (this._last_dtmf_end && this._last_dtmf_end.signature === signature && (now - this._last_dtmf_end.time) < 300) {
                return;
            }
            this._last_dtmf_end = {signature, time: now};
            this.dtmf_events.push(event);
            if (typeof this.on_dtmf === 'function') {
                // Do NOT swallow: a broken app callback must be visible, not silent.
                this.on_dtmf(event);
            }
        }
    }

    _dtmfDigit(code){
        const mapping = ['0','1','2','3','4','5','6','7','8','9','*','#','A','B','C','D'];
        return mapping[code] || String(code);
    }

    dtmf(callback){
        this.on_dtmf = (typeof callback === 'function') ? callback : null;
        return this;
    }
}

module.exports = Session;