#!/bin/sh
# Starts this container's own Docker engine on a Unix socket only (never on the network, so the
# agent container cannot drive it), waits for it, then serves POST /test.
set -eu
dind dockerd --host=unix:///var/run/docker.sock >/var/log/dockerd.log 2>&1 &
for i in $(seq 1 60); do
  docker info >/dev/null 2>&1 && break
  sleep 1
done
docker info >/dev/null 2>&1 || { echo "Docker did not start inside the tester:"; tail -20 /var/log/dockerd.log; exit 1; }
exec node /opt/tester/server.mjs
