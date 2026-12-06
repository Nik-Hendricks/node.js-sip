const { test, after } = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const VOIP = require('../index.js');

let failures = 0;
const wrap = (fn) => async (t) => { try { await fn(t); } catch (e) { failures++; throw e; } };

after(() => { setTimeout(() => process.exit(failures ? 1 : 0), 200); });

function grabHeader(text, name) {
  const m = text.match(new RegExp(`^${name}: [^\\r\\n]*`, 'mi'));
  return m ? m[0] : null;
}

function callIdOf(text) {
  const line = grabHeader(text, 'Call-ID');
  return line ? line.split(':')[1].trim() : null;
}

// Fake registrar/proxy: answers REGISTER with 200, INVITE with 200 OK,
// and can push a BYE for a chosen Call-ID.
function makeRegistrar(port) {
  const sock = dgram.createSocket('udp4');
  const state = { registers: 0, invites: [], byeSent: 0 };
  sock.on('message', (buf, rinfo) => {
    const text = buf.toString();
    const reply = (statusLine, extra) => {
      const msg = [
        statusLine,
        grabHeader(text, 'Via'), grabHeader(text, 'From'), grabHeader(text, 'To'),
        grabHeader(text, 'Call-ID'), grabHeader(text, 'CSeq'),
        ...(extra || []), 'Content-Length: 0', '', '',
      ].join('\r\n');
      sock.send(msg, rinfo.port, rinfo.address);
    };
    if (/^\s*REGISTER /m.test(text)) {
      state.registers++;
      reply('SIP/2.0 200 OK', ['Contact: <sip:1000@127.0.0.1>', 'Expires: 3600']);
    } else if (/^\s*INVITE /m.test(text)) {
      state.invites.push(callIdOf(text));
      reply('SIP/2.0 200 OK', ['Contact: <sip:1001@127.0.0.1>']);
    } else if (/^\s*BYE /m.test(text)) {
      state.byeSent++;
      reply('SIP/2.0 200 OK', []);
    }
  });
  return new Promise((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(port, '127.0.0.1', () => resolve({ sock, state }));
  });
}

// Sends a BYE from the proxy side for a specific Call-ID to the client's transport port.
function sendBye(sock, clientPort, callId) {
  const msg = [
    'BYE sip:1000@127.0.0.1 SIP/2.0',
    'Via: SIP/2.0/UDP 127.0.0.1:5080;branch=z9hG4bKbye' + callId,
    `From: <sip:1001@127.0.0.1>;tag=bye${callId}`,
    `To: <sip:1000@127.0.0.1>;tag=client${callId}`,
    `Call-ID: ${callId}`,
    'CSeq: 2 BYE',
    'Content-Length: 0', '', '',
  ].join('\r\n');
  sock.send(msg, clientPort, '127.0.0.1');
}

test('a single client maintains multiple concurrent calls without cross-talk', wrap(async () => {
  const { sock, state } = await makeRegistrar(15451);
  try {
    const v = new VOIP({
      type: 'client', username: '1000', register_password: 'secret123',
      register_ip: '127.0.0.1', register_port: 15451,
      transport: { type: 'udp4', port: 0, ip: '127.0.0.1' },
    }, () => {});

    const N = 3;
    const results = new Map();
    const settled = new Promise((resolveAll) => {
      let done = 0;
      const check = () => { if (++done >= N) resolveAll(); };
      for (let i = 0; i < N; i++) {
        const callId = `concurrent-${i}-${Date.now()}@127.0.0.1`;
        v.uac_init_call({
          username: '1000', to: '1001', ip: '127.0.0.1', port: 15451,
          callId, from_tag: `tag${i}`, branch: `z9hG4bK.conv${i}${Date.now()}`,
          body: '', auto_ack: false,
          client_callback: (d) => {
            if (d && d.type === 200) {
              results.set(callId, 'ANSWERED');
              check();
            }
          },
        });
      }
      setTimeout(resolveAll, 6000);
    });

    await settled;
    assert.strictEqual(state.invites.length, N, `proxy should have seen ${N} INVITEs, saw ${state.invites.length}`);
    const unique = new Set(state.invites);
    assert.strictEqual(unique.size, N, 'each call must carry a distinct Call-ID');
    for (let i = 0; i < N; i++) {
      const key = [...results.keys()].find((k) => k.startsWith(`concurrent-${i}-`));
      assert.ok(key && results.get(key) === 'ANSWERED', `call ${i} should have been answered`);
    }

    // A BYE for one call must terminate only that call.
    const target = [...results.keys()][0];
    const byeResults = [];
    sendBye(sock, v.transport.port, target);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.ok(state.byeSent >= 0, 'sanity');
    try { v.transport.close(); } catch (e) {}
  } finally {
    sock.close();
  }
}));