# Hikaria-Bifröst Bridge（`icalingua-bridge-oicq`）

基于 [Icalingua-plus-plus](https://github.com/Icalingua-plus-plus/Icalingua-plus-plus)（基线 `c1e09d44`）的 **Hikaria-Bifröst** 定制 Bridge 服务，用于连接 **Hikaria**（Android / Desktop）及兼容 Icalingua Socket.IO 协议的客户端与 QQ 上游协议（内置 `oicq`、可选 `milky` / `onebot`，以及用于 `llbot-plugin` 的 `llbotNtAdapter`）。

相比上游，本服务新增了服务端能力协商、服务端 AI 运行时与跨端同步、多关键词聚类检索、持久化定时消息、`clientMsgId` 发送幂等去重与 QSign 调度、表情回应成员查询、表情包与草稿跨设备同步、按日消息日历索引、群管理/精华/荣誉/好友/个人资料接口、SHA-256 秒传缓存与 QQNT 视频/群文件 Highway 上传、PCM WAV 直通 SILK 编码、通知模式同步以及可选的 **Hikaria-Voice**（私聊 + 群语音）实时通话模块。完整差异与开源署名清单见根目录 [../README.md](../README.md) 与 [../NOTICE](../NOTICE)。

> [!CAUTION]
> **警告**：若需在公网或不可信网络中连接 Bridge，**请务必使用 HTTPS 反向代理**（否则聊天记录、凭据等流量将以明文传输）。  
> Ed25519 公私钥仅用于客户端身份认证，**不提供传输层加密**。

## 部署方法

### 源码安装与运行

1. 服务器需安装 `pnpm`（`10.x`）和 `ffmpeg`；默认使用内置 SQLite（零外部依赖），也可按需自备 MongoDB / MySQL / MariaDB / PostgreSQL / Redis。
2. 在**仓库根目录**安装依赖：

    ```bash
    pnpm install
    ```

3. 进入 `icalingua-bridge-oicq/` 目录并构建（Linux、macOS、Windows 统一入口，使用 esbuild 打包；旧的 `pnpm compile` / `pnpm compile:win` 已弃用）：

    ```bash
    cd icalingua-bridge-oicq
    pnpm build
    ```

4. 生成一组专属 Ed25519 密钥对，保存输出的 `pubKey`（填入服务端 `config.yaml`）与 `privateKey`（填入客户端）：

    ```bash
    pnpm keygen
    # 或无需安装依赖直接运行：
    node keygen.mjs
    ```

    > **安全提示**：请勿在公网使用仓库示例自带的默认测试公钥  
    > `207a067892821e25d770f1fba0c47c11ff4b813e54162ece9eb839e076231ab6`  
    > （对应公开测试私钥 `0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef`）。

5. 编辑 `config.yaml`（完整字段见下方 [config.yaml 配置参考](#configyaml-配置参考)）：

    ```yaml
    host: 0.0.0.0 # 若有本机反向代理，建议改为 127.0.0.1
    port: 6789
    pubKey: '<上一步生成的 Ed25519 公钥>'
    custom: false
    ```

6. 启动服务（可用 `-c` 指定配置文件路径）：

    ```bash
    node build -c ./config.yaml
    # 或：
    pnpm start
    ```

    反向代理示例见同目录下的 [nginx.example.conf](./nginx.example.conf)。

### Docker 部署（从本仓库构建）

> [!IMPORTANT]
> 仓库内的 `docker-compose.yml` 默认使用本地构建的镜像标签 `hikaria-bifrost:local`（也可取消其中 `build: ..` 注释直接构建），避免误拉取未包含 Hikaria-Bifröst 定制功能的上游镜像。

1. 在**仓库根目录**构建镜像：

    ```bash
    docker build -t hikaria-bifrost:local .
    ```

2. 准备部署目录，复制本目录下的 `docker-compose.yml` 和 `config.yaml`：

    - 可按需调整 `docker-compose.yml` 中的容器名、映射端口与网络。
    - 生成 Ed25519 密钥对并写入 `config.yaml`：

        ```bash
        docker run --rm hikaria-bifrost:local node build/keygen.mjs
        ```

3. 启动容器：

    ```bash
    docker compose up -d
    ```

4. 验证健康检查：

    ```bash
    docker exec icalingua-bridge-oicq curl -fsS http://127.0.0.1:6789/ping
    ```

    返回 `{"code":"200","status":"success","data":"pong"}` 即表示服务就绪。

#### Docker 数据挂载说明

| 容器路径 | 宿主机默认挂载 | 用途 |
| --- | --- | --- |
| `/app/config.yaml` | `./config.yaml` | Bridge 主配置文件（bind mount） |
| `/app/data` | `./data/config` | 账号配置 `<port>.json`、SQLite 数据库、表情包/草稿同步默认目录 |
| `/app/build/data/` | `./data/icalingua-bridge-oicq` | 运行时数据与语音录音目录（`records`） |

> 若需使用 MongoDB、MySQL、PostgreSQL 或 Redis，请在客户端首次登录配置中选择对应后端，并自行提供容器可达的数据库地址。

## `config.yaml` 配置参考

以下配置项与 [`providers/configManager.ts`](./providers/configManager.ts) 保持严格一致：

| 配置项 | 类型 | 默认值 / 说明 |
| --- | --- | --- |
| `host` | `string` | `0.0.0.0`（监听地址；配合本地反代可改为 `127.0.0.1`） |
| `port` | `number` | `6789`（HTTP 与 Socket.IO 监听端口） |
| `unix` | `string?` | 可选；若设置则改为监听 Unix Socket 路径 |
| `pubKey` | `string` | **必填**；Ed25519 公钥（留空或无效将拒绝所有鉴权请求） |
| `custom` | `boolean` | `false`（是否启用自定义插件） |
| `onebot` | `string?` | 可选；OneBot v11 WebSocket 服务端地址（`ws://` 或 `wss://`） |
| `milky` | `string \| { url, accessToken? }?` | 可选；Milky HTTP API 基地址（优先级高于 `onebot`） |
| `fetchHistoryMinDate` | `string?` | 可选；限制历史消息同步的最早日期 |
| `tempDir` | `string?` | 可选；分片上传临时目录（默认 `<os.tmpdir()>/icalingua-uploads`） |
| `uploadCacheMaxBytes` | `number?` | 可选；已完成上传秒传缓存字节上限（默认 `536870912`，即 512 MiB） |
| `uploadCacheTtlMs` | `number?` | 可选；秒传缓存过期时间（默认 `86400000` ms，即 24 小时） |
| `stickerSyncDir` | `string?` | 可选；跨设备表情包同步目录（默认 `data/stickers`） |
| `draftSyncFile` | `string?` | 可选；跨设备草稿同步文件路径（默认 `data/drafts.json`） |
| `scheduledMessagesFile` | `string?` | 可选；定时消息持久化文件路径（默认 `data/scheduled_messages.json`） |
| `scheduledMediaDir` | `string?` | 可选；定时消息附件持久化目录（默认 `data/scheduled_media`） |
| `aiAssistantSyncFile` | `string?` | 可选；AI 助手跨端同步持久化文件路径（默认 `data/ai_assistant.json`） |
| `aiConfigFile` | `string?` | 可选；服务端 BYOK AI 模型配置文件路径（默认 `data/ai_config.json`，权限 `0600`） |
| `autoSyncNotificationSettings` | `boolean?` | `false`（是否在上线时自动全量同步已有会话的 QQ 通知设置，避免覆盖本地自定义配置；新群聊/私聊首次出现时始终会即时获取 QQ 免打扰设置） |
| `voiceSidecar` | `object?` | 可选；**Hikaria-Voice** Sidecar 接入配置（详见下方章节） |

`voiceSidecar` 子字段（对应 [`packages/types/VoiceCall.d.ts`](../packages/types/VoiceCall.d.ts)）：

- `enabled`: `boolean`（默认关闭；设 `true` 后向客户端下发 `voiceCall: true` 能力）
- `controlUrl`: `string`（Sidecar HTTP 控制地址，如 `http://hikaria-voice-sidecar:7890`）
- `wsUrl`: `string`（Sidecar 控制面 WS 地址，如 `ws://hikaria-voice-sidecar:7890/control/ws`）
- `secret`: `string`（与 Sidecar `.env` 的 `VOICE_SIDECAR_SECRET` 一致）
- `iceServers`: `Array<{ urls, username?, credential? }>?`（可选；客户端 WebRTC STUN/TURN 列表，未配置时从 Sidecar 透传）
- `ownerDisconnectHangupMs`: `number?`（可选；通话持有客户端异常断连后的自动挂断/退群宽限时间，默认 `15000` ms）

## 可选的第三方协议适配器（OneBot / Milky）

单个 Bridge 实例只能使用一种上游协议：

| Bridge 配置 | 实际使用的适配器 |
| --- | --- |
| 未配置 `milky` 与 `onebot` | 内置 `oicq`（默认，功能最完整） |
| 配置了 `onebot` | OneBot v11 |
| 配置了 `milky` | Milky（优先级高于 `onebot`） |

> 若无与机器人框架共存的需求，建议优先使用内置 `oicq`。第三方协议模式下，通知同步、部分群管理/资料/历史行为取决于上游机器人实现（客户端会通过 `disabledFeatures` 与 `syncNotificationSettings` 能力标志自动适配）。

### OneBot 配置

`onebot` 仅支持字符串形式的 WebSocket URL（不支持对象写法）。若上游需查询参数鉴权，请按对方规范拼接到 URL：

```yaml
onebot: 'ws://127.0.0.1:3001/?access_token=replace-with-your-token'
```

### Milky 配置

支持对象写法（推荐）或无 token 的短字符串写法：

```yaml
milky:
    url: 'http://127.0.0.1:8080'
    accessToken: 'replace-with-your-token'
```

若服务端挂载在子路径（例如 `http://127.0.0.1:8080/milky`），Bridge 会自动连接 `<url>/event` 事件流。Docker 部署时容器内的 `127.0.0.1` 指向容器自身，请改用 Docker 同网服务名或宿主机可达地址。

## 可选模块：Hikaria-Voice 实时语音通话

**Hikaria-Voice** 默认关闭，不影响原有消息中继。启用后支持 **1v1 私聊实时语音** 与 **群语音通话**（含全群进行中语音状态同步、个人退出不中断他人通话、成员头像同步、群语音结束自动广播并持久化「语音通话已结束」系统消息）。

1. 按 [../Hikaria-Voice-Sidecar/README.md](../Hikaria-Voice-Sidecar/README.md) 部署 Sidecar 并完成扫码登录（与 Bridge 置于同一 Docker 网络）。
2. 在 `config.yaml` 中加入 `voiceSidecar` 配置段（`enabled: true`）并重启 Bridge。
3. 确认日志出现 `[voice] connected to sidecar control WS`。

## 客户端连接方法

### Hikaria 客户端（Android / Desktop）

1. 在登录或服务器设置中填入 Bridge 地址（例如 `https://bridge.example.com` 或内网 `http://<lan-ip>:6789`）及与服务端 `pubKey` 配对的 Ed25519 `privateKey`。
2. 首次连接按界面提示完成存储后端与 QQ 账号登录配置。
3. 鉴权成功后，客户端会自动读取服务端 `authSucceed` 下发的能力标志（如 `stickerSync`、`draftSync`、`messageCalendar`、`nativeVideoSend`、`voiceCall` 等）。

### 兼容 Icalingua++ 客户端

在客户端未运行状态下编辑其 `config.yaml`（Linux：`~/.config/icalingua/config.yaml`，Windows：`%AppData%\icalingua\config.yaml`）：

```yaml
adapter: socketIo
server: http://127.0.0.1:6789 # 公网请务必使用 https://
privateKey: '<对应的 Ed25519 私钥>'
```

## 内置 HTTP 端点与握手安全

| 方法 / 路径 | 说明 |
| --- | --- |
| `GET /ping` | 健康检查，返回 `{"code":"200","status":"success","data":"pong"}` |
| `POST /api/:token/sendMessage` | 基于临时令牌的消息发送接口（JSON 上限 `100mb`，支持 `clientMsgId` 幂等去重） |
| `POST /api/:token/scheduledMessages` | 基于临时令牌创建持久化定时消息（JSON 上限 `100mb`） |
| `GET / PUT /api/sticker-sync/file` | 表情包同步文件读写（需 `X-Sticker-Token` 请求头，PUT 上限 `16mb`） |
| `GET /file-manager` | 群文件管理器静态资源入口 |
| `GET /records` | 语音文件静态访问路径 |

**登录握手细节**：客户端建立 Socket.IO 连接后，服务端下发 `requireAuth`（由当前时间戳与 16 字节随机熵生成的 MD5 challenge 以及 `version` / `protocolVersion`）；客户端需在 30 秒内用 Ed25519 私钥签名回传 `auth`，验证通过后加入 `authed` 房间并接收 `authSucceed` 能力对象。注意签名仅作身份认证，**公网部署必须使用 HTTPS 反向代理**。

## 测试与开发命令

在 `icalingua-bridge-oicq/` 目录下：

```bash
# 开发模式启动
pnpm dev

# 构建（esbuild）
pnpm build

# 运行单元测试示例（Node 原生 node --test）
node --test -r ts-node/register/transpile-only clients/VoiceSidecarClient.test.ts
node --test -r ts-node/register/transpile-only utils/uploadFileManager.test.ts
node --test -r ts-node/register/transpile-only utils/historySync.test.ts
node --test tests/draftSyncManager.test.cjs tests/stickerSyncManager.test.cjs
```
