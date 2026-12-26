import { asc, desc, sql, type AnyColumn, type SQL } from 'drizzle-orm'
import { auditLogs } from '../../database/schema'
import { useDb, type Db, type DbTransaction } from '../../utils/db'
import { logger } from '../../utils/logger'
import type { SortParams } from '../../utils/sorting'

/**
 * The public methods of a Neo4j repository. Postgres repositories implement this,
 * so the compiler rejects a signature that drifts before the cutover (ADR-0009).
 */
export type RepositoryContract<T> = Omit<Pick<T, keyof T>, 'close'>

export type NewAuditLog = typeof auditLogs.$inferInsert

export abstract class PgRepository {
  constructor(private readonly injectedDb?: Db) {}

  protected get db(): Db {
    return this.injectedDb ?? useDb()
  }

  /**
   * Record audit entries without letting a failure undo the change they describe.
   *
   * The nested transaction is a savepoint. Without it, one failed insert would
   * abort the whole surrounding transaction.
   */
  protected async auditBestEffort(tx: DbTransaction, entries: NewAuditLog | NewAuditLog[]): Promise<void> {
    const values = Array.isArray(entries) ? entries : [entries]
    if (values.length === 0) return
    try {
      await tx.transaction(async savepoint => { await savepoint.insert(auditLogs).values(values) })
    } catch (err) {
      logger.error({ err, operation: values[0]!.operation }, 'Failed to write audit log — the operation it records is not affected')
    }
  }
}

/** Build ORDER BY from client input. Fields outside `allowed` fall back to the default. */
export function orderByFrom(sort: SortParams, allowed: Record<string, AnyColumn | SQL>, fallback: SQL): SQL {
  const expression = sort.sortBy && Object.hasOwn(allowed, sort.sortBy) ? allowed[sort.sortBy] : undefined
  if (!expression) return fallback
  return sort.sortOrder === 'desc' ? desc(expression) : asc(expression)
}

/** Case-insensitive substring match. Unlike LIKE, it treats % and _ literally. */
export function containsText(column: AnyColumn, search: string): SQL {
  return sql`position(lower(${search}) in lower(${column})) > 0`
}

export function toIso(value: Date | null): string | null {
  return value?.toISOString() ?? null
}
