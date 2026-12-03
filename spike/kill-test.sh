#!/usr/bin/env bash
# Kill the node in the middle of a Run, start it again, and check that the Run finishes with no repeated work.
set -u
cd ~/open-ship/spike
export RIVET_TOKEN=spike-admin-token
NODE_ENV_VARS="ALCHEMY_STACK_NAME=spike ALCHEMY_STAGE=dev RIVET_ENDPOINT=http://127.0.0.1:6420 RIVET_TOKEN=spike-admin-token RIVET_NAMESPACE=spike RIVET_POOL=default"
RUN=${1:-kill-1}
C="timeout 120 bun src/caller.ts"
before=$(curl -s localhost:7700/log | jq length)
curl -s -XPOST localhost:7700/control -d '{"holdAfterToolMs":60000}' >/dev/null
$C send $RUN "[run $RUN] Review this diff of src/sum.ts." | tail -2
for i in $(seq 1 120); do
  curl -s localhost:7700/log | jq -e --arg r $RUN 'any(.[]; .kind=="model-call" and .run==$r and .afterTool)' >/dev/null && break
  sleep 0.25
done
echo "second model call started; killing the node"
pkill -${KILL_SIGNAL:-9} -f 'src/nod[e].ts'
# A graceful stop waits for the node to exit before the next one starts.
for i in $(seq 1 120); do pgrep -f 'src/nod[e].ts' >/dev/null || break; sleep 0.25; done
killed=$(date +%s%3N)
curl -s -XPOST localhost:7700/control -d '{"holdAfterToolMs":0}' >/dev/null
sleep ${RESTART_DELAY:-1}
env $NODE_ENV_VARS bun src/node.ts >> ~/node.log 2>&1 &
started=$(date +%s%3N)
sleep 3
echo "status 3 s after the restart: $($C status $RUN 2>&1 | grep -E 'STATUS|ms' | tr '\n' ' ')"
for i in $(seq 1 240); do
  h=$($C history $RUN 2>/dev/null | grep HISTORY)
  echo "$h" | grep -q 'Review done' && break
  sleep 0.5
done
done_at=$(date +%s%3N)
echo "node restarted $((started-killed)) ms after the kill; Run finished $((done_at-started)) ms after the restart"
echo "$h"
curl -s localhost:7700/log | jq -c --argjson b $before --arg r $RUN '.[$b:][] | select(.run==$r or .kind=="finding") | [.kind, .credential, .afterTool, .run, .duplicate, .finding.key]'
