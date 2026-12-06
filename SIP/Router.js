const Parser = require('./Parser.js').Parser

class Router{
    constructor(props){
        this.context = props.context;
        this.routes = {};
        this.endpoint_types = {

        }
        this.max_forward_hops = 8;
    }

    addRoute(props){
        this.routes[props.name] = {
            name: String(props.name),
            type: String(props.type),
            match: String(props.match),
            endpoint: String(props.endpoint),
            forward_to: (props.forward_to !== undefined && props.forward_to !== null) ? String(props.forward_to) : null,
        }

        console.log(this.routes)
    }

    addEndpointType(props){
        this.endpoint_types[props.type] = {
            type: props.type,
            manager: props.manager,
            behavior: props.behavior,
        }
    }

    removeRoute(name){
        delete this.routes[name];
    }

    _routeEntry(entry){
        var ret = {...entry};
        ret.endpoint_type = this.endpoint_types[ret.type];
        var key = ret.endpoint;
        var items = (ret.endpoint_type && ret.endpoint_type.manager) ? ret.endpoint_type.manager.items : null;
        if(items && items[key] === undefined && typeof key === 'string' && key.indexOf(':') !== -1){
            key = key.slice(key.lastIndexOf(':') + 1);
        }
        if(items){
            ret.endpoint = items[key];
        }
        return ret;
    }

    // resolve a single route for `desired_endpoint` (last matching route wins)
    _matchRoute(desired_endpoint){
        var res = null
        for(var route in this.routes){
            if(desired_endpoint.match(this.routes[route].match)){
                res = this._routeEntry(this.routes[route])
            }
        }
        return res;
    }

    // follow `forward_to` links until the final destination.
    // options.allow_forwards=false resolves the first hop only.
    route(desired_endpoint, options){
        options = options || {};
        const allowForwards = options.allow_forwards !== false;
        var ret = this._matchRoute(desired_endpoint);
        if(!ret){
            return null;
        }
        if(!allowForwards){
            return ret;
        }
        var hops = 0;
        const seen = {};
        while(ret.forward_to && hops < this.max_forward_hops && !seen[ret.name]){
            seen[ret.name] = true;
            console.log(`CALL FORWARD: route "${ret.name}" forwards to "${ret.forward_to}"`);
            var next = this._matchRoute(ret.forward_to);
            if(!next){
                return null;
            }
            ret = next;
            hops++;
        }
        if(Object.keys(seen).length > 0){
            ret.forwarded = true;
        }
        return ret;
    }
}

module.exports = Router;
