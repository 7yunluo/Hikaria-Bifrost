# Hikaria-Bifröst Repository Guidelines

## Overview

Hikaria-Bifröst is the standalone Bridge relay repository derived from Icalingua++ (`c1e09d44`, AGPL-3.0). It serves **Hikaria** (Android / Desktop) and compatible Socket.IO clients, and includes the embedded LuckyLilliaBot plugin and optional real-time voice sidecar. The upstream Electron desktop client (`icalingua/`) has been removed.

## Structure

```text
Hikaria-Bifrost/
├── icalingua-bridge-oicq/      # Main Bridge service (oicq / milky / onebot / llbotNt, AI runtime, sync, uploads)
├── llbot-plugin/               # Embedded LuckyLilliaBot plugin (@clansty/lucky-lillia-plugin-hikaria-bifrost)
├── Hikaria-Voice-Sidecar/      # Optional real-time voice sidecar (NTQQ + PulseAudio + pion/webrtc)
├── packages/
│   ├── types/                  # @icalingua/types shared declarations
│   └── storageProviders/       # @icalingua/storage-providers (SQLite/node:sqlite, PG, MySQL, Mongo, Redis; migrations to v27)
├── docs/                       # Architecture & planning docs
├── Dockerfile                  # Production Bridge Docker image
├── LICENSE                     # GNU AGPL-3.0
└── NOTICE                      # Upstream origin, author attribution & AGPL-3.0 §5(a) notice
```

## Conventions

- **Prettier**: 120 print width, 4-space indent, no semicolons, single quotes, trailing commas (`.prettierrc.js`).
- **TypeScript**: `strict: false`, target `ES2022`, module `CommonJS`.
- **Package names**: Directory `icalingua-bridge-oicq/` and internal scopes `@icalingua/types`, `@icalingua/storage-providers` are retained for compatibility with `llbot-plugin`, `Hikaria-Voice-Sidecar`, and existing deployments.
- **License hygiene**: Keep `LICENSE` verbatim and update `NOTICE` when making major derivative changes.
- **Do not commit** `build/`, `dist/`, `data/`, or runtime credentials (`data/ai_config.json`, `data/*.json`).

## Common Commands

```bash
# Install dependencies
pnpm install

# Build Bridge (esbuild)
cd icalingua-bridge-oicq && pnpm build

# Run Bridge
cd icalingua-bridge-oicq && pnpm start

# Build LLBot plugin
node llbot-plugin/scripts/build.mjs

# Run storage tests with Node built-in sqlite
cd packages/storageProviders
ICALINGUA_SQLITE_DRIVER=node:sqlite TS_NODE_TRANSPILE_ONLY=1 node -r ts-node/register --test SQLiteMessageSearchIndex.test.ts SQLStorageProvider.test.ts SQLStorageProviderWorker.test.ts
```
