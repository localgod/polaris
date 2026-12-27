# Test Documentation

This directory contains tests for the Polaris application. Vitest is the canonical test runner. A subset of higher-level feature tests use [vitest-cucumber](https://vitest-cucumber.miceli.click/) (Gherkin) for human-readable acceptance scenarios, but unit and layer tests should be plain Vitest specs.

## Quick Start

**Need to know which test to write?**

- Testing a **pure function** or **utility**? → `test/server/utils/` (unit test)
- Testing **business logic** in isolation? → `test/server/services/` (unit test)
- Testing **database queries**? → `test/server/repositories/` (unit test)
- Testing **API endpoints**? → `test/server/api/` (unit test)
- Testing **HTTP behaviour** on a running server? → `test/integration/` (integration)
- Testing **user journey** with UI? → `test/app/e2e/` (E2E test)

**Key distinction:**
- **Integration** (`test/integration/`) = Send HTTP requests to a running server, without UI
- **E2E** (`test/app/e2e/`) = Test user journeys with browser and UI

## Test Structure

The test directory is organized to separate concerns by scope and architectural layer:

```
test/
├── server/                 # Backend unit tests (mirrors ./server)
│   ├── api/               # API endpoint tests (mock service layer)
│   ├── services/          # Service layer tests (mock repository layer)
│   ├── repositories/      # Repository layer tests (use test database)
│   └── utils/             # Server utility unit tests
├── app/                   # Frontend tests (mirrors ./app)
│   ├── e2e/              # E2E/UI tests (Playwright + browser)
│   ├── components/       # Component tests (placeholder)
│   ├── composables/      # Composable tests (placeholder)
│   └── pages/            # Page tests (placeholder)
├── integration/           # HTTP tests against a running server (no UI)
├── fixtures/              # Shared test helpers
└── setup/                 # Globals that Nuxt provides in production

```

**Key distinction:**
- `test/integration/` = HTTP requests to a running server (no UI)
- `test/app/e2e/` = Full-stack user journeys (Browser → UI → API → Database)

## Backend Testing Strategy

Polaris follows a **layered testing approach** that separates concerns by architectural layer:

### Layer 1: API Tests (`test/server/api/`)

**Purpose:** Test route handler behaviour — auth guards, input validation, service delegation, error propagation, and response shaping.

**Approach:** Call the actual handler function with a mocked H3 event. Mock the service singleton. Auth functions (`requireAuth`, `requireSuperuser`, etc.) are Nuxt globals — stub them with `vi.stubGlobal()`.

- ✅ Auth guard execution (401/403 paths)
- ✅ Query param parsing and validation (NaN rejection, clamping)
- ✅ Path param extraction
- ✅ Service delegation (correct args forwarded)
- ✅ Error re-throwing (`createError` 409 etc.) and wrapping (500)
- ✅ Response shape (`success`, `data`, `total`)
- ❌ No database calls
- ❌ No Nitro routing or HTTP middleware

Tests use Gherkin (`.feature` + `.spec.ts`) so scenarios describe observable API behaviour in plain language. See [`test/server/api/README.md`](server/api/README.md) for the full pattern.

**Example:**
```typescript
import { vi, beforeAll } from 'vitest'
import { loadFeature, describeFeature } from '@amiceli/vitest-cucumber'
import { mockEvent } from '../../fixtures/h3-event'
import getHandler from '../../../server/api/systems.get'
import { systemService } from '../../../server/services/singletons'

vi.mock('../../../server/services/singletons', () => ({
  systemService: { findAll: vi.fn() }
}))

const { mockRequireAuth } = vi.hoisted(() => ({ mockRequireAuth: vi.fn() }))
beforeAll(() => { vi.stubGlobal('requireAuth', mockRequireAuth) })

const feature = await loadFeature('./test/server/api/systems.feature')

describeFeature(feature, ({ Scenario }) => {
  Scenario('Non-integer limit is rejected', ({ When, Then }) => {
    When('I request GET "/api/systems" with limit "abc"', async () => {
      result = await getHandler(mockEvent({ query: { limit: 'abc' } }))
    })
    Then('the response should be unsuccessful', () => {
      expect(result.success).toBe(false)
    })
  })
})
```

### Layer 2: Service Tests (`test/server/services/`)

**Purpose:** Test business logic and data transformation

**Approach:** Mock the repository layer
- Yes Test business rules
- Yes Test data transformation
- Yes Test error propagation
- Yes Test count calculation
- No No database calls
- No No API concerns

**Example:**
```typescript
import { vi } from 'vitest'
import { ComponentRepository } from '../../../server/repositories/component.repository'

vi.mock('../../../server/repositories/component.repository')

// Mock repository response
vi.mocked(ComponentRepository.prototype.findAll).mockResolvedValue(mockComponents)

// Test service logic
const result = await componentService.findAll()
expect(result.count).toBe(mockComponents.length)
```

### Layer 3: Repository Tests (`test/server/repositories/`)

**Purpose:** Test database queries and data mapping

**Approach:** Use a separate database that is emptied before each test
- Yes Test actual database queries
- Yes Test data mapping from rows
- Yes Test query correctness
- No No business logic
- No No API concerns

`test/fixtures/pg-test-helper.ts` creates and migrates the database on first use, and
`test/fixtures/pg-factories.ts` adds data. No name prefixes are needed.

**Example:**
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

Set `DATABASE_TEST_URL` to use another server. The database name must end in `_test`, because
every table is emptied. Without a server the specs are skipped locally and fail in CI.

### Layer 4: Integration Tests (`test/integration/`)

**Purpose:** Test what only a running server shows: routing, middleware, auth guards, query parsing and real serialisation

**Approach:** Send HTTP requests to a real Nitro server with a real database
- ✅ Test status codes and response shapes
- ✅ Test that protected routes refuse anonymous requests
- ❌ Don't test individual layer logic (use layer tests)
- ❌ Don't test UI (use E2E tests)

```bash
npm run test:integration
```

### Utility Tests (`test/server/utils/`)

**Purpose:** Test utility functions and helpers

**Approach:** Plain Vitest unit tests for pure functions
- ✅ Test pure functions
- ✅ Test validation logic
- ✅ Test data transformers
- ✅ Fast execution (no I/O)
- ❌ Don't test business logic (use service tests)
- ❌ Don't use Gherkin (use plain Vitest)

**Example:**
```typescript
describe('Data Table Parser', () => {
  it('should parse multi-row data table', () => {
    const table = `
      | name  | email              |
      | Alice | alice@example.com  |
    `
    const result = parseDataTable(table)
    expect(result).toHaveLength(1)
  })
})
```

**When to use:**
- Testing parsers, validators, formatters
- Testing helper functions
- Testing data transformations
- Testing utilities used across layers

## Frontend Testing Strategy

### End-to-End (E2E) Tests (`test/app/e2e/`)

**Purpose:** Test complete user journeys through the UI

**Approach:** Use Playwright to control a real browser
- ✅ Test full stack (UI → API → Database)
- ✅ Test user interactions and workflows
- ✅ Use Gherkin for user-readable scenarios
- ✅ Requires running Nuxt dev server
- ✅ Tests actual browser rendering
- ❌ Don't test backend logic in isolation (use integration tests)
- ❌ Slower than other test types

**Example:**
```typescript
Scenario('Homepage loads successfully', ({ Given, When, Then }) => {
  Given('the application server is running', () => {
    expect(serverRunning).toBe(true)
  })

  When('I navigate to the homepage', async () => {
    browser = await chromium.launch({ headless: true })
    page = await browser.newPage()
    await page.goto('http://localhost:3000')
  })

  Then('the page should load successfully', async () => {
    expect(page.url()).toBe('http://localhost:3000/')
    const title = await page.title()
    expect(title).toBeTruthy()
  })
})
```

**When to use:**
- Testing critical user journeys
- Testing UI interactions (clicks, forms, navigation)
- Testing visual rendering
- Smoke tests for deployments
- Acceptance criteria from user perspective

**Setup requirements:**
- Start dev server: `npm run dev`
- Or use `exec_preview` in CI/CD
- Playwright browsers installed

## Testing Principles

### 1. Test Isolation

Each layer tests in isolation:
- **API tests** don't call services
- **Service tests** don't call repositories
- **Repository tests** don't include business logic
- **Utils tests** are pure unit tests
- **Integration tests** test across layers

### 2. Mock Dependencies

Always mock the layer below:
- API tests mock services
- Service tests mock repositories
- Repository tests use a real, separate database
- Utils tests mock nothing (pure functions)
- Integration tests mock nothing (real database)

### 3. Fast Execution

- API tests: ~10ms (no I/O)
- Service tests: ~10ms (no I/O)
- Repository tests: ~50-100ms (database I/O)
- Utils tests: ~5ms (pure functions)
- Integration tests: ~100-500ms (full stack)

### 4. Clear Responsibilities

Each test layer has a specific focus:
- **API:** Response contracts
- **Service:** Business logic
- **Repository:** Data access
- **Utils:** Pure functions
- **Integration:** HTTP behaviour

## Quick Reference

| Layer              | Scope          | UI  | Mocks      | Database | Speed    | Focus              | Gherkin |
|--------------------|----------------|-----|-----------|----------|----------|--------------------|---------|
| API                | Backend        | No  | Service   | No       | Fast     | HTTP contracts     | No      |
| Service            | Backend        | No  | Repository| No       | Fast     | Business logic     | No      |
| Repository         | Backend        | No  | None      | Yes      | Medium   | Data queries       | No      |
| Utils              | Backend        | No  | None      | No       | Fast     | Pure functions     | No      |
| Integration        | Backend        | No  | None      | Yes      | Medium   | HTTP behaviour     | No      |
| E2E                | Full Stack     | Yes | None      | Yes      | Slow     | User journeys      | Yes     |

## Integration vs E2E: When to Use Which?

### Visual Overview

```
Integration Tests (test/integration/)
┌─────────────────────────────────────────────┐
│  Test Code (HTTP requests)                  │
│     ↓                                       │
│  API Endpoints (Nitro server)               │
│     ↓                                       │
│  Service Layer                              │
│     ↓                                       │
│  Repository Layer                           │
│     ↓                                       │
│  PostgreSQL Database                        │
└─────────────────────────────────────────────┘
No UI, No Browser
Tests: HTTP behaviour


E2E Tests (test/app/e2e/)
┌─────────────────────────────────────────────┐
│  Test Code (Playwright)                     │
│     ↓                                       │
│  Browser (Chromium/Firefox/WebKit)          │
│     ↓                                       │
│  Nuxt UI (Vue Components)                   │
│     ↓                                       │
│  API Endpoints (HTTP)                       │
│     ↓                                       │
│  Service Layer                              │
│     ↓                                       │
│  Repository Layer                           │
│     ↓                                       │
│  PostgreSQL Database                        │
└─────────────────────────────────────────────┘
Full Stack: UI + API + Database
Tests: User journeys and interactions
```

### Use Integration Tests when

- Testing routing, middleware and auth guards
- Testing query parameter parsing and content types
- Testing the shape of real responses
- No UI interaction needed

**Example scenarios:**
- "When I create a system without a session, I get a 401"
- "When I ask for more than 200 systems, the limit is clamped"

### Use E2E Tests when

- Testing from user perspective
- Testing UI interactions (clicks, forms, navigation)
- Testing visual rendering
- Testing authentication flows
- Testing critical user journeys

**Example scenarios:**
- "When I click the login button, I should see the login form"
- "When I submit a new technology, it should appear in the list"
- "When I navigate to the homepage, I should see the dashboard"

### Key Differences

| Aspect          | Integration               | E2E                      |
|-----------------|---------------------------|--------------------------|
| **Entry Point** | API endpoints             | Browser UI               |
| **Tools**       | HTTP requests, Vitest     | Playwright, Vitest       |
| **Speed**       | ~100-500ms per test       | ~1-5s per test           |
| **Setup**       | Database + Dev server     | Database + Dev server    |
| **Scope**       | Backend over HTTP         | Full stack               |
| **Perspective** | Developer/System          | End user                 |

## API Pagination Tests

All list endpoints support consistent pagination with `limit` and `offset` parameters.

### Pagination Contract

Every paginated endpoint returns:
- `count`: Number of items in the current page
- `total`: Total number of items matching the query

**Example request:**
```
GET /api/components?limit=20&offset=40
```

**Example response:**
```json
{
  "success": true,
  "data": [...],
  "count": 20,
  "total": 2300
}
```

### Endpoints with Pagination

| Endpoint | Default Limit |
|----------|---------------|
| `/api/components` | 50 |
| `/api/systems` | 50 |
| `/api/teams` | 50 |
| `/api/technologies` | 50 |
| `/api/licenses` | 50 |
| `/api/version-constraints` | 50 |
| `/api/audit-logs` | 100 |
| `/api/licenses/violations` | — |

### Pagination Tests

Tests are located in `test/server/api/pagination.spec.ts` and verify:
- Limit parameter restricts result count
- Offset parameter skips items correctly
- Total remains consistent across pages
- Empty data returned when offset exceeds total

**Run pagination tests:**
```bash
npm run test -- --run test/server/api/pagination.spec.ts
```

## Related Documentation

- [API Testing Guide](./server/api/README.md) - Detailed API testing patterns
- [Service Layer Pattern](../docs/architecture/service-layer-pattern.md) - Architecture overview

## Test Data Isolation

Repository specs use a separate database, `polaris_test`, and empty every table before each test. Test data needs no
prefixes or cleanup. See [Layer 3](#layer-3-repository-tests-testserverrepositories).

## Coverage Configuration

### Provider and Reports

Vitest uses the V8 coverage provider. Reports are generated in `text`, `html`, `json`, `lcov`, and `json-summary` formats, written to `./coverage`. See `vitest.config.ts` for details.

```bash
npm run test:coverage
```

### Excluded from Coverage

These patterns are excluded (configured in `vitest.config.ts`):

- `node_modules/**`, `dist/**`, `.nuxt/**`, `.output/**`
- `**/*.d.ts`, `**/*.config.*`, `**/mockData/**`
- `test/**`, `app/pages/**`, `app/components/**`, `app/plugins/**`
- `server/api/**`
- `schema/scripts/**`, `server/scripts/**`

### Thresholds

No thresholds are currently enforced. Coverage is collected for informational purposes. As the test suite matures, target ranges may be added (e.g., 70-80% lines, 60-70% branches).

### CI Integration

GitHub Actions runs tests with `--coverage`, uploads per-layer coverage artifacts, and posts a coverage summary on pull requests via the Vitest coverage-report Action.

## Writing Tests with vitest-cucumber

Note: use Gherkin (`vitest-cucumber`) only for feature/acceptance tests.

### Basic Pattern (Gherkin feature tests)

When you do choose to write a Gherkin-style feature test, the common pattern is:

1. **Feature file** (`.feature`) - Gherkin scenarios
2. **Spec file** (`.spec.ts`) - Test implementation

**Example Feature File** (`test/api/example.feature`):
```gherkin
Feature: Example API
  As a developer
  I want to test the API
  So that I can ensure it works correctly

  Scenario: Get example data
    Given the API server is running
    When I request example data
    Then I should receive a successful response
```

**Example Spec File** (`test/api/example.spec.ts`):
```typescript
import { expect } from 'vitest'
import { loadFeature, describeFeature } from '@amiceli/vitest-cucumber'

const feature = await loadFeature('./test/api/example.feature')

describeFeature(feature, ({ Scenario }) => {
  let response: any

  Scenario('Get example data', ({ Given, When, Then }) => {
    Given('the API server is running', () => {
      // Setup code
    })

    When('I request example data', async () => {
      response = await fetch('/api/example')
    })

    Then('I should receive a successful response', () => {
      expect(response.ok).toBe(true)
    })
  })
})
```

### Using Background Steps

Background steps run before EACH scenario. They're perfect for common setup.

**Feature File with Background**:
```gherkin
Feature: User Management
  As a system
  I want to manage users
  So that authentication works

  Background:
    Given the database is initialized
    And test data is loaded

  Scenario: Create user
    When I create a new user
    Then the user should exist

  Scenario: Delete user
    When I delete a user
    Then the user should not exist
```

**Spec File with Background**:
```typescript
import { expect, beforeAll } from 'vitest'
import { loadFeature, describeFeature } from '@amiceli/vitest-cucumber'

const feature = await loadFeature('./test/api/users.feature')

// Use beforeAll for one-time setup (outside describeFeature)
let dbConnection: any

beforeAll(async () => {
  dbConnection = await connectToDatabase()
})

describeFeature(feature, ({ Background, Scenario }) => {
  let testData: any

  // Background runs before EACH scenario
  Background(({ Given, And }) => {
    Given('the database is initialized', () => {
      // This runs before each scenario
      expect(dbConnection).toBeDefined()
    })

    And('test data is loaded', () => {
      testData = loadTestData()
    })
  })

  Scenario('Create user', ({ When, Then }) => {
    // Background already ran
    When('I create a new user', () => {
      // Test code
    })

    Then('the user should exist', () => {
      // Assertions
    })
  })

  Scenario('Delete user', ({ When, Then }) => {
    // Background runs again before this scenario
    When('I delete a user', () => {
      // Test code
    })

    Then('the user should not exist', () => {
      // Assertions
    })
  })
})
```

### Important: Background vs beforeAll

- **Background**: Runs before EACH scenario (defined in feature file)
- **beforeAll**: Runs ONCE before all scenarios (Vitest hook, outside describeFeature)

```typescript
// Yes CORRECT
let serverRunning = false

beforeAll(async () => {
  // Runs ONCE - expensive setup
  serverRunning = await checkServerHealth()
})

describeFeature(feature, ({ Background, Scenario }) => {
  Background(({ Given }) => {
    // Runs BEFORE EACH scenario - quick setup
    Given('the server is running', () => {
      expect(serverRunning).toBe(true)
    })
  })
})

// No WRONG - Don't put beforeAll inside describeFeature
describeFeature(feature, ({ Background, Scenario }) => {
  beforeAll(async () => {  // This will cause issues!
    // ...
  })
})
```

### Conditional Test Skipping

For tests that require external services (server, database):

```typescript
let serverRunning = false

beforeAll(async () => {
  serverRunning = await checkServerHealth()
  if (!serverRunning) {
    console.warn('\n⚠️  Server not running. Tests will be skipped.\n')
  }
})

describeFeature(feature, ({ Scenario }) => {
  Scenario('Test requiring server', ({ Given, When, Then }) => {
    Given('the server is running', () => {
      if (!serverRunning) {
        console.log('   ⏭️  Skipping - server not available')
        return  // Skip this scenario
      }
      expect(serverRunning).toBe(true)
    })

    When('I make a request', async () => {
      if (!serverRunning) return  // Skip
      // Test code
    })

    Then('I should get a response', () => {
      if (!serverRunning) return  // Skip
      // Assertions
    })
  })
})
```

## Running Tests

Available test scripts are defined in `package.json`. Run `npm run` to list scripts and then run the desired script by name.

### Common Test Commands

```bash
# Run all tests
npm test

# Run tests in watch mode
npm run test:watch

# Backend unit tests (API, Service, Repository, Utils)
npm run test:server
npm run test:server:api
npm run test:server:services
npm run test:server:repositories
npm run test:server:utils
npm run test:server:middleware

# Integration tests (HTTP requests to a running server)
npm run test:integration

# Frontend component/page/util tests (no server needed)
npm run test:app:unit

# Frontend E2E tests (full-stack with browser)
npm run test:app:e2e

# All unit tests (fast, no integration)
npm run test:unit

# Coverage report
npm run test:coverage

# Interactive UI
npm run test:vitest-ui
```

### Test Script Naming Convention

- `test:server:*` - Backend unit tests (isolated layers)
- `test:integration` - HTTP tests against a running server (no UI)
- `test:app:unit` - Frontend tests that need no server (everything in `test/app` except `e2e`)
- `test:app:e2e` - Frontend E2E tests (full-stack with UI)
- `test:unit` - All unit tests (fast feedback)
- `test:*` - Other test categories

## Test Categories

Tests are organized by category using tags in feature files:

- `@api` - API integration tests (require server)
- `@model` - Database/model tests (require PostgreSQL)
- `@ui` - UI/E2E tests (require server + browser)
- `@unit` - Unit tests (no external dependencies)
- `@integration` - Integration tests
- `@smoke` - Smoke tests (quick sanity checks)

## Best Practices

### 1. Feature Files

- Yes Use clear, business-focused language
- Yes One feature per file
- Yes Use Background for common setup
- Yes Keep scenarios focused and independent
- No Don't include implementation details

### 2. Spec Files

- Yes Match scenario names exactly
- Yes Implement all steps from feature file
- Yes Use Background for repeated setup
- Yes Keep step implementations simple
- No Don't skip scenarios without good reason

### 3. Step Definitions

- Yes Given: Setup/preconditions
- Yes When: Actions/events
- Yes Then: Assertions/outcomes
- Yes And/But: Additional steps of same type

### 4. Shared State

```typescript
// Yes GOOD - Shared state in closure
describeFeature(feature, ({ Scenario }) => {
  let sharedData: any  // Accessible to all scenarios

  Scenario('First scenario', ({ Given, When, Then }) => {
    When('I create data', () => {
      sharedData = { id: 1 }
    })
  })

  Scenario('Second scenario', ({ Given, When, Then }) => {
    Given('data exists', () => {
      expect(sharedData).toBeDefined()
    })
  })
})
```

## Troubleshooting

### "StepAbleUnknowStepError: ... does not exist"

This means a step in your feature file isn't implemented in the spec file.

**Solution**: Implement the missing step or check for typos.

### "Background step not found"

Background steps must be implemented using the `Background` function:

```typescript
// No WRONG
Scenario('Test', ({ Given }) => {
  Given('background step', () => {})  // Don't implement Background steps here
})

// Yes CORRECT
Background(({ Given }) => {
  Given('background step', () => {})  // Implement Background steps here
})
```

### Tests timing out

- Check if external services (server, database) are running
- Add timeouts to network requests
- Use conditional skipping for optional services

### Feature file not found

Ensure the path in `loadFeature()` is correct:

```typescript
// Relative to project root
const feature = await loadFeature('./test/api/example.feature')
```

## Migration from Custom Gherkin Helper

If you're migrating from the old custom Gherkin helper:

**Before**:
```typescript
import { Feature } from '../helpers/gherkin'

Feature('Example @api', ({ Scenario }) => {
  // ...
})
```

**After**:
```typescript
import { loadFeature, describeFeature } from '@amiceli/vitest-cucumber'

const feature = await loadFeature('./test/api/example.feature')

describeFeature(feature, ({ Scenario }) => {
  // ...
})
```

## Resources

- [vitest-cucumber Documentation](https://vitest-cucumber.miceli.click/)
- [Gherkin Reference](https://cucumber.io/docs/gherkin/reference/)
- [Vitest Documentation](https://vitest.dev/)

## Working with Data Tables

Gherkin data tables provide a way to pass structured data to test steps. This project includes a comprehensive data table parser utility to handle various table formats.

### Using the Data Table Parser

**Import the parser:**
```typescript
import { parseDataTable, parseDataTableAsObject } from '../fixtures/data-table-parser'
```

### Example 1: Multi-Row Data Tables

**Feature file:**
```gherkin
Given the following teams exist:
  | name           | email                    |
  | Backend Team   | backend@example.com      |
  | Frontend Team  | frontend@example.com     |
```

**Spec file:**
```typescript
Given('the following teams exist:', async (dataTable: string) => {
  const teams = parseDataTable(dataTable)
  // teams = [
  //   { name: 'Backend Team', email: 'backend@example.com' },
  //   { name: 'Frontend Team', email: 'frontend@example.com' }
  // ]
  
  for (const team of teams) await createTeam(team)
})
```

### Example 2: Key-Value Data Tables

**Feature file:**
```gherkin
When I create an audit log with:
  | field      | value       |
  | operation  | CREATE      |
  | entityType | Technology  |
  | userId     | user123     |
```

**Spec file:**
```typescript
When('I create an audit log with:', async (dataTable: string) => {
  const data = parseDataTableAsObject(dataTable)
  // data = { operation: 'CREATE', entityType: 'Technology', userId: 'user123' }
  
  await createAuditLog(data)
})
```

### Example 3: Single-Row Configuration

**Feature file:**
```gherkin
Given the "Backend Team" approves "Java" with:
  | status   | versionConstraint |
  | approved | >=17              |
```

**Spec file:**
```typescript
import { parseDataTableAsFirstRow } from '../fixtures/data-table-parser'

Given('the "Backend Team" approves "Java" with:', async (dataTable: string) => {
  const config = parseDataTableAsFirstRow(dataTable)
  // config = { status: 'approved', versionConstraint: '>=17' }
  
  await approve('Backend Team', 'Java', config)
})
```

### Available Parser Functions

- **`parseDataTable(tableString)`** - Returns array of row objects
- **`parseDataTableAsObject(tableString)`** - Converts field/value table to single object
- **`parseDataTableAsFirstRow(tableString)`** - Returns first row as object
- **`parseDataTableAuto(tableString)`** - Auto-detects format and parses accordingly
- **`createDataTableStep(handler)`** - Helper to create step handlers
- **`createDataTableObjectStep(handler)`** - Helper for object-based steps

### Best Practices for Data Tables

1. **Use appropriate parser** - Choose the parser that matches your data structure
2. **Validate data** - Check that required fields are present before using
3. **Handle empty tables** - All parsers return empty arrays/objects for invalid input
4. **Type safety** - Define interfaces for your data structures
5. **Reusable steps** - Create helper functions for common data table patterns

For more examples, see:
- `test/server/utils/data-table-parser.spec.ts`
