# PROJECT KNOWLEDGE BASE

**Generated:** 2026-11-27
**Commit:** c1e09d44
**Branch:** develop

## OVERVIEW

Icalingua++ — Electron + Vue 2 桌面 QQ 客户端，附带独立 Bridge 中继服务与 Noctalia Shell 插件。pnpm monorepo（`pnpm@10.34.4`），TypeScript 全栈，基于 `oicq-icalingua-plus-plus`（及 Milky / OneBot 协议）实现 QQ 通信。

## STRUCTURE

```
icalingua-plus-plus/
├── icalingua/                  # Electron 桌面客户端（主应用，Electron 39 + Vue 2.7）
│   ├── src/main/               # Electron 主进程（adapters/, ipc/, providers/, handlers/, utils/）
│   ├── src/renderer/           # Vue 2 渲染进程（views/, components/vac-mod/, router/, utils/）
│   ├── src/utils/              # 主/渲染进程共享工具
│   └── .electron-vue/          # rspack 构建与开发脚本（build.ts, dev-runner.ts）
├── icalingua-bridge-oicq/      # 独立 Bridge 中继服务（可 Docker 部署，esbuild 打包）
│   ├── adapters/               # oicq / milky / onebot 协议适配
│   ├── providers/              # Express / Socket.IO / configManager
│   ├── handlers/               # Socket 与文件管理事件处理
│   ├── clients/                # MilkyClient / OnebotClient
│   └── custom.example/         # Bridge 插件开发模板
├── icalingua-noctalia-plugin/  # Noctalia Shell QML 插件（展示来自 Bridge 的未读消息）
├── packages/
│   ├── types/                  # @icalingua/types — 共享类型声明（.d.ts + 少量枚举）
│   └── storageProviders/       # @icalingua/storage-providers — 存储后端、DB Worker 与全文搜索索引
│       └── SQLUpgradeScript/   # SQL 数据库结构迁移脚本（26 个脚本）
├── pkgres/                     # 打包资源（图标、桌面文件等）
├── .github/workflows/          # CI/CD（main.yml, docker.yml, codeql-analysis.yml, issue_bot.yml）
├── AGENTS_QA.md                # Electron / Bridge QA 与隔离调试经验
└── AGENTS.md                   # 根目录项目知识库（各子包下另有对应的 AGENTS.md）
```

## WHERE TO LOOK

| Task | Location | Notes |
|------|----------|-------|
| 修改聊天 UI | `icalingua/src/renderer/components/vac-mod/` | 魔改版 vue-advanced-chat |
| 添加 IPC 方法 | `icalingua/src/main/ipc/` + `icalingua/src/renderer/utils/ipc.ts` | 两端必须同步（主进程共 8 个 IPC 模块） |
| 新增协议适配器 | `icalingua/src/main/adapters/` 或 `icalingua-bridge-oicq/adapters/` | 实现 `Adapter` 接口 |
| 新增存储后端 / 迁移 | `packages/storageProviders/` + `SQLUpgradeScript/` | 实现 `StorageProvider` 接口 |
| 共享类型 | `packages/types/` | `.d.ts` 声明文件与少量枚举 |
| 构建配置 | `icalingua/.electron-vue/` & `icalingua-bridge-oicq/build.mjs` | 客户端用 rspack，Bridge 用 esbuild |
| Bridge 部署 | `icalingua-bridge-oicq/docker-compose.yml` | Docker + MongoDB |
| CI/CD | `.github/workflows/main.yml` & `docker.yml` | 多平台 Electron 构建与 Docker 镜像 |
| 自定义主题 | `icalingua/src/renderer/components/vac-mod/themes/` | JSON 颜色主题 |
| Noctalia 插件 | `icalingua-noctalia-plugin/` | QML（Main / BarWidget / Panel / Settings） |
| 子模块指南与 QA 经验 | `*/AGENTS.md` & `AGENTS_QA.md` | 各子包约定与 CDP/Bridge 调试技巧 |

## ARCHITECTURE

```
┌─────────────────────────────────────────────┐
│              Electron Client                │
│  ┌─────────────┐     ┌──────────────────┐   │
│  │  Renderer    │ IPC │  Main Process    │   │
│  │  (Vue 2)     │◄───►│  ┌────────────┐  │   │
│  │  components/ │     │  │ Adapters   │  │   │
│  │  views/      │     │  │ oicq/      │  │   │
│  │  router/     │     │  │ socketIo/  │  │   │
│  └─────────────┘     │  │ readOnly/  │  │   │
│                       │  └──────┬─────┘  │   │
│                       │         │        │   │
│                       │  ┌──────▼─────┐  │   │
│                       │  │ Storage    │  │   │
│                       │  │ Providers  │  │   │
│                       │  │ (+Worker)  │  │   │
│                       │  └────────────┘  │   │
│                       └──────────────────┘   │
└──────────────────────┬──────────────────────┘
                       │ Socket.IO (socketIo adapter)
              ┌────────▼────────┐
              │  Bridge Service │◄── Unix Socket ──► Noctalia Plugin (QML)
              │  (独立 Node.js) │
              │  adapters/      │  (oicq / milky / onebot)
              │  providers/     │
              │  handlers/      │
              └────────┬────────┘
                       │
              ┌────────▼────────┐
              │   QQ Servers    │
              └─────────────────┘
```

## CONVENTIONS

- **Prettier**: 120 字符行宽, 4 空格缩进, 无分号, 单引号, 尾逗号（见 `.prettierrc.js`）
- **TypeScript**: `strict: false`, target `ES2022`, module `CommonJS`
- **Path alias**: `@/*` → `src/renderer/*` (仅渲染进程)
- **包名**: `@icalingua/types`, `@icalingua/storage-providers`
- **Git**: 所有开发在 `develop` 分支，PR 自动 squash merge
- **提交前**: 必须运行 prettier（`lint-staged` + `husky` 自动对 `icalingua/**/*`、`icalingua-bridge-oicq/**/*`、`packages/**/*` 执行）

## ANTI-PATTERNS

- **禁止** 提交 `dist` 或 `build` 构建产物目录
- **禁止** 使用不可信的头部签名 API（会泄露消息内容）
- 默认公钥 `207a067892...` 仅限测试环境，**禁止**在公网使用
- Bridge **必须**使用 HTTPS 反向代理（否则流量未加密）

## COMMANDS

```bash
# 安装依赖
pnpm install

# 开发 Electron 客户端
cd icalingua && pnpm dev

# 构建客户端（rspack + electron-builder）
cd icalingua && pnpm build
# 仅构建前端与主进程产物（CI 用）
cd icalingua && pnpm build:ci

# 构建 Bridge（esbuild，所有平台，推荐）
cd icalingua-bridge-oicq && pnpm build

# 兼容旧脚本（已弃用，仍执行原来的 tsc 流程）
cd icalingua-bridge-oicq && pnpm compile
cd icalingua-bridge-oicq && pnpm compile:win

# 启动 Bridge
cd icalingua-bridge-oicq && pnpm start

# 运行客户端单元测试（基于 Node 原生 node --test）
cd icalingua && pnpm test:message-formatting
cd icalingua && pnpm test:renderer-lifecycle
cd icalingua && pnpm test:room-update-batch
cd icalingua && pnpm test:chat-group-unread
cd icalingua && pnpm test:virtual-list

# 格式检查与格式化
pnpm prettier -c .
pnpm prettier -w .
```

## NOTES

- 测试现状：尚未配置根级统一测试框架（如 jest/vitest），但已有基于 `node --test` + `ts-node/register/transpile-only` 的单元测试，覆盖 `icalingua`（`test:*` 脚本）与 `packages/storageProviders/*.test.ts`。
- Vue 2（`^2.7.16`，非 Vue 3），使用 Element UI 组件库；`vac-mod` 是深度魔改并内嵌的 `vue-advanced-chat`。
- Bridge 使用 Ed25519 密钥对做客户端认证（非传输加密）。
- 支持多种数据库：SQLite（默认，含独立 DB Worker 与全文搜索索引）/ MongoDB / MySQL / PostgreSQL / Redis。
- 项目自嘲为 "State-of-the-art Shitcode"，代码风格存在一定历史包袱。

## Bridge 生产部署（Docker）

- **SSH 主机**：`yunluo7@10.10.1.8`
- **部署目录**：`/home/yunluo7/icalingua-bridge`（包含 `docker-compose.yml`、`config.yaml`、`data/`）
- **构建源码目录**：`/home/yunluo7/icalingua-bridge/src`
- **容器 / 镜像 / 端口**：`icalingua-bridge-oicq` / `icalingua-bridge-oicq:local` / `6789:6789`

```bash
# 1. 同步修改后的 Bridge 与共享包源码（排除构建产物与运行时配置/数据）
rsync -az --delete \
  --exclude='.git' \
  --exclude='node_modules' \
  --exclude='build' \
  --exclude='dist' \
  --exclude='icalingua-bridge-oicq/data' \
  --exclude='icalingua-bridge-oicq/config.yaml' \
  /home/7yunluo/Projects/Icalingua-plus-plus/icalingua-bridge-oicq \
  /home/7yunluo/Projects/Icalingua-plus-plus/packages \
  yunluo7@10.10.1.8:/home/yunluo7/icalingua-bridge/src/

# 2. 在远端重建镜像并重启容器
ssh yunluo7@10.10.1.8 'cd /home/yunluo7/icalingua-bridge && docker build -t icalingua-bridge-oicq:local ./src && docker compose up -d --force-recreate'
```
