# Repository Layer Tests

These specs run the repositories against a real PostgreSQL database, `polaris_test`.

## What to Test

- Queries return and change the right rows
- Rows are mapped to the shapes the API uses
- Filtering, sorting and paging
- Rules the database enforces, such as constraints and triggers
- Not business logic (service layer) or HTTP concerns (API layer)

## Test Pattern

```typescript
let ctx: PgTestContext
const add = factories(() => ctx.db)

beforeAll(async () => { ctx = await getPgTestContext() })
afterAll(async () => { await ctx?.close() })
beforeEach(async (test) => {
  if (!ctx.available) return test.skip()
  await truncateAll(ctx.db)
})

it('finds an existing technology', async () => {
  await add.technology('Vue')
  expect(await new TechnologyRepository(ctx.db).exists('Vue')).toBe(true)
})
```

- `test/fixtures/pg-test-helper.ts` creates and migrates the database on first use, and empties it.
- `test/fixtures/pg-factories.ts` adds data. No name prefixes are needed.
- Set `DATABASE_TEST_URL` to use another server. The database name must end in `_test`.
- Without a server, the specs are skipped locally and fail in CI.

```bash
npm run test:server:repositories
```

See the [server testing overview](../README.md) for the other layers.
