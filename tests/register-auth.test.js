const { test, after } = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const SIP = require('../SIP');
const VOIP = require('../index.js');

const PASSWORD = '***';

let failures = 0;
const wrap = (fn) => async (t) => { try { await fn(t); } catch (e) { failures++; throw e; } };

after(() => { setTimeout(() => process.exit(failures ? 1 : 0), 200); });

function grabHeader(text, name) {
  const m = text.match(new RegExp(`^${name}: [^\\r\\n]*`, 'mi'));
  return m ? m[0] : null;
}

// Parses a Digest credential string into a lowercased key map.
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

function verifyClientDigest(creds) {
  return SIP.Auth.verifyDigest({
    username: '1000', password: PASSWORD,
    realm: creds.realm, nonce: creds.nonce, method: 'REGISTER',
    uri: creds.uri, response: creds.response,
    qop: creds.qop, cnonce: creds.cnonce, nc: creds.nc,
  });
}

// Minimal fake registrar: replies via behavior({registers, creds, hasAuth, issueNonce}).
function makeRegistrar(port, behavior) {
  const sock = dgram.createSocket('udp4');
  const state = { registers: 0, nonceCounter: 0 };
  state.issueNonce = () => `NONCE${++state.nonceCounter}`;
  sock.on('message', (buf, rinfo) => {
    const text = buf.toString();
    if (!/^\s*REGISTER /m.test(text)) return;
    state.registers++;
    const authLine = grabHeader(text, 'Authorization');
    const creds = parseDigest(authLine);
    const result = behavior({ state, creds, hasAuth: !!authLine });
    let statusLine;
    const extra = [];
    if (result.status === 200) {
      statusLine = 'SIP/2.0 200 OK';
      extra.push('Contact: <sip:1000@127.0.0.1>', 'Expires: 3600');
    } else {
      statusLine = 'SIP/2.0 401 Unauthorized';
      extra.push(`WWW-Authenticate: ${result.challenge}`);
    }
    const msg = [
      statusLine,
      grabHeader(text, 'Via'), grabHeader(text, 'From'), grabHeader(text, 'To'),
      grabHeader(text, 'Call-ID'), grabHeader(text, 'CSeq'),
      ...extra, 'Content-Length: 0', '', '',
    ].join('\r\n');
    sock.send(msg, rinfo.port, rinfo.address);
  });
  return new Promise((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(port, '127.0.0.1', () => resolve({ sock, state }));
  });
}

// Drives a VOIP client registration and resolves with the final callback type.
function registerClient(port, extraProps) {
  return new Promise((resolve) => {
    const v = new VOIP({
      type: 'client', username: '1000', register_password: PASSWORD,
      register_ip: '127.0.0.1', register_port: port,
      transport: { type: 'udp4', port: 0, ip: '127.0.0.1' },
      ...extraProps,
    }, (d) => {
      if (d && (d.type === 'REGISTERED' || d.type === 'REGISTER_FAILED')) {
        resolve({ type: d.type, v });
      }
    });
    setTimeout(() => resolve({ type: 'TIMEOUT', v }), 8000);
  });
}

test('registrar with qop=auth challenge: correct digest registers', wrap(async () => {
  const { sock, state } = await makeRegistrar(15411, ({ creds, hasAuth }) => {
    const valid = hasAuth && verifyClientDigest(creds);
    return valid
      ? { status: 200 }
      : { status: 401, challenge: 'Digest realm="testrealm", nonce="FIXED_NONCE", algorithm=MD5, qop="auth"' };
  });
  const { type, v } = await registerClient(15411);
  try {
    assert.strictEqual(type, 'REGISTERED');
    assert.strictEqual(state.registers, 2, 'expected exactly one challenge round-trip');
  } finally {
    try { v.transport.close(); } catch (e) {}
    sock.close();
  }
}));

test('registrar re-issuing the same nonce fails fast instead of burning the retry budget', wrap(async () => {
  const { sock, state } = await makeRegistrar(15412, () => ({
    status: 401, challenge: 'Digest realm="testrealm", nonce="SAME_NONCE", algorithm=MD5',
  }));
  const { type, v } = await registerClient(15412);
  try {
    assert.strictEqual(type, 'REGISTER_FAILED');
    assert.ok(state.registers <= 3, `expected fast-fail (<=3 REGISTERs), got ${state.registers}`);
  } finally {
    try { v.transport.close(); } catch (e) {}
    sock.close();
  }
}));

test('persistent stale=TRUE challenges are capped by the stale retry budget', wrap(async () => {
  const { sock, state } = await makeRegistrar(15413, ({ state: st }) => ({
    status: 401,
    challenge: `Digest realm="testrealm", nonce="${st.issueNonce()}", algorithm=MD5, stale=TRUE`,
  }));
  const { type, v } = await registerClient(15413, { max_stale_retries: 3 });
  try {
    assert.strictEqual(type, 'REGISTER_FAILED');
    assert.ok(state.registers <= 5, `expected stale cap to bound attempts (<=5 REGISTERs), got ${state.registers}`);
  } finally {
    try { v.transport.close(); } catch (e) {}
    sock.close();
  }
}));

test('registrar rotating nonces per challenge: client tracks the latest and registers', wrap(async () => {
  let currentNonce = null;
  const { sock, state } = await makeRegistrar(15414, ({ creds, hasAuth }) => {
    const valid = hasAuth && creds.nonce === currentNonce && verifyClientDigest(creds);
    return valid
      ? { status: 200 }
      : { status: 401, challenge: `Digest realm="testrealm", nonce="${(currentNonce = state.issueNonce())}", algorithm=MD5` };
  });
  const { type, v } = await registerClient(15414);
  try {
    assert.strictEqual(type, 'REGISTERED');
    assert.ok(state.registers >= 2, 'expected at least one authenticated attempt');
  } finally {
    try { v.transport.close(); } catch (e) {}
    sock.close();
  }
}));