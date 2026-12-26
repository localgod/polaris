import { and, asc, desc, eq, getTableColumns, inArray, notExists, sql } from 'drizzle-orm'
import { advisories, componentAdvisories, components, healthRefreshJobItems, healthRefreshJobs, healthSnapshots } from '../database/schema'
import type { HealthDashboardSummary } from '~~/types/api'
import { asUuid, chunk, containsText, BaseRepository, toIso } from './base.repository'

export type HealthRefreshJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled'

export type HealthRefreshJobItemStatus = 'pending' | 'running' | 'refreshed' | 'failed' | 'skipped'

export type HealthRefreshTrigger = 'sbom_import' | 'scheduled' | 'manual'

export interface HealthRefreshJob {
  id: string
  status: HealthRefreshJobStatus
  trigger: HealthRefreshTrigger
  systemName: string | null
  totalItems: number
  completedItems: number
  failedItems: number
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  error: string | null
  correlationId: string | null
  items: HealthRefreshJobItem[]
}

export interface HealthRefreshJobItem {
  id: string
  componentPurl: string
  componentName: string
  componentVersion: string
  packageManager: string | null
  status: HealthRefreshJobItemStatus
  failedSources: string[]
  failedFields: string[]
  errorSummary: string | null
  startedAt: string | null
  finishedAt: string | null
}

export interface AdvisorySnapshot {
  id: string
  aliases: string[]
  summary: string | null
  cvssVector: string | null
  cvssScore: number | null
  advisoryUrl: string
  publishedAt: string | null
  modifiedAt: string | null
  source: 'OSV.dev'
}

export interface HealthSnapshotUpdate {
  componentPurl: string
  componentName: string
  values: Record<string, unknown>
  advisories?: AdvisorySnapshot[]
}

export interface HealthRefreshJobSummary {
  id: string
  status: HealthRefreshJobStatus
  trigger: HealthRefreshTrigger
  systemName: string | null
  totalItems: number
  completedItems: number
  failedItems: number
  createdAt: string
  startedAt: string | null
  finishedAt: string | null
  error: string | null
}

export interface FindAllHealthRefreshJobsParams {
  skip?: number
  limit?: number
  statuses?: HealthRefreshJobStatus[]
  search?: string
}


type JobRow = typeof healthRefreshJobs.$inferSelect
type ItemRow = typeof healthRefreshJobItems.$inferSelect

const itemOf = (jobId: string, itemId: string) =>
  and(eq(healthRefreshJobItems.jobId, asUuid(jobId)), eq(healthRefreshJobItems.id, asUuid(itemId)))

export class HealthRefreshRepository extends BaseRepository {
  async getDashboardSummary(staleAfterDays = 7): Promise<HealthDashboardSummary> {
    const [vulnerabilityExposure, advisoryHotspots, refreshCoverage, criticalSystemsAtRisk, eolExposure] = await Promise.all([
      this.getVulnerabilityExposure(),
      this.getAdvisoryHotspots(),
      this.getRefreshCoverage(staleAfterDays),
      this.getCriticalSystemsAtRisk(),
      this.getEolExposure()
    ])
    return { vulnerabilityExposure, advisoryHotspots, refreshCoverage, criticalSystemsAtRisk, eolExposure }
  }

  async enqueueForSystem(systemName: string, correlationId: string | null = null, trigger: HealthRefreshTrigger = 'sbom_import'): Promise<string> {
    return await this.enqueue(trigger, systemName, correlationId)
  }

  async enqueueAll(trigger: HealthRefreshTrigger = 'scheduled'): Promise<string> {
    return await this.enqueue(trigger, null, null)
  }

  /** The oldest queued job. Two callers never get the same one. */
  async claimNextQueuedJob(): Promise<string | null> {
    const next = this.db.select({ id: healthRefreshJobs.id }).from(healthRefreshJobs)
      .where(eq(healthRefreshJobs.status, 'queued'))
      .orderBy(healthRefreshJobs.createdAt, healthRefreshJobs.id)
      .limit(1).for('update', { skipLocked: true })
    const [job] = await this.db.update(healthRefreshJobs)
      .set({ status: 'running', startedAt: sql`coalesce(${healthRefreshJobs.startedAt}, now())`, error: null })
      .where(eq(healthRefreshJobs.id, sql`(${next})`))
      .returning({ id: healthRefreshJobs.id })
    return job?.id ?? null
  }

  async findById(id: string): Promise<HealthRefreshJob | null> {
    const [job] = await this.db.select().from(healthRefreshJobs).where(eq(healthRefreshJobs.id, asUuid(id)))
    if (!job) return null
    const items = await this.db.select().from(healthRefreshJobItems).where(eq(healthRefreshJobItems.jobId, job.id))
      .orderBy(healthRefreshJobItems.componentName, healthRefreshJobItems.componentVersion, healthRefreshJobItems.id)
    return { ...toSummary(job), correlationId: job.correlationId, items: items.map(toItem) }
  }

  async getStatus(id: string): Promise<HealthRefreshJobStatus | null> {
    const [job] = await this.db.select({ status: healthRefreshJobs.status }).from(healthRefreshJobs)
      .where(eq(healthRefreshJobs.id, asUuid(id)))
    return job?.status ?? null
  }

  async findAll(params: FindAllHealthRefreshJobsParams = {}): Promise<{ total: number; jobs: HealthRefreshJobSummary[] }> {
    const search = params.search?.trim()
    const where = and(
      params.statuses?.length ? inArray(healthRefreshJobs.status, params.statuses) : undefined,
      search ? containsText(healthRefreshJobs.systemName, search) : undefined
    )
    const [jobs, total] = await Promise.all([
      this.db.select().from(healthRefreshJobs).where(where)
        .orderBy(desc(healthRefreshJobs.createdAt), asc(healthRefreshJobs.id))
        .limit(params.limit ?? 20).offset(params.skip ?? 0),
      this.db.$count(healthRefreshJobs, where)
    ])
    return { total, jobs: jobs.map(toSummary) }
  }

  async getPendingItems(jobId: string, limit = 25): Promise<HealthRefreshJobItem[]> {
    const items = await this.db.select().from(healthRefreshJobItems)
      .where(and(eq(healthRefreshJobItems.jobId, asUuid(jobId)), eq(healthRefreshJobItems.status, 'pending')))
      .orderBy(healthRefreshJobItems.componentName, healthRefreshJobItems.componentVersion, healthRefreshJobItems.id)
      .limit(limit)
    return items.map(toItem)
  }

  async markItemRunning(jobId: string, itemId: string): Promise<void> {
    await this.db.update(healthRefreshJobItems)
      .set({ status: 'running', startedAt: sql`coalesce(${healthRefreshJobItems.startedAt}, now())`, errorSummary: null })
      .where(itemOf(jobId, itemId))
  }

  async markItemFinished(jobId: string,
    itemId: string,
    status: Exclude<HealthRefreshJobItemStatus, 'pending' | 'running'>,
    updates: {
      failedSources?: string[]
      failedFields?: string[]
      errorSummary?: string | null
    } = {}): Promise<void> {
    await this.db.transaction(async (tx) => {
      const finished = await tx.update(healthRefreshJobItems).set({
        status,
        failedSources: updates.failedSources ?? [],
        failedFields: updates.failedFields ?? [],
        errorSummary: updates.errorSummary ?? null,
        finishedAt: sql`now()`
      }).where(itemOf(jobId, itemId)).returning({ id: healthRefreshJobItems.id })
      if (finished.length === 0) return
      await tx.update(healthRefreshJobs).set({
        completedItems: sql`${healthRefreshJobs.completedItems} + 1`,
        failedItems: status === 'failed' ? sql`${healthRefreshJobs.failedItems} + 1` : undefined
      }).where(eq(healthRefreshJobs.id, asUuid(jobId)))
    })
  }

  async markJobCompletedIfDone(jobId: string): Promise<void> {
    const items = eq(healthRefreshJobItems.jobId, healthRefreshJobs.id)
    await this.db.update(healthRefreshJobs).set({
      status: 'completed',
      finishedAt: sql`now()`,
      completedItems: sql`(select count(*) from ${healthRefreshJobItems} where ${items})`
    }).where(and(
      eq(healthRefreshJobs.id, asUuid(jobId)),
      notExists(this.db.select({ one: sql`1` }).from(healthRefreshJobItems)
        .where(and(items, inArray(healthRefreshJobItems.status, ['pending', 'running']))))
    ))
  }

  async markJobFailed(jobId: string, error: string): Promise<void> {
    await this.db.update(healthRefreshJobs).set({ status: 'failed', finishedAt: sql`now()`, error })
      .where(eq(healthRefreshJobs.id, asUuid(jobId)))
  }

  async markCancelled(id: string): Promise<void> {
    await this.db.update(healthRefreshJobs).set({ status: 'cancelled', finishedAt: sql`now()`, error: 'Cancelled by admin' })
      .where(and(eq(healthRefreshJobs.id, asUuid(id)), inArray(healthRefreshJobs.status, ['queued', 'running'])))
  }

  async cancelPendingItems(jobId: string): Promise<void> {
    await this.db.update(healthRefreshJobItems)
      .set({ status: 'skipped', finishedAt: sql`coalesce(${healthRefreshJobItems.finishedAt}, now())` })
      .where(and(eq(healthRefreshJobItems.jobId, asUuid(jobId)), inArray(healthRefreshJobItems.status, ['pending', 'running'])))
  }

  async delete(id: string): Promise<void> {
    await this.db.delete(healthRefreshJobs).where(eq(healthRefreshJobs.id, asUuid(id)))
  }

  /** Values that aren't given keep what the source last reported. Advisories, when given, replace the old ones. */
  async upsertHealthSnapshot(update: HealthSnapshotUpdate): Promise<void> {
    const values = snapshotValues(update.values)
    if (Object.keys(values).length === 0 && update.advisories === undefined) return

    await this.db.transaction(async (tx) => {
      const [component] = await tx.select({ id: components.id }).from(components)
        .where(eq(components.purl, update.componentPurl)).for('key share')
      if (!component) return

      const insert = tx.insert(healthSnapshots).values({ ...values, componentId: component.id })
      await (Object.keys(values).length === 0
        ? insert.onConflictDoNothing()
        : insert.onConflictDoUpdate({ target: healthSnapshots.componentId, set: values }))
      if (update.advisories === undefined) return

      await tx.delete(componentAdvisories).where(eq(componentAdvisories.componentId, component.id))
      // Sorted, so that jobs updating the same advisories can't deadlock.
      const found = [...new Map(update.advisories.map(advisory => [advisory.id, advisory])).values()]
        .sort((a, b) => (a.id < b.id ? -1 : 1))
      for (const advisory of found) {
        const row = {
          ...advisory,
          publishedAt: advisory.publishedAt ? new Date(advisory.publishedAt) : null,
          modifiedAt: advisory.modifiedAt ? new Date(advisory.modifiedAt) : null
        }
        await tx.insert(advisories).values(row).onConflictDoUpdate({ target: advisories.id, set: row })
      }
      for (const batch of chunk(found)) {
        await tx.insert(componentAdvisories).values(batch.map(({ id }) => ({ componentId: component.id, advisoryId: id })))
      }
    })
  }

  /** One item for every component in use, by the given system or by any. */
  private async enqueue(trigger: HealthRefreshTrigger, systemName: string | null, correlationId: string | null): Promise<string> {
    return await this.db.transaction(async (tx) => {
      const [job] = await tx.insert(healthRefreshJobs).values({ trigger, systemName, correlationId }).returning({ id: healthRefreshJobs.id })
      const { count } = await tx.execute(sql`
        insert into health_refresh_job_items (job_id, component_purl, component_name, component_version, package_manager)
        select ${job!.id}, c.purl, c.name, c.version, c.package_manager
        from components c
        where c.purl is not null and exists (
          select 1 from system_components u join systems s on s.id = u.system_id
          where u.component_id = c.id ${systemName === null ? sql`` : sql`and s.name = ${systemName}`}
        )
      `)
      await tx.update(healthRefreshJobs).set({ totalItems: count }).where(eq(healthRefreshJobs.id, job!.id))
      return job!.id
    })
  }

  private async getVulnerabilityExposure(): Promise<HealthDashboardSummary['vulnerabilityExposure']> {
    const [row] = await this.db.execute<HealthDashboardSummary['vulnerabilityExposure']>(sql`
      select
        (count(*) filter (where vulnerability_total > 0))::int as "vulnerableComponents",
        (count(*) filter (where vulnerability_critical > 0))::int as "criticalComponents",
        (count(*) filter (where vulnerability_high > 0))::int as "highComponents",
        coalesce(sum(vulnerability_critical), 0)::int as "criticalVulnerabilities",
        coalesce(sum(vulnerability_high), 0)::int as "highVulnerabilities",
        (
          select count(distinct u.system_id)::int from system_components u
          join health_snapshots h on h.component_id = u.component_id
          where u.is_direct and h.vulnerability_total > 0
        ) as "affectedSystems"
      from health_snapshots
    `)
    return { ...row! }
  }

  private async getAdvisoryHotspots(): Promise<HealthDashboardSummary['advisoryHotspots']> {
    const rows = await this.db.execute<HealthDashboardSummary['advisoryHotspots'][number]>(sql`
      select a.id, a.aliases, a.summary, a.cvss_score as "cvssScore",
        count(distinct ca.component_id)::int as "affectedComponents",
        count(distinct u.system_id)::int as "affectedSystems"
      from advisories a
      join component_advisories ca on ca.advisory_id = a.id
      left join system_components u on u.component_id = ca.component_id and u.is_direct
      group by a.id
      order by "affectedSystems" desc, "affectedComponents" desc, coalesce(a.cvss_score, 0) desc, a.id
      limit 3
    `)
    return [...rows]
  }

  private async getRefreshCoverage(staleAfterDays: number): Promise<HealthDashboardSummary['refreshCoverage']> {
    // least() ignores nulls, i.e. sources that were never checked.
    const [row] = await this.db.execute<HealthDashboardSummary['refreshCoverage']>(sql`
      select
        count(*)::int as "totalComponents",
        count(refresh.oldest)::int as "refreshedComponents",
        (count(*) filter (where refresh.oldest < now() - make_interval(days => ${staleAfterDays})))::int as "staleComponents",
        (count(*) - count(refresh.oldest))::int as "neverCheckedComponents",
        (
          select count(*)::int from health_refresh_job_items i
          where i.status = 'failed' and (i.finished_at is null or i.finished_at >= now() - interval '1 day')
        ) as "failedItems"
      from (select distinct component_id from system_components where is_direct) direct
      left join lateral (
        select least(h.eol_refreshed_at, h.vulnerability_refreshed_at, h.maintenance_refreshed_at, h.security_score_refreshed_at) as oldest
        from health_snapshots h where h.component_id = direct.component_id
      ) refresh on true
    `)
    return { ...row! }
  }

  private async getCriticalSystemsAtRisk(): Promise<HealthDashboardSummary['criticalSystemsAtRisk']> {
    const [row] = await this.db.execute<HealthDashboardSummary['criticalSystemsAtRisk']>(sql`
      select
        count(distinct s.id)::int as systems,
        (count(distinct s.id) filter (where lower(s.business_criticality) = 'critical'))::int as "criticalSystems",
        (count(distinct s.id) filter (where lower(s.business_criticality) = 'high'))::int as "highSystems",
        count(distinct u.component_id)::int as "affectedComponents"
      from systems s
      join system_components u on u.system_id = s.id and u.is_direct
      join health_snapshots h on h.component_id = u.component_id
      where lower(s.business_criticality) in ('critical', 'high')
        and (h.vulnerability_critical > 0 or h.eol_status = 'unsupported' or h.is_deprecated)
    `)
    return { ...row! }
  }

  private async getEolExposure(): Promise<HealthDashboardSummary['eolExposure']> {
    type Item = HealthDashboardSummary['eolExposure']['topItems'][number]
    const rows = await this.db.execute<Item & { total: number }>(sql`
      with unsupported as (
        select c.id, coalesce(t.name, c.name) as name, c.version, u.system_id
        from health_snapshots h
        join components c on c.id = h.component_id
        join system_components u on u.component_id = c.id and u.is_direct
        left join technologies t on t.id = c.technology_id
        where h.eol_status = 'unsupported'
      )
      select name, version, count(distinct system_id)::int as "systemCount",
        (select count(distinct id)::int from unsupported) as total
      from unsupported
      group by name, version
      order by "systemCount" desc, name, version
      limit 5
    `)
    return { total: rows[0]?.total ?? 0, topItems: rows.map(({ total: _total, ...item }) => item) }
  }
}

/** Check the names and turn timestamps into dates. Drizzle would silently skip a name it doesn't know. */
function snapshotValues(values: Record<string, unknown>): Partial<typeof healthSnapshots.$inferInsert> {
  const columns = getTableColumns(healthSnapshots)
  return Object.fromEntries(Object.entries(values).filter(([, value]) => value !== undefined).map(([name, value]) => {
    if (!(name in columns) || name === 'componentId') throw new Error(`Unknown health snapshot value '${name}'`)
    return [name, name.endsWith('RefreshedAt') && typeof value === 'string' ? new Date(value) : value]
  }))
}

function toSummary(job: JobRow): HealthRefreshJobSummary {
  const { correlationId: _correlationId, ...summary } = job
  return {
    ...summary,
    createdAt: job.createdAt.toISOString(),
    startedAt: toIso(job.startedAt),
    finishedAt: toIso(job.finishedAt)
  }
}

function toItem({ jobId: _jobId, ...item }: ItemRow): HealthRefreshJobItem {
  return { ...item, startedAt: toIso(item.startedAt), finishedAt: toIso(item.finishedAt) }
}
