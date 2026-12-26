import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { auditLogs, componentDependencies, components, licenses, repositories, systemComponents, teamTechnologyUsage } from '../../../../server/database/schema'
import { PgSBOMRepository } from '../../../../server/repositories/postgres/sbom.repository'
import { PgComponentRepository } from '../../../../server/repositories/postgres/component.repository'
import type { ExtractedComponent, PersistSBOMParams } from '../../../../server/types/sbom'
import { factories } from '../../../fixtures/pg-factories'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgSBOMRepository
const add = factories(() => ctx.db)

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgSBOMRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const URL = 'https://github.com/acme/shop'
const purl = (name: string) => `pkg:npm/${name}@1.0.0`

const extracted = (name: string, overrides: Partial<ExtractedComponent> = {}): ExtractedComponent => ({
  name, version: '1.0.0', packageManager: 'npm', purl: purl(name), cpe: null, bomRef: purl(name), type: 'library',
  group: null, scope: null, hashes: [], licenses: [], copyright: null, supplier: null, author: null, publisher: null,
  homepage: null, description: null, externalReferences: [], ...overrides
})

const persist = (components: ExtractedComponent[], overrides: Partial<PersistSBOMParams> = {}) => repo.persistSBOM({
  systemName: 'Shop', repositoryUrl: URL, format: 'cyclonedx', timestamp: new Date(), dependencies: [],
  componentUsage: new Map(), components, ...overrides
})

const edges = async () => {
  const byId = new Map((await ctx.db.select().from(components)).map(row => [row.id, row.name]))
  return (await ctx.db.select().from(componentDependencies))
    .map(edge => `${byId.get(edge.componentId)} -> ${byId.get(edge.dependsOnId)}`).sort()
}

beforeEach(async () => {
  if (!ctx.available) return
  await add.team('Web')
  await add.system('Shop', 'Web')
  await ctx.db.insert(repositories).values({ url: URL, name: 'shop' })
})

describe('PgSBOMRepository', () => {
  describe('[pin] persistSBOM()', () => {
    it('reports new components once, and counts them as updated on a re-scan', async () => {
      const first = await persist([extracted('b'), extracted('a')])
      expect(first).toEqual({
        componentsAdded: 2, componentsUpdated: 0, relationshipsCreated: 2,
        addedComponents: [{ name: 'a', version: '1.0.0', purl: purl('a') }, { name: 'b', version: '1.0.0', purl: purl('b') }]
      })

      expect(await persist([extracted('a')])).toEqual({
        componentsAdded: 0, componentsUpdated: 1, relationshipsCreated: 0, addedComponents: []
      })
    })

    it('keeps known values that a later SBOM leaves out', async () => {
      await persist([extracted('a', { description: 'Useful', homepage: 'https://old.example' })])
      await persist([extracted('a', { homepage: 'https://new.example' })])

      expect((await ctx.db.select().from(components))[0]).toMatchObject({ description: 'Useful', homepage: 'https://new.example' })
    })

    it('identifies a component without a purl by name and version', async () => {
      await persist([extracted('local', { purl: null, version: null, packageManager: null })])

      expect((await ctx.db.select().from(components))[0]).toMatchObject({
        purl: 'local@unknown', version: 'unknown', packageManager: 'unknown'
      })
    })

    it('replaces hashes and licences, and keeps a licence decision made earlier', async () => {
      const mit = { id: 'MIT', name: null, url: null, text: null, expression: null }
      await persist([extracted('a', { licenses: [mit, mit], hashes: [{ algorithm: 'SHA-1', value: 'old' }] })])
      await ctx.db.update(licenses).set({ allowed: false })
      await persist([extracted('a', { licenses: [mit], hashes: [{ algorithm: 'SHA-1', value: 'new' }] })])

      const { data } = await new PgComponentRepository(ctx.db).findAll()
      expect(data[0]).toMatchObject({ hashes: [{ value: 'new' }], licenses: [{ id: 'MIT', allowed: false }] })
      expect((await ctx.db.select().from(licenses))[0]).toMatchObject({ spdxId: 'MIT', osiApproved: true })
    })
  })

  describe('[contract] external references round trip (#1123)', () => {
    it('returns imported references from the list, grouped and detail reads', async () => {
      const externalReferences = [{ type: 'vcs', url: 'https://github.com/acme/a' }]
      await persist([extracted('a', { externalReferences })])
      const read = new PgComponentRepository(ctx.db)

      expect((await read.findAll()).data[0]!.externalReferences).toEqual(externalReferences)
      expect((await read.findAllGrouped()).data[0]!.versionDetails[0]!.externalReferences).toEqual(externalReferences)
      expect((await read.findByIdentity({ purl: purl('a') }))!.externalReferences).toEqual(externalReferences)
    })
  })

  describe('[contract] isDirect on usage via persistSBOM()', () => {
    it('stores the scope and directness computed for each component', async () => {
      await persist([extracted('a'), extracted('b')], {
        componentUsage: new Map([
          [purl('a'), { bomRef: purl('a'), scope: 'required', isDirect: true }],
          [purl('b'), { bomRef: purl('b'), scope: 'runtime', isDirect: false }]
        ])
      })

      const { data } = await new PgComponentRepository(ctx.db).findAll({ system: 'Shop' })
      expect(data).toMatchObject([
        { name: 'a', scope: 'required', isDirect: true }, { name: 'b', scope: 'runtime', isDirect: false }
      ])
    })
  })

  describe('[contract] dependencies via persistSBOM()', () => {
    it('stores dependencies once, and skips references it cannot resolve', async () => {
      const dependencies = [
        { ref: purl('a'), dependsOn: [purl('b'), purl('b'), 'missing'] }, { ref: 'missing', dependsOn: [purl('a')] }
      ]
      await persist([extracted('a'), extracted('b')], { dependencies })
      await persist([extracted('a'), extracted('b')], { dependencies })

      expect(await edges()).toEqual(['a -> b'])
    })

    it('accepts an SBOM with no components or dependencies', async () => {
      await expect(persist([])).resolves.toMatchObject({ componentsAdded: 0 })
    })

    it('resolves references only within the SBOM being imported (ADR-0009)', async () => {
      await persist([extracted('other', { bomRef: 'SPDXRef-1' })])
      await persist([extracted('a', { bomRef: 'SPDXRef-2' })], { dependencies: [{ ref: 'SPDXRef-2', dependsOn: ['SPDXRef-1'] }] })

      expect(await edges()).toEqual([])
    })
  })

  describe('[contract] import is atomic and safe to run concurrently (ADR-0009)', () => {
    it('stores nothing when any part fails', async () => {
      // Postgres rejects NUL characters, so this fails after the components are written.
      const bad = extracted('b', { hashes: [{ algorithm: 'SHA-1', value: 'bad\u0000' }] })
      await expect(persist([extracted('a'), bad])).rejects.toThrow()

      expect(await ctx.db.$count(components)).toBe(0)
      expect(await ctx.db.$count(systemComponents)).toBe(0)
      expect((await ctx.db.select().from(repositories))[0]!.lastSbomScanAt).toBeNull()
    })

    it('merges a component listed twice', async () => {
      const result = await persist(
        [extracted('a', { bomRef: 'one', description: 'Kept' }), extracted('a', { bomRef: 'two' }), extracted('b')],
        {
          componentUsage: new Map([
            ['one', { bomRef: 'one', scope: 'runtime', isDirect: true }], ['two', { bomRef: 'two', scope: 'dev', isDirect: false }]
          ]),
          dependencies: [{ ref: 'one', dependsOn: [purl('b')] }, { ref: purl('b'), dependsOn: ['two'] }]
        }
      )

      expect(result.componentsAdded).toBe(2)
      expect(await edges()).toEqual(['a -> b', 'b -> a'])
      const [a] = (await new PgComponentRepository(ctx.db).findAll({ system: 'Shop' })).data
      expect(a).toMatchObject({ description: 'Kept', scope: 'runtime', isDirect: true })
    })

    it('imports overlapping SBOMs at the same time without deadlocking', async () => {
      const names = Array.from({ length: 200 }, (_, i) => `c${i}`)
      const imports = Array.from({ length: 6 }, (_, i) => `S${i}`)
      for (const name of imports) await add.system(name)

      await Promise.all(imports.map((systemName, i) => persist(
        (i % 2 ? names : names.toReversed()).map(name => extracted(name)), { systemName }
      )))

      expect(await ctx.db.$count(components)).toBe(200)
      expect(await ctx.db.$count(systemComponents)).toBe(1200)
    }, 20_000)
  })

  describe('[pin] persistSBOM() side effects', () => {
    it('refreshes team usage and the scan time', async () => {
      const technologyId = await add.technology('React')
      await add.system('Blog', 'Web')
      await add.component('react', { usedBy: { Blog: {} } })
      await ctx.db.update(components).set({ technologyId })
      const timestamp = new Date('2026-01-01T00:00:00Z')

      await persist([extracted('react')], { timestamp })

      expect(await ctx.db.select().from(teamTechnologyUsage)).toMatchObject([{ technologyId, systemCount: 2 }])
      const [repository] = await ctx.db.select().from(repositories).where(eq(repositories.url, URL))
      expect(repository!.lastSbomScanAt).toEqual(timestamp)
    })
  })

  describe('[pin] audit entries', () => {
    it('records the import and each added component', async () => {
      await repo.createAuditLog({ systemName: 'Shop', userId: 'u', format: 'spdx', componentsAdded: 5, componentsUpdated: 2 })
      await repo.createComponentAddedAuditLogs({ systemName: 'Shop', userId: 'u', components: [{ name: 'a', version: null, purl: null }] })
      await repo.createComponentAddedAuditLogs({ systemName: 'Shop', userId: 'u', components: [] })

      expect(await ctx.db.select().from(auditLogs).orderBy(auditLogs.timestamp)).toMatchObject([
        { operation: 'IMPORT_SBOM', entityType: 'System', entityId: 'Shop', metadata: { format: 'spdx', added: 5, updated: 2 } },
        { operation: 'ADD_COMPONENT', entityType: 'Component', entityId: 'a@unknown', newStatus: 'Shop' }
      ])
    })
  })
})
