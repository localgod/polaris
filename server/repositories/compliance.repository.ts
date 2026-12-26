import { sql } from 'drizzle-orm'
import { BaseRepository } from './base.repository'
import { activeException, activeWaiver, complianceViolationKey } from './governance-sql'

export interface ComplianceViolation {
  team: string
  technology: string
  type: string
  systemCount: number
  systems: string[]
  violationType: string
  notes: string | null
  migrationTarget: string | null
  waiver: { id: string; reason: string; expiresAt: string } | null
}

/**
 * Repository for compliance-related data access
 */
export interface ComplianceViolationFilters {
  /** Restrict to technologies used via direct dependencies only */
  directOnly?: boolean
  /** Restrict to technologies used via dependencies with this scope */
  depScope?: string
  /** Include violations with an active waiver (excluded by default) */
  includeWaived?: boolean
}


type Row = {
  team: string; technology: string; type: string; system_count: number; systems: string[]; eliminated: boolean
  notes: string | null; migration_target: string | null
  waiver_id: string | null; waiver_reason: string | null; waiver_expires_at: string | null
}

export class ComplianceRepository extends BaseRepository {
  /**
   * Teams using a technology that has no policy ('unapproved') or that should
   * be eliminated ('eliminated'). Exceptions are resolved for each system,
   * because they can be limited to one environment.
   */
  async findViolations(filters: ComplianceViolationFilters = {}): Promise<ComplianceViolation[]> {
    const rows = await this.db.execute<Row>(sql`
      with used as (
        select distinct s.owner_team_id as team_id, c.technology_id, s.name as system, s.environment
        from systems s
        join system_components u on u.system_id = s.id
        join components c on c.id = u.component_id
        where s.owner_team_id is not null and c.technology_id is not null
          ${filters.directOnly ? sql`and u.is_direct` : sql``}
          ${filters.depScope ? sql`and u.scope = ${filters.depScope}` : sql``}
      ), resolved as (
        select t.name as team, tech.name as technology, tech.type, usage.system_count,
          array_agg(used.system order by used.system) as systems,
          bool_or(coalesce(e.time, p.time) is null or coalesce(e.time, p.time) = 'eliminate') as violated,
          coalesce(bool_or(coalesce(e.time, p.time) = 'eliminate'), false) as eliminated,
          p.rationale as notes, p.migration_target
        from team_technology_usage usage
        join teams t on t.id = usage.team_id
        join technologies tech on tech.id = usage.technology_id
        join used on used.team_id = usage.team_id and used.technology_id = usage.technology_id
        left join technology_policies p on p.technology_id = tech.id and p.status = 'active'
        left join lateral ${activeException({
          policyId: sql`p.id`, scope: 'team', scopeName: sql`t.name`, environment: sql`used.environment`
        })} e on true
        group by t.name, tech.name, tech.type, usage.system_count, p.id
      )
      select r.*, w.id as waiver_id, w.reason as waiver_reason, w.expires_at as waiver_expires_at
      from resolved r
      left join lateral ${activeWaiver('compliance', complianceViolationKey(sql`r.team`, sql`r.technology`))} w on true
      where r.violated ${filters.includeWaived ? sql`` : sql`and w.id is null`}
      order by r.system_count desc, r.team, r.technology
    `)

    return rows.map(row => ({
      team: row.team,
      technology: row.technology,
      type: row.type,
      systemCount: row.system_count,
      systems: row.systems,
      violationType: row.eliminated ? 'eliminated' : 'unapproved',
      notes: row.notes,
      migrationTarget: row.migration_target,
      waiver: row.waiver_id
        ? { id: row.waiver_id, reason: row.waiver_reason!, expiresAt: new Date(row.waiver_expires_at!).toISOString() }
        : null
    }))
  }
}
