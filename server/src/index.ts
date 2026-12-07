/**
 * index.ts — Entry point for the RepoAsk server.
 *
 * Configures Express, CORS, JSON parsing, health check, and mounts /api/repos.
 */

import fs from 'fs';
import path from 'path';
import express from 'express';
import dotenv from 'dotenv';
import { reposRouter } from './routes/repos';

dotenv.config();

export const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);

// Basic CORS middleware allowing frontend requests
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
  if (req.method === 'OPTIONS') {
    res.sendStatus(200);
    return;
  }
  next();
});

// Parse JSON request bodies (limit to 1 MB to prevent abuse)
app.use(express.json({ limit: '1mb' }));

// Health check — useful for Docker/deploy readiness probes
app.get('/health', (_req, res) => {
  res.json({ status: 'ok' });
});

// Mount repos routes
app.use('/api/repos', reposRouter);

// Serve built React frontend in non-test environments when client/dist exists
const clientDistPath = path.resolve(__dirname, '../../client/dist');
if (process.env.NODE_ENV !== 'test' && fs.existsSync(clientDistPath)) {
  app.use(express.static(clientDistPath));
  app.get('*', (req, res, next) => {
    if (req.path.startsWith('/api') || req.path === '/health') {
      next();
      return;
    }
    res.sendFile(path.join(clientDistPath, 'index.html'));
  });
}

// Start listening when executed directly
if (process.env.NODE_ENV !== 'test') {
  app.listen(PORT, () => {
    console.log(`RepoAsk server listening on http://localhost:${PORT}`);
  });
}
