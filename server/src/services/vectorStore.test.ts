import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as dbClient from '../db/client';
import {
  findOrCreateRepo,
  updateRepoStatus,
  insertChunks,
  searchSimilarChunks,
  searchHybridChunks,
  extractSearchTerms,
  ChunkRecord,
} from './vectorStore';

describe('vectorStore', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('findOrCreateRepo', () => {
    it('returns existing repo when found', async () => {
      const mockRow = {
        id: 1,
        url: 'https://github.com/expressjs/express',
        name: 'expressjs/express',
        status: 'ready',
        embedding_model: 'gemini-embedding-001',
        created_at: new Date('2026-01-01'),
        indexed_at: new Date('2026-01-01'),
      };
      vi.spyOn(dbClient, 'query').mockResolvedValueOnce({
        rows: [mockRow],
      } as unknown as Awaited<ReturnType<typeof dbClient.query>>);

      const repo = await findOrCreateRepo('https://github.com/expressjs/express', 'expressjs/express');

      expect(repo.id).toBe(1);
      expect(repo.name).toBe('expressjs/express');
      expect(repo.status).toBe('ready');
      expect(repo.embeddingModel).toBe('gemini-embedding-001');
    });

    it('inserts and returns new repo when not found', async () => {
      vi.spyOn(dbClient, 'query')
        .mockResolvedValueOnce({ rows: [] } as unknown as Awaited<ReturnType<typeof dbClient.query>>)
        .mockResolvedValueOnce({
          rows: [
            {
              id: 2,
              url: 'https://github.com/facebook/react',
              name: 'facebook/react',
              status: 'pending',
              embedding_model: null,
              created_at: new Date(),
              indexed_at: null,
            },
          ],
        } as unknown as Awaited<ReturnType<typeof dbClient.query>>);

      const repo = await findOrCreateRepo('https://github.com/facebook/react', 'facebook/react');

      expect(repo.id).toBe(2);
      expect(repo.status).toBe('pending');
    });
  });

  describe('updateRepoStatus', () => {
    it('updates status, embedding_model, and indexed_at when status is ready', async () => {
      const querySpy = vi.spyOn(dbClient, 'query').mockResolvedValue({} as unknown as Awaited<ReturnType<typeof dbClient.query>>);

      await updateRepoStatus(1, 'ready', 'gemini-embedding-001');

      expect(querySpy).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE repos SET status = $1, embedding_model = $2, indexed_at = NOW()'),
        ['ready', 'gemini-embedding-001', 1]
      );
    });

    it('updates status without setting indexed_at for other statuses', async () => {
      const querySpy = vi.spyOn(dbClient, 'query').mockResolvedValue({} as unknown as Awaited<ReturnType<typeof dbClient.query>>);

      await updateRepoStatus(1, 'indexing');

      expect(querySpy).toHaveBeenCalledWith(
        expect.stringContaining('UPDATE repos SET status = $1 WHERE id = $2'),
        ['indexing', 1]
      );
    });
  });

  describe('insertChunks', () => {
    it('returns 0 when chunk array is empty', async () => {
      const querySpy = vi.spyOn(dbClient, 'query');
      const count = await insertChunks(1, []);
      expect(count).toBe(0);
      expect(querySpy).not.toHaveBeenCalled();
    });

    it('batch inserts chunks with parameterized SQL and vector literals', async () => {
      const querySpy = vi.spyOn(dbClient, 'query').mockResolvedValue({} as unknown as Awaited<ReturnType<typeof dbClient.query>>);

      const chunks: ChunkRecord[] = [
        {
          filePath: 'src/a.ts',
          startLine: 1,
          endLine: 10,
          symbolName: 'foo',
          code: 'function foo() {}',
          strategy: 'function',
          embedding: [0.1, 0.2, 0.3],
        },
        {
          filePath: 'src/b.ts',
          startLine: 1,
          endLine: 40,
          symbolName: 'chunk_1_40',
          code: 'console.log(1);',
          strategy: 'fixed40',
          embedding: [0.4, 0.5, 0.6],
        },
      ];

      const inserted = await insertChunks(42, chunks);

      expect(inserted).toBe(2);
      expect(querySpy).toHaveBeenCalledTimes(1);

      const [sql, params] = querySpy.mock.calls[0];
      expect(sql).toContain('INSERT INTO chunks');
      expect(sql).toContain('($1, $2, $3, $4, $5, $6, $7, $8::vector)');
      expect(sql).toContain('($9, $10, $11, $12, $13, $14, $15, $16::vector)');
      expect(params).toHaveLength(16);
    });
  });

  describe('searchSimilarChunks', () => {
    it('executes filtered cosine search with iterative HNSW scan and function_fallback support', async () => {
      const mockRows = [
        {
          id: 101,
          filePath: 'src/auth.ts',
          startLine: 12,
          endLine: 35,
          symbolName: 'login',
          code: 'async function login() {}',
          strategy: 'function',
          similarity: '0.892',
        },
      ];

      const txSpy = vi.spyOn(dbClient, 'queryWithLocalSettings').mockResolvedValue({
        rows: mockRows,
      } as unknown as Awaited<ReturnType<typeof dbClient.queryWithLocalSettings>>);

      const results = await searchSimilarChunks(5, [0.1, 0.2, 0.3], 'function', 8);

      expect(results).toHaveLength(1);
      expect(results[0].symbolName).toBe('login');

      const [settings, sql, params] = txSpy.mock.calls[0];
      expect(settings).toContain('SET LOCAL hnsw.iterative_scan = relaxed_order');
      expect(settings).toContain('SET LOCAL hnsw.ef_search = 100');
      expect(sql).toContain('WHERE repo_id = $2 AND strategy = ANY($3::text[])');
      expect(sql).toContain('ORDER BY embedding <=> $1::vector ASC');
      expect(params).toEqual(['[0.1,0.2,0.3]', 5, ['function', 'function_fallback'], 8]);
    });
  });

  describe('hybrid search & keyword fusion', () => {
    it('extracts camelCase identifiers and tsquery tokens cleanly', () => {
      const terms = extractSearchTerms('What does parseOptions do in Command?');
      expect(terms.identifiers).toContain('parseOptions');
      expect(terms.identifiers).toContain('Command');
      expect(terms.orTsQuery).toContain('parseoptions');
      expect(terms.orTsQuery).toContain('parse');
      expect(terms.orTsQuery).toContain('options');
    });

    it('merges vector and exact symbol keyword hits using RRF', async () => {
      vi.spyOn(dbClient, 'queryWithLocalSettings').mockResolvedValue({
        rows: [
          {
            id: 1,
            filePath: 'lib/a.js',
            startLine: 1,
            endLine: 10,
            symbolName: 'otherFn',
            code: 'function otherFn() {}',
            strategy: 'function',
            similarity: '0.80',
          },
          {
            id: 2,
            filePath: 'lib/command.js',
            startLine: 50,
            endLine: 90,
            symbolName: 'parseOptions',
            code: 'function parseOptions() {}',
            strategy: 'function',
            similarity: '0.75',
          },
        ],
      } as unknown as Awaited<ReturnType<typeof dbClient.queryWithLocalSettings>>);

      vi.spyOn(dbClient, 'query').mockResolvedValue({
        rows: [
          {
            id: 2,
            filePath: 'lib/command.js',
            startLine: 50,
            endLine: 90,
            symbolName: 'parseOptions',
            code: 'function parseOptions() {}',
            strategy: 'function',
            exactSymbolHit: true,
            similarity: '2.5',
          },
        ],
      } as unknown as Awaited<ReturnType<typeof dbClient.query>>);

      const results = await searchHybridChunks(5, [0.1, 0.2], 'What does parseOptions do?', 'function', 8);

      // Chunk 2 (parseOptions) appeared in BOTH vector and exact keyword search, so RRF ranks it #1
      expect(results[0].symbolName).toBe('parseOptions');
      expect(results).toHaveLength(2);
    });
  });
});
