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
    realm: creds.realm, nonce: creds.nonce, method: 'INVITE',
    uri: creds.uri, response: creds.response,
    qop: creds.qop, cnonce: creds.cnonce, nc: creds.nc,
  });
}

// Minimal fake proxy: replies to INVITE via behavior({invites, creds, hasAuth, issueNonce}).
function makeProxy(port, behavior) {
  const sock = dgram.createSocket('udp4');
  const state = { invites: 0, nonceCounter: 0 };
  state.issueNonce = () => `NONCE${++state.nonceCounter}`;
  sock.on('message', (buf, rinfo) => {
    const text = buf.toString();
    if (!/^\s*INVITE /m.test(text)) return;
    state.invites++;
    const authLine = grabHeader(text, 'Authorization');
    const creds = parseDigest(authLine);
    const result = behavior({ state, creds, hasAuth: !!authLine });
    let statusLine;
    const extra = [];
    if (result.status === 200) {
      statusLine = 'SIP/2.0 200 OK';
      extra.push('Contact: <sip:1000@127.0.0.1>');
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

// Drives a VOIP client placing one INVITE and resolves with the final callback type.
function inviteClient(port, extraProps) {
  return new Promise((resolve) => {
    const v = new VOIP({
      type: 'client', username: '1000', register_password: PASSWORD,
      register_ip: '127.0.0.1', register_port: port,
      transport: { type: 'udp4', port: 0, ip: '127.0.0.1' },
      ...extraProps,
    }, () => {});
    let settled = false;
    const settle = (type) => { if (!settled) { settled = true; resolve({ type, v }); } };
    v.uac_init_call({
      username: '1000', to: '1001', ip: '127.0.0.1', port,
      branch: `z9hG4bK.test${Date.now()}`, from_tag: 'tag1',
      callId: `call${Date.now()}@127.0.0.1`,
      body: '', auto_ack: false,
      client_callback: (d) => {
        if (d && (d.type === 'CALL_FAILED' || d.type === 200 || d.type === 'BYE')) settle(d.type);
      },
    });
    setTimeout(() => settle('TIMEOUT'), 8000);
  });
}

test('proxy re-issuing the same nonce fails fast instead of burning the retry budget', wrap(async () => {
  const { sock, state } = await makeProxy(15421, () => ({
    status: 401, challenge: 'Digest realm="testrealm", nonce="SAME_NONCE", algorithm=MD5',
  }));
  const { type, v } = await inviteClient(15421);
  try {
    assert.strictEqual(type, 'CALL_FAILED');
    assert.ok(state.invites <= 3, `expected fast-fail (<=3 INVITEs), got ${state.invites}`);
  } finally {
    try { v.transport.close(); } catch (e) {}
    sock.close();
  }
}));

test('persistent stale=TRUE challenges are capped by the stale retry budget', wrap(async () => {
  const { sock, state } = await makeProxy(15422, ({ state: st }) => ({
    status: 401,
    challenge: `Digest realm="testrealm", nonce="${st.issueNonce()}", algorithm=MD5, stale=TRUE`,
  }));
  const { type, v } = await inviteClient(15422, { max_stale_retries: 3 });
  try {
    assert.strictEqual(type, 'CALL_FAILED');
    assert.ok(state.invites <= 6, `expected stale cap to bound attempts (<=6 INVITEs), got ${state.invites}`);
  } finally {
    try { v.transport.close(); } catch (e) {}
    sock.close();
  }
}));

test('proxy challenge with a valid digest completes the invite', wrap(async () => {
  const { sock, state } = await makeProxy(15423, ({ creds, hasAuth }) => {
    const valid = hasAuth && creds.nonce === 'FIXED_NONCE' && verifyClientDigest(creds);
    return valid
      ? { status: 200 }
      : { status: 401, challenge: 'Digest realm="testrealm", nonce="FIXED_NONCE", algorithm=MD5' };
  });
  const { type, v } = await inviteClient(15423);
  try {
    assert.strictEqual(type, 200);
    assert.strictEqual(state.invites, 2, 'expected exactly one challenge round-trip');
  } finally {
    try { v.transport.close(); } catch (e) {}
    sock.close();
  }
}));