import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as embeddings from './embeddings';
import * as vectorStore from './vectorStore';
import { searchCodebase, buildCitationUrl } from './search';

describe('search service', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('buildCitationUrl', () => {
    it('builds valid GitHub URL with single line anchor when startLine === endLine', () => {
      const url = buildCitationUrl('https://github.com/expressjs/express/', '/lib/router.js', 42, 42);
      expect(url).toBe('https://github.com/expressjs/express/blob/HEAD/lib/router.js#L42');
    });

    it('builds valid GitHub URL with line range anchor when startLine !== endLine', () => {
      const url = buildCitationUrl('https://github.com/expressjs/express', 'lib/application.js', 10, 55);
      expect(url).toBe('https://github.com/expressjs/express/blob/HEAD/lib/application.js#L10-L55');
    });
  });

  describe('searchCodebase', () => {
    it('throws when repository does not exist', async () => {
      vi.spyOn(vectorStore, 'getRepoById').mockResolvedValue(null);

      await expect(searchCodebase(999, 'How do routes work?')).rejects.toThrow(
        /Repository with ID 999 not found/
      );
    });

    it('throws when repository is not ready', async () => {
      vi.spyOn(vectorStore, 'getRepoById').mockResolvedValue({
        id: 1,
        url: 'https://github.com/expressjs/express',
        name: 'expressjs/express',
        status: 'indexing',
        createdAt: new Date(),
        indexedAt: null,
      });

      await expect(searchCodebase(1, 'How do routes work?')).rejects.toThrow(
        /is not ready for search. Current status: indexing/
      );
    });

    it('throws when repository embedding model mismatches active model', async () => {
      vi.spyOn(vectorStore, 'getRepoById').mockResolvedValue({
        id: 2,
        url: 'https://github.com/expressjs/express',
        name: 'expressjs/express',
        status: 'ready',
        embeddingModel: null,
        createdAt: new Date(),
        indexedAt: new Date(),
      });

      await expect(searchCodebase(2, 'How do routes work?')).rejects.toThrow(/Re-index first/i);
    });

    it('embeds query, performs hybrid search (default top-8), and formats citations', async () => {
      vi.spyOn(vectorStore, 'getRepoById').mockResolvedValue({
        id: 10,
        url: 'https://github.com/expressjs/express',
        name: 'expressjs/express',
        status: 'ready',
        embeddingModel: embeddings.getActiveEmbeddingModel(),
        createdAt: new Date(),
        indexedAt: new Date(),
      });

      const mockQueryVector = new Array(768).fill(0.05);
      vi.spyOn(embeddings, 'embedQuery').mockResolvedValue(mockQueryVector);

      const mockChunks: vectorStore.SearchResult[] = [
        {
          id: 1,
          filePath: 'lib/router/route.js',
          startLine: 20,
          endLine: 45,
          symbolName: 'Route.prototype.dispatch',
          code: 'function dispatch() {}',
          strategy: 'function',
          similarity: 0.92,
        },
        {
          id: 2,
          filePath: 'lib/router/index.js',
          startLine: 130,
          endLine: 180,
          symbolName: 'proto.handle',
          code: 'function handle() {}',
          strategy: 'function',
          similarity: 0.88,
        },
      ];

      const searchSpy = vi.spyOn(vectorStore, 'searchHybridChunks').mockResolvedValue(mockChunks);

      const result = await searchCodebase(10, 'How are requests dispatched?', 'function');

      expect(embeddings.embedQuery).toHaveBeenCalledWith('How are requests dispatched?');
      expect(searchSpy).toHaveBeenCalledWith(
        10,
        mockQueryVector,
        'How are requests dispatched?',
        'function',
        8
      );

      expect(result.question).toBe('How are requests dispatched?');
      expect(result.strategy).toBe('function');
      expect(result.chunks).toEqual(mockChunks);

      expect(result.citations).toHaveLength(2);
      expect(result.citations[0]).toEqual({
        filePath: 'lib/router/route.js',
        startLine: 20,
        endLine: 45,
        symbolName: 'Route.prototype.dispatch',
        githubUrl: 'https://github.com/expressjs/express/blob/HEAD/lib/router/route.js#L20-L45',
      });
    });
  });
});
