// Discord-side audio: joins a voice channel, plays the caller's audio into it
// and mixes everyone speaking in it down to 8 kHz for the phone.
import { Readable } from "node:stream";
import {
    joinVoiceChannel,
    entersState,
    createAudioPlayer,
    createAudioResource,
    VoiceConnectionStatus,
    NoSubscriberBehavior,
    EndBehaviorType,
    StreamType,
} from "@discordjs/voice";
import OpusScript from "opusscript";
import { FRAME } from "./rtp.js";

const MAX_QUEUE = FRAME * 10; // keep at most 200 ms per speaker so delay can't build up
const PREBUFFER = FRAME * 3; // wait for 60 ms before playing a speaker, to ride out jitter

// Decoded audio for one Discord speaker, at 8 kHz mono.
class SampleQueue {
    chunks = [];
    length = 0;
    primed = false;

    push(samples) {
        this.chunks.push(samples);
        this.length += samples.length;
        while (this.length > MAX_QUEUE) this.#drop(this.length - MAX_QUEUE);
    }

    // Add up to n samples into acc. Returns how many were added.
    mixInto(acc, n) {
        if (!this.primed) {
            if (this.length < PREBUFFER) return 0;
            this.primed = true;
        }
        let i = 0;
        while (i < n && this.chunks.length) {
            const chunk = this.chunks[0];
            const take = Math.min(n - i, chunk.length);
            for (let k = 0; k < take; k++) acc[i + k] += chunk[k];
            i += take;
            this.#drop(take);
        }
        if (this.length === 0) this.primed = false;
        return i;
    }

    #drop(n) {
        while (n > 0 && this.chunks.length) {
            const chunk = this.chunks[0];
            if (chunk.length <= n) {
                this.chunks.shift();
                this.length -= chunk.length;
                n -= chunk.length;
            } else {
                this.chunks[0] = chunk.subarray(n);
                this.length -= n;
                n = 0;
            }
        }
    }
}

// 48 kHz stereo s16le from Discord -> 8 kHz mono, averaging each group of
// 6 frames (a cheap low-pass filter).
function downsample(pcm) {
    const frames = pcm.length >> 2;
    const out = new Int16Array(Math.floor(frames / 6));
    for (let i = 0; i < out.length; i++) {
        let sum = 0;
        for (let k = 0; k < 6; k++) {
            const o = (i * 6 + k) * 4;
            sum += pcm.readInt16LE(o) + pcm.readInt16LE(o + 2);
        }
        out[i] = Math.round(sum / 12);
    }
    return out;
}

export class DiscordBridge {
    constructor({ onDisconnect, onMusicPlayerError } = {}) {
        this.onDisconnect = onDisconnect;
        this.onMusicPlayerError = onMusicPlayerError;
        this.connection = null;
        this.channelId = null;
        this.player = null;
        this.musicPlayer = null;
        this.phoneStream = null;
        this.speakers = new Map();
        this.lastSample = 0;
        this.#musicStream = null;
    }

    #musicStream = null;

// Speak a 48 kHz stereo s16le buffer out to the voice channel. Speech is
// mixed into the single music stream by MusicManager.injectSpeech (a second
// audio player would fight the music player over the connection's send stream
// and one of them gets dropped), so this method is gone on purpose.

    // (Re)create the music player around a stream and subscribe it. Called on
    // join and by revive() when the player or its stream dies.
    #createMusicPlayer() {
        if (!this.connection) return;
        this.musicPlayer?.stop(true);
        this.musicPlayer = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play, maxMissedFrames: Infinity } });
        this.musicPlayer.on("error", (err) => {
            console.error("Music player error:", err.message);
            this.onMusicPlayerError?.();
        });
        for (const s of ["buffering", "playing", "idle", "closed", "finish", "start"]) {
            this.musicPlayer.on(s, () => console.log(`music player -> ${s}`));
        }
        this.musicPlayer.play(createAudioResource(this.#musicStream, { inputType: StreamType.Raw }));
        this.connection.subscribe(this.musicPlayer);
    }

    // Self-heal: the music player died (stream error). Rebuild the player,
    // optionally around a fresh stream, and resubscribe.
    revive(stream) {
        if (!this.connection) return;
        console.log("Reviving music player after error...");
        if (stream) this.#musicStream = stream;
        this.#createMusicPlayer();
    }

    async join(channel, { musicStream } = {}) {
        this.leave();
        this.#musicStream = musicStream || null;
        const connection = joinVoiceChannel({
            channelId: channel.id,
            guildId: channel.guild.id,
            adapterCreator: channel.guild.voiceAdapterCreator,
            selfDeaf: false,
            selfMute: false,
        });
        this.connection = connection;
        this.channelId = channel.id;

        connection.on(VoiceConnectionStatus.Disconnected, async () => {
            // Moved to another channel reconnects by itself; kicked or channel
            // deleted does not.
            try {
                await Promise.race([
                    entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
                    entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
                ]);
            } catch {
                if (this.connection === connection) {
                    this.leave();
                    this.onDisconnect?.();
                }
            }
        });

        try {
            await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
        } catch (err) {
            if (this.connection === connection) this.leave();
            throw err;
        }

        // Caller -> Discord: raw 48 kHz stereo PCM, encoded to Opus by the library.
        // maxMissedFrames: Infinity - the default (5) makes the player stop ITSELF
        // permanently if the stream is empty for ~100ms of consecutive polls
        // (event-loop hiccups, empty queue). These are live realtime streams:
        // missing frames should be silence glitches, never a death sentence.
        this.phoneStream = new Readable({ read() {} });
        this.lastSample = 0;
        this.player = createAudioPlayer({ behaviors: { noSubscriber: NoSubscriberBehavior.Play, maxMissedFrames: Infinity } });
        this.player.on("error", (err) => console.error("Discord audio player error:", err.message));
        this.player.play(createAudioResource(this.phoneStream, { inputType: StreamType.Raw }));
        connection.subscribe(this.player);

        // Music: 48 kHz stereo s16le from MusicManager, same encoding path.
        if (musicStream) {
            this.#createMusicPlayer();
            console.log(`Music player subscribed in ${connection.state.status}`);
        }

        // Discord -> caller: decode each speaker as they start talking.
        connection.receiver.speaking.on("start", (userId) => {
            this.#listen(userId);
        });
    }

    #listen(userId) {
        if (this.speakers.has(userId) || !this.connection) return;
        const queue = new SampleQueue();
        this.speakers.set(userId, queue);

        const opus = this.connection.receiver.subscribe(userId, {
            end: { behavior: EndBehaviorType.AfterSilence, duration: 500 },
        });
        // Decode packet by packet so one bad packet is skipped instead of
        // breaking the stream (a piped decoder stops at its first error).
        const decoder = new OpusScript(48000, 2, OpusScript.Application.AUDIO);
        let badPackets = 0;
        opus.on("data", (packet) => {
            try {
                queue.push(downsample(decoder.decode(packet)));
            } catch {
                badPackets++;
            }
        });
        opus.on("error", (err) => console.warn("Discord receive error:", err.message));
        opus.once("close", () => {
            if (badPackets) console.warn(`Skipped ${badPackets} undecodable Opus packet(s) from ${userId}`);
            decoder.delete();
            if (this.speakers.get(userId) === queue) this.speakers.delete(userId);
        });
    }

    // 8 kHz mono from the phone -> 48 kHz stereo for Discord (linear interpolation).
    pushPhoneAudio(pcm) {
        if (!this.phoneStream) return;
        const out = Buffer.alloc(pcm.length * 6 * 4);
        let prev = this.lastSample;
        let o = 0;
        for (const sample of pcm) {
            for (let k = 1; k <= 6; k++) {
                const v = Math.round(prev + ((sample - prev) * k) / 6);
                out.writeInt16LE(v, o);
                out.writeInt16LE(v, o + 2);
                o += 4;
            }
            prev = sample;
        }
        this.lastSample = prev;
        this.phoneStream.push(out);
    }

    // One 20 ms frame of everyone in the channel mixed together, or null.
    pullMix() {
        if (this.speakers.size === 0) return null;
        const acc = new Int32Array(FRAME);
        let any = false;
        for (const queue of this.speakers.values()) {
            if (queue.mixInto(acc, FRAME)) any = true;
        }
        if (!any) return null;
        const out = new Int16Array(FRAME);
        for (let i = 0; i < FRAME; i++) out[i] = Math.max(-32768, Math.min(32767, acc[i]));
        return out;
    }

    leave() {
        this.speakers.clear();
        this.#musicStream = null;
        this.player?.stop(true);
        this.musicPlayer?.stop(true);
        this.phoneStream?.push(null);
        if (this.connection && this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
            this.connection.destroy();
        }
        this.connection = null;
        this.channelId = null;
        this.player = null;
        this.musicPlayer = null;
        this.phoneStream = null;
    }
}
