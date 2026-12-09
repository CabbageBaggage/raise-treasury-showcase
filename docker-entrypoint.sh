#!/bin/sh
set -eu

# Railway volumes are mounted root-owned. Limit privileged work to making the
# application data directory writable, then run the service as an unprivileged
# user for the remainder of the container lifetime.
if [ "${NODE_ENV:-}" = "production" ] && ! awk '$5 == "/data" { found=1 } END { exit !found }' /proc/self/mountinfo; then
  echo "Refusing production startup: /data is not a mounted persistent volume." >&2
  exit 1
fi
mkdir -p /data/receipts /data/backups
chown node:node /data
chown -R node:node /data/receipts /data/backups
exec gosu node "$@"
