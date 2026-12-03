import type { DBStatement, DBBatchResult, PluginDB } from '@qqbot/sdk'
import { flattenForExec, scopeSql, tablePrefix } from '@qqbot/sdk/sqlScope'
import { DatabaseSync, type StatementSync } from 'node:sqlite'

type SqlParameter = null | number | bigint | string | Uint8Array

export interface SqliteTestDB {
  db: PluginDB
  raw: DatabaseSync
  close(): void
}

/**
 * 用真实 SQLite 执行插件 SQL，并复用线上 SDK 的表名作用域校验。
 * batch 在同一个连接上显式 BEGIN/COMMIT，任何语句失败都 ROLLBACK。
 */
export function createSqliteDb(pluginName = 'minigames'): SqliteTestDB {
  const raw = new DatabaseSync(':memory:')
  const prefix = tablePrefix(pluginName)
  const expand = (sql: string): string => scopeSql(sql, prefix)
  const paramsOf = (params: unknown[]): SqlParameter[] => params as SqlParameter[]

  const db: PluginDB = {
    table(name) {
      return prefix + name
    },

    async exec(sql) {
      raw.exec(flattenForExec(expand(sql)))
    },

    async run(sql, ...params) {
      const result = raw.prepare(expand(sql)).run(...paramsOf(params))
      return { changes: Number(result.changes) }
    },

    async all<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T[]> {
      return raw.prepare(expand(sql)).all(...paramsOf(params)) as T[]
    },

    async first<T = Record<string, unknown>>(sql: string, ...params: unknown[]): Promise<T | null> {
      return (raw.prepare(expand(sql)).get(...paramsOf(params)) as T | undefined) ?? null
    },

    async batch<T = Record<string, unknown>>(
      statements: readonly DBStatement[],
    ): Promise<Array<DBBatchResult<T>>> {
      if (statements.length === 0) return []

      const prepared = statements.map((statement) => ({
        statement: raw.prepare(expand(statement.sql)) as StatementSync,
        sql: statement.sql,
        params: paramsOf(statement.params ?? []),
      }))

      raw.exec('BEGIN')
      try {
        const results: Array<DBBatchResult<T>> = []
        for (const { statement, sql, params } of prepared) {
          const returnsRows = statement.columns().length > 0
          if (!returnsRows) {
            const result = statement.run(...params)
            results.push({ changes: Number(result.changes), results: [] })
            continue
          }

          const rows = statement.all(...params) as T[]
          const isRead = /^\s*(?:SELECT|EXPLAIN)\b/i.test(sql)
          const changes = isRead
            ? 0
            : Number((raw.prepare('SELECT changes() AS changes').get() as { changes: number }).changes)
          results.push({ changes, results: rows })
        }
        raw.exec('COMMIT')
        return results
      } catch (error) {
        raw.exec('ROLLBACK')
        throw error
      }
    },
  }

  return {
    db,
    raw,
    close() {
      raw.close()
    },
  }
}

export function sqliteDb(pluginName = 'minigames'): PluginDB {
  return createSqliteDb(pluginName).db
}
