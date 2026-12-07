//Nik Hendricks 10/13/23
// PBX:
//  - UAS server on SIP_PORT for LAN callers (registers routes, IVR endpoint).
//  - Provider client that registers with Callcentric and answers inbound
//    provider calls with real media (prompts), DTMF detection, and hangup
//    digits (default: 0) that actually send a BYE and tear the call down.
const fs = require('fs')
const path = require('path')
const SIP = require('../SIP')
const VOIP = require('../')
const RTP = require('../RTP')

function loadDotEnv(file) {
    try {
        const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/)
        for (const rawLine of lines) {
            const line = rawLine.trim()
            if (!line || line.startsWith('#')) continue
            const eq = line.indexOf('=')
            if (eq <= 0) continue
            const key = line.slice(0, eq).trim()
            let value = line.slice(eq + 1).trim()
            if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
                value = value.slice(1, -1)
            }
            if (Object.prototype.hasOwnProperty.call(process.env, key) === false) {
                process.env[key] = value
            }
        }
    } catch (e) { /* missing .env is fine */ }
}
loadDotEnv(path.join(process.cwd(), '.env'))
loadDotEnv(path.join(__dirname, '..', '.env'))

const cfg = {
    username: process.env.SIP_USERNAME,
    password: process.env.SIP_PASSWORD,
    server: process.env.SIP_SERVER,
    port: Number(process.env.SIP_PORT || 5060),
    localIp: process.env.SIP_LOCAL_IP || require('../utils.js').getLocalIpAddress(),
    localPort: Number(process.env.SIP_LOCAL_PORT || 5060),
    hangupDigits: new Set((process.env.SIP_HANGUP_DIGITS || '0').split('').filter(Boolean)),
}

// ---------------- LAN UAS (routes, users, IVR endpoint) ----------------

const server = new VOIP({
    type: 'server',
    transport: {
        type: 'udp4',
        port: cfg.localPort,
        ip: cfg.localIp,
    },
},
(d) => {
    if (!d || d.type === 'UAS_READY') return
    if (d.message === undefined) return
    if (d.type == 'REGISTER') {
        server.uas_handle_registration(d.message, () => {})
    } else if (d.type == 'INVITE') {
        server.uas_handle_invite(d.message, () => {})
    } else if (d.type == 'ACK') {
        server.uas_handle_ack(d.message, () => {})
    } else if (d.type == 'BYE') {
        server.uas_handle_bye(d.message, () => {})
    }
})

server.UserManager.addUser({
    name: 'test testerson',
    extension: '1000',
    ip: undefined,
    port: undefined,
    username: '1000',
    password: 'rootPassword',
})

server.IVRManager.addIVR({
    name: 'ivr',
    hangup_digits: Array.from(cfg.hangupDigits),
})

server.Router.addRoute({
    name: 'Caller catch-all',
    type: 'extension',
    match: '.*',
    endpoint: '1000',
})
server.Router.addRoute({
    name: 'Provider number -> IVR',
    type: 'VOIP/IVR',
    match: cfg.username ? `^(1?${cfg.username})$` : '$^',
    endpoint: 'ivr',
})
for (const did of (process.env.SIP_DIDS || '').split(',').filter(Boolean)) {
    server.Router.addRoute({
        name: `DID ${did} -> IVR`,
        type: 'VOIP/IVR',
        match: `^(1?${did.replace(/[^0-9]/g, '')})$`,
        endpoint: 'ivr',
    })
}
server.Router.addRoute({
    name: 'IVR Route',
    type: 'VOIP/IVR',
    match: '^ivr$',
    endpoint: 'ivr',
})

console.log('PBX UAS listening on', cfg.localIp + ':' + cfg.localPort)
console.log('routes:', Object.keys(server.Router.routes))

// ---------------- Provider registration + inbound call handling ----------------

if (cfg.username && cfg.password && cfg.server) {
    // Media session for inbound provider calls: created up front so we know
    // our RTP port and can advertise it in the 200 OK SDP.
    const media = new RTP.SessionManager().new_session({
        call_id: 'pbx-inbound-media',
        sdp: 'v=0\r\no=z 0 1 IN IP4 127.0.0.1\r\ns=z\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 9999 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n',
        audio_file: path.join(__dirname, 'ivr_prompts', 'main.ulaw'),
        callback: () => {},
    });
    media.start();

    let dialog = null; // current inbound provider dialog
    let statsTimer = null;
    let provider = null;

    // IVR menu state machine over the provider path: 1-4 sub-menus, * help,
    // # back to main, 0 hangs up (BYE), silence re-prompts then hangs up.
    const PROMPTS = {
        main: path.join(__dirname, 'ivr_prompts', 'main.ulaw'),
        sales: path.join(__dirname, 'ivr_prompts', 'sales.ulaw'),
        support: path.join(__dirname, 'ivr_prompts', 'support.ulaw'),
        billing: path.join(__dirname, 'ivr_prompts', 'billing.ulaw'),
        accounting: path.join(__dirname, 'ivr_prompts', 'accounting.ulaw'),
        help: path.join(__dirname, 'ivr_prompts', 'help.ulaw'),
        invalid: path.join(__dirname, 'ivr_prompts', 'invalid.ulaw'),
    };
    function submenu() {
        return {
            prompt: null,
            digits: {
                '#': { state: 'main' },
                '*': { state: 'main' },
                '0': { hangup: 'goodbye' },
                default: { state: 'main' },
            },
            timeout: { maxRetries: 1, giveUp: { state: 'main' } },
        };
    }
    // Multi-digit collection: caller types an account number, # submits.
    // On submit we speak the digits back via flite TTS, then return to main.
    const confirmCache = new Map();
    function confirmCollected(raw) {
        const collected = String(raw).replace(/[^0-9#*]/g, '');
        if (!collected) { ivr.goto('main'); return; }
        let file = confirmCache.get(collected);
        if (!file) {
            // Spell out digits so TTS says each one, not a giant number.
            const spoken = collected.split('').join(' ');
            const tmpWav = path.join(require('os').tmpdir(), `confirm-${collected}.wav`);
            const tmpUlaw = path.join(require('os').tmpdir(), `confirm-${collected}.ulaw`);
            try {
                require('child_process').execFileSync('flite', ['-voice', 'awb', '-o', tmpWav, '-t', `You entered ${spoken}. `], { stdio: 'ignore' });
                require('child_process').execFileSync('ffmpeg', ['-y', '-v', 'error', '-i', tmpWav, '-af', 'highpass=f=120,lowpass=f=3600,loudnorm=I=-18:TP=-2:LRA=7', '-ar', '8000', '-ac', '1', '-c:a', 'pcm_mulaw', '-f', 'mulaw', tmpUlaw], { stdio: 'ignore' });
                try { require('fs').unlinkSync(tmpWav); } catch (e) {}
                confirmCache.set(collected, tmpUlaw);
                file = tmpUlaw;
            } catch (e) {
                console.error('TTS confirmation failed:', e && e.message);
                ivr.goto('main');
                return;
            }
        }
        media.setAudioFile(file);
        // Raw ulaw is 8 kHz mono (1 byte/sample): duration = bytes / 8 ms.
        let ms = 600;
        try { ms = require('fs').statSync(file).size / 8 + 400; } catch (e) {}
        setTimeout(() => {
            if (dialog) ivr.goto('main');
        }, ms);
    }
    const ivr = new SIP.IvrFlow({
        initial: 'main',
        log: (kind, ctx) => console.log(JSON.stringify({ event: kind, ...ctx })),
        states: {
            main: {
                prompt: 'main',
                digits: {
                    '1': { state: 'sales' },
                    '2': { state: 'support' },
                    '3': { state: 'billing' },
                    '4': { state: 'accounting' },
                    '*': { state: 'help' },
                    '0': { hangup: 'goodbye' },
                    default: { state: 'invalid' },
                },
                timeout: { ms: 15000, maxRetries: 2, giveUp: { hangup: 'timeout' } },
            },
            sales: submenu(),
            support: submenu(),
            billing: submenu(),
            accounting: {
                prompt: 'accounting',
                collect: { max: 12, interDigitMs: 4000, terminate: '#' },
                digits: {
                    '0': { hangup: 'goodbye' },
                },
            },
            help: {
                prompt: 'help',
                digits: {
                    '#': { state: 'main' },
                    '*': { state: 'main' },
                    '0': { hangup: 'goodbye' },
                    default: { state: 'invalid' },
                },
                timeout: { maxRetries: 1, giveUp: { state: 'main' } },
            },
            invalid: {
                prompt: 'invalid',
                digits: {
                    '#': { state: 'main' },
                    '*': { state: 'main' },
                    '0': { hangup: 'goodbye' },
                    default: { state: 'main' },
                },
                timeout: { maxRetries: 0, giveUp: { state: 'main' } },
            },
        },
        callbacks: {
            play: (stateName) => {
                const file = PROMPTS[stateName];
                if (file) media.setAudioFile(file);
            },
            hangup: () => {
                console.log('IVR requested hangup');
                sendBye();
            },
        },
        onSubmit: undefined,
    });
    for (const key of ['sales', 'support', 'billing']) {
        ivr.states[key].prompt = key;
    }
    // Multi-digit collection submit: confirm by speaking the digits back.
    ivr.states.accounting.onSubmit = (collected) => confirmCollected(collected);

    // Callcentric's load-balanced edges rotate nonces per attempt and can burn
    // the stale-nonce retry budget. A failed registration must NOT be fatal:
    // schedule a retry with backoff so the PBX self-heals and stays reachable.
    let regFailCount = 0;
    function scheduleReregister() {
        const delay = Math.min(60000, 2000 * Math.pow(2, Math.min(regFailCount, 5)));
        regFailCount++;
        console.log(`Provider registration will be retried in ${delay}ms (failures: ${regFailCount})`);
        setTimeout(() => {
            if (!provider) return;
            provider.register({
                username: cfg.username,
                register_password: cfg.password,
                register_ip: cfg.server,
                register_port: cfg.port,
            }, () => {});
        }, delay);
    }

    function sendBye() {
        if (!dialog) return;
        const h = dialog.headers;
        const contact = h.Contact && h.Contact.contact;
        const ruriUser = contact ? contact.username : (h.From && h.From.contact ? h.From.contact.username : cfg.username);
        const ruriHost = contact ? contact.ip : dialog.remote_ip;
        const ruriPort = contact && contact.port ? contact.port : dialog.remote_port;
        const byeHeaders = {
            'Via': { uri: { ip: cfg.localIp, port: media ? 0 : 0 }, branch: SIP.Builder.generateBranch() },
            'To': { contact: { username: h.From.contact.username, ip: h.From.contact.ip }, tag: h.From.tag },
            'From': { contact: { username: cfg.username, ip: cfg.localIp }, tag: dialog.local_tag },
            'CSeq': { count: Number(h.CSeq.count) + 1, method: 'BYE' },
            'Call-ID': h['Call-ID'],
            'Contact': { contact: { username: cfg.username, ip: cfg.localIp } },
        };
        byeHeaders['Via'] = { uri: { ip: cfg.localIp, port: provider.transport.port }, branch: SIP.Builder.generateBranch() };
        const bye = SIP.Builder.SIPMessageObject({
            isResponse: false,
            method: 'BYE',
            requestUri: `sip:${ruriUser}@${ruriHost}${ruriPort ? ':' + ruriPort : ''}`,
            headers: byeHeaders,
        });
        console.log('PBX sending BYE ruri=sip:' + ruriUser + '@' + ruriHost);
        provider.server_send(bye, ruriHost, ruriPort);
        dialog = null;
        setTimeout(() => {
            if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
            // Keep the inbound listener alive for the next call; only stop playback.
            try { media.stop_outbound(); } catch (e) {}
        }, 1500);
    }

    // DTMF: hangup digits send a BYE; everything else drives the IVR menu.
    media.dtmf((event) => {
        if (!event || event.end !== true) return;
        console.log('PBX DTMF:', event.digit);
        if (cfg.hangupDigits.has(String(event.digit))) {
            console.log('PBX HANGUP DIGIT — sending BYE');
            sendBye();
            return;
        }
        if (dialog) {
            ivr.feed(event.digit);
        }
    });

    provider = new VOIP({
        type: 'client',
        username: cfg.username,
        register_password: cfg.password,
        register_ip: cfg.server,
        register_port: cfg.port,
        accept_sdp: media.listen_sdp,
        transport: {
            type: 'udp4',
            port: 0,
            ip: cfg.localIp,
        },
    }, (d) => {
        if (!d) return;
        if (d.type === 'REGISTERED') {
            regFailCount = 0;
            console.log('Provider REGISTERED (refreshing)');
        } else if (d.type === 'REGISTER_FAILED') {
            console.error('Provider REGISTER_FAILED:', d.message && d.message.statusCode, d.message && d.message.statusText);
            scheduleReregister();
        } else if (d.type === 'INCOMING_CALL') {
            const h = SIP.Parser.ParseHeaders(d.message.headers);
            dialog = {
                headers: h,
                remote_ip: d.dialog.remote_ip,
                remote_port: d.dialog.remote_port,
                local_tag: d.dialog.local_tag,
            };
            console.log('PBX INCOMING_CALL from', h.From && h.From.contact && h.From.contact.username);
            // Repoint media at the provider; IVR starts the main prompt, and the
            // ACK handler restarts it from the top so the caller never hears the
            // prompt start mid-word.
            media.setRemoteSdp(d.dialog.remote_sdp);
            media.setAudioFile(PROMPTS.main);
            ivr.start();
            statsTimer = setInterval(() => {
                console.log(JSON.stringify({ event: 'media_stats', state: ivr.state, inbound: media.rtpStats(), outbound: media.outboundStats() }));
            }, 3000);
        } else if (d.type === 'ACK') {
            console.log('PBX ACK received — resyncing prompt to start');
            const file = PROMPTS[ivr.state || 'main'];
            if (file) media.setAudioFile(file);
        } else if (d.type === 'BYE') {
            console.log('PBX remote BYE received');
            dialog = null;
            ivr.stop();
            if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
            try { media.stop_outbound(); } catch (e) {}
        }
    });
} else {
    console.log('No provider credentials in .env; running LAN-only PBX')
}