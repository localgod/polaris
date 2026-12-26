/** Database-independent logic for grouped component lists and dependency trees. */
import semver from 'semver'
import type { DependencyNode, DependencyScope, GroupedComponentVersion, License } from '~~/types/api'

export interface DependencyPathNode {
  /** Database id, used to tell components without a purl apart */
  elementId: string
  name: string
  group?: string | null
  version: string
  packageManager?: string | null
  purl?: string | null
  scope?: DependencyScope | null
}

export interface DependencyPath {
  nodes: DependencyPathNode[]
}

type MutableDependencyNode = DependencyNode & {
  children: MutableDependencyNode[]
}

export function buildDependencyTree(
  root: DependencyPathNode,
  paths: DependencyPath[],
  limit: number
): {
  dependencies: DependencyNode[]
  totalCount: number
  hasCircularDependencies: boolean
  truncated: boolean
} {
  const dependencies: MutableDependencyNode[] = []
  const uniqueNodeKeys = new Set<string>()
  const rootKey = getDependencyNodeKey(root)
  let hasCircularDependencies = false
  let truncated = false

  for (const path of paths) {
    let siblings = dependencies
    const ancestors = new Set<string>([rootKey])

    for (let index = 0; index < path.nodes.length; index += 1) {
      const pathNode = path.nodes[index]
      if (!pathNode?.name || !pathNode.version) break

      const nodeKey = getDependencyNodeKey(pathNode)
      const isCircular = ancestors.has(nodeKey)
      let treeNode = siblings.find(node => getDependencyNodeKey(node) === nodeKey)

      if (!treeNode) {
        if (!uniqueNodeKeys.has(nodeKey) && uniqueNodeKeys.size >= limit) {
          truncated = true
          break
        }

        treeNode = {
          name: pathNode.name,
          group: pathNode.group ?? null,
          version: pathNode.version,
          packageManager: pathNode.packageManager ?? null,
          purl: pathNode.purl ?? null,
          scope: pathNode.scope ?? null,
          isDirect: index === 0,
          depth: index + 1,
          children: []
        }
        siblings.push(treeNode)
      }

      uniqueNodeKeys.add(nodeKey)

      if (isCircular) {
        treeNode.isCircular = true
        hasCircularDependencies = true
        break
      }

      ancestors.add(nodeKey)
      siblings = treeNode.children
    }
  }

  return {
    dependencies,
    totalCount: uniqueNodeKeys.size,
    hasCircularDependencies,
    truncated
  }
}

function getDependencyNodeKey(node: {
  elementId?: string
  purl?: string | null
  packageManager?: string | null
  group?: string | null
  name: string
  version: string
}): string {
  return node.purl
    ?? node.elementId
    ?? `${node.packageManager ?? ''}:${node.group ?? ''}:${node.name}@${node.version}`
}

export function compareGroupedVersions(a: GroupedComponentVersion, b: GroupedComponentVersion): number {
  const semverA = semver.valid(a.version)
  const semverB = semver.valid(b.version)

  if (semverA && semverB) {
    return semver.compare(semverA, semverB)
  }

  const dateA = Date.parse(a.publishedDate ?? a.releaseDate ?? '')
  const dateB = Date.parse(b.publishedDate ?? b.releaseDate ?? '')
  if (!Number.isNaN(dateA) && !Number.isNaN(dateB) && dateA !== dateB) {
    return dateA - dateB
  }

  return a.version.localeCompare(b.version, undefined, { numeric: true, sensitivity: 'base' })
}

export function formatVersionRange(versions: string[]): string | null {
  if (versions.length === 0) return null
  if (versions.length === 1) return versions[0]!
  if (versions.length <= 3) return versions.join(', ')
  return `${versions[0]} - ${versions[versions.length - 1]}`
}

export function dedupeLicenses(licenses: License[]): License[] {
  const deduped = new Map<string, License>()
  for (const license of licenses) {
    const key = license.id || license.name
    if (!key || deduped.has(key)) continue
    deduped.set(key, license)
  }
  return [...deduped.values()]
}

export function stripPurlVersion(purl: string | null): string | null {
  if (!purl) return null
  const lastSlash = purl.lastIndexOf('/')
  const lastAt = purl.lastIndexOf('@')
  return lastAt > lastSlash ? purl.slice(0, lastAt) : purl
}
