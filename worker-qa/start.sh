#!/bin/sh
set -eu
# Compare the reviewed inputs including the pinned base image with operator policy.
digest=$(sha256sum worker-qa/Dockerfile worker-qa/start.sh worker-qa/worker.mjs channel-connector/src/*.mjs | sha256sum | cut -d' ' -f1)
if [ "$digest" != "${QA_CURRENT:-}" ] && [ "$digest" != "${QA_PREVIOUS:-}" ]; then
  echo "Unapproved QA build" >&2
  exit 1
fi
echo "QA build $digest"
exec /usr/bin/env -i /usr/local/bin/node --permission --allow-fs-read=/app --allow-fs-read=/proc/.reset --max-old-space-size=192 worker-qa/worker.mjs
