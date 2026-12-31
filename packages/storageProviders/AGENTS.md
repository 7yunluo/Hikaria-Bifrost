# Storage Providers Package

## OVERVIEW

`@icalingua/storage-providers` implements the `StorageProvider` interface for persisting chat data across multiple database backends in Hikaria-Bifröst.

## IMPLEMENTATIONS

| File | Database | Notes |
| --- | --- | --- |
| `SQLStorageProvider.ts` | SQLite (default, `better-sqlite3` or `node:sqlite`), MySQL, PostgreSQL | Uses knex query builder and optional worker + FTS5 search index (`SQLiteMessageSearchIndex.ts`). |
| `MongoStorageProvider.ts` | MongoDB | Native driver. |
| `RedisStorageProvider.ts` | Redis | ioredis client. |

## NOTES

- SQL schema migrations live in `SQLUpgradeScript/` (27 migration files, v0 to v27).
- Uses TypeScript composite builds referencing `../types`.
- Consumed by `icalingua-bridge-oicq` and `llbot-plugin`.
- When modifying SQL schema, add a new migration script following the `NtoN+1.ts` naming convention.
