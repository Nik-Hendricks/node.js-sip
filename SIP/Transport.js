//Nik Hendricks 10/13/23
//Nik Hendricks 1/19/25
//TCP and TLS transport support added (RFC 3261 section 18: Content-Length framing,
//Via transport rewritten to TCP/TLS on outgoing messages).
const dgram = require('dgram')
const net = require('net')
const tls = require('tls')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { execFileSync } = require('child_process')
const debug = require('../utils_debug')

class Transports {
    constructor(props){
        this.type = props.type;
        this.port = props.port;
        this.ip = props.ip;
        this._tls_props = props.tls || {};
        this.unique_debug_id = props.unique_debug_id || Math.floor(Math.random() * 100000000);
        this._message_handler = null;
        this._closed = false;
        if(this._is_stream()){
            this._init_stream();
        } else {
            this._init_udp();
        }
    }

    _is_stream(){
        const t = String(this.type).toLowerCase();
        return t.startsWith('tcp') || t === 'tls' || t === 'tls4';
    }

    _is_tls(){
        const t = String(this.type).toLowerCase();
        return t === 'tls' || t === 'tls4';
    }

    _stream_protocol(){
        return this._is_tls() ? 'TLS' : 'TCP';
    }

    // Resolves TLS credentials: uses props.tls key/cert/ca (inline PEM or file
    // paths) when provided, otherwise generates a self-signed certificate once
    // via the openssl CLI so TLS works out of the box.
    _tls_credentials(){
        if(this._tls_creds) return this._tls_creds;
        const p = this._tls_props;
        const read = (value) => {
            if(value === undefined || value === null) return undefined;
            const str = String(value);
            return str.includes('-----BEGIN') ? str : fs.readFileSync(str);
        };
        if(p.key || p.cert){
            this._tls_creds = { key: read(p.key), cert: read(p.cert), ca: read(p.ca) };
            return this._tls_creds;
        }
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'node-js-sip-tls-'));
        const keyPath = path.join(dir, 'key.pem');
        const certPath = path.join(dir, 'cert.pem');
        execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-keyout', keyPath, '-out', certPath, '-days', '365', '-nodes', '-subj', '/CN=node.js-sip'], { stdio: 'ignore' });
        this._tls_creds = { key: fs.readFileSync(keyPath), cert: fs.readFileSync(certPath), ca: read(p.ca) };
        try { fs.unlinkSync(keyPath); fs.unlinkSync(certPath); fs.rmdirSync(dir); } catch (e) {}
        return this._tls_creds;
    }

    // Whether to verify the peer certificate on outgoing connections. Verified
    // only when a CA (or an explicit rejectUnauthorized) is configured.
    _verify_peer(){
        if(this._tls_props.rejectUnauthorized !== undefined){
            return this._tls_props.rejectUnauthorized;
        }
        return !!this._tls_props.ca;
    }

    _init_udp(){
        this.socket = dgram.createSocket(this.type);
        this.socket.on('error', (err) => {
            console.error(`${this.unique_debug_id} Socket error:`, err && err.message ? err.message : err);
        });
        this.socket.bind(this.port, this.ip, () => {
            // Binding is complete; socket is ready for send/receive.
        });
    }

    _init_stream(){
        // Per-peer outgoing connections keyed by "ip:port".
        this._connections = new Map();
        const on_connection = (socket) => {
            socket.on('error', (err) => {
                console.error(`${this.unique_debug_id} ${this._stream_protocol()} peer error:`, err && err.message ? err.message : err);
            });
            socket.on('close', () => this._forget(socket));
            this._track_socket(socket);
        };
        if(this._is_tls()){
            this._server = tls.createServer(this._tls_credentials(), on_connection);
        } else {
            this._server = net.createServer(on_connection);
        }
        this._server.on('error', (err) => {
            console.error(`${this.unique_debug_id} ${this._stream_protocol()} server error:`, err && err.message ? err.message : err);
        });
        this._server.listen(this.port, this.ip, () => {
            // Pick up the real bound port when 0 (ephemeral) was requested.
            try { this.port = this._server.address().port; } catch (e) {}
        });
    }

    _track_socket(socket){
        let buffer = Buffer.alloc(0);
        socket.on('data', (chunk) => {
            buffer = Buffer.concat([buffer, chunk]);
            // Frame complete SIP messages by Content-Length; emit each one.
            while(true){
                const header_end = buffer.indexOf('\r\n\r\n');
                if(header_end === -1) break;
                const header_str = buffer.slice(0, header_end).toString();
                const m = header_str.match(/content-length:\s*(\d+)/i);
                const body_len = m ? parseInt(m[1], 10) : 0;
                const total = header_end + 4 + body_len;
                if(buffer.length < total) break;
                const msg = buffer.slice(0, total);
                buffer = buffer.slice(total);
                this._emit(msg);
            }
        });
    }

    _forget(socket){
        for(const [key, s] of this._connections){
            if(s === socket) this._connections.delete(key);
        }
    }

    _emit(msg){
        if(this._message_handler){
            try { this._message_handler(msg); } catch (e) { console.error(e); }
        }
    }

    close(callback){
        this._closed = true;
        if(this._is_stream()){
            const sockets = Array.from((this._connections || new Map()).values());
            if(this._connections) this._connections.clear();
            sockets.forEach((s) => { try { s.destroy(); } catch (e) {} });
            if(this._server){
                try { this._server.close(callback); } catch (e) { if (callback) callback(e); }
                this._server = null;
            } else if (callback) {
                callback();
            }
            return;
        }
        if(this.socket){
            try { this.socket.close(callback); } catch (e) { if (callback) callback(e); }
            this.socket = null;
        } else if (callback) {
            callback();
        }
    }

    send(message, ip, port, callback){
        debug.sip(`${this.unique_debug_id} Sending Message To: ${ip}:${port}`)
        debug.sip(message.toString())
        if(this._is_stream()){
            this._stream_send(message, ip, port, callback);
            return;
        }
        if(this.socket === null){
            const err = new Error('Transport socket is closed');
            console.error(err.message);
            if(callback) callback(err);
            return;
        }
        this.socket.send(message, port, ip, (err) => {
            if(err){
                console.error(`${this.unique_debug_id} Send error:`, err && err.message ? err.message : err);
            }
            if(callback) callback(err);
        })
    }

    _stream_send(message, ip, port, callback){
        if(this._closed){
            const err = new Error('Transport socket is closed');
            console.error(err.message);
            if(callback) callback(err);
            return;
        }
        // RFC 3261: over a connection-oriented transport the sent-by in Via must
        // advertise TCP/TLS so the far side does not try to send UDP back to us.
        const text = String(message).replace(new RegExp('(Via: SIP\\/2\\.0\\/)UDP', 'g'), `Via: SIP/2.0/${this._stream_protocol()}`);
        const key = `${ip}:${port}`;
        let socket = this._connections.get(key);
        if(!socket){
            if(this._is_tls()){
                socket = tls.connect({
                    host: ip,
                    port,
                    servername: ip,
                    rejectUnauthorized: this._verify_peer(),
                    ca: this._tls_credentials().ca,
                });
            } else {
                socket = net.connect(port, ip);
            }
            this._connections.set(key, socket);
            // Stream sockets buffer writes made before the connection is
            // established; write callbacks fire once flushed or fail on destroy.
            this._track_socket(socket);
            socket.on('error', (err) => {
                console.error(`${this.unique_debug_id} ${this._stream_protocol()} send error:`, err && err.message ? err.message : err);
                this._connections.delete(key);
            });
            socket.on('close', () => {
                this._connections.delete(key);
            });
        }
        socket.write(text, (err) => { if(callback) callback(err); });
    }

    on(callback){
        if(this._is_stream()){
            this._message_handler = callback;
            return;
        }
        this.socket.on('message', (msg, rinfo) => {
            debug.sip(`${this.unique_debug_id} Received Message From: ${rinfo.address}:${rinfo.port}`)
            debug.sip(msg.toString())
            callback(msg);
        })
    }
}

module.exports = Transports;