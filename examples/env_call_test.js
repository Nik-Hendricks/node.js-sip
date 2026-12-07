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
const RTP = require('../RTP');
const utils = require('../utils.js');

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
  hangupAfterMs: Number(process.env.SIP_HANGUP_AFTER_MS || 0),
  audioFile: process.env.SIP_AUDIO_FILE || (fs.existsSync(require('path').join(__dirname, '..', 'sounds', 'test.ulaw'))
    ? require('path').join(__dirname, '..', 'sounds', 'test.ulaw')
    : require('path').join(__dirname, '..', 'sounds', 'test.mp3')),
};

// Calling our own registered number through the provider makes it loop the INVITE
// back to us: a full end-to-end test of register/auth/INVITE/200/ACK/RTP/BYE.
if (!cfg.target) cfg.target = cfg.username;

const required = ['username', 'password', 'server'];
for (const key of required) {
  if (!cfg[key]) {
    console.error('Missing required environment variable for ' + key);
    console.error('Required: SIP_USERNAME, SIP_PASSWORD, SIP_SERVER, SIP_TARGET or PHONE_NUMBER');
    process.exit(2);
  }
}

let acknowledged = false;
let finished = false;

function finish(code) {
  if (finished) return;
  finished = true;
  if (statsTimer) { clearInterval(statsTimer); statsTimer = null; }
  if (hangupTimer) { clearTimeout(hangupTimer); hangupTimer = null; }
  try { rtpSession.stop(); } catch (e) {}
  console.log('Exiting with code ' + code + ' (inbound RTP packets: ' + rtpSession.received_packets + ')');
  process.exit(code);
}

function makeSdp(callId) {
  return [
    'v=0',
    'o=' + cfg.username + ' 0 ' + callId + ' IN IP4 ' + cfg.localIp,
    's=node.js-sip env test',
    'c=IN IP4 ' + cfg.localIp,
    't=0 0',
    'm=audio ' + rtpSession.listen_port + ' RTP/AVP 0 8 101',
    'a=rtpmap:0 PCMU/8000',
    'a=rtpmap:8 PCMA/8000',
    'a=rtpmap:101 telephone-event/8000',
    'a=sendrecv',
  ].join('\r\n') + '\r\n';
}

const callId = 'env-test-' + Date.now();
let client = null;
let hangupTimer = null;
let statsTimer = null;
let answeredAt = 0;

function sendBye(dialog){
  // Callcentric routes in-dialog requests by Request-URI user: it must be the
  // remote target the provider issued (its INVITE Contact user), not the caller
  // URI or our registered user, or the edge answers 404 "Not here".
  const ruriUser = dialog.inviteContact ? dialog.inviteContact.username : dialog.remote_username;
  const ruriHost = dialog.inviteContact ? dialog.inviteContact.host : dialog.remote_ip;
  const ruriPort = dialog.inviteContact && dialog.inviteContact.port ? dialog.inviteContact.port : dialog.remote_port;
  // We are the callee leg: From is us (our dialog tag), To is the caller (their tag).
  const byeHeaders = {
    'Via': { uri: { ip: cfg.localIp, port: client.transport.port }, branch: SIP.Builder.generateBranch() },
    'To': { contact: { username: dialog.remote_username, ip: dialog.remote_ip }, tag: dialog.remote_tag },
    'From': { contact: { username: cfg.username, ip: cfg.localIp, port: client.transport.port }, tag: dialog.local_tag },
    'CSeq': { count: 2, method: 'BYE' },
    'Call-ID': callId,
    'Contact': { contact: { username: cfg.username, ip: cfg.localIp, port: client.transport.port } },
  };
  client.server_send(
    SIP.Builder.SIPMessageObject({
      method: 'BYE',
      requestUri: `sip:${ruriUser}@${ruriHost}${ruriPort ? ':' + ruriPort : ''}`,
      headers: byeHeaders,
    }),
    ruriHost,
    ruriPort
  );
  console.log('BYE sent ruri=sip:' + ruriUser + '@' + ruriHost);
  setTimeout(() => finish(0), 2000);
}

const rtpSession = new RTP.SessionManager().new_session({
  call_id: 'env-rtp-test',
  audio_file: cfg.audioFile,
  sdp: 'v=0\r\no=rtp 0 0 IN IP4 127.0.0.1\r\ns=rtp\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 9999 RTP/AVP 0\r\na=rtpmap:0 PCMU/8000\r\n',
  dtmf_callback: (event) => {
    console.log('DTMF detected:', event.digit, 'duration:', event.duration, 'end:', event.end);
  },
  callback: () => {},
});
rtpSession.start();
rtpSession.dtmf((event) => {
  console.log('DTMF event:', event.digit, 'end:', event.end);
});


function start_client(server_address){
client = new VOIP({
  type: 'client',
  username: cfg.username,
  register_password: cfg.password,
  register_ip: server_address,
  register_port: cfg.port,
  accept_sdp: makeSdp(callId),
  auto_ack: false,
  transport: {
    type: 'udp4',
    port: cfg.localPort,
    ip: cfg.localIp,
  },
}, (event) => {
  console.log('SIP event:', event && event.type, event && event.message && event.message.statusCode);

  if (event && event.type === 'REGISTERED') {
    console.log('Registered successfully');

    setTimeout(() => {
      client.uac_init_call({
        to: cfg.target,
        ip: server_address,
        port: cfg.port,
        username: cfg.username,
        callId,
        from_tag: SIP.Builder.generateTag(),
        branch: SIP.Builder.generateBranch(),
        body: makeSdp(callId),
        auto_ack: false,
        client_callback: (response) => {
          const statusCode = response && response.message && response.message.statusCode;
          const method = response && response.message && response.message.method;
          console.log('Call event:', statusCode || method);

          // Remote hung up: a BYE inside the dialog. The library auto-answers with
          // 200 OK; here we treat it as a clean call completion.
          if (response && (response.type === 'BYE' || method === 'BYE')) {
            console.log('Call ended by remote (BYE received); inbound RTP packets:', rtpSession.received_packets);
            if (hangupTimer) { clearTimeout(hangupTimer); hangupTimer = null; }
            setTimeout(() => finish(0), 500);
            return;
          }

          if (statusCode === 200 && !acknowledged) {
            acknowledged = true;
            const headers = SIP.Parser.ParseHeaders(response.message.headers);
            const contact = headers.Contact && headers.Contact.contact;
            const ip = (contact && contact.ip) || cfg.server;
            const port = (contact && contact.port) || cfg.port;
            // Remote dialog URI: take it from the To header of the 200 OK, NOT from
            // our own number. In-dialog requests (ACK/BYE) must carry the remote URI.
            const remote_username = headers.To && headers.To.contact ? headers.To.contact.username : cfg.target;
            const remote_host = headers.To && headers.To.contact ? headers.To.contact.ip : cfg.server;
            const remote_uri = `sip:${remote_username}@${remote_host}`;
            // In-dialog BYE Request-URI must use the provider's Contact user (the
            // remote target they issued); their edge routes in-dialog requests by
            // that user and answers 404 "Not here" for anything else.
            const bye_uri = contact ? `sip:${contact.username}@${contact.ip}${contact.port ? ':' + contact.port : ''}` : remote_uri;
            // Point the RTP session's outbound stream at the provider's media address
            // from the 200 OK SDP; without this we never send audio and the far side
            // tears the call down after its media timeout.
            const remote_sdp = response.sdp || response.message.body;
            if (typeof remote_sdp === 'string' && remote_sdp.indexOf('m=audio') !== -1) {
                rtpSession.sdp = remote_sdp;
                rtpSession.setAudioFile(rtpSession.audio_file); // restart outbound toward remote
                console.log('RTP outbound repointed to remote media');
            }
            const to_uri = headers.To && headers.To.contact ? `sip:${headers.To.contact.username}@${headers.To.contact.ip}` : undefined;
            // Pin in-dialog requests (ACK/BYE) to the same edge server that
            // handled the INVITE; the provider's DNS LB does not share dialog
            // state between edges, and per-send hostname resolution can land
            // the ACK on a different edge that rejects it.
            client.ack({
              to: cfg.target,
              ip: server_address,
              port: cfg.port,
              to_uri,
              from: cfg.username,
              to_tag: headers.To.tag,
              from_tag: headers.From.tag,
              callId,
              cseq: 1,
              requestUri: remote_uri,
            });
            console.log('ACK sent to ' + ip + ':' + port);

            if (cfg.hangupAfterMs > 0) {
              hangupTimer = setTimeout(() => {
                const byeHeaders = {
                  'Via': { uri: { ip: cfg.localIp, port: client.transport.port }, branch: SIP.Builder.generateBranch() },
                  'To': { contact: { username: remote_username, ip: remote_host }, tag: headers.To.tag },
                  'From': { contact: { username: cfg.username, ip: cfg.localIp, port: client.transport.port }, tag: headers.From.tag },
                  'CSeq': { count: 2, method: 'BYE' },
                  'Call-ID': callId,
                  'Contact': { contact: { username: cfg.username, ip: cfg.localIp, port: client.transport.port } },
                };
                client.server_send(
                  SIP.Builder.SIPMessageObject({
                    method: 'BYE',
                    requestUri: bye_uri,
                    headers: byeHeaders,
                  }),
                  ip,
                  port
                );
                console.log('BYE sent ruri=' + bye_uri);
                // Give the far side a moment to acknowledge, then exit cleanly.
                setTimeout(() => finish(0), 2000);
              }, cfg.hangupAfterMs);
            }
          }
        },
      });
    }, 250);
  }

  if (event && event.type === 'INCOMING_CALL') {
    // Provider looped the call back to our registered contact (self-loop test).
    // The library already sent 200 OK + ACK. Do NOT repoint RTP here: the
    // looped-back INVITE's SDP carries the provider's callee-leg media port, and
    // emitting a burst of RTP at it confuses the provider's media relay (it then
    // latches our soon-dead socket as the media destination and stops sending to
    // our advertised SDP port). The 200 OK for our outbound INVITE carries the
    // authoritative media address; repoint there only.
    const dialog = event.dialog;
    // Capture the provider's INVITE Contact: Callcentric expects it as the
    // Request-URI user of our in-dialog BYE (see sendBye).
    const inviteHeaders = event.message && event.message.headers ? SIP.Parser.ParseHeaders(event.message.headers) : null;
    if (inviteHeaders && inviteHeaders.Contact && inviteHeaders.Contact.contact) {
      dialog.inviteContact = { username: inviteHeaders.Contact.contact.username, host: inviteHeaders.Contact.contact.ip, port: inviteHeaders.Contact.contact.port };
    }
    console.log('Inbound call answered via provider self-loop from ' + dialog.remote_username);
    answeredAt = Date.now();
    statsTimer = setInterval(() => {
      console.log(JSON.stringify({event: 'media_stats', elapsed_ms: Date.now() - answeredAt, inbound: rtpSession.rtpStats(), outbound: rtpSession.outboundStats()}));
    }, 3000);
    if (cfg.hangupAfterMs > 0) {
      hangupTimer = setTimeout(() => sendBye(dialog), cfg.hangupAfterMs);
    }
    return;
  }

  if (event && event.type === 'REGISTER_FAILED') {
    console.error('Registration failed:', event.message && event.message.statusCode, event.message && event.message.statusText);
    finish(1);
  }
});
}

dns.lookup(cfg.server, (err, address) => {
  const server_address = (!err && address) ? address : cfg.server;
  if (server_address !== cfg.server) {
    console.log('Pinned provider ' + cfg.server + ' to ' + server_address + ' for consistent edge routing');
  }
  start_client(server_address);
});

setTimeout(() => {
  console.error('Test timed out');
  try { rtpSession.stop(); } catch (e) {}
  finish(1);
}, cfg.timeout + 5000);

process.on('SIGINT', () => {
  console.log('Interrupted by user');
  if (hangupTimer) clearTimeout(hangupTimer);
  try { rtpSession.stop(); } catch (e) {}
  finish(0);
});
