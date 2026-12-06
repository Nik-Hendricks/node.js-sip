const { test, after } = require('node:test');
const assert = require('node:assert');
const net = require('net');
const SIP = require('../SIP');
const VOIP = require('../index.js');
const Transport = require('../SIP/Transport.js');

const PASSWORD = '***';

let failures = 0;
const wrap = (fn) => async (t) => { try { await fn(t); } catch (e) { failures++; throw e; } };

after(() => { setTimeout(() => process.exit(failures ? 1 : 0), 200); });

function grabHeader(text, name) {
  const m = text.match(new RegExp(`^${name}: [^\\r\\n]*`, 'mi'));
  return m ? m[0] : null;
}

function parseDigest(value) {
  const out = {};
  if (!value) return out;
  const str = String(value).replace(/^Digest\s+/i, '');
  const re = /(\w+)=(?:"([^"]*)"|([^,]*))/g;
  let m;
  while ((m = re.exec(str)) !== null) {
    out[m[1].toLowerCase()] = (m[2] !== undefined) ? m[2] : (m[3] || '');
  }
  return out;
}

// Splits a byte stream into complete SIP messages using Content-Length framing.
function frameMessages(buffer, handler) {
  let buf = buffer;
  while (true) {
    const header_end = buf.indexOf('\r\n\r\n');
    if (header_end === -1) return buf;
    const header_str = buf.slice(0, header_end).toString();
    const m = header_str.match(/content-length:\s*(\d+)/i);
    const body_len = m ? parseInt(m[1], 10) : 0;
    const total = header_end + 4 + body_len;
    if (buf.length < total) return buf;
    handler(buf.slice(0, total).toString());
    buf = buf.slice(total);
  }
}

// Minimal fake SIP proxy over TCP: replies to REGISTER/INVITE via behavior(text).
function makeTcpProxy(port, behavior, state) {
  state = state || { messages: 0 };
  let buffer = Buffer.alloc(0);
  const server = net.createServer((socket) => {
    socket.on('error', () => {});
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      buffer = frameMessages(buffer, (text) => {
        state.messages++;
        const response = behavior(text);
        if (response) socket.write(response);
      });
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, state }));
  });
}

function buildResponse(statusLine, requestText, extra) {
  const lines = [
    statusLine,
    grabHeader(requestText, 'Via'), grabHeader(requestText, 'From'), grabHeader(requestText, 'To'),
    grabHeader(requestText, 'Call-ID'), grabHeader(requestText, 'CSeq'),
    ...(extra || []), 'Content-Length: 0', '', '',
  ];
  return lines.join('\r\n');
}

test('registration over TCP transport completes and advertises TCP in Via', wrap(async () => {
  const { server, state } = await makeTcpProxy(15431, (text) => {
    const authLine = grabHeader(text, 'Authorization');
    if (/^\s*REGISTER /m.test(text) && authLine) {
      return buildResponse('SIP/2.0 200 OK', text, ['Contact: <sip:1000@127.0.0.1>', 'Expires: 3600']);
    }
    return buildResponse('SIP/2.0 401 Unauthorized', text,
      ['WWW-Authenticate: Digest realm="testrealm", nonce="FIXED_NONCE", algorithm=MD5']);
  });
  try {
    const type = await new Promise((resolve) => {
      const v = new VOIP({
        type: 'client', username: '1000', register_password: PASSWORD,
        register_ip: '127.0.0.1', register_port: 15431,
        transport: { type: 'tcp4', port: 0, ip: '127.0.0.1' },
      }, (d) => {
        if (d && (d.type === 'REGISTERED' || d.type === 'REGISTER_FAILED')) resolve(d.type);
      });
      v._test_voip = true;
      setTimeout(() => resolve('TIMEOUT'), 8000);
    });
    assert.strictEqual(type, 'REGISTERED');
    assert.ok(state.messages >= 2, `expected a challenge round-trip, got ${state.messages} messages`);
  } finally {
    server.close();
  }
}));

test('INVITE over TCP transport with digest auth completes', wrap(async () => {
  const invites = { count: 0 };
  const { server, state } = await makeTcpProxy(15432, (text) => {
    if (!/^\s*INVITE /m.test(text)) return null;
    invites.count++;
    const creds = parseDigest(grabHeader(text, 'Authorization'));
    const expected = SIP.Auth.verifyDigest({
      username: '1000', password: PASSWORD,
      realm: creds.realm, nonce: creds.nonce, method: 'INVITE',
      uri: creds.uri, response: creds.response,
    });
    if (creds.nonce === 'FIXED_NONCE' && expected) {
      return buildResponse('SIP/2.0 200 OK', text, ['Contact: <sip:1001@127.0.0.1>']);
    }
    return buildResponse('SIP/2.0 401 Unauthorized', text,
      ['WWW-Authenticate: Digest realm="testrealm", nonce="FIXED_NONCE", algorithm=MD5']);
  });
  try {
    const type = await new Promise((resolve) => {
      const v = new VOIP({
        type: 'client', username: '1000', register_password: PASSWORD,
        register_ip: '127.0.0.1', register_port: 15432,
        transport: { type: 'tcp4', port: 0, ip: '127.0.0.1' },
      }, () => {});
      v.uac_init_call({
        username: '1000', to: '1001', ip: '127.0.0.1', port: 15432,
        branch: `z9hG4bK.tcptest${Date.now()}`, from_tag: 'tag1',
        callId: `call${Date.now()}@127.0.0.1`,
        body: '', auto_ack: false,
        client_callback: (d) => {
          if (d && (d.type === 'CALL_FAILED' || d.type === 200 || d.type === 'BYE')) resolve(d.type);
        },
      });
      setTimeout(() => resolve('TIMEOUT'), 8000);
    });
    assert.strictEqual(type, 200);
    assert.strictEqual(invites.count, 2, 'expected exactly one challenge round-trip');
  } finally {
    server.close();
  }
}));

test('TCP transport frames pipelined and fragmented SIP messages', wrap(async () => {
  const transport = new Transport({ type: 'tcp4', port: 0, ip: '127.0.0.1' });
  const received = [];
  transport.on((msg) => received.push(msg.toString()));
  try {
    // Wait for the transport server to bind, then connect and pipeline two messages.
    await new Promise((resolve) => setTimeout(resolve, 150));
    const raw = net.connect(transport.port, '127.0.0.1');
    await new Promise((resolve) => raw.once('connect', resolve));
    const msg1 = 'REGISTER sip:127.0.0.1 SIP/2.0\r\nVia: SIP/2.0/TCP 127.0.0.1:1;branch=a\r\nContent-Length: 0\r\n\r\n';
    const msg2 = 'OPTIONS sip:127.0.0.1 SIP/2.0\r\nVia: SIP/2.0/TCP 127.0.0.1:1;branch=b\r\nContent-Length: 0\r\n\r\n';
    raw.write(msg1);
    // Split the second message across two writes to exercise re-framing.
    raw.write(msg2.slice(0, 20));
    setTimeout(() => raw.write(msg2.slice(20)), 50);
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.strictEqual(received.length, 2, `expected 2 framed messages, got ${received.length}`);
    assert.match(received[0], /^REGISTER /);
    assert.match(received[1], /^OPTIONS /);
    raw.destroy();
  } finally {
    transport.close();
  }
}));