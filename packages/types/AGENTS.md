# @icalingua/types

## OVERVIEW

Shared TypeScript type declarations for the Hikaria-Bifröst repository. Consumed by `icalingua-bridge-oicq`, `packages/storageProviders`, and `llbot-plugin`.

## KEY TYPES

| File | Description |
| --- | --- |
| `Message.d.ts` | Core message model (senderId, content, timestamp, files, replyMessage, reactions, etc.) |
| `Room.d.ts` | Chat room model (roomId, roomName, unreadCount, priority, notifyMode, lastMessage) |
| `Adapter.d.ts` | Protocol adapter interface (`oicq`, `milky`, `onebot`, `llbotNt`) |
| `StorageProvider.d.ts` | Storage backend CRUD interface for messages/rooms/calendar/search |
| `LoginForm.d.ts` | Login credentials and device info |
| `SendMessageParams.d.ts` | Parameters and ack/status types for sending messages (incl. `clientMsgId`) |
| `VoiceCall.d.ts` | Hikaria-Voice Sidecar configuration and signaling types |
| `SQLTableTypes.d.ts` | SQL database table type definitions |

## NOTES

- Primarily declaration files (`.d.ts`), plus value modules such as `LottieFaceType.ts` and `OnlineStatusType.ts`.
- Uses TypeScript project references for composite builds.
- Import via `@icalingua/types`.
