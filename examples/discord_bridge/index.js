// Call your SIP number, pick a Discord server and voice channel from the
// keypad, and talk in that channel through the bot.
//
//   1-9  choose an option
//   *    go back (from a channel: leave it and go back to the list)
//   #    hang up
import "dotenv/config";
import { Client, Events, GatewayIntentBits, ChannelType, PermissionFlagsBits } from "discord.js";
import VOIP from "../../index.js";
import SIP from "../../SIP/index.js";
import { RtpStream } from "./rtp.js";
import { DiscordBridge } from "./discord-bridge.js";
import { speak } from "./tts.js";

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

const discord = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates] });
const discordReady = new Promise((resolve) => discord.once(Events.ClientReady, resolve));
discord.once(Events.ClientReady, () => console.log(`Discord: logged in as ${discord.user.tag}`));
discord.login(config.discordToken);

const bridge = new DiscordBridge({
    onDisconnect: () => {
        if (call?.screen === "bridge") canGoBack() ? goBack() : hangup();
    },
});

// Voice channels the bot can see, join and speak in.
function joinableChannels(guild) {
    const me = guild.members.me;
    if (!me) return [];
    const needed = [PermissionFlagsBits.ViewChannel, PermissionFlagsBits.Connect, PermissionFlagsBits.Speak];
    return [...guild.channels.cache.values()]
        .filter((c) => c.type === ChannelType.GuildVoice && c.joinable && c.permissionsFor(me).has(needed))
        .sort((a, b) => a.rawPosition - b.rawPosition);
}

// ---------------------------------------------------------------- Phone audio

const rtp = new RtpStream({ port: config.rtpPort });
await rtp.listen();
rtp.on("dtmf", (key) => onKey(key));
rtp.on("audio", (pcm) => {
    if (call?.screen === "bridge") bridge.pushPhoneAudio(pcm);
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
    try {
        await bridge.join(channel);
    } catch (err) {
        console.error(`Could not join ${channel.name}:`, err.message);
        if (call?.token !== token) return;
        if (await say("Sorry, I couldn't join that channel.")) canGoBack() ? goBack() : hangup();
        return;
    }
    // The caller pressed a key or hung up while we were connecting.
    if (call?.token !== token) return bridge.leave();

    console.log(`Bridged call to #${channel.name} in ${channel.guild.name}`);
    rtp.setSource(() => bridge.pullMix());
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

    const choice = call.options?.[Number(key) - 1];
    if (!choice || key === "0") return;
    if (call.screen === "guild") showChannels(choice);
    else if (call.screen === "channel") joinChannel(choice);
}

// ---------------------------------------------------------------- SIP

function endCall() {
    if (!call) return;
    call.token++;
    leaveChannel();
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
    (event) => {
        if (!event) return;
        if (event.type === "REGISTERED") {
            console.log(`SIP: registered as ${config.username}. Call that number to start.`);
        } else if (event.type === "REGISTER_FAILED") {
            console.error("SIP registration failed:", event.message?.statusCode, event.message?.statusText);
            process.exit(1);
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
);

process.on("SIGINT", () => {
    hangup();
    discord.destroy();
    setTimeout(() => process.exit(0), 300);
});
