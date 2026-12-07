import { describe, it, expect, vi } from 'vitest';
import { LlmService, ChatClient, buildPrompt, buildSystemInstruction, DEFAULT_CHAT_MODEL } from './llm';
import { SearchResult } from './vectorStore';

describe('llm service', () => {
  const sampleChunks: SearchResult[] = [
    {
      id: 1,
      filePath: 'src/auth.ts',
      startLine: 10,
      endLine: 25,
      symbolName: 'generateToken',
      code: 'function generateToken() { return "xyz"; }',
      strategy: 'function',
      similarity: 0.95,
    },
  ];

  it('throws an error if GEMINI_API_KEY is not configured', () => {
    expect(() => new LlmService('')).toThrow(/GEMINI_API_KEY is not configured/);
    expect(() => new LlmService('your-gemini-api-key-here')).toThrow(/GEMINI_API_KEY is not configured/);
  });

  describe('buildPrompt', () => {
    it('formats context chunks with file path, line numbers, symbol name and question', () => {
      const prompt = buildPrompt('How is the token generated?', sampleChunks);

      expect(prompt).toContain('File: src/auth.ts (Lines 10-25) | Symbol: generateToken');
      expect(prompt).toContain('function generateToken() { return "xyz"; }');
      expect(prompt).toContain('### User Question:');
      expect(prompt).toContain('How is the token generated?');
    });

    it('includes repository overview map when provided', () => {
      const prompt = buildPrompt('How does auth work?', sampleChunks, '- src/auth.ts (generateToken)');
      expect(prompt).toContain('### Repository File & Symbol Map:');
      expect(prompt).toContain('- src/auth.ts (generateToken)');
    });

    it('handles empty chunks array gracefully', () => {
      const prompt = buildPrompt('Any auth here?', []);
      expect(prompt).toContain('No relevant code chunks retrieved.');
    });
  });

  describe('buildSystemInstruction', () => {
    it('omits interview prep rules when interviewMode is false', () => {
      const instruction = buildSystemInstruction(false);

      expect(instruction).toContain('Style Rules:');
      expect(instruction).toContain('Grounding Rules:');
      expect(instruction).not.toContain('### Design choices & trade-offs');
      expect(instruction).not.toContain('### Likely interview questions');
      expect(instruction).not.toContain('### How to say this in an interview');
    });

    it('appends interview prep rules 8-11 when interviewMode is true', () => {
      const instruction = buildSystemInstruction(true);

      expect(instruction).toContain('explain and defend it in a technical interview');
      expect(instruction).toContain('### Design choices & trade-offs');
      expect(instruction).toContain('### Limitations & improvements');
      expect(instruction).toContain('### Likely interview questions');
      expect(instruction).toContain('### How to say this in an interview');
    });
  });

  describe('streamAnswer', () => {
    it('yields tokens from generateStream', async () => {
      async function* mockStream() {
        yield { text: 'To ' };
        yield { text: 'generate ' };
        yield { text: 'tokens, ' };
        yield { text: 'use JWT.' };
      }

      const mockClient: ChatClient = {
        generateStream: vi.fn().mockResolvedValue(mockStream()),
      };

      const service = new LlmService(undefined, undefined, mockClient);
      const tokens: string[] = [];

      for await (const token of service.streamAnswer('How are tokens made?', sampleChunks)) {
        tokens.push(token);
      }

      expect(tokens).toEqual(['To ', 'generate ', 'tokens, ', 'use JWT.']);
      expect(mockClient.generateStream).toHaveBeenCalled();
    });

    it('passes interview-mode system instruction when interviewMode is true', async () => {
      async function* mockStream() {
        yield { text: 'Answer' };
      }

      const mockClient: ChatClient = {
        generateStream: vi.fn().mockResolvedValue(mockStream()),
      };

      const service = new LlmService(undefined, undefined, mockClient);
      for await (const _token of service.streamAnswer('How does auth work?', sampleChunks, undefined, undefined, true)) {
        // consume
      }

      expect(mockClient.generateStream).toHaveBeenCalledWith(
        expect.any(String),
        expect.stringContaining('### Design choices & trade-offs'),
        expect.any(String)
      );
    });

    it('stops streaming when abort signal is triggered', async () => {
      const controller = new AbortController();

      async function* mockStream() {
        yield { text: 'Token 1' };
        controller.abort(); // simulate disconnect
        yield { text: 'Token 2' };
        yield { text: 'Token 3' };
      }

      const mockClient: ChatClient = {
        generateStream: vi.fn().mockResolvedValue(mockStream()),
      };

      const service = new LlmService(undefined, undefined, mockClient);
      const tokens: string[] = [];

      for await (const token of service.streamAnswer('How are tokens made?', sampleChunks, controller.signal)) {
        tokens.push(token);
      }

      expect(tokens).toEqual(['Token 1']);
    });

    it('uses gemini-3.5-flash-lite by default and falls back to gemini-3.1-flash-lite on 404', async () => {
      expect(DEFAULT_CHAT_MODEL).toBe('gemini-3.5-flash-lite');

      async function* fallbackStream() {
        yield { text: 'Recovered' };
      }

      const mockClient: ChatClient = {
        generateStream: vi
          .fn()
          .mockRejectedValueOnce(new Error('404 Not Found'))
          .mockResolvedValueOnce(fallbackStream()),
      };

      const service = new LlmService(undefined, DEFAULT_CHAT_MODEL, mockClient);
      const tokens: string[] = [];
      for await (const token of service.streamAnswer('Test?', sampleChunks)) {
        tokens.push(token);
      }

      expect(tokens).toEqual(['Recovered']);
      expect(mockClient.generateStream).toHaveBeenNthCalledWith(
        1,
        expect.any(String),
        expect.any(String),
        'gemini-3.5-flash-lite'
      );
      expect(mockClient.generateStream).toHaveBeenNthCalledWith(
        2,
        expect.any(String),
        expect.any(String),
        'gemini-3.1-flash-lite'
      );
    });

    it('recovers from mid-stream 503 UNAVAILABLE by falling back and continuing from partial output', async () => {
      async function* interruptedStream() {
        yield { text: 'First part ' };
        throw new Error('got status: UNAVAILABLE. {"error":{"code":503,"message":"high demand"}}');
      }

      async function* retryInterruptedStream() {
        yield { text: 'more ' };
        throw new Error('503 UNAVAILABLE');
      }

      async function* continuationStream() {
        yield { text: 'final part.' };
      }

      const mockClient: ChatClient = {
        generateStream: vi
          .fn()
          .mockResolvedValueOnce(interruptedStream())
          .mockResolvedValueOnce(retryInterruptedStream())
          .mockResolvedValueOnce(continuationStream()),
      };

      const service = new LlmService(undefined, DEFAULT_CHAT_MODEL, mockClient);
      const tokens: string[] = [];
      for await (const token of service.streamAnswer('Walk me through?', sampleChunks)) {
        tokens.push(token);
      }

      expect(tokens).toEqual(['First part ', 'more ', 'final part.']);
      expect(mockClient.generateStream).toHaveBeenNthCalledWith(
        3,
        expect.stringContaining('First part more '),
        expect.any(String),
        'gemini-3.1-flash-lite'
      );
    });
  });
});
