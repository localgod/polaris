/** Small builders for Postgres repository specs. Each inserts one row and returns its id. */
import { eq } from 'drizzle-orm'
import {
  componentDependencies, componentLicenses, components, licenses, systemComponents, systems, teams, technologies, technologyPolicies
} from '../../server/database/schema'
import type { Db } from '../../server/utils/db'

type Usage = { scope?: string | null; isDirect?: boolean }

/** Replaced by the first real component a spec gives the technology. */
const standIn = (technology: string) => `stand-in-${technology}`

export function factories(db: () => Db) {
  const idOf = async (table: typeof teams | typeof systems | typeof technologies, name: string) => {
    const [row] = await db().select({ id: table.id }).from(table).where(eq(table.name, name))
    if (!row) throw new Error(`No row named '${name}'`)
    return row.id
  }

  return {
    async team(name: string) {
      const [row] = await db().insert(teams).values({ name }).returning()
      return row!.id
    },
    async system(name: string, owner?: string) {
      const ownerTeamId = owner ? await idOf(teams, owner) : null
      const [row] = await db().insert(systems).values({ name, ownerTeamId }).returning()
      return row!.id
    },
    /** Comes with a stand-in component, because a technology can't exist without one. */
    async technology(name: string, steward?: string) {
      const stewardTeamId = steward ? await idOf(teams, steward) : null
      return await db().transaction(async (tx) => {
        const [row] = await tx.insert(technologies).values({ name, stewardTeamId }).returning()
        await tx.insert(components).values({ name: standIn(name), version: '0.0.0', technologyId: row!.id })
        return row!.id
      })
    },
    /** A component named `name`, at 1.0.0 unless `values` says otherwise. */
    async component(name: string, options: Partial<typeof components.$inferInsert> & {
      technology?: string
      usedBy?: Record<string, Usage>
    } = {}) {
      const { technology, usedBy = {}, ...values } = options
      const version = values.version ?? '1.0.0'
      const [row] = await db().insert(components).values({
        name,
        version,
        packageManager: 'npm',
        purl: `pkg:npm/${name}@${version}`,
        technologyId: technology ? await idOf(technologies, technology) : null,
        ...values
      }).returning()
      if (technology) await db().delete(components).where(eq(components.name, standIn(technology)))
      for (const [system, usage] of Object.entries(usedBy)) {
        await db().insert(systemComponents).values({
          systemId: await idOf(systems, system), componentId: row!.id, isDirect: true, ...usage
        })
      }
      return row!.id
    },
    /** Attach a licence to a component, creating the licence on first use. */
    async license(id: string, componentId: string, values: Partial<typeof licenses.$inferInsert> = {}) {
      await db().insert(licenses).values({ id, name: `${id} License`, ...values }).onConflictDoNothing()
      await db().insert(componentLicenses).values({ licenseId: id, componentId })
    },
    /** The active policy for a technology. */
    async policy(technology: string, time: string, values: Partial<typeof technologyPolicies.$inferInsert> = {}) {
      const [row] = await db().insert(technologyPolicies).values({
        technologyId: await idOf(technologies, technology), time, status: 'active', createdBy: 'admin', ...values
      }).returning()
      return row!.id
    },
    async dependsOn(componentId: string, ...dependsOnIds: string[]) {
      await db().insert(componentDependencies).values(dependsOnIds.map(dependsOnId => ({ componentId, dependsOnId })))
    }
  }
}
