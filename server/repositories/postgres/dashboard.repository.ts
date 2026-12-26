import { sql } from 'drizzle-orm'
import { PgRepository } from './base.repository'

export interface DashboardCounts {
  technologies: number
  systems: number
  components: number
  versionConstraints: number
  criticality: { critical: number; high: number; medium: number; low: number }
  licenses: { total: number; permissive: number; copyleft: number }
  lifecycle: { unsupported: number; approaching: number; systems: number }
}

/** Replaces the queries that server/api/dashboard.get.ts sends straight to Neo4j. */
export class PgDashboardRepository extends PgRepository {
  /** Components counts packages used directly, however many versions there are of each. */
  async getCounts(): Promise<DashboardCounts> {
    const [row] = await this.db.execute<{ counts: DashboardCounts }>(sql`
      select json_build_object(
        'technologies', (select count(*) from technologies),
        'systems', (select count(*) from systems),
        'versionConstraints', (select count(*) from version_constraints),
        'components', (
          select count(*) from (
            select distinct coalesce(c.package_manager, 'unknown'), coalesce(c."group", ''), c.name
            from components c join system_components u on u.component_id = c.id and u.is_direct
          ) packages
        ),
        'criticality', (
          select json_build_object(
            'critical', count(*) filter (where lower(business_criticality) = 'critical'),
            'high', count(*) filter (where lower(business_criticality) = 'high'),
            'medium', count(*) filter (where lower(business_criticality) = 'medium'),
            'low', count(*) filter (where lower(business_criticality) = 'low')
          ) from systems
        ),
        'licenses', (
          select json_build_object(
            'total', count(*),
            'permissive', count(*) filter (where category = 'permissive'),
            'copyleft', count(*) filter (where category = 'copyleft')
          ) from licenses
        ),
        'lifecycle', (
          select json_build_object(
            'unsupported', count(distinct h.component_id) filter (where h.eol_status = 'unsupported'),
            'approaching', count(distinct h.component_id) filter (where h.eol_status = 'approaching_eol'),
            'systems', count(distinct u.system_id)
          )
          from health_snapshots h
          left join system_components u on u.component_id = h.component_id and u.is_direct
          where h.eol_status in ('unsupported', 'approaching_eol')
        )
      ) as counts
    `)
    return row!.counts
  }
}
