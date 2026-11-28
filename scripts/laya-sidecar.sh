#!/bin/sh
# [F139 laya-gate] Run the Apache-2.0 Laya server as a local sidecar for Neuromesh, in its own Python virtual
# environment. Neuromesh never installs or imports Laya itself; see docs/29-laya-sidecar.md.
#
#   scripts/laya-sidecar.sh install <pip spec or local path>   e.g. 'laya[serve]'  or  'laya[serve]==0.5.6'
#   scripts/laya-sidecar.sh start [--agent] | stop | status | logs
#
# start --agent runs scripts/laya-agent-server.py, which serves laya.Agent (Laya 0.5, conformal: route, abstain,
# prediction_set) on laya-serve's routes. Plain start runs stock laya-serve (the classic Router: answers with no
# conformal fields, which Neuromesh counts as review). Both listen on 127.0.0.1 only (laya-serve's own default is
# 0.0.0.0), and start waits until /health answers: the first start downloads the model's weights.
#
# Laya 0.5 needs Python 3.10 or newer: on older Pythons pip quietly falls back to laya 0.3.x. install picks a
# Python >= 3.10 (NEUROMESH_LAYA_PYTHON, then Homebrew's, then PATH), installs Python 3.12 with uv or Homebrew
# when there is none, rebuilds a venv made with an older Python, and checks that laya >= 0.5.0 was installed.
#
# Environment:
#   NEUROMESH_LAYA_PYTHON  the Python to build the venv with (must be 3.10 or newer)
#   NEUROMESH_LAYA_VENV    the virtual environment (default ~/.neuromesh/laya-venv)
#   NEUROMESH_LAYA_URL     where Neuromesh looks for it (default http://127.0.0.1:8787); its port is used here
#   NEUROMESH_LAYA_API_KEY passed to the server as LAYA_API_KEY when set
#   NEUROMESH_LAYA_START_TIMEOUT  seconds start waits for /health (default 900: the first start downloads weights)
#   LAYA_SERVE_ARGS        extra arguments for laya-serve, if any (it takes its address from LAYA_HOST and LAYA_PORT)
#   LAYA_AGENT_REPO, NEUROMESH_LAYA_CALIBRATION   for --agent: the model repo, and a saved calibration folder
#
# Not installed here, ever: vegaml-learn (noncommercial license). If you install it yourself for personal
# calibration, it stays in this venv, outside the Neuromesh repository (docs/29).

set -eu

VENV="${NEUROMESH_LAYA_VENV:-$HOME/.neuromesh/laya-venv}"
URL="${NEUROMESH_LAYA_URL:-http://127.0.0.1:8787}"
PORT="$(printf '%s' "$URL" | sed -n 's#.*:\([0-9][0-9]*\)/*$#\1#p')"
PORT="${PORT:-8787}"
RUN_DIR="$HOME/.neuromesh/laya"
PID_FILE="$RUN_DIR/laya-sidecar.pid"
LOG_FILE="$RUN_DIR/laya-sidecar.log"
HERE="$(cd "$(dirname "$0")" && pwd)"

running() {
  [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null
}

# A Python 3.10 or newer, or nothing.
new_enough() {
  [ -n "$1" ] && "$1" -c 'import sys; sys.exit(0 if sys.version_info >= (3, 10) else 1)' 2>/dev/null
}

find_python() {
  if [ -n "${NEUROMESH_LAYA_PYTHON:-}" ]; then
    if new_enough "$NEUROMESH_LAYA_PYTHON"; then printf '%s\n' "$NEUROMESH_LAYA_PYTHON"; return 0; fi
    echo "NEUROMESH_LAYA_PYTHON=$NEUROMESH_LAYA_PYTHON is not Python 3.10 or newer." >&2
    return 1
  fi
  for p in /opt/homebrew/bin/python3.13 /opt/homebrew/bin/python3.12 /opt/homebrew/bin/python3.11 /opt/homebrew/bin/python3.10 /opt/homebrew/bin/python3 \
    "$(command -v python3.13 || true)" "$(command -v python3.12 || true)" "$(command -v python3.11 || true)" "$(command -v python3.10 || true)" "$(command -v python3 || true)"; do
    if new_enough "$p"; then printf '%s\n' "$p"; return 0; fi
  done
  return 1
}

# Install Python 3.12 with uv or Homebrew when the machine has no Python 3.10 or newer; fail loudly otherwise.
get_python() {
  if find_python; then return 0; fi
  [ -n "${NEUROMESH_LAYA_PYTHON:-}" ] && return 1
  if command -v uv >/dev/null 2>&1; then
    echo "No Python 3.10 or newer found; installing Python 3.12 with uv." >&2
    uv python install 3.12 >&2
    p="$(uv python find 3.12)"
    if new_enough "$p"; then printf '%s\n' "$p"; return 0; fi
  elif command -v brew >/dev/null 2>&1; then
    echo "No Python 3.10 or newer found; installing Python 3.12 with Homebrew (brew install python@3.12)." >&2
    brew install python@3.12 >&2
    for p in "$(brew --prefix python@3.12)/bin/python3.12" /opt/homebrew/bin/python3.12 /usr/local/bin/python3.12; do
      if new_enough "$p"; then printf '%s\n' "$p"; return 0; fi
    done
  fi
  echo "Laya 0.5 needs Python 3.10 or newer, and none was found or could be installed (no uv or Homebrew)." >&2
  echo "Install one (https://www.python.org/downloads/), then: NEUROMESH_LAYA_PYTHON=/path/to/python3.12 $0 install 'laya[serve]'" >&2
  return 1
}

case "${1:-}" in
  install)
    if [ -z "${2:-}" ]; then
      echo "Give the package to install: an exact pip spec you trust, or a local checkout of Laya." >&2
      echo "  scripts/laya-sidecar.sh install 'laya[serve]'" >&2
      exit 2
    fi
    case "$2" in
      *vegaml-learn*|*vegaml_learn*) echo "vegaml-learn is noncommercial; install it yourself if you want it (docs/29)." >&2; exit 2 ;;
    esac
    PY="$(get_python)" || exit 1
    echo "Using $PY ($("$PY" -c 'import sys; print(sys.version.split()[0])'))."
    # A venv made with an older Python would get laya 0.3.x again: rebuild it.
    if [ -x "$VENV/bin/python" ] && ! new_enough "$VENV/bin/python"; then
      echo "Removing $VENV: it was made with Python $("$VENV/bin/python" -c 'import sys; print(sys.version.split()[0])'), too old for Laya 0.5."
      rm -rf "$VENV"
    fi
    [ -x "$VENV/bin/python" ] || "$PY" -m venv "$VENV"
    "$VENV/bin/python" -m pip install --upgrade pip >/dev/null
    "$VENV/bin/python" -m pip install "$2"
    if ! "$VENV/bin/python" -c 'import sys, laya
v = tuple(int(x) for x in laya.__version__.split(".")[:3] if x.isdigit())
print("laya", laya.__version__)
sys.exit(0 if v >= (0, 5, 0) else 1)'; then
      echo "The installed laya is older than 0.5.0: no laya.Agent conformal fields. Check the pip output above." >&2
      exit 1
    fi
    if "$VENV/bin/python" -m pip show vegaml-learn >/dev/null 2>&1; then
      echo "vegaml-learn (noncommercial) is installed in $VENV; Neuromesh's sidecar does not use it. Remove it: $VENV/bin/python -m pip uninstall vegaml-learn" >&2
      exit 1
    fi
    echo "Installed; vegaml-learn is not installed. Start it with: scripts/laya-sidecar.sh start --agent"
    ;;
  start)
    if running; then echo "Already running (pid $(cat "$PID_FILE"))."; exit 0; fi
    mkdir -p "$RUN_DIR"
    # Apple silicon: let PyTorch fall back to the CPU for operations MPS lacks. LAYA_API_KEY is only set when given:
    # an empty one would be a key of its own.
    if [ -n "${NEUROMESH_LAYA_API_KEY:-}" ]; then export LAYA_API_KEY="$NEUROMESH_LAYA_API_KEY"; fi
    export PYTORCH_ENABLE_MPS_FALLBACK=1 LAYA_HOST=127.0.0.1 LAYA_PORT="$PORT"
    if [ "${2:-}" = "--agent" ]; then
      [ -x "$VENV/bin/python" ] && "$VENV/bin/python" -c 'import laya' 2>/dev/null || { echo "Not installed: scripts/laya-sidecar.sh install 'laya[serve]'" >&2; exit 1; }
      nohup "$VENV/bin/python" -u "$HERE/laya-agent-server.py" >"$LOG_FILE" 2>&1 &
      what="laya.Agent (conformal)"
    else
      [ -x "$VENV/bin/laya-serve" ] || { echo "Not installed: scripts/laya-sidecar.sh install 'laya[serve]'" >&2; exit 1; }
      # shellcheck disable=SC2086
      nohup "$VENV/bin/laya-serve" ${LAYA_SERVE_ARGS:-} >"$LOG_FILE" 2>&1 &
      what="laya-serve (classic Router: answers count as review unless calibrated)"
    fi
    pid=$!
    echo "$pid" >"$PID_FILE"
    echo "Started $what (pid $pid) on 127.0.0.1:$PORT; log: $LOG_FILE"
    # Wait for /health: the first start downloads the weights and warms the model up.
    limit="${NEUROMESH_LAYA_START_TIMEOUT:-900}"
    waited=0
    while :; do
      if curl -fsS --max-time 2 "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then
        echo "Ready after ${waited}s: http://127.0.0.1:$PORT/health answers."
        exit 0
      fi
      if ! kill -0 "$pid" 2>/dev/null; then
        rm -f "$PID_FILE"
        echo "It stopped before answering /health. Last lines of $LOG_FILE:" >&2
        tail -n 30 "$LOG_FILE" >&2
        exit 1
      fi
      if [ "$waited" -ge "$limit" ]; then
        echo "Still not answering after ${limit}s; it keeps starting in the background (pid $pid). Watch: $0 logs" >&2
        exit 1
      fi
      if [ "$waited" -gt 0 ] && [ $((waited % 15)) -eq 0 ]; then echo "  waiting for /health (${waited}s): $(tail -n 1 "$LOG_FILE" 2>/dev/null | cut -c1-120)"; fi
      sleep 1
      waited=$((waited + 1))
    done
    ;;
  stop)
    if running; then kill "$(cat "$PID_FILE")" && rm -f "$PID_FILE" && echo "Stopped."; else rm -f "$PID_FILE"; echo "Not running."; fi
    ;;
  status)
    if running; then echo "Running (pid $(cat "$PID_FILE")) on 127.0.0.1:$PORT."; else echo "Not running."; exit 1; fi
    ;;
  logs)
    tail -n 50 "$LOG_FILE"
    ;;
  *)
    sed -n '2,27p' "$0"
    exit 2
    ;;
esac
