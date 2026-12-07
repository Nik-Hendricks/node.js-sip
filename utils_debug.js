// Lightweight gated logger for hot paths.
//
// console.log is synchronous and expensive: logging every SIP header or every
// received packet serializes stdout and dominates throughput under load.
// Hot-path logs go through this logger, which is OFF unless SIP_DEBUG is set.
//
//   SIP_DEBUG=1        everything
//   SIP_DEBUG=sip      SIP messages only
//   SIP_DEBUG=rtp      RTP/DTMF events only
//   SIP_DEBUG=sip,rtp  both
//
// Keep app-level lifecycle logs (registered, call teardown, etc.) on
// console.log — they are per-call, not per-packet.

const debug = {
    enabled(which) {
        const v = process.env.SIP_DEBUG;
        if (!v) return false;
        if (v === '1' || v === 'true' || v === 'all') return true;
        return String(v).split(',').map((s) => s.trim()).includes(which);
    },
    sip(...args) {
        if (debug.enabled('sip')) console.log(...args);
    },
    rtp(...args) {
        if (debug.enabled('rtp')) console.log(...args);
    },
};

module.exports = debug;