// Example: forward incoming calls to a trunk to a specific user (issue #13).
//
// A caller dials the trunk number (911 on the trunk). Instead of sending the
// call out to the trunk provider, the route forwards it to registered user
// 1001. Chained forwards work too (a route can forward to another route).
const SIP = require('../SIP')
const VOIP = require('../')

const server = new VOIP({
    type: 'server',
    transport: {
        type: 'udp4',
        port: 5060,
    },
}, (d) => {
    if (d.message === undefined) return
    if (d.type == 'REGISTER') {
        server.uas_handle_registration(d.message)
    } else if (d.type == 'INVITE') {
        server.uas_handle_invite(d.message)
    } else if (d.type == 'ACK') {
        server.uas_handle_ack(d.message)
    } else if (d.type == 'BYE') {
        server.uas_handle_bye(d.message)
    }
})

// The user the trunk's traffic is forwarded to.
server.UserManager.addUser({
    name: 'target user',
    extension: '1001',
    username: '1001',
    password: 'rootPassword',
})

// The trunk that would normally receive the call.
server.TrunkManager.addTrunk({
    name: 'trunk1',
    type: 'SIP',
    username: '911',
    password: 'trunkPassword',
    ip: '192.168.1.2',
    port: 5060,
})

// Route for the trunk number: forward the call to user 1001 instead of dialing out.
server.Router.addRoute({
    name: 'Main Trunk Route',
    type: 'trunk',
    match: '^911$',
    endpoint: 'trunk:trunk1',
    forward_to: '1001',
})

server.Router.addRoute({
    name: 'target user route',
    type: 'extension',
    match: '^1001$',
    endpoint: '1001',
})

console.log('trunk 911 is forwarded to user 1001; routes:', Object.keys(server.Router.routes))
