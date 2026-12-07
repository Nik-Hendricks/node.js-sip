'use strict';

// IvrFlow: a small declarative state machine for touch-tone IVRs.
//
// Transport-agnostic on purpose: the engine only deals in state names, digit
// strings, and callbacks. Wire it to RTP DTMF events (see RTP/Session dtmf())
// and to whatever plays prompts (setAudioFile, ffmpeg, etc).
//
// State definition:
//   {
//     prompt: String|Function,        // prompt key/state name to play (or fn(state, flow))
//     terminate: '#',                 // digit that ends multi-digit collection
//     collect: {                     // optional: gather multi-digit input (account numbers, ...)
//       max: 6,                      // drop extra digits past this count
//       interDigitMs: 3000,           // auto-submit after this much silence between digits
//       min: 1,                      // collected digits required before submitting
//     },
//     digits: {                       // digit map: key -> route
//       '1': { state: 'sales' },              // enter another state
//       '0': { hangup: 'goodbye' },           // say goodbye prompt then hang up
//       '#': { submit: true },                 // submit collected digits (with collect)
//       default: { state: 'main' },            // fallback for unmapped digits
//     },
//     timeout: {                      // no-input behavior, optional
//       maxRetries: 1,                // replays before giving up
//       retryState: null,             // state to retry in (default: same state)
//       giveUp: { hangup: 'timeout' }, // or { state: 'main' }
//     },
//     onSubmit: Function,              // (collected, flow) => void; default: digit-map lookup
//     onEnter: Function,              // (state, flow) => void
//     exitDigit: null,                // reserved: handled via digits map
//   }

const DEFAULT_TERMINATE = '#';
const DEFAULT_MAX_NOINPUT_RETRIES = 1;
const DEFAULT_INTERDIGIT_MS = 3000;

class IvrFlow {
    constructor(options) {
        if (!options || !options.states) throw new Error('IvrFlow requires states');
        this.states = options.states;
        this.initial = options.initial || Object.keys(options.states)[0];
        this.callbacks = options.callbacks || {};
        this.current = null;
        this.buffer = '';
        this.noInputCount = 0;
        this.finished = false;
        this._interDigitTimer = null;
        this._noInputTimer = null;
        this._log = typeof options.log === 'function' ? options.log : () => {};
    }

    // Enter the flow: plays the initial state and starts its no-input timer.
    start() {
        this.finished = false;
        this.buffer = '';
        this.noInputCount = 0;
        this._enter(this.initial, { first: true });
        return this;
    }

    stop() {
        this._clearInterDigit();
        this._clearNoInput();
    }

    get state() {
        return this.current;
    }

    get collected() {
        return this.buffer;
    }

    // Public transition entry point (also used for testing and programmatic jumps).
    goto(stateName) {
        this._enter(stateName, { via: 'goto' });
        return this;
    }

    // ---- input driving -------------------------------------------------

    // Feed a single digit (string or 0-15 RFC2833 event code).
    feed(digit) {
        if (this.finished) return;
        const d = this._normalize(digit);
        if (!d) return;
        const state = this._currentState();
        if (!state) return;

        this.noInputCount = 0;
        this._clearNoInput();

        if (state.collect) {
            this._handleCollect(state, d);
            return;
        }

        const route = this._lookupRoute(state, d);
        if (route === undefined) {
            this._invalid(state, d);
            return;
        }
        this._applyRoute(state, d, route);
    }

    // Inter-digit silence elapsed while collecting.
    _handleCollect(state, digit) {
        this._clearInterDigit();
        this.buffer += digit;
        const max = state.collect.max || Infinity;
        if (this.buffer.length >= max) {
            this._submit(state);
            return;
        }
        if (digit === (state.terminate || DEFAULT_TERMINATE)) {
            this._submit(state);
            return;
        }
        const wait = state.collect.interDigitMs || DEFAULT_INTERDIGIT_MS;
        if (wait > 0) {
            this._interDigitTimer = setTimeout(() => this._submit(state), wait);
            if (typeof this._interDigitTimer.unref === 'function') this._interDigitTimer.unref();
        }
    }

    _submit(state) {
        this._clearInterDigit();
        const collected = this.buffer;
        this.buffer = '';
        if (typeof state.onSubmit === 'function') {
            state.onSubmit(collected, this);
            return;
        }
        // Default: look the collected string up in the digit map (e.g. '4115').
        const route = this._lookupRoute(state, collected);
        if (route === undefined) {
            this._invalid(state, collected);
        } else {
            this._applyRoute(state, collected, route);
        }
    }

    _lookupRoute(state, digits) {
        if (!state.digits) return undefined;
        if (Object.prototype.hasOwnProperty.call(state.digits, digits)) return state.digits[digits];
        if (Object.prototype.hasOwnProperty.call(state.digits, 'default')) return state.digits['default'];
        return undefined;
    }

    _applyRoute(fromState, digit, route) {
        this._log('ivr_route', { from: this.current, digit: digit, route: route });
        if (route.hangup) {
            this._play(route.hangup);
            this.finished = true;
            this.stop();
            if (typeof this.callbacks.hangup === 'function') this.callbacks.hangup(route.hangup);
            return;
        }
        if (route.submit) {
            this._submit(fromState);
            return;
        }
        if (route.state) {
            this._enter(route.state, { via: digit });
            return;
        }
        // Route with no effect: just re-prompt.
        this._play(this.current);
    }

    _enter(stateName, meta) {
        const state = this.states[stateName];
        if (!state) {
            this._log('ivr_missing_state', { state: stateName });
            this._enter(this.initial, meta);
            return;
        }
        this._clearInterDigit();
        this._clearNoInput();
        this.current = stateName;
        this.buffer = '';
        this.noInputCount = 0;
        this._log('ivr_enter', { state: stateName, meta: meta });
        if (typeof state.onEnter === 'function') {
            try { state.onEnter(stateName, this); } catch (e) { /* caller handles */ }
        }
        this._play(stateName);
        this._armNoInput(stateName);
    }

    // ---- no-input timeouts ------------------------------------------------

    _armNoInput(stateName) {
        const state = this.states[stateName];
        if (!state || !state.timeout) return;
        const max = state.timeout.maxRetries === undefined ? DEFAULT_MAX_NOINPUT_RETRIES : state.timeout.maxRetries;
        const wait = state.timeout.ms || DEFAULT_INTERDIGIT_MS * 2;
        if (wait <= 0) return;
        this._noInputTimer = setTimeout(() => this._noInputTick(stateName), wait);
        if (typeof this._noInputTimer.unref === 'function') this._noInputTimer.unref();
    }

    _noInputTick(stateName) {
        if (this.finished || this.current !== stateName) return;
        this.noInputCount += 1;
        const state = this.states[stateName];
        const max = (state.timeout.maxRetries === undefined ? DEFAULT_MAX_NOINPUT_RETRIES : state.timeout.maxRetries);
        this._log('ivr_noinput', { state: stateName, count: this.noInputCount });
        if (typeof this.callbacks.noInput === 'function') {
            try { this.callbacks.noInput(stateName, this.noInputCount, this); } catch (e) { /* caller handles */ }
        }
        if (this.noInputCount > max && state.timeout.giveUp) {
            this._applyRoute(state, null, state.timeout.giveUp);
            return;
        }
        // Retry: re-prompt, honoring an explicit retryState.
        const retry = (state.timeout.retryState && this.states[state.timeout.retryState]) ? state.timeout.retryState : stateName;
        this._play(retry);
        this._armNoInput(retry);
    }

    // Called by the caller when DTMF activity resets the no-input timer, if the
    // engine did not do it already (feed() already resets on any digit).
    noteActivity() {
        if (this.finished) return;
        this.noInputCount = 0;
        this._clearNoInput();
        const state = this._currentState();
        if (state) this._armNoInput(this.current);
    }

    _invalid(state, digit) {
        this._log('ivr_invalid', { state: this.current, digit: String(digit) });
        if (typeof this.callbacks.invalid === 'function') {
            try { this.callbacks.invalid(state, digit, this); } catch (e) { /* caller handles */ }
        }
        // Default: re-prompt current state unless a default route exists.
        if (!state.digits || !Object.prototype.hasOwnProperty.call(state.digits, 'default')) {
            this._play(this.current);
        }
    }

    _play(stateName) {
        const state = this.states[stateName];
        if (!state) return;
        if (typeof this.callbacks.play === 'function') {
            try { this.callbacks.play(stateName, state); } catch (e) { /* caller handles */ }
        }
    }

    _currentState() {
        return this.current ? this.states[this.current] : null;
    }

    _normalize(digit) {
        if (digit === null || digit === undefined) return '';
        const code = typeof digit === 'number' ? digit : parseInt(digit, 10);
        const mapping = ['0','1','2','3','4','5','6','7','8','9','*','#','A','B','C','D'];
        if (!Number.isNaN(code) && code >= 0 && code <= 15) return mapping[code];
        return String(digit);
    }

    _clearInterDigit() {
        if (this._interDigitTimer) { clearTimeout(this._interDigitTimer); this._interDigitTimer = null; }
    }

    _clearNoInput() {
        if (this._noInputTimer) { clearTimeout(this._noInputTimer); this._noInputTimer = null; }
    }
}

module.exports = IvrFlow;
