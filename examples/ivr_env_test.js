#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const dns = require('dns');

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
const utils = require('../utils.js');
const RTP = require('../RTP');

const cfg = {
  username: process.env.SIP_USERNAME,
  password: process.env.SIP_PASSWORD,
  server: process.env.SIP_SERVER,
  port: Number(process.env.SIP_PORT || 5060),
  localIp: process.env.SIP_LOCAL_IP || utils.getLocalIpAddress(),
  localPort: Number(process.env.SIP_LOCAL_PORT || 0),
  target: process.env.SIP_TARGET || process.env.PHONE_NUMBER,
  timeout: Number(process.env.SIP_TIMEOUT_MS || 45000),
  audioPort: Number(process.env.SIP_AUDIO_PORT || 16000),
  hangupAfterMs: Number(process.env.IVR_HANGUP_AFTER_MS || 0),
  inboundOnly: process.env.INBOUND_ONLY === '1',
};

const required = cfg.inboundOnly ? ['username', 'password', 'server'] : ['username', 'password', 'server', 'target'];
for (const key of required) {
  if (!cfg[key]) {
    console.error('Missing required environment variable for ' + key);
    console.error('Required: SIP_USERNAME, SIP_PASSWORD, SIP_SERVER, SIP_TARGET or PHONE_NUMBER');
    process.exit(2);
  }
}

const PROMPTS = {
  main: path.join(__dirname, 'ivr_prompts', 'main.ulaw'),
  sales: path.join(__dirname, 'ivr_prompts', 'sales.ulaw'),
  support: path.join(__dirname, 'ivr_prompts', 'support.ulaw'),
  billing: path.join(__dirname, 'ivr_prompts', 'billing.ulaw'),
  accounting: path.join(__dirname, 'ivr_prompts', 'accounting.ulaw'),
  help: path.join(__dirname, 'ivr_prompts', 'help.ulaw'),
  invalid: path.join(__dirname, 'ivr_prompts', 'invalid.ulaw'),
};

const callId = 'ivr-env-test-' + Date.now();
const rtpSession = (new RTP.SessionManager()).new_session({
  call_id: callId,
  sdp: [
    'v=0',
    'o=ivr 0 1 IN IP4 127.0.0.1',
    's=ivr',
    'c=IN IP4 127.0.0.1',
    't=0 0',
    'm=audio 9999 RTP/AVP 0 8 101',
    'a=rtpmap:0 PCMU/8000',
    'a=rtpmap:8 PCMA/8000',
    'a=rtpmap:101 telephone-event/8000',
  ].join('\r\n') + '\r\n',
  audio_file: PROMPTS.main,
  callback: (event) => {
    if (event && event.type === 'SESSION_STARTED') {
      console.log('RTP session started on', rtpSession.listen_ip + ':' + rtpSession.listen_port);
    }
  },
});

function playPromptFor(stateName) {
  // Play the prompt for a flow state when its ulaw file exists. Hangup route
  // names (e.g. 'goodbye'/'timeout') have no file; stay silent then hang up.
  const file = PROMPTS[stateName];
  if (file && fs.existsSync(file)) {
    rtpSession.setAudioFile(file);
  }
}

// The IVR is driven by SIP.IvrFlow, a declarative state machine:
//  main: 1-4 sub-menus, * help, 0 goodbye, silence -> re-prompt then hang up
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
      timeout: { maxRetries: 1, giveUp: { hangup: 'timeout' } },
    },
    sales:      submenu(),
    support:    submenu(),
    billing:    submenu(),
    accounting: submenu(),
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
      console.log('IVR state:', stateName);
      playPromptFor(stateName);
    },
    hangup: (route) => {
      console.log('IVR requested hangup via route:', route);
      hangup();
    },
    invalid: (state, digit) => {
      console.log('IVR invalid digit in state', state + ':', String(digit));
    },
  },
});

function submenu() {
  return {
    prompt: null, // filled per-state below from its own key
    digits: {
      '#': { state: 'main' },
      '*': { state: 'main' },
      '0': { hangup: 'goodbye' },
      default: { state: 'main' },
    },
    timeout: { maxRetries: 1, giveUp: { state: 'main' } },
  };
}
// Submenu prompts: each submenu state plays the prompt registered under its own name.
for (const key of ['sales', 'support', 'billing', 'accounting']) {
  ivr.states[key].prompt = key;
}

rtpSession.dtmf((event) => {
  if (!event || event.end !== true) return;
  console.log('DTMF accepted:', String(event.digit));
  ivr.feed(event.digit);
});

rtpSession.start();

let audioState = 'main';
let acknowledged = false;
let answerTime = 0;
let finished = false;
let hangupTimer = null;
let statsTimer = null;

function makeSdp() {
  return [
    'v=0',
    'o=' + cfg.username + ' 0 ' + callId + ' IN IP4 ' + cfg.localIp,
    's=node.js-sip IVR env test',
    'c=IN IP4 ' + cfg.localIp,
    't=0 0',
    'm=audio ' + rtpSession.listen_port + ' RTP/AVP 0 8 101',
    'a=rtpmap:0 PCMU/8000',
    'a=rtpmap:8 PCMA/8000',
    'a=rtpmap:101 telephone-event/8000',
    'a=sendrecv',
  ].join('\r\n') + '\r\n';
}

function create_client(){
const client = new VOIP({
  type: 'client',
  auto_ack: false,
  username: cfg.username,
  register_password: cfg.password,
  register_ip: cfg.server,
  register_port: cfg.port,
  accept_sdp: makeSdp(),
  transport: {
    type: 'udp4',
    port: cfg.localPort,
    ip: cfg.localIp,
  },
}, (event) => {
  console.log('SIP event:', event && event.type, event && event.message && event.message.statusCode);

  if (event && event.type === 'INCOMING_CALL') {
    // Someone called our registered number (e.g. from the user's handset).
    // The library answered with 200 OK + our SDP and ACKed; repoint the
    // RTP session at the provider media address from the INVITE SDP so our
    // prompts play to the caller and inbound DTMF can be detected.
    const dialog = event.dialog;
    console.log('INCOMING CALL from ' + dialog.remote_username + ' — answering');
    if (dialog.remote_sdp && dialog.remote_sdp.indexOf('m=audio') !== -1) {
      // setRemoteSdp unions any telephone-event payload types the provider's
      // SDP negotiates, so RFC 2833 DTMF decodes regardless of PT numbering.
      rtpSession.setRemoteSdp(dialog.remote_sdp);
      playPromptFor('main');
      ivr.start();
      console.log('RTP repointed to caller media; playing main prompt');
    }
    statsTimer = setInterval(() => {
      console.log(JSON.stringify({event: 'media_stats', inbound: rtpSession.rtpStats(), outbound: rtpSession.outboundStats()}));
    }, 3000);
    return;
  }

  if (event && event.type === 'REGISTERED') {
    console.log('Registered successfully');
    if (cfg.inboundOnly) return;
    setTimeout(() => {
      client.uac_init_call({
        to: cfg.target,
        ip: cfg.server,
        port: cfg.port,
        username: cfg.username,
        callId,
        from_tag: SIP.Builder.generateTag(),
        branch: SIP.Builder.generateBranch(),
        body: makeSdp(),
        auto_ack: false,
        client_callback: (response) => {
          const statusCode = response && response.message && response.message.statusCode;
          const method = response && response.message && response.message.method;
          console.log('Call event:', statusCode || method);

          if (method === 'BYE') {
            console.log('Remote BYE received', JSON.stringify({elapsed_ms:Date.now()-answerTime}));
            finish(0);
          }

          if (statusCode === 200 && !acknowledged) {
            acknowledged = true;
            answerTime = Date.now();
            const headers = SIP.Parser.ParseHeaders(response.message.headers);
            const contact = headers.Contact && headers.Contact.contact;
            const ip = (contact && contact.ip) || cfg.server;
            const port = (contact && contact.port) || cfg.port;
            const to_uri = headers.To && headers.To.contact ? `sip:${headers.To.contact.username}@${headers.To.contact.ip}` : undefined;

            client.ack({
              to: cfg.target,
              ip,
              port,
              to_uri,
              from: cfg.username,
              to_tag: headers.To.tag,
              from_tag: headers.From.tag,
              branch: headers.Via.branch,
              callId,
              cseq: 1,
              requestUri: 'sip:' + cfg.target + '@' + ip + ':' + port,
            });
            console.log('ACK sent to ' + ip + ':' + port);
            statsTimer = setInterval(() => {
              console.log(JSON.stringify({event:'media_stats', elapsed_ms:Date.now()-answerTime, inbound:rtpSession.rtpStats(), outbound:rtpSession.outboundStats()}));
            }, 3000);

            if (response.message && response.message.body) {
              try {
                // Union the provider's answered telephone-event PTs into our DTMF
                // decoder before repointing outbound media at them.
                rtpSession.setRemoteSdp(response.message.body);
              } catch (e) {
                console.error('Could not update remote media endpoint:', e && e.message ? e.message : e);
              }
            }

            if (cfg.hangupAfterMs > 0) {
              console.log('Scheduling automatic hangup in ' + cfg.hangupAfterMs + ' ms');
              hangupTimer = setTimeout(() => {
                console.log('Automatic hangup timer fired');
                try {
                  hangup(ip, port, headers);
                } catch (e) {
                  console.error('Hangup failed:', e && e.message ? e.message : e);
                }
              }, cfg.hangupAfterMs);
            }
          }
        },
      });
    }, 250);
  }

  if (event && event.type === 'REGISTER_FAILED') {
    console.error('Registration failed:', event.message && event.message.statusCode, event.message && event.message.statusText);
    finish(1);
  }

  if (event && event.type === 'BYE') {
    console.log('Remote BYE received');
    finish(0);
  }
});
}

// The provider DNS-round-robins across edge servers that do not share auth or
// dialog state; pin one edge for the whole run (same approach as env_call_test).
// Set SIP_NO_PIN=1 to keep the hostname in Request-URI/To hosts (debugging).
dns.lookup(cfg.server, (err, address) => {
  if (!err && address && address !== cfg.server && process.env.SIP_NO_PIN !== '1') {
    console.log('Pinned provider ' + cfg.server + ' to ' + address + ' for consistent edge routing');
    cfg.server = address;
  }
  create_client();
});

function hangup(ip, port, headers) {
  if (hangupTimer) clearTimeout(hangupTimer);
  if (!ip) return;
  const byeHeaders = {
    'Via': { uri: { ip: cfg.localIp, port: client.transport.port }, branch: SIP.Builder.generateBranch() },
    'To': { contact: { username: cfg.target, ip, port }, tag: headers.To.tag },
    'From': { contact: { username: cfg.username, ip: cfg.localIp, port: client.transport.port }, tag: headers.From.tag },
    'CSeq': { count: 2, method: 'BYE' },
    'Call-ID': callId,
    'Contact': { contact: { username: cfg.username, ip: cfg.localIp, port: client.transport.port } },
  };
  client.server_send(
    SIP.Builder.SIPMessageObject({
      method: 'BYE',
      requestUri: 'sip:' + cfg.target + '@' + ip + ':' + port,
      headers: byeHeaders,
    }),
    ip,
    port
  );
  console.log('BYE sent');
}

function finish(code) {
  if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
  if (finished) return;
  finished = true;
  try { rtpSession.stop(); } catch (e) {}
  console.log('Exiting with code ' + code);
  process.exit(code);
}

setTimeout(() => {
  console.error('Test timed out');
  finish(1);
}, cfg.timeout + 5000);

process.on('SIGINT', () => {
  console.log('Interrupted by user');
  if (hangupTimer) clearTimeout(hangupTimer);
  finish(0);
});
