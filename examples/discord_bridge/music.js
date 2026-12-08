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

const SPOTIFY_RE = /^https?:\/\/(open\.)?spotify\.com\/(track|album|playlist|artist|episode|show)\//i;
const AUDIO_EXT = new Set(["mp3", "flac", "ogg", "opus", "m4a", "wav", "webm", "mka", "aac", "wma", "aiff"]);

// Stable cache key for a URL: Spotify track/episode IDs when available (so the
// same track queued again is instant), otherwise a hash of the full URL.
function cacheKey(url) {
    const m = url.match(/^https?:\/\/(open\.)?spotify\.com\/(track|episode|album|playlist)\/([A-Za-z0-9]+)/);
    const base = m ? `${m[2]}_${m[3]}` : url;
    return crypto.createHash("sha1").update(base).digest("hex").slice(0, 16);
}

// 48 kHz stereo s16le = 192,000 bytes per second; one 20 ms frame of it:
const FRAME_BYTES = 3840;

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
        this.#advance();
    }

    // Stop consuming (bot left/kicked). The queue survives; the current track
    // restarts from the beginning when the bot joins again.
    detach() {
        if (!this.active) return;
        this.active = false;
        this.#killProc();
        this.current = null;
        this.paused = false;
    }

    // Resolve a URL (or search query) and put it in the queue. A value that
    // is not a URL is treated as a YouTube search. The item keeps the original
    // text (so persistence/restore round-trips cleanly); the search prefix is
    // only applied at resolution time.
    async enqueue(url) {
        const item = { id: nextId++, url, title: "", file: null, state: "resolving", error: null, cached: false };
        this.queue.push(item);
        this.emit("queue");
        try {
            // Persistent cache hit: same track queued before -> instant.
            const hit = this.#cacheHit(url);
            const resolveTarget = /^https?:\/\//i.test(url) ? url : `ytsearch1:${url}`;
            const files = hit
                ? hit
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

    #resolveSpotify(url) {
        return withLock(() => {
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
        });
    }

    #resolveYtDlp(url) {
        return withLock(() => {
            fs.mkdirSync(this.cacheDir, { recursive: true });
            const dir = fs.mkdtempSync(path.join(this.cacheDir, "yt-"));
            const template = path.join(dir, "%(playlist_index|0)03d - %(title).80s [%(id)s].%(ext)s");
            const args = ["-f", "bestaudio/best", "--no-playlist", "--no-progress", "-o", template, url];
            // Playlist links: drop --no-playlist so every track gets queued.
            if (/\/playlist\?[?&]?list=|[?&]list=/.test(url)) args.splice(1, 1);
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
        while (this.queue.length && this.queue[0].state !== "ready") {
            const bad = this.queue.shift();
            this.#cleanupFile(bad.file);
            if (bad.state === "failed") this.emit("queue");
        }
        if (this.queue.length === 0) return;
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
            ["-hide_banner", "-loglevel", "error", "-i", item.file, "-f", "s16le", "-ar", "48000", "-ac", "2", "pipe:1"],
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
            if (this.proc !== proc) return;
            this.proc = null;
            clearInterval(this.clock);
            this.clock = null;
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
        proc.stdout.on("readable", () => this.#pump());
        // Realtime clock: read only one 20 ms frame per 20 ms so ffmpeg blocks
        // on its pipe instead of racing ahead and buffering whole tracks.
        this.clock = setInterval(() => this.#pump(), 20);
    }

    #pump() {
        if (!this.active || !this.proc) return;
        if (this.paused) return; // ffmpeg blocks on its pipe once we stop reading
        let budget = FRAME_BYTES;
        while (budget > 0) {
            let chunk = this.proc.stdout.read(Math.min(budget, 64 * 1024));
            if (!chunk || chunk.length === 0) break;
            if (this.volume !== 1) chunk = applyVolume(chunk, this.volume);
            const ok = this.out.push(chunk);
            this.pumpedBytes = (this.pumpedBytes || 0) + chunk.length;
            if (Math.floor(this.pumpedBytes / FRAME_BYTES) % 250 === 0 && this.pumpedBytes > 0) {
            }
            budget -= chunk.length;
        }
    }

    #killProc() {
        const proc = this.proc;
        this.proc = null;
        if (proc) {
            try {
                proc.kill("SIGKILL");
            } catch {}
        }
        if (this.clock) {
            clearInterval(this.clock);
            this.clock = null;
        }
    }
}