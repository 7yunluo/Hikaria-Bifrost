#!/usr/bin/env bash
set -euo pipefail

export XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/tmp/runtime-qq}"
export PULSE_SERVER="${PULSE_SERVER:-unix:${XDG_RUNTIME_DIR}/pulse/native}"
export PULSE_LATENCY_MSEC="${PULSE_LATENCY_MSEC:-30}"

cmd="${1:-status}"
shift || true

case "${cmd}" in
    status)
        echo "=== pactl info ==="
        pactl info
        echo "=== sinks ==="
        pactl list short sinks
        echo "=== sources ==="
        pactl list short sources
        echo "=== sink-inputs ==="
        pactl list sink-inputs
        echo "=== source-outputs ==="
        pactl list source-outputs
        ;;
    inject)
        wav="${1:-/tmp/test_voice.wav}"
        echo "[audio-check] injecting ${wav} into qq_in..."
        paplay -d qq_in --latency-msec=30 "${wav}"
        echo "[audio-check] injection complete."
        ;;
    record)
        seconds="${1:-5}"
        out_wav="${2:-/tmp/qq_downlink.wav}"
        echo "[audio-check] recording ${seconds}s from qq_out.monitor to ${out_wav}..."
        timeout --signal=INT "${seconds}" \
            parec -d qq_out.monitor --format=s16le --rate=48000 --channels=1 --latency-msec=30 \
            | sox -t raw -r 48000 -e signed-integer -b 16 -c 1 - "${out_wav}" || true
        echo "[audio-check] stats for ${out_wav}:"
        sox "${out_wav}" -n stat 2>&1
        ;;
    loopback-test)
        tmp_wav="/tmp/loopback_check.wav"
        rm -f "${tmp_wav}"
        echo "[audio-check] starting 2s capture from qq_mic while playing /tmp/test_voice.wav into qq_in..."
        timeout --signal=INT 2 \
            parec -d qq_mic --format=s16le --rate=48000 --channels=1 --latency-msec=30 \
            > /tmp/loopback_check.raw &
        rec_pid=$!
        sleep 0.2
        paplay -d qq_in --latency-msec=30 /tmp/test_voice.wav >/dev/null 2>&1 || true
        wait "${rec_pid}" || true
        sox -t raw -r 48000 -e signed-integer -b 16 -c 1 /tmp/loopback_check.raw "${tmp_wav}"
        rm -f /tmp/loopback_check.raw
        echo "[audio-check] loopback stats:"
        sox "${tmp_wav}" -n stat 2>&1
        rm -f "${tmp_wav}"
        ;;
    *)
        echo "Usage: $0 {status|inject [wav]|record [seconds] [out_wav]|loopback-test}" >&2
        exit 1
        ;;
esac
