import {Pool} from 'pg'

/**
 * Supabase/PostgreSQL connection pool singleton.
 * Uses DATABASE_URL from environment variables.
 */
class Database {
  private static instance: Pool | null = null

  static getPool(): Pool {
    if (!Database.instance) {
      let connectionString = process.env.DATABASE_URL
      if (!connectionString) {
        throw new Error('DATABASE_URL is not defined in environment variables.')
      }

      const rejectUnauthorized = process.env.SUPABASE_REJECT_UNAUTHORIZED !== 'false'
      const parsed = new URL(connectionString)
      for (const key of ['sslmode','ssl','sslrootcert','sslcert','sslkey']) parsed.searchParams.delete(key)
      connectionString = parsed.toString()

      Database.instance = new Pool({
        connectionString,
        max: Number(process.env.DB_POOL_MAX || 8),
        idleTimeoutMillis: 30_000,
        connectionTimeoutMillis: 5_000,
        // Supabase requires SSL for external connections.
        statement_timeout: 15000,
        ssl: {rejectUnauthorized, ca: process.env.SUPABASE_CA_CERT?.replace(/\\n/g, '\n')}
      })

      Database.instance.on('error', err => {
        console.error('Unexpected error on idle database client', err)
      })
    }
    return Database.instance
  }

  /**
   * Helper to execute queries with parameterized values
   */
  static async query(text: string, params?: any[]) {
    const start = Date.now()
    const res = await Database.getPool().query(text, params)
    const duration = Date.now() - start

    // Debug logging disabled
    if (false) {
      console.log('[DB_QUERY]', {text, duration, rows: res.rowCount})
    }

    return res
  }
}

export const db = Database
