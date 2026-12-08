#!/bin/bash
# Keep the phone bridge alive. A background writer holds the control FIFO open
# so the bridge's stdin never sees EOF; commands go in via:
#   echo '{"id":1,"cmd":"status"}' > /tmp/bridge_in
cd /root/node.js-sip
rm -f /tmp/bridge_in && mkfifo /tmp/bridge_in
( exec 3>/tmp/bridge_in; sleep 3650d ) &
echo $! > /tmp/bridge_writer.pid
while true; do
  node phone-agent/live_agent_bridge.js < /tmp/bridge_in >> /tmp/bridge_stdout.log 2>> /tmp/bridge_stderr.log
  echo "[supervisor] $(date -Is) bridge exited ($?), restarting in 1s" >> /tmp/bridge_stderr.log
  sleep 1
done
