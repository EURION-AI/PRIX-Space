import { Pool } from 'pg'

/**
 * Supabase/PostgreSQL connection pool singleton.
 * Uses DATABASE_URL from environment variables.
 */
class Database {
  private static instance: Pool | null = null

  static getPool(): Pool {
    if (!this.instance) {
      const connectionString = process.env.DATABASE_URL
      if (!connectionString) {
        throw new Error('DATABASE_URL is not defined in environment variables.')
      }

      this.instance = new Pool({
        connectionString,
        // Supabase requires SSL for external connections
        ssl: {
          rejectUnauthorized: false
        }
      })

      this.instance.on('error', (err) => {
        console.error('Unexpected error on idle database client', err)
      })
    }
    return this.instance
  }

  /**
   * Helper to execute queries with parameterized values
   */
  static async query(text: string, params?: any[]) {
    const start = Date.now()
    const pool = this.getPool()
    const res = await pool.query(text, params)
    const duration = Date.now() - start
    
    if (process.env.DEBUG === 'true') {
      console.log('[DB_QUERY]', { text, duration, rows: res.rowCount })
    }
    
    return res
  }
}

export const db = Database
