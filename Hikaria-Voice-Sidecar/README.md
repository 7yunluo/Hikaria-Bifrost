# Hikaria-Voice（可选实时语音通话 Sidecar 模块）

**Hikaria-Voice** 是面向 [Hikaria-Bifröst](../README.md) 与 **Hikaria** 双端客户端的可选实时语音通话模块，支持 **1v1 私聊与群语音通话**。它以独立 Docker 容器（`Hikaria-Voice-Sidecar/`）运行，内置固定版本的 Linux NTQQ、隔离的 PulseAudio 虚拟声卡、进程内通话控制 Hook 与 Go `pion/webrtc` + `libopus` 媒体网关，并通过可选配置接入 `icalingua-bridge-oicq` 的 Socket.IO + Ed25519 鉴权信令通道。

- **零侵入设计**：Bridge 默认不启用（`voiceSidecar.enabled: false`），不启动该容器时原有消息中继功能完全不受影响。
- **零自动已读**：进程内 `ipcMain` 拦截器会本地拦截并吞掉 `set*MsgRead` / `markMsgRead` 等已读上报 RPC，避免干扰 `oicq` 消息未读态。
- **音频规格**：`48 kHz` / Mono / `s16le` / `20 ms` 帧，Opus VOIP 32 kbps，开启带内 FEC 与有界上行队列防滞后。

## 架构概览

```text
Hikaria 客户端 (Android / Desktop / 测试页)
        │                          ▲
        │ Socket.IO (Ed25519)      │ WebRTC (Opus / SRTP / UDP)
        ▼                          ▼
icalingua-bridge-oicq ◄──► Hikaria-Voice Sidecar
  (voice:* 信令与仲裁)        ├─ control-server (Node.js :7890)
                              ├─ webrtc-gateway (Go pion/webrtc :7892)
                              ├─ PulseAudio 虚拟声卡 (qq_out / qq_in / qq_mic)
                              └─ Linux NTQQ (3.2.36-55723 + 进程内 Hook)
```

### 虚拟声卡拓扑

- `qq_out`（`null-sink`，48 kHz，双声道）：QQ 扬声器输出，从 `qq_out.monitor` 采集下行音频。
- `qq_in`（`null-sink`，48 kHz，单声道）：上行音频注入，将客户端语音写入 `qq_in`。
- `qq_mic`（`remap-source`，基于 `qq_in.monitor`，48 kHz，单声道）：作为 Linux QQ 默认麦克风。

## 快速部署

### 1. 准备 `.env` 文件

在 `Hikaria-Voice-Sidecar/` 目录（与 `docker-compose.voice-poc.yml` 同级）创建 `.env`（权限建议 `chmod 600`，**切勿提交到 Git**）：

```env
# 数据持久化目录（保存独立 NTQQ 登录态）
VOICE_DATA_DIR=./data/voice-ntqq

# 与 Bridge 共享的 Docker 网络名称（需与 icalingua-bridge-oicq 所在网络一致）
BRIDGE_NETWORK_NAME=icalingua-bridge_default

# 共享鉴权密钥（请使用强随机字符串，Bridge config.yaml 需填同一值）
VOICE_SIDECAR_SECRET=<strong-random-secret>

# 首次扫码登录可临时开启 noVNC，登录完成后务必改回 false
ENABLE_NOVNC=true
NOVNC_BIND_IP=127.0.0.1
NOVNC_PORT=6080
VNC_PASSWORD=<random-vnc-password>

# 调试探针（生产环境保持 false）
ENABLE_DEBUG_PROBE=false

# 可选：独立浏览器 HTTPS 诊断测试页（按需开启）
ENABLE_TEST_UI=false
TEST_UI_BIND_IP=<YOUR_LAN_IP>
TEST_UI_PORT=7893
TEST_UI_TLS_SANS=IP:<YOUR_LAN_IP>,IP:127.0.0.1,DNS:localhost

# WebRTC 媒体端口与局域网直连候选 IP
WEBRTC_UDP_MIN=40000
WEBRTC_UDP_MAX=40050
WEBRTC_NAT_1TO1_IPS=<YOUR_LAN_IP>
# 外网 4G/5G 穿透请配置 TURN 服务器（JSON 数组）
# WEBRTC_ICE_SERVERS=[{"urls":["turn:turn.example.com:3478"],"username":"<user>","credential":"<pass>"}]
```

### 2. 启动 Sidecar 并完成首次扫码登录

```bash
docker compose -f docker-compose.voice-poc.yml up -d --build
```

1. 如果 `ENABLE_NOVNC=true`，可通过内网或 SSH 端口转发访问 `http://127.0.0.1:6080/vnc.html?autoconnect=true&resize=scale` 完成扫码登录（也支持调用带 `X-Voice-Secret` 的 `GET http://127.0.0.1:7890/auth/qr` 获取二维码）。
2. 登录成功后，将 `.env` 中的 `ENABLE_NOVNC` 和 `ENABLE_DEBUG_PROBE` 均设为 `false`，然后执行以下命令重建容器：

```bash
docker compose -f docker-compose.voice-poc.yml up -d
```

### 3. 在 Bridge 中启用可选模块

在 `icalingua-bridge-oicq` 的 `config.yaml` 中添加 `voiceSidecar` 配置段（与 Sidecar `.env` 中的 `VOICE_SIDECAR_SECRET` 保持一致）：

```yaml
voiceSidecar:
    enabled: true
    controlUrl: http://hikaria-voice-sidecar:7890
    wsUrl: ws://hikaria-voice-sidecar:7890/control/ws
    secret: '<strong-random-secret>'
    iceServers:
        - urls:
              - stun:stun.miwifi.com:3478
              - stun:stun.l.google.com:19302
        # 如需外网 4G/5G 穿透，取消注释并填入自建 coturn / TURN 信息
        # - urls:
        #       - turn:turn.example.com:3478
        #   username: '<user>'
        #   credential: '<pass>'
```

重启 `icalingua-bridge-oicq` 后，日志出现 `[voice] connected to sidecar control WS` 即表示接入成功。Hikaria 客户端鉴权时会自动识别 `voiceCall` 能力，在私聊与群聊顶栏显示语音入口，并同步展示进行中的群语音状态、成员头像与发言状态；个人退出群语音不会中断其他成员通话，当群语音全部结束时 Bridge 会自动向群聊写入并持久化「语音通话已结束」系统提示消息。

## 网络与 NAT 穿透说明

| 端口 / 协议 | 用途 | 暴露建议 |
| :--- | :--- | :--- |
| `127.0.0.1:7890/tcp` | 控制面 HTTP/WS（供 Bridge 内网或 SSH 隧道调用） | **禁止直接暴露公网** |
| `127.0.0.1:7892/tcp` | 内部 WebRTC 媒体网关 API | 仅容器内回环 |
| `<YOUR_LAN_IP>:7893/tcp` | 可选 HTTPS 诊断测试页（`/test/`） | 仅按需内网开启 |
| `40000-40050/udp` | 固定 WebRTC 媒体 UDP 端口范围 | 局域网直连开放；公网建议配合 TURN |

- **局域网直连**：设置 `WEBRTC_NAT_1TO1_IPS=<YOUR_LAN_IP>`，客户端可直连宿主机 UDP `40000-40050`。
- **外网 / 4G-5G 蜂窝网络**：建议在公网节点部署 `coturn` 等 TURN 服务，并在 Bridge `config.yaml` 与 Sidecar `.env` 的 `iceServers` / `WEBRTC_ICE_SERVERS` 中同时填入 TURN 地址与凭据。

## 诊断与测试命令

```bash
# 查看 PulseAudio 虚拟设备与当前音频流
docker exec hikaria-voice-sidecar /app/scripts/audio-check.sh status

# 验证 qq_in -> qq_mic 内部回环
docker exec hikaria-voice-sidecar /app/scripts/audio-check.sh loopback-test

# 运行控制面状态机与 WebSocket 单测
node --test control-server/stateMachine.test.mjs

# 运行 Go WebRTC + Opus 网关单测（需安装 libopus-dev 与 pkg-config）
cd webrtc-gateway && go test -v ./...
```

若启用了 `ENABLE_TEST_UI=true`，可访问 `https://<YOUR_LAN_IP>:7893/test/`（自签 ECDSA 证书）或通过 SSH 转发 `ssh -L 7890:127.0.0.1:7890 <user>@<host>` 访问 `http://localhost:7890/test/`，输入 `VOICE_SIDECAR_SECRET` 即可进行网页端独立通话与指标诊断（RTT / 抖动 / 丢包 / 码率 / 音量条）。

## 安全提示

- 切勿将 `.env`、包含真实 `secret` 的 `config.yaml`、TLS 私钥或 `data/voice-ntqq` 登录态目录提交至仓库。
- 生产运行期间保持 `ENABLE_NOVNC=false` 与 `ENABLE_DEBUG_PROBE=false`。
