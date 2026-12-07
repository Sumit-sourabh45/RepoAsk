/**
 * services/embeddings.ts — Generate 768-dimensional vector embeddings via @google/genai.
 *
 * Responsibilities:
 *   1. Embed code chunks using taskType RETRIEVAL_DOCUMENT and outputDimensionality 768.
 *   2. Embed user queries using taskType RETRIEVAL_QUERY and outputDimensionality 768.
 *   3. Proactively pace batches using a sliding-window token/request bucket (~25k TPM, 80 RPM)
 *      so free-tier indexing runs smoothly instead of constantly slamming 429 walls.
 *   4. Exponential backoff + RetryInfo safety net on transient 429/5xx errors.
 *   5. Fail loudly if GEMINI_API_KEY is missing (no silent junk-vector fallbacks).
 */

import dotenv from 'dotenv';
import path from 'path';

// Load environment variables if not already loaded
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

// ─── Configuration Constants ──────────────────────────────────────────────────

/** Vector dimension matching PostgreSQL `vector(768)` column. */
export const EMBEDDING_DIMENSION = 768;

/** Default embedding model name. */
export const DEFAULT_EMBEDDING_MODEL = 'gemini-embedding-001';

/** Maximum items per batch request. */
const BATCH_SIZE = 30;

/** Maximum characters per chunk sent to embedding API (safely inside 2048-token limit). */
const MAX_EMBED_CHARS = 6000;

/** Proactive free-tier pacing caps (under Gemini's 30k TPM / 100 RPM limits). */
const WINDOW_MS = 60_000;
const MAX_TOKENS_PER_MIN = 25_000;
const MAX_REQUESTS_PER_MIN = 80;

/** Maximum retry attempts for transient API failures. */
const MAX_RETRIES = 5;

/** Base backoff duration in milliseconds. */
const BASE_BACKOFF_MS = 1000;

// ─── Types ───────────────────────────────────────────────────────────────────

export interface DocumentToEmbed {
  text: string;
  title?: string;
}

/**
 * Abstraction over the GenAI embedding client for clean unit-test injection.
 */
export interface EmbeddingClient {
  embedBatch(texts: string[], modelName: string): Promise<number[][]>;
  embedQuery(text: string, modelName: string): Promise<number[]>;
}

// ─── Helper: Sleep ───────────────────────────────────────────────────────────

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Rough token estimate (~4 characters per token for source code). */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

// ─── Helper: Sliding-Window Proactive Token & Request Pacer ──────────────────

class EmbeddingPacer {
  private history: Array<{ ts: number; tokens: number; requests: number }> = [];

  async acquire(tokens: number, requests: number): Promise<void> {
    while (true) {
      const now = Date.now();
      this.history = this.history.filter((entry) => now - entry.ts < WINDOW_MS);

      const usedTokens = this.history.reduce((sum, e) => sum + e.tokens, 0);
      const usedRequests = this.history.reduce((sum, e) => sum + e.requests, 0);

      const fitsTokens = usedTokens + tokens <= MAX_TOKENS_PER_MIN || this.history.length === 0;
      const fitsRequests = usedRequests + requests <= MAX_REQUESTS_PER_MIN || this.history.length === 0;

      if (fitsTokens && fitsRequests) {
        this.history.push({ ts: now, tokens, requests });
        return;
      }

      // Wait until the oldest entry expires from the 60-second window
      const oldest = this.history[0];
      const waitMs = Math.max(250, WINDOW_MS - (now - oldest.ts) + 250);
      console.log(
        `[Embeddings] Pacing quota (${usedTokens}/${MAX_TOKENS_PER_MIN} tokens, ${usedRequests}/${MAX_REQUESTS_PER_MIN} reqs). Waiting ${Math.ceil(waitMs / 1000)}s...`
      );
      await sleep(waitMs);
    }
  }
}

// ─── Helper: Retry with RetryInfo + Exponential Backoff ──────────────────────

function isDailyQuotaExhausted(errorMessage: string): boolean {
  if (/PerDay/i.test(errorMessage)) return true;
  const delaySecMatch =
    errorMessage.match(/Please retry in ([0-9.]+)s/i) ||
    errorMessage.match(/"retryDelay"\s*:\s*"([0-9.]+)s"/i);
  if (delaySecMatch && parseFloat(delaySecMatch[1]) > 120) {
    return true;
  }
  return false;
}

function extractRetryDelayMs(errorMessage: string): number | null {
  const match = errorMessage.match(/Please retry in ([0-9.]+)s/i);
  if (match) {
    return Math.min(Math.ceil(parseFloat(match[1]) * 1000) + 1000, 65_000);
  }
  const detailMatch = errorMessage.match(/"retryDelay"\s*:\s*"([0-9.]+)s"/i);
  if (detailMatch) {
    return Math.min(Math.ceil(parseFloat(detailMatch[1]) * 1000) + 1000, 65_000);
  }
  return null;
}

async function withRetry<T>(
  operation: () => Promise<T>,
  operationName: string
): Promise<T> {
  let attempt = 0;

  while (true) {
    try {
      return await operation();
    } catch (err: unknown) {
      attempt++;
      const errorMessage = err instanceof Error ? err.message : String(err);
      const isRateLimit = errorMessage.includes('429') || errorMessage.toLowerCase().includes('quota');
      const isServerError =
        errorMessage.includes('500') ||
        errorMessage.includes('502') ||
        errorMessage.includes('503') ||
        errorMessage.includes('504');
      const isNetworkError =
        errorMessage.includes('fetch failed') ||
        errorMessage.includes('ECONNRESET') ||
        errorMessage.includes('ETIMEDOUT') ||
        errorMessage.includes('EAI_AGAIN');
      const isDailyQuota = isRateLimit && isDailyQuotaExhausted(errorMessage);
      const isRetryable = (isRateLimit && !isDailyQuota) || isServerError || isNetworkError;

      if (attempt > MAX_RETRIES || !isRetryable) {
        if (isDailyQuota) {
          console.error(`[Embeddings] Daily quota exhausted during ${operationName}: ${errorMessage}`);
          throw new Error(
            'Gemini API daily free-tier embedding quota exceeded. Please wait for the quota reset or upgrade your API plan.'
          );
        }
        console.error(`[Embeddings] ${operationName} failed after ${attempt} attempts: ${errorMessage}`);
        throw err;
      }

      const serverDelay = isRateLimit ? extractRetryDelayMs(errorMessage) : null;
      const jitter = Math.floor(Math.random() * 500);
      const delay = serverDelay ?? BASE_BACKOFF_MS * Math.pow(2, attempt - 1) + jitter;
      console.warn(
        `[Embeddings] ${operationName} failed (attempt ${attempt}/${MAX_RETRIES}): ${errorMessage}. Retrying in ${delay}ms...`
      );
      await sleep(delay);
    }
  }
}

// ─── Default @google/genai Client Adapter ────────────────────────────────────

function createGenAIEmbeddingClient(apiKey: string): EmbeddingClient {
  let aiInstance: any = null;
  async function getAI() {
    if (!aiInstance) {
      const { GoogleGenAI } = await import('@google/genai');
      aiInstance = new GoogleGenAI({ apiKey });
    }
    return aiInstance;
  }

  return {
    async embedBatch(texts: string[], modelName: string): Promise<number[][]> {
      const ai = await getAI();
      const response = await ai.models.embedContent({
        model: modelName,
        contents: texts,
        config: {
          taskType: 'RETRIEVAL_DOCUMENT',
          outputDimensionality: EMBEDDING_DIMENSION,
        },
      });
      return (response.embeddings || []).map((e: { values?: number[] }) => e.values || []);
    },

    async embedQuery(text: string, modelName: string): Promise<number[]> {
      const ai = await getAI();
      const response = await ai.models.embedContent({
        model: modelName,
        contents: text,
        config: {
          taskType: 'RETRIEVAL_QUERY',
          outputDimensionality: EMBEDDING_DIMENSION,
        },
      });
      return response.embeddings?.[0]?.values || [];
    },
  };
}

// ─── Service Class ───────────────────────────────────────────────────────────

export class EmbeddingService {
  private client: EmbeddingClient;
  private modelName: string;
  private pacer: EmbeddingPacer | null;

  constructor(apiKey?: string, modelName?: string, customClient?: EmbeddingClient) {
    this.modelName = modelName || process.env.GEMINI_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL;

    if (customClient) {
      this.client = customClient;
      this.pacer = null; // Disable sleep pacing for injected test mocks
      return;
    }

    const key = apiKey !== undefined ? apiKey : process.env.GEMINI_API_KEY;
    if (!key || key === 'your-gemini-api-key-here') {
      throw new Error(
        'GEMINI_API_KEY is not configured. Please set a valid Gemini API key in server/.env.'
      );
    }

    this.client = createGenAIEmbeddingClient(key);
    this.pacer = new EmbeddingPacer();
  }

  getModelName(): string {
    return this.modelName;
  }

  /**
   * Embeds a list of document chunks in batches of 30 with proactive quota pacing
   * and retry fallback.
   */
  async embedDocuments(docs: DocumentToEmbed[]): Promise<number[][]> {
    if (docs.length === 0) return [];

    const allEmbeddings: number[][] = [];

    for (let i = 0; i < docs.length; i += BATCH_SIZE) {
      const batch = docs.slice(i, i + BATCH_SIZE);
      const safeTexts = batch.map((item) =>
        item.text.trim() ? item.text.slice(0, MAX_EMBED_CHARS) : item.title || 'empty'
      );

      if (this.pacer) {
        const batchTokens = safeTexts.reduce((sum, t) => sum + estimateTokens(t), 0);
        await this.pacer.acquire(batchTokens, safeTexts.length);
      }

      const vectors = await withRetry(
        () => this.client.embedBatch(safeTexts, this.modelName),
        `embedBatch (items ${i + 1}-${i + batch.length} of ${docs.length})`
      );

      if (vectors.length !== batch.length) {
        throw new Error(
          `Embedding count mismatch: sent ${batch.length} chunks, got ${vectors.length} vectors.`
        );
      }

      for (const vec of vectors) {
        if (!vec || vec.length !== EMBEDDING_DIMENSION) {
          throw new Error(
            `Invalid embedding dimension returned: expected ${EMBEDDING_DIMENSION}, got ${vec?.length}`
          );
        }
        allEmbeddings.push(vec);
      }
    }

    return allEmbeddings;
  }

  /**
   * Embeds a single search query using RETRIEVAL_QUERY.
   */
  async embedQuery(query: string): Promise<number[]> {
    if (!query.trim()) {
      throw new Error('Query string cannot be empty.');
    }

    if (this.pacer) {
      await this.pacer.acquire(estimateTokens(query), 1);
    }

    const vector = await withRetry(
      () => this.client.embedQuery(query, this.modelName),
      'embedQuery'
    );

    if (!vector || vector.length !== EMBEDDING_DIMENSION) {
      throw new Error(
        `Invalid embedding dimension returned: expected ${EMBEDDING_DIMENSION}, got ${vector?.length}`
      );
    }

    return vector;
  }
}

// ─── Default Singleton Instance ──────────────────────────────────────────────

let defaultService: EmbeddingService | null = null;
let defaultServiceCustom = false;
let lastLoadedKey: string | undefined;
let lastLoadedModel: string | undefined;

export function getEmbeddingService(): EmbeddingService {
  if (!defaultServiceCustom && process.env.NODE_ENV !== 'test') {
    dotenv.config({ path: path.resolve(__dirname, '../../.env'), override: true });
    const currentKey = process.env.GEMINI_API_KEY;
    const currentModel = getActiveEmbeddingModel();
    if (!defaultService || currentKey !== lastLoadedKey || currentModel !== lastLoadedModel) {
      defaultService = new EmbeddingService(currentKey, currentModel);
      lastLoadedKey = currentKey;
      lastLoadedModel = currentModel;
    }
  } else if (!defaultService) {
    defaultService = new EmbeddingService();
  }
  return defaultService;
}

export function setEmbeddingService(service: EmbeddingService | null): void {
  defaultService = service;
  defaultServiceCustom = service !== null;
}

export function getActiveEmbeddingModel(): string {
  return process.env.GEMINI_EMBEDDING_MODEL || DEFAULT_EMBEDDING_MODEL;
}

export async function embedDocuments(docs: DocumentToEmbed[]): Promise<number[][]> {
  return getEmbeddingService().embedDocuments(docs);
}

export async function embedQuery(query: string): Promise<number[]> {
  return getEmbeddingService().embedQuery(query);
}
