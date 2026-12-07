/**
 * routes/repos.ts — API routes for repository management and Q&A streaming.
 *
 * Endpoints:
 *   POST /api/repos          — Submit a GitHub repo URL for background indexing
 *   GET  /api/repos/:id      — Poll repository indexing status
 *   POST /api/repos/:id/ask  — Stream LLM answers and citations via Server-Sent Events (SSE)
 */

import { Router, Request, Response } from 'express';
import { validateGitHubUrl } from '../services/git';
import {
  findOrCreateRepo,
  getRepoById,
  updateRepoStatus,
  countChunksByStrategy,
  getRepoFileStructure,
  getRepresentativeWorkflowChunks,
} from '../services/vectorStore';
import { indexRepository } from '../services/indexer';
import { getActiveEmbeddingModel } from '../services/embeddings';
import { searchCodebase, buildCitationUrl, Citation } from '../services/search';
import { streamAnswer } from '../services/llm';

export const reposRouter = Router();

/** Tracks repositories actively being indexed in this process to detect stale DB 'indexing' rows. */
const activeIndexingUrls = new Set<string>();

/**
 * POST /api/repos
 * Body: { url: string, force?: boolean, strategies?: ('function' | 'fixed40')[] }
 */
reposRouter.post('/', async (req: Request, res: Response): Promise<void> => {
  const { url, force = false, strategies } = req.body;

  if (!url || typeof url !== 'string') {
    res.status(400).json({ error: 'A valid "url" field is required in request body.' });
    return;
  }

  const validated = validateGitHubUrl(url);
  if (!validated.valid) {
    res.status(400).json({ error: validated.error || 'Invalid GitHub repository URL.' });
    return;
  }
  const normalizedUrl = validated.normalizedUrl;
  const repoName = validated.repoName;

  const targetStrategies: Array<'function' | 'fixed40'> =
    Array.isArray(strategies) && strategies.length > 0 ? strategies : ['function'];

  try {
    const repo = await findOrCreateRepo(normalizedUrl, repoName);
    const activeModel = getActiveEmbeddingModel();
    const isCompatibleModel =
      repo.embeddingModel === undefined || repo.embeddingModel === activeModel;

    // Return cached repo only if ready, not forced, and indexed with the active embedding model
    if (repo.status === 'ready' && !force && isCompatibleModel) {
      res.json({
        id: repo.id,
        name: repo.name,
        status: 'ready',
        indexedAt: repo.indexedAt,
        message: 'Repository is already indexed.',
      });
      return;
    }

    if (repo.status === 'indexing' && activeIndexingUrls.has(normalizedUrl)) {
      res.status(202).json({ id: repo.id, name: repo.name, status: 'indexing', message: 'Indexing in progress.' });
      return;
    }

    await updateRepoStatus(repo.id, 'indexing');
    activeIndexingUrls.add(normalizedUrl);

    indexRepository(normalizedUrl, targetStrategies)
      .catch((err) => {
        console.error(`[Background Indexer] Error indexing ${repoName}:`, err);
      })
      .finally(() => {
        activeIndexingUrls.delete(normalizedUrl);
      });

    res.status(202).json({
      id: repo.id,
      name: repo.name,
      status: 'indexing',
      message: 'Indexing initiated.',
    });
  } catch (err: any) {
    console.error('[API] Error in POST /api/repos:', err);
    res.status(500).json({ error: 'Internal server error initializing repository.' });
  }
});

/**
 * GET /api/repos/:id
 */
reposRouter.get('/:id', async (req: Request, res: Response): Promise<void> => {
  const repoId = parseInt(req.params.id, 10);

  if (isNaN(repoId)) {
    res.status(400).json({ error: 'Invalid repository ID.' });
    return;
  }

  try {
    const repo = await getRepoById(repoId);
    if (!repo) {
      res.status(404).json({ error: 'Repository not found.' });
      return;
    }

    res.json({
      id: repo.id,
      url: repo.url,
      name: repo.name,
      status: repo.status,
      embeddingModel: repo.embeddingModel,
      createdAt: repo.createdAt,
      indexedAt: repo.indexedAt,
    });
  } catch (err: any) {
    console.error('[API] Error in GET /api/repos/:id:', err);
    res.status(500).json({ error: 'Internal server error fetching repository status.' });
  }
});

/**
 * POST /api/repos/:id/ask
 * Body: { question: string, strategy?: 'function' | 'fixed40', interviewMode?: boolean }
 *
 * Streams answer tokens and retrieved source citations via Server-Sent Events (SSE).
 */
reposRouter.post('/:id/ask', async (req: Request, res: Response): Promise<void> => {
  const repoId = parseInt(req.params.id, 10);
  if (isNaN(repoId)) {
    res.status(400).json({ error: 'Invalid repository ID.' });
    return;
  }

  const { question, strategy = 'function', interviewMode = false } = req.body;
  if (!question || typeof question !== 'string' || !question.trim()) {
    res.status(400).json({ error: 'A non-empty "question" field is required.' });
    return;
  }

  if (strategy !== 'function' && strategy !== 'fixed40') {
    res.status(400).json({ error: 'Strategy must be either "function" or "fixed40".' });
    return;
  }

  if (typeof interviewMode !== 'boolean') {
    res.status(400).json({ error: 'interviewMode must be a boolean.' });
    return;
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders?.();

  const sendEvent = (event: 'token' | 'citations' | 'error' | 'done', data: unknown) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const abortController = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) {
      console.log(`[Ask] Client disconnected from repo ${repoId}. Aborting LLM stream...`);
      abortController.abort();
    }
  });

  try {
    const trimmedQuestion = question.trim();

    // Lazily index fixed40 baseline only when a user actually requests it
    if (strategy === 'fixed40') {
      const repoRecord = await getRepoById(repoId).catch(() => null);
      if (repoRecord && repoRecord.status === 'ready') {
        const fixedCount = await countChunksByStrategy(repoId, 'fixed40').catch(() => 1);
        if (fixedCount === 0) {
          sendEvent('token', {
            text: '_Indexing Fixed-40 baseline chunks for this repository (first-time switch)..._\n\n',
          });
          await indexRepository(repoRecord.url, ['fixed40']);
        }
      }
    }

    // 1. Retrieve top-8 chunks via hybrid pgvector + keyword/symbol fusion
    const searchResult = await searchCodebase(repoId, trimmedQuestion, strategy, 8);

    // 1b. Enrich context with repo file/symbol map + diverse workflow chunks for broad queries
    let llmChunks = searchResult.chunks;
    let repoOverview: string | undefined;
    let usedSupplementalChunks = false;

    if (searchResult.chunks.length > 0) {
      try {
        repoOverview = await getRepoFileStructure(repoId, strategy);

        const isBroadWorkflowQuery =
          /\b(workflow|architecture|overview|structure|flow|walkthrough|summary|end[- ]to[- ]end|how does .*(project|app|repo|system)|explain .*(project|app|repo|codebase))\b/i.test(
            trimmedQuestion
          );

        if (isBroadWorkflowQuery) {
          const excludeIds = searchResult.chunks.map((c) => c.id);
          const extraChunks = await getRepresentativeWorkflowChunks(repoId, strategy, excludeIds, 6);
          if (extraChunks.length > 0) {
            llmChunks = [...searchResult.chunks, ...extraChunks];
            usedSupplementalChunks = true;
          }
        }
      } catch (contextErr) {
        console.warn(`[Ask] Non-fatal error enriching repo context for ${repoId}:`, contextErr);
      }
    }

    // 2. Stream LLM answer tokens
    let fullResponseText = '';
    for await (const token of streamAnswer(
      trimmedQuestion,
      llmChunks,
      abortController.signal,
      repoOverview,
      interviewMode
    )) {
      if (abortController.signal.aborted) break;
      fullResponseText += token;
      sendEvent('token', { text: token });
    }

    // 3. Send citations aligned with referenced code and done event
    if (!abortController.signal.aborted) {
      let finalCitations: Citation[] = searchResult.citations;

      if (usedSupplementalChunks && fullResponseText) {
        const repo = await getRepoById(repoId).catch(() => null);
        if (repo) {
          const responseLower = fullResponseText.toLowerCase();
          const rankedChunks = [...llmChunks].sort((a, b) => {
            const aBase = a.filePath.split('/').pop()?.toLowerCase() || '';
            const bBase = b.filePath.split('/').pop()?.toLowerCase() || '';
            const aHit =
              (responseLower.includes(a.filePath.toLowerCase()) ? 3 : 0) +
              (aBase && responseLower.includes(aBase) ? 2 : 0) +
              (!a.symbolName.startsWith('chunk_') && responseLower.includes(a.symbolName.toLowerCase()) ? 2 : 0);
            const bHit =
              (responseLower.includes(b.filePath.toLowerCase()) ? 3 : 0) +
              (bBase && responseLower.includes(bBase) ? 2 : 0) +
              (!b.symbolName.startsWith('chunk_') && responseLower.includes(b.symbolName.toLowerCase()) ? 2 : 0);
            if (bHit !== aHit) return bHit - aHit;
            return b.similarity - a.similarity;
          });

          const seenKeys = new Set<string>();
          const aligned: Citation[] = [];
          for (const chunk of rankedChunks) {
            const key = `${chunk.filePath}:${chunk.startLine}-${chunk.endLine}`;
            if (seenKeys.has(key)) continue;
            seenKeys.add(key);
            aligned.push({
              filePath: chunk.filePath,
              startLine: chunk.startLine,
              endLine: chunk.endLine,
              symbolName: chunk.symbolName,
              githubUrl: buildCitationUrl(repo.url, chunk.filePath, chunk.startLine, chunk.endLine),
            });
            if (aligned.length >= 8) break;
          }

          if (aligned.length > 0) {
            finalCitations = aligned;
          }
        }
      }

      sendEvent('citations', finalCitations);
      sendEvent('done', {});
    }
  } catch (err: any) {
    console.error(`[Ask] Error processing question for repo ${repoId}:`, err);
    if (!res.writableEnded) {
      sendEvent('error', { message: err?.message || 'Error generating answer.' });
    }
  } finally {
    if (!res.writableEnded) {
      res.end();
    }
  }
});
