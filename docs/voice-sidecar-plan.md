# Hikaria QQ 语音通话（Linux NTQQ Voice Sidecar）分阶段实施与交接计划

> **文档用途**：本计划用于交接给后续执行的 Agent，按严格的分阶段门禁（Fail-Fast）落地基于外挂 Linux NTQQ 的 QQ 语音通话后端与测试闭环。
>
> **核心铁律**：
> 1. **本计划（Phase 0 ~ Phase 4）严禁修改 `Hikaria-main`（Android / Desktop / `:shared`）任何代码。** 必须先用独立的 WebRTC 测试页打通真实 QQ 语音通话并验收音质、延迟、稳定性后，再另行启动 Phase 5（Hikaria 客户端接入）。
> 2. **严禁破坏现有的 `icalingua-bridge-oicq` 主链路与数据库。** `oicq`（平板协议）继续承担全部消息、群聊、存储与客户端特色功能（闪传、收藏、表情搜索等），语音能力严格作为**独立 Sidecar 容器 + 可选信令模块**存在，可随时关闭或移除。
> 3. **每个阶段结束都必须过 Go / No-Go 验收门禁。** 若前置阶段验证失败（如 Linux NTQQ 音频延迟无法压低、无头环境频繁崩溃、多端互踢等），**立即停止并向用户汇报止损**，不得跳过门禁继续堆代码。

---

## 1. 现状与环境基线

| 项目 | 现状 / 约束 |
| :--- | :--- |
| **Bridge 仓库** | `c:\Users\yunlu\OneDrive\Documents\Hikaria-Bifrost-develop`（`icalingua-bridge-oicq`） |
| **Client 仓库（本阶段只读/不改）** | `c:\Users\yunlu\OneDrive\Documents\Hikaria-main` |
| **当前主协议** | `oicq`（`oicq-icalingua-plus-plus`），使用 **平板（Pad）登录协议** |
| **生产服务器** | `yunluo7@10.10.1.8`（**x86_64 Linux**） |
| **生产部署目录** | `/home/yunluo7/icalingua-bridge`（含 `docker-compose.yml`、`config.yaml`、`data/`、`src/`） |
| **现有容器与端口** | 容器名 `icalingua-bridge-oicq`，镜像 `icalingua-bridge-oicq:local`，端口 `6789:6789` |
| **多端槽位关系** | `oicq` 占 **Pad 槽位**；外挂 Linux NTQQ 占 **Desktop 槽位**；手机官方 QQ 占 **Phone 槽位** —— 三者互不踢号，且 `oicq` 与 Sidecar 同跑在 `10.10.1.8`（同出口 IP，降低异地风控） |

> **注意**：若用户日常在个人电脑上同时登录官方 Windows/macOS/Linux QQ，服务器上的 Linux NTQQ 会与个人电脑上的官方桌面 QQ 互相挤下线；如果桌面端仅使用 Hikaria，则无冲突。

---

## 2. 目标总体架构

```text
                    ┌────────────────────────────────────────┐
                    │  验证期：浏览器 WebRTC 测试页            │
                    │  正式期：Hikaria (Android / Desktop)   │
                    └───────────┬────────────────▲───────────┘
         Socket.IO 信令 (TCP)   │                │  WebRTC 实时音频流 (UDP/Opus)
        (复用 Ed25519 鉴权)     │                │  (独立媒体通道，不走 Socket.IO)
                    ┌───────────▼──────────┐     │
                    │ icalingua-bridge-oicq│     │
                    │  oicqAdapter (不动)   │     │
                    │  + voice 信令转发     │     │
                    └───────────┬──────────┘     │
              Docker 内网 WS    │                │
                    ┌───────────▼────────────────▼───────────┐
                    │   hikaria-voice-sidecar (独立容器)      │
                    │                                        │
                    │  ┌──────────────────────────────────┐  │
                    │  │ WebRTC 媒体网关 (Opus 48kHz Mono) │  │
                    │  └───────▲──────────────────┬───────┘  │
                    │          │ parec (抓对方声)  │ pacat    │
                    │  ┌───────┴──────────────────▼───────┐  │
                    │  │ 容器内 PulseAudio 虚拟声卡总线     │  │
                    │  │  • qq_out (null-sink)            │  │
                    │  │  • qq_in  (null-sink)            │  │
                    │  │  • qq_mic (remap -> qq_in.mon)   │  │
                    │  └───────▲──────────────────┬───────┘  │
                    │          │ 播放对方声音      │ 录音     │
                    │  ┌───────┴──────────────────▼───────┐  │
                    │  │ Linux NTQQ (>= 3.2.9, Xvfb)      │  │
                    │  │  • PULSE_LATENCY_MSEC=30         │  │
                    │  │  • 轻量通话控制 Hook              │  │
                    │  └────────────────┬─────────────────┘  │
                    └───────────────────┼────────────────────┘
                                        │ QQ 私有信令 + NTRTC (UDP)
                                        ▼
                                 对方官方 QQ
```

### 关键架构决策
1. **媒体流绝不走 Socket.IO**：Socket.IO 基于 TCP，弱网下队头阻塞会导致实时语音严重卡顿；控制信令走 Socket.IO，音频媒体必须走标准 **WebRTC（UDP/Opus，外网配 STUN/TURN）**。
2. **容器内私有 PulseAudio**：不依赖宿主机物理声卡，不强依赖宿主机内核 `snd-aloop` 模块；所有虚拟声卡在 Sidecar 容器内部完全自包含。
3. **单路通话模型**：一个 Linux NTQQ 实例同一时刻仅处理一路通话，控制层必须有严格的单路状态机与互斥锁。
4. **Sidecar 零消息职责**：外挂 NTQQ 仅负责登录保活与语音通话，禁止做聊天记录入库、自动已读或消息同步，避免干扰 `oicq`。

---

## 3. 分阶段实施路线与门禁

### Phase 0：宿主机环境与网络基线调研

**目标**：在不修改任何线上服务的前提下，摸清 `10.10.1.8` 的实际资源与网络条件。

**执行清单**：
1. SSH 检查 `10.10.1.8`：
   - 确认 CPU 架构（`uname -m`）、内核版本、可用内存与磁盘空间（Linux NTQQ + Xvfb + PulseAudio + WebRTC 建议预留 ≥ 1.5GB RAM、≥ 3GB 磁盘）。
   - 查看 `/home/yunluo7/icalingua-bridge/docker-compose.yml` 的实际网络名、卷路径与当前容器运行状态。
   - 确认现有 `oicq` 确实以 Pad 协议在线，记录在线状态作为基线。
2. 确认网络可达性：
   - 确认客户端（内网 Wi-Fi 与外网 4G/5G）如何访问 `10.10.1.8`（直连公网 / 反向代理 / WireGuard / Tailscale）。
   - 确认宿主机防火墙是否允许开放一段 WebRTC UDP 端口（如 `40000-40100/udp`）或是否需要额外部署 `coturn`。

**Go / No-Go 门禁**：
- [ ] `10.10.1.8` 为 `x86_64` 且具备足够内存/磁盘运行独立 Electron 容器。
- [ ] 明确测试期与生产期的媒体 UDP 连通方案（局域网直连或 TURN）。

---

### Phase 1：纯底盘 PoC —— Linux NTQQ 容器 + 虚拟声卡双向音频通断验证

**目标**：**不写任何业务集成代码**，先证明 Linux NTQQ 能在 `10.10.1.8` 无头 Docker 里稳定登录、不踢 `oicq`、打通真实手机 QQ 语音通话，且双向音频延迟正常。

**交付物**（建议放在 `Hikaria-Bifrost-develop/icalingua-voice-sidecar/` 独立目录中）：
- `Dockerfile`（基于 `debian:bookworm` 或 `ubuntu:24.04`，x86_64）：
  - 安装官方最新 `linuxqq`（必须 `>= 3.2.9`，内置 NTRTC 语音通话引擎）及其 Electron/GTK/NSS 运行依赖；
  - 安装 `xvfb`、`fluxbox`、`x11vnc`、`novnc`、`websockify`（用于 PoC 阶段扫码与人工操作测试，后续可通过环境变量开关）；
  - 安装 `pulseaudio`、`pulseaudio-utils`（`pactl`、`parec`、`paplay`）、`ffmpeg` / `sox`（用于生成/验证测试音频）。
- `scripts/start-audio.sh`：在容器内启动独立 `pulseaudio` 并创建隔离的虚拟声卡拓扑：
  ```bash
  # 1. QQ 扬声器输出目标（WebRTC/测试脚本从 qq_out.monitor 录音）
  pactl load-module module-null-sink sink_name=qq_out sink_properties=device.description=QQ_Speaker
  # 2. QQ 麦克风注入缓冲（WebRTC/测试脚本往 qq_in 播放音频）
  pactl load-module module-null-sink sink_name=qq_in sink_properties=device.description=QQ_Mic_Sink
  # 3. 将 qq_in.monitor 映射为真实录音源供 Linux QQ 选择
  pactl load-module module-remap-source master=qq_in.monitor source_name=qq_mic source_properties=device.description=QQ_Virtual_Mic
  pactl set-default-sink qq_out
  pactl set-default-source qq_mic
  ```
- `scripts/start-qq.sh`：
  - 启动 `Xvfb :99 -screen 0 1280x800x24`；
  - 关键环境变量：
    ```bash
    export DISPLAY=:99
    export PULSE_LATENCY_MSEC=30
    ```
  - 启动 Linux QQ（持久化数据目录挂载到 `/home/yunluo7/icalingua-bridge/data/voice-ntqq`）。
- 独立测试用 `docker-compose.voice-poc.yml`（不改动现有生产 `docker-compose.yml`）。

**已知高危坑与预案**：
1. **Linux QQ 2 秒录音高延迟 Bug**：Linux QQ 底层 `libAVSDKPlugin.so`（TRAE 音频引擎）调用 PulseAudio 录音时若不限制缓冲，容易攒满 2 秒才发包（对方听起来延迟 3~5 秒）。
   - **主方案**：设置 `PULSE_LATENCY_MSEC=30`。
   - **备用方案**：如果实测仅设环境变量延迟仍 `> 1.5s`，参考社区 `linuxqq-wayland-fix` 思路编写极简 `LD_PRELOAD` 拦截 `pa_stream_connect_record`，强制将 `pa_buffer_attr.fragsize` 设为 20~30ms（48kHz/s16le/mono 约 1920~2880 字节）。
2. **Electron 沙箱与共享内存**：Docker 容器需配 `shm_size: '1gb'` 与 `--no-sandbox`（或合理权限），避免 Chromium 渲染进程崩溃。
3. **QQ 内部音频设备选择**：启动后通过 `pactl list sink-inputs` / `pactl list source-outputs` 确认 QQ 的音频流确实绑定在 `qq_out` 和 `qq_mic`，无误绑定到回环源造成啸叫。

**Go / No-Go 门禁（必须全部通过，任一失败立即汇报止损）**：
- [ ] 通过 `noVNC` 扫码登录与 `oicq` 相同的 QQ 号，持续观察 **≥ 10 分钟**，现有 `oicq`（平板协议）保持在线、**未被踢掉**、常规消息收发不受影响。
- [ ] 容器内 Linux QQ 主动向测试手机 QQ 发起语音通话成功接通；反向由手机 QQ 呼入容器也成功接通。
- [ ] **下行抓音验证**：手机 QQ 讲话时，容器内执行 `parec -d qq_out.monitor --format=s16le --rate=48000 --channels=1` 录得 WAV 文件，下载试听清晰无破音、无明显卡顿。
- [ ] **上行注音验证**：容器内执行 `paplay -d qq_in test_voice.wav`，手机 QQ 端在 **≤ 1.0 秒**内清晰听到完整音频，且**无明显 3~5 秒高延迟、无自激回声**。
- [ ] 连续完成 3 次“呼叫 → 接通 → 挂断”，容器无崩溃、无音频节点残留。

---

### Phase 2：NTQQ 通话控制面自动化（脱离 noVNC 人工点击）

**目标**：将“拨打、检测来电、接听、拒绝、挂断、静音、登录二维码/在线态查询”封装为程序化控制接口，不再需要人工在 `noVNC` 上点界面。

**技术调研与实现路径**：
1. **调研目标版本 Linux NTQQ 的通话控制接口**：
   - 在 Phase 1 验证通过的 Linux QQ 镜像版本上固定版本号（**锁定安装包版本**，避免镜像重建时自动拉新版破坏 Hook）。
   - 检查 NTQQ Electron 入口与 `app_launcher` / preload / 渲染进程 / `nt_qq` AV 相关 IPC 通道（可参考开源社区 `koishi-plugin-rtc-bridge` 的 NTQQ 通话 Hook 思路）。
   - 优先使用 **进程内 IPC / JS Hook**（稳定性远高于图像识别/模拟点击）；仅在个别非关键操作确实无公开 IPC 时评估轻量兜底，且必须在文档中明确标注风险。
2. **实现 Sidecar 内部控制服务（Node.js / TypeScript）**：
   - 仅监听容器内网（如 `0.0.0.0:7890`，**不映射到宿主机公网**），使用共享 Secret Header 鉴权。
   - 明确**单路通话状态机**：
     ```text
     idle -> dialing -> connecting -> active -> ended -> idle
     idle -> ringing -> connecting -> active -> ended -> idle
     ```
   - 提供标准 HTTP/WS 控制契约：
     - **Requests**：
       - `GET /health`：返回 `{ ok, ntqqLoggedIn, selfUin, callState, activeCall }`
       - `GET /auth/qr`：未登录时返回当前登录二维码（Base64 PNG 或文本），便于远程续期登录
       - `POST /call/dial`：`{ peerUin: number, mode: 'audio' }` -> `{ ok, callId?, error? }`
       - `POST /call/accept`：`{ callId: string }` -> `{ ok, error? }`
       - `POST /call/reject`：`{ callId: string }` -> `{ ok, error? }`
       - `POST /call/hangup`：`{ callId?: string }` -> `{ ok, error? }`
       - `POST /call/mute`：`{ muted: boolean }` -> `{ ok, muted }`
     - **WebSocket Events**（`/control/ws`）：
       - `auth:state`：`{ loggedIn: boolean, uin?: number, qrBase64?: string }`
       - `call:incoming`：`{ callId: string, peerUin: number, peerName?: string, timestamp: number }`
       - `call:state`：`{ callId: string, peerUin: number, state: 'idle' | 'dialing' | 'ringing' | 'connecting' | 'active' | 'ended', reason?: string }`
3. **防御性边界处理**：
   - 通话中收到第二路来电：不破坏当前通话，上报状态或按策略拒接。
   - 拨出超时（如 60 秒无人接听）或 NTQQ 通话窗口异常关闭：自动触发兜底清理，确保状态机回到 `idle`。
   - **静音实现**：可优先在 Sidecar 上行注入管道置零（静音帧）实现，零依赖 NTQQ UI，同时视情况同步 NTQQ 静音状态。

**Go / No-Go 门禁**：
- [ ] 关闭 `noVNC` 后，纯靠 `curl` + `wscat` 完成以下 5 个场景且全部成功：
  1. 主动 `dial` 手机 QQ → 手机接听 → API 收到 `active` → 调 `hangup` 挂断 → 回到 `idle`。
  2. 主动 `dial` → 手机未接时服务端主动 `hangup` 取消呼叫 → 手机停止振铃，状态回 `idle`。
  3. 手机 QQ 呼入 → API 在 2 秒内收到 `call:incoming`（含正确 `peerUin`）→ 调 `accept` 接听 → 手机端挂断 → API 收到 `ended` 并回 `idle`。
  4. 手机 QQ 呼入 → 调 `reject` 拒接 → 手机端收到拒接提示，状态回 `idle`。
  5. 通话中切换 `mute: true/false` 生效，对方听不到/恢复听到声音。
- [ ] 连续自动化循环 5 轮，无进程残留、无状态机死锁。

---

### Phase 3：WebRTC 实时音频网关 + 独立浏览器测试页（端到端真人通话验收）

**目标**：打通 **`手机/电脑浏览器 ⇄ WebRTC ⇄ Sidecar 虚拟声卡 ⇄ Linux NTQQ ⇄ 对方官方 QQ`** 全链路，用真实双人对话验证音质、延迟、回声消除与外网穿透能力。**本阶段是决定是否继续投入 Hikaria 开发的核心验真关口。**

**技术选型与实现**：
1. **WebRTC 媒体网关**（运行在 `hikaria-voice-sidecar` 容器内，或同容器子进程）：
   - **推荐实现**：Go（`pion/webrtc` + Opus 编解码）或 Node（`werift` / `mediasoup` + Opus）。若希望零 C++ 原生编译坑且高稳定低抖动，优先推荐 **Go `pion/webrtc`**（单一静态二进制，极易打包进容器）。
   - **音频规格统一**：
     - 采样率：`48000 Hz`，声道：`1`（Mono），格式：`s16le`，帧长：`20 ms`（960 samples = 1920 bytes/frame）；
     - 编码：`Opus`，开启 FEC（前向纠错）与 DTX/合理码率（24~32 kbps 语音足够清晰）。
   - **双向音频管道**：
     - **QQ → 客户端**：持续读取 `qq_out.monitor`（`parec --latency-msec=20`）→ 按 20ms 切帧 → Opus 编码 → 写入 WebRTC `AudioTrack`。
     - **客户端 → QQ**：从 WebRTC 远端 `AudioTrack` 读取 RTP/Opus 包 → 解码为 48kHz/Mono/s16le PCM → 写入 `qq_in`（`pacat --latency-msec=20`）。
     - **严防缓冲堆积**：WebRTC 仅在通话进入 `dialing`/`connecting`/`active` 时启动音频管道，挂断立即关闭并排空缓冲，防止上次残余声音或长期积累延迟。
   - **ICE / NAT 穿透**：
     - 支持可配置的 `iceServers`（STUN + 可选自建 `coturn` TURN 服务器），以及固定的 UDP 端口范围（如 `40000-40050/udp`）方便在 `10.10.1.8` 映射。
2. **独立 WebRTC 测试页（`voice-test-ui`）**：
   - 一个极简的单页 HTML/JS（通过 HTTPS 或 localhost 访问，因为浏览器 `getUserMedia` 要求安全上下文），带简单 Token 校验：
     - 展示当前登录状态与二维码（如需扫码）；
     - 展示状态机与实时 WebRTC 指标（ICE 连接状态、RTT、丢包率、上下行实时音量条）；
     - 操作按钮：输入 `peerUin` 拨打、来电提示音 + 接听/拒接、静音、挂断；
     - 浏览器麦克风采集强制开启：`{ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1, sampleRate: 48000 } }`。

**Go / No-Go 终极验真门禁（不达标则停止，绝不进入 Phase 4 / 5！）**：
- [ ] **局域网真人双人实测（≥ 5 分钟）**：电脑浏览器或手机浏览器 ↔ 另一台手机官方 QQ 自然对话。
- [ ] **外网 / 4G-5G 实测**：手机断开 Wi-Fi 走蜂窝网打开 HTTPS 测试页，通过 STUN/TURN 正常建立音频通话。
- [ ] **音质与延迟指标**：
  - 端到端单向延迟体感 **≤ 500ms**（允许自然打断与对话，无明显 2~3 秒长滞后）；
  - 双方均**无明显持续回声 / 啸叫 / 爆音 / 机械音**；
  - 静音按钮、双端任意一方挂断均可靠生效。
- [ ] **24 小时静置复测**：容器不重启静置 24 小时后，直接发起通话和接收来电仍一次成功，确认 NTQQ 保活正常、PulseAudio 管道无休眠卡死、无内存持续泄漏。

> **检查点**：Phase 3 验收完成后，**必须请用户亲自用手机测试一通电话并确认体验满意**，再进入 Phase 4！

---

### Phase 4：接入 `Hikaria-Bifrost`（`icalingua-bridge-oicq`）统一信令通道（仍不改 Hikaria）

**目标**：在 Phase 3 确认语音体验达标后，将 Sidecar 信令接入现有的 `icalingua-bridge-oicq`，统一复用现有的 Socket.IO + Ed25519 鉴权，并冻结给 Hikaria 使用的协议契约。

**改动范围（严格限定在 `Hikaria-Bifrost-develop` 内）**：
1. **配置扩展**（[icalingua-bridge-oicq/providers/configManager.ts](file:///c:/Users/yunlu/OneDrive/Documents/Hikaria-Bifrost-develop/icalingua-bridge-oicq/providers/configManager.ts)）：
   - 增加可选 `voiceSidecar` 配置（默认 `enabled: false`，完全向后兼容）：
     ```yaml
     voiceSidecar:
       enabled: false
       controlUrl: http://hikaria-voice-sidecar:7890
       wsUrl: ws://hikaria-voice-sidecar:7890/control/ws
       secret: "change-me"
       iceServers:
         - urls: "stun:stun.l.google.com:19302"
         # 如需外网 TURN，在此追加 urls / username / credential
     ```
2. **新增类型契约**（`packages/types/VoiceCall.d.ts`）：
   - 定义统一的 `VoiceCallState`、`VoiceStatusPayload`、`VoiceIncomingPayload`、`VoiceDialRequest`、`VoiceSignalPayload`、`VoiceIceServerConfig`。
3. **新增 Bridge 侧模块（不动 `oicqAdapter.ts`）**：
   - `icalingua-bridge-oicq/clients/VoiceSidecarClient.ts`：
     - 维护与 Sidecar 的断线重连 WS 与 HTTP 调用；
     - 维护 `activeCallOwnerSocketId`（**多客户端仲裁**：同时连接多个 Hikaria 客户端时，来电广播给所有客户端；谁先 `voice:accept` 谁接管媒体流并广播通知其他端停振；若接管端断连超过 15 秒未恢复，自动挂断防止幽灵通话）。
   - `icalingua-bridge-oicq/handlers/registerVoiceHandlers.ts`（由 [registerSocketHandlers.ts](file:///c:/Users/yunlu/OneDrive/Documents/Hikaria-Bifrost-develop/icalingua-bridge-oicq/handlers/registerSocketHandlers.ts) 注册）：
     - Client → Bridge（全部支持 ack 回调返回 `{ ok, error?, ... }`）：
       - `voice:getStatus`
       - `voice:getIceServers`
       - `voice:getLoginQr`（仅当 Sidecar 未登录时返回二维码供客户端扫码）
       - `voice:dial` (`{ peerUin, mode: 'audio' }`)
       - `voice:accept` (`{ callId }`)
       - `voice:reject` (`{ callId }`)
       - `voice:hangup` (`{ callId? }`)
       - `voice:setMute` (`{ muted }`)
       - `voice:webrtcSignal` (`{ callId, type: 'offer' | 'answer' | 'ice', sdp?, candidate? }`)
     - Bridge → Client：
       - `voice:status`
       - `voice:incoming`
       - `voice:stateChanged`
       - `voice:webrtcSignal`
4. **测试与验证**：
   - 为 `VoiceSidecarClient` 和多端仲裁逻辑补全 `node --test` 单元测试；
   - 把 Phase 3 的浏览器测试页改为通过 **Bridge Socket.IO（带 Ed25519 鉴权）** 发起与接听通话，跑通完整闭环；
   - 更新 `10.10.1.8` 的 `docker-compose.yml` 将 `hikaria-voice-sidecar` 纳入同一 Docker 网络并验证健康检查。

**Go / No-Go 门禁**：
- [ ] `voiceSidecar.enabled: false` 时，Bridge 启动与所有原有 `oicq` 功能零回归。
- [ ] `cd icalingua-bridge-oicq && pnpm build`、`pnpm prettier -c .` 及新增单元测试全部通过。
- [ ] 浏览器测试页通过 Bridge Socket.IO（含 Ed25519 签名）完成拨出、来电接听、多窗口抢答仲裁、异常断连自动挂断全流程验证。

---

### Phase 5（延后，不在本次执行范围内）：接入 `Hikaria`（Android + Desktop）

> **仅当 Phase 0 ~ Phase 4 全部验收通过并经用户确认后，再开启新任务实施本阶段。**

大致拆分（供后续参考，本阶段请勿提前写代码）：
1. **`:shared`**：按 Phase 4 冻结的 `voice:*` 事件契约实现 `VoiceCallState` 状态机与 Bridge 信令收发。
2. **`:androidApp`**：接入 WebRTC Android 库（如 `stream-webrtc-android`）、前台通话 Service、`AudioManager.MODE_IN_COMMUNICATION` 硬件回声消除与音频路由（听筒/扬声器/蓝牙）、来电通知与通话界面。
3. **`:desktopApp`**：接入 JVM WebRTC 库（如 `webrtc-java`）、系统麦克风/扬声器枚举切换、来电弹窗与通话控制栏。

---

## 4. 给下一个 Agent 的执行纪律

1. **严格按阶段顺序执行**：先做 **Phase 0 + Phase 1**，把 Phase 1 的容器跑起来并让用户扫码实测通过后，再进入 Phase 2；以此类推。
2. **保护生产环境**：
   - 操作 `10.10.1.8` 时，**严禁覆盖或删除** `/home/yunluo7/icalingua-bridge/config.yaml` 和 `/home/yunluo7/icalingua-bridge/data/` 中已有数据；
   - Phase 1 ~ Phase 3 使用独立的 `docker-compose.voice-poc.yml` 与独立数据目录 `/home/yunluo7/icalingua-bridge/data/voice-ntqq`，不重启正在运行的 `icalingua-bridge-oicq`。
3. **信息与安全 hygiene**：
   - 严禁将任何 QQ 账号密码、登录态文件、Cookie、Ed25519 私钥或二维码写入 Git 仓库；
   - 若调试期间临时开启 `noVNC` 或测试页，务必仅绑定内网地址或加认证，验收后及时关闭 `noVNC` 暴露。
4. **代码规范**：
   - `Hikaria-Bifrost-develop` 遵守根级 `.prettierrc.js`（120 行宽、4 空格、无分号、单引号、尾逗号），严禁提交 `build/` 或 `dist/`；
   - 全仓库代码与注释中保持中性功能命名，不出现无关第三方参考客户端名称。
5. **汇报方式**：
   - 每个 Phase 完成后，输出一份简短的验收报告（对照该阶段的 Go/No-Go 勾选表，附上实测延迟、日志结论与遇到的问题），等用户确认后再进入下一阶段。
