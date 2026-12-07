-- schema.sql — Database setup for RepoAsk
--
-- Run this file against the repoask database to create all tables and indexes.
-- Requires: PostgreSQL 16+ with pgvector extension installed.

-- Step 1: Enable the pgvector extension.
-- This adds the 'vector' column type and distance operators like <=>.
-- CREATE EXTENSION is idempotent with IF NOT EXISTS.
CREATE EXTENSION IF NOT EXISTS vector;

-- Step 2: repos table — one row per cloned GitHub repository.
-- status tracks the indexing pipeline: pending → indexing → ready | failed.
CREATE TABLE IF NOT EXISTS repos (
  id          SERIAL PRIMARY KEY,
  url         TEXT    NOT NULL UNIQUE,          -- full GitHub URL
  name        TEXT    NOT NULL,                 -- "owner/repo" extracted from URL
  status      TEXT    NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'indexing', 'ready', 'failed')),
  embedding_model TEXT,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  indexed_at  TIMESTAMPTZ                      -- set when status becomes 'ready'
);

-- Step 3: chunks table — one row per code chunk extracted from a repo.
--
-- file_path:   path relative to repo root (e.g. "src/utils.ts")
-- start_line, end_line: 1-based inclusive line range in the source file
-- symbol_name: human-readable name like "parseConfig" or "Router.handleRequest"
-- code:        the actual source text of the chunk
-- strategy:    'function' (AST-based), 'function_fallback' (fixed40 fallback), or 'fixed40' (evaluation baseline)
-- embedding:   768-dimensional vector from Gemini embedding model
CREATE TABLE IF NOT EXISTS chunks (
  id          SERIAL PRIMARY KEY,
  repo_id     INTEGER NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  file_path   TEXT    NOT NULL,
  start_line  INTEGER NOT NULL,
  end_line    INTEGER NOT NULL,
  symbol_name TEXT    NOT NULL,
  code        TEXT    NOT NULL,
  strategy    TEXT    NOT NULL
                CHECK (strategy IN ('function', 'function_fallback', 'fixed40')),
  embedding   vector(768)                      -- 768-dim Gemini embedding
);

-- Step 4: Indexes
--
-- B-tree index for fast filtering by repo_id + strategy.
-- This lets the query planner efficiently narrow down rows before (or alongside)
-- the vector similarity search.
CREATE INDEX IF NOT EXISTS idx_chunks_repo_strategy
  ON chunks (repo_id, strategy);

-- HNSW index for approximate nearest-neighbor search using cosine distance.
--
-- Why HNSW over IVFFlat?
-- • HNSW gives better recall without needing to tune the number of lists.
-- • HNSW works well even when data is inserted incrementally (no need to
--   rebuild after bulk insert like IVFFlat).
-- • At our scale (hundreds to low-thousands of chunks), HNSW's higher memory
--   usage is negligible.
--
-- Why cosine distance?
-- Text embeddings are typically compared by direction, not magnitude.
-- The <=> operator computes cosine distance (1 - cosine_similarity).
--
-- m = 16:        number of bi-directional links per node (default, good balance)
-- ef_construction = 64: size of the dynamic candidate list during index build
--                        (higher = better recall but slower build)
CREATE INDEX IF NOT EXISTS idx_chunks_embedding_hnsw
  ON chunks
  USING hnsw (embedding vector_cosine_ops)
  WITH (m = 16, ef_construction = 64);

-- GIN full-text index using 'simple' dictionary so code identifiers
-- (like parseOptions, app.listen, registerSocketHandlers) stay intact for hybrid search.
CREATE INDEX IF NOT EXISTS idx_chunks_fts
  ON chunks
  USING gin (to_tsvector('simple', symbol_name || ' ' || code));
