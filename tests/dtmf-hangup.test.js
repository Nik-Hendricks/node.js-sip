'use strict';

// End-to-end: caller dials the PBX IVR, presses 0 (RFC 2833), and the PBX
// must actually hang the call up (send BYE to the caller) instead of leaving
// the call sitting there with dead audio.

const { test } = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const SIP = require('../SIP');
const VOIP = require('../index.js');

const PORT = 15381;
const CALLER = '2000';
const PASS = 'rootPassword';

function rfc2833Packet(eventCode, seq, timestamp) {
  const p = Buffer.alloc(16);
  p[0] = 0x80;                 // V=2, no CC
  p[1] = 101;                  // PT 101 = telephone-event
  p.writeUInt16BE(seq & 0xffff, 2);
  p.writeUInt32BE(timestamp >>> 0, 4);
  p.writeUInt32BE(0xdeadbeef, 8); // SSRC
  p[12] = eventCode & 0xff;    // event
  p[13] = 0x80;                // E bit set
  p.writeUInt16BE(160, 14);    // duration
  return p;
}

test('pressing 0 during an IVR prompt hangs the call up (BYE sent to caller)', { timeout: 20000 }, async (t) => {
  let byeReceived = false;
  let byeTimer = null;

  const server = new VOIP({
    type: 'server',
    transport: { type: 'udp4', port: PORT, ip: '127.0.0.1' },
  }, (d) => {
    if (!d) return;
    if (d.type === 'REGISTER' && d.message) return server.uas_handle_registration(d.message, () => {});
    if (d.type === 'INVITE' && d.message) return server.uas_handle_invite(d.message, () => {});
    if (d.type === 'ACK' && d.message) return server.uas_handle_ack(d.message, () => {});
    if (d.type === 'BYE' && d.message) return server.uas_handle_bye(d.message, () => {});
  });
  server.UserManager.addUser({ name: 'caller', extension: CALLER, username: CALLER, password: PASS });
  server.IVRManager.addIVR({ name: 'ivr' });
  server.Router.addRoute({ name: 'ivr route', type: 'VOIP/IVR', match: '^ivr$', endpoint: 'ivr' });

  const caller = new VOIP({
    type: 'client',
    username: CALLER,
    register_password: PASS,
    register_ip: '127.0.0.1',
    register_port: PORT,
    transport: { type: 'udp4', port: 0, ip: '127.0.0.1' },
  }, (d) => {
    if (!d || finished) return;
    // In-dialog requests (like the PBX's BYE) route through the outer callback.
    if (d.type === 'BYE') {
      byeReceived = true;
      clearTimeout(byeTimer);
      finishTest();
      return;
    }
    if (d.type === 'REGISTERED') {
      setTimeout(() => {
        caller.uac_init_call({
          to: 'ivr',
          ip: '127.0.0.1',
          port: PORT,
          username: CALLER,
          callId: 'dtmf-hangup-call',
          from_tag: SIP.Builder.generateTag(),
          branch: SIP.Builder.generateBranch(),
          body: 'v=0\r\no=caller 0 1 IN IP4 127.0.0.1\r\ns=caller\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 19000 RTP/AVP 0 101\r\na=rtpmap:0 PCMU/8000\r\na=rtpmap:101 telephone-event/8000\r\n',
          client_callback: (m) => {
            if (m && m.message && m.message.statusCode === 200) {
              // Parse the PBX SDP to find where its RTP/DTMF listener lives.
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
                from: CALLER,
                to_tag: headers.To.tag,
                from_tag: headers.From.tag,
                branch: headers.Via.branch,
                callId: 'dtmf-hangup-call',
                cseq: 1,
                requestUri: 'sip:ivr@127.0.0.1:' + PORT,
              });
              if (rtpPort) {
                // Press 0: event code 0, E bit set.
                const sock = dgram.createSocket('udp4');
                sock.bind(0, '0.0.0.0', () => {
                  for (let i = 0; i < 2; i++) {
                    sock.send(rfc2833Packet(0, 100 + i, 1000 + i * 160), rtpPort, rtpIp, () => {});
                  }
                  setTimeout(() => sock.close(), 500);
                });
              }
            }
            if (m && m.message && m.message.method === 'BYE') {
              byeReceived = true;
              clearTimeout(byeTimer);
              done();
            }
          },
        });
      }, 300);
    }
    if (d.type === 'REGISTER_FAILED') {
      finishTest(new Error('registration failed'));
    }
  });

  let finished = false;
  function finishTest(err) {
    if (finished) return;
    finished = true;
    clearTimeout(byeTimer);
    // Close everything so the test process can exit cleanly.
    try { caller.transport.close(); } catch (e) {}
    try { server.transport.close(); } catch (e) {}
    try { server.internal_uac.transport.close(); } catch (e) {}
    if (err) {
      throw err;
    }
    assert.ok(byeReceived, 'PBX never sent a BYE after DTMF 0 was pressed');
    // Registration retry timers would otherwise keep the process alive.
    setImmediate(() => process.exit(0));
  }

  byeTimer = setTimeout(() => {
    finishTest(new Error('PBX never sent a BYE after DTMF 0 was pressed'));
  }, 8000);
});