#!/usr/bin/env node
'use strict';

// phone_mcp_server.js — expose the live SIP bridge to pi (or any MCP client).
//
// Register once:
//   pi mcp add -l phone -- node examples/phone_mcp_server.js
// (or drop an entry into .pi/mcp.json; this repo ships one.)
//
// Tools:
//   phone_status, phone_dial, phone_hangup, phone_stats,
//   phone_list_menus, phone_load_menu, phone_play, phone_audio_mode
//
// The server spawns examples/live_agent_bridge.js as a child and translates
// MCP tool calls into the bridge's JSON-line control protocol. Bridge events
// (registered, call_state, dtmf, ivr_state, media_stats) are forwarded as MCP
// log notifications, which pi appends to ~/.pi/agent/mcp.log.
//
// Audio itself does NOT flow through MCP (a phone call is 40 packets/s per
// direction — wrong tool for JSON-RPC). Live voice rides the bridge's TCP
// audio socket (PHONE_AUDIO_PORT, default 8100): raw 8 kHz mu-law, duplex.
// See examples/talk_bridge.js for a microphone/speaker bridge.

const path = require('path');
const { spawn } = require('child_process');

const PROTOCOL_ID = '2024-11-05';
const SERVER_INFO = { name: 'phone', version: '1.0.0' };

const TOOLS = [
    {
        name: 'phone_status',
        description: 'SIP bridge status: registration, active call, audio socket, loaded IVR menu, recent DTMF.',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'phone_dial',
        description: 'Place an outbound PSTN/SIP call through the registered provider account.',
        inputSchema: {
            type: 'object',
            properties: { number: { type: 'string', description: 'Destination number, e.g. +14175017610' } },
            required: ['number'],
            additionalProperties: false,
        },
    },
    {
        name: 'phone_hangup',
        description: 'Hang up the active call (inbound or outbound).',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'phone_stats',
        description: 'RTP media statistics for the active call (packets in/out, ports, codecs seen).',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'phone_list_menus',
        description: 'List available IVR menu definitions (phone-agent/ivr_menus/*.json).',
        inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    },
    {
        name: 'phone_load_menu',
        description: 'Load an arbitrary IVR menu by name and apply it to the active call. Menus are JSON state machines (digits -> state/hangup/collect); you can author new ones under phone-agent/ivr_menus/ at any time.',
        inputSchema: {
            type: 'object',
            properties: { name: { type: 'string', description: 'Menu name (file stem under phone-agent/ivr_menus), e.g. "demo"' } },
            required: ['name'],
            additionalProperties: false,
        },
    },
    {
        name: 'phone_play',
        description: 'Play a prompt to the active call. In file audio mode it loops the raw .ulaw file; in live mode it paces it through the live feed. Name resolves to <name>.ulaw in phone-agent/ivr_menus then phone-agent/ivr_prompts.',
        inputSchema: {
            type: 'object',
            properties: { name: { type: 'string', description: 'Prompt name (e.g. "main") or path to a raw .ulaw file' } },
            required: ['name'],
            additionalProperties: false,
        },
    },
    {
        name: 'phone_audio_mode',
        description: 'Switch the call audio path: "file" streams prompt .ulaw files as RTP; "live" makes the call a duplex pipe — caller audio arrives on the audio TCP socket and bytes you write there go out as RTP (this is how you talk to the call with a TTS/STT pipeline).',
        inputSchema: {
            type: 'object',
            properties: { mode: { type: 'string', enum: ['file', 'live'] } },
            required: ['mode'],
            additionalProperties: false,
        },
    },
];

// ---------------- bridge child process ----------------

let bridge = null;
let bridgeDead = true;
const pending = new Map(); // id -> {resolve, reject, timer}
let nextId = 1;

function bridgeLog(level, data) {
    // Forward bridge events to the MCP client as log notifications.
    try {
        process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/message',
            params: { level, logger: 'phone', data: typeof data === 'string' ? data : JSON.stringify(data) },
        }) + '\n');
    } catch (e) { /* stdio went away */ }
}

function startBridge() {
    if (bridge && !bridgeDead) return bridge;
    bridge = spawn(process.execPath, [path.join(__dirname, 'live_agent_bridge.js')], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: process.env,
    });
    bridgeDead = false;
    let outBuf = '';
    bridge.stdout.on('data', (chunk) => {
        outBuf += chunk.toString('utf8');
        let idx;
        while ((idx = outBuf.indexOf('\n')) !== -1) {
            const line = outBuf.slice(0, idx).trim();
            outBuf = outBuf.slice(idx + 1);
            if (!line) continue;
            handleBridgeLine(line);
        }
    });
    bridge.stderr.on('data', (chunk) => {
        const text = chunk.toString('utf8').trim();
        if (text) bridgeLog('info', text);
    });
    bridge.on('exit', (code) => {
        bridgeDead = true;
        bridge = null;
        for (const [, p] of pending) {
            clearTimeout(p.timer);
            p.reject(new Error('bridge exited (code ' + code + ')'));
        }
        pending.clear();
        bridgeLog('warning', 'bridge exited, will respawn on next tool call');
    });
    return bridge;
}

function handleBridgeLine(line) {
    let msg;
    try { msg = JSON.parse(line); } catch (e) { return; }
    if (msg.type === 'resp') {
        const p = pending.get(msg.id);
        if (!p) return;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg);
        else p.reject(new Error(msg.error || 'bridge command failed'));
        return;
    }
    if (msg.type === 'event') {
        bridgeLog('info', msg);
    }
}

function callBridge(cmd, args, timeoutMs) {
    return new Promise((resolve, reject) => {
        const b = startBridge();
        if (bridgeDead) return reject(new Error('bridge is not running'));
        const id = nextId++;
        const timer = setTimeout(() => {
            pending.delete(id);
            reject(new Error('bridge command "' + cmd + '" timed out after ' + timeoutMs + 'ms'));
        }, timeoutMs || 10000);
        if (typeof timer.unref === 'function') timer.unref();
        pending.set(id, { resolve, reject, timer });
        try {
            b.stdin.write(JSON.stringify(Object.assign({ id, cmd }, args || {})) + '\n');
        } catch (e) {
            pending.delete(id);
            clearTimeout(timer);
            reject(e);
        }
    });
}

// ---------------- MCP protocol ----------------

function send(result, id) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}

function sendError(id, code, message) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code, message } }) + '\n');
}

function toolResult(obj) {
    return { content: [{ type: 'text', text: JSON.stringify(obj, null, 2) }], isError: false };
}

function toolError(message) {
    return { content: [{ type: 'text', text: String(message && message.message || message) }], isError: true };
}

async function executeTool(name, args) {
    switch (name) {
        case 'phone_status': return toolResult(await callBridge('status'));
        case 'phone_stats': return toolResult(await callBridge('stats'));
        case 'phone_dial': return toolResult(await callBridge('dial', args, 20000));
        case 'phone_hangup': return toolResult(await callBridge('hangup'));
        case 'phone_list_menus': return toolResult(await callBridge('list_menus'));
        case 'phone_load_menu': return toolResult(await callBridge('load_menu', args));
        case 'phone_play': return toolResult(await callBridge('play', args));
        case 'phone_audio_mode': return toolResult(await callBridge('audio_mode', args));
        default:
            sendError(null, -32601, 'unknown tool: ' + name);
            return null;
    }
}

let inputBuffer = '';
process.stdin.on('data', (chunk) => {
    inputBuffer += chunk.toString('utf8');
    let idx;
    while ((idx = inputBuffer.indexOf('\n')) !== -1) {
        const line = inputBuffer.slice(0, idx).trim();
        inputBuffer = inputBuffer.slice(idx + 1);
        if (!line) continue;
        handleMcp(line);
    }
});
process.stdin.on('end', () => process.exit(0));

function handleMcp(line) {
    let msg;
    try { msg = JSON.parse(line); } catch (e) { return; }

    // Notifications: nothing to do except keep the bridge warm.
    if (msg.id === undefined || msg.id === null) {
        if (msg.method === 'notifications/initialized') startBridge();
        return;
    }

    if (msg.method === 'initialize') {
        send({
            protocolVersion: (msg.params && msg.params.protocolVersion) || PROTOCOL_ID,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
        }, msg.id);
        return;
    }

    if (msg.method === 'tools/list') {
        send({ tools: TOOLS }, msg.id);
        return;
    }

    if (msg.method === 'tools/call') {
        const name = msg.params && msg.params.name;
        const args = (msg.params && msg.params.arguments) || {};
        executeTool(name, args)
            .then((res) => { if (res) send(res, msg.id); })
            .catch((err) => send(toolError(err), msg.id));
        return;
    }

    if (msg.method === 'ping') {
        send({}, msg.id);
        return;
    }

    sendError(msg.id, -32601, 'method not found: ' + msg.method);
}

process.on('SIGINT', () => process.exit(0));
process.on('SIGTERM', () => { if (bridge) try { bridge.kill('SIGTERM'); } catch (e) {} process.exit(0); });