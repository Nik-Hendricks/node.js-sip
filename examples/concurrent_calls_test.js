#!/usr/bin/env node
'use strict';

// Places N concurrent outbound calls from a single client and maintains them
// until every call has been torn down (remote BYE) or the timeout fires.
//
// Required environment:
//   SIP_USERNAME, SIP_PASSWORD, SIP_SERVER, SIP_TARGET or PHONE_NUMBER
//
// Optional environment:
//   SIP_PORT                  (default 5060)
//   SIP_TARGETS               comma-separated list of targets; overrides a single SIP_TARGET
//   SIP_CONCURRENT_CALLS      number of concurrent calls when using a single target (default 3)
//   SIP_LOCAL_IP              advertised/local IP (default: detected)
//   SIP_LOCAL_PORT            local UDP port (default 0/ephemeral)
//   SIP_TIMEOUT_MS            overall timeout (default 60000)
//   CONCURRENT_HANGUP_AFTER_MS  automatically BYE each call after this many ms of answer (default 0)

const fs = require('fs');
const path = require('path');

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
  timeout: Number(process.env.SIP_TIMEOUT_MS || 60000),
  hangupAfterMs: Number(process.env.CONCURRENT_HANGUP_AFTER_MS || 0),
};

let targets = [];
if (process.env.SIP_TARGETS) {
  targets = process.env.SIP_TARGETS.split(',').map((t) => t.trim()).filter(Boolean);
} else if (process.env.SIP_TARGET || process.env.PHONE_NUMBER) {
  const n = Number(process.env.SIP_CONCURRENT_CALLS || 3);
  const base = process.env.SIP_TARGET || process.env.PHONE_NUMBER;
  for (let i = 0; i < n; i++) targets.push(base);
}

for (const key of ['username', 'password', 'server']) {
  if (!cfg[key]) {
    console.error(`Missing required environment variable for ${key}`);
    console.error('Required: SIP_USERNAME, SIP_PASSWORD, SIP_SERVER, and SIP_TARGET/SIP_TARGETS');
    process.exit(2);
  }
}
if (targets.length === 0) {
  console.error('No call targets configured: set SIP_TARGET or SIP_TARGETS');
  process.exit(2);
}

const MAIN_PROMPT = path.join(__dirname, 'ivr_prompts', 'main.ulaw');
const calls = new Map();
let finished = false;
let overallTimer = null;

function finish(code) {
  if (finished) return;
  finished = true;
  if (overallTimer) clearTimeout(overallTimer);
  for (const call of calls.values()) {
    try { call.rtpSession.stop(); } catch (e) {}
    if (call.hangupTimer) clearTimeout(call.hangupTimer);
    if (call.statsTimer) clearInterval(call.statsTimer);
  }
  console.log(`Exiting with code ${code} (${calls.size} call record(s) tracked)`);
  process.exit(code);
}

function log(call, event) {
  console.log(JSON.stringify({ call: call.index, target: call.target, event, elapsed_ms: call.answeredAt ? Date.now() - call.answeredAt : null }));
}

function makeSdp(call) {
  return [
    'v=0',
    'o=' + cfg.username + ' 0 ' + call.callId + ' IN IP4 ' + cfg.localIp,
    's=node.js-sip concurrent test',
    'c=IN IP4 ' + cfg.localIp,
    't=0 0',
    'm=audio ' + call.rtpSession.listen_port + ' RTP/AVP 0 8 101',
    'a=rtpmap:0 PCMU/8000',
    'a=rtpmap:8 PCMA/8000',
    'a=rtpmap:101 telephone-event/8000',
    'a=sendrecv',
  ].join('\r\n') + '\r\n';
}

function sendBye(call) {
  if (!call.peer || !call.peerHeaders) return;
  const byeHeaders = {
    'Via': { uri: { ip: cfg.localIp, port: client.transport.port }, branch: SIP.Builder.generateBranch() },
    'To': { contact: { username: call.target, ip: call.peer.ip, port: call.peer.port }, tag: call.peerHeaders.To.tag },
    'From': { contact: { username: cfg.username, ip: cfg.localIp, port: client.transport.port }, tag: call.peerHeaders.From.tag },
    'CSeq': { count: 2, method: 'BYE' },
    'Call-ID': call.callId,
    'Contact': { contact: { username: cfg.username, ip: cfg.localIp, port: client.transport.port } },
  };
  client.server_send(
    SIP.Builder.SIPMessageObject({
      method: 'BYE',
      requestUri: 'sip:' + call.target + '@' + call.peer.ip + ':' + call.peer.port,
      headers: byeHeaders,
    }),
    call.peer.ip,
    call.peer.port
  );
  log(call, 'BYE_SENT');
}

function teardownCall(call) {
  if (call.done) return;
  call.done = true;
  try { call.rtpSession.stop(); } catch (e) {}
  if (call.statsTimer) clearInterval(call.statsTimer);
  if (call.hangupTimer) clearTimeout(call.hangupTimer);
  const active = [...calls.values()].filter((c) => !c.done).length;
  console.log(`Call ${call.index} to ${call.target} finished (active calls remaining: ${active})`);
  if (active === 0) finish(0);
}

const client = new VOIP({
  type: 'client',
  auto_ack: false,
  username: cfg.username,
  register_password: cfg.password,
  register_ip: cfg.server,
  register_port: cfg.port,
  transport: {
    type: 'udp4',
    port: cfg.localPort,
    ip: cfg.localIp,
  },
}, (event) => {
  if (!event) return;

  if (event.type === 'REGISTERED') {
    console.log('Registered successfully');
    targets.forEach((target, index) => {
      setTimeout(() => placeCall(index, target), 250 + index * 100);
    });
    return;
  }

  if (event.type === 'REGISTER_FAILED') {
    console.error('Registration failed:', event.message && event.message.statusCode);
    finish(1);
    return;
  }

  if (event.type === 'CALL_FAILED') {
    console.error('Call failed:', JSON.stringify(event.message));
    const call = [...calls.values()].find((c) => !c.done);
    if (call) teardownCall(call);
    return;
  }
});

function placeCall(index, target) {
  const callId = `concurrent-${index}-${Date.now()}@${cfg.localIp}`;
  const call = {
    index,
    target,
    callId,
    done: false,
    answeredAt: 0,
    peer: null,
    peerHeaders: null,
    hangupTimer: null,
    statsTimer: null,
    rtpSession: null,
  };
  calls.set(callId, call);

  const rtpSession = (new RTP.SessionManager()).new_session({
    call_id: callId,
    sdp: [
      'v=0',
      'o=concurrent 0 1 IN IP4 ' + cfg.localIp,
      's=concurrent',
      'c=IN IP4 ' + cfg.localIp,
      't=0 0',
      'm=audio 9999 RTP/AVP 0 8 101',
      'a=rtpmap:0 PCMU/8000',
      'a=rtpmap:8 PCMA/8000',
      'a=rtpmap:101 telephone-event/8000',
    ].join('\r\n') + '\r\n',
    audio_file: MAIN_PROMPT,
    callback: (e) => {
      if (e && e.type === 'SESSION_STARTED') {
        log(call, 'RTP_STARTED ' + rtpSession.listen_ip + ':' + rtpSession.listen_port);
      }
    },
  });
  call.rtpSession = rtpSession;
  rtpSession.start();

  client.uac_init_call({
    to: target,
    ip: cfg.server,
    port: cfg.port,
    username: cfg.username,
    callId,
    from_tag: SIP.Builder.generateTag(),
    branch: SIP.Builder.generateBranch(),
    body: makeSdp(call),
    auto_ack: false,
    client_callback: (response) => {
      const statusCode = response && response.message && response.message.statusCode;
      const method = response && response.message && response.message.method;

      if (method === 'BYE') {
        log(call, 'REMOTE_BYE');
        teardownCall(call);
        return;
      }

      if (statusCode === 200) {
        call.answeredAt = Date.now();
        call.peerHeaders = SIP.Parser.ParseHeaders(response.message.headers);
        const contact = call.peerHeaders.Contact && call.peerHeaders.Contact.contact;
        call.peer = {
          ip: (contact && contact.ip) || cfg.server,
          port: (contact && contact.port) || cfg.port,
        };
        const to_uri = call.peerHeaders.To && call.peerHeaders.To.contact ? `sip:${call.peerHeaders.To.contact.username}@${call.peerHeaders.To.contact.ip}` : undefined;
        log(call, 'ANSWERED ' + call.peer.ip + ':' + call.peer.port);

        client.ack({
          to: target,
          ip: call.peer.ip,
          port: call.peer.port,
          to_uri,
          from: cfg.username,
          to_tag: call.peerHeaders.To.tag,
          from_tag: call.peerHeaders.From.tag,
          branch: call.peerHeaders.Via.branch,
          callId,
          cseq: 1,
          requestUri: 'sip:' + target + '@' + call.peer.ip + ':' + call.peer.port,
        });

        if (response.message && response.message.body) {
          try {
            rtpSession.update(response.message.body);
          } catch (e) {
            console.error('Could not update remote media endpoint:', e && e.message ? e.message : e);
          }
        }

        call.statsTimer = setInterval(() => {
          log(call, 'MEDIA_STATS ' + JSON.stringify({ inbound: rtpSession.rtpStats(), outbound: rtpSession.outboundStats() }));
        }, 5000);

        if (cfg.hangupAfterMs > 0) {
          call.hangupTimer = setTimeout(() => {
            sendBye(call);
            setTimeout(() => teardownCall(call), 1000);
          }, cfg.hangupAfterMs);
        }
      }
    },
  });
}

overallTimer = setTimeout(() => {
  console.error('Overall timeout reached');
  finish(calls.size === 0 ? 1 : 0);
}, cfg.timeout + 5000);

process.on('SIGINT', () => {
  console.log('Interrupted by user');
  for (const call of calls.values()) sendBye(call);
  setTimeout(() => finish(0), 1000);
});