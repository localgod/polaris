import { eq, sql, type AnyColumn } from 'drizzle-orm'
import {
  componentDependencies, componentExternalReferences, componentHashes, componentLicenses, components,
  licenses, repositories, systemComponents, systems
} from '../database/schema'
import type { AddedComponent, ExtractedComponent, PersistSBOMParams, PersistSBOMResult } from '../types/sbom'
import type { Db, DbTransaction } from '../utils/db'
import { getSpdxLicenseMetadata } from '../utils/spdx-license-metadata'
import { anyId, chunk, BaseRepository } from './base.repository'


/** True for a row this statement inserted, false for one it updated. */
const inserted = sql<boolean>`(xmax = 0)`

export class SBOMRepository extends BaseRepository {
  /**
   * Store one SBOM. Everything is saved, or nothing is.
   *
   * Rows are written in a fixed order, because concurrent imports share
   * components and licences and would otherwise deadlock.
   */
  async persistSBOM(params: PersistSBOMParams): Promise<PersistSBOMResult> {
    const imported = mergeDuplicates(params)
    const now = params.timestamp

    return await this.db.transaction(async (tx) => {
      const [system] = await tx.select({ id: systems.id }).from(systems)
        .where(eq(systems.name, params.systemName)).for('key share')
      if (!system) throw new Error(`System '${params.systemName}' not found`)

      const idByPurl = new Map<string, string>()
      const addedComponents: AddedComponent[] = []
      for (const batch of chunk(imported)) {
        const rows = await tx.insert(components).values(batch.map(({ purl, component: c }) => ({
          purl,
          name: c.name,
          version: c.version ?? 'unknown',
          packageManager: c.packageManager ?? 'unknown',
          group: c.group,
          type: c.type,
          cpe: c.cpe,
          bomRef: c.bomRef,
          copyright: c.copyright,
          supplier: c.supplier,
          author: c.author,
          publisher: c.publisher,
          homepage: c.homepage,
          description: c.description,
          createdAt: now
        }))).onConflictDoUpdate({
          target: components.purl,
          set: {
            group: newestKnown(components.group),
            type: newestKnown(components.type),
            cpe: newestKnown(components.cpe),
            bomRef: newestKnown(components.bomRef),
            copyright: newestKnown(components.copyright),
            supplier: newestKnown(components.supplier),
            author: newestKnown(components.author),
            publisher: newestKnown(components.publisher),
            homepage: newestKnown(components.homepage),
            description: newestKnown(components.description),
            updatedAt: now
          }
        }).returning({
          id: components.id, purl: components.purl, name: components.name, version: components.version, inserted
        })
        for (const row of rows) {
          idByPurl.set(row.purl!, row.id)
          if (row.inserted) addedComponents.push({ name: row.name, version: row.version, purl: row.purl })
        }
      }

      const rows = imported.map(entry => ({ ...entry, componentId: idByPurl.get(entry.purl)! }))
      let relationshipsCreated = 0
      for (const batch of chunk(rows)) {
        const usages = await tx.insert(systemComponents).values(batch.map(({ componentId, usage }) => ({
          systemId: system.id,
          componentId,
          scope: usage?.scope ?? null,
          isDirect: usage?.isDirect ?? false,
          addedAt: now
        }))).onConflictDoUpdate({
          target: [systemComponents.systemId, systemComponents.componentId],
          set: { scope: sql`excluded.scope`, isDirect: sql`excluded.is_direct`, lastSeenAt: now }
        }).returning({ inserted })
        relationshipsCreated += usages.filter(usage => usage.inserted).length
      }

      await replaceDetails(tx, rows)
      await saveDependencies(tx, params, rows)
      await refreshTeamUsage(tx, params.systemName)
      await tx.update(repositories).set({ lastSbomScanAt: now, updatedAt: now })
        .where(eq(repositories.url, params.repositoryUrl))

      return {
        componentsAdded: addedComponents.length,
        componentsUpdated: imported.length - addedComponents.length,
        relationshipsCreated,
        addedComponents
      }
    })
  }

  /** Part of persistSBOM too. Kept separate for callers that change ownership or links. */
  async upsertTeamUsesTechnology(systemName: string): Promise<void> {
    await refreshTeamUsage(this.db, systemName)
  }

  async createAuditLog(params: {
    systemName: string
    userId: string
    format: string
    componentsAdded: number
    componentsUpdated: number
    realUserId?: string | null
    correlationId?: string | null
  }): Promise<void> {
    await this.auditBestEffort(this.db, {
      operation: 'IMPORT_SBOM',
      entityType: 'System',
      entityId: params.systemName,
      entityLabel: params.systemName,
      changedFields: ['components'],
      source: 'API',
      userId: params.userId,
      realUserId: params.realUserId,
      correlationId: params.correlationId,
      metadata: { format: params.format, added: params.componentsAdded, updated: params.componentsUpdated }
    })
  }

  /** One entry per new component, so "who introduced this?" has a direct answer. */
  async createComponentAddedAuditLogs(params: {
    systemName: string
    userId: string
    realUserId?: string | null
    components: AddedComponent[]
    correlationId?: string | null
  }): Promise<void> {
    await this.auditBestEffort(this.db, params.components.map((component) => {
      const label = `${component.name}@${component.version ?? 'unknown'}`
      return {
        operation: 'ADD_COMPONENT',
        entityType: 'Component',
        entityId: component.purl ?? label,
        entityLabel: label,
        newStatus: params.systemName,
        changedFields: ['system'],
        source: 'API',
        userId: params.userId,
        realUserId: params.realUserId,
        correlationId: params.correlationId
      }
    }))
  }
}

interface ImportedComponent {
  purl: string
  component: ExtractedComponent
  usage: { scope: string | null; isDirect: boolean } | undefined
  /** Every bomRef that means this component in the SBOM being imported. */
  bomRefs: string[]
}

/** An SBOM can list a component twice, but a single upsert can't touch a row twice. */
function mergeDuplicates({ components, componentUsage }: PersistSBOMParams): ImportedComponent[] {
  const byPurl = new Map<string, ImportedComponent>()
  for (const component of components) {
    const purl = component.purl ?? `${component.name}@${component.version ?? 'unknown'}`
    const usage = component.bomRef ? componentUsage.get(component.bomRef) : undefined
    const bomRefs = component.bomRef ? [component.bomRef] : []
    const earlier = byPurl.get(purl)
    if (!earlier) {
      byPurl.set(purl, { purl, component, usage, bomRefs })
      continue
    }
    const known = Object.fromEntries(Object.entries(component).filter(([, value]) => value !== null))
    earlier.component = {
      ...earlier.component,
      ...known,
      hashes: [...earlier.component.hashes, ...component.hashes],
      licenses: [...earlier.component.licenses, ...component.licenses],
      externalReferences: [...earlier.component.externalReferences, ...component.externalReferences]
    }
    earlier.usage = strongerUsage(earlier.usage, usage)
    earlier.bomRefs.push(...bomRefs)
  }
  return [...byPurl.values()].sort((a, b) => (a.purl < b.purl ? -1 : 1))
}

/** A component that is a direct dependency anywhere in the SBOM counts as direct. */
function strongerUsage(a: ImportedComponent['usage'], b: ImportedComponent['usage']): ImportedComponent['usage'] {
  if (!a || !b) return a ?? b
  return b.isDirect || !a.isDirect ? b : a
}

function newestKnown(column: AnyColumn) {
  return sql`coalesce(${sql.raw(`excluded."${column.name}"`)}, ${column})`
}

function uniqueBy<T>(rows: T[], key: (row: T) => string): T[] {
  return [...new Map(rows.map(row => [key(row), row])).values()]
}

/** Replace hashes, licences and references with what this SBOM says. */
async function replaceDetails(tx: DbTransaction, rows: (ImportedComponent & { componentId: string })[]): Promise<void> {
  const ids = rows.map(row => row.componentId)
  await tx.delete(componentHashes).where(anyId(componentHashes.componentId, ids))
  await tx.delete(componentLicenses).where(anyId(componentLicenses.componentId, ids))
  await tx.delete(componentExternalReferences).where(anyId(componentExternalReferences.componentId, ids))

  const hashes = rows.flatMap(({ componentId, component }) => uniqueBy(
    component.hashes.map(({ algorithm, value }) => ({ componentId, algorithm, value })),
    hash => JSON.stringify([hash.algorithm, hash.value])
  ))
  for (const batch of chunk(hashes)) await tx.insert(componentHashes).values(batch)

  const references = rows.flatMap(({ componentId, component }) => uniqueBy(
    component.externalReferences.map(({ type, url }) => ({ componentId, type, url })),
    reference => JSON.stringify([reference.type, reference.url])
  ))
  for (const batch of chunk(references)) await tx.insert(componentExternalReferences).values(batch)

  const found = rows.flatMap(({ componentId, component }) => component.licenses.flatMap((license) => {
    const meta = getSpdxLicenseMetadata(license.id ?? license.name)
    const name = license.name ?? meta.name
    const id = license.id ?? name
    if (!id) return []
    const { spdxId, category, osiApproved } = meta
    return [{ componentId, license: { id, name, url: license.url, expression: license.expression, spdxId, category, osiApproved } }]
  }))
  const distinct = uniqueBy(found.map(({ license }) => license), license => license.id)
    .sort((a, b) => (a.id < b.id ? -1 : 1))
  for (const batch of chunk(distinct)) {
    await tx.insert(licenses).values(batch).onConflictDoUpdate({
      target: licenses.id,
      set: {
        name: newestKnown(licenses.name),
        url: newestKnown(licenses.url),
        // Classification may have been corrected by hand, so only fill gaps.
        spdxId: sql`coalesce(${licenses.spdxId}, excluded.spdx_id)`,
        category: sql`coalesce(${licenses.category}, excluded.category)`,
        osiApproved: sql`coalesce(${licenses.osiApproved}, excluded.osi_approved)`
      }
    })
  }
  const links = uniqueBy(
    found.map(({ componentId, license }) => ({ componentId, licenseId: license.id })),
    link => JSON.stringify([link.componentId, link.licenseId])
  )
  for (const batch of chunk(links)) await tx.insert(componentLicenses).values(batch)
}

/** References are looked up in this SBOM only: SPDX reuses the same ids across documents. */
async function saveDependencies(
  tx: DbTransaction, params: PersistSBOMParams, rows: (ImportedComponent & { componentId: string })[]
): Promise<void> {
  const idByRef = new Map(rows.flatMap(row => row.bomRefs.map(ref => [ref, row.componentId] as const)))
  const edges = params.dependencies.flatMap(({ ref, dependsOn }) => dependsOn.flatMap((target) => {
    const componentId = idByRef.get(ref)
    const dependsOnId = idByRef.get(target)
    return componentId && dependsOnId ? [{ componentId, dependsOnId, addedAt: params.timestamp }] : []
  }))
  const key = (edge: { componentId: string; dependsOnId: string }) => `${edge.componentId} ${edge.dependsOnId}`
  for (const batch of chunk(uniqueBy(edges, key).sort((a, b) => (key(a) < key(b) ? -1 : 1)))) {
    await tx.insert(componentDependencies).values(batch).onConflictDoUpdate({
      target: [componentDependencies.componentId, componentDependencies.dependsOnId],
      set: { lastSeenAt: params.timestamp }
    })
  }
}

/** Recount, for each technology this system uses, how many of the owning team's systems use it. */
async function refreshTeamUsage(db: Db | DbTransaction, systemName: string): Promise<void> {
  await db.execute(sql`
    insert into team_technology_usage (team_id, technology_id, system_count)
    select s.owner_team_id, c.technology_id, count(distinct s.id)
    from systems s
    join system_components u on u.system_id = s.id
    join components c on c.id = u.component_id
    where s.owner_team_id = (select owner_team_id from systems where name = ${systemName})
      and c.technology_id in (
        select c2.technology_id from systems s2
        join system_components u2 on u2.system_id = s2.id
        join components c2 on c2.id = u2.component_id
        where s2.name = ${systemName}
      )
    group by s.owner_team_id, c.technology_id
    order by s.owner_team_id, c.technology_id
    on conflict (team_id, technology_id) do update
      set system_count = excluded.system_count, last_verified = now()
  `)
}
