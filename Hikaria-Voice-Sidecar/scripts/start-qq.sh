#!/usr/bin/env bash
set -euo pipefail

export DISPLAY="${DISPLAY:-:99}"
export PULSE_LATENCY_MSEC="${PULSE_LATENCY_MSEC:-30}"
export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-qq}"
export PULSE_SERVER="${PULSE_SERVER:-unix:${XDG_RUNTIME_DIR}/pulse/native}"

CHILD_PIDS=()
STOPPING=0

cleanup() {
    STOPPING=1
    echo "[qq] shutting down child processes..."
    for pid in "${CHILD_PIDS[@]}"; do
        if kill -0 "${pid}" 2>/dev/null; then
            kill "${pid}" 2>/dev/null || true
        fi
    done
    wait 2>/dev/null || true
    exit 0
}

trap cleanup SIGTERM SIGINT

if ! pgrep -x Xvfb >/dev/null 2>&1; then
    rm -f /tmp/.X99-lock /tmp/.X11-unix/X99
    echo "[qq] starting Xvfb on ${DISPLAY}..."
    Xvfb "${DISPLAY}" -screen 0 1280x800x24 -ac +extension GLX +render -noreset &
    CHILD_PIDS+=($!)
fi

x_ready=0
for _ in $(seq 1 50); do
    if xdpyinfo -display "${DISPLAY}" >/dev/null 2>&1; then
        x_ready=1
        break
    fi
    sleep 0.2
done

if [ "${x_ready}" -ne 1 ]; then
    echo "[qq] ERROR: Xvfb on ${DISPLAY} failed to become ready within 10s" >&2
    exit 1
fi

echo "[qq] starting fluxbox..."
fluxbox >/tmp/fluxbox.log 2>&1 &
CHILD_PIDS+=($!)

if [ "${ENABLE_NOVNC:-true}" = "true" ]; then
    vnc_auth_args=(-nopw)
    if [ -n "${VNC_PASSWORD:-}" ]; then
        x11vnc -storepasswd "${VNC_PASSWORD}" /tmp/vncpass >/dev/null 2>&1
        chmod 600 /tmp/vncpass
        vnc_auth_args=(-rfbauth /tmp/vncpass)
        echo "[qq] starting x11vnc with password authentication on 127.0.0.1:5900..."
    else
        echo "[qq] WARNING: starting x11vnc without password on 127.0.0.1:5900..."
    fi
    x11vnc -display "${DISPLAY}" -forever -shared -rfbport 5900 -listen 127.0.0.1 "${vnc_auth_args[@]}" >/tmp/x11vnc.log 2>&1 &
    CHILD_PIDS+=($!)

    echo "[qq] starting noVNC websockify on port ${NOVNC_PORT:-6080}..."
    websockify --web=/usr/share/novnc/ "${NOVNC_PORT:-6080}" 127.0.0.1:5900 >/tmp/websockify.log 2>&1 &
    CHILD_PIDS+=($!)
fi

if [ -z "${DBUS_SESSION_BUS_ADDRESS:-}" ]; then
    DBUS_SESSION_BUS_ADDRESS="$(dbus-daemon --session --fork --print-address)"
    export DBUS_SESSION_BUS_ADDRESS
    echo "[qq] started session dbus: ${DBUS_SESSION_BUS_ADDRESS}"
fi

mkdir -p "${HOME}/.config/QQ"

QQ_EXTRA_FLAGS=()
if [ -n "${QQ_EXTRA_ARGS:-}" ]; then
    read -r -a QQ_EXTRA_FLAGS <<<"${QQ_EXTRA_ARGS}"
fi

echo "[qq] launching Linux QQ (PULSE_LATENCY_MSEC=${PULSE_LATENCY_MSEC})..."
while [ "${STOPPING}" -eq 0 ]; do
    /opt/QQ/qq --no-sandbox --disable-gpu-sandbox "${QQ_EXTRA_FLAGS[@]}" &
    qq_pid=$!
    wait "${qq_pid}" || true
    if [ "${STOPPING}" -ne 0 ]; then
        break
    fi
    echo "[qq] Linux QQ process exited; restarting in 3s..."
    sleep 3
done
