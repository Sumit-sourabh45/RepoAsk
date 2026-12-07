/**
 * services/indexer.ts — End-to-end repository indexing pipeline.
 *
 * Optimizations:
 *   - By default indexes ONLY the 'function' strategy (+ 'function_fallback' if needed)
 *     to cut embedding quota usage in half.
 *   - Pass strategies = ['function', 'fixed40'] when running evaluation benchmarks,
 *     or ['fixed40'] lazily when a user switches to the baseline strategy.
 *   - Prepends `// File:` and `// Symbol:` context headers to the text sent for
 *     embedding while storing clean source lines in PostgreSQL.
 */

import fs from 'fs';
import path from 'path';
import { validateGitHubUrl, cloneRepo } from './git';
import { filterFiles } from './fileFilter';
import { functionChunker, fixed40Chunker, Chunk } from './chunker';
import { embedDocuments, DocumentToEmbed, getActiveEmbeddingModel } from './embeddings';
import {
  findOrCreateRepo,
  updateRepoStatus,
  deleteChunksByRepo,
  insertChunks,
  ChunkRecord,
  ChunkStrategy,
  RepoRecord,
} from './vectorStore';

export interface IndexingResult {
  repo: RepoRecord;
  filesScanned: number;
  functionChunksCount: number;
  fallbackChunksCount: number;
  fixed40ChunksCount: number;
  totalChunksCount: number;
}

/**
 * Indexes a public GitHub repository for the specified strategies.
 *
 * @param rawUrl The GitHub repository URL
 * @param strategies Strategies to index (defaults to ['function'] to save quota)
 */
export async function indexRepository(
  rawUrl: string,
  strategies: Array<'function' | 'fixed40'> = ['function']
): Promise<IndexingResult> {
  const { normalizedUrl, repoName } = validateGitHubUrl(rawUrl);

  const repo = await findOrCreateRepo(normalizedUrl, repoName);
  await updateRepoStatus(repo.id, 'indexing');

  let cleanupClone: (() => void) | null = null;

  try {
    console.log(`[Indexer] Cloning ${normalizedUrl}...`);
    const { clonePath, cleanup } = await cloneRepo(normalizedUrl);
    cleanupClone = cleanup;

    console.log(`[Indexer] Filtering source files in ${clonePath}...`);
    const sourceFiles = filterFiles(clonePath);
    console.log(`[Indexer] Found ${sourceFiles.length} files to index.`);

    if (sourceFiles.length === 0) {
      throw new Error(`No indexable JavaScript or TypeScript files found in ${repoName}.`);
    }

    const includeFunction = strategies.includes('function');
    const includeFixed40 = strategies.includes('fixed40');
    const allChunks: { chunk: Chunk; relativePath: string }[] = [];

    for (const relativePath of sourceFiles) {
      const fullPath = path.join(clonePath, relativePath);
      let code: string;
      try {
        code = fs.readFileSync(fullPath, 'utf8');
      } catch (readErr) {
        console.warn(`[Indexer] Could not read ${relativePath}, skipping:`, readErr);
        continue;
      }

      if (includeFunction) {
        const funcChunks = functionChunker(code, relativePath);
        for (const fc of funcChunks) {
          if (fc.code.trim()) {
            allChunks.push({ chunk: fc, relativePath });
          }
        }
      }

      if (includeFixed40) {
        const fixedChunks = fixed40Chunker(code, relativePath);
        for (const fixc of fixedChunks) {
          if (fixc.code.trim()) {
            allChunks.push({ chunk: fixc, relativePath });
          }
        }
      }
    }

    if (allChunks.length === 0) {
      throw new Error(`No non-empty code chunks could be extracted from ${repoName}.`);
    }

    console.log(
      `[Indexer] Generated ${allChunks.length} chunks (strategies: ${strategies.join(', ')}).`
    );

    // Prepend File + Symbol context directly into the embedded text
    console.log(`[Indexer] Embedding ${allChunks.length} chunks via Gemini...`);
    const docsToEmbed: DocumentToEmbed[] = allChunks.map(({ chunk, relativePath }) => ({
      text: `// File: ${relativePath}\n// Symbol: ${chunk.symbolName}\n${chunk.code}`,
      title: `${relativePath}#${chunk.symbolName}`,
    }));

    const embeddings = await embedDocuments(docsToEmbed);

    const chunkRecords: ChunkRecord[] = allChunks.map(({ chunk, relativePath }, index) => ({
      filePath: relativePath,
      startLine: chunk.startLine,
      endLine: chunk.endLine,
      symbolName: chunk.symbolName,
      code: chunk.code,
      strategy: chunk.strategy,
      embedding: embeddings[index],
    }));

    // Delete only the strategies being replaced (or all if embedding model changed)
    const activeModel = getActiveEmbeddingModel();
    if (repo.embeddingModel && repo.embeddingModel !== activeModel) {
      await deleteChunksByRepo(repo.id);
    } else {
      const targetStrategies: ChunkStrategy[] = [];
      if (includeFunction) targetStrategies.push('function', 'function_fallback');
      if (includeFixed40) targetStrategies.push('fixed40');
      await deleteChunksByRepo(repo.id, targetStrategies);
    }

    console.log(`[Indexer] Storing chunks in PostgreSQL pgvector...`);
    await insertChunks(repo.id, chunkRecords);

    await updateRepoStatus(repo.id, 'ready', activeModel);
    console.log(`[Indexer] Repository ${repoName} (id: ${repo.id}) is READY.`);

    const functionChunksCount = chunkRecords.filter((c) => c.strategy === 'function').length;
    const fallbackChunksCount = chunkRecords.filter(
      (c) => c.strategy === 'function_fallback'
    ).length;
    const fixed40ChunksCount = chunkRecords.filter((c) => c.strategy === 'fixed40').length;

    return {
      repo: { ...repo, status: 'ready', embeddingModel: activeModel, indexedAt: new Date() },
      filesScanned: sourceFiles.length,
      functionChunksCount,
      fallbackChunksCount,
      fixed40ChunksCount,
      totalChunksCount: chunkRecords.length,
    };
  } catch (error) {
    console.error(`[Indexer] Failed indexing ${repoName}:`, error);
    await updateRepoStatus(repo.id, 'failed');
    throw error;
  } finally {
    if (cleanupClone) {
      try {
        cleanupClone();
        console.log(`[Indexer] Temporary clone cleaned up.`);
      } catch (cleanupErr) {
        console.warn(`[Indexer] Failed to clean up temp clone:`, cleanupErr);
      }
    }
  }
}
