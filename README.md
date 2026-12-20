# Hikaria-Bifröst

**Hikaria-Bifröst** 是基于 [Icalingua-plus-plus](https://github.com/Icalingua-plus-plus/Icalingua-plus-plus) 的 Bridge 定制分支，主要作为 **Hikaria**（Android / Desktop）及兼容 Icalingua Socket.IO 协议客户端的消息与语音中继后端。

> **Bifröst**（彩虹桥）取自北欧神话中连接阿斯加德与米德加德的桥梁，意指连接客户端与 QQ 协议后端的中继服务。  
> 为便于持续同步上游更新，仓库内部目录结构与包名（`icalingua-bridge-oicq`、`@icalingua/types`、`@icalingua/storage-providers` 等）保持与上游一致。

## 相比上游的定制改动

本分支在上游 `c1e09d44` 基线上持续演进，重点扩展如下（完整 Bridge 配置、端点与部署说明见 [icalingua-bridge-oicq/README.md](icalingua-bridge-oicq/README.md)）：

- **能力协商与协议扩展**
  - `authSucceed` 下发完整服务端能力标志：`searchCursor`、`historyCursor`、`stickerSync`、`draftSync`、`notifyMode`、`historySyncProgress`、`syncNotificationSettings`、`nativeVideoSend`、`uploadCache`、`accountConfig`、`messageCalendar`、`qrRefresh`、`voiceCall` 与 `disabledFeatures`，客户端按需启用对应功能。
- **Hikaria-Voice 可选实时语音通话模块（私聊 + 群语音）**
  - 新增独立的 [`Hikaria-Voice-Sidecar/`](Hikaria-Voice-Sidecar/) 容器（Linux NTQQ + 隔离 PulseAudio 虚拟声卡 + 进程内零自动已读 Hook + Go `pion/webrtc` / Opus 媒体网关）。
  - Bridge 侧新增默认关闭的 `voiceSidecar` 配置与 `voice:*` Socket.IO 信令转发（未启用时零侵入）：
    - **1v1 私聊通话**：多端振铃广播、抢答归属仲裁、15 秒断连自动挂断兜底。
    - **群语音通话**：被动感知全群进行中状态（`groupCallStatuses`）、支持加入/退出且个人退出不中断他人通话、成员头像与发言状态同步；群语音结束时自动向群聊广播并持久化「语音通话已结束」系统消息（`system: true`，按群 3 秒去重）。
- **跨设备同步（表情包 & 草稿）**
  - **表情包双向同步**：新增 `stickerSync:requestToken` / `manifest` / `mkdir` / `delete` Socket 事件、`GET/PUT /api/sticker-sync/file` HTTP 文件接口与 `stickerSyncUpdated` 广播（可通过 `stickerSyncDir` 自定义存储目录，默认 `data/stickers`）。
  - **草稿同步**：新增 `draftSync:getAll` / `set` / `clearAll` Socket 事件与 `draftSyncUpdated` 广播（可通过 `draftSyncFile` 自定义文件路径，默认 `data/drafts.json`）。
- **群管理、社交关系、精华消息与个人资料**
  - 补全群管理与荣誉接口：`setGroupNick`、`setGroupCard`、`setGroupAdmin`、`setGroupSpecialTitle`、`setGroupName`、`setGroupKick`、`setGroupBan`、`setGroupLeave`、`setGroupEssence`、`getGroupEssenceMessages`、`getGroupHonorInfo`。
  - 新增社交关系接口：`addFriend`、`deleteFriend`、`inviteFriend`。
  - 新增资料查询与编辑接口：`getUserProfile`（`oicq` 支持 `OidbSvcTrpcTcp.0xfe1_2` 解析与群成员等级）、`getSelfProfile`、`setSelfNickname`、`setSelfSignature`、`setSelfAvatar`，覆盖 `oicq` / `milky` / `onebot` 适配器。
- **媒体上传、秒传缓存、视频直发与 SILK 语音**
  - 分片上传升级为 SHA-256 校验与已完成文件秒传缓存（默认上限 `512 MiB` / `128` 条 / `24h` TTL，支持 `uploadCacheMaxBytes`、`uploadCacheTtlMs`、`tempDir` 配置）。
  - 新增 QQNT 原生视频与群文件 Highway 上传（`ntVideoUpload`、`gfsUpload`、`imageUpload`）、自定义图片/表情外显透传，以及私聊文件下载链接接口 `getPrivateFileUrl`。
  - 新增子进程 SILK 编码工具（`silkEncode` / `silkEncodeChild.js`）与私聊发出语音的本地解码回显。
- **消息历史、日历索引、删除消息与通知模式**
  - 新增按日期聚合查询接口 `fetchMessageCalendar`（SQLite / MongoDB / MySQL / PostgreSQL / Redis 全后端支持）。
  - 新增 `fetchHistory`、`fetch7DaysHistory`、`stopFetchingHistory` 与 `historySyncProgress` 同步进度推送，支持 `fetchHistoryMinDate` 配置最早拉取日期。
  - 新增 `removeMessages`（同步清理存储）与 `reportRead`。
  - 新增 `RoomNotifyMode`、`setRoomNotifyMode`、`syncNotificationSettings` 与 `autoSyncNotificationSettings` 开关（默认关闭），`@icalingua/storage-providers` SQL 结构升级至 v27（`rooms` 表新增 `notifyMode`）。
- **登录鉴权、协议适配与存储加固**
  - 新增本地 Ed25519 密钥对生成工具 `pnpm keygen` / `node keygen.mjs`；登录挑战值升级为 16 字节随机熵与时间戳组合 MD5。
  - 新增 `getAccountConfig`，修复二维码缓存/刷新及 Android/iPad/TIM 协议扫码取码 `trans_emp subid` `-1` 错误，避免跨协议误继承签名配置。
  - 加固 `oicq`、`milky`、`onebot` 生命周期、消息解析、@ 群成员拉取、`data:...;base64,` 图片 URL 兼容以及 SQLite / Redis 存储边界。

## 快速部署

完整的 `config.yaml` 参数表、HTTP 端点、Ed25519 鉴权、第三方适配器与客户端连接指引请参阅 **[icalingua-bridge-oicq/README.md](icalingua-bridge-oicq/README.md)**。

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

### 从本仓库构建 Docker 镜像

> [!IMPORTANT]
> 请从本仓库根目录自行构建镜像，**不要直接拉取上游 `icalinguaplusplus/icalingua-bridge-oicq:latest`**，否则将缺失上述 Hikaria-Bifröst 定制功能与接口。

```bash
docker build -t hikaria-bifrost:local .
```

然后参考 [icalingua-bridge-oicq/README.md](icalingua-bridge-oicq/README.md#docker-部署从本仓库构建) 配置 `docker-compose.yml`（将 `image:` 指向 `hikaria-bifrost:local`）与 `config.yaml` 后启动。

> 安全提示：**不要在公网使用默认测试公钥**；公网部署 Bridge **必须**配合 HTTPS 反向代理。

## Hikaria-Voice 可选模块接入

**Hikaria-Voice** 默认关闭（`enabled: false`），启用后 Hikaria（Android / Desktop）可通过统一的 Socket.IO + Ed25519 鉴权信令通道使用 **1v1 私聊与群语音实时通话**。

1. 按 [Hikaria-Voice-Sidecar/README.md](Hikaria-Voice-Sidecar/README.md) 部署 Sidecar 容器并完成扫码登录（加入与 Bridge 相同的 Docker 网络）。
2. 在 Bridge 的 `config.yaml` 中添加可选配置段：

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
        # 外网 4G/5G 建议追加自建 TURN 服务
```

3. 重启 Bridge，确认日志输出 `[voice] connected to sidecar control WS`；客户端鉴权后会自动获得 `voiceCall` 能力。

## 仓库结构

```text
Hikaria-Bifröst/
├── icalingua-bridge-oicq/     # Bridge 主服务（oicq / milky / onebot、信令、上传、同步）
├── Hikaria-Voice-Sidecar/     # 可选实时语音 Sidecar（NTQQ + PulseAudio + pion/webrtc）
├── packages/
│   ├── types/                 # @icalingua/types 共享类型声明
│   └── storageProviders/      # @icalingua/storage-providers 存储后端与 SQL 迁移（至 v27）
├── icalingua/                 # 上游 Electron 桌面客户端代码（保留以便同步）
└── Dockerfile                 # Bridge 生产镜像构建文件
```

## 上游项目与协议

本项目 fork 自 [Icalingua-plus-plus/Icalingua-plus-plus](https://github.com/Icalingua-plus-plus/Icalingua-plus-plus)。

### License

[![AGPL-3.0](https://www.gnu.org/graphics/agplv3-with-text-162x68.png)](https://www.gnu.org/licenses/agpl-3.0.txt)

本项目基于 **AGPL-3.0** 许可证开源。修改、再发行及提供网络服务需遵守 AGPL-3.0 协议要求，完整源码需随服务一同提供。

### 免责声明

本开源项目仅用于学习和交流会话前端与协议中继框架实现，请勿用于非法用途。**因使用本项目调用不同 Adapter 后端接口（如 oicq / Milky / OneBot）或可选语音模块产生的一切问题与后果由使用者自行承担，项目开发者不承担任何责任。**
