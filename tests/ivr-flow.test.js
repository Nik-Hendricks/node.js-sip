const { test } = require('node:test');
const assert = require('node:assert');
const SIP = require('../SIP');

const { IvrFlow } = SIP;

function makeFlow(overrides) {
  const played = [];
  const hungUp = [];
  const flow = new IvrFlow({
    initial: 'main',
    states: {
      main: {
        prompt: 'main',
        digits: {
          '1': { state: 'sales' },
          '0': { hangup: 'goodbye' },
          default: { state: 'main' },
        },
        timeout: { maxRetries: 1, giveUp: { hangup: 'timeout' } },
      },
      sales: {
        prompt: 'sales',
        digits: { '#': { state: 'main' }, default: { state: 'main' } },
      },
      pin: {
        prompt: 'pin',
        collect: { max: 4, interDigitMs: 30 },
        onSubmit: (collected) => { played.push('submitted:' + collected); },
      },
    },
    callbacks: {
      play: (state) => played.push(state),
      hangup: (route) => hungUp.push(route),
    },
    ...(overrides || {}),
  });
  return { flow, played, hungUp };
}

test('IvrFlow routes single digits and enters states', () => {
  const { flow, played, hungUp } = makeFlow();
  flow.start();
  assert.strictEqual(flow.state, 'main');
  assert.deepStrictEqual(played, ['main']);

  flow.feed('1');
  assert.strictEqual(flow.state, 'sales');
  assert.ok(played.includes('sales'));

  flow.feed('#');
  assert.strictEqual(flow.state, 'main');
  assert.strictEqual(hungUp.length, 0);
  flow.stop();
});

test('IvrFlow hangup route fires callback exactly once', () => {
  const { flow, hungUp } = makeFlow();
  flow.start();
  flow.feed('0');
  flow.feed('0');
  assert.strictEqual(hungUp.length, 1);
  assert.strictEqual(flow.finished, true);
  flow.stop();
});

test('IvrFlow normalizes RFC2833 event codes to digits', () => {
  const { flow, played } = makeFlow();
  flow.start();
  flow.feed(1);          // RFC2833 event code 1 == digit '1'
  assert.strictEqual(flow.state, 'sales');
  flow.feed('#');
  flow.feed(0);          // event code 0 == digit '0' -> hangup
  assert.strictEqual(flow.finished, true);
  flow.stop();
});

test('IvrFlow collects multi-digit input terminated by #', () => {
  const ctx = makeFlow();
  ctx.flow.start();
  ctx.flow.goto('pin');
  ctx.flow.feed('4');
  ctx.flow.feed('1');
  ctx.flow.feed('1');
  ctx.flow.feed('#');
  assert.ok(ctx.played.includes('submitted:411#'), 'expected submitted:411#, got ' + JSON.stringify(ctx.played));
  ctx.flow.stop();
});

test('IvrFlow auto-submits collection after inter-digit silence', async () => {
  const { flow, played } = makeFlow();
  flow.start();
  flow.goto('pin');
  flow.feed('9');
  flow.feed('9');
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(played.includes('submitted:99'), 'expected auto-submit 99, got ' + JSON.stringify(played));
  flow.stop();
});

test('IvrFlow no-input timeout retries then gives up', async () => {
  const ctx = makeFlow();
  ctx.flow.states.main.timeout = { maxRetries: 1, ms: 40, giveUp: { hangup: 'timeout' } };
  ctx.flow.start();
  await new Promise((r) => setTimeout(r, 400));
  assert.ok(ctx.hungUp.includes('timeout'), 'expected timeout hangup, got ' + JSON.stringify(ctx.hungUp));
  ctx.flow.stop();
});

test('IvrFlow invalid digits use the default route', () => {
  const { flow } = makeFlow();
  flow.start();
  flow.feed('7'); // not in main map... default route sends back to main
  assert.strictEqual(flow.state, 'main');
  assert.strictEqual(flow.finished, false);
  flow.stop();
});

test('IvrFlow unknown goto state falls back to initial', () => {
  const { flow } = makeFlow();
  flow.goto('does-not-exist');
  assert.strictEqual(flow.state, 'main');
  flow.stop();
});
