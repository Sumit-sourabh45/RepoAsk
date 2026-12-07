/**
 * services/vectorStore.ts — PostgreSQL + pgvector storage & hybrid search operations.
 *
 * Responsibilities:
 *   1. Track repository records (create, fetch, update status & embedding model).
 *   2. Batch insert chunks with their 768-dim embeddings into PostgreSQL.
 *   3. Filtered nearest-neighbor search using pgvector 0.8+ iterative HNSW scans
 *      (SET LOCAL hnsw.iterative_scan = relaxed_order; hnsw.ef_search = 100) so
 *      multi-repo filtering by repo_id + strategy never starves results.
 *   4. Hybrid retrieval combining pgvector cosine similarity with PostgreSQL full-text
 *      & symbol matching via Reciprocal Rank Fusion (RRF).
 */

import { query, queryWithLocalSettings } from '../db/client';

// ─── Interfaces ───────────────────────────────────────────────────────────────

export type ChunkStrategy = 'function' | 'function_fallback' | 'fixed40';

export interface RepoRecord {
  id: number;
  url: string;
  name: string;
  status: 'pending' | 'indexing' | 'ready' | 'failed';
  embeddingModel?: string | null;
  createdAt: Date;
  indexedAt: Date | null;
}

export interface ChunkRecord {
  filePath: string;
  startLine: number;
  endLine: number;
  symbolName: string;
  code: string;
  strategy: ChunkStrategy;
  embedding: number[];
}

export interface SearchResult {
  id: number;
  filePath: string;
  startLine: number;
  endLine: number;
  symbolName: string;
  code: string;
  strategy: ChunkStrategy;
  similarity: number;
}

function getStrategyFilter(strategy: 'function' | 'fixed40'): string[] {
  return strategy === 'function' ? ['function', 'function_fallback'] : ['fixed40'];
}

// ─── Repository Management ────────────────────────────────────────────────────

function mapRepoRow(row: any): RepoRecord {
  return {
    id: row.id,
    url: row.url,
    name: row.name,
    status: row.status,
    embeddingModel: row.embedding_model !== undefined ? row.embedding_model : undefined,
    createdAt: row.created_at,
    indexedAt: row.indexed_at,
  };
}

export async function findOrCreateRepo(url: string, name: string): Promise<RepoRecord> {
  const existing = await query('SELECT * FROM repos WHERE url = $1', [url]);
  if (existing.rows.length > 0) {
    return mapRepoRow(existing.rows[0]);
  }

  const insert = await query(
    `INSERT INTO repos (url, name, status)
     VALUES ($1, $2, 'pending')
     RETURNING *`,
    [url, name]
  );
  return mapRepoRow(insert.rows[0]);
}

export async function getRepoById(repoId: number): Promise<RepoRecord | null> {
  const res = await query('SELECT * FROM repos WHERE id = $1', [repoId]);
  if (res.rows.length === 0) return null;
  return mapRepoRow(res.rows[0]);
}

export async function updateRepoStatus(
  repoId: number,
  status: 'pending' | 'indexing' | 'ready' | 'failed',
  embeddingModel?: string
): Promise<void> {
  if (status === 'ready') {
    if (embeddingModel) {
      await query(
        'UPDATE repos SET status = $1, embedding_model = $2, indexed_at = NOW() WHERE id = $3',
        [status, embeddingModel, repoId]
      );
    } else {
      await query(
        'UPDATE repos SET status = $1, indexed_at = NOW() WHERE id = $2',
        [status, repoId]
      );
    }
  } else {
    await query('UPDATE repos SET status = $1 WHERE id = $2', [status, repoId]);
  }
}

export async function deleteChunksByRepo(
  repoId: number,
  strategies?: ChunkStrategy[]
): Promise<void> {
  if (strategies && strategies.length > 0) {
    await query('DELETE FROM chunks WHERE repo_id = $1 AND strategy = ANY($2::text[])', [
      repoId,
      strategies,
    ]);
  } else {
    await query('DELETE FROM chunks WHERE repo_id = $1', [repoId]);
  }
}

export async function countChunksByStrategy(
  repoId: number,
  strategy: 'function' | 'fixed40'
): Promise<number> {
  const strategies = getStrategyFilter(strategy);
  const res = await query(
    'SELECT COUNT(*)::int AS cnt FROM chunks WHERE repo_id = $1 AND strategy = ANY($2::text[])',
    [repoId, strategies]
  );
  return res.rows[0]?.cnt ?? 0;
}

// ─── Chunk Storage ───────────────────────────────────────────────────────────

export async function insertChunks(
  repoId: number,
  chunks: ChunkRecord[],
  batchSize = 100
): Promise<number> {
  if (chunks.length === 0) return 0;

  let insertedCount = 0;

  for (let i = 0; i < chunks.length; i += batchSize) {
    const batch = chunks.slice(i, i + batchSize);
    const valuePlaceholders: string[] = [];
    const params: unknown[] = [];

    batch.forEach((chunk, index) => {
      const offset = index * 8;
      valuePlaceholders.push(
        `($${offset + 1}, $${offset + 2}, $${offset + 3}, $${offset + 4}, $${offset + 5}, $${offset + 6}, $${offset + 7}, $${offset + 8}::vector)`
      );

      const vectorLiteral = `[${chunk.embedding.join(',')}]`;
      params.push(
        repoId,
        chunk.filePath,
        chunk.startLine,
        chunk.endLine,
        chunk.symbolName,
        chunk.code,
        chunk.strategy,
        vectorLiteral
      );
    });

    const sql = `
      INSERT INTO chunks (
        repo_id, file_path, start_line, end_line, symbol_name, code, strategy, embedding
      )
      VALUES ${valuePlaceholders.join(', ')}
    `;

    await query(sql, params);
    insertedCount += batch.length;
  }

  return insertedCount;
}

// ─── Filtered Vector & Hybrid Similarity Search ───────────────────────────────

function mapSearchRow(row: any): SearchResult {
  return {
    id: row.id,
    filePath: row.filePath,
    startLine: row.startLine,
    endLine: row.endLine,
    symbolName: row.symbolName,
    code: row.code,
    strategy: row.strategy,
    similarity: parseFloat(row.similarity),
  };
}

/**
 * Vector similarity search using pgvector 0.8+ iterative HNSW scan and higher ef_search
 * so filtered searches over repo_id + strategy never under-return on multi-repo DBs.
 */
export async function searchSimilarChunks(
  repoId: number,
  queryEmbedding: number[],
  strategy: 'function' | 'fixed40',
  limit = 8
): Promise<SearchResult[]> {
  const vectorLiteral = `[${queryEmbedding.join(',')}]`;
  const strategies = getStrategyFilter(strategy);

  const sql = `
    SELECT
      id,
      file_path AS "filePath",
      start_line AS "startLine",
      end_line AS "endLine",
      symbol_name AS "symbolName",
      code,
      strategy,
      1 - (embedding <=> $1::vector) AS similarity
    FROM chunks
    WHERE repo_id = $2 AND strategy = ANY($3::text[])
    ORDER BY embedding <=> $1::vector ASC
    LIMIT $4
  `;

  const res = await queryWithLocalSettings(
    [
      'SET LOCAL hnsw.iterative_scan = relaxed_order',
      'SET LOCAL hnsw.ef_search = 100',
    ],
    sql,
    [vectorLiteral, repoId, strategies, limit]
  );

  return res.rows.map(mapSearchRow);
}

const STOPWORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'can', 'do', 'does', 'explain',
  'find', 'for', 'from', 'how', 'in', 'into', 'is', 'it', 'its', 'me', 'of', 'on',
  'or', 'project', 'repo', 'repository', 'show', 'that', 'the', 'this', 'to',
  'walk', 'what', 'when', 'where', 'which', 'who', 'why', 'with', 'work', 'works',
]);

/**
 * Extracts meaningful code identifiers and keyword terms from a user question.
 */
export function extractSearchTerms(question: string): {
  identifiers: string[];
  orTsQuery: string;
} {
  const rawTokens = question.match(/[a-zA-Z0-9_$.-]+/g) || [];
  const keywords: string[] = [];
  const identifiers: string[] = [];

  for (const tok of rawTokens) {
    const clean = tok.replace(/^['"`]+|['"`.,:;!?()]+$/g, '');
    if (!clean || clean.length < 2) continue;
    const lower = clean.toLowerCase();

    // Detect likely code symbols (camelCase, PascalCase class names, snake_case, dot-access, backticked)
    const isPascalCaseIdentifier = /^[A-Z][a-zA-Z0-9]{2,}$/.test(clean) && !STOPWORDS.has(lower);
    const looksLikeSymbol =
      /[A-Z]/.test(clean.slice(1)) ||
      isPascalCaseIdentifier ||
      clean.includes('_') ||
      clean.includes('.') ||
      question.includes(`\`${clean}\``);

    if (looksLikeSymbol) {
      identifiers.push(clean);
    }

    if (!STOPWORDS.has(lower)) {
      // Also split camelCase / dot parts into search tokens for 'simple' tsvector
      const subTokens = clean
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .split(/[\s._-]+/)
        .map((s) => s.toLowerCase().replace(/[^a-z0-9]/g, ''))
        .filter((s) => s.length >= 2 && !STOPWORDS.has(s));

      keywords.push(lower.replace(/[^a-z0-9_]/g, ''), ...subTokens);
    }
  }

  const uniqueKeywords = Array.from(new Set(keywords)).filter(Boolean).slice(0, 12);
  const uniqueIdentifiers = Array.from(new Set(identifiers)).slice(0, 8);

  return {
    identifiers: uniqueIdentifiers,
    orTsQuery: uniqueKeywords.join(' | '),
  };
}

/**
 * Keyword & symbol-name search backed by PostgreSQL 'simple' tsvector GIN index + ILIKE symbol boosts.
 */
export async function searchKeywordChunks(
  repoId: number,
  question: string,
  strategy: 'function' | 'fixed40',
  limit = 20
): Promise<Array<SearchResult & { exactSymbolHit: boolean }>> {
  const { identifiers, orTsQuery } = extractSearchTerms(question);
  if (!orTsQuery && identifiers.length === 0) return [];

  const strategies = getStrategyFilter(strategy);
  const symbolPatterns = identifiers.map((id) => `%${id}%`);
  const tsQueryArg = orTsQuery || identifiers.map((i) => i.toLowerCase()).join(' | ');

  const sql = `
    SELECT
      id,
      file_path AS "filePath",
      start_line AS "startLine",
      end_line AS "endLine",
      symbol_name AS "symbolName",
      code,
      strategy,
      (symbol_name ILIKE ANY($4::text[])) AS "exactSymbolHit",
      (
        CASE WHEN symbol_name ILIKE ANY($4::text[]) THEN 2.0 ELSE 0.0 END +
        CASE WHEN $3 <> '' THEN ts_rank_cd(to_tsvector('simple', symbol_name || ' ' || code), to_tsquery('simple', $3)) ELSE 0.0 END
      ) AS similarity
    FROM chunks
    WHERE repo_id = $1
      AND strategy = ANY($2::text[])
      AND (
        symbol_name ILIKE ANY($4::text[])
        OR ($3 <> '' AND to_tsvector('simple', symbol_name || ' ' || code) @@ to_tsquery('simple', $3))
      )
    ORDER BY similarity DESC
    LIMIT $5
  `;

  const res = await query(sql, [repoId, strategies, tsQueryArg, symbolPatterns, limit]);

  return res.rows.map((row) => ({
    ...mapSearchRow(row),
    exactSymbolHit: Boolean(row.exactSymbolHit),
  }));
}

/**
 * Hybrid search merging pgvector ANN results and PostgreSQL keyword/symbol matches
 * via Reciprocal Rank Fusion (RRF).
 */
export async function searchHybridChunks(
  repoId: number,
  queryEmbedding: number[],
  question: string,
  strategy: 'function' | 'fixed40',
  limit = 8
): Promise<SearchResult[]> {
  const candidateLimit = Math.max(20, limit * 3);

  const [vectorResults, keywordResults] = await Promise.all([
    searchSimilarChunks(repoId, queryEmbedding, strategy, candidateLimit),
    searchKeywordChunks(repoId, question, strategy, candidateLimit).catch((err) => {
      console.warn('[Search] Keyword fallback skipped due to error:', err);
      return [];
    }),
  ]);

  const RRF_K = 60;
  const fused = new Map<
    number,
    {
      chunk: SearchResult;
      rrfScore: number;
    }
  >();

  vectorResults.forEach((chunk, idx) => {
    const rank = idx + 1;
    fused.set(chunk.id, {
      chunk,
      rrfScore: 1 / (RRF_K + rank),
    });
  });

  keywordResults.forEach((kwChunk, idx) => {
    const rank = idx + 1;
    const kwContribution = 1 / (RRF_K + rank) + (kwChunk.exactSymbolHit ? 0.025 : 0);
    const existing = fused.get(kwChunk.id);
    if (existing) {
      existing.rrfScore += kwContribution;
    } else {
      fused.set(kwChunk.id, {
        chunk: {
          id: kwChunk.id,
          filePath: kwChunk.filePath,
          startLine: kwChunk.startLine,
          endLine: kwChunk.endLine,
          symbolName: kwChunk.symbolName,
          code: kwChunk.code,
          strategy: kwChunk.strategy,
          similarity: kwChunk.similarity,
        },
        rrfScore: kwContribution,
      });
    }
  });

  return Array.from(fused.values())
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .slice(0, limit)
    .map((entry) => entry.chunk);
}

/**
 * Returns a compact file-and-symbol map for a repository so the LLM understands
 * the overall project layout even when only a subset of chunks is retrieved.
 */
export async function getRepoFileStructure(
  repoId: number,
  strategy: 'function' | 'fixed40'
): Promise<string> {
  const strategies = getStrategyFilter(strategy);
  const sql = `
    SELECT
      file_path AS "filePath",
      ARRAY_AGG(DISTINCT symbol_name ORDER BY symbol_name) AS symbols
    FROM chunks
    WHERE repo_id = $1 AND strategy = ANY($2::text[])
    GROUP BY file_path
    ORDER BY file_path ASC
    LIMIT 80
  `;

  const res = await query(sql, [repoId, strategies]);
  if (res.rows.length === 0) return '';

  return res.rows
    .map((row: { filePath: string; symbols: string[] }) => {
      const meaningfulSymbols = (row.symbols || []).filter((s) => !s.startsWith('chunk_'));
      return meaningfulSymbols.length > 0
        ? `- ${row.filePath} (${meaningfulSymbols.slice(0, 8).join(', ')})`
        : `- ${row.filePath}`;
    })
    .join('\n');
}

/**
 * Fetches diverse representative chunks from key application files (routes, sockets,
 * pages, services, classes, contexts) to support broad workflow/architecture questions.
 */
export async function getRepresentativeWorkflowChunks(
  repoId: number,
  strategy: 'function' | 'fixed40',
  excludeIds: number[],
  limit = 6
): Promise<SearchResult[]> {
  const strategies = getStrategyFilter(strategy);
  const sql = `
    SELECT * FROM (
      SELECT DISTINCT ON (file_path)
        id,
        file_path AS "filePath",
        start_line AS "startLine",
        end_line AS "endLine",
        symbol_name AS "symbolName",
        code,
        strategy
      FROM chunks
      WHERE repo_id = $1
        AND strategy = ANY($2::text[])
        AND NOT (id = ANY($3::int[]))
        AND (
          file_path ~* '(route|socket|handler|controller|page|context|service|class|manager|api|app\\.|main\\.|index\\.)'
        )
        AND file_path !~* '(drizzle\\.config|vite\\.config|next\\.config|tailwind|postcss|test\\.|spec\\.)'
      ORDER BY file_path, length(code) DESC
    ) sub
    ORDER BY
      CASE
        WHEN "filePath" ~* '(socket|handler|route|api)' THEN 1
        WHEN "filePath" ~* '(page|context|manager|class|service)' THEN 2
        ELSE 3
      END,
      "filePath" ASC
    LIMIT $4
  `;

  const res = await query(sql, [repoId, strategies, excludeIds, limit]);

  return res.rows.map((row) => ({
    id: row.id,
    filePath: row.filePath,
    startLine: row.startLine,
    endLine: row.endLine,
    symbolName: row.symbolName,
    code: row.code,
    strategy: row.strategy,
    similarity: 0.5,
  }));
}
