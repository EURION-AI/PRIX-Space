"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.db = void 0;
const pg_1 = require("pg");
/**
 * Supabase/PostgreSQL connection pool singleton.
 * Uses DATABASE_URL from environment variables.
 */
class Database {
    static instance = null;
    static getPool() {
        if (!Database.instance) {
            const connectionString = process.env.DATABASE_URL;
            if (!connectionString) {
                throw new Error('DATABASE_URL is not defined in environment variables.');
            }
            Database.instance = new pg_1.Pool({
                connectionString,
                max: Number(process.env.DB_POOL_MAX || 8),
                idleTimeoutMillis: 30_000,
                connectionTimeoutMillis: 5_000,
                // Supabase requires SSL for external connections.
                // Cert validation disabled by default for Hugging Face Spaces (internal proxy).
                // Set SUPABASE_REJECT_UNAUTHORIZED=true to enforce cert validation in other environments.
                ssl: process.env.SUPABASE_REJECT_UNAUTHORIZED === 'true'
                    ? { rejectUnauthorized: true }
                    : { rejectUnauthorized: false }
            });
            Database.instance.on('error', err => {
                console.error('Unexpected error on idle database client', err);
            });
        }
        return Database.instance;
    }
    /**
     * Helper to execute queries with parameterized values
     */
    static async query(text, params) {
        const start = Date.now();
        const res = await Database.getPool().query(text, params);
        const duration = Date.now() - start;
        // Debug logging disabled
        if (false) {
            console.log('[DB_QUERY]', { text, duration, rows: res.rowCount });
        }
        return res;
    }
}
exports.db = Database;
//# sourceMappingURL=supabase.js.map