#!/bin/sh
# Runs Talon and starts it again when it exits with 75 — how /restart and
# /update restart it inside a container, where Talon is the main process
# and a successor it spawned itself would die with the container.
# Any other exit ends the container as before (its restart policy applies),
# and SIGTERM/SIGINT from `docker stop` are passed on to Talon.
set -u

TALON_SUPERVISED=1
export TALON_SUPERVISED

child=""
stopping=""
forward() {
  stopping=1
  [ -n "$child" ] && kill -TERM "$child" 2>/dev/null
}
trap forward TERM INT HUP

while :; do
  "$@" &
  child=$!
  status=0
  wait "$child" || status=$?
  # A trapped signal interrupts wait; keep waiting until Talon has exited.
  while kill -0 "$child" 2>/dev/null; do
    status=0
    wait "$child" || status=$?
  done
  child=""
  if [ "$status" -ne 75 ] || [ -n "$stopping" ]; then
    exit "$status"
  fi
  echo "[supervise] restarting Talon" >&2
done
