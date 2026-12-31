# BRIDGE KNOWLEDGE BASE

**Project:** Hikaria-Bifröst Bridge (`icalingua-bridge-oicq`)
**Role:** Standalone relay service for Hikaria and compatible Socket.IO QQ clients

## OVERVIEW

Node.js service bridging QQ protocols (`oicq` / `milky` / `onebot` / `llbotNt`) to remote clients via Socket.IO. Provides 24/7 online presence, server-side AI runtime, cross-device sync, scheduled messages, multi-keyword search, uploads, and optional voice sidecar signaling.

## STRUCTURE

```text
icalingua-bridge-oicq/
├── index.ts                    # Entry: adapter selection + Socket.IO init
├── adapters/                   # Protocol backends (oicq / milky / onebot / llbotNt)
├── providers/                  # socketIoProvider, expressProvider, configManager, argv
├── handlers/                   # registerSocketHandlers, registerFileMgrHandler, registerVoiceHandlers
├── clients/                    # MilkyClient, OnebotClient, VoiceSidecarClient
├── utils/                      # Shared utilities (AI runtime, sync managers, search, dedup, QSign, uploads, SILK, etc.)
├── tests/                      # Bridge unit & integration tests (incl. helpers/forwardMessage.ts)
├── static/                     # File manager web UI & worker scripts
├── custom.example/             # Plugin template
├── config.yaml                 # Runtime config (pubKey, port, host, optional modules)
└── docker-compose.yml          # Docker deployment (image: hikaria-bifrost:local)
```

## COMMANDS

```bash
pnpm dev                    # Development (ts-node)
pnpm build                  # Build Bridge (esbuild)
pnpm start                  # Run production build
pnpm keygen                 # Generate Ed25519 key pair (node keygen.mjs)
```

## NOTES

- **HTTPS REQUIRED:** Never expose HTTP in production. See `nginx.example.conf`.
- **Key Generation:** Run `pnpm keygen` or `node keygen.mjs`. Do not use the default test key `207a067892...` in production.
- **Supported DBs:** SQLite (`better-sqlite3` or Node 22+ `node:sqlite`), MongoDB, MySQL, PostgreSQL, Redis.
- **Server Identity:** Reports `Hikaria-Bifrost` in `requireAuth`.
