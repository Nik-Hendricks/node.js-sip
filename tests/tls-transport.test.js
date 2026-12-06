const { test, after } = require('node:test');
const assert = require('node:assert');
const tls = require('node:tls');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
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

// Generates a self-signed cert/key pair for test servers.
function makeCert() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sip-tls-test-'));
  const keyPath = path.join(dir, 'key.pem');
  const certPath = path.join(dir, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath, '-days', '1', '-nodes', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1', '-addext', 'basicConstraints=critical,CA:TRUE'], { stdio: 'ignore' });
  return { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath), certPem: fs.readFileSync(certPath).toString() };
}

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

// Minimal fake SIP registrar over TLS.
function makeTlsRegistrar(port, cert, behavior) {
  const state = { messages: [] };
  const server = tls.createServer({ key: cert.key, cert: cert.cert }, (socket) => {
    socket.on('error', () => {});
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      buffer = frameMessages(buffer, (text) => {
        state.messages.push(text);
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
  return [
    statusLine,
    grabHeader(requestText, 'Via'), grabHeader(requestText, 'From'), grabHeader(requestText, 'To'),
    grabHeader(requestText, 'Call-ID'), grabHeader(requestText, 'CSeq'),
    ...(extra || []), 'Content-Length: 0', '', '',
  ].join('\r\n');
}

test('registration over TLS transport completes with self-signed certificates', wrap(async () => {
  const cert = makeCert();
  const { server, state } = await makeTlsRegistrar(15471, cert, (text) => {
    if (/^\s*REGISTER /m.test(text) && grabHeader(text, 'Authorization')) {
      return buildResponse('SIP/2.0 200 OK', text, ['Contact: <sip:1000@127.0.0.1>', 'Expires: 3600']);
    }
    if (/^\s*REGISTER /m.test(text)) {
      return buildResponse('SIP/2.0 401 Unauthorized', text,
        ['WWW-Authenticate: Digest realm="testrealm", nonce="FIXED_NONCE", algorithm=MD5']);
    }
    return null;
  });
  try {
    const type = await new Promise((resolve) => {
      const v = new VOIP({
        type: 'client', username: '1000', register_password: PASSWORD,
        register_ip: '127.0.0.1', register_port: 15471,
        transport: { type: 'tls4', port: 0, ip: '127.0.0.1', tls: { rejectUnauthorized: false } },
      }, (d) => {
        if (d && (d.type === 'REGISTERED' || d.type === 'REGISTER_FAILED')) resolve(d.type);
      });
      setTimeout(() => resolve('TIMEOUT'), 8000);
    });
    assert.strictEqual(type, 'REGISTERED');
    assert.ok(state.messages.length >= 2, 'expected a challenge round-trip');
    assert.match(state.messages[0], /Via: SIP\/2\.0\/TLS/, 'Via must advertise TLS');
  } finally {
    server.close();
  }
}));

test('TLS client verifies the server when a CA is configured', wrap(async () => {
  const cert = makeCert();
  const { server, state } = await makeTlsRegistrar(15472, cert, (text) => {
    if (/^\s*REGISTER /m.test(text) && grabHeader(text, 'Authorization')) {
      return buildResponse('SIP/2.0 200 OK', text, ['Contact: <sip:1000@127.0.0.1>', 'Expires: 3600']);
    }
    if (/^\s*REGISTER /m.test(text)) {
      return buildResponse('SIP/2.0 401 Unauthorized', text,
        ['WWW-Authenticate: Digest realm="testrealm", nonce="FIXED_NONCE", algorithm=MD5']);
    }
    return null;
  });
  try {
    const type = await new Promise((resolve) => {
      const v = new VOIP({
        type: 'client', username: '1000', register_password: PASSWORD,
        register_ip: '127.0.0.1', register_port: 15472,
        transport: { type: 'tls4', port: 0, ip: '127.0.0.1', tls: { ca: cert.certPem } },
      }, (d) => {
        if (d && (d.type === 'REGISTERED' || d.type === 'REGISTER_FAILED')) resolve(d.type);
      });
      setTimeout(() => resolve('TIMEOUT'), 8000);
    });
    assert.strictEqual(type, 'REGISTERED', 'CA-pinned client should complete registration');
  } finally {
    server.close();
  }
}));

test('TLS transport frames pipelined SIP messages', wrap(async () => {
  const transport = new Transport({ type: 'tls4', port: 0, ip: '127.0.0.1' });
  const received = [];
  transport.on((msg) => received.push(msg.toString()));
  try {
    await new Promise((resolve) => setTimeout(resolve, 200));
    const creds = transport._tls_credentials();
    const raw = tls.connect({
      host: '127.0.0.1', port: transport.port, servername: '127.0.0.1',
      rejectUnauthorized: false,
    });
    await new Promise((resolve) => raw.once('secureConnect', resolve));
    const msg1 = 'REGISTER sip:127.0.0.1 SIP/2.0\r\nVia: SIP/2.0/TLS 127.0.0.1:1;branch=a\r\nContent-Length: 0\r\n\r\n';
    const msg2 = 'OPTIONS sip:127.0.0.1 SIP/2.0\r\nVia: SIP/2.0/TLS 127.0.0.1:1;branch=b\r\nContent-Length: 0\r\n\r\n';
    raw.write(msg1);
    raw.write(msg2.slice(0, 15));
    setTimeout(() => raw.write(msg2.slice(15)), 50);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.strictEqual(received.length, 2, `expected 2 framed messages, got ${received.length}`);
    raw.destroy();
  } finally {
    transport.close();
  }
}));