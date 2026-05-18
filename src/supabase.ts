import {Pool} from 'pg'

/**
 * Supabase/PostgreSQL connection pool singleton.
 * Uses DATABASE_URL from environment variables.
 */
class Database {
  private static instance: Pool | null = null

  static getPool(): Pool {
    if (!Database.instance) {
      const connectionString = process.env.DATABASE_URL
      if (!connectionString) {
        throw new Error('DATABASE_URL is not defined in environment variables.')
      }

      Database.instance = new Pool({
        connectionString,
        // Supabase requires SSL for external connections
        // Disable cert validation in environments with self-signed proxies (e.g., Hugging Face Spaces)
        ssl: process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0'
          ? {rejectUnauthorized: false}
          : {rejectUnauthorized: true}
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
