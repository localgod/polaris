import { and, desc, eq, type SQL } from 'drizzle-orm'
import { auditLogs, users } from '../../database/schema'
import type { AuditLog, AuditLogFilters, AuditLogRepository } from '../audit-log.repository'
import { orderByFrom, PgRepository, type RepositoryContract } from './base.repository'

type Contract = RepositoryContract<AuditLogRepository>

const sortable = {
  operation: auditLogs.operation,
  entityType: auditLogs.entityType,
  entityLabel: auditLogs.entityLabel,
  userId: auditLogs.userId,
  timestamp: auditLogs.timestamp
}

export class PgAuditLogRepository extends PgRepository implements Contract {
  async findAll(filters: AuditLogFilters = {}): Promise<AuditLog[]> {
    const rows = await this.db.select({ log: auditLogs, userName: users.name }).from(auditLogs)
      .leftJoin(users, eq(users.id, auditLogs.userId))
      .where(matching(filters))
      .orderBy(orderByFrom(filters, sortable, desc(auditLogs.timestamp)), desc(auditLogs.timestamp), auditLogs.id)
      .limit(Math.floor(filters.limit || 100))
      .offset(Math.floor(filters.offset || 0))

    return rows.map(({ log: { metadata: _metadata, relatedTeamId: _team, ...log }, userName }) => ({
      ...log, timestamp: log.timestamp.toISOString(), userName
    }))
  }

  async count(filters: AuditLogFilters = {}): Promise<number> {
    return await this.db.$count(auditLogs, matching(filters))
  }

  async getEntityTypes(): Promise<string[]> {
    const rows = await this.db.selectDistinct({ value: auditLogs.entityType }).from(auditLogs).orderBy(auditLogs.entityType)
    return rows.map(row => row.value)
  }

  async getOperations(): Promise<string[]> {
    const rows = await this.db.selectDistinct({ value: auditLogs.operation }).from(auditLogs).orderBy(auditLogs.operation)
    return rows.map(row => row.value)
  }

  async create(params: Parameters<Contract['create']>[0]): Promise<void> {
    await this.db.insert(auditLogs).values({ ...params, source: params.source || 'API' })
  }
}

function matching(filters: AuditLogFilters): SQL | undefined {
  return and(
    filters.entityType ? eq(auditLogs.entityType, filters.entityType) : undefined,
    filters.operation ? eq(auditLogs.operation, filters.operation) : undefined,
    filters.userId ? eq(auditLogs.userId, filters.userId) : undefined
  )
}
