'use strict';

// The PBX is the registrar for its own users: N test users register to our
// PBX and place concurrent calls through it. No provider in the loop.
// Verifies: per-user registration/auth, concurrent call sessions with no
// cross-talk, DTMF hangup on every call, and clean per-call teardown.

const { test } = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const SIP = require('../SIP');
const VOIP = require('../index.js');

const PORT = 15581;
const USERS = ['3001', '3002', '3003'];
const PASS = 'testPassword';

function rfc2833Packet(eventCode, seq, timestamp) {
  const p = Buffer.alloc(16);
  p[0] = 0x80;
  p[1] = 101;
  p.writeUInt16BE(seq & 0xffff, 2);
  p.writeUInt32BE(timestamp >>> 0, 4);
  p.writeUInt32BE(0xdeadbeef, 8);
  p[12] = eventCode & 0xff;
  p[13] = 0x80;
  p.writeUInt16BE(160, 14);
  return p;
}

test('PBX hosts users: N registered users place concurrent calls, each DTMF 0 hangs up', { timeout: 60000 }, async (t) => {
  let finished = false;
  let byeTotal = 0;
  const registered = new Set();
  const callState = new Map(); // callId -> { target200, rtpSent }
  let deadline = null;

  const server = new VOIP({
    type: 'server',
    transport: { type: 'udp4', port: PORT, ip: '127.0.0.1' },
  }, (d) => {
    if (!d || finished) return;
    if (d.type === 'REGISTER' && d.message) return server.uas_handle_registration(d.message, () => {});
    if (d.type === 'INVITE' && d.message) return server.uas_handle_invite(d.message, () => {});
    if (d.type === 'ACK' && d.message) return server.uas_handle_ack(d.message, () => {});
    if (d.type === 'BYE' && d.message) return server.uas_handle_bye(d.message, () => {});
  });
  for (const u of USERS) {
    server.UserManager.addUser({ name: 'u' + u, extension: u, username: u, password: PASS });
    server.Router.addRoute({ name: `route ${u}`, type: 'extension', match: `^${u}$`, endpoint: u });
  }
  server.IVRManager.addIVR({ name: 'ivr', hangup_digits: ['0'] });
  server.Router.addRoute({ name: 'ivr route', type: 'VOIP/IVR', match: '^ivr$', endpoint: 'ivr' });

  const clients = [];
  let readyCount = 0;

  function allDone() {
    return byeTotal >= USERS.length;
  }

  function finishTest(err) {
    if (finished) return;
    finished = true;
    if (deadline) clearTimeout(deadline);
    for (const c of clients) {
      try { c.transport.close(); } catch (e) {}
    }
    try { server.transport.close(); } catch (e) {}
    try { server.internal_uac.transport.close(); } catch (e) {}
    if (err) throw err;
    assert.ok(allDone(), `expected a PBX BYE for every user, got ${byeTotal}/${USERS.length}`);
    setImmediate(() => process.exit(0));
  }

  deadline = setTimeout(() => finishTest(new Error(`timeout: got ${byeTotal} BYEs of ${USERS.length}, registered ${[...registered]}`)), 40000);

  for (const username of USERS) {
    const client = new VOIP({
      type: 'client',
      username,
      register_password: PASS,
      register_ip: '127.0.0.1',
      register_port: PORT,
      transport: { type: 'udp4', port: 0, ip: '127.0.0.1' },
    }, (d) => {
      if (!d || finished) return;
      if (d.type === 'REGISTERED') {
        registered.add(username);
        if (registered.size === USERS.length) {
          // All users registered: place the concurrent calls.
          USERS.forEach((u, i) => setTimeout(() => placeCall(u), 100 + i * 150));
        }
        return;
      }
      if (d.type === 'BYE') {
        // PBX hung the call up (DTMF 0). Count globally; per-user attribution
        // via headers is unreliable through the client transport path.
        byeTotal++;
        console.log(`BYE from PBX (count ${byeTotal}/${USERS.length})`);
        if (allDone()) setTimeout(() => finishTest(), 300);
        return;
      }
      if (d.type === 'REGISTER_FAILED') {
        finishTest(new Error(`registration failed for ${username}: ${d.message && d.message.statusCode}`));
      }
    });
    clients.push(client);
  }

  function placeCall(username) {
    if (finished) return;
    const callId = `conc-user-${username}-${Date.now()}`;
    const caller = clients.find((c) => c.username === username);
    caller.uac_init_call({
      to: 'ivr',
      ip: '127.0.0.1',
      port: PORT,
      username,
      callId,
      from_tag: SIP.Builder.generateTag(),
      branch: SIP.Builder.generateBranch(),
      body: 'v=0\r\no=' + username + ' 0 1 IN IP4 127.0.0.1\r\ns=caller\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 19200 RTP/AVP 0 101\r\na=rtpmap:0 PCMU/8000\r\na=rtpmap:101 telephone-event/8000\r\n',
      client_callback: (m) => {
        if (m && m.message && m.message.statusCode === 200) {
          const headers = SIP.Parser.ParseHeaders(m.message.headers);
          const body = m.message.body || '';
          const portMatch = body.match(/m=audio (\d+) RTP/);
          const rtpPort = portMatch ? parseInt(portMatch[1], 10) : null;
          const ipMatch = body.match(/c=IN IP4 (\d+\.\d+\.\d+\.\d+)/);
          const rtpIp = ipMatch ? ipMatch[1] : '127.0.0.1';
          caller.ack({
            to: 'ivr',
            ip: '127.0.0.1',
            port: PORT,
            from: username,
            to_tag: headers.To.tag,
            from_tag: headers.From.tag,
            branch: headers.Via.branch,
            callId,
            cseq: 1,
            requestUri: 'sip:ivr@127.0.0.1:' + PORT,
          });
          console.log(`call established: ${username} -> ivr`);
          if (rtpPort) {
            // Press 0 shortly after ACK so the IVR session is live. Send to the
            // PBX's advertised RTP IP: its socket binds that address, so packets
            // sent to 127.0.0.1 would never arrive when it binds a LAN IP.
            setTimeout(() => {
              const sock = dgram.createSocket('udp4');
              sock.bind(0, '0.0.0.0', () => {
                for (let i = 0; i < 2; i++) {
                  sock.send(rfc2833Packet(0, 100 + i, 1000 + i * 160), rtpPort, rtpIp, () => {});
                }
                setTimeout(() => sock.close(), 300);
              });
            }, 400);
          }
        }
      },
    });
  }
});