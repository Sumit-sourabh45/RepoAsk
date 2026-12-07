import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'http';
import { AddressInfo } from 'net';
import { app } from '../index';
import * as vectorStore from '../services/vectorStore';
import * as searchService from '../services/search';
import * as llmService from '../services/llm';

describe('Repo API Endpoints & SSE Streaming', () => {
  let server: http.Server;
  let baseUrl: string;

  beforeAll(async () => {
    // Start Express on an ephemeral port (0)
    server = app.listen(0);
    const addr = server.address() as AddressInfo;
    baseUrl = `http://localhost:${addr.port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    vi.restoreAllMocks();
  });

  describe('POST /api/repos', () => {
    it('returns 400 when URL is missing or invalid', async () => {
      const res1 = await fetch(`${baseUrl}/api/repos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      });
      expect(res1.status).toBe(400);

      const res2 = await fetch(`${baseUrl}/api/repos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://gitlab.com/not/github' }),
      });
      expect(res2.status).toBe(400);
      const data2 = await res2.json();
      expect(data2.error).toContain('github.com');
    });

    it('returns 200 if repo is already ready', async () => {
      vi.spyOn(vectorStore, 'findOrCreateRepo').mockResolvedValue({
        id: 5,
        url: 'https://github.com/expressjs/express',
        name: 'expressjs/express',
        status: 'ready',
        createdAt: new Date(),
        indexedAt: new Date(),
      });

      const res = await fetch(`${baseUrl}/api/repos`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: 'https://github.com/expressjs/express' }),
      });

      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data).toMatchObject({
        id: 5,
        status: 'ready',
      });
    });
  });

  describe('GET /api/repos/:id', () => {
    it('returns 400 for non-numeric ID', async () => {
      const res = await fetch(`${baseUrl}/api/repos/abc`);
      expect(res.status).toBe(400);
    });

    it('returns 404 when repo does not exist', async () => {
      vi.spyOn(vectorStore, 'getRepoById').mockResolvedValue(null);
      const res = await fetch(`${baseUrl}/api/repos/9999`);
      expect(res.status).toBe(404);
    });

    it('returns repo status when found', async () => {
      vi.spyOn(vectorStore, 'getRepoById').mockResolvedValue({
        id: 12,
        url: 'https://github.com/expressjs/express',
        name: 'expressjs/express',
        status: 'ready',
        createdAt: new Date('2026-01-01'),
        indexedAt: new Date('2026-01-01'),
      });

      const res = await fetch(`${baseUrl}/api/repos/12`);
      expect(res.status).toBe(200);
      const data = await res.json();
      expect(data.id).toBe(12);
      expect(data.status).toBe('ready');
      expect(data.name).toBe('expressjs/express');
    });
  });

  describe('POST /api/repos/:id/ask (SSE)', () => {
    it('returns 400 if question is empty', async () => {
      const res = await fetch(`${baseUrl}/api/repos/1/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: '   ' }),
      });
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toContain('non-empty "question"');
    });

    it('returns 400 for invalid strategy', async () => {
      const res = await fetch(`${baseUrl}/api/repos/1/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'How does it work?', strategy: 'invalid' }),
      });
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toContain('Strategy must be');
    });

    it('returns 400 when interviewMode is not a boolean', async () => {
      const res = await fetch(`${baseUrl}/api/repos/1/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'How does it work?', interviewMode: 'yes' }),
      });
      expect(res.status).toBe(400);
      const data = await res.json();
      expect(data.error).toContain('interviewMode must be a boolean');
    });

    it('forwards interviewMode=true to streamAnswer', async () => {
      vi.spyOn(searchService, 'searchCodebase').mockResolvedValue({
        question: 'How are routes dispatched?',
        strategy: 'function',
        chunks: [],
        citations: [],
      });

      async function* mockAnswerStream() {
        yield 'OK';
      }
      const streamSpy = vi
        .spyOn(llmService, 'streamAnswer')
        .mockImplementation(mockAnswerStream);

      const res = await fetch(`${baseUrl}/api/repos/1/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'How are routes dispatched?', interviewMode: true }),
      });

      expect(res.status).toBe(200);
      await res.text();
      expect(streamSpy).toHaveBeenCalledWith(
        'How are routes dispatched?',
        [],
        expect.any(AbortSignal),
        undefined,
        true
      );
    });

    it('streams tokens, citations, and done event via SSE', async () => {
      // Mock search retrieval
      const mockCitations: searchService.Citation[] = [
        {
          filePath: 'lib/router.js',
          startLine: 10,
          endLine: 30,
          symbolName: 'handle',
          githubUrl: 'https://github.com/expressjs/express/blob/HEAD/lib/router.js#L10-L30',
        },
      ];

      vi.spyOn(searchService, 'searchCodebase').mockResolvedValue({
        question: 'How are routes dispatched?',
        strategy: 'function',
        chunks: [],
        citations: mockCitations,
      });

      // Mock LLM streaming tokens
      async function* mockAnswerStream() {
        yield 'Routes ';
        yield 'are ';
        yield 'handled ';
        yield 'by Router.';
      }
      vi.spyOn(llmService, 'streamAnswer').mockImplementation(mockAnswerStream);

      const res = await fetch(`${baseUrl}/api/repos/1/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'How are routes dispatched?' }),
      });

      expect(res.status).toBe(200);
      expect(res.headers.get('content-type')).toContain('text/event-stream');
      expect(res.headers.get('cache-control')).toContain('no-cache');

      const text = await res.text();

      // Check SSE tokens
      expect(text).toContain('event: token\ndata: {"text":"Routes "}');
      expect(text).toContain('event: token\ndata: {"text":"are "}');
      expect(text).toContain('event: token\ndata: {"text":"handled "}');
      expect(text).toContain('event: token\ndata: {"text":"by Router."}');

      // Check SSE citations event
      expect(text).toContain('event: citations\ndata: [{"filePath":"lib/router.js"');

      // Check SSE done event
      expect(text).toContain('event: done\ndata: {}');
    });

    it('streams error event if similarity search fails', async () => {
      vi.spyOn(searchService, 'searchCodebase').mockRejectedValue(
        new Error('Database connection lost')
      );

      const res = await fetch(`${baseUrl}/api/repos/1/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: 'Will this fail?' }),
      });

      expect(res.status).toBe(200);
      const text = await res.text();
      expect(text).toContain('event: error\ndata: {"message":"Database connection lost"}');
    });
  });
});
