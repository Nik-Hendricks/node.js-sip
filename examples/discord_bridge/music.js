// Queue-backed music for the Discord bridge.
//
// Spotify links are resolved to YouTube audio with spotDL; every other URL
// (YouTube and whatever yt-dlp supports) is fetched directly. Each track is
// decoded by ffmpeg to raw 48 kHz stereo s16le and pumped into one persistent
// stream at realtime rate, which the Discord audio player consumes.
//
// Control comes from two places: the DTMF remote in index.js and a tiny HTTP
// endpoint on localhost ($play <url>, $skip, $pause, $stop, $queue).
import { EventEmitter } from "node:events";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { Readable } from "node:stream";

const SPOTIFY_RE = /^https:\/\/(open\.)?spotify\.com\/(track|album|playlist|artist|episode|show)\//i;
const SPOTIFY_TRACK_RE = /^https:\/\/(open\.)?spotify\.com\/track\/([A-Za-z0-9]+)/i;
const AUDIO_EXT = new Set(["mp3", "flac", "ogg", "opus", "m4a", "wav", "webm", "mka", "aac", "wma", "aiff"]);

// Stable cache key for a URL: Spotify track/episode IDs when available (so the
// same track queued again is instant), otherwise a hash of the full URL.
function cacheKey(url) {
    const m = url.match(/^https?:\/\/(open\.)?spotify\.com\/(track|episode|album|playlist)\/([A-Za-z0-9]+)/);
    const base = m ? `${m[2]}_${m[3]}` : url;
    // v2 salt: invalidates cache entries resolved by the old title-only
    // YouTube search (some of which matched the wrong song).
    return crypto.createHash("sha1").update(`v2:${base}`).digest("hex").slice(0, 16);
}

// YouTube search metadata (flat-playlist JSON): id, title, duration, channel,
// view_count, live_status - enough to pick the RIGHT upload, not just the first.
function ytSearch(query, max = 5) {
    return new Promise((resolve, reject) => {
        const q = String(query).replace(/"/g, "'");
        const child = spawn("yt-dlp", ["-J", "--flat-playlist", "--no-warnings", `ytsearch${max}:"${q}"`], { stdio: ["ignore", "pipe", "pipe"] });
        let out = "";
        child.stdout.on("data", (d) => (out += d));
        const timer = setTimeout(() => child.kill("SIGKILL"), 30_000);
        child.on("error", (e) => {
            clearTimeout(timer);
            reject(e);
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            if (code !== 0) return reject(new Error(`ytsearch exited ${code}`));
            try {
                resolve((JSON.parse(out).entries || []).filter((e) => e && e.id));
            } catch (err) {
                reject(err);
            }
        });
    });
}

// 48 kHz stereo s16le = 192,000 bytes per second; one 20 ms frame of it:
const FRAME_BYTES = 3840;
const SILENCE_FRAME = Buffer.alloc(FRAME_BYTES); // 20 ms of 48 kHz stereo s16le silence

function run(cmd, args, timeoutMs = 10 * 60_000) {
    return new Promise((resolve, reject) => {
        const child = spawn(cmd, args, { stdio: ["ignore", "pipe", "pipe"] });
        let err = "";
        child.stderr.on("data", (d) => {
            err += d;
            if (err.length > 4000) err = err.slice(-2000);
        });
        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            reject(new Error(`${cmd} timed out after ${Math.round(timeoutMs / 1000)}s`));
        }, timeoutMs);
        child.on("error", (e) => {
            clearTimeout(timer);
            reject(new Error(`${cmd} failed to start: ${e.message}`));
        });
        child.on("close", (code) => {
            clearTimeout(timer);
            if (code === 0) resolve();
            else reject(new Error(`${cmd} exited ${code}: ${err.trim().slice(-300)}`));
        });
    });
}

// Volume-scale a Buffer of 16-bit LE stereo samples.
function applyVolume(buf, gain) {
    const out = Buffer.allocUnsafe(buf.length);
    for (let i = 0; i + 1 < buf.length; i += 2) {
        const v = Math.round(buf.readInt16LE(i) * gain);
        out.writeInt16LE(Math.max(-32768, Math.min(32767, v)), i);
    }
    return out;
}

let nextId = 1;

// spotDL/yt-dlp share global temp dirs (~/.config/spotdl/temp); running two
// resolutions at once corrupts each other's downloads. Serialize them.
let resolveLock = Promise.resolve();
function withLock(fn) {
    const run = resolveLock.then(fn, fn);
    resolveLock = run.then(
        () => {},
        () => {}
    );
    return run;
}

export class MusicManager extends EventEmitter {
    constructor({ cacheDir } = {}) {
        super();
        // NOTE: spotDL 4.x silently rewrites any output path containing a
        // ".cache" component (strips the dot), so keep our cache dir dot-free.
        this.cacheDir = cacheDir || path.join(os.homedir(), "cache", "node-js-sip-music");
        fs.mkdirSync(this.cacheDir, { recursive: true });
        this.stateFile = path.join(this.cacheDir, "queue.json");
        this.queue = []; // [{ id, url, title, file, state: "resolving"|"ready"|"failed", error? }]
        this.current = null; // item being decoded right now
        this.paused = false;
        this.loop = false; // re-queue the current track when it ends
        this.volume = 1; // 0-2, applied while pumping music samples
        this.active = false; // true while a Discord connection is consuming this.out
        this.proc = null; // ffmpeg child for the current track
        this.clock = null;
        this.out = new Readable({ highWaterMark: FRAME_BYTES * 8, read() {} });
        // Spoken announcements (TTS) are mixed INTO the music frames here, not
        // played through a second audio player: @discordjs/voice does not mix
        // multiple subscribed players - they fight over the connection's send
        // stream and one gets silently dropped. One stream = everything audible.
        this.speech = []; // queued 48 kHz stereo s16le Buffers to mix in
        this.speechPos = 0; // byte offset into this.speech[0]
    }

    // Queue a 48 kHz stereo s16le buffer to be spoken over the music (ducked).
    injectSpeech(buffer) {
        if (!buffer?.length) return;
        this.speech.push(buffer);
        this.speechInjected = (this.speechInjected || 0) + buffer.length;
    }

    // The output stream can get torn down externally (a destroyed audio resource
    // takes its upstream input with it). Recreate it if that happens, so the
    // pump and any new resource have something healthy to push into.
    reviveStream() {
        if (!this.out.destroyed) return false;
        this.out = new Readable({ highWaterMark: FRAME_BYTES * 8, read() {} });
        this.out.on("error", (err) => console.error("music.out ERROR:\n" + (err.stack || err.message)));
        this.out.on("close", () => console.log("music.out CLOSED"));
        console.log("Music stream had been destroyed - replaced with a fresh one");
        return true;
    }

    isActive() {
        return !!(this.current || this.queue.length);
    }

    // Persist queue URLs + loop/volume so a restart doesn't lose the party.
    saveState() {
        try {
            const state = {
                loop: this.loop,
                volume: this.volume,
                urls: this.queue.map((q) => q.url),
            };
            fs.writeFileSync(this.stateFile, JSON.stringify(state, null, 2));
        } catch (err) {
            console.warn(`Music state save failed: ${err.message}`);
        }
    }

    // Re-queue whatever was persisted at last shutdown (call after constructing).
    async restoreState() {
        try {
            const state = JSON.parse(fs.readFileSync(this.stateFile, "utf8"));
            if (typeof state.loop === "boolean") this.loop = state.loop;
            if (Number.isFinite(state.volume)) this.volume = state.volume;
            for (const url of state.urls || []) this.enqueue(url);
            if ((state.urls || []).length) console.log(`Restored ${state.urls.length} queued track(s) from last run`);
        } catch {}
    }

    queueList() {
        const lines = [];
        if (this.current) lines.push(`now:    ${this.current.title || this.current.url}`);
        for (const item of this.queue) {
            if (item.state === "resolving") lines.push(`queued: ${item.url}  (resolving...)`);
            else if (item.state === "ready") lines.push(`queued: ${item.title || item.url}`);
            else lines.push(`failed: ${item.url}  (${item.error})`);
        }
        return lines.length ? lines.join("\n") : "(queue is empty)";
    }

    // Start consuming music (called when the bot joins a voice channel).
    attach() {
        if (this.active) return;
        this.active = true;
        // The realtime clock runs for the whole attachment, not just while a
        // track plays: spoken announcements need a pump even with an empty queue.
        this.clock = setInterval(() => this.#pump(), 20);
        this.#advance();
    }

    // Stop consuming (bot left/kicked). The queue survives; the current track
    // restarts from the beginning when the bot joins again.
    detach() {
        if (!this.active) return;
        this.active = false;
        if (this.clock) {
            clearInterval(this.clock);
            this.clock = null;
        }
        this.#killProc();
        this.current = null;
        this.paused = false;
        this.speech.length = 0;
        this.speechPos = 0;
    }

    // Resolve a URL (or search query) and put it in the queue. A value that
    // is not a URL is treated as a YouTube search. The item keeps the original
    // text (so persistence/restore round-trips cleanly); the search prefix is
    // only applied at resolution time.
    async enqueue(url) {
        const item = { id: nextId++, url, title: "", file: null, state: "resolving", error: null, cached: false };
        this.queue.push(item);
        // Queuing while paused means "play this" - resume, like every music bot.
        if (this.paused) {
            this.paused = false;
            console.log("Queue add while paused - resuming playback");
        }
        this.emit("queue");
        try {
            // Persistent cache hit: same track queued before -> instant.
            const hit = this.#cacheHit(url);
            const resolveTarget = /^https?:\/\//i.test(url) ? url : `ytsearch1:${url}`;
            const files = hit
                ? hit
                : SPOTIFY_TRACK_RE.test(resolveTarget)
                  ? await this.#resolveSpotifyFast(resolveTarget)
                  : SPOTIFY_RE.test(resolveTarget)
                    ? await this.#resolveSpotify(resolveTarget)
                    : await this.#resolveYtDlp(resolveTarget);
            // The placeholder may have been skipped past already (skip/stop).
            const at = this.queue.findIndex((q) => q.id === item.id);
            if (at === -1) {
                if (!hit) for (const f of files) this.#cleanupFile(f.file);
                return;
            }
            const resolved = files.map((f, i) => ({
                id: nextId++,
                url,
                title: f.title,
                file: f.file,
                state: "ready",
                error: null,
                cached: !!hit,
            }));
            // Persistent cache store: move freshly resolved files into the
            // cache and repoint the queue items at their final paths.
            if (!hit) {
                const stored = this.#storeCache(url, resolved.map((r) => r.file));
                if (stored) resolved.forEach((r, i) => (r.file = stored[i]));
                this.#pruneCache();
            }
            this.queue.splice(at, 1, ...resolved);
            this.emit("queue");
            this.#advance();
        } catch (err) {
            item.state = "failed";
            item.error = err.message;
            console.warn(`Could not queue ${url}: ${err.message}`);
            this.emit("queue");
            this.#advance(); // don't let a failed head block the rest of the queue
        }
    }

    // Keep only the newest N cache entries so the disk can't grow forever.
    #pruneCache(max = 50) {
        try {
            const entries = fs
                .readdirSync(this.cacheDir, { withFileTypes: true })
                .filter((d) => d.isDirectory())
                .map((d) => {
                    const p = path.join(this.cacheDir, d.name);
                    return { p, mtime: fs.statSync(p).mtimeMs };
                })
                .sort((a, b) => b.mtime - a.mtime);
            for (const e of entries.slice(max)) fs.rmSync(e.p, { recursive: true, force: true });
        } catch (err) {
            console.warn(`Music cache prune failed: ${err.message}`);
        }
    }

    // Files previously resolved for this URL, or null.
    #cacheHit(url) {
        const dir = path.join(this.cacheDir, cacheKey(url));
        let names;
        try {
            names = fs.readdirSync(dir);
        } catch {
            return null;
        }
        // Titles saved next to the audio (cache files are renamed 000, 001...).
        let titles = [];
        try {
            titles = fs.readFileSync(path.join(dir, "titles.txt"), "utf8").split("\n");
        } catch {}
        const files = names
            .filter((f) => AUDIO_EXT.has(path.extname(f).slice(1).toLowerCase()))
            .sort()
            .map((f, i) => ({ title: titles[i]?.trim() || path.basename(f, path.extname(f)), file: path.join(dir, f) }));
        return files.length ? files : null;
    }

    // Move freshly resolved files into the persistent cache, renamed by index.
    // Returns the final paths, or null if storing failed.
    #storeCache(url, files) {
        const dir = path.join(this.cacheDir, cacheKey(url));
        try {
            fs.mkdirSync(dir, { recursive: true });
            const titles = [];
            files.forEach((file, i) => {
                titles.push(path.basename(file, path.extname(file)));
                const dest = path.join(dir, `${String(i).padStart(3, "0")}${path.extname(file)}`);
                try {
                    fs.renameSync(file, dest);
                } catch {
                    fs.copyFileSync(file, dest);
                    fs.unlink(file, () => {});
                }
            });
            fs.writeFileSync(path.join(dir, "titles.txt"), titles.join("\n"));
            return files.map((file, i) => path.join(dir, `${String(i).padStart(3, "0")}${path.extname(file)}`));
        } catch (err) {
            console.warn(`Music cache store failed for ${url}: ${err.message}`);
            return null;
        }
    }

    skip() {
        if (!this.current) return;
        this.#killProc(); // close handler advances the queue
    }

    togglePause() {
        this.paused = !this.paused;
        console.log(`Music ${this.paused ? "paused" : "resumed"} (proc: ${!!this.proc}, active: ${this.active})`);
    }

    setVolume(percent) {
        this.volume = Math.max(0, Math.min(2, percent / 100));
    }

    // Drop the nth queued item (1-based).
    remove(n) {
        const item = this.queue[n - 1];
        if (!item) return false;
        this.queue.splice(n - 1, 1);
        this.emit("queue");
        return true;
    }

    toggleLoop() {
        this.loop = !this.loop;
        this.emit("loop", this.loop);
        return this.loop;
    }

    stop() {
        this.queue.length = 0;
        this.current = null;
        this.paused = false;
        this.#killProc();
        this.emit("queue");
    }

    // Fast path for Spotify track links: the public oEmbed endpoint returns
    // the track title in ~200ms with no auth, and we search YouTube for it
    // directly with yt-dlp. That skips spotDL's whole pipeline (its secret
    // fetches alone cost ~10s). Falls back to spotDL on any failure.
    #resolveSpotifyFast(url) {
        return withLock(() => this.#resolveSpotifyViaSearch(url));
    }

    async #resolveSpotifyViaSearch(url) {
        try {
            // oEmbed is public and fast (~200ms) but intermittently 504s under
            // load; retry a couple of times before giving up.
            let title = "";
            let lastErr;
            for (let attempt = 0; attempt < 3 && !title; attempt++) {
                if (attempt) await new Promise((r) => setTimeout(r, 400 * attempt));
                try {
                    title = await this.#oembedTitle(url);
                } catch (err) {
                    lastErr = err;
                }
            }
            if (!title) throw lastErr || new Error("oembed gave no title");
            // Title alone is a weak search key ("Next Question" matched a
            // political commentary video). Pull artist + duration from the
            // embed page so we can score YouTube candidates properly.
            const meta = await this.#embedMeta(url).catch(() => ({ artist: "", durationSec: 0 }));
            const query = meta.artist ? `${meta.artist} - ${title}` : title;
            // Pick the best-matching upload instead of trusting search rank:
            // duration vs Spotify is the strongest signal (covers/lives/mashups
            // rarely match to the second), plus title/channel sanity + views.
            let target = `ytsearch1:"${query}"`;
            try {
                const entries = await ytSearch(query, 5);
                const best = this.#pickCandidate(entries, { ...meta, title });
                if (best) {
                    target = `https://www.youtube.com/watch?v=${best.id}`;
                    console.log(`Matched "${title}" -> "${best.title}" [${best.id}] (${best.duration}s vs spotify ${Math.round(meta.durationSec)}s)`);
                }
            } catch (err) {
                console.warn(`YouTube candidate search failed: ${err.message}; using plain search`);
            }
            const dir = fs.mkdtempSync(path.join(this.cacheDir, "sp-"));
            const template = path.join(dir, "%(playlist_index|0)03d - %(title).80s [%(id)s].%(ext)s");
            await run("yt-dlp", ["-f", "bestaudio/best", "--no-playlist", "--no-progress", "-o", template, target]);
            const files = this.#collect(dir);
            console.log(`Fast-resolved Spotify track via oEmbed: "${query}"`);
            return files;
        } catch (err) {
            console.warn(`Fast Spotify resolve failed (${err.message}); falling back to spotDL`);
            return this.#resolveSpotifyNow(url);
        }
    }

    // Artist name + duration (ms -> s) for a track, scraped from the public
    // embed page's JSON state.
    async #embedMeta(url) {
        const m = url.match(/spotify\.com\/(?:intl-[a-z]{2}-)?track\/([A-Za-z0-9]+)/i);
        if (!m) return { artist: "", durationSec: 0 };
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        try {
            const res = await fetch(`https://open.spotify.com/embed/track/${m[1]}`, { signal: ctrl.signal });
            if (!res.ok) return { artist: "", durationSec: 0 };
            const html = await res.text();
            const am = html.match(/"artists":\[\{"name":"((?:[^"\\]|\\.)+)"/);
            const dm = html.match(/"duration":([0-9]+)/);
            return {
                artist: am ? JSON.parse(`"${am[1]}"`) : "",
                durationSec: dm ? Number(dm[1]) / 1000 : 0,
            };
        } finally {
            clearTimeout(timer);
        }
    }

    // Score YouTube search candidates against the Spotify track and return the
    // best one (or null if there were no candidates).
    #pickCandidate(entries, meta) {
        if (!entries.length) return null;
        const words = String(meta.title || "")
            .toLowerCase()
            .split(/[^a-z0-9]+/)
            .filter((w) => w.length > 3);
        let best = null;
        let bestScore = -Infinity;
        for (const e of entries) {
            let s = 0;
            const t = String(e.title || "").toLowerCase();
            // Duration match is the strongest signal: the official upload (or a
            // faithful audio upload) matches Spotify to within a few seconds;
            // covers/lives/mashups/edits usually don't.
            if (meta.durationSec && e.duration) {
                const diff = Math.abs(e.duration - meta.durationSec);
                if (diff <= 3) s += 100;
                else if (diff <= 10) s += 60;
                else if (diff <= 30) s += 20;
                else s -= 40;
            }
            // Live streams / premieres are almost never what was queued.
            if (e.live_status && e.live_status !== "not_live") s -= 500;
            // Title sanity: contains the artist and/or the song's words.
            if (meta.artist && t.includes(meta.artist.toLowerCase())) s += 25;
            if (words.length) {
                const hits = words.filter((w) => t.includes(w)).length;
                s += Math.min(20, hits * 5);
            }
            // Official artist channel is a good sign.
            if (meta.artist && String(e.channel || "").toLowerCase().includes(meta.artist.toLowerCase())) s += 20;
            // View count as a weak tie-breaker (log scale, capped).
            s += Math.min(10, Math.log10((e.view_count || 1) + 1));
            if (s > bestScore) {
                bestScore = s;
                best = e;
            }
        }
        return best;
    }

    #oembedTitle(url) {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        return fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`, { signal: ctrl.signal })
            .then(async (res) => {
                if (!res.ok) throw new Error(`oembed HTTP ${res.status}`);
                const j = await res.json();
                return (j && j.title) || "";
            })
            .finally(() => clearTimeout(timer));
    }

    #resolveSpotify(url) {
        return withLock(() => this.#resolveSpotifyNow(url));
    }

    // The actual spotDL run - no lock here, so callers that already hold the
    // lock (the fast-path fallback) can use it without deadlocking.
    #resolveSpotifyNow(url) {
        fs.mkdirSync(this.cacheDir, { recursive: true });
        const dir = fs.mkdtempSync(path.join(this.cacheDir, "sp-"));
        const args = [
            url,
            "--output", dir,
            "--format", "mp3",
            "--overwrite", "skip",
            "--no-cache",
            "--cache-path", dir + ".cache",
        ];
        return run("spotdl", args).then(() => this.#collect(dir));
    }

    #resolveYtDlp(url) {
        return withLock(() => {
            fs.mkdirSync(this.cacheDir, { recursive: true });
            const dir = fs.mkdtempSync(path.join(this.cacheDir, "yt-"));
            const template = path.join(dir, "%(playlist_index|0)03d - %(title).80s [%(id)s].%(ext)s");
            const args = ["-f", "bestaudio/best", "--no-playlist", "--no-progress", "-o", template, url];
            // Only real playlist links download every track. A watch/video URL
            // that happens to carry a ?list= radio parameter is still a single
            // video - keeping --no-playlist there avoids grabbing a 400-track
            // radio dump and starving the queue.
            const isPlaylist = /spotify\.com\/playlist\/|music\.youtube\.com\/playlist\/|\/playlist\//i.test(url);
            if (isPlaylist) args.splice(1, 1);
            return run("yt-dlp", args).then(() => this.#collect(dir));
        });
    }

    // Audio files spotdl/yt-dlp just wrote, in playback order.
    #collect(dir) {
        const files = fs
            .readdirSync(dir)
            .filter((f) => AUDIO_EXT.has(path.extname(f).slice(1).toLowerCase()))
            .sort()
            .map((f) => ({ title: path.basename(f, path.extname(f)), file: path.join(dir, f) }));
        if (files.length === 0) throw new Error("no audio produced");
        return files;
    }

    #cleanupFile(file) {
        if (file) fs.unlink(file, () => {});
    }

    #advance() {
        if (!this.active || this.proc) return;
        // Drop FAILED items from the front - but NEVER items that are still
        // resolving: those get eaten here and lost forever when their promise
        // finally lands (findIndex -> -1). Wait for them instead; enqueue()
        // calls #advance again when they resolve or fail.
        while (this.queue.length && this.queue[0].state === "failed") {
            const bad = this.queue.shift();
            this.#cleanupFile(bad.file);
            this.emit("queue");
        }
        if (!this.queue.length) return;
        if (this.queue[0].state === "resolving") return;
        const item = this.queue.shift();
        this.current = item;
        this.paused = false;
        this.emit("track", item);
        this.emit("queue");
        this.#spawn(item);
    }

    #spawn(item) {
        const proc = spawn(
            "ffmpeg",
            // loudnorm brings quiet YouTube rips (-20dB-ish) up to a consistent
            // level so music is never inaudible next to full-scale TTS voices.
            ["-hide_banner", "-loglevel", "error", "-i", item.file, "-af", "loudnorm=I=-16:TP=-1.5:LRA=11", "-f", "s16le", "-ar", "48000", "-ac", "2", "pipe:1"],
            { stdio: ["ignore", "pipe", "pipe"] }
        );
        this.proc = proc;
        let warned = false;
        proc.stderr.on("data", () => {
            if (!warned) {
                warned = true;
                console.warn(`ffmpeg warning while playing ${item.title}`);
            }
        });
        const finish = () => {
            // Advance when THIS proc dies - whether it ended naturally (this.proc
            // is still it) or was killed by skip()/stop() (this.proc already nulled).
            // Only bail if a NEWER proc has taken over, so error+close double-fires
            // can't advance the queue twice.
            if (this.proc !== proc && this.proc !== null) return;
            this.proc = null;
            // NOTE: no clock teardown here - the realtime clock is owned by
            // attach()/detach() and must keep pumping (speech, silence frames).
            this.current = null;
            if (this.loop) {
                // Loop mode: put the track back and start it over from the
                // beginning (the file stays on disk either way).
                item.state = "ready";
                this.queue.push(item);
                this.emit("queue");
                this.#advance();
                return;
            }
            if (!item.cached) {
                this.#cleanupFile(item.file);
                try {
                    fs.rmdirSync(path.dirname(item.file));
                } catch {}
            }
            this.#advance();
        };
        proc.on("error", (err) => {
            console.warn(`ffmpeg failed for ${item.title}: ${err.message}`);
            finish();
        });
        proc.on("close", finish);
    }

    // One realtime 20 ms frame: music (or silence) with any queued speech mixed
    // in on top, ducked while the bot is talking. This is the ONLY audio path
    // into the Discord player.
    #pump() {
        if (!this.active) return;
        let frame = SILENCE_FRAME;
        if (this.proc && !this.paused) {
            const chunk = this.proc.stdout.read(FRAME_BYTES);
            if (chunk && chunk.length) {
                frame = chunk.length === FRAME_BYTES ? chunk : Buffer.concat([chunk, SILENCE_FRAME.subarray(chunk.length)]);
                this.pumpedBytes = (this.pumpedBytes || 0) + chunk.length;
            }
        }
        if (this.volume !== 1) frame = applyVolume(frame, this.volume);
        if (this.speech.length) frame = this.#mixSpeech(frame);
        this.out.push(frame);
    }

    // Add queued speech samples on top of one music frame (clamp to int16).
    #mixSpeech(frame) {
        const out = Buffer.allocUnsafe(FRAME_BYTES);
        let o = 0;
        while (o < FRAME_BYTES && this.speech.length) {
            const cur = this.speech[0];
            const n = Math.min(FRAME_BYTES - o, cur.length - this.speechPos);
            for (let i = 0; i < n; i += 2) {
                const m = frame.readInt16LE(o + i);
                const s = cur.readInt16LE(this.speechPos + i);
                out.writeInt16LE(Math.max(-32768, Math.min(32767, m + s)), o + i);
            }
            o += n;
            this.speechPos += n;
            if (this.speechPos >= cur.length) {
                this.speech.shift();
                this.speechPos = 0;
            }
        }
        // Anything left over is plain music.
        while (o < FRAME_BYTES) {
            out.writeInt16LE(frame.readInt16LE(o), o);
            o += 2;
        }
        return out;
    }

    #killProc() {
        const proc = this.proc;
        this.proc = null;
        if (proc) {
            try {
                proc.kill("SIGKILL");
            } catch {}
        }
        // NOTE: the realtime clock is owned by attach()/detach(), not here -
        // skip/stop must not stop the pump (speech + silence frames still flow).
    }
}