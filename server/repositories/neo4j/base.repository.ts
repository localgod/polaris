import type { Driver, QueryResult } from 'neo4j-driver'
import { loadQueryWithAudit } from '../../utils/query-loader'
import { logger } from '../../utils/logger'

/**
 * Base class of the former Neo4j repositories. The application no longer uses
 * them; they stay until the rollback window in ADR-0009 has passed.
 */
export abstract class BaseRepository {
  private _injectedDriver: Driver | undefined

  constructor(driver?: Driver) {
    this._injectedDriver = driver
  }

  protected get driver(): Driver {
    if (!this._injectedDriver) throw new Error('Neo4j repositories are only for tests since the cutover (ADR-0009)')
    return this._injectedDriver
  }

  /**
   * Execute a Cypher query with parameters
   *
   * @param query - Cypher query string
   * @param params - Query parameters
   * @returns Query result with records
   */
  protected async executeQuery(
    query: string,
    params: Record<string, unknown> | object = {}
  ): Promise<QueryResult> {
    return await this.driver.executeQuery(query, params)
  }

  /**
   * Execute a Cypher query using a session transaction
   *
   * This method is useful for complex queries with nested data structures
   * that may not work well with executeQuery.
   *
   * @param query - Cypher query string
   * @param params - Query parameters
   * @returns Query result with records
   */
  protected async executeQueryWithSession(
    query: string,
    params: Record<string, unknown> | object = {}
  ): Promise<QueryResult> {
    const session = this.driver.session()
    try {
      const result = await session.executeWrite(async tx => {
        return await tx.run(query, params)
      })
      return result
    } finally {
      await session.close()
    }
  }

  /**
   * Write an AuditLog entry (and its :AUDITS link to the governed entity) as
   * a separate, best-effort transaction after the primary mutation has
   * already committed. Never throws — a failure here must not roll back or
   * mask the operation it was recording, mirroring auditFailedOperation()/
   * auditSensitiveRead() in server/utils/audit.ts.
   *
   * @param queryPath - Path to a `{{AUDIT_LOG_WRITE}}`-templated companion query, relative to server/database/queries/
   * @param params - Bound params the companion query expects (entity match key, auditFields inputs)
   */
  protected async attachAuditLogBestEffort(queryPath: string, params: Record<string, unknown>): Promise<void> {
    try {
      const query = await loadQueryWithAudit(queryPath)
      await this.executeQuery(query, params)
    } catch (err) {
      logger.error({ err, queryPath }, 'Failed to write audit log — primary operation already committed and is not affected')
    }
  }

  /**
   * Close the driver connection
   * Only used in testing - production uses singleton
   */
  async close(): Promise<void> {
    await this.driver.close()
  }
}
