/**
 * db/client.ts — PostgreSQL connection pool for RepoAsk.
 *
 * Uses the `pg` library's Pool class, which maintains a pool of connections
 * and automatically reuses them. This avoids the overhead of opening a new
 * TCP connection + TLS handshake for every query.
 *
 * The DATABASE_URL comes from .env and looks like:
 *   postgresql://user:password@host:port/database
 */

import { Pool } from 'pg';
import dotenv from 'dotenv';
import path from 'path';

// Load .env file from the server root regardless of process.cwd()
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

// Validate that DATABASE_URL is set before creating the pool.
// Fail fast with a clear message rather than a cryptic pg error.
if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not set in .env');
}

/**
 * Shared connection pool.
 * max: 10 — limits how many simultaneous connections we hold open.
 * At our scale this is more than enough. The default is 10 anyway,
 * but we set it explicitly for clarity.
 *
 * idleTimeoutMillis: 30000 — close idle connections after 30 seconds.
 * connectionTimeoutMillis: 5000 — give up connecting after 5 seconds.
 *
 * ssl: Neon (and most cloud Postgres providers) require SSL.
 * We enable it when the connection string contains 'sslmode=require'
 * or the host contains 'neon.tech'. The `rejectUnauthorized: false`
 * setting accepts the server's self-signed certificate — this is
 * standard for managed Postgres services.
 */
const connectionString = process.env.DATABASE_URL!;
const needsSsl =
  connectionString.includes('sslmode=require') ||
  connectionString.includes('neon.tech');

const pool = new Pool({
  connectionString,
  max: 10,
  idleTimeoutMillis: 30_000,
  connectionTimeoutMillis: 15_000,
  ssl: needsSsl ? { rejectUnauthorized: false } : false,
});

// Log when a connection error occurs (e.g., Postgres restarts).
// Without this handler, unhandled 'error' events crash the process.
pool.on('error', (err) => {
  console.error('Unexpected error on idle database client:', err);
});

/**
 * query() — run a parameterised SQL query against the pool.
 *
 * Always use parameterised queries ($1, $2, ...) to prevent SQL injection.
 * The pool automatically acquires and releases a connection.
 *
 * Example:
 *   const result = await query('SELECT * FROM repos WHERE id = $1', [42]);
 *   console.log(result.rows);
 */
export async function query(text: string, params?: unknown[]) {
  return pool.query(text, params);
}

/**
 * getPool() — returns the raw Pool instance.
 * Needed in rare cases like streaming large result sets with a cursor,
 * or for graceful shutdown (pool.end()).
 */
export function getPool(): Pool {
  return pool;
}

/**
 * Executes a single parameterized read query inside a transaction with
 * transaction-local PostgreSQL session settings (e.g., SET LOCAL hnsw.iterative_scan).
 */
export async function queryWithLocalSettings(
  localSettings: string[],
  text: string,
  params?: unknown[]
) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN READ ONLY');
    for (const stmt of localSettings) {
      await client.query(stmt);
    }
    const result = await client.query(text, params);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
