# Polaris — Runtime Risk Review Checklist

Focus reviews on **runtime failures and production risks**. Skip style, naming, documentation, and convention reminders — ESLint, `mdlint`, and the PR template handle those.

## Stack context

- Nuxt 4 (Vue 3 + TypeScript, `type: "module"`) + PostgreSQL 17 through Drizzle ORM and postgres.js
- 3-layer server pattern: `server/api` → `server/services` → `server/repositories`, with tables in `server/database/schema/`
- Auth via `@sidebase/nuxt-auth` (GitHub OAuth) plus Bearer API tokens; handlers guard themselves with the `requireAuth` / `requireRole` / `requireSuperuser` auto-imported helpers — there is no global auth middleware
- Generated migrations in `server/database/migrations/`; repository specs use their own database

---

## Flag these — runtime failure patterns

### PostgreSQL / Drizzle

**SQL built from input**
Values interpolated in Drizzle's `sql` template become parameters and are safe. `sql.raw` and string concatenation are not. Flag either when client input can reach it.

**Lost table prefix in subqueries**
In a single-table select, Drizzle drops the table prefix from columns inside `sql` in the selection, so a correlated subquery can silently compare a column with itself. Flag these unless `"table"."column"` is written by hand.

**Too many parameters or duplicate keys**
A statement takes at most 65,535 parameters: flag bulk inserts without `chunk` and long id lists without `anyId`. `ON CONFLICT DO UPDATE` fails if one statement holds the same key twice: flag upserts that don't remove duplicates first.

**Failed statement inside a transaction**
One failed statement aborts the whole transaction, even if the error is caught. Flag best-effort writes that don't use a savepoint (`auditBestEffort`).

**Missing row**
A select returns an empty array if nothing matches. Flag code that uses the first row without checking it.

**Unbounded or unindexed queries**
Flag list reads without a limit, and new filters or foreign keys on large tables without an index.

---

### API routes and middleware

**Missing authentication**
Every route in `server/api/` must call `requireAuth` / `requireRole` / `requireSuperuser` or be explicitly marked public. Flag new handlers that do neither.

**Authentication without authorization**
Confirming identity is not the same as confirming permission. Flag admin-level operations (writes, deletes, role changes) that check `session` but not the user's role or superuser status.

**Unvalidated request input**
Flag routes that spread or pass `event.body` / query params directly to a service or repository without schema validation or explicit type narrowing. Malformed input reaches the DB layer silently.

**Swallowed errors**
`catch (e) {}` or `catch (e) { return null }` hides production failures and makes incidents invisible. Flag silent catch blocks; errors should be re-thrown or surfaced as an appropriate HTTP error.

---

### Service / repository layer

**Multi-step writes outside a transaction**
Operations that write to several rows or tables and can partially fail need a single transaction boundary. Flag sequential `await repository.*()` write calls that are not wrapped in a transaction.

**N+1 queries**
A `for…of` loop that calls a repository method per iteration is an N+1. Flag these; suggest a single batched query instead.

**Business logic in repositories**
Repositories translate between the app and the database only. Conditional defaults, fallbacks, or orchestration logic in a repository obscures where bugs originate. Flag it and suggest moving to the service layer.

---

### Migrations

**Schema and migration out of step**
A change in `server/database/schema/` needs a generated migration in the same PR. Flag edits to a migration that has already been applied.

**Changes that fail on existing data**
`NOT NULL` without a default, new unique constraints and type changes fail if current rows break them, and that stops the deploy. Flag these without a step that fixes the data first.

**Destructive operations**
There are no down migrations. Flag dropped tables or columns that aren't mentioned in the PR, and that the running version still reads.

---

### TypeScript / async

**Unawaited async calls**
An `async` function whose returned Promise is not awaited will silently drop errors. Flag unawaited calls, especially inside middleware, event handlers, and `setup()`.

**`as` casts on unverified data**
`someValue as MyType` with no runtime check is a latent crash if the actual shape differs — common with raw SQL results or external API responses. Flag casts that skip validation.

**Non-nullable access on optional fields**
Accessing `.property` on a value typed as `T | undefined | null` without narrowing first will throw at runtime. Flag these.

---

### Nuxt / SSR

**Unguarded browser API usage**
`window`, `localStorage`, `document`, and other browser globals crash during SSR. Flag any usage in composables, plugins, or middleware that isn't wrapped in `import.meta.client` or `process.client`.

**Composables called outside `setup()`**
`useXxx()` composables called inside event handlers, `setTimeout`, or non-setup async callbacks lose their component instance. Flag these.

---

## Do not flag

- Code style, indentation, or naming (ESLint owns this)
- Missing or outdated comments and documentation
- Test file structure or naming
- Commit message format or PR description content
- Migrations lacking descriptive header comments

Raise a comment only when code can **fail, throw, produce wrong data, or expose a security gap at runtime**.
