import { describe, it, expect, vi } from 'vitest';
import {
  EmbeddingService,
  EmbeddingClient,
  EMBEDDING_DIMENSION,
  DEFAULT_EMBEDDING_MODEL,
  DocumentToEmbed,
} from './embeddings';

describe('EmbeddingService', () => {
  function createDummyVector(seed = 1): number[] {
    const vec = new Array(EMBEDDING_DIMENSION).fill(0);
    vec[0] = seed;
    return vec;
  }

  it('throws an error if GEMINI_API_KEY is not configured', () => {
    expect(() => new EmbeddingService('')).toThrow(/GEMINI_API_KEY is not configured/);
    expect(() => new EmbeddingService('your-gemini-api-key-here')).toThrow(/GEMINI_API_KEY is not configured/);
  });

  describe('embedDocuments', () => {
    it('returns empty array when input is empty', async () => {
      const mockClient: EmbeddingClient = {
        embedBatch: vi.fn(),
        embedQuery: vi.fn(),
      };

      const service = new EmbeddingService(undefined, undefined, mockClient);
      const result = await service.embedDocuments([]);
      expect(result).toEqual([]);
      expect(mockClient.embedBatch).not.toHaveBeenCalled();
    });

    it('embeds documents in batches of 30 with context text and validates dimensions', async () => {
      const docs: DocumentToEmbed[] = Array.from({ length: 35 }, (_, i) => ({
        text: `// File: a.ts\n// Symbol: foo${i}\nfunction foo${i}() {}`,
        title: `foo${i}`,
      }));

      const mockEmbedBatch = vi.fn().mockImplementation(async (texts: string[]) => {
        return texts.map((_, idx) => createDummyVector(idx + 1));
      });

      const mockClient: EmbeddingClient = {
        embedBatch: mockEmbedBatch,
        embedQuery: vi.fn(),
      };

      const service = new EmbeddingService(undefined, undefined, mockClient);
      const embeddings = await service.embedDocuments(docs);

      expect(mockEmbedBatch).toHaveBeenCalledTimes(2);
      expect(mockEmbedBatch.mock.calls[0][0]).toHaveLength(30);
      expect(mockEmbedBatch.mock.calls[0][0][0]).toContain('// File: a.ts');
      expect(mockEmbedBatch.mock.calls[0][1]).toBe(DEFAULT_EMBEDDING_MODEL);
      expect(mockEmbedBatch.mock.calls[1][0]).toHaveLength(5);

      expect(embeddings).toHaveLength(35);
      expect(embeddings[0]).toHaveLength(EMBEDDING_DIMENSION);
    });

    it('retries with backoff when embedBatch fails with 429 quota error', async () => {
      let callCount = 0;
      const mockEmbedBatch = vi.fn().mockImplementation(async () => {
        callCount++;
        if (callCount === 1) {
          throw new Error('429 Resource has been exhausted (e.g. check quota)');
        }
        return [createDummyVector(42)];
      });

      const mockClient: EmbeddingClient = {
        embedBatch: mockEmbedBatch,
        embedQuery: vi.fn(),
      };

      const service = new EmbeddingService(undefined, undefined, mockClient);
      const result = await service.embedDocuments([{ text: 'const x = 1;' }]);

      expect(callCount).toBe(2);
      expect(result).toHaveLength(1);
      expect(result[0][0]).toBe(42);
    });

    it('validates vector dimensions and throws if dimension is incorrect', async () => {
      const mockClient: EmbeddingClient = {
        embedBatch: vi.fn().mockResolvedValue([[0.1, 0.2]]),
        embedQuery: vi.fn(),
      };

      const service = new EmbeddingService(undefined, undefined, mockClient);

      await expect(
        service.embedDocuments([{ text: 'bad dimension code' }])
      ).rejects.toThrow(/Invalid embedding dimension/);
    });
  });

  describe('embedQuery', () => {
    it('throws when query is empty', async () => {
      const mockClient: EmbeddingClient = {
        embedBatch: vi.fn(),
        embedQuery: vi.fn(),
      };

      const service = new EmbeddingService(undefined, undefined, mockClient);
      await expect(service.embedQuery('   ')).rejects.toThrow(/cannot be empty/);
    });

    it('embeds query using configured model and validates 768 dimensions', async () => {
      const mockEmbedQuery = vi.fn().mockResolvedValue(createDummyVector(99));

      const mockClient: EmbeddingClient = {
        embedBatch: vi.fn(),
        embedQuery: mockEmbedQuery,
      };

      const service = new EmbeddingService(undefined, undefined, mockClient);
      const vector = await service.embedQuery('How does authentication work?');

      expect(mockEmbedQuery).toHaveBeenCalledWith(
        'How does authentication work?',
        DEFAULT_EMBEDDING_MODEL
      );
      expect(vector).toHaveLength(EMBEDDING_DIMENSION);
      expect(vector[0]).toBe(99);
    });
  });
});
