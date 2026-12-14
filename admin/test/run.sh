#!/bin/sh
# Runs the admin page tests against a throwaway local chain.
#
#   sh admin/test/run.sh
#
# Starts anvil on its own port, deploys the prototype to it with
# script/Deploy.s.sol, runs the Node tests, and stops anvil again.
# The browser test runs only where Chrome is found (or CHROME_BIN is set).
set -eu

cd "$(dirname "$0")/../.."

PORT="${ANVIL_PORT:-8546}"
URL="http://127.0.0.1:$PORT"
# anvil's first built-in account. anvil signs for it itself, so no key is needed here.
DEPLOYER=0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266

# Never deploy to a chain this script did not start.
if cast chain-id --rpc-url "$URL" >/dev/null 2>&1; then
  echo "something is already answering on port $PORT; set ANVIL_PORT to a free one" >&2
  exit 1
fi

LOG="$(mktemp)"
anvil --port "$PORT" --silent &
ANVIL_PID=$!
trap 'kill "$ANVIL_PID" 2>/dev/null || true; rm -f "$LOG"' EXIT INT TERM

tries=0
until cast chain-id --rpc-url "$URL" >/dev/null 2>&1; do
  tries=$((tries + 1))
  if [ "$tries" -gt 50 ]; then
    echo "anvil did not start on port $PORT" >&2
    exit 1
  fi
  sleep 0.2
done

if ! forge script script/Deploy.s.sol --rpc-url "$URL" --unlocked --sender "$DEPLOYER" --broadcast >"$LOG" 2>&1; then
  cat "$LOG" >&2
  exit 1
fi

# One file at a time: both files move the same chain around.
ANVIL_URL="$URL" node --test --test-concurrency=1 admin/test/*.test.mjs
