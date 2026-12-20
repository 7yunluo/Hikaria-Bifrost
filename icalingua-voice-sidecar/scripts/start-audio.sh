#!/usr/bin/env bash
set -euo pipefail

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-qq}"
export PULSE_SERVER="${PULSE_SERVER:-unix:${XDG_RUNTIME_DIR}/pulse/native}"

mkdir -p "${XDG_RUNTIME_DIR}"
chmod 700 "${XDG_RUNTIME_DIR}"

if ! pgrep -x pulseaudio >/dev/null 2>&1; then
    echo "[audio] starting isolated PulseAudio daemon..."
    rm -rf "${XDG_RUNTIME_DIR}/pulse"
    pulseaudio --daemonize=no --exit-idle-time=-1 --disallow-exit -n -F /etc/pulse/voice-sidecar.pa >/tmp/pulseaudio.log 2>&1 &
fi

ready=0
for _ in $(seq 1 50); do
    if pactl info >/dev/null 2>&1; then
        ready=1
        break
    fi
    sleep 0.2
done

if [ "${ready}" -ne 1 ]; then
    echo "[audio] ERROR: PulseAudio failed to become ready within 10s" >&2
    cat /tmp/pulseaudio.log >&2 || true
    exit 1
fi

load_sink_if_missing() {
    local sink_name="$1"
    shift
    if ! pactl list short sinks | awk '{print $2}' | grep -qx "${sink_name}"; then
        pactl load-module module-null-sink "sink_name=${sink_name}" "$@" >/dev/null
    fi
}

load_source_if_missing() {
    local source_name="$1"
    shift
    if ! pactl list short sources | awk '{print $2}' | grep -qx "${source_name}"; then
        pactl load-module module-remap-source "source_name=${source_name}" "$@" >/dev/null
    fi
}

# 1. QQ speaker output sink (record from qq_out.monitor)
load_sink_if_missing qq_out rate=48000 channels=2 sink_properties=device.description=QQ_Speaker

# 2. QQ microphone injection sink (play audio into qq_in)
load_sink_if_missing qq_in rate=48000 channels=1 sink_properties=device.description=QQ_Mic_Sink

# 3. Remapped virtual microphone source backed by qq_in.monitor
load_source_if_missing qq_mic master=qq_in.monitor rate=48000 channels=1 source_properties=device.description=QQ_Virtual_Mic

pactl set-default-sink qq_out
pactl set-default-source qq_mic

echo "[audio] PulseAudio virtual topology ready:"
echo "--- sinks ---"
pactl list short sinks
echo "--- sources ---"
pactl list short sources
