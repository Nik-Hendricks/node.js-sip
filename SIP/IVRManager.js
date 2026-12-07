class IVRManager{
    constructor(VOIP){
        this.VOIP = VOIP;
        this.items = {};
    }

    addIVR(props){
        const ivr = this.IVR(props);
        this.items[String(props.name)] = ivr;
    }

    removeIVR(name){
        delete this.items[name];
    }

    IVR(props){
        return {
            name: String(props.name),
            // DTMF digits that should hang the call up when pressed during a prompt.
            hangup_digits: Array.from(props.hangup_digits || ['0']).map(String),
        }
    }
}

module.exports = IVRManager;