//Nik Hendricks 10/13/23
const SIP = require('./SIP')
const utils = require('./utils')
const debug = require('./utils_debug')
const SDPParser = require('./SDP')
const RTP = require('./RTP')

class VOIP{
    constructor(props, callback){
        props = props || {};
        this.transparent = props.transparent || false; //enableing transparent mode will cause the deafault repsonses to be bypassed and the user will have to handle the responses themselves.
        this.type = props.type;
        this.unique_debug_id = props.unique_debug_id || `VOIP_${(this.type == 'client') ? 'UAC' : 'UAS'}__${Math.floor(Math.random() * 1000000)}`;
        this.SDPParser = SDPParser;
        this.transport = (props.existing_transport !== undefined) ? props.existing_transport : new SIP.Transport({
            type: props.transport.type || 'udp4',
            port: props.transport.port || Math.floor(Math.random() * 65535) + 1,
            ip: (props.transport && props.transport.ip) ? props.transport.ip : utils.getLocalIpAddress(),
            tls: props.transport.tls,
        });
        this.SessionManager = new RTP.SessionManager();
        this.utils = utils;
        this.message_stack = {};
        this.pending_invites = {};
        if(props.type == 'client'){
            this.UAC(props, callback);
        }else if(props.type == 'server'){
            this.UAS(props, callback);
        }
    }
        
    UAS(props, callback){
        this.TrunkManager = new SIP.TrunkManager(VOIP); //need to pass the VOIP class through so that new UACs can be created as the Trunks.
        this.UserManager = new SIP.UserManager(VOIP);
        this.IVRManager = new SIP.IVRManager(VOIP);
        this.Router = props.Router || new SIP.Router({context: this});
        this.internal_uac = new VOIP({
            type:'client',
            server_uac: true,
            transport:{
                type: 'udp4',
                port: Math.floor(Math.random() * 65535) + 1,
                ip: '127.0.0.1',
            },
            transparent: true,
        }, (d) => {
            console.log('internal_uac callback')
            console.log(d)
        })

        this.Router.addEndpointType({
            type: 'trunk',
            manager: this.TrunkManager,
            behavior: (props) => {
                console.log('TRUNK BEHAVIOR')
                let trunk = (props && props.callee_endpoint) ? props.callee_endpoint.endpoint : null;
                if(!trunk || !trunk.uac){
                    console.log('TRUNK BEHAVIOR: no trunk uac available')
                    if(props && props.caller_endpoint && props.caller_endpoint.endpoint){
                        this.server_send(SIP.Builder.SIPMessageObject({
                            isResponse: true,
                            statusCode: 503,
                            statusText: 'Service Unavailable',
                            headers: props.root_invite_headers
                        }), props.caller_endpoint.endpoint.ip, props.caller_endpoint.endpoint.port);
                    }
                    return;
                }
                trunk.uac.uac_init_call({
                    username: trunk.username,
                    to: props.root_invite_headers.To.contact.username,
                    branch: props.root_invite_headers.Via.branch,
                    from_tag: props.root_invite_headers.From.tag,
                    callId: props.root_invite_headers['Call-ID'],
                    ip: trunk.ip,
                    port: trunk.port,
                    body: props.root_invite_body,
                    client_callback: (root_response) => {
                        let m = {...root_response.message};
                        m.headers = SIP.Parser.ParseHeaders(m.headers);
                        this.server_send(SIP.Builder.SIPMessageObject(m), props.caller_endpoint.endpoint.ip, props.caller_endpoint.endpoint.port, (d) => {
                            let m = {...d};
                            m.headers = SIP.Parser.ParseHeaders(m.headers);
                            m.headers['Call-ID'] = props.root_invite_headers['Call-ID'];
                            trunk.uac.server_send(SIP.Builder.SIPMessageObject(m), trunk.ip, trunk.port);
                        })
                    }
                })
            }
        })

        this.Router.addEndpointType({
            type: 'extension',
            manager: this.UserManager,
            behavior: (props) => {
                console.log('EXTENSION BEHAVIOR')
                let final_ep = props.callee_endpoint;
                let caller_final_ep = props.caller_endpoint;
                this.internal_uac.uac_init_call({
                    username:props.caller_endpoint.endpoint.extension,
                    to: props.callee_endpoint.endpoint.extension,
                    branch: props.root_invite_headers.Via.branch,
                    from_tag: props.root_invite_headers.From.tag,
                    callId: props.root_invite_headers['Call-ID'],
                    ip: props.callee_endpoint.endpoint.ip,
                    port: props.callee_endpoint.endpoint.port,
                    body: props.root_invite_body,
                    client_callback: (root_response) => {
                        let pending = this.pending_invites && this.pending_invites[props.root_invite_headers['Call-ID']];
                        if (pending && pending.cancelled) {
                            console.log('EXTENSION BEHAVIOR: INVITE already cancelled');
                            this.server_send(SIP.Builder.SIPMessageObject({
                                isResponse: true,
                                statusCode: 487,
                                statusText: 'Request Terminated',
                                headers: SIP.Parser.ParseHeaders({ ...root_response.message.headers }),
                            }), props.caller_endpoint.endpoint.ip, props.caller_endpoint.endpoint.port);
                            return;
                        }

                        let m = {...root_response.message};
                        m.headers = SIP.Parser.ParseHeaders(m.headers);
                        this.server_send(SIP.Builder.SIPMessageObject(m), props.caller_endpoint.endpoint.ip, props.caller_endpoint.endpoint.port, (d) => {
                            let m = {...d};
                            m.headers = SIP.Parser.ParseHeaders(m.headers);
                            m.headers['Call-ID'] = props.root_invite_headers['Call-ID'];
                            
                            this.internal_uac.server_send(SIP.Builder.SIPMessageObject(m), props.callee_endpoint.endpoint.ip, props.callee_endpoint.endpoint.port);
                        })
                    }
                })
            }
        })

        this.Router.addEndpointType({
            type: 'VOIP/IVR',
            manager: this.IVRManager,
            behavior: (props) => {
                console.log('IVR BEHAVIOR')        
                let h = {...props.root_invite_headers};
                h.From.contact.username = `${props.callee_endpoint.endpoint.name}`;
                let ivr_ep = props.callee_endpoint.endpoint;
                // DTMF hangup digits for this IVR endpoint (default: '0').
                let hangup_digits = new Set(
                    (ivr_ep && ivr_ep.hangup_digits && ivr_ep.hangup_digits.length ? ivr_ep.hangup_digits : ['0'])
                        .map(String)
                );
                let s = this.SessionManager.new_session({
                    call_id: props.root_invite_headers['Call-ID'],
                    sdp: props.root_invite_body,
                    dtmf_callback: (event) => {
                        console.log('IVR DTMF:', event.digit, 'duration:', event.duration);
                        if (hangup_digits.has(String(event.digit))) {
                            console.log('IVR HANGUP DIGIT PRESSED — tearing down call');
                            // Stop the prompt audio first, then hang up the call.
                            this.IVRManager.stop_stream(props.root_invite_headers['Call-ID']);
                            try { s.stop(); } catch (e) { /* already stopped */ }
                            this.server_hangup(props.root_invite_headers);
                        } else if (ivr_ep && typeof ivr_ep.handle_dtmf === 'function') {
                            ivr_ep.handle_dtmf(event.digit, event);
                        }
                    },
                    callback: (d) => {
                        if(d.type == 'SESSION_STARTED'){
                            h['Content-Type'] = 'application/sdp';
                            this.server_send(SIP.Builder.SIPMessageObject({
                                isResponse: true,
                                statusCode: 200,
                                statusText: 'OK',
                                headers: h,
                                body:  s.listen_sdp
                            }), h.Contact.contact.ip, h.Contact.contact.port, (d) => {
                                console.log('IVR RESPONSE CALLBACK')
                                console.log(d)
                                let parsed_headers = SIP.Parser.ParseHeaders(d.headers);
                                if(d.method == 'BYE'){
                                    console.log('IVR BYE')
                                    this.server_send(SIP.Builder.SIPMessageObject({
                                        isResponse: true,
                                        statusCode: 200,
                                        statusText: 'OK',
                                        headers: parsed_headers,
                                    }), parsed_headers.Contact.contact.ip, parsed_headers.Contact.contact.port)
                                    s.stop();
                                }
                            })
                        }else{
                            console.log('SESSION CALLBACK ELSE')
                            console.log(d)
                        }
                    }
                })

                let _pending = this.pending_invites[props.root_invite_headers['Call-ID']];
                if(_pending){ _pending.session = s; }
                s.start();
            }
        })
        
        callback({type:'UAS_READY'})
        this.sip_event_listener(callback, 'server');
    }
    
    UAC(props, client_callback){
        this.server_uac = props.server_uac || false;
        this.username = props.username;
        this.register_ip = props.register_ip;
        this.register_port = props.register_port || 5060;
        this.register_password = props.register_password;
        // SDP offered in 200 OK responses to inbound INVITEs accepted in client mode.
        this.accept_sdp = props.accept_sdp || '';
        this.ip = this.transport.ip;
        this.port = this.transport.port;
        this.max_retries = 20;
        // Consecutive stale=TRUE challenge cap. Load-balanced providers (e.g. Callcentric)
        // can bounce an authenticated retry a few times while nonce state converges,
        // so the default is generous; override via props.max_stale_retries.
        this.max_stale_retries = props.max_stale_retries || 10;
        this.registration_interval = 10;
        this.registration_cseq = 1;

        if (this.username && this.register_ip) {
            this.register(props, (d) => {
                client_callback(d);
            })
        } else {
            client_callback({type:'UAC_READY'})
        }

        this.sip_event_listener(client_callback, 'client');
    }

    sip_event_listener(client_callback, user_agent_type){
        this.transport.on((msg) => {
            if(msg.toString().length <= 4){
                return;
            }
            var res = SIP.Parser.parse(msg.toString());
            if(res === undefined){
                return;
            }
            var tag = SIP.Parser.ParseHeaders(res.headers).From.tag;
            var branch = SIP.Parser.ParseHeaders(res.headers).Via.branch;
            var call_id = SIP.Parser.ParseHeaders(res.headers)['Call-ID'];
            let check_for_callbacks = (tag, branch) => {
                //et mg = [].concat.apply([], Object.entries(this.message_stack[branch]).map((d => d[1]))).filter((d) => d.sent == true)
                if(this.message_stack[call_id] === undefined){
                    return;
                }
                let mg = this.message_stack[call_id].filter((d) => d.sent == true)
                if(mg.length == 0){
                    return;
                }
                var c = null;            
                for(var i = mg.length - 1; i >= 0; i--){
                    if(mg[i].callback !== undefined){
                        debug.sip('callback found')
                        c = mg[i].callback;
                        break;
                    }
                }
                if(c == null){
                    return undefined;
                }
                return c
            }

            //if(this.message_stack[branch] == undefined){
            //    this.message_stack[branch] = {};
            //}
            //if(this.message_stack[branch][tag] == undefined){
            //    this.message_stack[branch][tag] = [];
            //}
            //this.message_stack[branch][tag].push({message:res, sent: false})
            if(this.message_stack[call_id] == undefined){
                this.message_stack[call_id] = [];
            };

            if(this.message_stack[call_id] == undefined){
                this.message_stack[call_id] = [];
            }
            this.message_stack[call_id].push({message:res, sent: false})

            // Incoming REQUESTS from the provider must go through the request
            // handlers, never through the outbound-call callback: a looped-back
            // INVITE (calling our own registered number) shares our Call-ID, so
            // Call-ID callback matching would otherwise swallow it unanswered.
            if (res.method !== undefined && res.statusCode === undefined && /^[A-Za-z_-]+$/.test(res.method)) {
                if (user_agent_type == 'client') {
                    this.uac_responses(msg, client_callback);
                } else {
                    this.uas_responses(msg, client_callback);
                }
                return;
            }


            let cb = check_for_callbacks(tag, branch);
            if(cb == undefined){
                debug.sip('no callback')
                if(user_agent_type == 'client'){
                    if(this.transparent == true){
                        client_callback({type:res.method || res.statusCode, message:res})
                    }else{
                        this.uac_responses(msg, client_callback)
                    }
                }else if(user_agent_type == 'server'){
                    if(this.transparent == true){
                        client_callback({type:res.method || res.statusCode, message:res})
                    }else{
                        this.uas_responses(msg, client_callback)
                    }
                }
            }else{
                cb(res);
            }
        })
    }

    server_send(message, ip, port, msg_callback){
        var built = SIP.Builder.Build(message)   
        this.transport.send(built, ip, port)
        var tag = SIP.Parser.ParseHeaders(message.headers).From.tag;
        var branch = SIP.Parser.ParseHeaders(message.headers).Via.branch;
        var call_id = SIP.Parser.ParseHeaders(message.headers)['Call-ID'];
        //if(!this.message_stack[branch]){
        //    this.message_stack[branch] = {};
        //    this.message_stack[branch][tag] = [];
        //}else if(this.message_stack[branch][tag] == undefined){
        //    this.message_stack[branch][tag] = [];
        //}
        if(this.message_stack[call_id] == undefined){
            this.message_stack[call_id] = [];
        }
        //this.message_stack[branch][tag].push({message, callback: msg_callback, sent: true})
        this.message_stack[call_id].push({message, callback: msg_callback, sent: true})
    }

    send(message, msg_callback){
        var built = SIP.Builder.Build(message)   
        this.transport.send(built, this.register_ip, this.register_port)
        var tag = SIP.Parser.ParseHeaders(message.headers).From.tag;
        var branch = SIP.Parser.ParseHeaders(message.headers).Via.branch;
        var call_id = SIP.Parser.ParseHeaders(message.headers)['Call-ID'];
        //if(!this.message_stack[branch]){
        //    this.message_stack[branch] = {};
        //    this.message_stack[branch][tag] = [];
        //}else if(this.message_stack[branch][tag] == undefined){
        //    this.message_stack[branch][tag] = [];
        //}
        if(this.message_stack[call_id] == undefined){
            this.message_stack[call_id] = [];
        }
        //this.message_stack[branch][tag].push({message, callback: msg_callback, sent: true})
        this.message_stack[call_id].push({message, callback: msg_callback, sent: true})
    }

    uac_responses(msg, client_callback){
        var res = SIP.Parser.parse(msg.toString());
        var tag = SIP.Parser.ParseHeaders(res.headers).From.tag;
        var branch = SIP.Parser.ParseHeaders(res.headers).Via.branch;
        var type = res.method || res.statusCode;
        if (res.statusCode === 407) {
            // Expose the latest proxy challenge so apps can attach digest
            // credentials to in-dialog requests (some providers 404 unauthenticated
            // in-dialog requests instead of challenging them).
            try {
                const h = SIP.Parser.ParseHeaders(res.headers);
                if (h['Proxy-Authenticate']) this.last_proxy_challenge = h['Proxy-Authenticate'];
            } catch (e) { /* ignore */ }
        }
        if(type == 'BYE'){
            let h = SIP.Parser.ParseHeaders(res.headers);
            delete h['Content-Length'];
            delete h['Content-Type'];
            this.send(SIP.Builder.SIPMessageObject({
                isResponse: true,
                statusCode: 200,
                statusText: 'OK',
                headers: h,
            }));
            client_callback({type:'BYE', message:res});
            return;
        }
        if(type == 'ACK'){
            // An in-dialog ACK from the remote side (e.g. the provider
            // acknowledging our 200 OK for an inbound INVITE we accepted).
            // Apps use this to know the dialog is truly established and media
            // is flowing, and to resync prompt playback to the start.
            client_callback({type:'ACK', message:res});
            return;
        }
        if(type == 'NOTIFY'){
            console.log('uac_responses > NOTIFY')
            let h =  SIP.Parser.ParseHeaders(res.headers)
            delete h['Content-Length']
            delete h['Content-Type']
            this.send(SIP.Builder.SIPMessageObject({   
                isResponse: true,
                statusCode: 200,
                statusText: 'OK',
                headers: h
            }))  
        }else if (type == 'INFO') {
            console.log('uac_responses > INFO')
            let h =  SIP.Parser.ParseHeaders(res.headers)
            delete h['Content-Length']
            delete h['Content-Type']
            this.send(SIP.Builder.SIPMessageObject({   
                isResponse: true,
                statusCode: 200,
                statusText: 'OK',
                headers: h
            }))  
        }else if (type == 'INVITE') {
            console.log('uac_responses > INVITE')
            this.accept(res, SIP.Parser.parse(msg.toString()).body, client_callback)
        }else if (type == 'CANCEL') {
            console.log('uac_responses > CANCEL')
            let h = SIP.Parser.ParseHeaders(res.headers)
            this.send(SIP.Builder.SIPMessageObject({
                isResponse: true,
                statusCode: 200,
                statusText: 'OK',
                headers: h,
            }))
        }
    }

    accept(res, body, client_callback){
        // An incoming INVITE arrived on a client-mode transport (the provider
        // looped our call back to our registered contact, or dialed us directly).
        // Answer it with 200 OK carrying our SDP (props.accept_sdp), then ACK the
        // dialog so the provider considers the call answered and media can flow.
        const h = SIP.Parser.ParseHeaders(res.headers);
        const remote_username = h.From && h.From.contact ? h.From.contact.username : this.username;
        const remote_ip = (h.Contact && h.Contact.contact && h.Contact.contact.ip) || (h.From && h.From.contact && h.From.contact.ip) || this.register_ip;
        const remote_port = (h.Contact && h.Contact.contact && h.Contact.contact.port) || this.register_port;
        const our_tag = SIP.Builder.generateTag();

        // 200 OK: echo the request's Via branch/From tag; our generated To tag
        // becomes our side of the dialog.
        this.server_send(SIP.Builder.SIPMessageObject({
            isResponse: true,
            statusCode: 200,
            statusText: 'OK',
            headers: {
                'Via': { uri: { ip: this.transport.ip, port: this.transport.port }, branch: h.Via.branch },
                'To': { contact: { username: this.username, ip: this.transport.ip, port: this.transport.port }, tag: our_tag },
                'From': { contact: { username: remote_username, ip: remote_ip }, tag: h.From.tag },
                'Call-ID': h['Call-ID'],
                'CSeq': { count: h.CSeq.count, method: 'INVITE' },
                'Contact': { contact: { username: this.username, ip: this.transport.ip, port: this.transport.port } },
                'Content-Type': 'application/sdp',
            },
            body: this.accept_sdp || '',
        }), remote_ip, remote_port);

        // In-dialog ACK: From carries our dialog tag, To carries the remote tag.
        this.server_send(SIP.Builder.SIPMessageObject({
            isResponse: false,
            method: 'ACK',
            requestUri: `sip:${remote_username}@${remote_ip}:${remote_port}`,
            headers: {
                'Via': { uri: { ip: this.transport.ip, port: this.transport.port }, branch: SIP.Builder.generateBranch() },
                'To': { contact: { username: remote_username, ip: remote_ip }, tag: h.From.tag },
                'From': { contact: { username: this.username, ip: this.transport.ip, port: this.transport.port }, tag: our_tag },
                'CSeq': { count: h.CSeq.count, method: 'INVITE' },
                'Call-ID': h['Call-ID'],
            },
        }), remote_ip, remote_port);

        console.log('Accepted inbound INVITE from ' + remote_username + ' @ ' + remote_ip + ':' + remote_port);
        if (client_callback) {
            client_callback({
                type: 'INCOMING_CALL',
                message: res,
                dialog: {
                    remote_username,
                    remote_ip,
                    remote_port,
                    remote_tag: h.From.tag,
                    local_tag: our_tag,
                    remote_sdp: body || '',
                },
            });
        }
    }

    uas_responses(msg, client_callback){
        var res = SIP.Parser.parse(msg.toString());
        var type = res.method || res.statusCode;
        debug.sip('UAS RESPONSES > client_callback')
        client_callback({type:type, message:res})
    }

    uas_handle_registration(msg, client_callback){
        debug.sip('uas_handle_registration')
        var parsed_headers = SIP.Parser.ParseHeaders(msg.headers);
        const request_uri = msg.requestUri;
        let client_username = parsed_headers.Contact.contact.username;
        let client_ip = parsed_headers.Contact.contact.ip;
        let client_port = parsed_headers.Contact.contact.port;

        if(this.UserManager.items[client_username] !== undefined){
            this.UserManager.items[client_username].ip = client_ip;
            this.UserManager.items[client_username].port = client_port;
            let authorization = parsed_headers.Authorization;
            let auth_valid = false;
            if(authorization !== undefined){
                auth_valid = SIP.Auth.verifyDigest({
                    username: authorization.username || client_username,
                    password: this.UserManager.items[client_username].password,
                    realm: authorization.realm,
                    nonce: authorization.nonce,
                    method: 'REGISTER',
                    uri: request_uri || `sip:${this.register_ip || this.transport.ip}:${this.register_port || this.transport.port}`,
                    response: authorization.response,
                    qop: authorization.qop,
                    nc: authorization.nc,
                    cnonce: authorization.cnonce,
                    algorithm: authorization.algorithm
                });
            }

            if(authorization === undefined){
                this.server_send(SIP.Builder.SIPMessageObject({
                    isResponse: true,
                    statusCode: 401,
                    statusText: 'Unauthorized',
                    headers: parsed_headers,
                    auth_required: true
                }), client_ip, client_port)
            }else if(auth_valid){
                this.UserManager.items[client_username].registered = true;
                this.server_send(SIP.Builder.SIPMessageObject({
                    isResponse: true,
                    statusCode: 200,
                    statusText: 'OK',
                    headers: parsed_headers,
                    expires: 3600
                }), client_ip, client_port)
                this.Router.addRoute({
                    name: `Extension ${client_username}`,
                    type: 'extension',
                    match: `^${client_username}$`,
                    endpoint: client_username
                })
            }else{
                this.server_send(SIP.Builder.SIPMessageObject({
                    isResponse: true,
                    statusCode: 403,
                    statusText: 'Forbidden',
                    headers: parsed_headers,
                }), client_ip, client_port)
            }
        }else{
            this.server_send(SIP.Builder.SIPMessageObject({
                isResponse: true,
                statusCode: 403,
                statusText: 'Forbidden',
                headers: parsed_headers,
            }), client_ip, client_port)
        }
    }

    uas_handle_invite(msg, client_callback){
        debug.sip('uas_handle_invite')
        let root_invite_headers = SIP.Parser.ParseHeaders(msg.headers);
        const request_uri = msg.requestUri;
        let auth_valid = true;
        if(root_invite_headers.Authorization !== undefined){
            const auth = root_invite_headers.Authorization;
            const caller_user = this.UserManager.items[auth.username || root_invite_headers.From.contact.username];
            auth_valid = caller_user ? SIP.Auth.verifyDigest({
                username: auth.username || root_invite_headers.From.contact.username,
                password: caller_user.password,
                realm: auth.realm,
                nonce: auth.nonce,
                method: 'INVITE',
                uri: request_uri || `sip:${root_invite_headers.To.contact.username}@${root_invite_headers.To.contact.ip}${root_invite_headers.To.contact.port ? ':' + root_invite_headers.To.contact.port : ''}`,
                response: auth.response,
                qop: auth.qop,
                nc: auth.nc,
                cnonce: auth.cnonce,
                algorithm: auth.algorithm
            }) : false;
        }

        if(root_invite_headers.Authorization === undefined){
            this.server_send(SIP.Builder.SIPMessageObject({
                isResponse: true,
                statusCode: 401,
                statusText: 'Unauthorized',
                headers: root_invite_headers,
                auth_required: true
            }), root_invite_headers.Contact.contact.ip, root_invite_headers.Contact.contact.port)
            return;
        }else if(!auth_valid){
            this.server_send(SIP.Builder.SIPMessageObject({
                isResponse: true,
                statusCode: 403,
                statusText: 'Forbidden',
                headers: root_invite_headers
            }), root_invite_headers.Contact.contact.ip, root_invite_headers.Contact.contact.port)
            return;
        }

        const existing_invite = (this.pending_invites || {})[root_invite_headers['Call-ID']];
        if(existing_invite){
            if (existing_invite.session && typeof existing_invite.session.update === 'function' && root_invite_body) {
                try { existing_invite.session.update(root_invite_body); } catch(e) {}
            }
            let client_ip = root_invite_headers.Contact.contact.ip;
            let client_port = root_invite_headers.Contact.contact.port;
            let body = (existing_invite.session && existing_invite.session.listen_sdp) ? existing_invite.session.listen_sdp : (root_invite_body || '');
            root_invite_headers['Content-Type'] = 'application/sdp';
            this.server_send(SIP.Builder.SIPMessageObject({
                isResponse: true,
                statusCode: 200,
                statusText: 'OK',
                headers: root_invite_headers,
                body: body,
            }), client_ip, client_port);
            if(client_callback) client_callback({type:'REINVITE', message: msg});
            return;
        }

        {
            let callee_endpoint = this.Router.route(root_invite_headers.To.contact.username, { allow_forwards: true });
            let caller_endpoint = this.Router.route(root_invite_headers.From.contact.username, { allow_forwards: false });
            if(callee_endpoint && callee_endpoint.endpoint && caller_endpoint && caller_endpoint.endpoint){
                const _call_id = root_invite_headers['Call-ID'];
                this.pending_invites[_call_id] = {
                    caller_endpoint: caller_endpoint,
                    callee_endpoint: callee_endpoint,
                    root_invite_headers: root_invite_headers,
                    session: null,
                };
                callee_endpoint.endpoint_type.behavior({
                    callee_endpoint: callee_endpoint,
                    caller_endpoint: caller_endpoint,
                    root_invite_headers: SIP.Parser.ParseHeaders(msg.headers),
                    root_invite_body: msg.body,
                })
            }else{
                this.server_send(SIP.Builder.SIPMessageObject({
                    isResponse: true,
                    statusCode: 404,
                    statusText: 'Not Found',
                    headers: root_invite_headers
                }), root_invite_headers.Contact.contact.ip, root_invite_headers.Contact.contact.port)
            }
        }
    }

    ack(props){
        props = props || {};
        // In-dialog ACK: the Via sent-by must be OUR transport address (not the
        // remote target), and the To header must match the dialog's remote target.
        // Callers can pass props.to_uri (the dialog's To URI, e.g. from the 200 OK)
        // to get an exact match; otherwise the To URI is derived from props.to/ip.
        const headers = {
            'Via': { uri: { ip: this.transport.ip, port: this.transport.port }, branch: props.branch || SIP.Builder.generateBranch() },
            'To': props.to_uri
                ? { raw: props.to_tag ? `${props.to_uri};tag=${props.to_tag}` : props.to_uri }
                : { contact: { username: props.to, ip: props.ip || this.transport.ip, port: props.port }, tag: props.to_tag },
            'From': { contact: { username: props.from, ip: this.transport.ip, port: this.transport.port }, tag: props.from_tag },
            'CSeq': { count: props.cseq || 1, method: 'ACK' },
            'Call-ID': props.callId,
        };
        const message = SIP.Builder.SIPMessageObject({
            isResponse: false,
            method: 'ACK',
            requestUri: props.requestUri || `sip:${props.to}@${props.ip || this.transport.ip}:${props.port || this.transport.port}`,
            headers: headers,
        });
        if(props.ip && props.port){
            if(process.env.SIP_DEBUG_ACK) console.log('DEBUG ACK >>>\n' + SIP.Builder.Build(message));
            this.server_send(message, props.ip, props.port);
        }else{
            this.send(message);
        }
        return message;
    }

    uas_handle_ack(msg, client_callback){
        let parsed_headers = SIP.Parser.ParseHeaders(msg.headers);
        let call_id = parsed_headers['Call-ID'];
        let pending = (this.pending_invites || {})[call_id];
        if(pending && pending.callee_endpoint && pending.callee_endpoint.type === 'extension' && pending.callee_endpoint.endpoint){
            const callee = pending.callee_endpoint.endpoint;
            const caller = pending.caller_endpoint.endpoint;
            if(callee && callee.ip && callee.port){
                this.internal_uac.server_send(SIP.Builder.SIPMessageObject({
                    method: 'ACK',
                    requestUri: `sip:${callee.extension || callee.username}@${callee.ip}:${callee.port}`,
                    headers: {
                        Via: { uri: { ip: this.transport.ip, port: this.transport.port }, branch: parsed_headers.Via.branch },
                        To: parsed_headers.To,
                        From: parsed_headers.From,
                        CSeq: { count: parsed_headers.CSeq.count, method: 'ACK' },
                        'Call-ID': call_id,
                        ...(parsed_headers.Contact ? { Contact: parsed_headers.Contact } : {}),
                    }
                }), callee.ip, callee.port);
            }
        }
        if(this.pending_invites && this.pending_invites[call_id]){
            this.pending_invites[call_id].acked = true;
        }
        if(client_callback) client_callback({type:'ACK', message:msg});
        return {type:'ACK', message:msg};
    }

    // Actively hang up an inbound call: send a BYE to the caller and clean up.
    // Uses the original INVITE headers so From/To/Call-ID mirror the dialog.
    server_hangup(root_invite_headers, client_callback){
        if (!root_invite_headers) return;
        let caller_ip = root_invite_headers.Contact && root_invite_headers.Contact.contact ? root_invite_headers.Contact.contact.ip : null;
        let caller_port = root_invite_headers.Contact && root_invite_headers.Contact.contact ? root_invite_headers.Contact.contact.port : null;
        let call_id = root_invite_headers['Call-ID'];
        // From/To must mirror the dialog as the caller sees it: our BYE says
        // "we (the callee) are hanging up", so From = the INVITE's To, To = the
        // INVITE's From (caller), CSeq continues after the INVITE.
        const bye_headers = {
            'Via': { uri: { ip: this.transport.ip, port: this.transport.port }, branch: SIP.Builder.generateBranch() },
            'To': root_invite_headers.From,
            'From': root_invite_headers.To,
            'CSeq': { count: (root_invite_headers.CSeq && root_invite_headers.CSeq.count ? Number(root_invite_headers.CSeq.count) : 1) + 1, method: 'BYE' },
            'Call-ID': call_id,
            'Contact': { contact: { username: this.transport.ip, ip: this.transport.ip, port: this.transport.port } },
        };
        const ruri_user = root_invite_headers.From && root_invite_headers.From.contact ? root_invite_headers.From.contact.username : '';
        const ruri = ruri_user ? `sip:${ruri_user}@${caller_ip}:${caller_port}` : `sip:${caller_ip}:${caller_port}`;
        const bye = SIP.Builder.SIPMessageObject({
            isResponse: false,
            method: 'BYE',
            requestUri: ruri,
            headers: bye_headers,
        });
        if (caller_ip && caller_port) {
            this.server_send(bye, caller_ip, caller_port, (d) => {
                // Far side acknowledged our BYE; nothing more to do.
                if (this.pending_invites) delete this.pending_invites[call_id];
                if (client_callback) client_callback(d);
            });
        }
        try { this.SessionManager.remove_session(call_id); } catch(e){}
        if (this.pending_invites) delete this.pending_invites[call_id];
        return bye;
    }

    uas_handle_bye(msg, client_callback){
        let parsed_headers = SIP.Parser.ParseHeaders(msg.headers);
        let call_id = parsed_headers['Call-ID'];
        let client_ip = (parsed_headers.Contact && parsed_headers.Contact.contact) ? parsed_headers.Contact.contact.ip : null;
        let client_port = (parsed_headers.Contact && parsed_headers.Contact.contact) ? parsed_headers.Contact.contact.port : null;
        let pending = (this.pending_invites || {})[call_id];
        if(pending && pending.callee_endpoint && pending.callee_endpoint.type === 'extension' && pending.callee_endpoint.endpoint){
            const callee = pending.callee_endpoint.endpoint;
            const caller = pending.caller_endpoint.endpoint;
            if(callee && callee.ip && callee.port){
                this.internal_uac.server_send(SIP.Builder.SIPMessageObject({
                    method: 'BYE',
                    requestUri: `sip:${callee.extension || callee.username || callee.name}@${callee.ip}:${callee.port}`,
                    headers: {
                        Via: { uri: { ip: this.transport.ip, port: this.transport.port }, branch: SIP.Builder.generateBranch() },
                        To: parsed_headers.To,
                        From: parsed_headers.From,
                        CSeq: { count: 2, method: 'BYE' },
                        'Call-ID': call_id,
                        ...(parsed_headers.Contact ? { Contact: parsed_headers.Contact } : {}),
                    }
                }), callee.ip, callee.port);
            }
        }

        if(client_ip && client_port){
            this.server_send(SIP.Builder.SIPMessageObject({
                isResponse: true,
                statusCode: 200,
                statusText: 'OK',
                headers: parsed_headers,
            }), client_ip, client_port);
        }
        try { this.SessionManager.remove_session(call_id); } catch(e){}
        if(this.pending_invites) delete this.pending_invites[call_id];
        if(client_callback) client_callback({type:'BYE', message:msg});
        return {type:'BYE', message:msg};
    }

    uas_handle_cancel(msg, client_callback){
        let parsed_headers = SIP.Parser.ParseHeaders(msg.headers);
        let call_id = parsed_headers['Call-ID'];
        let pending = (this.pending_invites || {})[call_id];
        if (pending) pending.cancelled = true;
        let client_ip = (parsed_headers.Contact && parsed_headers.Contact.contact) ? parsed_headers.Contact.contact.ip : null;
        let client_port = (parsed_headers.Contact && parsed_headers.Contact.contact) ? parsed_headers.Contact.contact.port : null;
        if (pending && pending.callee_endpoint && pending.callee_endpoint.type === 'extension' && pending.callee_endpoint.endpoint) {
            const callee = pending.callee_endpoint.endpoint;
            if (callee && callee.ip && callee.port) {
                this.internal_uac.server_send(SIP.Builder.SIPMessageObject({
                    method: 'CANCEL',
                    requestUri: `sip:${callee.extension || callee.username || callee.name}@${callee.ip}:${callee.port}`,
                    headers: {
                        Via: { uri: { ip: this.transport.ip, port: this.transport.port }, branch: SIP.Builder.generateBranch() },
                        To: parsed_headers.To,
                        From: parsed_headers.From,
                        CSeq: { count: parsed_headers.CSeq.count, method: 'CANCEL' },
                        'Call-ID': call_id,
                    }
                }), callee.ip, callee.port);
            }
        }
        if(client_ip && client_port){
            this.server_send(SIP.Builder.SIPMessageObject({
                isResponse: true,
                statusCode: 200,
                statusText: 'OK',
                headers: parsed_headers,
            }), client_ip, client_port);
            if(this.pending_invites && this.pending_invites[call_id]){
                let pending = this.pending_invites[call_id];
                let h = pending.root_invite_headers || parsed_headers;
                this.server_send(SIP.Builder.SIPMessageObject({
                    isResponse: true,
                    statusCode: 487,
                    statusText: 'Request Terminated',
                    headers: h,
                }), client_ip, client_port);
                delete this.pending_invites[call_id];
            }
        }
        try { this.SessionManager.remove_session(call_id); } catch(e){}
        if(client_callback) client_callback({type:'CANCEL', message:msg});
        return {type:'CANCEL', message:msg};
    }

    uas_handle_subscribe(msg, client_callback){
        debug.sip('uas_handle_subscribe')
        let parsed_headers = SIP.Parser.ParseHeaders(msg.headers);
        this.server_send(SIP.Builder.SIPMessageObject({
            isResponse: true,
            statusCode: 200,
            statusText: 'OK',
            headers: parsed_headers,
        }), parsed_headers.Contact.contact.ip, parsed_headers.Contact.contact.port)


        setTimeout(() => {
            //send NOTIFY with fake voice mail
            let body = `Voice-Mail: 1/1 (0/0)`;
            this.server_send(SIP.Builder.SIPMessageObject({
                isResponse: false,
                method: 'NOTIFY',
                requestUri: `${parsed_headers.Contact.contact.username}@${parsed_headers.Contact.contact.ip}:${parsed_headers.Contact.contact.port}`,
                headers: {
                    ...parsed_headers,
                    'Event': 'message-summary',
                    'Subscription-State': 'active',
                    'Content-Type': 'application/simple-message-summary',
                    'Content-Length': '0',
                },
                body: body
            }), parsed_headers.Contact.contact.ip, parsed_headers.Contact.contact.port)
        }, 5000)



    }

    register(props, client_callback){
        props = props || {};
        this.username = props.username || this.username;
        this.register_password = props.register_password || this.register_password;
        this.register_ip = props.register_ip || this.register_ip;
        this.register_port = props.register_port || this.register_port || 5060;
        if(!this.registration_call_id){
            this.registration_call_id = `reg_${Math.floor(Math.random() * 1000000000)}`;
        }
        if(!this.registration_cseq){
            this.registration_cseq = 0;
        }else{
            this.registration_call_id = `reg_${Math.floor(Math.random() * 1000000000)}`;
            this.registration_cseq = 0;
        }

        var headers = {
            'Via': { uri: { ip: this.transport.ip, port: this.transport.port } },
            'To': { contact: { username: this.username, ip: this.register_ip, port: this.register_port } },
            'From': { contact: { username: this.username, ip: this.transport.ip, port: this.transport.port } },
            'CSeq': { count: '1', method: 'REGISTER' },
            'Contact': { contact: { username: this.username, ip: this.transport.ip, port: this.transport.port }, expires: 3600 },
            'Call-ID': this.registration_call_id,
            'Expires': 3600,
        };

        var try_count = 0;
        const max_retries = this.max_retries || 10;
        // RFC 3261/7616 nonce handling: track issued nonces so that a registrar re-issuing a
        // nonce it already rejected (digest auth failure) fails fast with the real response
        // instead of burning the whole retry budget, and cap consecutive stale=TRUE challenges
        // separately so nonce churn doesn't exhaust the normal challenge-retry allowance.
        const seen_nonces = new Set();
        let stale_retries = 0;
        const max_stale_retries = this.max_stale_retries;

        const fail = (message) => {
            console.log('REGISTER_FAILED', message && message.statusText);
            client_callback({type:'REGISTER_FAILED', message: message || {statusCode:408, statusText:'Request Timeout'}});
        };

        const succeed = (response) => {
            var parsed_headers = SIP.Parser.ParseHeaders(response.headers);
            var expires = 3600;
            if(parsed_headers.Contact && parsed_headers.Contact.contact && parsed_headers.Contact.contact.expires){
                expires = parseInt(parsed_headers.Contact.contact.expires, 10) || expires;
            } else if(parsed_headers.Expires){
                expires = parseInt(parsed_headers.Expires, 10) || expires;
            }
            console.log(`REGISTERED for ${expires} seconds`);
            this.status = 'REGISTERED';
            client_callback({type:'REGISTERED', message:response});
            // Refresh at ~85% of the granted expiry (standard practice): refreshing
            // exactly at expiry leaves a window where the binding is dead and
            // in-dialog requests can be rejected by the registrar.
            const refresh_ms = Math.max(1000, Math.floor(expires * 850));
            setTimeout(() => {
                this.register({
                    username: this.username,
                    register_password: this.register_password,
                    register_ip: this.register_ip,
                    register_port: this.register_port,
                }, client_callback);
            }, refresh_ms);
        };

        const sendAttempt = (challenge_data, proxy_auth, is_stale_retry) => {
            if(is_stale_retry){
                stale_retries++;
                if(stale_retries > max_stale_retries){
                    fail({statusCode:408, statusText:'Request Timeout (stale nonce retries exhausted)'});
                    return;
                }
            } else {
                try_count++;
                if(try_count > max_retries + 1){
                    fail({statusCode:408, statusText:'Request Timeout (max retries)'});
                    return;
                }
            }

            this.registration_cseq++;
            headers.CSeq.count = String(this.registration_cseq);
            console.log(`Sending REGISTER attempt ${try_count} to ${this.register_ip}:${this.register_port}`);

            this.send(SIP.Builder.SIPMessageObject({
                isResponse: false,
                method: 'REGISTER',
                requestUri: `sip:${this.register_ip}:${this.register_port}`,
                headers: headers,
                challenge_data: challenge_data || undefined,
                proxy_auth: proxy_auth,
                username: this.username,
                password: this.register_password,
                expires: 3600,
            }), (response) => {
                if(!response || typeof response.statusCode !== 'number'){
                    fail({statusCode:408, statusText:'No SIP response'});
                    return;
                }
                if(response.statusCode === 200){
                    succeed(response);
                    return;
                }
                if(response.statusCode === 401 || response.statusCode === 407){
                    var parsed_headers = SIP.Parser.ParseHeaders(response.headers);
                    var challenge_data = (response.statusCode === 401)
                        ? parsed_headers['WWW-Authenticate']
                        : parsed_headers['Proxy-Authenticate'];
                    // Remember the live challenge so apps can attach digest
                    // credentials to in-dialog requests (BYE etc).
                    if (challenge_data) this.last_proxy_challenge = challenge_data;
                    var new_proxy_auth = (response.statusCode === 407);
                    if(!challenge_data){
                        fail(response);
                        return;
                    }
                    var nonce = challenge_data.nonce;
                    var is_stale = String(challenge_data.stale).toLowerCase() === 'true';
                    if(nonce){
                        if(seen_nonces.has(nonce) && !is_stale){
                            // The registrar re-issued a nonce it already rejected: the digest
                            // credentials were refused, not merely rotated. Fail fast with the
                            // real response instead of burning the retry budget.
                            fail(response);
                            return;
                        }
                        seen_nonces.add(nonce);
                    }
                    sendAttempt(challenge_data, new_proxy_auth, is_stale);
                    return;
                }
                if(response.statusCode === 403){
                    console.log(`${response.statusCode} ${response.statusText}`);
                    client_callback({type:'REGISTER_FAILED', message:response});
                    return;
                }
                console.log('Unexpected status code:', response.statusCode);
                fail(response);
            });
        };

        sendAttempt(null, false);
    }

    uac_init_call(props){
        var cseq = 1;
        var try_count = 0;
        if (props.auto_ack === undefined) props.auto_ack = true;

        var h = {
            'Via': { uri: { ip: this.transport.ip, port: this.transport.port }, branch: props.branch },
            'To': { contact: { username: props.to, ip: props.ip } },
            'From': { contact: { username: props.username, ip: this.transport.ip, port: this.transport.port }, tag: props.from_tag },
            'CSeq': { count: 1, method: 'INVITE' },
            'Contact': { contact: { username: props.username, ip: this.transport.ip, port: this.transport.port } },
            'Content-Type': 'application/sdp',
            'Call-ID': props.callId,
        }


        let inviteTimer = null;
        let retransmissionTimer = null;
        let completed = false;
        // RFC 3261/7616 nonce handling (mirrors the REGISTER path): track issued nonces so a
        // proxy/registrar re-issuing a nonce it already rejected fails fast, and cap
        // consecutive stale=TRUE challenges separately so nonce churn doesn't exhaust
        // the normal challenge-retry allowance.
        const seen_nonces = new Set();
        let stale_retries = 0;
        const max_stale_retries = this.max_stale_retries;
        const armInviteTimer = () => {
            if (inviteTimer) clearTimeout(inviteTimer);
            inviteTimer = setTimeout(() => {
                if (completed) return;
                console.log('INVITE timed out waiting for a response');
                props.client_callback({type:'CALL_FAILED', message:{statusCode:408, statusText:'Request Timeout'}});
            }, 30000);
        };

        const clearInviteTimers = () => {
            if (inviteTimer) { clearTimeout(inviteTimer); inviteTimer = null; }
            if (retransmissionTimer) { clearTimeout(retransmissionTimer); retransmissionTimer = null; }
        };

        const sendInvite = (challenge_headers, proxy_auth = false) => {
            try_count++;
            if(try_count > this.max_retries){
                clearInviteTimers();
                console.log('Max retries reached');
                props.client_callback({type:'CALL_FAILED', message:{statusCode:408, statusText:'Request Timeout'}});
                return;
            }
            if (retransmissionTimer) { clearTimeout(retransmissionTimer); retransmissionTimer = null; }
            
            let inv_message = SIP.Builder.SIPMessageObject({
                isResponse: false,
                method: 'INVITE',
                requestUri: `sip:${props.to}@${props.ip}:${props.port}`,
                headers: h,
                challenge_data: challenge_headers,
                proxy_auth: proxy_auth,
                username: this.username,
                password: this.register_password,
                body: props.body
            })

            let responses = (response) => {
                if(response.statusCode == 400){
                    console.log('400 Bad Request');
                    return;
                }else if (response.method === 'BYE') {
                    let h = SIP.Parser.ParseHeaders(response.headers);
                    delete h['Content-Length'];
                    delete h['Content-Type'];
                    this.send(SIP.Builder.SIPMessageObject({
                        isResponse: true,
                        statusCode: 200,
                        statusText: 'OK',
                        headers: h,
                    }));
                    props.client_callback({type:'BYE', message:response, generated_branch: h.Via.branch, generated_tag: h.From.tag});
                    return;
                }else if (response.statusCode == 401 || response.statusCode == 407) {
                    let challenge_data = (response.statusCode == 401) ? SIP.Parser.ParseHeaders(response.headers)['WWW-Authenticate'] : SIP.Parser.ParseHeaders(response.headers)['Proxy-Authenticate'];
                    if(!challenge_data){
                        clearInviteTimers();
                        console.log('INVITE challenge missing from 401/407 response');
                        props.client_callback({type:'CALL_FAILED', message: response});
                        return;
                    }
                    let nonce = challenge_data.nonce;
                    let is_stale = String(challenge_data.stale).toLowerCase() === 'true';
                    if(nonce){
                        if(seen_nonces.has(nonce) && !is_stale){
                            // The far side re-issued a nonce it already rejected: the digest
                            // credentials were refused, not merely rotated. Fail fast with the
                            // real response instead of burning the retry budget.
                            clearInviteTimers();
                            props.client_callback({type:'CALL_FAILED', message: response});
                            return;
                        }
                        seen_nonces.add(nonce);
                    }
                    if(is_stale){
                        stale_retries++;
                        if(stale_retries > max_stale_retries){
                            clearInviteTimers();
                            console.log('INVITE stale nonce retries exhausted');
                            props.client_callback({type:'CALL_FAILED', message:{statusCode:408, statusText:'Request Timeout (stale nonce retries exhausted)'}});
                            return;
                        }
                    }
                    armInviteTimer();
                    sendInvite(challenge_data, response.statusCode === 407);
                }else{
                    props.client_callback({type: response.statusCode || response.method, message: response, generated_branch: h.branchId, generated_tag: h.from_tag, sdp: response.body});
                }
            }

            if (props.retransmit === true && retransmissionTimer === null) {
                let nextDelay = 500;
                retransmissionTimer = setTimeout(() => {
                    retransmissionTimer = null;
                    if (completed) return;
                    console.log('Retransmitting INVITE to ' + props.ip + ':' + props.port);
                    sendInvite(challenge_headers, proxy_auth);
                }, nextDelay);
            }

            if(this.server_uac == true){
                this.server_send(inv_message, props.ip, props.port, (response) => {
                    clearInviteTimers();
                    if (!response) return;
                    if (response.method === 'BYE') {
                        responses(response);
                        return;
                    }
                    if (completed) return;
                    completed = (typeof response.statusCode === 'number' && response.statusCode >= 200 && response.statusCode < 300);
                    responses(response);
                    if (completed && props.auto_ack === true) {
                        this.ack({
                            to: props.to,
                            ip: props.ip,
                            port: props.port,
                            from: props.username,
                            to_tag: (SIP.Parser.ParseHeaders(response.headers)).To.tag,
                            from_tag: props.from_tag,
                            branch: props.branch,
                            callId: props.callId,
                            cseq: 1,
                            requestUri: `sip:${props.to}@${props.ip}:${props.port}`,
                        });
                    }
                });
            }else{
                this.send(inv_message, (response) => {
                    clearInviteTimers();
                    if (!response) return;
                    if (response.method === 'BYE') {
                        responses(response);
                        return;
                    }
                    if (completed) return;
                    completed = (typeof response.statusCode === 'number' && response.statusCode >= 200 && response.statusCode < 300);
                    responses(response);
                    if (completed && props.auto_ack === true) {
                        this.ack({
                            to: props.to,
                            ip: props.ip,
                            port: props.port,
                            from: props.username,
                            to_tag: (SIP.Parser.ParseHeaders(response.headers)).To.tag,
                            from_tag: props.from_tag,
                            branch: props.branch,
                            callId: props.callId,
                            cseq: 1,
                            requestUri: `sip:${props.to}@${props.ip}:${props.port}`,
                        });
                    }
                });
            }
        }

        armInviteTimer();
        sendInvite();
    }

    cancel(props){
        props = props || {};
        const headers = (typeof props.headers === 'object' && props.headers !== null) ? props.headers : {
            'Via': { uri: { ip: this.transport.ip, port: this.transport.port }, branch: props.branch || SIP.Builder.generateBranch() },
            'To': { contact: { username: props.to, ip: props.ip, port: props.port } },
            'From': { contact: { username: props.from || this.username, ip: this.transport.ip, port: this.transport.port }, tag: props.from_tag },
            'CSeq': { count: props.cseq || 1, method: 'CANCEL' },
            'Call-ID': props.callId,
        };
        const message = SIP.Builder.SIPMessageObject({
            isResponse: false,
            method: 'CANCEL',
            requestUri: props.requestUri || `sip:${props.to}@${props.ip}:${props.port}`,
            headers: headers,
        });
        if (props.ip && props.port) {
            this.server_send(message, props.ip, props.port, props.callback);
        } else {
            this.send(message, props.callback);
        }
        return message;
    }

    response(props){
        return SIP.Builder.SIPMessageObject(props);
    }
}

module.exports = VOIP;