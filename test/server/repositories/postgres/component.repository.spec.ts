import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { eq } from 'drizzle-orm'
import { componentExternalReferences, componentHashes, componentLicenses, components, licenses } from '../../../../server/database/schema'
import { PgComponentRepository } from '../../../../server/repositories/postgres/component.repository'
import { factories } from '../../../fixtures/pg-factories'
import { getPgTestContext, truncateAll, type PgTestContext } from '../../../fixtures/pg-test-helper'

let ctx: PgTestContext
let repo: PgComponentRepository
const add = factories(() => ctx.db)

beforeAll(async () => {
  ctx = await getPgTestContext()
  repo = new PgComponentRepository(ctx.db)
})
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

const names = (result: { data: { name: string }[] }) => result.data.map(row => row.name)

async function license(id: string, componentId: string, allowed: boolean | null = null) {
  await ctx.db.insert(licenses).values({ id, name: `${id} License`, allowed }).onConflictDoNothing()
  await ctx.db.insert(componentLicenses).values({ licenseId: id, componentId })
}

describe('PgComponentRepository', () => {
  describe('[contract] findAll()', () => {
    it('returns components with their technology, system count and related rows', async () => {
      await add.system('A')
      await add.system('B')
      await add.technology('React')
      const id = await add.component('react', { technology: 'React', usedBy: { A: {}, B: {} }, type: 'library' })
      await license('MIT', id, true)
      await ctx.db.insert(componentHashes).values({ componentId: id, algorithm: 'SHA-256', value: 'abc' })
      await ctx.db.insert(componentExternalReferences).values({ componentId: id, type: 'vcs', url: 'https://example.com' })
      await add.component('bare')

      const { data, total } = await repo.findAll()

      expect(total).toBe(2)
      expect(data[0]).toMatchObject({ name: 'bare', hashes: [], licenses: [], externalReferences: [], systemCount: 0, technologyName: null })
      expect(data[1]).toMatchObject({
        name: 'react', version: '1.0.0', packageManager: 'npm', purl: 'pkg:npm/react@1.0.0', type: 'library',
        technologyName: 'React', systemCount: 2, scope: null, isDirect: null,
        hashes: [{ algorithm: 'SHA-256', value: 'abc' }],
        licenses: [{ id: 'MIT', name: 'MIT License', allowed: true }],
        externalReferences: [{ type: 'vcs', url: 'https://example.com' }]
      })
    })

    it('ignores hasLicense when a licence is given', async () => {
      await license('MIT', await add.component('licensed'))
      await add.component('unlicensed')

      const result = await repo.findAll({ license: 'MIT', hasLicense: false })
      expect(names(result)).toEqual(['licensed'])
      expect(result.total).toBe(1)
      expect(names(await repo.findAll({ hasLicense: false }))).toEqual(['unlicensed'])
      expect(names(await repo.findAll({ hasLicense: true }))).toEqual(['licensed'])
    })

    it('combines the direct and scope filters for one system, and reports its usage', async () => {
      await add.system('S')
      await add.system('Other')
      await add.component('direct', { usedBy: { S: { scope: 'runtime' }, Other: { scope: 'dev' } } })
      await add.component('transitive', { usedBy: { S: { scope: 'runtime', isDirect: false } } })
      await add.component('dev', { usedBy: { S: { scope: 'dev' } } })

      const { data } = await repo.findAll({ system: 'S', directOnly: true, depScope: 'runtime' })

      expect(data).toHaveLength(1)
      expect(data[0]).toMatchObject({ name: 'direct', scope: 'runtime', isDirect: true, systemCount: 2 })
    })

    it('filters to direct dependencies across all systems', async () => {
      await add.system('S')
      await add.component('direct', { usedBy: { S: {} } })
      await add.component('transitive', { usedBy: { S: { isDirect: false } } })
      await add.component('unused')

      expect(names(await repo.findAll({ directOnly: true }))).toEqual(['direct'])
    })

    it('hides dependencies whose only direct uses are for development', async () => {
      await add.system('Run')
      await add.system('Dev')
      await add.component('normal', { usedBy: { Run: { scope: 'runtime' } } })
      await add.component('no-scope', { usedBy: { Run: { scope: null } } })
      await add.component('dev-only', { usedBy: { Dev: { scope: 'dev' } } })
      await add.component('mixed', { usedBy: { Dev: { scope: 'dev' }, Run: { scope: 'runtime' } } })
      await add.component('dev-direct', { usedBy: { Dev: { scope: 'dev' }, Run: { scope: 'runtime', isDirect: false } } })

      expect(names(await repo.findAll({ directOnly: true, includeDev: false }))).toEqual(['mixed', 'no-scope', 'normal'])
    })
  })

  describe('[pin] findAll() filters, sorting and paging', () => {
    it('filters by each remaining field', async () => {
      await add.team('Owners')
      await add.system('Owned', 'Owners')
      await add.technology('Vue')
      const id = await add.component('match', {
        technology: 'Vue', usedBy: { Owned: {} }, group: '@scope', type: 'framework', packageManager: 'maven'
      })
      await license('GPL', id, false)
      await license('MIT', await add.component('other'), true)

      for (const filters of [
        { search: 'MATCH' }, { search: '@SCOPE' }, { packageManager: 'maven' }, { type: 'framework' },
        { technology: 'Vue' }, { team: 'Owners' }, { licenseViolation: true }, { componentPurls: ['pkg:npm/match@1.0.0'] }
      ]) {
        expect(names(await repo.findAll(filters)), JSON.stringify(filters)).toEqual(['match'])
      }
      expect(names(await repo.findAll({ componentPurls: [] }))).toEqual([])
    })

    it('pages after sorting, and reports the total before paging', async () => {
      await add.system('A')
      await add.system('B')
      await add.component('none')
      await add.component('one', { usedBy: { A: {} } })
      await add.component('two', { usedBy: { A: {}, B: {} } })

      const page = await repo.findAll({ sortBy: 'systemCount', sortOrder: 'desc', limit: 1, offset: 1 })

      expect(names(page)).toEqual(['one'])
      expect(page.total).toBe(3)
    })
  })

  describe('[pin] findAllGrouped()', () => {
    it('groups versions of one package, sorted as versions, and counts distinct systems', async () => {
      await add.system('A')
      await add.system('B')
      await license('MIT', await add.component('ui', { version: '10.0.0', group: '@nuxt', usedBy: { A: {} } }))
      await license('MIT', await add.component('ui', { version: '9.0.0', group: '@nuxt', usedBy: { A: {}, B: {} } }))
      await add.component('ui', { version: '1.0.0', group: '@vitest', purl: 'pkg:npm/%40vitest/ui@1.0.0' })

      const { data, total } = await repo.findAllGrouped()

      expect(total).toBe(2)
      expect(data[0]).toMatchObject({
        name: 'ui', group: '@nuxt', packageManager: 'npm', versions: ['9.0.0', '10.0.0'], versionRange: '9.0.0, 10.0.0',
        systemCount: 2, purl: 'pkg:npm/ui', licenses: [{ id: 'MIT' }]
      })
      expect(data[0]!.versionDetails.map(version => version.systemCount)).toEqual([2, 1])
      expect(data[1]).toMatchObject({ group: '@vitest', systemCount: 0 })
    })

    it('leaves out versions that do not match the filters, and pages by group', async () => {
      await add.system('S')
      await add.component('a', { version: '1.0.0', usedBy: { S: { scope: 'dev' } } })
      await add.component('a', { version: '2.0.0', usedBy: { S: { scope: 'runtime' } } })
      await add.component('b', { usedBy: { S: { scope: 'optional' } } })
      await add.component('c', { usedBy: { S: { scope: 'runtime' } } })

      const { data, total } = await repo.findAllGrouped({ includeDev: false, limit: 1 })

      expect(total).toBe(2)
      expect(data.map(group => [group.name, group.versions])).toEqual([['a', ['2.0.0']]])
    })
  })

  describe('[pin] findByIdentity()', () => {
    it('returns details, systems and direct dependencies', async () => {
      await add.system('B')
      await add.system('A')
      const root = await add.component('root', { usedBy: { B: { scope: 'dev' }, A: { scope: 'runtime', isDirect: false } } })
      const agreed = await add.component('agreed', { usedBy: { A: { scope: 'runtime' }, B: { scope: 'runtime' } } })
      const disputed = await add.component('disputed', { usedBy: { A: { scope: 'runtime' }, B: { scope: 'dev' } } })
      await add.dependsOn(root, agreed, disputed)

      const found = await repo.findByIdentity({ purl: 'pkg:npm/root@1.0.0' })

      expect(found).toMatchObject({
        name: 'root', systemCount: 2,
        systems: [{ name: 'A', scope: 'runtime', isDirect: false }, { name: 'B', scope: 'dev', isDirect: true }],
        directDependencies: [{ name: 'agreed', scope: 'runtime' }, { name: 'disputed', scope: null }]
      })
    })

    it('falls back to name, version, group and package manager', async () => {
      await add.component('x', { purl: null, group: 'one' })
      await add.component('x', { purl: null, group: 'two' })

      const identity = { name: 'x', version: '1.0.0', packageManager: 'npm' }
      expect((await repo.findByIdentity({ ...identity, group: 'two' }))!.group).toBe('two')
      expect(await repo.findByIdentity(identity)).toBeNull()
    })
  })

  describe('[contract] findDependencies()', () => {
    const walk = (name: string, filters: Partial<Parameters<PgComponentRepository['findDependencies']>[1]> = {}) =>
      repo.findDependencies({ purl: `pkg:npm/${name}@1.0.0` }, { maxDepth: 10, limit: 500, ...filters })

    it('returns an empty tree for a component without dependencies, and null for an unknown one', async () => {
      await add.component('leaf')

      expect(await walk('leaf')).toEqual({
        dependencies: [], totalCount: 0, hasCircularDependencies: false, truncated: false, maxDepth: 10, systemExists: true
      })
      expect(await walk('unknown')).toBeNull()
    })

    it('nests transitive dependencies and flags the component that closes a cycle', async () => {
      const [root, a, b, c] = [await add.component('root'), await add.component('a'), await add.component('b'), await add.component('c')]
      await add.dependsOn(root, a)
      await add.dependsOn(a, b)
      await add.dependsOn(b, c)
      await add.dependsOn(c, a)

      const tree = await walk('root', { maxDepth: 5 })

      expect(tree).toMatchObject({ hasCircularDependencies: true, totalCount: 3, truncated: false })
      expect(tree!.dependencies).toMatchObject([{
        name: 'a', isDirect: true, depth: 1, children: [{
          name: 'b', isDirect: false, depth: 2, children: [{
            name: 'c', depth: 3, children: [{ name: 'a', isCircular: true, depth: 4, children: [] }]
          }]
        }]
      }])
    })

    it('stays inside the given system and scopes', async () => {
      await add.system('S')
      const runtime = { usedBy: { S: { scope: 'runtime' } } }
      const root = await add.component('root', runtime)
      const dep = await add.component('dep', runtime)
      await add.dependsOn(root, dep, await add.component('dev', { usedBy: { S: { scope: 'dev' } } }), await add.component('outside'))
      await add.dependsOn(dep, await add.component('deep', { usedBy: { S: { scope: 'runtime', isDirect: false } } }))

      const scoped = await walk('root', { system: 'S', scopes: ['runtime'] as never })
      expect(scoped!.dependencies).toMatchObject([{ name: 'dep', scope: 'runtime', depth: 1, children: [{ name: 'deep', scope: 'runtime', depth: 2 }] }])
      expect(scoped!.dependencies).toHaveLength(1)

      const inSystem = await walk('root', { system: 'S' })
      expect(inSystem!.dependencies.map(node => node.name)).toEqual(['dep', 'dev'])
    })

    it('reports a missing system separately from a missing component', async () => {
      await add.component('root')
      expect(await walk('root', { system: 'Ghost' })).toMatchObject({ systemExists: false, dependencies: [] })
    })
  })

  describe('[pin] findDependencies() limits', () => {
    it('stops at the depth and component limits', async () => {
      const [root, a, b] = [await add.component('root'), await add.component('a'), await add.component('b')]
      await add.dependsOn(root, a)
      await add.dependsOn(a, b)
      const purl = 'pkg:npm/root@1.0.0'

      expect(await repo.findDependencies({ purl }, { maxDepth: 1, limit: 500 })).toMatchObject({ totalCount: 1, truncated: false })
      expect(await repo.findDependencies({ purl }, { maxDepth: 10, limit: 1 })).toMatchObject({ totalCount: 1, truncated: true })
    })

    it('finishes quickly when the number of paths explodes', async () => {
      // 12 layers of 6 fully connected components: over two billion paths.
      let above = [await add.component('root')]
      for (let layer = 0; layer < 12; layer++) {
        const below = await Promise.all(Array.from({ length: 6 }, (_, i) => add.component(`l${layer}-${i}`)))
        for (const id of above) await add.dependsOn(id, ...below)
        above = below
      }

      const tree = await repo.findDependencies({ purl: 'pkg:npm/root@1.0.0' }, { maxDepth: 10, limit: 500 })

      expect(tree!.truncated).toBe(true)
    }, 10_000)
  })

  describe('[pin] findEOLCandidates()', () => {
    it('lists only direct dependencies, with the systems that use them', async () => {
      await add.system('B')
      await add.system('A')
      await add.technology('Node.js')
      await add.component('node', { technology: 'Node.js', usedBy: { A: {}, B: {} } })
      await add.component('transitive', { usedBy: { A: { isDirect: false } } })

      expect(await repo.findEOLCandidates()).toEqual([{
        name: 'node', version: '1.0.0', packageManager: 'npm', purl: 'pkg:npm/node@1.0.0', group: null,
        technologyName: 'Node.js', systems: [{ name: 'A' }, { name: 'B' }]
      }])
    })
  })

  describe('[contract] findVersionSprawl()', () => {
    it('counts systems per directly used version, ignoring transitive use and single versions', async () => {
      for (const name of ['A', 'B', 'C']) await add.system(name)
      for (const name of ['Sprawl', 'Transitive', 'Single']) await add.technology(name)
      await add.component('s', { version: '16.0.0', technology: 'Sprawl', usedBy: { A: {}, B: {} } })
      await add.component('s', { version: '17.0.0', technology: 'Sprawl', usedBy: { B: {} } })
      await add.component('s', { version: '18.0.0', technology: 'Sprawl', usedBy: { C: { isDirect: false } } })
      await add.component('t', { version: '1.0.0', technology: 'Transitive', usedBy: { A: { isDirect: false } } })
      await add.component('t', { version: '2.0.0', technology: 'Transitive', usedBy: { A: { isDirect: false } } })
      await add.component('o', { technology: 'Single', usedBy: { A: {} } })

      expect(await repo.findVersionSprawl(2)).toEqual([{
        technologyName: 'Sprawl', versions: ['16.0.0', '17.0.0'], versionCount: 2, affectedSystemCount: 2,
        versionBreakdown: [
          { version: '16.0.0', systemCount: 2, systems: ['A', 'B'] },
          { version: '17.0.0', systemCount: 1, systems: ['B'] }
        ]
      }])
    })
  })

  describe('[contract] getLinkSuggestions() / dismissLink() / undismissLink()', () => {
    beforeEach(async () => {
      if (!ctx.available) return
      await add.system('S')
      await add.component('ui', { group: '@nuxt', purl: 'pkg:npm/%40nuxt/ui@4.0.0', version: '4.0.0', usedBy: { S: {} } })
      await add.component('ui', { group: '@vitest', purl: 'pkg:npm/%40vitest/ui@4.1.0', version: '4.1.0', usedBy: { S: {} } })
    })

    it('treats packages that share a bare name as separate', async () => {
      const nuxt = { name: 'ui', group: '@nuxt', packageManager: 'npm' }
      expect((await repo.getLinkSuggestions(0, 50, 'UI')).data.map(row => row.group)).toEqual(['@nuxt', '@vitest'])

      await repo.dismissLink(nuxt)
      const left = await repo.getLinkSuggestions(0, 50)
      expect(left.data.map(row => row.group)).toEqual(['@vitest'])
      expect(left.total).toBe(1)

      await repo.dismissLink({ ...nuxt, group: '@vitest' })
      await repo.undismissLink(nuxt)
      const dismissed = await repo.getDismissedLinks(0, 50)
      expect(dismissed.data.map(row => row.group)).toEqual(['@vitest'])
      expect(dismissed.total).toBe(1)
      expect(new Date(dismissed.data[0]!.dismissedAt).toISOString()).toBe(dismissed.data[0]!.dismissedAt)
    })
  })

  describe('[pin] getLinkSuggestions() matching', () => {
    it('suggests exact names first, then partial ones, once per package', async () => {
      await add.system('S')
      for (const name of ['React Native', 'React']) await add.technology(name)
      await add.component('zzz', { usedBy: { S: {} } })
      await add.component('react', { version: '17.0.0', usedBy: { S: {} } })
      await add.component('react', { version: '18.0.0', usedBy: { S: {} } })
      await add.component('claimed', { technology: 'React', usedBy: { S: {} } })
      await add.component('transitive', { usedBy: { S: { isDirect: false } } })

      const { data, total } = await repo.getLinkSuggestions(0, 50)

      expect(total).toBe(2)
      expect(data).toMatchObject([
        { name: 'react', purlName: 'react', suggestedTechnologies: ['React', 'React Native'], hasExactMatch: true },
        { name: 'zzz', suggestedTechnologies: [], hasExactMatch: false }
      ])
    })
  })

  describe('[contract] deleteOrphaned()', () => {
    it('deletes unused, unclaimed components with their details, and nothing else', async () => {
      await add.system('S')
      await add.technology('T')
      await add.component('used', { usedBy: { S: {} } })
      await add.component('claimed', { technology: 'T' })
      const orphan = await add.component('orphan')
      await ctx.db.insert(componentHashes).values({ componentId: orphan, algorithm: 'SHA-1', value: 'x' })

      expect(await repo.deleteOrphaned()).toBe(1)
      expect(names(await repo.findAll())).toEqual(['claimed', 'used'])
      expect(await ctx.db.$count(componentHashes)).toBe(0)
    })

    it('cannot delete a component that a system uses', async () => {
      await add.system('S')
      const id = await add.component('used', { usedBy: { S: {} } })

      await expect(ctx.db.delete(components).where(eq(components.id, id))).rejects.toThrow()
    })
  })
})
