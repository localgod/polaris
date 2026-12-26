/** SQL shared by every query that has to respect policy exceptions or waivers. */
import { sql, type SQL } from 'drizzle-orm'
import type { ViolationType } from '../waiver.repository'

/**
 * A subquery for the exception that currently applies to a team or system.
 * One made for the exact environment wins over a general one, then the newest.
 * Without an environment, exceptions for any environment apply.
 */
export function activeException(match: { policyId: SQL; scope: 'team' | 'system'; scopeName: SQL; environment: SQL }): SQL {
  return sql`(
    select x.* from policy_exceptions x
    where x.policy_id = ${match.policyId} and x.scope = ${match.scope} and x.scope_name = ${match.scopeName}
      and x.revoked_at is null and x.expires_at > now()
      and (x.effective_date is null or x.effective_date <= now())
      and (${match.environment} is null or x.environment is null or x.environment = ${match.environment})
    order by x.environment nulls last, x.created_at desc, x.id
    limit 1
  )`
}

/** A subquery for the active waiver of a violation, the longest-lasting first. */
export function activeWaiver(type: ViolationType, naturalKey: SQL): SQL {
  return sql`(
    select w.id, w.reason, w.expires_at from waivers w join violations v on v.id = w.violation_id
    where v.type = ${type} and v.natural_key = ${naturalKey} and w.revoked_at is null and w.expires_at > now()
    order by w.expires_at desc, w.id
    limit 1
  )`
}

/** Must match violationKey() in violation.repository.ts. */
export const licenseViolationKey = (system: SQL, component: SQL, license: SQL) =>
  sql`${system} || '|' || ${component} || '|' || ${license}`
export const complianceViolationKey = (team: SQL, technology: SQL) => sql`${team} || '|' || ${technology}`
