const AUDIO = {
    Converter: require('./Converter'),
    // Pure-JS G.711 codec (Sun g711.c port): ulaw2linear/linear2ulaw/
    // alaw2linear/linear2alaw/transcode. Bit-exact vs ffmpeg, zero deps.
    G711: require('./G711.js'),
}

module.exports = AUDIO;