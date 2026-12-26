import { getCurrentUser } from '../utils/auth'
import { versionConstraintService } from '../services/singletons'
import { DashboardRepository } from '../repositories/dashboard.repository'
import { LicenseRepository } from '../repositories/license.repository'
import { cachedFetch } from '../utils/cache'

export default defineEventHandler(async (event) => {
  const user = await getCurrentUser(event)

  return await cachedFetch(
    `dashboard:v1:${user ? 'authenticated' : 'anonymous'}`,
    () => buildDashboardSummary(user !== null),
    30
  )
})

/** Violation counts are only for signed-in users; anonymous visitors see zero. */
async function buildDashboardSummary(includeViolations: boolean) {
  const [counts, licenseViolations, violations] = await Promise.all([
    new DashboardRepository().getCounts(),
    includeViolations
      ? new LicenseRepository().findViolations({ directOnly: true, limit: 0 }).then(result => result.total)
      : 0,
    includeViolations
      ? versionConstraintService.getViolations({ directOnly: true })
      : { count: 0, summary: { critical: 0, error: 0, warning: 0, info: 0 } }
  ])

  return {
    success: true,
    data: {
      counts: {
        technologies: counts.technologies,
        systems: counts.systems,
        components: counts.components,
        versionConstraints: counts.versionConstraints,
        violations: violations.count,
        licenseViolations
      },
      criticality: counts.criticality,
      licenses: { ...counts.licenses, disallowed: licenseViolations },
      violations: {
        total: violations.count,
        critical: violations.summary.critical,
        error: violations.summary.error,
        warning: violations.summary.warning
      },
      lifecycle: counts.lifecycle
    }
  }
}
