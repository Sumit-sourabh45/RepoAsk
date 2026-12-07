/**
 * db/init.ts — Runs schema.sql against the database.
 *
 * This is a standalone script (not imported by the server).
 * Run it once to create tables and indexes:
 *   npm run db:init
 *
 * It reads schema.sql, executes it as a single SQL string, then exits.
 * Safe to run multiple times because all statements use IF NOT EXISTS.
 */

import fs from 'fs';
import path from 'path';
import { query, getPool } from './client.js';

async function init() {
  // __dirname equivalent for ESM: use import.meta, but since we run with tsx
  // which supports __dirname, and our tsconfig targets Node16 CJS, this works.
  const schemaPath = path.join(__dirname, 'schema.sql');
  const sql = fs.readFileSync(schemaPath, 'utf-8');

  console.log('Running schema.sql...');
  await query(sql);
  console.log('Schema applied successfully.');

  // Close the pool so the process exits cleanly.
  await getPool().end();
}

init().catch((err) => {
  console.error('Failed to apply schema:', err);
  process.exit(1);
});
