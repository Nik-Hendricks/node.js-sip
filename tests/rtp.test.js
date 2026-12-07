const { test } = require('node:test');
const assert = require('node:assert');
const dgram = require('node:dgram');
const RTP = require('../RTP');

test('RTP session receives packets and reports stats', async () => {
  const manager = new RTP.SessionManager();
  const sdp = [
    'v=0',
    'o=z 0 1 IN IP4 127.0.0.1',
    's=z',
    'c=IN IP4 127.0.0.1',
    't=0 0',
    'm=audio 9999 RTP/AVP 0',
    'a=rtpmap:0 PCMU/8000',
  ].join('\n');
  const session = manager.new_session({ call_id: 'rtp-test', sdp, callback: () => {} });
  session.start();

  await new Promise((resolve) => setTimeout(resolve, 500));
  const socket = dgram.createSocket('udp4');
  socket.send(Buffer.from([0x80, 0x7f, 0, 1, 0, 0, 0, 1]), session.listen_port, session.listen_ip, () => {});
  await new Promise((resolve) => setTimeout(resolve, 300));

  const stats = session.rtpStats();
  session.stop();
  manager.remove_session('rtp-test');
  assert.ok(stats.received_packets >= 1, 'expected at least one RTP packet');
  socket.close();
});

test('RTP session supports re-INVITE-style update', async () => {
  const manager = new RTP.SessionManager();
  const sdp = [
    'v=0',
    'o=z 0 1 IN IP4 127.0.0.1',
    's=z',
    'c=IN IP4 127.0.0.1',
    't=0 0',
    'm=audio 9999 RTP/AVP 0',
    'a=rtpmap:0 PCMU/8000',
  ].join('\n');
  const session = manager.new_session({ call_id: 'rtp-update-test', sdp, callback: () => {} });
  const result = session.update(sdp);
  assert.ok(result && result.type === 'SESSION_UPDATED');
  session.stop();
  manager.remove_session('rtp-update-test');
});

test('Session detects RFC2833 DTMF events', async () => {
  const manager = new RTP.SessionManager();
  const sdp = [
    'v=0',
    'o=z 0 1 IN IP4 127.0.0.1',
    's=z',
    'c=IN IP4 127.0.0.1',
    't=0 0',
    'm=audio 9999 RTP/AVP 98',
    'a=rtpmap:98 telephone-event/8000',
  ].join('\n');
  const session = manager.new_session({ call_id: 'rtp-dtmf-test', sdp, callback: () => {} });
  let detected = null;
  session.dtmf((event) => { detected = event; });
  session.start();

  await new Promise((resolve) => setTimeout(resolve, 500));
  const packet = Buffer.from([
    0x80, 0x62, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x01,
    0x01, 0x8a, 0x00, 0xa0,
  ]);
  const socket = require('node:dgram').createSocket('udp4');
  socket.send(packet, session.listen_port, session.listen_ip, () => {});
  await new Promise((resolve) => setTimeout(resolve, 300));

  assert.ok(detected, 'expected DTMF event');
  assert.strictEqual(detected.digit, '1');
  assert.strictEqual(detected.end, true);
  assert.ok(session.dtmf_events.length >= 1);

  session.stop();
  manager.remove_session('rtp-dtmf-test');
  socket.close();
});

test('Session deduplicates repeated RFC2833 DTMF events', async () => {
  const manager = new RTP.SessionManager();
  const sdp = [
    'v=0',
    'o=z 0 1 IN IP4 127.0.0.1',
    's=z',
    'c=IN IP4 127.0.0.1',
    't=0 0',
    'm=audio 9999 RTP/AVP 98',
    'a=rtpmap:98 telephone-event/8000',
  ].join('\n');
  const session = manager.new_session({ call_id: 'rtp-dedupe-test', sdp, callback: () => {} });
  const events = [];
  session.dtmf((event) => events.push(event));
  session.start();

  const packet = (timestampHighByte) => Buffer.from([
    0x80, 0x62, 0x00, 0x01,
    0x00, 0x00, timestampHighByte, 0x01,
    0x00, 0x00, 0x00, 0x01,
    0x01, 0x8a, 0x00, 0xa0,
  ]);
  const dgram = require('node:dgram');

  await new Promise((resolve) => setTimeout(resolve, 500));
  const first = dgram.createSocket('udp4');
  first.send(packet(1), session.listen_port, session.listen_ip, () => {});
  first.send(packet(1), session.listen_port, session.listen_ip, () => {});
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.strictEqual(events.length, 1, 'expected duplicate RFC2833 packet to be suppressed');
  assert.strictEqual(events[0].digit, '1');

  // A different event timestamp represents a separate button press.
  const second = dgram.createSocket('udp4');
  second.send(packet(2), session.listen_port, session.listen_ip, () => {});
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.strictEqual(events.length, 2, 'expected separate DTMF press to be reported');

  session.stop();
  manager.remove_session('rtp-dedupe-test');
  first.close();
  second.close();
});

test('Session decodes DTMF when remote SDP negotiates a different telephone-event PT', async () => {
  // Regression: providers (e.g. Callcentric) answer outbound INVITEs with their
  // own telephone-event payload type. DTMF must decode after setRemoteSdp().
  const manager = new RTP.SessionManager();
  const our_sdp = [
    'v=0', 'o=z 0 1 IN IP4 127.0.0.1', 's=z', 'c=IN IP4 127.0.0.1', 't=0 0',
    'm=audio 9999 RTP/AVP 0 101', 'a=rtpmap:0 PCMU/8000', 'a=rtpmap:101 telephone-event/8000',
  ].join('\n');
  const session = manager.new_session({ call_id: 'rtp-remote-pt-test', sdp: our_sdp, callback: () => {} });
  const events = [];
  session.dtmf((event) => events.push(event));
  session.start();

  // Provider answers with telephone-event at PT 121 and audio at PT 8.
  const remote_sdp = [
    'v=0', 'o=p 0 1 IN IP4 127.0.0.1', 's=p', 'c=IN IP4 127.0.0.1', 't=0 0',
    'm=audio 20000 RTP/AVP 8 121', 'a=rtpmap:8 PCMA/8000', 'a=rtpmap:121 telephone-event/8000',
  ].join('\n');
  const result = session.setRemoteSdp(remote_sdp);
  assert.ok(result && result.type === 'SESSION_UPDATED');

  await new Promise((resolve) => setTimeout(resolve, 300));
  const mk = (pt, ev) => Buffer.from([
    0x80, pt, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x01,
    0x00, 0x00, 0x00, 0x01,
    ev, 0x8a, 0x00, 0xa0,
  ]);
  const socket = require('node:dgram').createSocket('udp4');
  socket.send(mk(121, 11), session.listen_port, session.listen_ip, () => {}); // '#' at provider PT
  socket.send(mk(101, 10), session.listen_port, session.listen_ip, () => {}); // '*' at our PT
  await new Promise((resolve) => setTimeout(resolve, 300));

  const digits = events.map((e) => e.digit).sort();
  assert.deepStrictEqual(digits, ['#', '*'], 'expected both PT 121 and PT 101 DTMF decoded, got ' + JSON.stringify(digits));

  session.stop();
  manager.remove_session('rtp-remote-pt-test');
  socket.close();
});

// --- raw .ulaw outbound honors the negotiated G.711 codec ---

const path = require('node:path');
const G711 = require('../AUDIO/G711.js');
const ULAW_FILE = path.join(__dirname, '..', 'sounds', 'test.ulaw');

function remoteSdpFor(port, pt, codecName) {
  return [
    'v=0', 'o=z 0 1 IN IP4 127.0.0.1', 's=z', 'c=IN IP4 127.0.0.1', 't=0 0',
    `m=audio ${port} RTP/AVP ${pt}`,
    `a=rtpmap:${pt} ${codecName}/8000`,
  ].join('\n');
}

function capturePackets(port, count, timeoutMs) {
  return new Promise((resolve, reject) => {
    const socket = dgram.createSocket('udp4');
    const packets = [];
    const timer = setTimeout(() => { socket.close(); resolve(packets); }, timeoutMs);
    socket.on('message', (msg) => {
      packets.push(msg);
      if (packets.length >= count) {
        clearTimeout(timer);
        socket.close();
        resolve(packets);
      }
    });
    socket.bind(port, '127.0.0.1');
  });
}

test('Raw ulaw outbound passes PCMU through with the negotiated payload type', async () => {
  // Capture on an ephemeral port; the session's "remote" SDP points at it.
  const probe = dgram.createSocket('udp4');
  await new Promise((resolve) => probe.bind(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  probe.close();

  const session = new RTP.Session({
    call_id: 'raw-pcmu-test',
    sdp: remoteSdpFor(port, 0, 'PCMU'),
    audio_file: ULAW_FILE,
    callback: () => {},
  });
  session.start();

  const packets = await capturePackets(port, 3, 500);
  session.stop();

  assert.ok(packets.length >= 1, 'expected outbound packets');
  const source = require('node:fs').readFileSync(ULAW_FILE);
  for (const pkt of packets.slice(0, 3)) {
    assert.strictEqual(pkt[0], 0x80);
    assert.strictEqual(pkt[1] & 0x7f, 0, 'payload type should be the negotiated PCMU PT');
    // PCMU passthrough: first packet payload must equal the source file bytes.
    assert.ok(pkt.length >= 12 + 160);
    assert.ok(pkt.slice(12, 12 + 160).equals(source.slice(0, 160)), 'PCMU payload must pass through untranscoded');
    break;
  }
});

test('Raw ulaw outbound transcodes to A-law when the provider negotiates PCMA', async () => {
  const probe = dgram.createSocket('udp4');
  await new Promise((resolve) => probe.bind(0, '127.0.0.1', resolve));
  const port = probe.address().port;
  probe.close();

  const session = new RTP.Session({
    call_id: 'raw-pcma-test',
    sdp: remoteSdpFor(port, 8, 'PCMA'),
    audio_file: ULAW_FILE,
    callback: () => {},
  });
  session.start();

  const packets = await capturePackets(port, 3, 500);
  session.stop();

  assert.ok(packets.length >= 1, 'expected outbound packets');
  const source = require('node:fs').readFileSync(ULAW_FILE);
  const pkt = packets[0];
  assert.strictEqual(pkt[0], 0x80);
  assert.strictEqual(pkt[1] & 0x7f, 8, 'payload type should be the negotiated PCMA PT');
  assert.ok(pkt.length >= 12 + 160);
  // Expected A-law bytes: transcode of the source mu-law bytes, computed
  // independently of the session via the public codec API.
  const expected = Buffer.alloc(160);
  for (let i = 0; i < 160; i++) {
    expected[i] = G711.linear2alaw(G711.ulaw2linear(source[i]));
  }
  assert.ok(pkt.slice(12, 12 + 160).equals(expected), 'PCMA payload must be the A-law transcode of the source');
});
