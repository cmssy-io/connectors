#!/bin/sh
set -eu
cd "$(dirname "$0")/.."
docker build --platform linux/amd64 -t cmssy-worker-qa:local -f worker-qa/Dockerfile .
digest=$(shasum -a 256 worker-qa/Dockerfile worker-qa/start.sh worker-qa/worker.mjs channel-connector/src/*.mjs | shasum -a 256 | cut -d' ' -f1)
run() {
  docker run --platform linux/amd64 --memory 512m --cpus 0.5 --read-only --network none "$@" cmssy-worker-qa:local
}
id=""
cleanup() {
  if [ -n "$id" ]; then docker rm -f "$id" >/dev/null; fi
}
trap cleanup EXIT
await_log() {
  i=0
  until docker logs "$id" 2>&1 | grep -q "$1"; do
    i=$((i+1))
    if [ "$i" -gt 15 ]; then docker logs "$id"; exit 1; fi
    sleep 1
  done
}
id=$(run -d -e QA_CURRENT=unapproved)
await_log '^Unapproved QA build$'
i=0
until [ "$(docker inspect -f '{{.State.Status}}' "$id")" = exited ]; do
  i=$((i+1))
  if [ "$i" -gt 10 ]; then exit 1; fi
  sleep 1
done
test "$(docker inspect -f '{{.State.ExitCode}}' "$id")" = 1
echo 'Unapproved build refused'
cleanup
for slot in QA_CURRENT QA_PREVIOUS; do
  other=QA_PREVIOUS
  if [ "$slot" = QA_PREVIOUS ]; then other=QA_CURRENT; fi
  id=$(run -d -e "$slot=$digest" -e "$other=unapproved")
  await_log '"type":"ack"'
  docker stop -t 10 "$id" >/dev/null
  test "$(docker inspect -f '{{.State.ExitCode}}' "$id")" = 0
  await_log '"type":"stop"'
  docker logs "$id"
  cleanup
  id=""
done
