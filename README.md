# Hikaria-Bifröst

**Hikaria-Bifröst** 是基于 [Icalingua-plus-plus](https://github.com/Icalingua-plus-plus/Icalingua-plus-plus) 的 Bridge 定制分支，主要作为 **Hikaria-desktop**（及兼容 Icalingua Socket.IO 协议的客户端）的消息中继后端服务。

> **Bifröst**（彩虹桥）取自北欧神话中连接阿斯加德与米德加德的桥梁，意指连接客户端与 QQ 协议后端的中继服务。  
> 为便于持续同步上游更新，仓库内部目录结构与包名（`icalingua-bridge-oicq`、`@icalingua/types`、`@icalingua/storage-providers` 等）保持不变。

## 相比上游的定制改动

* **通知模式与群屏蔽同步**
  * 新增 `RoomNotifyMode` 与 `setRoomNotifyMode` / `syncNotificationSettings` Socket 事件。
  * `oicq` 适配器支持通过 `friendlist.GetTroopListReqV2` 拉取并同步 QQ 群消息屏蔽设置。
  * `@icalingua/storage-providers` 数据库结构升级至 v27（`rooms` 表新增 `notifyMode` 字段）。
* **用户与个人资料接口**
  * 新增 `getUserProfile`、`getSelfProfile`、`setSelfNickname`、`setSelfSignature`、`setSelfAvatar`，覆盖 `oicq` / `milky` / `onebot` 适配器。
  * `oicq` 适配器支持 `OidbSvcTrpcTcp.0xfe1_2` 资料解析与群成员等级获取。
* **语音 SILK 编码**
  * 新增子进程 SILK 编码工具（`silkEncode` / `silkEncodeChild.js`），支持在发送语音前将音频缓冲转码为 SILK 格式。
* **协议与稳定性增强**
  * 增加 `oicq` `messageId` 合法性校验、`handleRequest` 错误回调透传，以及 `data:...;base64,` 图片 URL 处理兼容。

## Bridge 部署与使用

Bridge 核心代码位于 [`icalingua-bridge-oicq/`](icalingua-bridge-oicq/)，完整的配置、Ed25519 密钥认证、Docker 部署与客户端连接方式请参阅：

* [icalingua-bridge-oicq/README.md](icalingua-bridge-oicq/README.md)

### 快速开发 / 构建

```bash
# 安装依赖
pnpm install

# 构建 Bridge（esbuild）
cd icalingua-bridge-oicq && pnpm build

# 启动 Bridge
cd icalingua-bridge-oicq && pnpm start
```

> 安全提示：**不要在公网使用默认测试公钥**；公网部署 Bridge **必须**配合 HTTPS 反向代理。

## 上游项目与协议

本项目 fork 自 [Icalingua-plus-plus/Icalingua-plus-plus](https://github.com/Icalingua-plus-plus/Icalingua-plus-plus)。

### License

[![AGPL-3.0](https://www.gnu.org/graphics/agplv3-with-text-162x68.png)](https://www.gnu.org/licenses/agpl-3.0.txt)

本项目基于 **AGPL-3.0** 许可证开源。修改、再发行及提供网络服务需遵守 AGPL-3.0 协议要求，完整源码需随服务一同提供。

### 免责声明

本开源项目仅用于学习和交流会话前端与协议中继框架实现，请勿用于非法用途。**因使用本项目调用不同 Adapter 后端接口（如 oicq / Milky / OneBot）产生的一切问题与后果由使用者自行承担，项目开发者不承担任何责任。**
