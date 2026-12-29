import fs from 'fs'
import Client_BetterSQLite3 from 'knex/lib/dialects/better-sqlite3'

export type SQLiteDriverName = 'node:sqlite' | 'better-sqlite3'

export interface SyncSQLiteOptions {
    readonly?: boolean
    fileMustExist?: boolean
    nativeBinding?: string
}

export interface SyncSQLiteStatement {
    readonly reader: boolean
    all(...params: any[]): any[]
    get(...params: any[]): any
    run(...params: any[]): { changes: number | bigint; lastInsertRowid: number | bigint }
}

export interface SyncSQLiteDatabase {
    prepare(sql: string): SyncSQLiteStatement
    exec(sql: string): unknown
    pragma(source: string): any[]
    transaction<T extends (...args: any[]) => any>(fn: T): T
    close(): void
}

type NodeSQLiteModule = {
    DatabaseSync: new (path: string, options?: { readOnly?: boolean; open?: boolean }) => any
}

const loadNodeSQLite = (): NodeSQLiteModule | null => {
    try {
        // 使用动态 require 避免旧版打包器或不支持 node:sqlite 的环境在模块加载阶段失败
        const req = typeof require === 'function' ? require : null
        if (!req) return null
        const mod = req('node:sqlite')
        if (typeof mod?.DatabaseSync === 'function') return mod as NodeSQLiteModule
    } catch {
        // 低版本 Node 无内置 node:sqlite，交由调用方回退 better-sqlite3
    }
    return null
}

const loadBetterSQLite3 = (): (new (filename: string, options?: any) => any) | null => {
    try {
        const req = typeof require === 'function' ? require : null
        if (!req) return null
        const mod = req('better-sqlite3')
        if (typeof mod === 'function') return mod
    } catch {
        // 插件发布包不携带原生 better-sqlite3
    }
    return null
}

const normalizeRow = (row: unknown): unknown => {
    if (!row || typeof row !== 'object') return row
    if (Object.getPrototypeOf(row) === null) {
        return { ...(row as Record<string, unknown>) }
    }
    return row
}

const normalizeRunResult = (result: any): { changes: number | bigint; lastInsertRowid: number | bigint } => ({
    changes: typeof result?.changes === 'bigint' ? Number(result.changes) : Number(result?.changes ?? 0),
    lastInsertRowid:
        typeof result?.lastInsertRowid === 'bigint' ? Number(result.lastInsertRowid) : (result?.lastInsertRowid ?? 0),
})

export const normalizeNodeSQLiteBinding = (value: unknown): unknown => {
    // Node 22 的 node:sqlite 不接受 undefined/boolean/Date 绑定参数，统一转换为 SQLite 原生类型
    if (value === undefined) return null
    if (value instanceof Date) return value.valueOf()
    if (typeof value === 'boolean') return Number(value)
    return value
}

const flattenStatementParams = (params: any[]): any[] => {
    // 兼容 better-sqlite3 的 stmt.all([a, b]) 与 node:sqlite 的 stmt.all(a, b)
    if (params.length === 1 && Array.isArray(params[0])) {
        return params[0].map(normalizeNodeSQLiteBinding)
    }
    if (
        params.length === 1 &&
        params[0] &&
        typeof params[0] === 'object' &&
        Object.getPrototypeOf(params[0]) === Object.prototype
    ) {
        const normalizedObj: Record<string, unknown> = {}
        for (const [key, value] of Object.entries(params[0])) {
            normalizedObj[key] = normalizeNodeSQLiteBinding(value)
        }
        return [normalizedObj]
    }
    return params.map(normalizeNodeSQLiteBinding)
}

const wrapNodeSQLiteDatabase = (rawDb: any): SyncSQLiteDatabase => {
    const db: SyncSQLiteDatabase = {
        prepare(sql: string): SyncSQLiteStatement {
            const stmt = rawDb.prepare(sql)
            const hasColumns =
                typeof stmt.columns === 'function'
                    ? stmt.columns().length > 0
                    : /^\s*(SELECT|PRAGMA|WITH|EXPLAIN)\b|\bRETURNING\b/i.test(sql)
            return {
                reader: hasColumns,
                all(...params: any[]) {
                    const args = flattenStatementParams(params)
                    const rows = stmt.all(...args)
                    return Array.isArray(rows) ? rows.map(normalizeRow) : []
                },
                get(...params: any[]) {
                    const args = flattenStatementParams(params)
                    return normalizeRow(stmt.get(...args))
                },
                run(...params: any[]) {
                    const args = flattenStatementParams(params)
                    return normalizeRunResult(stmt.run(...args))
                },
            }
        },
        exec(sql: string) {
            return rawDb.exec(sql)
        },
        pragma(source: string) {
            const stmt = db.prepare(`PRAGMA ${source}`)
            return stmt.reader ? stmt.all() : (stmt.run(), [])
        },
        transaction<T extends (...args: any[]) => any>(fn: T): T {
            return ((...args: any[]) => {
                rawDb.exec('BEGIN')
                try {
                    const result = fn(...args)
                    rawDb.exec('COMMIT')
                    return result
                } catch (error) {
                    try {
                        rawDb.exec('ROLLBACK')
                    } catch {
                        // 忽略回滚失败，保留原始异常
                    }
                    throw error
                }
            }) as T
        },
        close() {
            rawDb.close()
        },
    }
    return db
}

export const getPreferredSQLiteDriverName = (): SQLiteDriverName => {
    const forced = process.env.ICALINGUA_SQLITE_DRIVER
    if (forced === 'better-sqlite3' && loadBetterSQLite3()) return 'better-sqlite3'
    if (loadNodeSQLite()) return 'node:sqlite'
    if (loadBetterSQLite3()) return 'better-sqlite3'
    throw new Error('当前环境既不支持 node:sqlite，也未安装 better-sqlite3')
}

export const openSyncSQLite = (filePath: string, options: SyncSQLiteOptions = {}): SyncSQLiteDatabase => {
    const driver = getPreferredSQLiteDriverName()
    if (driver === 'node:sqlite') {
        if (options.fileMustExist && !fs.existsSync(filePath)) {
            const err = new Error(`unable to open database file: ${filePath}`) as NodeJS.ErrnoException
            err.code = 'SQLITE_CANTOPEN'
            throw err
        }
        const mod = loadNodeSQLite()!
        const rawDb = new mod.DatabaseSync(filePath, {
            readOnly: Boolean(options.readonly),
        })
        return wrapNodeSQLiteDatabase(rawDb)
    }
    const BetterSqlite3 = loadBetterSQLite3()!
    return new BetterSqlite3(filePath, options) as SyncSQLiteDatabase
}

class Client_NodeSQLite extends (Client_BetterSQLite3 as any) {
    _driver() {
        const mod = loadNodeSQLite()
        if (!mod) {
            throw new Error('当前 Node 版本不支持内置 node:sqlite')
        }
        return mod.DatabaseSync
    }

    async acquireRawConnection() {
        const options = this.connectionSettings?.options || {}
        const filename = this.connectionSettings?.filename
        const rawDb = new this.driver(filename, {
            readOnly: Boolean(options.readonly),
        })
        return wrapNodeSQLiteDatabase(rawDb)
    }

    async destroyRawConnection(connection: SyncSQLiteDatabase) {
        connection.close()
    }

    async _query(connection: SyncSQLiteDatabase, obj: any) {
        if (!obj.sql) throw new Error('The query is empty')
        if (!connection) throw new Error('No connection provided')

        const statement = connection.prepare(obj.sql)
        const bindings = this._formatBindings(obj.bindings)

        if (statement.reader) {
            obj.response = statement.all(...bindings)
            return obj
        }

        const response = statement.run(...bindings)
        obj.response = response
        obj.context = {
            lastID: response.lastInsertRowid,
            changes: response.changes,
        }
        return obj
    }

    _formatBindings(bindings: any[]) {
        if (!bindings) return []
        return bindings.map(normalizeNodeSQLiteBinding)
    }
}

Object.assign(Client_NodeSQLite.prototype, {
    driverName: 'node:sqlite',
})

/**
 * 返回供 Knex 使用的 SQLite 客户端（优先内置 node:sqlite，不可用时回退 better-sqlite3）
 */
export const resolveKnexSQLiteClient = (): any => {
    const driver = getPreferredSQLiteDriverName()
    return driver === 'node:sqlite' ? Client_NodeSQLite : 'better-sqlite3'
}
