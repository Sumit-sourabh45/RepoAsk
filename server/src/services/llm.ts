/**
 * services/llm.ts — Gemini streaming chat generation via @google/genai.
 *
 * Responsibilities:
 *   1. Construct a natural, grounded prompt combining repo map + retrieved chunks + user question.
 *   2. Stream generation tokens using GoogleGenAI.models.generateContentStream.
 *   3. Fail loudly if GEMINI_API_KEY is missing (no silent canned-text fallbacks).
 *   4. Stop generation immediately if client aborts/disconnects.
 */

import dotenv from 'dotenv';
import path from 'path';
import { SearchResult } from './vectorStore';

export const DEFAULT_CHAT_MODEL = 'gemini-3.5-flash-lite';
const FALLBACK_CHAT_MODEL = 'gemini-3.1-flash-lite';

const BASE_STYLE_AND_GROUNDING_RULES = `Style Rules:
1. Start directly with the answer. Never open with phrases like "Based on the retrieved code chunks" or "According to the snippets".
2. Match the requested depth. If the user asks for simple language, ELI5, or a short answer: open with a one-sentence everyday analogy, explain in plain words, and use at most 3-4 code identifiers. Otherwise use precise technical language.
3. For architecture or workflow questions: give a 2-3 sentence overview, then walk through the real runtime flow step by step (e.g. User Action -> Component -> API/Socket Event -> Server Handler -> Database/Response), naming the files involved.
4. For function, bug, or feature questions: explain inputs, outputs, edge cases, and callers. Include a short snippet only when it clarifies a tricky detail.
5. Formatting: clean Markdown, section headings like \`### 1. ...\`, a blank line before any bullet list. Reference exact file paths and symbol names inline.

Grounding Rules:
6. Describe only files, routes, events, functions, and behavior present in the provided context or repository map. Never invent APIs or guess unseen code.
7. If part of the flow lives in code that was not provided, say what is visible and name the file or symbol the user should ask about next.`;

const INTERVIEW_PREP_RULES = `Interview Prep Rules (add at the end of every answer unless the question is a quick lookup):
8. "### Design choices & trade-offs": 2-3 points on why the code might be built this way and what the alternative would be. Mark each as "(inferred)" because you can only see the code, not the developer's intent.
9. "### Limitations & improvements": 1-3 realistic weaknesses visible in the provided code (scaling, error handling, security, testing) and how to address them. Only include what the code actually supports.
10. "### Likely interview questions": 2-3 follow-up questions an interviewer might ask about this part, with a one-line hint for each.
11. "### How to say this in an interview": Write a spoken answer of about 80 words in natural first-person phrasing (around 30 seconds out loud) with simpler explanation.`;

/**
 * Builds the system instruction, optionally appending interview prep guidance (rules 8-11).
 */
export function buildSystemInstruction(interviewMode = false): string {
  const persona = interviewMode
    ? 'You are a senior software engineer helping the developer who built this repository understand it well enough to explain and defend it in a technical interview.'
    : 'You are a senior software engineer helping a developer understand this repository clearly and practically.';

  return interviewMode
    ? `${persona}\n\n${BASE_STYLE_AND_GROUNDING_RULES}\n\n${INTERVIEW_PREP_RULES}`
    : `${persona}\n\n${BASE_STYLE_AND_GROUNDING_RULES}`;
}

export interface ChatClient {
  generateStream(
    prompt: string,
    systemInstruction: string,
    modelName: string
  ): Promise<AsyncIterable<{ text?: string }>>;
}

/**
 * Builds the user prompt containing formatted context chunks, optional repo map, and the question.
 */
export function buildPrompt(
  question: string,
  chunks: SearchResult[],
  repoOverview?: string
): string {
  const formattedContext = chunks
    .map((chunk, index) => {
      return [
        `--- [Chunk ${index + 1}] File: ${chunk.filePath} (Lines ${chunk.startLine}-${chunk.endLine}) | Symbol: ${chunk.symbolName} ---`,
        chunk.code,
      ].join('\n');
    })
    .join('\n\n');

  const sections: string[] = [];

  if (repoOverview && repoOverview.trim()) {
    sections.push('### Repository File & Symbol Map:', repoOverview.trim(), '');
  }

  sections.push(
    '### Retrieved Code Chunks:',
    formattedContext || 'No relevant code chunks retrieved.',
    '',
    '### User Question:',
    question,
    '',
    '### Answer:'
  );

  return sections.join('\n');
}

function createGenAIChatClient(apiKey: string): ChatClient {
  let aiInstance: any = null;
  async function getAI() {
    if (!aiInstance) {
      const { GoogleGenAI } = await import('@google/genai');
      aiInstance = new GoogleGenAI({ apiKey });
    }
    return aiInstance;
  }

  return {
    async generateStream(prompt: string, systemInstruction: string, modelName: string) {
      const ai = await getAI();
      return ai.models.generateContentStream({
        model: modelName,
        contents: prompt,
        config: {
          systemInstruction,
        },
      });
    },
  };
}

export class LlmService {
  private client: ChatClient;
  private modelName: string;

  constructor(apiKey?: string, modelName?: string, customClient?: ChatClient) {
    this.modelName = modelName || process.env.GEMINI_CHAT_MODEL || DEFAULT_CHAT_MODEL;

    if (customClient) {
      this.client = customClient;
      return;
    }

    const key = apiKey !== undefined ? apiKey : process.env.GEMINI_API_KEY;
    if (!key || key === 'your-gemini-api-key-here') {
      throw new Error(
        'GEMINI_API_KEY is not configured. Please set a valid Gemini API key in server/.env.'
      );
    }

    this.client = createGenAIChatClient(key);
  }

  /**
   * Streams answer tokens for a question given retrieved code chunks.
   */
  async *streamAnswer(
    question: string,
    chunks: SearchResult[],
    signal?: AbortSignal,
    repoOverview?: string,
    interviewMode = false
  ): AsyncGenerator<string, void, unknown> {
    if (signal?.aborted) return;

    const basePrompt = buildPrompt(question, chunks, repoOverview);
    const systemInstruction = buildSystemInstruction(interviewMode);

    const modelsToTry =
      this.modelName === FALLBACK_CHAT_MODEL
        ? [this.modelName]
        : [this.modelName, FALLBACK_CHAT_MODEL];

    let emittedText = '';

    for (let mIdx = 0; mIdx < modelsToTry.length; mIdx++) {
      const targetModel = modelsToTry[mIdx];
      const hasFallback = mIdx < modelsToTry.length - 1;
      const maxAttempts = hasFallback ? 2 : 3;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        if (signal?.aborted) return;

        const activePrompt = emittedText
          ? `${basePrompt}\n(The partial answer below was already sent to the user. Continue seamlessly from its exact last character without repeating any part of it.)\n\n${emittedText}`
          : basePrompt;

        try {
          const streamResult = await this.client.generateStream(
            activePrompt,
            systemInstruction,
            targetModel
          );

          for await (const chunk of streamResult) {
            if (signal?.aborted) {
              console.log('[LLM] Generation aborted due to client disconnect.');
              return;
            }

            if (chunk.text) {
              emittedText += chunk.text;
              yield chunk.text;
            }
          }

          return;
        } catch (err: unknown) {
          if (signal?.aborted) return;

          const msg = err instanceof Error ? err.message : String(err);
          const lowerMsg = msg.toLowerCase();
          const isUnavailable = msg.includes('404') || lowerMsg.includes('not found');
          const isTransient =
            msg.includes('429') ||
            msg.includes('500') ||
            msg.includes('502') ||
            msg.includes('503') ||
            msg.includes('504') ||
            msg.includes('UNAVAILABLE') ||
            msg.includes('RESOURCE_EXHAUSTED') ||
            lowerMsg.includes('high demand') ||
            lowerMsg.includes('fetch failed');

          if (isUnavailable && hasFallback) {
            console.warn(`[LLM] Model ${targetModel} unavailable (404), falling back to ${modelsToTry[mIdx + 1]}.`);
            break;
          }

          const isLastAttempt = attempt === maxAttempts - 1;
          if (!isTransient || isLastAttempt) {
            if (isTransient && hasFallback) {
              console.warn(
                `[LLM] Model ${targetModel} failed (${msg.slice(0, 80)}), falling back to ${modelsToTry[mIdx + 1]}...`
              );
              break;
            }
            throw err;
          }

          console.warn(
            `[LLM] Model ${targetModel} transient error (attempt ${attempt + 1}/${maxAttempts}): ${msg.slice(0, 100)}. Retrying...`
          );
          await new Promise((resolve) => setTimeout(resolve, 1000 * (attempt + 1)));
        }
      }
    }
  }
}

// ─── Default Singleton Instance ──────────────────────────────────────────────

let defaultLlmService: LlmService | null = null;
let lastLoadedLlmKey: string | undefined;
let lastLoadedLlmModel: string | undefined;

export function getLlmService(): LlmService {
  if (process.env.NODE_ENV !== 'test') {
    dotenv.config({ path: path.resolve(__dirname, '../../.env'), override: true });
    const currentKey = process.env.GEMINI_API_KEY;
    const currentModel = process.env.GEMINI_CHAT_MODEL || DEFAULT_CHAT_MODEL;
    if (!defaultLlmService || currentKey !== lastLoadedLlmKey || currentModel !== lastLoadedLlmModel) {
      defaultLlmService = new LlmService(currentKey, currentModel);
      lastLoadedLlmKey = currentKey;
      lastLoadedLlmModel = currentModel;
    }
  } else if (!defaultLlmService) {
    defaultLlmService = new LlmService();
  }
  return defaultLlmService;
}

export async function* streamAnswer(
  question: string,
  chunks: SearchResult[],
  signal?: AbortSignal,
  repoOverview?: string,
  interviewMode = false
): AsyncGenerator<string, void, unknown> {
  yield* getLlmService().streamAnswer(question, chunks, signal, repoOverview, interviewMode);
}
