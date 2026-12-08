#!/usr/bin/env node
'use strict';

// live_agent_bridge.js — a living-room telephone for your agent.
//
// Registers with a SIP provider (see .env), answers inbound calls to your DID,
// places outbound calls, detects DTMF, and streams live audio:
//
//   Control plane: JSON lines on stdin -> JSON lines on stdout.
//     in : {"id":1,"cmd":"dial","number":"+14155550123"}
//     out: {"type":"resp","id":1,"ok":true,...}
//     out: {"type":"event","event":"dtmf","digit":"1",...}
//
//   Audio plane: TCP server (PHONE_AUDIO_PORT, default 8100) speaking raw
//     8 kHz mu-law, 1 byte/sample, full duplex. Anything that speaks G.711
//     mu-law can talk: ffmpeg, sox, a STT/TTS pipeline, your agent itself.
//     Bytes you write to the socket go out as RTP (live mode); RTP audio from
//     the caller is broadcast to every connected socket client.
//
//   IVR menus: arbitrary state machines live in phone-agent/ivr_menus/*.json and
//     are loaded at runtime ({"cmd":"load_menu","name":"demo"}). Prompts are
//     raw .ulaw files named after the state (state "sales" -> sales.ulaw).
//
// Commands: ping, status, dial {number}, hangup, list_menus, load_menu {name},
//           play {name|path}, audio_mode {file|live}, stats, shutdown

const fs = require('fs');
const path = require('path');
const dns = require('dns');
const net = require('net');

function loadDotEnv(file) {
    try {
        const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
        for (const rawLine of lines) {
            const line = rawLine.trim();
            if (!line || line.startsWith('#')) continue;
            const eq = line.indexOf('=');
            if (eq <= 0) continue;
            const key = line.slice(0, eq).trim();
            let value = line.slice(eq + 1).trim();
            if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
                value = value.slice(1, -1);
            }
            if (Object.prototype.hasOwnProperty.call(process.env, key) === false) {
                process.env[key] = value;
            }
        }
    } catch (e) {
        // A missing .env file is normal.
    }
}

loadDotEnv(path.join(process.cwd(), '.env'));
loadDotEnv(path.join(__dirname, '..', '.env'));

const VOIP = require('../index.js');
const SIP = require('../SIP');
const RTPSession = require('../RTP/Session.js');
const G711 = require('../AUDIO/G711.js');
const utils = require('../utils.js');

const cfg = {
    username: process.env.SIP_USERNAME,
    password: process.env.SIP_PASSWORD,
    server: process.env.SIP_SERVER,
    port: Number(process.env.SIP_PORT || 5060),
    localIp: process.env.SIP_LOCAL_IP || utils.getLocalIpAddress(),
    localPort: Number(process.env.SIP_LOCAL_PORT || 0),
    audioPort: Number(process.env.PHONE_AUDIO_PORT || process.env.SIP_AUDIO_PORT || 8100),
    debug: ['1', 'true'].includes(String(process.env.SIP_DEBUG || '').toLowerCase()),
};
// The bridged (second) leg needs its own UDP port — binding the same port twice
// gives EADDRINUSE and kills the bridge leg's audio plane (no merge).
cfg.bridgeAudioPort = Number(process.env.BRIDGE_AUDIO_PORT || 0) || cfg.audioPort + 1;

for (const key of ['username', 'password', 'server']) {
    if (!cfg[key]) {
        console.error('Missing required environment variable SIP_' + key.toUpperCase());
        process.exit(2);
    }
}

const MENUS_DIR = path.join(__dirname, 'ivr_menus');
const PROMPTS_DIR = path.join(__dirname, 'ivr_prompts');

// ---------------- protocol plumbing ----------------

const log = (...args) => console.error('[bridge]', ...args);

function emit(event, fields) {
    process.stdout.write(JSON.stringify(Object.assign({ type: 'event', event }, fields || {})) + '\n');
}

function respond(id, ok, fields) {
    process.stdout.write(JSON.stringify(Object.assign({ type: 'resp', id, ok }, fields || {})) + '\n');
}

// ---------------- call state ----------------

let client = null;
let registered = false;
let call = null;          // {direction:'outbound'|'inbound', session, startedAt, remote}
let bridgeB = null;       // second call leg (outbound) when bridging a transfer
let bridgeRemote = null;  // dialog identities for the bridged leg
let bridgeOutPending = null; // set while a bridge-mode outbound leg is ringing
let collector = null;      // ad-hoc DTMF digit collection state
let legA = null;           // first leg session (the caller we answered)
let audioMode = 'file';   // 'file' = prompts from .ulaw files, 'live' = pushUlaw() feed
let menu = null;          // SIP.IvrFlow instance for the active call
let menuName = null;
let promptPacer = null;   // live-mode prompt playback timer
const recentDtmf = [];    // ring buffer of the last DTMF presses
let lastRemoteSdp = null;
let recordStream = null;   // raw inbound mu-law recording of the active call

function startRecording(direction) {
    stopRecording();
    if (String(process.env.RECORD_AUDIO || '1') === '0') return;
    const file = path.join('/tmp', 'call_in_' + Date.now() + '.ulaw');
    try {
        recordStream = fs.createWriteStream(file);
        emit('recording', { file });
        log('recording inbound audio to', file);
    } catch (e) { recordStream = null; }
}

function stopRecording() {
    if (!recordStream) return;
    try { recordStream.end(); } catch (e) {}
    recordStream = null;
}

function makeSdp(listenPort) {
    return [
        'v=0',
        'o=' + cfg.username + ' 0 ' + Date.now() + ' IN IP4 ' + cfg.localIp,
        's=node.js-sip agent bridge',
        'c=IN IP4 ' + cfg.localIp,
        't=0 0',
        'm=audio ' + listenPort + ' RTP/AVP 0 8 101',
        'a=rtpmap:0 PCMU/8000',
        'a=rtpmap:8 PCMA/8000',
        'a=rtpmap:101 telephone-event/8000',
        'a=sendrecv',
    ].join('\r\n') + '\r\n';
}

function newSession(callId, listenPort) {
    const sdp = makeSdp(listenPort || cfg.audioPort);
    const session = new RTPSession({
        call_id: callId,
        sdp,
        listen_sdp: sdp, // bind our advertised RTP port so caller audio arrives
        audio_source: 'live', // outbound comes from pushUlaw(), never a file
        listen_bind_ip: cfg.localIp,
        dtmf_callback: (event) => {
            if (!event || event.end !== true) return;
            const digit = String(event.digit);
            recentDtmf.push({ digit, at: Date.now() });
            if (recentDtmf.length > 32) recentDtmf.shift();
            emit('dtmf', { digit, sequence: event.sequence });
            if (collector) collectorDigit(digit);
            if (menu) {
                try { menu.feed(digit); } catch (e) { log('menu feed error:', e && e.message); }
            }
        },
        callback: (event) => {
            if (event && event.type === 'SESSION_ERROR') emit('error', { where: 'rtp', error: String(event.error && event.error.message || event.error) });
        },
    });
    // Caller voice: normalize to mu-law and fan out to audio socket clients.
    // When two legs are bridged, cross-feed them so both parties hear each other.
    session.audioInput((evt) => {
        let ulaw = evt.payload;
        if (evt.codec === 'alaw') ulaw = Buffer.from(G711.transcode(evt.payload, 'alaw', 'ulaw'));
        if (recordStream) { try { recordStream.write(ulaw); } catch (e) {} }
        broadcastAudio(ulaw);
        // Bridged legs cross-feed: what leg A hears goes to leg B and vice versa.
        if (bridgeB) {
            if (session === legA) bridgeB.pushUlaw(ulaw);
            else if (session === bridgeB && legA) legA.pushUlaw(ulaw);
        }
    });
    session.start(); // binds the RTP listener; live sessions spawn no file stream
    return session;
}

// ---------------- audio socket server ----------------

const audioClients = new Set();

function broadcastAudio(ulaw) {
    for (const sock of audioClients) {
        try { sock.write(ulaw); } catch (e) { /* client went away */ }
    }
}

function startAudioServer() {
    const server = net.createServer((sock) => {
        audioClients.add(sock);
        sock.setNoDelay(true);
        emit('audio_client', { event: 'connected', clients: audioClients.size });
        log('audio client connected (' + audioClients.size + ' total)');
        let pending = Buffer.alloc(0);
        sock.on('data', (chunk) => {
            // Socket wire format: raw 8 kHz mu-law, any chunking. Frame it into
            // 160-byte (20 ms) RTP payloads for the live push queue.
            pending = pending.length ? Buffer.concat([pending, chunk]) : chunk;
            const FRAME = 160;
            while (pending.length >= FRAME) {
                const frame = pending.slice(0, FRAME);
                pending = pending.length > FRAME ? pending.slice(FRAME) : Buffer.alloc(0);
                if (call && call.session && audioMode === 'live') {
                    call.session.pushUlaw(frame);
                    // Bridged transfer: fan agent audio out to the second leg
                    // too, so the bridged party hears the agent as well.
                    if (bridgeB) { try { bridgeB.pushUlaw(frame); } catch (e) { /* ignore */ } }
                }
                // Out-of-call or file-mode audio is dropped (not queued): an
                // agent that wants to speak must be in a call, in live mode.
            }
        });
        const drop = () => {
            if (!audioClients.delete(sock)) return;
            emit('audio_client', { event: 'disconnected', clients: audioClients.size });
            log('audio client disconnected (' + audioClients.size + ' total)');
        };
        sock.on('error', drop);
        sock.on('close', drop);
    });
    server.on('error', (err) => {
        log('audio server error:', err && err.message);
        emit('error', { where: 'audio_server', error: String(err && err.message) });
    });
    const bind = process.env.PHONE_AUDIO_BIND || '0.0.0.0';
    server.listen(cfg.audioPort, bind, () => {
        const addr = server.address();
        emit('audio_server', { port: addr.port });
        log('audio socket listening on ' + addr.address + ':' + addr.port + ' (raw 8 kHz mu-law, duplex)');
    });
    return server;
}

// ---------------- IVR menus (arbitrary, agent-authored) ----------------

function resolvePrompt(name) {
    if (!name) return null;
    if (name.endsWith('.ulaw')) {
        const p = path.isAbsolute(name) ? name : path.join(process.cwd(), name);
        return fs.existsSync(p) ? p : null;
    }
    for (const dir of [MENUS_DIR, PROMPTS_DIR]) {
        const p = path.join(dir, name + '.ulaw');
        if (fs.existsSync(p)) return p;
    }
    return null;
}

function listMenus() {
    try {
        return fs.readdirSync(MENUS_DIR)
            .filter((f) => f.endsWith('.json'))
            .map((f) => f.replace(/\.json$/, ''));
    } catch (e) {
        return [];
    }
}

function stopPromptPacer() {
    if (promptPacer) { clearInterval(promptPacer); promptPacer = null; }
}

// Live-mode prompt playback: push a raw .ulaw file through the RTP queue at
// real time (one 160-byte frame per 20 ms) so callers hear it as audio.
function playPromptLive(file) {
    stopPromptPacer();
    if (!call || !call.session) return false;
    let data;
    try { data = fs.readFileSync(file); } catch (e) { return false; }
    if (!Buffer.isBuffer(data) || data.length === 0) return false;
    let offset = 0;
    promptPacer = setInterval(() => {
        if (!call || !call.session) { stopPromptPacer(); return; }
        if (offset >= data.length) { stopPromptPacer(); return; }
        const frame = data.slice(offset, offset + 160);
        call.session.pushUlaw(frame);
        if (bridgeB) { try { bridgeB.pushUlaw(frame); } catch (e) { /* ignore */ } }
        offset += 160;
    }, 20);
    return true;
}

function playPrompt(file) {
    if (!call || !call.session) return false;
    stopPromptPacer();
    if (audioMode === 'live') return playPromptLive(file);
    call.session.setAudioFile(file); // file mode: stream/loop the ulaw file
    return true;
}

function loadMenu(name) {
    if (name === 'off' || name === 'none') {
        // Disable the IVR for the active call: pure live duplex talk.
        if (menu) { menu.stop(); menu = null; menuName = null; }
        stopPromptPacer();
        emit('menu_loaded', { name: 'off', states: [] });
        return { name: 'off', states: [], active: !!call };
    }
    const file = path.join(MENUS_DIR, name + '.json');
    let def;
    try { def = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
        throw new Error('cannot load menu "' + name + '": ' + (e && e.message));
    }
    if (!def || typeof def.states !== 'object') throw new Error('menu "' + name + '" needs a states object');
    menuName = name;
    menu = new SIP.IvrFlow({
        initial: def.initial || Object.keys(def.states)[0],
        log: (kind, ctx) => emit('ivr', { kind, ctx: ctx || {} }),
        states: def.states,
        callbacks: {
            play: (stateName) => {
                emit('ivr_state', { state: String(stateName) });
                const prompt = typeof stateName === 'string' ? resolvePrompt(stateName) : null;
                if (prompt) playPrompt(prompt);
            },
            hangup: (route) => {
                emit('ivr_hangup', { route: String(route) });
                hangup();
            },
            invalid: (state, digit) => emit('ivr_invalid', { state: String(state), digit: String(digit) }),
        },
    });
    // Restart the flow against the live call if one is up, else arm for the next.
    if (call) menu.start();
    emit('menu_loaded', { name, states: Object.keys(def.states) });
    return { name, states: Object.keys(def.states), active: !!call };
}

// ---------------- SIP client ----------------

function writeCallContext(fields) {
    try {
        fs.writeFileSync('/tmp/call_context.json', JSON.stringify(Object.assign({ at: Date.now() }, fields)));
    } catch (e) { /* non-fatal */ }
}

function hangup() {
    if (!call) return;
    const { direction, session } = call;
    stopCollect();
    // Tear down a bridged second leg first (its BYE mirrors its own dialog).
    if (bridgeB) {
        try { bridgeB.stop(); } catch (e) { /* ignore */ }
        if (bridgeRemote) sendBye(bridgeRemote);
        bridgeB = null;
        bridgeRemote = null;
        emit('bridge_state', { state: 'ended' });
    }
    legA = null;
    try { session.stop(); } catch (e) { /* ignore */ }
    stopPromptPacer();

    if (direction === 'outbound' && call.remote && call.remote.contact) {
        sendBye(call.remote);
    } else if (direction === 'inbound' && call.remote) {
        sendBye(call.remote);
    }
    emit('call_state', { state: 'ended', direction });
    writeCallContext({ state: 'ended', direction, from: call && call.remote ? (call.remote.contact ? call.remote.contact.username : null) : null });
    call = null;
    stopRecording();
    if (menu) { menu.stop(); menu = null; menuName = null; }
}

// In-dialog BYE mirroring the remote dialog identities, the same way
// examples/ivr_env_test.js does it (Callcentric routes by Request-URI user).
function sendBye(remote) {
    try {
        const ruriUser = remote.contact && remote.contact.username ? remote.contact.username : cfg.username;
        const ruriHost = (remote.contact && remote.contact.host) || remote.ip || cfg.server;
        const ruriPort = (remote.contact && remote.contact.port) || cfg.port;
        const ruri = `sip:${ruriUser}@${ruriHost}${ruriPort ? `:${ruriPort}` : ''}`;
        // Tag orientation for an in-dialog BYE we send: From carries OUR dialog tag,
        // To carries the REMOTE (caller's) tag — the same convention the library's
        // in-dialog ACK uses (which Callcentric accepts). For inbound calls that is
        // dialog.local_tag (ours, from our 200 OK To) and dialog.remote_tag (caller's).
        const ourTag = remote.localTag !== undefined ? remote.localTag : remote.fromTag;
        const theirTag = remote.remoteTag !== undefined ? remote.remoteTag : remote.toTag;
        const byeHeaders = {
            'Via': { uri: { ip: cfg.localIp, port: client.transport.port }, branch: SIP.Builder.generateBranch() },
            'To': { contact: { username: ruriUser, ip: ruriHost, port: ruriPort }, tag: theirTag },
            'From': { contact: { username: cfg.username, ip: cfg.localIp, port: client.transport.port }, tag: ourTag },
            'CSeq': { count: remote.nextCseq || 2, method: 'BYE' },
            'Call-ID': remote.callId,
            'Contact': { contact: { username: cfg.username, ip: cfg.localIp, port: client.transport.port } },
        };
        const builtMsg = SIP.Builder.SIPMessageObject({
            method: 'BYE',
            requestUri: ruri,
            headers: byeHeaders,
            username: cfg.username,
            password: cfg.password,
        });
        client.server_send(builtMsg, ruriHost, ruriPort);
        log('BYE sent to', ruri);
    } catch (e) {
        log('BYE send failed:', e && e.message);
    }
}

function onRemoteSdp(session, sdpBody) {
    // Union remote payload types (DTMF + audio) and repoint outbound media.
    session.setRemoteSdp(sdpBody);
    lastRemoteSdp = sdpBody;
    if (audioMode === 'live') {
        try {
            const res = session.startLivePush();
            if (res && res.type === 'SESSION_LIVE_STARTED') {
                emit('audio_mode', { mode: 'live', target: res.remote_ip + ':' + res.remote_port, codec: res.codec });
            }
        } catch (e) {
            emit('error', { where: 'live_push', error: String(e && e.message) });
        }
    }
}

// ---------------- registration watchdog ----------------
// The library's register() schedules its next refresh only on SUCCESS (succeed ->
// setTimeout). Its fail() path fires REGISTER_FAILED and schedules NO retry, so one
// transient 408 from Callcentric permanently kills the refresh chain: `registered`
// goes false forever and (once the 60s binding expires) inbound stops routing too.
// This watchdog re-triggers client.register() with exponential backoff whenever a
// registration failure lands, keeping the binding alive across provider hiccups.
let regRetryTimer = null;
let regRetryMs = 1000;
function kickRegistration() {
    if (regRetryTimer) return; // a retry is already pending
    const delay = regRetryMs;
    regRetryMs = Math.min(regRetryMs * 2, 30000);
    regRetryTimer = setTimeout(() => {
        regRetryTimer = null;
        if (!client) return;
        try {
            client.register({
                username: cfg.username,
                register_password: cfg.password,
                register_ip: cfg.server,
                register_port: cfg.port,
            }, (d) => {
                if (!d) return;
                if (d.type === 'REGISTERED') {
                    registered = true;
                    regRetryMs = 1000; // backoff reset after a clean registration
                    emit('registered', { username: cfg.username, server: cfg.server, via: 'watchdog' });
                    log('registered (watchdog) with', cfg.server);
                } else if (d.type === 'REGISTER_FAILED') {
                    registered = false;
                    emit('register_failed', { status: d.message && d.message.statusCode, via: 'watchdog' });
                    log('registration failed (watchdog):', d.message && d.message.statusCode);
                    kickRegistration(); // schedule the next retry (longer backoff)
                }
            });
        } catch (e) {
            log('reg retry error:', e && e.message);
            kickRegistration();
        }
    }, delay);
}

function createClient() {
    client = new VOIP({
        type: 'client',
        auto_ack: false,
        username: cfg.username,
        register_password: cfg.password,
        register_ip: cfg.server,
        register_port: cfg.port,
        accept_sdp: makeSdp(cfg.audioPort),
        transport: {
            type: 'udp4',
            port: cfg.localPort,
            ip: cfg.localIp,
        },
    }, (event) => {
        if (!event) return;

        if (event.type === 'INCOMING_CALL') {
            const dialog = event.dialog;
            const inviteHeaders = event.message && event.message.headers ? SIP.Parser.ParseHeaders(event.message.headers) : null;
            const remote = {
                direction: 'inbound',
                callId: inviteHeaders ? inviteHeaders['Call-ID'] : undefined,
                fromTag: inviteHeaders && inviteHeaders.From && inviteHeaders.From.tag,
                toTag: inviteHeaders && inviteHeaders.To && inviteHeaders.To.tag,
                // Dialog tags as the library tracked them: local_tag = OUR tag (the
                // one we put in our 200 OK To header), remote_tag = the caller's tag
                // (the INVITE's From tag). An in-dialog BYE from us must carry OUR
                // tag in From and the CALLER's tag in To — pairing them backwards
                // makes Callcentric reject/ignore the BYE (call stays up provider-side).
                localTag: dialog.local_tag,
                remoteTag: dialog.remote_tag,
                nextCseq: inviteHeaders && inviteHeaders.CSeq ? Number(inviteHeaders.CSeq.count) + 1 : 2,
                contact: inviteHeaders && inviteHeaders.Contact && inviteHeaders.Contact.contact
                    ? { username: inviteHeaders.Contact.contact.username, host: inviteHeaders.Contact.contact.ip, port: inviteHeaders.Contact.contact.port }
                    : null,
                ip: dialog.remote_ip,
            };
            call = { direction: 'inbound', session: newSession('bridge-in-' + Date.now()), startedAt: Date.now(), remote };
            legA = call.session;
            emit('call_state', { state: 'incoming', from: dialog.remote_username });
            writeCallContext({ state: 'incoming', from: dialog.remote_username });
            log('inbound call from', dialog.remote_username);
            // Inbound calls default to live mode (LIVE_INBOUND=0 disables): the
            // call becomes a duplex pipe so the caller can talk and prompts are
            // paced through the live feed.
            if (String(process.env.LIVE_INBOUND || '1') !== '0') audioMode = 'live';
            if (dialog.remote_sdp && dialog.remote_sdp.indexOf('m=audio') !== -1) {
                onRemoteSdp(call.session, dialog.remote_sdp);
                // Inbound calls default to LIVE CONVERSATION mode (talk to the
                // agent). The loaded menu only auto-starts when explicitly
                // enabled (AUTO_MENU_INBOUND=1); otherwise it stays available
                // for on-demand loading via the load_menu command/MCP tool.
                if (menu && String(process.env.AUTO_MENU_INBOUND || '0') === '1') menu.start();
                startRecording('inbound');
                emit('call_state', { state: 'active', direction: 'inbound' });
            }
            return;
        }

        if (event.type === 'REGISTERED') {
            registered = true;
            regRetryMs = 1000; // clean registration resets the watchdog backoff
            if (regRetryTimer) { clearTimeout(regRetryTimer); regRetryTimer = null; }
            emit('registered', { username: cfg.username, server: cfg.server });
            log('registered with', cfg.server);
            return;
        }

        if (event.type === 'REGISTER_FAILED') {
            registered = false;
            emit('register_failed', { status: event.message && event.message.statusCode });
            log('registration failed:', event.message && event.message.statusCode);
            kickRegistration(); // self-heal: retry with backoff instead of dying
            return;
        }

        if (event.type === 'BYE') {
            log('remote BYE');
            hangup();
            return;
        }

        if (event.type === 'ACK') {
            emit('call_state', { state: 'active', direction: 'outbound' });
            // Restart the current prompt from the top so the caller never
            // hears audio beginning mid-prompt.
            if (menu && menu.state) {
                const st = menu.states[menu.state];
                const promptName = st && typeof st.prompt === 'string' ? resolvePrompt(st.prompt) : null;
                if (promptName) playPrompt(promptName);
            }
            return;
        }
    });

    // Outbound dialing happens on command, but the outbound call's response
    // handling lives here too: wrap uac_init_call from cmd_dial.
}

let outboundRemote = null;

// ---------------- ad-hoc DTMF digit collection ----------------

function startCollect(args) {
    stopCollect();
    collector = {
        buffer: '',
        max: Number(args.max || 12),
        terminate: String(args.terminate || '#'),
        idleMs: Number(args.timeout_ms || 8000),
        idleTimer: null,
    };
    collector.idleTimer = setTimeout(() => finishCollect(), collector.idleMs);
    emit('collect_started', { max: collector.max, terminate: collector.terminate, idle_ms: collector.idleMs });
    log('collecting digits (max ' + collector.max + ', terminate ' + collector.terminate + ')');
}

function collectorDigit(digit) {
    if (!collector) return;
    collector.buffer += digit;
    clearTimeout(collector.idleTimer);
    collector.idleTimer = setTimeout(() => finishCollect(), collector.idleMs);
    if (digit === collector.terminate || collector.buffer.length >= collector.max) finishCollect();
}

function finishCollect() {
    if (!collector) return;
    const digits = collector.buffer;
    clearTimeout(collector.idleTimer);
    collector = null;
    emit('digits_collected', { digits });
    log('digits collected: ' + (digits || '(none)'));
}

function stopCollect() {
    if (!collector) return;
    clearTimeout(collector.idleTimer);
    collector = null;
}

function dial(number, bridge) {
    if (!client) throw new Error('client not initialized');
    // NANP normalization: bare 10-digit numbers get country code 1 prepended,
    // so the provider always sees 1XXXXXXXXXX on the wire.
    number = String(number || '').replace(/[^+\d]/g, '');
    if (/^\d{10}$/.test(number)) number = '1' + number;
    if (call && !bridge) throw new Error('call already active');
    // Registration flag is a LOCAL mirror of the provider binding. A transient 408
    // on re-REGISTER can flip it false while the provider binding is still alive
    // (inbound was routing fine). Callcentric auths outbound INVITEs via a 407
    // challenge regardless of the local flag, so do NOT hard-refuse here — warn and
    // let the provider decide. (The real fix for flapping is the reg watchdog below.)
    if (!registered) log('WARNING: dialing while local registration flag is false; relying on provider 407-challenge auth');
    const callId = 'bridge-out-' + Date.now();
    outboundRemote = null;
    bridgeOutPending = bridge ? { callId } : null;
    emit('dialing', { number, bridge: !!bridge });
    client.uac_init_call({
        to: number,
        ip: cfg.server,
        port: cfg.port,
        username: cfg.username,
        callId,
        from_tag: SIP.Builder.generateTag(),
        branch: SIP.Builder.generateBranch(),
        body: makeSdp(bridge ? cfg.bridgeAudioPort : cfg.audioPort),
        auto_ack: false,
        client_callback: (response) => {
            if (!response) return;
            const statusCode = response.message && response.message.statusCode;
            const method = response.message && response.message.method;
            emit('call_event', { statusCode: statusCode || null, method: method || null, statusText: (response.message && (response.message.statusText || response.message.reason)) || null });

            if (statusCode >= 300 && bridgeOutPending) {
                // The bridged leg failed (e.g. provider 500): surface it so the
                // conversation layer can apologize out loud.
                emit('bridge_failed', { statusCode, number });
                bridgeOutPending = null;
            }

            if (method === 'BYE') {
                hangup();
                return;
            }
            if (statusCode === 200 && (!call || bridgeOutPending)) {
                const headers = SIP.Parser.ParseHeaders(response.message.headers);
                const contact = headers.Contact && headers.Contact.contact;
                const remote = {
                    direction: 'outbound',
                    callId,
                    fromTag: headers.From && headers.From.tag,
                    toTag: headers.To && headers.To.tag,
                    nextCseq: 2,
                    contact: contact ? { username: contact.username, host: contact.ip, port: contact.port } : null,
                    ip: contact ? contact.ip : cfg.server,
                };
                const to_uri = headers.To && headers.To.contact ? `sip:${headers.To.contact.username}@${headers.To.contact.ip}` : undefined;
                client.ack({
                    to: number,
                    ip: remote.ip,
                    port: remote.contact ? remote.contact.port : cfg.port,
                    to_uri,
                    from: cfg.username,
                    to_tag: headers.To.tag,
                    from_tag: headers.From.tag,
                    branch: headers.Via.branch,
                    callId,
                    cseq: 1,
                    requestUri: 'sip:' + (remote.contact ? remote.contact.username : number) + '@' + remote.ip + ':' + (remote.contact ? remote.contact.port : cfg.port),
                });
                if (bridgeOutPending) {
                    // Second leg of a bridged transfer: keep it out of `call`
                    // and cross-feed its audio with the answered inbound leg.
                    // If a previous bridged leg is still up, tear it down first
                    // so its UDP port is released before the new bind.
                    if (bridgeB) {
                        try { bridgeB.stop(); } catch (e) { /* ignore */ }
                        if (bridgeRemote) sendBye(bridgeRemote);
                        bridgeB = null;
                        bridgeRemote = null;
                    }
                    bridgeRemote = remote;
                    bridgeB = newSession(callId, cfg.bridgeAudioPort);
                    bridgeOutPending = null;
                    if (response.message && response.message.body) onRemoteSdp(bridgeB, response.message.body);
                    emit('bridge_state', { state: 'connected', number });
                    log('bridged leg connected:', number);
                } else {
                    outboundRemote = remote;
                    call = { direction: 'outbound', session: newSession(callId), startedAt: Date.now(), remote };
                    legA = call.session;
                    if (response.message && response.message.body) onRemoteSdp(call.session, response.message.body);
                    emit('call_state', { state: 'active', direction: 'outbound', number });
                    startRecording('outbound');
                    log('outbound call answered:', number);
                }
            }
        },
    });
    return { dialing: number };
}

// ---------------- command handling ----------------

const commands = {
    ping: () => ({ pong: true, registered, in_call: !!call, audio_mode: audioMode, menu: menuName }),
    status: () => ({
        registered,
        in_call: !!call,
        call: call ? { direction: call.direction, elapsed_ms: Date.now() - call.startedAt, remote: call.remote && call.remote.contact ? call.remote.contact.username : null } : null,
        audio_mode: audioMode,
        audio_clients: audioClients.size,
        audio_port: cfg.audioPort,
        menu: menuName,
        menu_states: menu ? Object.keys(menu.states) : [],
        ivr_state: menu ? menu.state : null,
        dtmf_recent: recentDtmf.slice(-10),
    }),
    dial: (args) => dial(String(args.number || args.to || '')),
    bridge_to: (args) => {
        const number = String(args.number || '').replace(/[^+\d]/g, '');
        if (!number) throw new Error('bridge_to requires a number');
        if (!call) throw new Error('no active call to bridge from');
        dial(number, true);
        return { bridging: number };
    },
    collect_digits: (args) => {
        if (!call) throw new Error('no active call to collect from');
        startCollect(args || {});
        return { collecting: true };
    },
    stop_collect: () => { stopCollect(); return { stopped: true }; },
    hangup: () => { hangup(); return { hung_up: true }; },
    list_menus: () => ({ menus: listMenus() }),
    load_menu: (args) => loadMenu(String(args.name || args.menu || '')),
    play: (args) => {
        const name = String(args.name || args.file || '');
        const file = resolvePrompt(name);
        if (!file) throw new Error('no prompt media found for "' + name + '" (looked in phone-agent/ivr_menus and phone-agent/ivr_prompts)');
        const ok = playPrompt(file);
        return { played: ok, file };
    },
    audio_mode: (args) => {
        const mode = String(args.mode || '').toLowerCase();
        if (mode !== 'file' && mode !== 'live') throw new Error('audio_mode must be "file" or "live"');
        audioMode = mode;
        if (mode === 'live') {
            stopPromptPacer();
            if (call && call.session && lastRemoteSdp) {
                try {
                    const res = call.session.startLivePush();
                    emit('audio_mode', { mode: 'live', started: res && res.type === 'SESSION_LIVE_STARTED' });
                } catch (e) {
                    throw new Error('startLivePush failed: ' + (e && e.message));
                }
            }
        } else {
            stopPromptPacer();
            if (call && call.session) {
                // Back to file mode: whatever prompt the menu is on.
                const st = menu && menu.state ? menu.states[menu.state] : null;
                const promptName = st && typeof st.prompt === 'string' ? resolvePrompt(st.prompt) : null;
                if (promptName) call.session.setAudioFile(promptName);
            }
        }
        emit('audio_mode', { mode });
        return { audio_mode: mode };
    },
    stats: () => ({
        call: call ? { direction: call.direction, elapsed_ms: Date.now() - call.startedAt } : null,
        inbound: call ? call.session.rtpStats() : null,
        outbound: call ? call.session.outboundStats() : null,
        audio_clients: audioClients.size,
    }),
    shutdown: () => {
        respond(0, true, { shutting_down: true });
        hangup();
        setTimeout(() => process.exit(0), 300);
        return { shutting_down: true };
    },
};

const rlLines = [];
let inputBuffer = '';
process.stdin.on('data', (chunk) => {
    inputBuffer += chunk.toString('utf8');
    let idx;
    while ((idx = inputBuffer.indexOf('\n')) !== -1) {
        const line = inputBuffer.slice(0, idx).trim();
        inputBuffer = inputBuffer.slice(idx + 1);
        if (!line) continue;
        handleCommand(line);
    }
});
process.stdin.on('end', () => {
    // Control plane closed (e.g. MCP server went away): hang up and exit.
    hangup();
    process.exit(0);
});

function handleCommand(line) {
    let msg;
    try { msg = JSON.parse(line); } catch (e) {
        respond(null, false, { error: 'invalid JSON: ' + e.message });
        return;
    }
    const cmd = String(msg.cmd || '');
    const fn = commands[cmd];
    if (!fn) {
        respond(msg.id == null ? null : msg.id, false, { error: 'unknown command: ' + cmd, commands: Object.keys(commands) });
        return;
    }
    try {
        const result = fn(msg);
        if (msg.id != null) respond(msg.id, true, result);
    } catch (e) {
        if (msg.id != null) respond(msg.id, false, { error: String(e && e.message || e) });
    }
}

// ---------------- boot ----------------

// Pin one provider edge for the whole run (same approach as env_call_test.js):
// Callcentric round-robins across edges that do not share dialog state.
dns.lookup(cfg.server, (err, address) => {
    if (!err && address && address !== cfg.server && process.env.SIP_NO_PIN !== '1') {
        log('pinned provider', cfg.server, '->', address);
        cfg.server = address;
    }
    createClient();
    startAudioServer();
    // Auto-load the first available menu so inbound calls are answered with a
    // greeting/menu instead of dead air (override: AUTO_MENU=none).
    const autoMenu = process.env.AUTO_MENU || 'demo';
    if (autoMenu && autoMenu !== 'none') {
        try { loadMenu(autoMenu); } catch (e) { log('auto menu load skipped:', e && e.message); }
    }
    emit('boot', { username: cfg.username, server: cfg.server, audio_port: cfg.audioPort, menus: listMenus() });
    log('bridge up. type JSON commands on stdin; audio on tcp :' + cfg.audioPort);
    log('credentials from .env; menus from phone-agent/ivr_menus/*.json');
});

let statsTimer = null;
setInterval(() => {
    if (!call) return;
    if (!statsTimer) {
        statsTimer = setInterval(() => {
            if (!call) return;
            emit('media_stats', { inbound: call.session.rtpStats(), outbound: call.session.outboundStats() });
        }, 5000);
    }
}, 1000);

process.on('SIGINT', () => { hangup(); process.exit(0); });
process.on('SIGTERM', () => { hangup(); process.exit(0); });