import { and, asc, count, eq, exists, inArray, or, sql, type SQL } from 'drizzle-orm'
import { componentLicenses, components, licenses, systemComponents, technologies } from '../database/schema'
import type { DbTransaction } from '../utils/db'
import type { BusinessCriticality, SystemEnvironment } from '~~/types/api'
import { containsText, orderByFrom, BaseRepository, toIso } from './base.repository'
import { activeWaiver, licenseViolationKey } from './governance-sql'

export interface License {
  id: string
  name: string
  spdxId: string
  osiApproved: boolean | null
  url: string | null
  category: string | null
  text: string | null
  deprecated: boolean
  allowed: boolean
  createdAt: string
  updatedAt: string
  componentCount?: number
}

export interface LicenseComponent {
  name: string
  version: string
  packageManager: string
  type: string | null
  purl: string | null
  systemCount: number
  technologyName: string | null
}

export interface LicenseViolation {
  teamName: string
  systemName: string
  systemBusinessCriticality: BusinessCriticality | null
  systemEnvironment: SystemEnvironment | null
  componentName: string
  componentVersion: string
  componentPurl: string | null
  licenseId: string
  licenseName: string
  licenseCategory: string | null
  waiver: { id: string; reason: string; expiresAt: string } | null
}

export interface LicenseFilters {
  category?: string
  osiApproved?: boolean
  deprecated?: boolean
  allowed?: boolean
  search?: string
  /** Restrict to licenses used by at least one direct dependency (USES {isDirect: true}) */
  directOnly?: boolean
  limit?: number
  offset?: number
  sortBy?: string
  sortOrder?: 'asc' | 'desc'
}

export interface LicenseViolationFilters {
  search?: string
  /** Restrict to direct dependencies only (USES {isDirect: true}) */
  directOnly?: boolean
  /** Restrict to a specific dependency scope on the USES edge */
  depScope?: string
  /** Include violations with an active waiver (excluded by default) */
  includeWaived?: boolean
  limit?: number
  offset?: number
  sortBy?: string
  sortOrder?: 'asc' | 'desc'
}


const usedByDirectly = sql`exists (
  select 1 from system_components u where u.component_id = cl.component_id and u.is_direct
)`
const componentCount = (directOnly?: boolean) => sql<number>`(
  select count(*)::int from component_licenses cl
  where cl.license_id = "licenses"."id" ${directOnly ? sql`and ${usedByDirectly}` : sql``}
)`

const sortableViolations = {
  componentName: sql`comp.name`,
  componentVersion: sql`comp.version`,
  licenseId: sql`license.id`,
  systemName: sql`sys.name`,
  teamName: sql`team.name`
}

type ViolationRow = {
  team_name: string; system_name: string; business_criticality: string | null; environment: string | null
  component_name: string; component_version: string; component_purl: string | null
  license_id: string; license_name: string; license_category: string | null
  waiver_id: string | null; waiver_reason: string | null; waiver_expires_at: string | null
}

export class LicenseRepository extends BaseRepository {
  async count(filters: LicenseFilters = {}): Promise<number> {
    return await this.db.$count(licenses, this.matching(filters))
  }

  /** With directOnly, both the list and the counts cover direct dependencies only. */
  async findAll(filters: LicenseFilters = {}): Promise<License[]> {
    const used = componentCount(filters.directOnly)
    const sortable = {
      spdxId: licenses.id,
      name: licenses.name,
      category: licenses.category,
      osiApproved: licenses.osiApproved,
      status: licenses.allowed,
      componentCount: used
    }
    const query = this.db.select({ row: licenses, componentCount: used }).from(licenses)
      .where(this.matching(filters))
      .orderBy(orderByFrom(filters, sortable, sql`${used} desc`), licenses.id)
      .$dynamic()
    const rows = await (filters.limit === undefined ? query : query.limit(filters.limit).offset(filters.offset ?? 0))
    return rows.map(toLicense)
  }

  async findById(id: string): Promise<License | null> {
    const [found] = await this.db.select({ row: licenses, componentCount: componentCount() }).from(licenses)
      .where(eq(licenses.id, id))
    return found ? toLicense(found) : null
  }

  async exists(id: string): Promise<boolean> {
    return await this.db.$count(licenses, eq(licenses.id, id)) > 0
  }

  async getStatistics(): Promise<{ total: number; byCategory: Record<string, number>; osiApproved: number; deprecated: number }> {
    const rows = await this.db.select({
      category: licenses.category,
      total: count(),
      osiApproved: sql<number>`(count(*) filter (where ${licenses.osiApproved}))::int`,
      deprecated: sql<number>`(count(*) filter (where ${licenses.deprecated}))::int`
    }).from(licenses).groupBy(licenses.category).orderBy(licenses.category)

    const sum = (field: 'total' | 'osiApproved' | 'deprecated') => rows.reduce((total, row) => total + row[field], 0)
    return {
      total: sum('total'),
      byCategory: Object.fromEntries(rows.flatMap(row => row.category ? [[row.category, row.total]] : [])),
      osiApproved: sum('osiApproved'),
      deprecated: sum('deprecated')
    }
  }

  async updateAllowedStatus(id: string, allowed: boolean, userId?: string, realUserId?: string | null): Promise<boolean> {
    return await this.db.transaction(async tx => await this.setAllowed(tx, [id], allowed, userId, realUserId) > 0)
  }

  async getAllowedLicenses(): Promise<License[]> {
    return await this.findAll({ allowed: true })
  }

  /** Update every licence, or none if any of them doesn't exist. */
  async bulkUpdateAllowedStatus(licenseIds: string[], allowed: boolean, userId?: string, realUserId?: string | null): Promise<number> {
    if (licenseIds.length === 0) return 0
    const ids = [...new Set(licenseIds)]
    return await this.db.transaction(async (tx) => {
      const updated = await this.setAllowed(tx, ids, allowed, userId, realUserId)
      if (updated !== ids.length) throw new Error('One or more licenses not found')
      return updated
    })
  }

  async findComponentsByLicenseId(licenseId: string, limit = 50, offset = 0): Promise<{ data: LicenseComponent[]; total: number }> {
    const [rows, total] = await Promise.all([
      this.db.select({
        name: components.name,
        version: components.version,
        packageManager: components.packageManager,
        type: components.type,
        purl: components.purl,
        systemCount: sql<number>`(select count(*)::int from ${systemComponents} where ${systemComponents.componentId} = ${components.id})`,
        technologyName: technologies.name
      }).from(componentLicenses)
        .innerJoin(components, eq(components.id, componentLicenses.componentId))
        .leftJoin(technologies, eq(technologies.id, components.technologyId))
        .where(eq(componentLicenses.licenseId, licenseId))
        .orderBy(asc(components.packageManager), components.name, components.version, components.id)
        .limit(limit).offset(offset),
      this.db.$count(componentLicenses, eq(componentLicenses.licenseId, licenseId))
    ])
    return { data: rows.map(row => ({ ...row, packageManager: row.packageManager as string })), total }
  }

  /** A licence nobody has reviewed counts as not allowed (ADR-0005). */
  async findViolations(filters: LicenseViolationFilters = {}): Promise<{ data: LicenseViolation[]; total: number }> {
    const contains = (column: SQL) => sql`position(lower(${filters.search}) in lower(${column})) > 0`
    const from = sql`
      from systems sys
      join teams team on team.id = sys.owner_team_id
      join system_components u on u.system_id = sys.id
      join components comp on comp.id = u.component_id
      join component_licenses cl on cl.component_id = comp.id
      join licenses license on license.id = cl.license_id
      left join lateral ${activeWaiver('license', licenseViolationKey(
        sql`sys.name`, sql`coalesce(comp.purl, comp.name || '@' || comp.version)`, sql`license.id`
      ))} w on true
      where license.allowed is not true
        ${filters.directOnly ? sql`and u.is_direct` : sql``}
        ${filters.depScope ? sql`and u.scope = ${filters.depScope}` : sql``}
        ${filters.includeWaived ? sql`` : sql`and w.id is null`}
        ${filters.search
          ? sql`and (${contains(sql`comp.name`)} or ${contains(sql`license.id`)} or ${contains(sql`sys.name`)} or ${contains(sql`team.name`)})`
          : sql``}`
    const page = filters.limit === undefined ? sql`` : sql`limit ${filters.limit} offset ${filters.offset ?? 0}`

    const [rows, counted] = await Promise.all([
      this.db.execute<ViolationRow>(sql`
        select team.name as team_name, sys.name as system_name, sys.business_criticality, sys.environment,
          comp.name as component_name, comp.version as component_version, comp.purl as component_purl,
          license.id as license_id, license.name as license_name, license.category as license_category,
          w.id as waiver_id, w.reason as waiver_reason, w.expires_at as waiver_expires_at
        ${from}
        order by ${orderByFrom(filters, sortableViolations, sql`team.name, sys.name, comp.name`)},
          team.name, sys.name, comp.name, comp.version, comp.id, license.id
        ${page}
      `),
      this.db.execute<{ total: number }>(sql`select count(*)::int as total ${from}`)
    ])
    return {
      data: rows.map(row => ({
        teamName: row.team_name,
        systemName: row.system_name,
        systemBusinessCriticality: row.business_criticality as BusinessCriticality | null,
        systemEnvironment: row.environment as SystemEnvironment | null,
        componentName: row.component_name,
        componentVersion: row.component_version,
        componentPurl: row.component_purl,
        licenseId: row.license_id,
        licenseName: row.license_name,
        licenseCategory: row.license_category,
        waiver: row.waiver_id
          ? { id: row.waiver_id, reason: row.waiver_reason!, expiresAt: new Date(row.waiver_expires_at!).toISOString() }
          : null
      })),
      total: counted[0]!.total
    }
  }

  private matching(filters: LicenseFilters): SQL | undefined {
    return and(
      filters.category ? eq(licenses.category, filters.category) : undefined,
      filters.osiApproved === undefined ? undefined : eq(licenses.osiApproved, filters.osiApproved),
      filters.deprecated === undefined ? undefined : eq(licenses.deprecated, filters.deprecated),
      filters.allowed === undefined ? undefined : filters.allowed ? eq(licenses.allowed, true) : sql`${licenses.allowed} is not true`,
      filters.search ? or(containsText(licenses.id, filters.search), containsText(licenses.name, filters.search)) : undefined,
      filters.directOnly
        ? exists(this.db.select({ one: sql`1` }).from(componentLicenses)
            .innerJoin(systemComponents, eq(systemComponents.componentId, componentLicenses.componentId))
            .where(and(eq(componentLicenses.licenseId, licenses.id), eq(systemComponents.isDirect, true))))
        : undefined
    )
  }

  /** Update and audit the licences that exist, returning how many there were. */
  private async setAllowed(
    tx: DbTransaction, ids: string[], allowed: boolean, userId?: string, realUserId?: string | null
  ): Promise<number> {
    const found = await tx.select({ id: licenses.id, name: licenses.name, allowed: licenses.allowed }).from(licenses)
      .where(inArray(licenses.id, ids)).orderBy(licenses.id).for('update')
    if (found.length === 0) return 0

    await tx.update(licenses).set({ allowed, updatedAt: sql`now()` }).where(inArray(licenses.id, ids))
    await this.auditBestEffort(tx, found.map(license => ({
      operation: allowed ? 'ENABLE' : 'DISABLE',
      entityType: 'License',
      entityId: license.id,
      entityLabel: license.name,
      previousStatus: license.allowed ? 'enabled' : 'disabled',
      newStatus: allowed ? 'enabled' : 'disabled',
      changedFields: ['allowed'],
      source: 'API',
      userId,
      realUserId
    })))
    return found.length
  }
}

function toLicense({ row, componentCount }: { row: typeof licenses.$inferSelect; componentCount: number }): License {
  return {
    id: row.id,
    name: row.name as string,
    spdxId: row.spdxId as string,
    osiApproved: row.osiApproved,
    url: row.url,
    category: row.category,
    text: row.text,
    deprecated: row.deprecated ?? false,
    allowed: row.allowed ?? false,
    createdAt: toIso(row.createdAt) ?? '',
    updatedAt: toIso(row.updatedAt) ?? '',
    componentCount
  }
}
