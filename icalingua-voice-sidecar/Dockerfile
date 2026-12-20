FROM golang:1.24-bookworm AS gateway-builder

ENV GOPROXY=https://goproxy.cn,direct

RUN apt-get update && apt-get install -y --no-install-recommends \
    libopus-dev \
    pkg-config \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /src/webrtc-gateway
COPY webrtc-gateway/go.mod ./
COPY webrtc-gateway/ ./
RUN go mod tidy && go test -v ./... && CGO_ENABLED=1 go build -o /out/webrtc-gateway .

FROM debian:bookworm-slim

ARG LINUXQQ_DEB_URL=https://qqdl.gtimg.cn/qqfile/QQNT/9.9.38/beta/1f13231a/linuxqq_3.2.36-55723_amd64.deb
ARG LINUXQQ_SHA512=43ff54299eebf3069ccfc4d9f07c40092d842109b3a991f4d967c7613486ab93c76f66b0371fdbee7ec3054cac53a12ae1b64eb9a053d97fe578f91a171b7ddb

ENV DEBIAN_FRONTEND=noninteractive

RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates \
    curl \
    dbus \
    dbus-x11 \
    tini \
    procps \
    locales \
    xvfb \
    fluxbox \
    x11vnc \
    novnc \
    websockify \
    x11-utils \
    xdotool \
    pulseaudio \
    pulseaudio-utils \
    libasound2 \
    libasound2-plugins \
    alsa-utils \
    ffmpeg \
    sox \
    libnss3 \
    libgbm1 \
    libgtk-3-0 \
    libxshmfence1 \
    libxss1 \
    libxtst6 \
    libdrm2 \
    libatk-bridge2.0-0 \
    libcups2 \
    libxkbcommon0 \
    libxcomposite1 \
    libxdamage1 \
    libxrandr2 \
    libvulkan1 \
    libgl1 \
    libegl1 \
    libgl1-mesa-dri \
    libsecret-1-0 \
    libnotify4 \
    xdg-utils \
    fonts-wqy-microhei \
    && sed -i 's/# zh_CN.UTF-8 UTF-8/zh_CN.UTF-8 UTF-8/' /etc/locale.gen \
    && sed -i 's/# en_US.UTF-8 UTF-8/en_US.UTF-8 UTF-8/' /etc/locale.gen \
    && locale-gen \
    && curl -fSL "${LINUXQQ_DEB_URL}" -o /tmp/linuxqq.deb \
    && echo "${LINUXQQ_SHA512}  /tmp/linuxqq.deb" | sha512sum -c - \
    && apt-get install -y --no-install-recommends /tmp/linuxqq.deb \
    && rm -f /tmp/linuxqq.deb \
    && rm -rf /var/lib/apt/lists/*

# AVSDK / NTRTC runtime dependencies required by libAVSDKPlugin.so
RUN apt-get update && apt-get install -y --no-install-recommends \
    libpulse-mainloop-glib0 \
    libopengl0 \
    && rm -rf /var/lib/apt/lists/*

# Phase 3 WebRTC Opus runtime and self-signed HTTPS cert generation
RUN apt-get update && apt-get install -y --no-install-recommends \
    libopus0 \
    openssl \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd -g 1000 qq \
    && useradd -m -u 1000 -g 1000 -s /bin/bash qq \
    && mkdir -p /home/qq/.config/QQ /home/qq/.config/pulse \
    && chown -R qq:qq /home/qq

COPY pulse/daemon.conf /etc/pulse/daemon.conf
COPY pulse/client.conf /etc/pulse/client.conf
COPY pulse/default.pa /etc/pulse/voice-sidecar.pa
COPY pulse/asound.conf /etc/asound.conf
COPY --from=node:22-slim /usr/local/bin/node /usr/local/bin/node
COPY --from=gateway-builder /out/webrtc-gateway /app/bin/webrtc-gateway
COPY control-server/ /app/control-server/
COPY voice-test-ui/ /app/voice-test-ui/
COPY hook/ /app/hook/
COPY scripts/ /app/scripts/

RUN printf "require('/app/hook/voiceSidecarHook.js');\n" > /opt/QQ/resources/app/voiceSidecarHook.js \
    && cp /opt/QQ/resources/app/package.json /opt/QQ/resources/app/package.json.orig \
    && node -e "const fs=require('fs');const p='/opt/QQ/resources/app/package.json';const j=JSON.parse(fs.readFileSync(p,'utf8'));j.main='./voiceSidecarHook.js';fs.writeFileSync(p,JSON.stringify(j,null,2)+'\n');" \
    && sed -i 's/\r$//' /etc/pulse/daemon.conf /etc/pulse/client.conf /etc/pulse/voice-sidecar.pa /etc/asound.conf /app/scripts/*.sh \
    && chmod +x /app/scripts/*.sh \
    && chown -R qq:qq /app

ENV HOME=/home/qq \
    LANG=zh_CN.UTF-8 \
    LC_ALL=zh_CN.UTF-8 \
    DISPLAY=:99 \
    XDG_RUNTIME_DIR=/tmp/runtime-qq \
    PULSE_SERVER=unix:/tmp/runtime-qq/pulse/native \
    PULSE_LATENCY_MSEC=30 \
    ENABLE_NOVNC=true \
    NOVNC_PORT=6080 \
    VNC_PASSWORD="" \
    CONTROL_PORT=7890 \
    HOOK_PORT=7891 \
    WEBRTC_GATEWAY_PORT=7892 \
    WEBRTC_UDP_MIN=40000 \
    WEBRTC_UDP_MAX=40050 \
    WEBRTC_NAT_1TO1_IPS="" \
    WEBRTC_ICE_SERVERS="" \
    ENABLE_TEST_UI=false \
    TEST_UI_PORT=7893 \
    TEST_UI_TLS_SANS="IP:127.0.0.1,DNS:localhost" \
    TLS_CERT_PATH="" \
    TLS_KEY_PATH="" \
    VOICE_SIDECAR_SECRET="" \
    ENABLE_DEBUG_PROBE=false

USER qq
WORKDIR /home/qq

EXPOSE 6080 7890 7893 40000-40050/udp

ENTRYPOINT ["/usr/bin/tini", "--", "/app/scripts/entrypoint.sh"]
