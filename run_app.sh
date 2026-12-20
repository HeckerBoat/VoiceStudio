#!/usr/bin/env bash
# ============================================================
#  VoiceStudio - Linux / macOS launcher
#  Usage: ./run_app.sh   (first time: chmod +x run_app.sh)
#  Checks deps -> syncs venv -> builds web UI -> starts backend -> opens browser
# ============================================================
set -u

cd "$(dirname "$0")" || exit 1

APP_TITLE="VoiceStudio"
BACKEND_PORT="${OMNIVOICE_PORT:-5023}"
EXTERNAL_HOST="${OMNIVOICE_EXTERNAL_HOST:-100.93.80.112}"
BACKEND_URL="http://127.0.0.1:${BACKEND_PORT}"
export OMNIVOICE_PORT="$BACKEND_PORT"
export OMNIVOICE_BIND_HOST="${OMNIVOICE_BIND_HOST:-0.0.0.0}"
export OMNIVOICE_EXTERNAL_HOST="$EXTERNAL_HOST"

LOG_DIR="${XDG_STATE_HOME:-$HOME/.local/state}/${APP_TITLE}"
LOG_FILE="$LOG_DIR/run.log"
BACKEND_DATA_DIR="${OMNIVOICE_DATA_DIR:-$HOME/.omnivoice}"

mkdir -p "$LOG_DIR" 2>/dev/null

# --- Clear previous logs on every start (launcher log + backend runtime log) ---
: >"$LOG_FILE" 2>/dev/null
for f in omnivoice.log omnivoice.log.1 omnivoice.log.2 omnivoice.log.3 crash_log.txt; do
    rm -f "$BACKEND_DATA_DIR/$f" 2>/dev/null
done

echo
echo "============================================"
echo "  Starting ${APP_TITLE}..."
echo "============================================"
echo

STARTED_BACKEND=0
BACKEND_PID=""
TAIL_PID=""

cleanup() {
    trap - EXIT INT TERM
    if [ -n "$TAIL_PID" ] && kill -0 "$TAIL_PID" 2>/dev/null; then
        kill "$TAIL_PID" 2>/dev/null
    fi
    if [ "$STARTED_BACKEND" = "1" ] && [ -n "$BACKEND_PID" ] && kill -0 "$BACKEND_PID" 2>/dev/null; then
        echo
        echo "[INFO] Stopping backend (pid $BACKEND_PID)..."
        kill "$BACKEND_PID" 2>/dev/null
        for _ in $(seq 1 20); do
            kill -0 "$BACKEND_PID" 2>/dev/null || break
            sleep 0.5
        done
        if kill -0 "$BACKEND_PID" 2>/dev/null; then
            kill -9 "$BACKEND_PID" 2>/dev/null
        fi
    fi
}
trap cleanup EXIT INT TERM

# --- Reuse an already-running (or still booting) VoiceStudio backend ---
#     /startup/progress answers 200 from the moment the socket binds, even while
#     the deferred startup phases run; /system/info stays 503 until ready.
progress_status() {
    curl -fsS --max-time 3 "$BACKEND_URL/startup/progress" 2>/dev/null
}

open_browser() {
    case "$(uname -s)" in
        Darwin)
            open "$1" >/dev/null 2>&1 || echo "[WARN] Could not open browser. Visit: $1"
            ;;
        *)
            if command -v xdg-open >/dev/null 2>&1 && [ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
                xdg-open "$1" >/dev/null 2>&1 || echo "[WARN] Could not open browser. Visit: $1"
            elif [ -z "${DISPLAY:-}${WAYLAND_DISPLAY:-}" ]; then
                echo "[INFO] Headless session detected, not opening a browser."
                echo "       URL: $1"
            else
                echo "[WARN] Could not open browser (xdg-open missing). Visit: $1"
            fi
            ;;
    esac
}

existing="$(progress_status || true)"
if printf '%s' "$existing" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"(ready|starting)"'; then
    echo "[INFO] Backend already running on port ${BACKEND_PORT}."
    if ! printf '%s' "$existing" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"ready"'; then
        echo "[INFO] Backend is still starting, waiting for it..."
        deadline=$(( $(date +%s) + 120 ))
        while [ "$(date +%s)" -lt "$deadline" ]; do
            printf '%s' "$(progress_status || true)" \
                | grep -Eq '"status"[[:space:]]*:[[:space:]]*"ready"' && break
            sleep 0.5
        done
    fi
    open_browser "$BACKEND_URL"
    echo
    echo "============================================"
    echo "  ${APP_TITLE} is running!"
    echo "  对外提供服务 socket: ${EXTERNAL_HOST}:${BACKEND_PORT}"
    echo "  Frontend URL: ${BACKEND_URL}"
    echo "  Backend log:  ${LOG_FILE}"
    echo "  Press Ctrl+C to close this launcher (the external backend keeps running)."
    echo "============================================"
    echo
    STARTED_BACKEND=0
    while :; do sleep 3600; done
fi

# --- Fail fast if another program owns the port ---
port_busy=0
if command -v ss >/dev/null 2>&1; then
    ss -ltnH "sport = :${BACKEND_PORT}" 2>/dev/null | grep -q . && port_busy=1
elif command -v lsof >/dev/null 2>&1; then
    lsof -nP -iTCP:"${BACKEND_PORT}" -sTCP:LISTEN >/dev/null 2>&1 && port_busy=1
elif command -v netstat >/dev/null 2>&1; then
    netstat -ltn 2>/dev/null | grep -Eq "[:.]${BACKEND_PORT}[[:space:]]" && port_busy=1
fi
if [ "$port_busy" = "1" ]; then
    echo "[ERROR] Port ${BACKEND_PORT} is already used by another program."
    echo "        Close it, or change ports.backend in config/app.json and OMNIVOICE_PORT here."
    echo
    exit 1
fi

# --- Check curl (readiness probe + reuse probe) ---
if ! command -v curl >/dev/null 2>&1; then
    echo "[ERROR] curl not found. Install it first (e.g. sudo apt install curl)."
    echo
    exit 1
fi

# --- Check uv ---
if ! command -v uv >/dev/null 2>&1; then
    echo "[ERROR] uv not found. Please install uv first:"
    echo "        curl -LsSf https://astral.sh/uv/install.sh | sh"
    echo
    exit 1
fi

# --- Check node / bun (needed only to build the web UI) ---
have_bun=1
command -v node >/dev/null 2>&1 || { echo "[WARN] node.js not found, skipping web UI build check."; have_bun=0; }
command -v bun >/dev/null 2>&1 || { echo "[WARN] bun not found, skipping web UI build check. Install: https://bun.sh"; have_bun=0; }

# --- Check Python virtual environment ---
if [ ! -x ".venv/bin/python" ]; then
    echo "[INFO] Virtual environment not found, installing Python deps..."
    if ! uv sync --locked; then
        echo "[ERROR] Failed to install Python dependencies. Check your network."
        echo "        You can run manually: uv sync --locked"
        echo
        exit 1
    fi
fi

# --- Build web UI if missing ---
if [ "$have_bun" = "1" ] && [ ! -f "frontend/dist/index.html" ]; then
    echo "[INFO] Building web UI (first run may take a few minutes)..."
    if [ ! -d "node_modules" ]; then
        bun install --frozen-lockfile
    fi
    bun run --cwd electron build:web >>"$LOG_FILE" 2>&1
    if [ -f "frontend/dist/index.html" ]; then
        echo "[INFO] Web UI build complete."
    else
        echo "[WARN] Web UI build failed."
    fi
fi

# --- Start backend (background, logs streamed here and into $LOG_FILE) ---
echo "[INFO] Starting backend on port ${BACKEND_PORT}..."
echo "       Log file: ${LOG_FILE}"
echo

".venv/bin/python" -m uvicorn main:app --app-dir backend --host "$OMNIVOICE_BIND_HOST" --port "$BACKEND_PORT" >>"$LOG_FILE" 2>&1 &
BACKEND_PID=$!
STARTED_BACKEND=1
tail -n +1 -f "$LOG_FILE" 2>/dev/null &
TAIL_PID=$!

# --- Wait for backend to be ready (120 s budget) ---
echo "[INFO] Waiting for backend..."
deadline=$(( $(date +%s) + 120 ))
ready=0
failed=0
while :; do
    body="$(progress_status || true)"
    if printf '%s' "$body" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"ready"'; then
        ready=1
        break
    fi
    if printf '%s' "$body" | grep -Eq '"status"[[:space:]]*:[[:space:]]*"failed"'; then
        failed=1
        echo
        echo "[ERROR] Backend startup failed:"
        printf '%s\n' "$body"
        break
    fi
    if ! kill -0 "$BACKEND_PID" 2>/dev/null; then
        failed=1
        echo
        echo "[ERROR] Backend process exited. See log: ${LOG_FILE}"
        break
    fi
    [ "$(date +%s)" -ge "$deadline" ] && break
    sleep 0.3
done

if [ "$failed" = "1" ]; then
    echo "        See the message above or ${LOG_FILE}."
    echo
    exit 1
fi
if [ "$ready" != "1" ]; then
    echo
    echo "[ERROR] Backend did not start within 120 seconds."
    echo "        Check log: ${LOG_FILE}"
    echo
    exit 1
fi

echo "[INFO] Backend is ready."
echo

# --- Open browser ---
echo "[INFO] Opening browser: ${BACKEND_URL}"
open_browser "$BACKEND_URL"

echo
echo "============================================"
echo "  ${APP_TITLE} is running!"
echo "  对外提供服务 socket: ${EXTERNAL_HOST}:${BACKEND_PORT}"
echo "  Frontend URL: ${BACKEND_URL}"
echo "  Backend logs: streaming above (also in ${LOG_FILE})"
echo "  Press Ctrl+C to stop the backend and exit."
echo "============================================"
echo

wait "$BACKEND_PID"
