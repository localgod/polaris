# ADR-0009: Migrate Persistence from Neo4j to PostgreSQL

## Status

**Accepted**. Supersedes [ADR-0001](0001-use-neo4j-for-graph-database.md).

Date: 2026-12-26

**Completed** 2026-12-27. The cutover shipped in v0.6.236. Copying the production data ran out of memory, so production
started with an empty database. The Neo4j code and `npm run db:copy` have since been removed; v0.6.237 is the last
version that has them. Paths and commands below that involve Neo4j refer to that version.

## Context

ADR-0001 chose Neo4j for relationship-heavy queries and dependency traversal. In practice the application uses few graph features. Of about 200 Cypher query files, one is recursive (`components/find-dependencies-recursive.cypher`); the rest are fixed joins.

The costs are ongoing:

- Community Edition cannot enforce that a relationship exists or how many there are, so rules such as ADR-0004 live only in application code.
- There is no separate test database. Tests share the development database and clean up by name prefix.
- SBOM import runs as many separate transactions, so a failure can leave a partial import.
- Migrations and result types are maintained by hand.

Issue #1105 has the full assessment.

### Alternatives considered

1. **Stay on Neo4j.** No migration cost, but every cost above remains.
2. **Run both databases permanently, split by domain.** Rejected: dashboard and scorecard queries join across every domain.
3. **Port the `.cypher` files to `.sql` files.** Rejected: it keeps hand-written types and string-built `WHERE` and `ORDER BY` clauses.

## Decision

Move all persistence to PostgreSQL 17, using Drizzle ORM, drizzle-kit and postgres.js.

### Delivery

- Work lands on `main` in small PRs. Postgres code stays unused by the running application until one cutover PR switches every repository.
- Repositories keep their public method signatures, so services and API handlers are not rewritten. The exception is the removal of `APPROVES` reads, described below.
- At cutover, writes are frozen, a one-off script (`npm run db:copy`) copies the data, and the Neo4j volume is kept for one release as the rollback path. Data written after the cutover is lost if we roll back.
- The former repositories and their specs move to `neo4j/` folders at cutover. A later PR removes them, the Cypher files and the Neo4j services.

### Cutover steps

Merging to `main` publishes the images and then triggers a deploy in `localgod/infra`. The merge that switches the application is therefore part of the cutover, and must not happen before step 4.

1. Before the day, run `npm run db:copy -- --dry-run` from a checkout, against production data and an empty, migrated database. Resolve what it reports.
2. In `localgod/infra`, add a Postgres service with the `C.UTF-8` locale, set `DATABASE_URL` for the application and the migrator, and make the deploy run `npm run db:migrate` instead of `npm run migrate:up`.
3. Turn off the automatic deploy, and stop the application so that nothing writes to Neo4j.
4. Merge, and wait for the Publish workflow to push the new images.
5. In the new migrator image, run `npm run db:migrate`, then `npm run db:copy` with the chosen options.
6. Start the new application image. Check `/api/health`, and compare the dashboard with the numbers from before. Turn the automatic deploy on again.
7. To roll back, start the previous application image. Neo4j is unchanged.

### Data model rules

1. **A Technology always has a Component (ADR-0004).** Deleting a System keeps any component that a Technology claims, matching the existing orphan cleanup. Today the delete removes such components and can leave a Technology with none. With that path closed, a deferred constraint trigger enforces the rule. Linking a component that belongs to another Technology moves it, and is refused with a 409 when it is the other Technology's last one.
2. **A Technology has at most one steward team**, stored as a nullable `technologies.steward_team_id`. This matches what the update flow already writes. The data copy must report technologies with several stewards and stop until someone picks one.
3. **Legacy `APPROVES` data is archived, not ported.** It is copied to a read-only `approvals_history` table, and the remaining reads are removed. `TechnologyPolicy` is already authoritative (ADR-0008). The technology impact graph and a team's stewarded technologies then show the policy, or the team's exception to it, instead of the old approval.
4. **User ids are text and can change.** Claiming an invite replaces a placeholder id, so foreign keys to `users.id` use `ON UPDATE CASCADE`. Other entities use generated UUIDs with a unique constraint on their natural key.
5. **Text sorts by code point.** Databases use the built-in `C.UTF-8` locale, which matches Neo4j's ordering. A language-specific locale would reorder lists and shift pagination.

### Copying the data

- The copy is one transaction into an empty database. It keeps everything or nothing.
- It stops at any label, link or property it has no rule for, and lists every problem at once. Leaving something behind has to be chosen, either in the rules or with `--ignore`.
- It lists what it leaves out. That includes waivers and health snapshots that are no longer linked to anything, which already have no effect.
- `--dry-run` does all of this and then rolls back. Run it against production data well before the cutover.

### Query translation rules

1. **The dependency tree must still report cycles.** The walk returns the repeated component and then stops expanding that path. Filtering the repeated component out would break `isCircular` and `hasCircularDependencies`. The walk runs one query per level instead of one recursive query, because the number of paths can grow exponentially with depth.
2. **Dependency references are resolved within one import.** SPDX ids are unique only within a document, so matching `bomRef` across all components can create false `DEPENDS_ON` edges.
3. **SBOM import is one transaction**, including team usage and the last-scan time. It removes duplicate keys before upserting, because `ON CONFLICT DO UPDATE` rejects them within a statement. It also upserts in a fixed order, because concurrent imports share components and could deadlock.
4. **Best-effort audit writes inside a transaction use a savepoint.** Otherwise a failed audit write would abort the operation it records.

### Tests

Repository specs for Postgres use a dedicated database whose name must end in `_test`, and empty it between tests. In CI an unreachable database is a failure, not a skip.

## Consequences

### Positive

- The database enforces relationships and cardinality.
- Tests no longer share data with development.
- Row types and migrations are generated from one schema definition.
- SBOM import either completes or leaves nothing behind.

### Negative

- `main` carries two database stacks until cutover, and a change to a Cypher query may also need a change to its Postgres counterpart.
- Production needs a Postgres service before cutover. Deployment lives in `localgod/infra`, so that work is coordinated separately.
- API responses that include team approvals change when `APPROVES` reads are removed.
- drizzle-kit generates forward migrations only. Undoing one means writing a new migration or restoring a backup.

### Neutral

- Neither database has been benchmarked. The component list and dependency tree must be compared on production-sized data before cutover.
- The Neo4j Browser is no longer available for exploring data after cutover.

## References

- Issue #1105: Migrate persistence from Neo4j to PostgreSQL
- [ADR-0001](0001-use-neo4j-for-graph-database.md), [ADR-0004](0004-technology-requires-component.md), [ADR-0008](0008-centralize-time-governance.md)
