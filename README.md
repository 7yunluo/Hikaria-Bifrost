# Hikaria-Bifröst

**Hikaria-Bifröst** 是基于 [Icalingua-plus-plus](https://github.com/Icalingua-plus-plus/Icalingua-plus-plus)（上游基线 `c1e09d44`）演进的独立 Bridge 中继仓库，面向 **Hikaria**（Android / Desktop）及兼容 Icalingua Socket.IO 协议的客户端，提供消息中继、服务端 AI 运行时、跨端同步、嵌入式 LLBot 插件与可选实时语音通话能力。

> **Bifröst**（彩虹桥）取自北欧神话中连接阿斯加德与米德加德的桥梁。  
> 本仓库已移除上游桌面客户端（`icalingua/`）及相关打包/设计资源，仅保留 Bridge 协议、存储层、插件与语音 Sidecar。为兼容既有部署路径、`llbot-plugin` 及 Docker 挂载，内部目录名 `icalingua-bridge-oicq/` 与内部包名 `@icalingua/types`、`@icalingua/storage-providers` 以及外部依赖 `oicq-icalingua-plus-plus` 暂保持不变。

## 独有与定制功能（相比上游 `c1e09d44`）

完整 `config.yaml` 参数表、HTTP 端点、Ed25519 鉴权与第三方适配器接入方式见 [icalingua-bridge-oicq/README.md](icalingua-bridge-oicq/README.md)。

- **服务端能力协商与身份上报**
  - `authSucceed` 下发完整能力标志：`searchCursor`、`multiKeywordSearch`、`historyCursor`、`stickerSync`、`draftSync`、`scheduledMessages`、`aiAssistantSync`、`aiRuntime`、`notifyMode`、`historySyncProgress`、`syncNotificationSettings`、`nativeVideoSend`、`uploadCache`、`accountConfig`、`messageCalendar`、`messageReactionUsers`、`sendMessageDedup`、`qrRefresh`、`voiceCall` 以及 `disabledFeatures`。
  - 握手 `requireAuth` 上报服务端身份为 **`Hikaria-Bifrost`**（支持嵌入式运行注入）。
- **服务端 AI 运行时、BYOK 多模型与跨端同步**
  - 新增 [`aiAssistantRuntime.ts`](icalingua-bridge-oicq/utils/aiAssistantRuntime.ts)、[`aiLlmClient.ts`](icalingua-bridge-oicq/utils/aiLlmClient.ts)、[`aiDataAccess.ts`](icalingua-bridge-oicq/utils/aiDataAccess.ts)、[`aiConfigManager.ts`](icalingua-bridge-oicq/utils/aiConfigManager.ts) 与 [`aiAssistantSyncManager.ts`](icalingua-bridge-oicq/utils/aiAssistantSyncManager.ts)。
  - 支持 `openai_compatible`、`anthropic`、`gemini` 三种 API 格式与多模型配置槽位（`chat` / `summary` / `search` / `briefing`），配置以 `0600` 权限持久化（默认 `data/ai_config.json`）。
  - 提供完整 Socket.IO 控制接口：模型配置管理（`aiConfigGet` / `Save` / `Test` / `FetchModels` + `aiConfigUpdated`）、助手运行与排队插话（`aiAssistantRuntimeGetState` / `Send` / `Regenerate` / `Stop` / `QueueAction`）、24×7 定时简报调度（`aiAssistantTriggerBriefing` 及任务增删改查/抢占/完成）、群聊总结（`aiSummaryGetStates` / `Start` / `Stop`）、AI 全局检索（`aiSearchRun` / `Stop`）及多端助手档案/消息同步（`aiAssistantGetSnapshot` / `UpsertProfile` / `UpsertMessage` / `DeleteMessages` + `aiAssistantUpdated`）。
- **LuckyLilliaBot 内嵌插件（[`llbot-plugin/`](llbot-plugin/)）与 NTQQ 直连适配器**
  - 由 `@clansty/lucky-lillia-plugin-hikaria-bifrost` 将 Bridge 内嵌为 LLBot 插件，含 WebUI 配置面板与零原生依赖构建脚本（Node 22.15+ 内置 `node:sqlite` + FTS5 与纯 JS `pg`）。
  - [`llbotNtAdapter.ts`](icalingua-bridge-oicq/adapters/llbotNtAdapter.ts) 直连 NTQQ 协议，绕过 OneBot `shortId` 碰撞与 Milky spec 限制；消息 `_id` 与 Milky PostgreSQL 字节级兼容。
  - 支持 **QQ 闪传 v2** 查询/下载/客户端直传与原生卡片发送、创建并发送**合并转发**（`makeForward`）、出站 JSON Ark/骰子/猜拳/表情文本混排、**收到语音自动异步转文字**（`translatePtt2Text`、`autoTranscribeVoice`，按消息加锁避免与 SILK 解码/撤回竞态）、以及插件热重载时保留客户端自动重连。
- **Hikaria-Voice 可选实时语音通话模块（私聊 + 群语音）**
  - 独立 [`Hikaria-Voice-Sidecar/`](Hikaria-Voice-Sidecar/) 容器（Linux NTQQ + 隔离 PulseAudio 虚拟声卡 + 进程内零自动已读 Hook + Go `pion/webrtc` / `libopus` 媒体网关），默认关闭（`voiceSidecar.enabled: false`）。
  - 支持 **1v1 私聊通话**（多端振铃、抢答仲裁、15 秒断连自动挂断兜底）、**群语音通话**（被动感知全群进行中状态、个人退出不中断他人、成员头像与发言状态同步、结束后自动广播并持久化「语音通话已结束」系统消息）。
  - 支持单端口 UDP/TCP Mux 与外网候选地址克隆、远程重新登录扫码与下线弹窗自动关闭。
- **多关键词聚类检索（`searchMessagesMulti`）**
  - 新增 [`multiKeywordSearch.ts`](icalingua-bridge-oicq/utils/multiKeywordSearch.ts)，支持多关键词并发检索、时间窗口聚类、评分锚点与前后上下文展开（`fetchMessagesAround`）。
- **服务端持久化定时发送消息**
  - 新增 [`scheduledMessageManager.ts`](icalingua-bridge-oicq/utils/scheduledMessageManager.ts)、Socket.IO 管理与 `scheduledMessagesUpdated` 广播，以及 `POST /api/:token/scheduledMessages` HTTP 接口；支持自定义 `scheduledMessagesFile` 与 `scheduledMediaDir`。
- **发送幂等去重与 QSign 优先级超时控制**
  - 新增 `clientMsgId` 发送幂等去重与 `getSendMessageStatus` 状态查询（覆盖 `oicq` / `milky` / `onebot` / `llbotNt` 与 HTTP 发送接口）；新增 [`qsignPatch.ts`](icalingua-bridge-oicq/utils/qsignPatch.ts) 进行 QSign 优先级调度与超时控制。
- **跨设备表情包与草稿同步**
  - **表情包双向同步**：`stickerSync:requestToken` / `manifest` / `mkdir` / `delete`、`GET/PUT /api/sticker-sync/file` 与 `stickerSyncUpdated`（默认 `data/stickers`）。
  - **草稿同步**：`draftSync:getAll` / `set` / `clearAll` 与 `draftSyncUpdated`（默认 `data/drafts.json`）。
- **群管理、表情回应成员、社交关系与个人资料**
  - 补全群管理/精华/荣誉接口：`setGroupNick`、`setGroupCard`、`setGroupAdmin`、`setGroupSpecialTitle`、`setGroupName`、`setGroupKick`、`setGroupBan`、`setGroupLeave`、`setGroupEssence`、`getGroupEssenceMessages`、`getGroupHonorInfo`。
  - 新增群表情回应成员追踪与查询接口 `getMessageReactionUsers`。
  - 新增社交与资料接口：`addFriend`、`deleteFriend`、`inviteFriend`、`getUserProfile`（含 `OidbSvcTrpcTcp.0xfe1_2` 解析）、`getSelfProfile`、`setSelfNickname`、`setSelfSignature`、`setSelfAvatar`。
- **媒体上传、秒传缓存、视频直发与 SILK 语音**
  - 分片上传升级为 SHA-256 校验与已完成文件秒传缓存（默认 `512 MiB` / `24h` TTL，支持 `uploadCacheMaxBytes`、`uploadCacheTtlMs`、`tempDir`）。
  - 新增 QQNT 原生视频与群文件 Highway 上传（`ntVideoUpload`、`gfsUpload`、`imageUpload`）、自定义图片/表情外显透传与私聊文件下载链接接口 `getPrivateFileUrl`。
  - 支持 24kHz 单声道 16-bit **PCM WAV 直通 SILK 编码**（跳过 FFmpeg，失败自动回退）、按 md5 并发去重原子解码与私聊自发语音本地回显。
- **消息历史、日历索引、撤回灰条与通知模式**
  - 新增按日聚合查询 `fetchMessageCalendar`（SQLite / MongoDB / MySQL / PostgreSQL / Redis 全后端支持）。
  - 新增 `fetchHistory` / `fetch7DaysHistory` / `stopHistorySync` 与 `historySyncProgress`、`removeMessages`、`reportRead`。
  - 本人撤回彻底删除原记录并原子替换为系统灰条；解析私聊 `0x122` 通用小灰条、拦截误报戳一戳、解析占位 `@QQ` 提及并兜底恢复被静默丢弃的引用回复。
  - 新增 `RoomNotifyMode`、`setRoomNotifyMode`、`syncNotificationSettings` 与 `autoSyncNotificationSettings`（默认关闭，新会话首次出现时始终即时同步 QQ 免打扰），SQL 结构升级至 **v27**（27 个迁移脚本）。
- **鉴权、协议适配与存储加固**
  - 新增本地 Ed25519 密钥对生成工具 `pnpm keygen` / `node keygen.mjs`；登录挑战升级为时间戳 + 16 字节随机熵 MD5。
  - 新增 `getAccountConfig`，修复多协议扫码 `trans_emp subid -1`、避免跨协议误继承签名配置；Milky SSE 支持鉴权参数与非 200 自动重连；存储层兼容 Node 22 `node:sqlite`、历史图片 `rkey` 4 并发拉取、`MessageId` O(1) 精确查找与有界扫描。

## 快速部署

### 从源码构建与运行

```bash
# 1. 在仓库根目录安装依赖
pnpm install

# 2. 构建 Bridge（esbuild）
cd icalingua-bridge-oicq && pnpm build

# 3. 生成 Ed25519 密钥对（务必替换默认测试公钥）
pnpm keygen

# 4. 配置 config.yaml 后启动
pnpm start
```

### 构建 Docker 镜像

```bash
docker build -t hikaria-bifrost:local .
```

然后参考 [icalingua-bridge-oicq/README.md](icalingua-bridge-oicq/README.md#docker-部署从本仓库构建) 配置 `docker-compose.yml` 与 `config.yaml` 后启动。

> [!CAUTION]
> **安全提示**：不要在公网使用默认测试公钥；Ed25519 仅用于身份认证，公网部署 Bridge **必须**配合 HTTPS 反向代理。

### 构建 LLBot 插件

```bash
node llbot-plugin/scripts/build.mjs
cd llbot-plugin && npm pack
```

详情见 [llbot-plugin/README.md](llbot-plugin/README.md)。

### 接入 Hikaria-Voice 可选模块

1. 按 [Hikaria-Voice-Sidecar/README.md](Hikaria-Voice-Sidecar/README.md) 部署 Sidecar 容器并完成扫码登录（与 Bridge 加入同一 Docker 网络）。
2. 在 `icalingua-bridge-oicq/config.yaml` 添加可选配置段：

```yaml
voiceSidecar:
    enabled: false # 启用时改为 true
    controlUrl: http://hikaria-voice-sidecar:7890
    wsUrl: ws://hikaria-voice-sidecar:7890/control/ws
    secret: '<strong-random-secret>' # 与 Sidecar .env 中 VOICE_SIDECAR_SECRET 一致
    iceServers:
        - urls:
              - stun:stun.miwifi.com:3478
              - stun:stun.l.google.com:19302
```

3. 重启 Bridge，确认日志输出 `[voice] connected to sidecar control WS`。

## 仓库结构

```text
Hikaria-Bifröst/
├── icalingua-bridge-oicq/     # Bridge 主服务（oicq / milky / onebot / llbotNt、AI 运行时、同步、上传、语音信令）
├── llbot-plugin/              # LuckyLilliaBot 内嵌插件（@clansty/lucky-lillia-plugin-hikaria-bifrost）
├── Hikaria-Voice-Sidecar/     # 可选实时语音 Sidecar（NTQQ + PulseAudio + pion/webrtc）
├── packages/
│   ├── types/                 # @icalingua/types 共享类型声明
│   └── storageProviders/      # @icalingua/storage-providers 存储后端（SQLite/node:sqlite、PG、MySQL、Mongo、Redis，迁移至 v27）
├── docs/                      # 架构与语音 Sidecar 规划文档
├── Dockerfile                 # Bridge 生产镜像构建文件
├── LICENSE                    # GNU AGPL-3.0 原文
└── NOTICE                     # 上游来源、原作者与修改声明
```

## 开源协议、上游项目与署名

本项目基于 [Icalingua-plus-plus/Icalingua-plus-plus](https://github.com/Icalingua-plus-plus/Icalingua-plus-plus)（基线提交 `c1e09d446cb9ae420d305c75a2402b19da87ca76`，2026-11-26）衍生修改，并已移除上游桌面客户端（`icalingua/`）及相关资源文件，独立作为 Bridge 服务仓库维护。

- **原作者**：The Icalingua++ Authors (`Icalinguaplusplus@protonmail.com`) — `icalingua-bridge-oicq`、`@icalingua/types`、`@icalingua/storage-providers` 及核心协议架构。
- **主要维护与贡献者**：
  - `7Yunluo` — Hikaria-Bifröst 定制、服务端 AI 运行时、多关键词检索、定时消息、幂等去重、QSign 控制与 `Hikaria-Voice-Sidecar`。
  - `Clansty` (`i@gao4.pw`) — `llbot-plugin`、`llbotNtAdapter`、`node:sqlite` 兼容、表情包/草稿/通知同步、Milky SSE 修复及 PR `#1`–`#5`。
- **完整修改声明与第三方版权信息**：请参阅 [NOTICE](NOTICE)。

### License

[![AGPL-3.0](https://www.gnu.org/graphics/agplv3-with-text-162x68.png)](https://www.gnu.org/licenses/agpl-3.0.txt)

本项目依据 **GNU Affero General Public License v3.0 (AGPL-3.0)** 开源（完整条款见 [LICENSE](LICENSE)）。任何修改、再分发及基于本项目提供网络服务的行为均须遵守 AGPL-3.0 协议要求，并提供对应的完整源代码。

### 免责声明

本开源项目仅用于学习和交流会话协议与中继框架实现，请勿用于非法用途。**因使用本项目调用不同 Adapter 后端接口（如 `oicq` / `Milky` / `OneBot` / `LLBot`）、AI 运行时或可选语音模块产生的一切问题与后果由使用者自行承担，项目开发者不承担任何责任。**
