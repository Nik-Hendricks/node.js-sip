//Nik Hendricks 10/13/23
//Nik Hendricks 1/19/25
//TCP transport support added (RFC 3261 section 18: Content-Length framing,
//Via transport rewritten to TCP on outgoing messages).
const dgram = require('dgram')
const net = require('net')

class Transports {
    constructor(props){
        this.type = props.type;
        this.port = props.port;
        this.ip = props.ip;
        this.unique_debug_id = props.unique_debug_id || Math.floor(Math.random() * 100000000);
        this._message_handler = null;
        this._closed = false;
        if(this._is_tcp()){
            this._init_tcp();
        } else {
            this._init_udp();
        }
    }

    _is_tcp(){
        const t = String(this.type).toLowerCase();
        return t === 'tcp' || t === 'tcp4' || t === 'tcp6';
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

    _init_tcp(){
        // Per-peer outgoing connections keyed by "ip:port".
        this._connections = new Map();
        this._server = net.createServer((socket) => {
            socket.on('error', (err) => {
                console.error(`${this.unique_debug_id} TCP peer error:`, err && err.message ? err.message : err);
            });
            socket.on('close', () => this._forget(socket));
            this._track_socket(socket);
        });
        this._server.on('error', (err) => {
            console.error(`${this.unique_debug_id} TCP server error:`, err && err.message ? err.message : err);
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
        if(this.type && this._is_tcp()){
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
        console.log(`${this.unique_debug_id} Sending Message To: ${ip}:${port}`)
        if(this._is_tcp()){
            this._tcp_send(message, ip, port, callback);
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

    _tcp_send(message, ip, port, callback){
        if(this._closed){
            const err = new Error('Transport socket is closed');
            console.error(err.message);
            if(callback) callback(err);
            return;
        }
        // RFC 3261: over a connection-oriented transport the sent-by in Via must
        // advertise TCP so the far side does not try to send UDP back to us.
        const text = String(message).replace(/(Via: SIP\/2\.0\/)UDP/g, '$1TCP');
        const key = `${ip}:${port}`;
        let socket = this._connections.get(key);
        if(!socket){
            socket = net.connect(port, ip);
            this._connections.set(key, socket);
            // net.Socket buffers writes made before the connection is established;
            // the write callbacks fire once flushed or fail with an error on destroy.
            this._track_socket(socket);
            socket.on('error', (err) => {
                console.error(`${this.unique_debug_id} TCP send error:`, err && err.message ? err.message : err);
                this._connections.delete(key);
            });
            socket.on('close', () => {
                this._connections.delete(key);
            });
        }
        socket.write(text, (err) => { if(callback) callback(err); });
    }

    on(callback){
        if(this._is_tcp()){
            this._message_handler = callback;
            return;
        }
        this.socket.on('message', (msg, rinfo) => {
            console.log(`${this.unique_debug_id} Received Message From: ${rinfo.address}:${rinfo.port}`)
            console.log(msg.toString())
            callback(msg);
        })
    }
}

module.exports = Transports;