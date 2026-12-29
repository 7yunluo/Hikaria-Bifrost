# @clansty/lucky-lillia-plugin-hikaria-bifrost

将 `Hikaria-Bifrost` / `Icalingua++` Bridge 内嵌为 LuckyLilliaBot 插件：

- 直连 `@luckylillia-dev/plugin-nt-protocol` 内部服务与事件，绕过 OneBot `shortId` 碰撞及 Milky spec 限制；
- 消息 `_id` 严格沿用 `milkyMessageId.ts`（`random=0, time=0`），与既有 Milky PostgreSQL 数据库字节级兼容；
- 零原生依赖：使用 Node 22.15+ 内置 `node:sqlite` + FTS5（兼容既有 `*_search.db`）和纯 JS `pg` 驱动；
- 所有配置（监听端口、Ed25519 公钥、数据库、数据目录、音量增益等）均在 LLBot WebUI 面板完成，账号登录后自动上线，不再弹出 ICA 登录界面；
- 可选集成 `@luckylillia-dev/plugin-ffmpeg`（1.1+）处理语音编解码与视频封面/时长探测；未安装时语音发送可回退纯 JS `silk-ilpp`。

## 构建与打包

```bash
node llbot-plugin/scripts/build.mjs
cd llbot-plugin && npm pack
```

产物包含 `lib/index.js`（ESM）、`lib/dbWorker.cjs`（CJS）、`lib/client/index.js`（WebUI）和 `lib/static/`。

## 从现有 `icab-self`（PG + Milky）迁移配置

在 LLBot 容器中挂载原 `./icalingua` 数据目录（如 `/app/llbot/data/ica`），然后在插件面板填写：

- `pubKey`：原 `ica.yaml` 中的 Ed25519 公钥
- `port`：`6789`
- `dataDir`：`/app/llbot/data/ica`（原地复用 `databases/eqq*_search.db`、`stickers/`、`drafts.json`、`records/` 等）
- `storage.type`：`pg`，填入原 PG 连接信息（`sqlHost` / `sqlUsername` / `sqlPassword` / `sqlDatabase`）
- `audioGain`：如原环境变量为 `FFMPEG_AUDIO_FILTER=volume=3.0`，填写 `3`

完成后把 Traefik 路由指向 `llbot-self:6789` 即可停用原 `icab-self` 容器。

> 许可证提示：本插件包含 `icalingua-bridge-oicq`（AGPL-3.0）代码；`@luckylillia-dev/plugin-nt-protocol` 保持为运行时 `external` 动态调用，未被打包进插件产物。
