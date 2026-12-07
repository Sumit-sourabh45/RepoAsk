/**
 * eval/run.ts — Evaluation benchmark script for RepoAsk.
 *
 * Compares two retrieval strategies on the same repository:
 *   1. Function Chunker (AST-based + Express/CJS assignments + preambles)
 *   2. Fixed-40 Chunker (40-line sliding window baseline)
 *
 * Usage:
 *   npm run eval
 *   npm run eval -- --mock   (use deterministic mock embeddings without hitting Gemini quota)
 */

import fs from 'fs';
import path from 'path';
import dotenv from '../server/node_modules/dotenv';

dotenv.config({ path: path.resolve(__dirname, '../server/.env') });

import { query, getPool } from '../server/src/db/client';
import { indexRepository } from '../server/src/services/indexer';
import { searchCodebase } from '../server/src/services/search';
import { findOrCreateRepo, countChunksByStrategy } from '../server/src/services/vectorStore';
import { validateGitHubUrl } from '../server/src/services/git';
import {
  EmbeddingService,
  EmbeddingClient,
  setEmbeddingService,
  getActiveEmbeddingModel,
} from '../server/src/services/embeddings';

interface EvaluationQuestion {
  id: number;
  question: string;
  expectedFile: string;
  expectedSymbol?: string;
  description: string;
}

interface QuestionsFile {
  repository: {
    url: string;
    slug: string;
  };
  questions: EvaluationQuestion[];
}

interface QuestionEvaluationResult {
  id: number;
  question: string;
  expectedFile: string;
  expectedSymbol?: string;
  functionResult: {
    isHit: boolean;
    topMatches: string[];
    topSimilarities: number[];
  };
  fixed40Result: {
    isHit: boolean;
    topMatches: string[];
    topSimilarities: number[];
  };
}

function computeDeterministic768Vector(text: string): number[] {
  const vec = new Float64Array(768);
  const words = text.toLowerCase().match(/[a-z0-9_]+/g) || [];

  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    let h = 2166136261;
    for (let j = 0; j < word.length; j++) {
      h ^= word.charCodeAt(j);
      h = Math.imul(h, 16777619);
    }
    const idx = Math.abs(h) % 768;
    const sign = (h & 0x1000) ? 1 : -1;
    vec[idx] += sign * (1.0 + Math.log(Math.max(word.length, 2)));
  }

  let normSq = 0;
  for (let i = 0; i < 768; i++) normSq += vec[i] * vec[i];
  const norm = Math.sqrt(normSq);
  if (norm > 0) {
    for (let i = 0; i < 768; i++) vec[i] /= norm;
  } else {
    vec[0] = 1;
  }
  return Array.from(vec);
}

function createMockEmbeddingClient(): EmbeddingClient {
  return {
    async embedBatch(texts: string[]): Promise<number[][]> {
      return texts.map((t) => computeDeterministic768Vector(t));
    },
    async embedQuery(text: string): Promise<number[]> {
      return computeDeterministic768Vector(text);
    },
  };
}

async function runBenchmark() {
  console.log('\n================================================================');
  console.log('       RepoAsk Retrieval Evaluation Benchmark (Recall@5)        ');
  console.log('================================================================\n');

  const useMock = process.argv.includes('--mock');
  if (useMock) {
    console.log('[Notice] --mock enabled. Using deterministic 768-dim test embeddings.');
    setEmbeddingService(new EmbeddingService(undefined, undefined, createMockEmbeddingClient()));
  } else {
    console.log(`[Notice] Using live Gemini model: ${getActiveEmbeddingModel()}`);
  }

  const questionsPath = path.resolve(__dirname, 'questions.json');
  if (!fs.existsSync(questionsPath)) {
    throw new Error(`Evaluation questions file not found at ${questionsPath}`);
  }

  const benchmarkConfig: QuestionsFile = JSON.parse(fs.readFileSync(questionsPath, 'utf8'));
  const { repository, questions } = benchmarkConfig;

  console.log(`Target Repository : ${repository.slug} (${repository.url})`);
  console.log(`Questions Count   : ${questions.length}\n`);

  const { normalizedUrl, repoName } = validateGitHubUrl(repository.url);
  let repo = await findOrCreateRepo(normalizedUrl, repoName);

  const activeModel = getActiveEmbeddingModel();
  const hasFixed40 = repo.status === 'ready' ? (await countChunksByStrategy(repo.id, 'fixed40')) > 0 : false;
  const needsReindex =
    repo.status !== 'ready' || !hasFixed40 || repo.embeddingModel !== activeModel;

  if (needsReindex) {
    console.log(`[Eval] Indexing both strategies for ${repoName}...`);
    const indexResult = await indexRepository(normalizedUrl, ['function', 'fixed40']);
    repo = indexResult.repo;
    console.log(
      `[Eval] Indexing complete! AST: ${indexResult.functionChunksCount}, Fallback: ${indexResult.fallbackChunksCount}, Fixed-40: ${indexResult.fixed40ChunksCount}`
    );
  } else {
    console.log(`[Eval] Repository ${repoName} is already indexed with both strategies (ID: ${repo.id}).`);
  }

  const countsRes = await query<{ strategy: string; count: string }>(
    'SELECT strategy, COUNT(*) as count FROM chunks WHERE repo_id = $1 GROUP BY strategy ORDER BY strategy',
    [repo.id]
  );
  console.log('[Eval] Indexed Chunk Distribution:');
  for (const row of countsRes.rows) {
    console.log(`  - Strategy "${row.strategy}": ${row.count} chunks`);
  }
  console.log('');

  const results: QuestionEvaluationResult[] = [];
  let functionHits = 0;
  let fixed40Hits = 0;

  for (const q of questions) {
    process.stdout.write(`Evaluating Q${q.id}/${questions.length}: "${q.question.slice(0, 48)}..." `);

    const fnSearch = await searchCodebase(repo.id, q.question, 'function', 5);
    const fnHit = fnSearch.chunks.some((chunk) =>
      chunk.filePath.toLowerCase().includes(q.expectedFile.toLowerCase())
    );
    if (fnHit) functionHits++;

    const fixSearch = await searchCodebase(repo.id, q.question, 'fixed40', 5);
    const fixHit = fixSearch.chunks.some((chunk) =>
      chunk.filePath.toLowerCase().includes(q.expectedFile.toLowerCase())
    );
    if (fixHit) fixed40Hits++;

    results.push({
      id: q.id,
      question: q.question,
      expectedFile: q.expectedFile,
      expectedSymbol: q.expectedSymbol,
      functionResult: {
        isHit: fnHit,
        topMatches: fnSearch.chunks.map((c) => `${c.filePath} (${c.symbolName})`),
        topSimilarities: fnSearch.chunks.map((c) => Math.round(c.similarity * 1000) / 1000),
      },
      fixed40Result: {
        isHit: fixHit,
        topMatches: fixSearch.chunks.map((c) => `${c.filePath} (L${c.startLine}-${c.endLine})`),
        topSimilarities: fixSearch.chunks.map((c) => Math.round(c.similarity * 1000) / 1000),
      },
    });

    console.log(`[AST: ${fnHit ? 'HIT' : 'MISS'} | Fixed-40: ${fixHit ? 'HIT' : 'MISS'}]`);
  }

  console.log('\n---------------------------------------------------------------------------------------------------------');
  console.log('| ID | Question (Truncated)                     | Expected File     | Function AST | Fixed-40 Lines |');
  console.log('---------------------------------------------------------------------------------------------------------');
  for (const r of results) {
    const qShort = r.question.length > 40 ? r.question.slice(0, 37) + '...' : r.question.padEnd(40);
    const expShort = r.expectedFile.padEnd(17);
    const fnBadge = r.functionResult.isHit ? '  HIT (1)   ' : '  MISS (0)  ';
    const fixBadge = r.fixed40Result.isHit ? '   HIT (1)    ' : '   MISS (0)   ';
    console.log(`| ${String(r.id).padStart(2)} | ${qShort} | ${expShort} | ${fnBadge} | ${fixBadge} |`);
  }
  console.log('---------------------------------------------------------------------------------------------------------\n');

  const total = questions.length;
  const functionRecall = Math.round((functionHits / total) * 1000) / 10;
  const fixed40Recall = Math.round((fixed40Hits / total) * 1000) / 10;

  console.log('================================================================');
  console.log('                   FINAL BENCHMARK SUMMARY                      ');
  console.log('================================================================');
  console.log(`Total Questions Evaluated : ${total}`);
  console.log(`Function Chunker (AST)    : ${functionHits}/${total} hits  -->  Recall@5: ${functionRecall}%`);
  console.log(`Fixed-40 Chunker Baseline : ${fixed40Hits}/${total} hits  -->  Recall@5: ${fixed40Recall}%`);
  console.log(`AST Advantage Over Naive  : +${Math.round((functionRecall - fixed40Recall) * 10) / 10}%\n`);

  const resultsOutput = {
    evaluatedAt: new Date().toISOString(),
    repository: repository.slug,
    totalQuestions: total,
    summary: {
      functionAST: {
        hits: functionHits,
        misses: total - functionHits,
        recallAt5: `${functionRecall}%`,
      },
      fixed40Baseline: {
        hits: fixed40Hits,
        misses: total - fixed40Hits,
        recallAt5: `${fixed40Recall}%`,
      },
      astAdvantage: `+${Math.round((functionRecall - fixed40Recall) * 10) / 10}%`,
    },
    details: results,
  };

  const resultsPath = path.resolve(__dirname, 'results.json');
  fs.writeFileSync(resultsPath, JSON.stringify(resultsOutput, null, 2), 'utf8');
  console.log(`Detailed results saved to ${resultsPath}\n`);

  await getPool().end();
}

runBenchmark().catch((err) => {
  console.error('\n[Benchmark Error]:', err);
  process.exit(1);
});
