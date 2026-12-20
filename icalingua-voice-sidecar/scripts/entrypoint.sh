#!/usr/bin/env bash
set -euo pipefail

/app/scripts/start-audio.sh

if [ ! -f /tmp/test_voice.wav ]; then
    echo "[entrypoint] generating 3s dual-tone test audio at /tmp/test_voice.wav..."
    sox -n -r 48000 -c 1 -b 16 -e signed-integer /tmp/test_voice.wav \
        synth 0.6 sine 440 : synth 0.2 sine 0 : \
        synth 0.6 sine 660 : synth 0.2 sine 0 : \
        synth 0.6 sine 880 : synth 0.2 sine 0 : \
        synth 0.6 sine 523 vol 0.35
fi

if [ "${ENABLE_TEST_UI:-false}" = "true" ] && [ -z "${TLS_CERT_PATH:-}" ]; then
    TLS_DIR=/tmp/voice-tls
    mkdir -p "${TLS_DIR}"
    chmod 700 "${TLS_DIR}"
    if [ ! -f "${TLS_DIR}/cert.pem" ] || [ ! -f "${TLS_DIR}/key.pem" ]; then
        SANS="${TEST_UI_TLS_SANS:-IP:127.0.0.1,DNS:localhost}"
        echo "[entrypoint] generating self-signed ECDSA TLS certificate (SAN=${SANS})..."
        openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 \
            -nodes -days 365 \
            -subj "/CN=hikaria-voice-sidecar" \
            -addext "subjectAltName=${SANS}" \
            -keyout "${TLS_DIR}/key.pem" \
            -out "${TLS_DIR}/cert.pem" >/dev/null 2>&1
        chmod 600 "${TLS_DIR}/key.pem"
    fi
    export TLS_CERT_PATH="${TLS_DIR}/cert.pem"
    export TLS_KEY_PATH="${TLS_DIR}/key.pem"
fi

echo "[entrypoint] starting WebRTC media gateway..."
/app/bin/webrtc-gateway &

echo "[entrypoint] starting control server..."
node /app/control-server/index.mjs &

exec /app/scripts/start-qq.sh
