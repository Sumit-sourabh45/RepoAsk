/**
 * services/search.ts — Hybrid semantic + keyword codebase search.
 *
 * Flow:
 *   1. Validate repository readiness and embedding-model compatibility.
 *   2. Embed user question using @google/genai RETRIEVAL_QUERY (768-dim).
 *   3. Run hybrid retrieval (pgvector iterative HNSW + Postgres FTS/symbol ILIKE via RRF).
 *   4. Construct GitHub permalink citations using chunk line numbers and file path.
 */

import { embedQuery, getActiveEmbeddingModel } from './embeddings';
import { searchHybridChunks, getRepoById, SearchResult } from './vectorStore';

export interface Citation {
  filePath: string;
  startLine: number;
  endLine: number;
  symbolName: string;
  githubUrl: string;
}

export interface SearchResponse {
  question: string;
  strategy: 'function' | 'fixed40';
  chunks: SearchResult[];
  citations: Citation[];
}

export function buildCitationUrl(
  repoUrl: string,
  filePath: string,
  startLine: number,
  endLine: number
): string {
  const cleanRepoUrl = repoUrl.replace(/\/+$/, '');
  const cleanPath = filePath.replace(/^\/+/, '');

  if (startLine === endLine) {
    return `${cleanRepoUrl}/blob/HEAD/${cleanPath}#L${startLine}`;
  }
  return `${cleanRepoUrl}/blob/HEAD/${cleanPath}#L${startLine}-L${endLine}`;
}

/**
 * Searches a repository using hybrid pgvector + keyword/symbol fusion (default top-8).
 */
export async function searchCodebase(
  repoId: number,
  question: string,
  strategy: 'function' | 'fixed40' = 'function',
  limit = 8
): Promise<SearchResponse> {
  const repo = await getRepoById(repoId);
  if (!repo) {
    throw new Error(`Repository with ID ${repoId} not found.`);
  }

  if (repo.status !== 'ready') {
    throw new Error(
      `Repository "${repo.name}" is not ready for search. Current status: ${repo.status}.`
    );
  }

  // Guard against vector-space mismatch on repos indexed with legacy fallback/old models
  const activeModel = getActiveEmbeddingModel();
  if (repo.embeddingModel === null || (repo.embeddingModel && repo.embeddingModel !== activeModel)) {
    throw new Error(
      `Repository "${repo.name}" was indexed with an incompatible or legacy embedding model (${repo.embeddingModel || 'legacy'}). Please click Re-index first.`
    );
  }

  // 1. Embed question using RETRIEVAL_QUERY task type
  const queryEmbedding = await embedQuery(question);

  // 2. Query top-k chunks via hybrid vector + keyword/symbol RRF
  const chunks = await searchHybridChunks(repoId, queryEmbedding, question, strategy, limit);

  // 3. Construct citations from chunk metadata
  const citations: Citation[] = chunks.map((chunk) => ({
    filePath: chunk.filePath,
    startLine: chunk.startLine,
    endLine: chunk.endLine,
    symbolName: chunk.symbolName,
    githubUrl: buildCitationUrl(repo.url, chunk.filePath, chunk.startLine, chunk.endLine),
  }));

  return {
    question,
    strategy,
    chunks,
    citations,
  };
}
