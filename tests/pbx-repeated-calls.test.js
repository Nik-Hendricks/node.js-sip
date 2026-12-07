'use strict';

// PBX robustness: multiple sequential calls must each get working DTMF,
// and a caller-side BYE must clean up state so the next call still works.
// Guards against session/socket teardown bugs (e.g. stop() killing the
// listener after call 1 so DTMF dies on call 2+).

const { test } = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const SIP = require('../SIP');
const VOIP = require('../index.js');

const PORT = 15481;
const CALLER = '2001';
const PASS = 'rootPassword';
const NUM_CALLS = 3;

function rfc2833Packet(eventCode, seq, timestamp) {
  const p = Buffer.alloc(16);
  p[0] = 0x80;
  p[1] = 101; // telephone-event PT
  p.writeUInt16BE(seq & 0xffff, 2);
  p.writeUInt32BE(timestamp >>> 0, 4);
  p.writeUInt32BE(0xdeadbeef, 8);
  p[12] = eventCode & 0xff;
  p[13] = 0x80; // E bit
  p.writeUInt16BE(160, 14);
  return p;
}

test(`PBX handles ${NUM_CALLS} sequential calls with DTMF hangup each time`, { timeout: 60000 }, async (t) => {
  let byeCount = 0;
  let finished = false;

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
  server.UserManager.addUser({ name: 'caller', extension: CALLER, username: CALLER, password: PASS });
  server.IVRManager.addIVR({ name: 'ivr', hangup_digits: ['0'] });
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
    if (d.type === 'BYE') {
      byeCount++;
      console.log(`BYE received from PBX (count: ${byeCount})`);
    }
    if (d.type === 'REGISTERED') {
      setTimeout(placeCall, 200);
    }
    if (d.type === 'REGISTER_FAILED') {
      finishTest(new Error('registration failed'));
    }
  });

  let callIndex = 0;
  function placeCall() {
    if (finished) return;
    if (callIndex >= NUM_CALLS) {
      finishTest();
      return;
    }
    callIndex++;
    const callId = `repeat-call-${callIndex}-${Date.now()}`;
    caller.uac_init_call({
      to: 'ivr',
      ip: '127.0.0.1',
      port: PORT,
      username: CALLER,
      callId,
      from_tag: SIP.Builder.generateTag(),
      branch: SIP.Builder.generateBranch(),
      body: 'v=0\r\no=caller 0 1 IN IP4 127.0.0.1\r\ns=caller\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 19100 RTP/AVP 0 101\r\na=rtpmap:0 PCMU/8000\r\na=rtpmap:101 telephone-event/8000\r\n',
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
            from: CALLER,
            to_tag: headers.To.tag,
            from_tag: headers.From.tag,
            branch: headers.Via.branch,
            callId,
            cseq: 1,
            requestUri: 'sip:ivr@127.0.0.1:' + PORT,
          });
          if (rtpPort) {
            // Press 0 for this call.
            const sock = dgram.createSocket('udp4');
            sock.bind(0, '0.0.0.0', () => {
              for (let i = 0; i < 2; i++) {
                sock.send(rfc2833Packet(0, 100 + i, 1000 + i * 160), rtpPort, rtpIp, () => {});
              }
              setTimeout(() => sock.close(), 300);
            });
          }
        }
      },
    });
    // Wait between calls so BYE/counters settle.
    setTimeout(placeCall, 2500);
  }

  const deadline = setTimeout(() => {
    finishTest(new Error(`expected ${NUM_CALLS} BYEs, got ${byeCount}`));
  }, NUM_CALLS * 2500 + 8000);

  function finishTest(err) {
    if (finished) return;
    finished = true;
    clearTimeout(deadline);
    try { caller.transport.close(); } catch (e) {}
    try { server.transport.close(); } catch (e) {}
    try { server.internal_uac.transport.close(); } catch (e) {}
    if (err) throw err;
    assert.ok(byeCount >= NUM_CALLS, `expected >=${NUM_CALLS} BYEs (hangup after DTMF 0 on every call), got ${byeCount}`);
    setImmediate(() => process.exit(0));
  }
});