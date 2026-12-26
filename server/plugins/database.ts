import { sql } from 'drizzle-orm'
import { closeDb, useDb } from '../utils/db'
import { logger } from '../utils/logger'

const RETRY_ATTEMPTS = 10
const RETRY_DELAY_MS = 3000

/**
 * Verifies the database connection at startup, retrying up to RETRY_ATTEMPTS
 * times before aborting, since the database container may still be starting.
 */
export default defineNitroPlugin(async (nitroApp) => {
  const db = useDb()

  for (let attempt = 1; attempt <= RETRY_ATTEMPTS; attempt++) {
    try {
      await db.execute(sql`select 1`)
      logger.info('Postgres connected successfully')
      break
    } catch (err) {
      if (attempt === RETRY_ATTEMPTS) {
        // One fewer delay than attempts — the final attempt throws instead of sleeping.
        const seconds = ((RETRY_ATTEMPTS - 1) * RETRY_DELAY_MS) / 1000
        throw new Error(
          `Postgres unreachable after ${RETRY_ATTEMPTS} attempts over ${seconds}s. `
          + 'Check DATABASE_URL and the database container: `docker logs --tail 50 polaris-postgres`.',
          { cause: err }
        )
      }
      logger.warn({ attempt, err }, `Postgres not ready, retrying in ${RETRY_DELAY_MS}ms`)
      await new Promise(resolve => setTimeout(resolve, RETRY_DELAY_MS))
    }
  }

  nitroApp.hooks.hook('close', async () => {
    logger.info('Closing Postgres connection')
    await closeDb()
  })
})
