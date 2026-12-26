import { and, asc, desc, eq, inArray, sql } from 'drizzle-orm'
import { importJobItems, importJobs } from '../database/schema'
import { asUuid, chunk, containsText, BaseRepository, toIso } from './base.repository'

export type ImportJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export type ImportJobItemStatus = 'pending' | 'running' | 'imported' | 'skipped' | 'failed'

export interface ImportJobFilters {
  language?: string
  topic?: string
  namePattern?: string
}

export interface ImportJob {
  id: string
  type: 'github-org'
  status: ImportJobStatus
  requestedBy: string
  organization: string
  filters: ImportJobFilters
  dryRun: boolean
  total: number
  completed: number
  failed: number
  skipped: number
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  error: string | null
  items: ImportJobItem[]
}

export interface ImportJobItem {
  id: string
  repositoryFullName: string
  repositoryUrl: string
  ownerTeam: string | null
  status: ImportJobItemStatus
  message: string | null
  systemName: string | null
  manifestsFound: number
  componentsAdded: number
  componentsUpdated: number
  relationshipsCreated: number
  startedAt: string | null
  finishedAt: string | null
}

export interface CreateImportJobParams {
  type: 'github-org'
  requestedBy: string
  organization: string
  filters: ImportJobFilters
  dryRun: boolean
}

export interface ImportJobSummary {
  id: string
  status: ImportJobStatus
  organization: string
  requestedBy: string
  total: number
  completed: number
  failed: number
  skipped: number
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  error: string | null
}

export interface FindAllImportJobsParams {
  skip?: number
  limit?: number
  statuses?: ImportJobStatus[]
  search?: string
}

export interface CreateImportJobItemParams {
  repositoryFullName: string
  repositoryUrl: string
  ownerTeam?: string | null
  status?: ImportJobItemStatus
  message?: string | null
  systemName?: string | null
  manifestsFound?: number
  componentsAdded?: number
  componentsUpdated?: number
  relationshipsCreated?: number
}


type JobRow = typeof importJobs.$inferSelect

const itemOf = (jobId: string, repositoryFullName: string) =>
  and(eq(importJobItems.jobId, asUuid(jobId)), eq(importJobItems.repositoryFullName, repositoryFullName))

export class ImportJobRepository extends BaseRepository {
  async create(params: CreateImportJobParams): Promise<ImportJob> {
    const [job] = await this.db.insert(importJobs).values(params).returning()
    return toJob(job!, [])
  }

  async findById(id: string): Promise<ImportJob | null> {
    const [job] = await this.db.select().from(importJobs).where(eq(importJobs.id, asUuid(id)))
    if (!job) return null
    const items = await this.db.select().from(importJobItems).where(eq(importJobItems.jobId, job.id))
      .orderBy(importJobItems.repositoryFullName, importJobItems.id)
    return toJob(job, items)
  }

  async getStatus(id: string): Promise<ImportJobStatus | null> {
    const [job] = await this.db.select({ status: importJobs.status }).from(importJobs).where(eq(importJobs.id, asUuid(id)))
    return job?.status ?? null
  }

  async findAll(params: FindAllImportJobsParams = {}): Promise<{ total: number; jobs: ImportJobSummary[] }> {
    const search = params.search?.trim()
    const where = and(
      params.statuses?.length ? inArray(importJobs.status, params.statuses) : undefined,
      search ? containsText(importJobs.organization, search) : undefined
    )
    const [jobs, total] = await Promise.all([
      this.db.select().from(importJobs).where(where).orderBy(desc(importJobs.createdAt), asc(importJobs.id))
        .limit(params.limit ?? 20).offset(params.skip ?? 0),
      this.db.$count(importJobs, where)
    ])
    return { total, jobs: jobs.map(toSummary) }
  }

  async markRunning(id: string): Promise<void> {
    await this.db.update(importJobs)
      .set({ status: 'running', startedAt: sql`coalesce(${importJobs.startedAt}, now())`, error: null })
      .where(eq(importJobs.id, asUuid(id)))
  }

  async markCompleted(id: string): Promise<void> {
    await this.db.update(importJobs).set({ status: 'completed', finishedAt: sql`now()` }).where(eq(importJobs.id, asUuid(id)))
  }

  async markFailed(id: string, error: string): Promise<void> {
    await this.db.update(importJobs).set({ status: 'failed', finishedAt: sql`now()`, error }).where(eq(importJobs.id, asUuid(id)))
  }

  async markCancelled(id: string): Promise<void> {
    await this.db.update(importJobs).set({ status: 'cancelled', finishedAt: sql`now()`, error: 'Cancelled by admin' })
      .where(and(eq(importJobs.id, asUuid(id)), inArray(importJobs.status, ['queued', 'running'])))
  }

  async cancelPendingItems(jobId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const cancelled = await tx.update(importJobItems)
        .set({ status: 'skipped', message: 'Cancelled', finishedAt: sql`coalesce(${importJobItems.finishedAt}, now())` })
        .where(and(eq(importJobItems.jobId, asUuid(jobId)), inArray(importJobItems.status, ['pending', 'running'])))
        .returning({ id: importJobItems.id })
      if (cancelled.length === 0) return
      await tx.update(importJobs).set({ skipped: sql`${importJobs.skipped} + ${cancelled.length}` })
        .where(eq(importJobs.id, asUuid(jobId)))
    })
  }

  async delete(id: string): Promise<void> {
    await this.db.delete(importJobs).where(eq(importJobs.id, asUuid(id)))
  }

  async createItems(jobId: string, items: CreateImportJobItemParams[]): Promise<void> {
    await this.db.transaction(async (tx) => {
      const updated = await tx.update(importJobs).set({ total: items.length })
        .where(eq(importJobs.id, asUuid(jobId))).returning({ id: importJobs.id })
      if (updated.length === 0) return
      for (const batch of chunk(items)) {
        await tx.insert(importJobItems).values(batch.map(item => ({
          ...item,
          jobId,
          finishedAt: (item.status ?? 'pending') === 'pending' ? null : sql`now()`
        })))
      }
    })
  }

  async markItemRunning(jobId: string, repositoryFullName: string): Promise<void> {
    await this.db.update(importJobItems)
      .set({ status: 'running', startedAt: sql`coalesce(${importJobItems.startedAt}, now())`, message: null })
      .where(itemOf(jobId, repositoryFullName))
  }

  async markItemFinished(jobId: string,
    repositoryFullName: string,
    status: Exclude<ImportJobItemStatus, 'pending' | 'running'>,
    updates: Partial<Omit<ImportJobItem, 'id' | 'repositoryFullName' | 'repositoryUrl' | 'status' | 'startedAt' | 'finishedAt'>>): Promise<void> {
    await this.db.transaction(async (tx) => {
      const finished = await tx.update(importJobItems).set({
        status,
        message: updates.message ?? null,
        systemName: updates.systemName ?? null,
        manifestsFound: updates.manifestsFound ?? 0,
        componentsAdded: updates.componentsAdded ?? 0,
        componentsUpdated: updates.componentsUpdated ?? 0,
        relationshipsCreated: updates.relationshipsCreated ?? 0,
        finishedAt: sql`now()`
      }).where(itemOf(jobId, repositoryFullName)).returning({ id: importJobItems.id })
      if (finished.length === 0) return
      await tx.update(importJobs).set({
        completed: sql`${importJobs.completed} + 1`,
        failed: status === 'failed' ? sql`${importJobs.failed} + 1` : undefined,
        skipped: status === 'skipped' ? sql`${importJobs.skipped} + 1` : undefined
      }).where(eq(importJobs.id, asUuid(jobId)))
    })
  }
}

function toSummary(job: JobRow): ImportJobSummary {
  const { type: _type, filters: _filters, dryRun: _dryRun, ...summary } = job
  return {
    ...summary,
    createdAt: job.createdAt.toISOString(),
    startedAt: toIso(job.startedAt),
    finishedAt: toIso(job.finishedAt)
  }
}

function toJob(job: JobRow, items: Array<typeof importJobItems.$inferSelect>): ImportJob {
  return {
    ...toSummary(job),
    type: job.type,
    filters: job.filters,
    dryRun: job.dryRun,
    items: items.map(({ jobId: _jobId, ...item }): ImportJobItem => ({
      ...item, startedAt: toIso(item.startedAt), finishedAt: toIso(item.finishedAt)
    }))
  }
}
