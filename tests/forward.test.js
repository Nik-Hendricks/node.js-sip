const { test } = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const SIP = require('../SIP');
const VOIP = require('../index.js');

const SIP_PORT = 15281;
const TRUNK_PORT = 15282;
const USER_PORT = 15283;

test('incoming call to a trunk is forwarded to a specific user', { timeout: 20000 }, (t, done) => {
  // Packet counter: any non-REGISTER traffic means the call went out the trunk (wrong).
  const trunkSock = dgram.createSocket('udp4');
  let trunkPackets = 0;
  trunkSock.on('message', (buf) => { if (!/^REGISTER /m.test(buf.toString())) trunkPackets++; });

  // Minimal fake SIP endpoint for the forwarded-to user: answers INVITE with 200 OK + SDP.
  const userSock = dgram.createSocket('udp4');
  const userMessages = [];
  userSock.on('message', (buf, rinfo) => {
    const text = buf.toString();
    userMessages.push(text);
    if (!/^\s*INVITE /m.test(text)) return;
    const grab = (name) => {
      const m = text.match(new RegExp(`^${name}: [^\\r\\n]*`, 'mi'));
      return m ? m[0] : null;
    };
    const via = grab('Via');
    const from = grab('From');
    let to = grab('To');
    const callid = grab('Call-ID');
    const cseq = grab('CSeq');
    if (to && !/tag=/i.test(to)) to += ' ;tag=fakeusertag';
    const body = 'v=0\r\no=fakeuser 0 1 IN IP4 127.0.0.1\r\ns=fakeuser\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 16000 RTP/AVP 0\r\n';
    const head = `200 OK SIP/2.0\r\n${via}\r\n${from}\r\n${to}\r\n${callid}\r\n${cseq}\r\nContact: <sip:1001@127.0.0.1:${USER_PORT}>\r\nContent-Type: application/sdp\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
    userSock.send(head, rinfo.port, rinfo.address);
  });

  let v = null;
  let server = null;
  let got200 = false;
  let gotSdp = false;
  const finish = (err) => {
    try {
      assert.strictEqual(trunkPackets, 0, `expected the trunk to receive 0 packets, got ${trunkPackets}`);
      assert.ok(userMessages.some((m) => /INVITE sip:1001@/m.test(m)), 'expected the forwarded user to receive an INVITE');
      assert.ok(got200, 'expected the caller to receive a 200 OK');
      assert.ok(gotSdp, 'expected the 200 OK to carry the user SDP');
      assert.ok(userMessages.some((m) => /BYE /m.test(m)), 'expected BYE to be routed to the forwarded user');
    } catch (e) { err = e; }
    try { userSock.close(); } catch (e) {}
    try { trunkSock.close(); } catch (e) {}
    try { if (server) server.internal_uac.transport.close(); } catch (e) {}
    try { if (server) server.transport.close(); } catch (e) {}
    if (v) { try { v.transport.close(); } catch (e) {} }
    if (err) { done(err); setTimeout(() => process.exit(1), 100); return; }
    done();
    setTimeout(() => process.exit(0), 100);
  };

  const listen = (sock, port) => new Promise((resolve, reject) => {
    sock.once('error', reject);
    sock.bind(port, '127.0.0.1', resolve);
  });

  Promise.all([listen(trunkSock, TRUNK_PORT), listen(userSock, USER_PORT)]).then(() => {
    server = new VOIP({ type: 'server', transport: { type: 'udp4', port: SIP_PORT, ip: '127.0.0.1' } }, (d) => {
      if (!d) return;
      if (d.type === 'REGISTER' && d.message) return server.uas_handle_registration(d.message, () => {});
      if (d.type === 'INVITE' && d.message) return server.uas_handle_invite(d.message, () => {});
      if (d.type === 'ACK' && d.message) return server.uas_handle_ack(d.message, () => {});
      if (d.type === 'BYE' && d.message) return server.uas_handle_bye(d.message, () => {});
    });
    server.UserManager.addUser({ name: 'caller', extension: '1000', username: '1000', password: 'rootPassword' });
    server.UserManager.addUser({ name: 'target user', extension: '1001', username: '1001', password: 'rootPassword', ip: '127.0.0.1', port: USER_PORT, registered: true });
    server.TrunkManager.addTrunk({ name: 'trunk1', type: 'SIP', username: '911', password: 'trunkPassword', ip: '127.0.0.1', port: TRUNK_PORT });
    server.Router.addRoute({ name: 'trunk route (forwarded)', type: 'trunk', match: '^911$', endpoint: 'trunk:trunk1', forward_to: '1001' });
    server.Router.addRoute({ name: 'target user route', type: 'extension', match: '^1001$', endpoint: '1001' });

    v = new VOIP({ type: 'client', username: '1000', register_password: 'rootPassword', register_ip: '127.0.0.1', register_port: SIP_PORT, transport: { type: 'udp4', port: 0, ip: '127.0.0.1' } }, (d) => {
      if (d && d.type === 'REGISTERED') {
        setTimeout(() => {
          v.uac_init_call({
            to: '911',
            ip: '127.0.0.1',
            port: SIP_PORT,
            username: '1000',
            callId: 'forward-call',
            from_tag: SIP.Builder.generateTag(),
            branch: SIP.Builder.generateBranch(),
            body: 'v=0\r\no=c 0 1 IN IP4 127.0.0.1\r\ns=c\r\nc=IN IP4 127.0.0.1\r\nt=0 0\r\nm=audio 16000 RTP/AVP 0\r\n',
            client_callback: (m) => {
              const is200 = m && (m.type === 200 || String(m.type) === '200' || (m.message && String(m.message.statusCode) === '200'));
              if (is200) {
                got200 = true;
                gotSdp = /m=audio/.test(String((m.message && m.message.body) || m.sdp || ''));
                const h = SIP.Parser.ParseHeaders(m.message.headers);
                const contact = h.Contact.contact;
                v.ack({ to: '911', ip: '127.0.0.1', port: SIP_PORT, from: '1000', to_tag: h.To.tag, from_tag: h.From.tag, branch: h.Via.branch, callId: 'forward-call', cseq: 1, requestUri: `sip:1001@${contact.ip}:${contact.port}` });
                setTimeout(() => {
                  v.server_send(SIP.Builder.SIPMessageObject({
                    method: 'BYE',
                    requestUri: `sip:911@127.0.0.1:${SIP_PORT}`,
                    headers: {
                      'Via': { uri: { ip: '127.0.0.1', port: v.transport.port }, branch: SIP.Builder.generateBranch() },
                      'To': { contact: { username: '911', ip: '127.0.0.1', port: SIP_PORT }, tag: h.To.tag },
                      'From': { contact: { username: '1000', ip: '127.0.0.1', port: v.transport.port }, tag: h.From.tag },
                      'CSeq': { count: 2, method: 'BYE' },
                      'Call-ID': 'forward-call',
                      'Contact': { contact: { username: '1000', ip: '127.0.0.1', port: v.transport.port } },
                    },
                  }), '127.0.0.1', SIP_PORT);
                  setTimeout(() => finish(), 800);
                }, 400);
              }
            },
          });
        }, 500);
      }
      if (d && d.type === 'REGISTER_FAILED') finish(new Error('registration failed'));
    });
    setTimeout(() => finish(new Error('forward integration timeout')), 18000);
  }).catch((e) => finish(e));
});
