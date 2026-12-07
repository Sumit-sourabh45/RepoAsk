import { describe, it, expect, vi, beforeEach } from 'vitest';
import fs from 'fs';
import * as git from './git';
import * as fileFilter from './fileFilter';
import * as embeddings from './embeddings';
import * as vectorStore from './vectorStore';
import { indexRepository } from './indexer';

describe('indexer service', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('defaults to indexing only the function strategy and prepends File/Symbol context header', async () => {
    const mockRepo: vectorStore.RepoRecord = {
      id: 7,
      url: 'https://github.com/expressjs/express',
      name: 'expressjs/express',
      status: 'pending',
      embeddingModel: null,
      createdAt: new Date(),
      indexedAt: null,
    };

    vi.spyOn(vectorStore, 'findOrCreateRepo').mockResolvedValue(mockRepo);
    const updateStatusSpy = vi.spyOn(vectorStore, 'updateRepoStatus').mockResolvedValue();
    const deleteChunksSpy = vi.spyOn(vectorStore, 'deleteChunksByRepo').mockResolvedValue();
    const insertChunksSpy = vi.spyOn(vectorStore, 'insertChunks').mockResolvedValue(1);

    const mockCleanup = vi.fn();
    vi.spyOn(git, 'cloneRepo').mockResolvedValue({
      clonePath: '/tmp/repoask-test123',
      cleanup: mockCleanup,
    });

    vi.spyOn(fileFilter, 'filterFiles').mockReturnValue(['src/app.ts']);
    vi.spyOn(fs, 'readFileSync').mockReturnValue('export function startApp() { return 1; }');

    const dummyEmbedding = new Array(768).fill(0.1);
    const embedSpy = vi.spyOn(embeddings, 'embedDocuments').mockResolvedValue([dummyEmbedding]);

    const result = await indexRepository('https://github.com/expressjs/express');

    expect(updateStatusSpy).toHaveBeenCalledWith(7, 'indexing');
    expect(updateStatusSpy).toHaveBeenCalledWith(7, 'ready', embeddings.getActiveEmbeddingModel());
    expect(embedSpy).toHaveBeenCalledWith([
      expect.objectContaining({
        text: '// File: src/app.ts\n// Symbol: startApp\nexport function startApp() { return 1; }',
      }),
    ]);
    expect(mockCleanup).toHaveBeenCalled();
    expect(deleteChunksSpy).toHaveBeenCalledWith(7, ['function', 'function_fallback']);
    expect(insertChunksSpy).toHaveBeenCalledTimes(1);

    expect(result.filesScanned).toBe(1);
    expect(result.functionChunksCount).toBe(1);
    expect(result.fixed40ChunksCount).toBe(0);
  });

  it('indexes both strategies when explicitly requested (for evaluation benchmark)', async () => {
    const mockRepo: vectorStore.RepoRecord = {
      id: 9,
      url: 'https://github.com/expressjs/express',
      name: 'expressjs/express',
      status: 'pending',
      embeddingModel: embeddings.getActiveEmbeddingModel(),
      createdAt: new Date(),
      indexedAt: null,
    };

    vi.spyOn(vectorStore, 'findOrCreateRepo').mockResolvedValue(mockRepo);
    vi.spyOn(vectorStore, 'updateRepoStatus').mockResolvedValue();
    const deleteChunksSpy = vi.spyOn(vectorStore, 'deleteChunksByRepo').mockResolvedValue();
    const insertChunksSpy = vi.spyOn(vectorStore, 'insertChunks').mockResolvedValue(2);

    vi.spyOn(git, 'cloneRepo').mockResolvedValue({
      clonePath: '/tmp/repoask-eval',
      cleanup: vi.fn(),
    });
    vi.spyOn(fileFilter, 'filterFiles').mockReturnValue(['src/app.ts']);
    vi.spyOn(fs, 'readFileSync').mockReturnValue('export function startApp() { return 1; }');

    const dummyEmbedding = new Array(768).fill(0.1);
    vi.spyOn(embeddings, 'embedDocuments').mockResolvedValue([dummyEmbedding, dummyEmbedding]);

    const result = await indexRepository('https://github.com/expressjs/express', [
      'function',
      'fixed40',
    ]);

    expect(deleteChunksSpy).toHaveBeenCalledWith(9, ['function', 'function_fallback', 'fixed40']);
    expect(insertChunksSpy).toHaveBeenCalledWith(
      9,
      expect.arrayContaining([
        expect.objectContaining({ strategy: 'function', symbolName: 'startApp' }),
        expect.objectContaining({ strategy: 'fixed40' }),
      ])
    );
    expect(result.functionChunksCount).toBe(1);
    expect(result.fixed40ChunksCount).toBe(1);
  });

  it('ensures cleanup is called and sets status to failed when an error occurs', async () => {
    const mockRepo: vectorStore.RepoRecord = {
      id: 8,
      url: 'https://github.com/invalid/repo',
      name: 'invalid/repo',
      status: 'pending',
      createdAt: new Date(),
      indexedAt: null,
    };

    vi.spyOn(vectorStore, 'findOrCreateRepo').mockResolvedValue(mockRepo);
    const updateStatusSpy = vi.spyOn(vectorStore, 'updateRepoStatus').mockResolvedValue();

    const mockCleanup = vi.fn();
    vi.spyOn(git, 'cloneRepo').mockResolvedValue({
      clonePath: '/tmp/repoask-fail',
      cleanup: mockCleanup,
    });

    vi.spyOn(fileFilter, 'filterFiles').mockImplementation(() => {
      throw new Error('Disk read error during filtering');
    });

    await expect(indexRepository('https://github.com/invalid/repo')).rejects.toThrow(
      'Disk read error during filtering'
    );

    expect(mockCleanup).toHaveBeenCalled();
    expect(updateStatusSpy).toHaveBeenCalledWith(8, 'failed');
  });
});
