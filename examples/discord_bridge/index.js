// Call your SIP number, pick a Discord server and voice channel from the
// keypad, and talk in that channel through the bot.
//
//   1-9  choose an option; in a channel: 1 pause/play music, 2 skip, 3 stop music
//   *    go back (from a channel: leave it and go back to the list)
//   #    hang up (music keeps playing in the channel until stopped)
//
// Music links are queued out-of-band with play.sh ($play <url>, $skip,
// $pause, $stop, $queue) or by POSTing to http://127.0.0.1:8102/cmd.
import "dotenv/config";
import http from "node:http";
import { Client, Events, GatewayIntentBits, ChannelType, PermissionFlagsBits, MessageFlags, GuildMember, EmbedBuilder, ActivityType } from "discord.js";
import VOIP from "../../index.js";
import SIP from "../../SIP/index.js";
import { RtpStream } from "./rtp.js";
import { DiscordBridge } from "./discord-bridge.js";
import { MusicManager } from "./music.js";
import { speak, speak48k } from "./tts.js";

const config = {
    username: process.env.SIP_USERNAME,
    password: process.env.SIP_PASSWORD,
    server: process.env.SIP_SERVER,
    port: Number(process.env.SIP_PORT || 5060),
    localIp: process.env.SIP_LOCAL_IP,
    rtpPort: Number(process.env.RTP_PORT || 20000 + Math.floor(Math.random() * 10000)),
    discordToken: process.env.DISCORD_TOKEN,
};

for (const key of ["SIP_USERNAME", "SIP_PASSWORD", "SIP_SERVER", "SIP_LOCAL_IP", "DISCORD_TOKEN"]) {
    if (!process.env[key]) {
        console.error(`Missing ${key} in .env`);
        process.exit(1);
    }
}

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------------------------------------------------------------- Discord

const discord = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates, GatewayIntentBits.GuildMessages, GatewayIntentBits.MessageContent],
});
const discordReady = new Promise((resolve) => discord.once(Events.ClientReady, resolve));
// The Message Content intent is privileged: until it is enabled in the
// Developer Portal, Discord closes the gateway connection with a fatal
// "Used disallowed intents" error thrown inside @discordjs/ws. Swallow just
// that error so voice/SIP keep working; chat $commands stay unavailable.
process.on("uncaughtException", (err) => {
    if (/disallowed intents/i.test(err?.message || "")) {
        console.error("Discord: Message Content intent is disabled — enable it (Developer Portal -> Bot -> Privileged Gateway Intents) to use $commands in chat. Continuing without it.");
        return;
    }
    console.error("Uncaught:", err);
    process.exit(1);
});
discord.once(Events.ClientReady, () => console.log(`Discord: logged in as ${discord.user.tag}`));
discord.login(config.discordToken);

// ---------------------------------------------------------------- Music

const music = new MusicManager();
let musicOnDisconnect = null; // set while a call is being bridged

// Keep the persisted queue in sync with every change.
music.on("queue", () => music.saveState());
process.on("exit", () => music.saveState());
music.restoreState();
// Diagnostic: who destroys the music stream? (Premature close hunting)
music.out.on("error", (err) => console.error("music.out ERROR:\n" + (err.stack || err.message)));
music.out.on("close", () => console.log("music.out CLOSED"));

// Idle leave: if the bot is in a voice channel with no call and no music for
// IDLE_LEAVE_MS (default 10 min), leave the channel.
const IDLE_LEAVE_MS = Number(process.env.IDLE_LEAVE_MS ?? 10 * 60_000);
let lastMusicActivity = Date.now();
const bumpActivity = () => (lastMusicActivity = Date.now());
music.on("track", bumpActivity);
music.on("queue", bumpActivity);
setInterval(() => {
    if (!bridge.connection || call) return;
    if (Date.now() - lastMusicActivity < IDLE_LEAVE_MS) return;
    // Humans sitting in the channel? Stay - abandoning an audience is hostile
    // and reads as "the music broke".
    try {
        const c = discord.channels.cache.get(bridge.channelId);
        const humans = c ? c.members.filter((m) => !m.user.bot).size : 0;
        if (humans > 0) return;
    } catch {}
    console.log("Idle: no call and no music, leaving voice channel");
    bridge.leave();
    music.detach();
    setActivity(null);
}, 60_000);

// Announce new tracks and music actions to the phone while a call is bridged.
music.on("track", (item) => {
    if (call?.screen === "bridge") say(`Now playing: ${item.title}.`);
    announceTrack(item);
});
let lastPaused = false;
setInterval(() => {
    if (music.paused !== lastPaused) {
        lastPaused = music.paused;
        if (call?.screen === "bridge") say(music.paused ? "Music paused." : "Music resumed.");
        setActivity(music.paused && music.current ? `Paused: ${music.current.title}` : music.current ? `Now playing: ${music.current.title}` : null);
    }
}, 500);

const bridge = new DiscordBridge({
    onDisconnect: () => {
        if (call?.screen === "bridge") canGoBack() ? goBack() : hangup();
        else musicOnDisconnect?.();
    },
    onMusicPlayerError: scheduleMusicRecovery,
});

// Self-heal: if the music player dies (stream error), rebuild it. Debounced -
// one teardown can produce several error events.
let recovering = false;
function scheduleMusicRecovery() {
    if (recovering || !bridge.connection) return;
    recovering = true;
    setTimeout(() => {
        recovering = false;
        if (!bridge.connection) return;
        console.log("Music recovery: reviving stream + player");
        music.reviveStream();
        bridge.revive(music.out);
        music.attach();
    }, 500);
}

// Voice channels the bot can see, join and speak in.
function joinableChannels(guild) {
    const me = guild.members.me;
    if (!me) return [];
    const needed = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak];
    return [...guild.channels.cache.values()]
        .filter((c) => c.type === ChannelType.GuildVoice && c.joinable && c.permissionsFor(me).has(needed))
        .sort((a, b) => a.rawPosition - b.rawPosition);
}

// ---------------------------------------------------------------- Voice-channel speech + presence

// Speak text out to the voice channel everyone is in. The speech is mixed
// into the single music stream (MusicManager.injectSpeech) - a second audio
// player would fight the music player over the connection and one gets
// dropped. VC_TTS=0 disables spoken announcements (debugging).
async function sayVc(text) {
    if (process.env.VC_TTS === "0") return false;
    if (!bridge.connection) return false;
    try {
        const pcm = await speak48k(text);
        music.injectSpeech(pcm);
        return true;
    } catch (err) {
        console.warn(`VC speech failed: ${err.message}`);
        return false;
    }
}

// Bot status (the little "Playing/Listening …" line under its name).
// NB: ClientUser#setPresence is not promise-returning in discord.js v14.
function setActivity(name) {
    if (!discord.user) return;
    try {
        discord.user.setPresence({ activities: name ? [{ name, type: ActivityType.Listening }] : [], status: "online" });
    } catch (err) {
        console.warn(`Presence update failed: ${err.message}`);
    }
}

// A new track started: speak it in the channel, post a rich embed in the
// server's text channel, and show it as the bot's status.
async function announceTrack(item) {
    const title = item.title || item.url;
    setActivity(`Now playing: ${title}`);
    if (bridge.connection) sayVc(`Now playing, ${title}.`);
    postTrackEmbed(item);
}

// Thumbnail for a queued track: YouTube art for YT links, album art (via
// Spotify's public oEmbed) for Spotify track links, null otherwise.
const thumbCache = new Map();
async function thumbFor(url) {
    const yt = url.match(/[?&]v=([\w-]{11})/) || url.match(/youtu\.be\/([\w-]{11})/);
    if (yt) return `https://i.ytimg.com/vi/${yt[1]}/hqdefault.jpg`;
    if (/spotify\.com\/(track|episode)\//i.test(url)) {
        if (thumbCache.has(url)) return thumbCache.get(url);
        try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 5000);
            const res = await fetch(`https://open.spotify.com/oembed?url=${encodeURIComponent(url)}`, { signal: ctrl.signal });
            clearTimeout(timer);
            if (res.ok) {
                const thumb = (await res.json())?.thumbnail_url || null;
                thumbCache.set(url, thumb);
                return thumb;
            }
        } catch {}
        thumbCache.set(url, null);
    }
    return null;
}

// Post a rich embed for a track in the first text channel the bot can write
// embeds to. Fire and forget: embeds are decoration, never worth failing over.
async function postTrackEmbed(item) {
    try {
        const guild = bridge.connection?.guild;
        if (!guild) return;
        const channel = [...guild.channels.cache.values()]
            .filter(
                (c) =>
                    c.type === ChannelType.GuildText &&
                    c.permissionsFor(guild.members.me)?.has([PermissionFlagsBits.ViewChannel, PermissionFlagsBits.SendMessages, PermissionFlagsBits.EmbedLinks])
            )
            .sort((a, b) => a.rawPosition - b.rawPosition)[0];
        if (!channel) return;
        const embed = new EmbedBuilder()
            .setColor(0x5865f2)
            .setTitle(item.title || "Track")
            .setFooter({ text: `Queued in ${guild.name} · volume ${Math.round(music.volume * 100)}%${music.loop ? " · looping" : ""}` });
        if (/^https?:\/\//i.test(item.url)) embed.setURL(item.url);
        const thumb = await thumbFor(item.url);
        if (thumb) embed.setThumbnail(thumb);
        await channel.send({ embeds: [embed] });
    } catch (err) {
        console.warn(`Track embed failed: ${err.message}`);
    }
}

// ---------------------------------------------------------------- Phone audio

const rtp = new RtpStream({ port: config.rtpPort });
await rtp.listen();
rtp.on("dtmf", (key) => onKey(key));
rtp.on("audio", (pcm) => {
    if (call?.screen === "bridge") bridge.pushPhoneAudio(pcm);
});

// ---------------------------------------------------------------- Commands

// Shared command parser for the HTTP control endpoint and Discord messages:
//   $play <url|search text>, $skip, $pause, $stop, $loop, $volume, $remove, $queue, $say
async function runCommand(text) {
    const raw = String(text || "").trim().replace(/^\$\s*/, "");
    const sp = raw.indexOf(" ");
    const name = (sp === -1 ? raw : raw.slice(0, sp)).toLowerCase();
    const rest = sp === -1 ? "" : raw.slice(sp + 1).trim();
    switch (name) {
        case "play":
            if (!rest) return "usage: $play <url or search>";
            music.enqueue(rest);
            return `queued: ${rest}`;
        case "skip":
            music.skip();
            return "skipped";
        case "pause":
        case "resume":
            music.togglePause();
            return "toggled pause";
        case "stop":
            music.stop();
            setActivity(null);
            return "queue cleared";
        case "loop":
            return music.toggleLoop() ? "loop ON - the current track repeats" : "loop OFF";
        case "volume": {
            const v = Number(rest);
            if (!Number.isFinite(v)) return "usage: $volume <0-200>";
            music.setVolume(v);
            return `volume: ${Math.round(music.volume * 100)}%`;
        }
        case "remove": {
            const n = Number(rest);
            if (!Number.isInteger(n) || n < 1) return "usage: $remove <n> (positions from $queue)";
            return music.remove(n) ? `removed queue position ${n}` : `no such queue position: ${n}`;
        }
        case "queue":
            return music.queueList();
        case "join": {
            if (!rest) return "usage: $join <voice channel name or id>";
            let ch = null;
            for (const guild of discord.guilds.cache.values()) {
                ch = [...guild.channels.cache.values()].find(
                    (c) => c.type === ChannelType.GuildVoice && (c.name.toLowerCase() === rest.toLowerCase() || c.id === rest)
                );
                if (ch) break;
            }
            if (!ch) return `no voice channel named "${rest}"`;
            await autoJoin(ch);
            return `joining #${ch.name}`;
        }
        case "recover":
            // Debug: force the music self-heal path.
            scheduleMusicRecovery();
            return "recovery scheduled";
        case "say":
            if (!rest) return "usage: $say <text>";
            if (!bridge.connection) return "the bot is not in a voice channel";
            await sayVc(rest);
            return `said: "${rest}"`;
        case "state":
            return [
                `music:    ${music.paused ? "PAUSED" : music.current ? "playing" : music.active ? `idle (${music.queue.length} queued)` : "idle (not attached)"}`,
                `speech:   ${((music.speechInjected || 0) / 192000).toFixed(1)}s injected, ${music.speech.length} pending`,
                `attached: ${music.active}`,
                `pumped:   ${((music.pumpedBytes || 0) / 192000).toFixed(1)}s of audio sent`,
                `out buf:  ${music.out._readableState?.length ?? "?"} bytes buffered (${music.out._readableState?.length > 100000 ? "NOT BEING CONSUMED" : "being consumed"})`,
                `music player: ${bridge.musicPlayer ? bridge.musicPlayer.state?.status || "?" : "MISSING"}, conn: ${bridge.connection?.state?.status || "-"}`,
                `discord:  ${bridge.connection ? `connected to #${voiceChannelName()}` : "not connected"}`,
                `listeners: ${(() => {
                    try {
                        const c = discord.channels.cache.get(bridge.channelId);
                        return c ? c.members.filter((m) => !m.user.bot).size : 0;
                    } catch {
                        return 0;
                    }
                })()} humans in the bot's channel`,
                `call:     ${call ? `${call.screen} (screen)` : "none"}`,
                `volume:   ${Math.round(music.volume * 100)}%`,
                `loop:     ${music.loop ? "ON" : "off"}`,
            ].join("\n");
        default:
            return "commands: $play <url|search>, $skip, $pause, $stop, $loop, $volume <0-200>, $remove <n>, $queue, $say <text>, $join <channel>, $state";
    }
}

// Any message starting with $ in a text channel the bot can read runs as a
// command. Needs the Message Content intent enabled in the Developer Portal.
discord.on(Events.MessageCreate, async (msg) => {
    if (msg.author.bot) return;
    const text = msg.content.trim();
    if (!text.startsWith("$")) return;
    try {
        // Auto-join: $play or $say from chat while you're sitting in a voice
        // channel brings the bot to you - no phone call needed. It also MOVES
        // to your channel if you switched voice channels since it last joined.
        if (/^\$?\s*(play|say)\b/i.test(text)) {
            const vc = msg.member?.voice?.channel;
            if (vc) await autoJoin(vc);
        }
        await msg.reply(await runCommand(text));
    } catch (err) {
        console.error("Discord command reply failed:", err.message);
    }
});

// Bring the bot to a voice channel the user is sitting in. If the bot is
// already connected to a DIFFERENT channel, follow the user there - staying
// in the old channel is how "I queued music and heard nothing" happens.
async function autoJoin(vc) {
    if (!vc) return;
    if (bridge.connection) {
        if (bridge.channelId === vc.id) return;
        console.log(`Following user: moving from #${voiceChannelName()} to #${vc.name}`);
    }
    try {
        await bridge.join(vc, { musicStream: music.out });
        music.attach();
        console.log(`Auto-joined ${vc.name} for music`);
    } catch (err) {
        console.error(`Auto-join failed: ${err.message}`);
    }
}

function voiceChannelName() {
    try {
        return discord.channels.cache.get(bridge.channelId)?.name || "?";
    } catch {
        return "?";
    }
}

// ---------------------------------------------------------- Slash commands

// Native Discord UI: /play /skip /pause /stop /loop /volume /remove /queue.
// Registered per-guild on startup so they appear immediately (global commands
// can take up to an hour to propagate).
const SLASH_COMMANDS = [
    { name: "play", description: "Queue a track: Spotify/YouTube URL or search text", options: [{ name: "query", description: "URL or search text", type: 3, required: true }] },
    { name: "skip", description: "Skip to the next track" },
    { name: "pause", description: "Pause or resume the music" },
    { name: "stop", description: "Stop music and clear the queue" },
    { name: "loop", description: "Loop the current track" },
    { name: "volume", description: "Set music volume", options: [{ name: "percent", description: "0-200", type: 4, required: true }] },
    { name: "remove", description: "Remove a queued track by position", options: [{ name: "position", description: "queue position from /queue", type: 4, required: true }] },
    { name: "queue", description: "Show the queue" },
    { name: "say", description: "Have the bot speak this text in the voice channel", options: [{ name: "text", description: "What the bot says", type: 3, required: true }] },
];

discord.once(Events.ClientReady, async (client) => {
    for (const guild of client.guilds.cache.values()) {
        try {
            await guild.commands.set(SLASH_COMMANDS);
            console.log(`Slash commands registered in ${guild.name}`);
        } catch (err) {
            console.error(`Slash command registration failed in ${guild.name}:`, err.message);
        }
    }
});

discord.on(Events.InteractionCreate, async (interaction) => {
    if (!interaction.isChatInputCommand()) return;
    const name = interaction.commandName;
    // Same parser as the $ commands; build the equivalent command text.
    let text;
    if (name === "play") text = `$play ${interaction.options.getString("query", true)}`;
    else if (name === "volume") text = `$volume ${interaction.options.getInteger("percent", true)}`;
    else if (name === "remove") text = `$remove ${interaction.options.getInteger("position", true)}`;
    else if (name === "say") text = `$say ${interaction.options.getString("text", true)}`;
    else text = `$${name}`;

    // /play and /say also auto-join the caller's voice channel, like the $ commands.
    if ((name === "play" || name === "say") && !bridge.connection) {
        const vc = interaction.member instanceof GuildMember ? interaction.member.voice?.channel : null;
        if (vc) await autoJoin(vc);
    }

    try {
        await interaction.reply({ content: await runCommand(text), flags: MessageFlags.Ephemeral });
    } catch (err) {
        console.error(`Slash command /${name} reply failed:`, err.message);
    }
});

// ---------------------------------------------------------------- Music control over HTTP

// Local-only control endpoint: POST $play <url> | $skip | $pause | $stop | $loop | $queue
// to http://127.0.0.1:8102/cmd (see play.sh).
const control = http.createServer(async (req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", async () => {
        res.setHeader("content-type", "text/plain");
        res.end((await runCommand(body)) + "\n");
    });
});
control.listen(Number(process.env.MUSIC_CONTROL_PORT || 8102), "127.0.0.1", () => {
    console.log(`Music control: POST $play <url> to http://127.0.0.1:${Number(process.env.MUSIC_CONTROL_PORT || 8102)}/cmd`);
});

// ---------------------------------------------------------------- IVR

// The call in progress (one at a time). `token` changes on every screen
// change so stale prompts and replays stop on their own.
let call = null;

function navigate(screen) {
    call.token++;
    call.screen = screen;
    rtp.stopPrompt();
}

// Speak text to the caller. Resolves true if it played to the end.
async function say(text) {
    const token = call?.token;
    const audio = await speak(text);
    if (!call || call.token !== token) return false;
    return rtp.play(audio);
}

// Speak a menu, repeating it every few seconds until a key is pressed.
async function menu(text) {
    const token = call.token;
    while (call?.token === token) {
        if (!(await say(text))) return;
        await delay(4000);
    }
}

function listOptions(names) {
    return names.map((name, i) => `Press ${i + 1} for ${name}.`).join(" ");
}

function showGuilds() {
    navigate("guild");
    const guilds = [...discord.guilds.cache.values()]
        .filter((g) => joinableChannels(g).length > 0)
        .sort((a, b) => a.name.localeCompare(b.name));

    if (guilds.length === 0) {
        return say("The bot can't join any voice channels. Goodbye.").then(hangup);
    }
    if (guilds.length === 1) {
        call.guildSkipped = true;
        return showChannels(guilds[0]);
    }
    call.guildSkipped = false;
    call.options = guilds.slice(0, 9);
    menu(`Choose a server. ${listOptions(call.options.map((g) => g.name))} Press pound to hang up.`);
}

function showChannels(guild) {
    navigate("channel");
    call.guild = guild;
    const channels = joinableChannels(guild);

    if (channels.length === 0) {
        return say(`There are no voice channels I can join in ${guild.name}.`).then((done) => {
            if (done) call.guildSkipped ? hangup() : showGuilds();
        });
    }
    if (channels.length === 1) {
        call.channelSkipped = true;
        return joinChannel(channels[0]);
    }
    call.channelSkipped = false;
    call.options = channels.slice(0, 9);
    const back = call.guildSkipped ? "" : " Press star to go back.";
    menu(`Choose a voice channel in ${guild.name}. ${listOptions(call.options.map((c) => c.name))}${back} Press pound to hang up.`);
}

async function joinChannel(channel) {
    navigate("bridge");
    const token = call.token;
    say(`Joining ${channel.name}.`);
    // Already connected to this exact channel (e.g. hung up earlier with
    // music playing)? Don't tear down and rejoin; just take control again.
    const alreadyIn = bridge.connection && bridge.channelId === channel.id;
    try {
        if (!alreadyIn) await bridge.join(channel, { musicStream: music.out });
    } catch (err) {
        console.error(`Could not join ${channel.name}:`, err.message);
        if (call?.token !== token) return;
        if (await say("Sorry, I couldn't join that channel.")) canGoBack() ? goBack() : hangup();
        return;
    }
    // The caller pressed a key or hung up while we were connecting.
    if (call?.token !== token) {
        // Keep the music playing if a call is queued, otherwise leave.
        if (!music.isActive()) bridge.leave();
        return;
    }

    console.log(`Bridged call to #${channel.name} in ${channel.guild.name}`);
    musicOnDisconnect = () => {
        // Bot was kicked/deafened out of the channel mid-call.
        musicOnDisconnect = null;
        music.detach();
        if (call) hangup();
    };
    rtp.setSource(() => bridge.pullMix());
    music.attach();
    const back = canGoBack() ? "Press star to leave, or pound to hang up." : "Press pound to hang up.";
    say(`Connected to ${channel.name}. ${back}`);
}

function leaveChannel() {
    rtp.setSource(null);
    bridge.leave();
}

function canGoBack() {
    if (call.screen === "bridge") return !call.channelSkipped || !call.guildSkipped;
    if (call.screen === "channel") return !call.guildSkipped;
    return false;
}

function goBack() {
    if (!canGoBack()) return;
    if (call.screen === "bridge") {
        leaveChannel();
        return call.channelSkipped ? showGuilds() : showChannels(call.guild);
    }
    showGuilds();
}

function onKey(key) {
    if (!call) return;
    console.log(`Key pressed: ${key}`);
    if (key === "#") return hangup();
    if (key === "*") return goBack();

    // In a channel, digits control the music queue.
    if (call.screen === "bridge") {
        if (key === "1") music.togglePause();
        else if (key === "2") music.skip();
        else if (key === "3") music.stop();
        else if (key === "0") say(music.toggleLoop() ? "Looping this track." : "Loop off.");
        return;
    }

    const choice = call.options?.[Number(key) - 1];
    if (!choice || key === "0") return;
    if (call.screen === "guild") showChannels(choice);
    else if (call.screen === "channel") joinChannel(choice);
}

// ---------------------------------------------------------------- SIP

function endCall() {
    if (!call) return;
    call.token++;
    musicOnDisconnect = null;
    // Hanging up with music queued leaves the bot in the channel playing on;
    // that is the music-bot behavior. Everything else leaves as before.
    if (!music.isActive()) {
        leaveChannel();
        music.detach();
    }
    rtp.stop();
    call = null;
    console.log("Call ended");
}

function hangup() {
    if (!call) return;
    sendBye(call.dialog);
    endCall();
}

function sendBye(dialog) {
    // In-dialog requests go to the caller's Contact (the target the provider issued).
    const target = dialog.contact?.username
        ? dialog.contact
        : { username: dialog.remote_username, ip: dialog.remote_ip, port: dialog.remote_port };
    const targetPort = target.port || 5060;
    const local = { username: config.username, ip: config.localIp, port: sip.transport.port };

    sip.server_send(
        SIP.Builder.SIPMessageObject({
            method: "BYE",
            requestUri: `sip:${target.username}@${target.ip}:${targetPort}`,
            headers: {
                Via: { uri: { ip: config.localIp, port: sip.transport.port }, branch: SIP.Builder.generateBranch() },
                To: { contact: { username: dialog.remote_username, ip: dialog.remote_ip }, tag: dialog.remote_tag },
                From: { contact: local, tag: dialog.local_tag },
                CSeq: { count: 1, method: "BYE" },
                "Call-ID": dialog.callId,
                Contact: { contact: local },
            },
        }),
        target.ip,
        targetPort
    );
}

// What we answer calls with: G.711 uLaw audio plus keypad events.
const answerSdp = [
    "v=0",
    `o=${config.username} 0 0 IN IP4 ${config.localIp}`,
    "s=discord-bridge",
    `c=IN IP4 ${config.localIp}`,
    "t=0 0",
    `m=audio ${config.rtpPort} RTP/AVP 0 101`,
    "a=rtpmap:0 PCMU/8000",
    "a=rtpmap:101 telephone-event/8000",
    "a=fmtp:101 0-16",
    "a=ptime:20",
    "a=sendrecv",
].join("\r\n") + "\r\n";

async function onIncomingCall(event) {
    // The library has already answered with answerSdp.
    const headers = SIP.Parser.ParseHeaders(event.message.headers);
    const dialog = { ...event.dialog, callId: headers["Call-ID"], contact: headers.Contact?.contact };

    if (call?.callId === dialog.callId) {
        rtp.start(dialog.remote_sdp); // re-INVITE: the caller's media address changed
        return;
    }
    if (call) {
        console.log(`Busy: hanging up extra call from ${dialog.remote_username}`);
        return sendBye(dialog);
    }

    console.log(`Call from ${dialog.remote_username}`);
    call = { callId: dialog.callId, dialog, token: 0, screen: null, options: [] };
    try {
        rtp.start(dialog.remote_sdp);
    } catch (err) {
        console.error(err.message);
        return hangup();
    }

    const thisCall = call;
    await discordReady;
    if (call === thisCall) showGuilds();
}

// One handler for every SIP event, reused by the registration-retry path so
// the event chain never gets orphaned on a no-op callback.
function handleSipEvent(event) {
    if (!event) return;
    if (event.type === "REGISTERED") {
        console.log(`SIP: registered as ${config.username}. Call that number to start.`);
    } else if (event.type === "REGISTER_FAILED") {
        // Registration can be bounced (provider nonce churn). Retry instead of dying.
        console.error("SIP registration failed:", event.message?.statusCode, event.message?.statusText, "— retrying in 5s");
        setTimeout(() => {
            try {
                sip.register(
                    {
                        username: config.username,
                        register_password: config.password,
                        register_ip: config.server,
                        register_port: config.port,
                    },
                    handleSipEvent
                );
            } catch (err) {
                console.error("Re-register failed:", err.message);
            }
        }, 5000);
    } else if (event.type === "INCOMING_CALL") {
        onIncomingCall(event);
    } else if (event.type === "BYE") {
        const callId = SIP.Parser.ParseHeaders(event.message.headers)["Call-ID"];
        if (call && callId === call.callId) {
            console.log("Caller hung up");
            endCall();
        }
    }
}

const sip = new VOIP(
    {
        type: "client",
        username: config.username,
        register_password: config.password,
        register_ip: config.server,
        register_port: config.port,
        accept_sdp: answerSdp,
        transport: { type: "udp4", port: 0, ip: config.localIp },
    },
    handleSipEvent
);

process.on("SIGINT", () => {
    hangup();
    discord.destroy();
    setTimeout(() => process.exit(0), 300);
});
