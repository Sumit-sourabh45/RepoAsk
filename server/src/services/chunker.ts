/**
 * services/chunker.ts — Extract code chunks from JS/TS source files.
 *
 * Two strategies:
 *   1. functionChunker  — AST-based, extracts functions, classes, methods,
 *                         const/let/var arrow/function expressions, CommonJS/Express
 *                         assignment functions (app.listen = ..., module.exports = ...),
 *                         and top-level runtime preambles. Falls back to fixed-40 tagged
 *                         'function_fallback' if parsing fails or produces no chunks.
 *   2. fixed40Chunker   — Baseline: splits every file into 40-line chunks.
 */

import ts from 'typescript';
import path from 'path';

// ─── Types ───────────────────────────────────────────────────────────────────

/** A single chunk of code extracted from a source file. */
export interface Chunk {
  /** Human-readable name, e.g. "parseConfig", "Router.handleRequest", or "app.listen". */
  symbolName: string;
  /** The actual source code text of this chunk. */
  code: string;
  /** 1-based inclusive start line in the original file. */
  startLine: number;
  /** 1-based inclusive end line in the original file. */
  endLine: number;
  /** Which chunking pipeline produced this chunk. */
  strategy: 'function' | 'function_fallback' | 'fixed40';
}

// ─── Constants ───────────────────────────────────────────────────────────────

/** Max lines per chunk before splitting (function strategy). */
const MAX_CHUNK_LINES = 80;

/** Lines of overlap preserved between adjacent parts of a split chunk. */
const CHUNK_OVERLAP_LINES = 8;

/** Fixed chunk size for the baseline strategy. */
const FIXED_CHUNK_LINES = 40;

// ─── Helpers ─────────────────────────────────────────────────────────────────

/**
 * Maps a file extension to a TypeScript ScriptKind.
 *
 * ScriptKind tells the parser whether to expect JSX (<tags>) and/or
 * TypeScript type annotations (x: string). Using the wrong ScriptKind
 * causes parse errors — e.g., JSX in a .ts file would fail.
 */
function getScriptKind(fileName: string): ts.ScriptKind {
  const ext = path.extname(fileName).toLowerCase();
  switch (ext) {
    case '.tsx': return ts.ScriptKind.TSX;
    case '.jsx': return ts.ScriptKind.JSX;
    case '.ts':  return ts.ScriptKind.TS;
    case '.js':  return ts.ScriptKind.JS;
    default:     return ts.ScriptKind.JS;
  }
}

/**
 * Splits a chunk into overlapping parts of MAX_CHUNK_LINES (80) lines each.
 * Preserves CHUNK_OVERLAP_LINES (8) lines of overlap and appends "(part i/N)".
 * If the chunk is already <= 80 lines, returns it unchanged.
 */
function splitLongChunk(chunk: Chunk): Chunk[] {
  const lines = chunk.code.split('\n');
  if (lines.length <= MAX_CHUNK_LINES) return [chunk];

  const step = MAX_CHUNK_LINES - CHUNK_OVERLAP_LINES;
  const ranges: Array<{ startIdx: number; endIdx: number }> = [];

  for (let i = 0; i < lines.length; i += step) {
    const end = Math.min(i + MAX_CHUNK_LINES, lines.length);
    ranges.push({ startIdx: i, endIdx: end });
    if (end >= lines.length) break;
  }

  const totalParts = ranges.length;
  return ranges.map(({ startIdx, endIdx }, partIdx) => ({
    symbolName:
      totalParts > 1
        ? `${chunk.symbolName} (part ${partIdx + 1}/${totalParts})`
        : chunk.symbolName,
    code: lines.slice(startIdx, endIdx).join('\n'),
    startLine: chunk.startLine + startIdx,
    endLine: chunk.startLine + endIdx - 1,
    strategy: chunk.strategy,
  }));
}

/**
 * Unwraps parenthesized expressions like `((fn) => {})` or `(function() {})`.
 */
function unwrapParens(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (ts.isParenthesizedExpression(current)) {
    current = current.expression;
  }
  return current;
}

/**
 * Creates fixed-size chunks of FIXED_CHUNK_LINES (40) lines.
 */
function createFixed40Chunks(
  source: string,
  strategy: 'function' | 'function_fallback' | 'fixed40'
): Chunk[] {
  const lines = source.split('\n');
  if (lines.length === 0) return [];

  const chunks: Chunk[] = [];
  for (let i = 0; i < lines.length; i += FIXED_CHUNK_LINES) {
    const end = Math.min(i + FIXED_CHUNK_LINES, lines.length);
    const chunkLines = lines.slice(i, end);
    const startLine = i + 1;       // 1-based
    const endLine = end;           // 1-based (0-based exclusive = 1-based inclusive)

    chunks.push({
      symbolName: `chunk_${startLine}_${endLine}`,
      code: chunkLines.join('\n'),
      startLine,
      endLine,
      strategy,
    });
  }
  return chunks;
}

// ─── Function Chunker (AST-based) ───────────────────────────────────────────

/**
 * Extracts semantically meaningful chunks from a JS/TS source file using
 * the TypeScript compiler API.
 *
 * Extracts:
 *   1. Top-level function declarations
 *   2. Top-level classes (whole class if ≤ 80 lines) + each method separately
 *   3. Top-level const/let initialised with arrow or function expression
 *   4. Exported forms of all the above (chunk includes the `export` keyword)
 *   5. export default arrow/function expressions
 *
 * Skips:
 *   - Nested functions/callbacks (they stay inside their parent chunk)
 *   - Imports, plain constants, type declarations
 *   - `var` declarations (spec says const/let only)
 *
 * If parsing fails or no chunks are found, falls back to fixed-40 chunks
 * (still tagged as strategy='function').
 */
export function functionChunker(source: string, fileName: string): Chunk[] {
  const scriptKind = getScriptKind(fileName);

  // Parse the source into an AST.
  // ts.createSourceFile is resilient — it rarely throws, even on invalid
  // syntax. It creates a partial AST and records parse diagnostics internally.
  // We wrap in try/catch just in case.
  let sourceFile: ts.SourceFile;
  try {
    sourceFile = ts.createSourceFile(
      fileName,
      source,
      ts.ScriptTarget.Latest,  // support all modern syntax
      true,                     // setParentNodes: needed for getStart()
      scriptKind
    );
  } catch {
    console.warn(`Failed to parse ${fileName}, using fixed-40 fallback`);
    return createFixed40Chunks(source, 'function_fallback');
  }

  const chunks: Chunk[] = [];
  const extractedTopLevelNodes = new Set<ts.Node>();
  const sourceLines = source.split('\n');

  /**
   * Gets the 1-based start and end line numbers for a node.
   *
   * node.getStart(sourceFile) — position of first token, skipping leading
   *   trivia (whitespace, comments). For `export function foo()`, this
   *   returns the position of `export`, not any preceding comment.
   *
   * node.getEnd() — exclusive end position. We subtract 1 to get the
   *   position of the last character, then map to a line number.
   */
  function getLineRange(node: ts.Node): { startLine: number; endLine: number } {
    const startPos = node.getStart(sourceFile);
    const endPos = node.getEnd();
    const start = sourceFile.getLineAndCharacterOfPosition(startPos);
    // Use endPos - 1 so we get the line of the last character, not the
    // character *after* the node (which could be on the next line).
    const end = sourceFile.getLineAndCharacterOfPosition(
      Math.max(startPos, endPos - 1)
    );
    return {
      startLine: start.line + 1,  // 0-based → 1-based
      endLine: end.line + 1,
    };
  }

  /**
   * Creates a chunk from a node, splitting if > 80 lines.
   * Uses full source lines (not node.getText()) so we get complete lines
   * even if the node starts mid-line.
   */
  function extractChunk(node: ts.Node, symbolName: string): void {
    const { startLine, endLine } = getLineRange(node);
    const code = sourceLines.slice(startLine - 1, endLine).join('\n');
    const chunk: Chunk = { symbolName, code, startLine, endLine, strategy: 'function' };
    chunks.push(...splitLongChunk(chunk));
  }

  /**
   * Extracts individual methods, getters, setters, and constructors from a
   * class-like node, naming each "ClassName.memberName".
   */
  function handleClassMembers(
    classNode: ts.ClassLikeDeclaration,
    className: string
  ): void {
    for (const member of classNode.members) {
      if (
        ts.isMethodDeclaration(member) ||
        ts.isGetAccessor(member) ||
        ts.isSetAccessor(member)
      ) {
        const memberName = member.name?.getText(sourceFile) ?? 'anonymous';
        extractChunk(member, `${className}.${memberName}`);
      } else if (ts.isConstructorDeclaration(member)) {
        extractChunk(member, `${className}.constructor`);
      }
    }
  }

  // ─── Walk top-level nodes only ──────────────────────────────────────────
  //
  // ts.forEachChild visits only DIRECT children of sourceFile.
  // This means nested functions/callbacks (inside function bodies) are
  // never visited — they stay inside their parent chunk automatically.

  ts.forEachChild(sourceFile, (node) => {
    // ── 1. Function declarations ──────────────────────────────────────
    if (ts.isFunctionDeclaration(node)) {
      const name = node.name?.text ?? 'default';
      extractedTopLevelNodes.add(node);
      extractChunk(node, name);
    }

    // ── 2. Class declarations ─────────────────────────────────────────
    else if (ts.isClassDeclaration(node)) {
      extractedTopLevelNodes.add(node);
      const className = node.name?.text ?? 'default';
      const { startLine, endLine } = getLineRange(node);
      const classLength = endLine - startLine + 1;

      if (classLength <= MAX_CHUNK_LINES) {
        extractChunk(node, className);
      }

      handleClassMembers(node, className);
    }

    // ── 3. Variable statements (const/let/var) with function or class initializer ──
    else if (ts.isVariableStatement(node)) {
      for (const decl of node.declarationList.declarations) {
        if (!ts.isIdentifier(decl.name) || !decl.initializer) continue;
        const init = unwrapParens(decl.initializer);

        if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
          extractedTopLevelNodes.add(node);
          extractChunk(node, decl.name.text);
          break;
        } else if (ts.isClassExpression(init)) {
          extractedTopLevelNodes.add(node);
          const className = decl.name.text;
          const { startLine, endLine } = getLineRange(node);
          if (endLine - startLine + 1 <= MAX_CHUNK_LINES) {
            extractChunk(node, className);
          }
          handleClassMembers(init, className);
          break;
        }
      }
    }

    // ── 4. Assignment-style functions (Express / CommonJS) ────────────
    // Matches: app.listen = function() {}, proto.handle = function() {},
    //          exports.x = () => {}, module.exports = function createApp() {}
    else if (
      ts.isExpressionStatement(node) &&
      ts.isBinaryExpression(node.expression) &&
      node.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const lhsText = node.expression.left.getText(sourceFile).trim();
      const rhs = unwrapParens(node.expression.right);

      if (ts.isFunctionExpression(rhs) || ts.isArrowFunction(rhs)) {
        extractedTopLevelNodes.add(node);
        const namedFn = ts.isFunctionExpression(rhs) ? rhs.name?.text : undefined;
        const symbolName =
          lhsText === 'module.exports' && namedFn ? namedFn : lhsText || namedFn || 'anonymous';
        extractChunk(node, symbolName);
      } else if (ts.isClassExpression(rhs)) {
        extractedTopLevelNodes.add(node);
        const className = rhs.name?.text ?? (lhsText || 'default');
        const { startLine, endLine } = getLineRange(node);
        if (endLine - startLine + 1 <= MAX_CHUNK_LINES) {
          extractChunk(node, className);
        }
        handleClassMembers(rhs, className);
      }
    }

    // ── 5. Export default with expression ──────────────────────────────
    else if (ts.isExportAssignment(node) && !node.isExportEquals) {
      const expr = unwrapParens(node.expression);

      if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
        extractedTopLevelNodes.add(node);
        const namedFn = ts.isFunctionExpression(expr) ? expr.name?.text : undefined;
        extractChunk(node, namedFn || 'default');
      } else if (ts.isClassExpression(expr)) {
        extractedTopLevelNodes.add(node);
        const className = expr.name?.text ?? 'default';
        const { startLine, endLine } = getLineRange(node);
        const classLength = endLine - startLine + 1;

        if (classLength <= MAX_CHUNK_LINES) {
          extractChunk(node, className);
        }
        handleClassMembers(expr, className);
      }
    }
  });

  // If no chunks were extracted (file has only imports, types, constants),
  // fall back to fixed-40 tagged 'function_fallback' so benchmark metrics stay honest.
  if (chunks.length === 0) {
    console.warn(`No extractable chunks in ${fileName}, using fixed-40 fallback`);
    return createFixed40Chunks(source, 'function_fallback');
  }

  // Extract runtime top-level preamble chunks (e.g., module.exports, app.use,
  // route registrations, constants, require() calls) that sit outside functions.
  const preambleStatements = sourceFile.statements.filter((stmt) => {
    if (extractedTopLevelNodes.has(stmt)) return false;
    if (ts.isImportDeclaration(stmt)) return false;
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) return false;
    if (ts.isEmptyStatement(stmt)) return false;
    if (
      ts.isExpressionStatement(stmt) &&
      ts.isStringLiteral(stmt.expression) &&
      stmt.expression.text === 'use strict'
    ) {
      return false;
    }
    return true;
  });

  if (preambleStatements.length > 0) {
    // Group contiguous top-level runtime statements so line ranges stay accurate
    const groups: Array<{ startLine: number; endLine: number }> = [];
    for (const stmt of preambleStatements) {
      const { startLine, endLine } = getLineRange(stmt);
      const last = groups[groups.length - 1];
      // Merge if separated only by empty lines/comments (no extracted function in between)
      const hasExtractedBetween =
        last &&
        chunks.some((c) => c.startLine > last.endLine && c.startLine < startLine);
      if (last && !hasExtractedBetween) {
        last.endLine = endLine;
      } else {
        groups.push({ startLine, endLine });
      }
    }

    const preambleChunks: Chunk[] = [];
    groups.forEach((grp) => {
      const code = sourceLines.slice(grp.startLine - 1, grp.endLine).join('\n');
      if (!code.trim()) return;
      const preambleChunk: Chunk = {
        symbolName: 'preamble',
        code,
        startLine: grp.startLine,
        endLine: grp.endLine,
        strategy: 'function',
      };
      preambleChunks.push(...splitLongChunk(preambleChunk));
    });

    if (preambleChunks.length > 1) {
      const totalPreambles = preambleChunks.length;
      preambleChunks.forEach((p, idx) => {
        // Replace any inner splitLongChunk "(part i/N)" suffix with unified preamble numbering
        p.symbolName = `preamble (part ${idx + 1}/${totalPreambles})`;
      });
    }

    chunks.unshift(...preambleChunks);
  }

  return chunks;
}

// ─── Fixed-40 Chunker (baseline) ────────────────────────────────────────────

/**
 * Splits a file into consecutive 40-line chunks with no parsing.
 * Used as the evaluation baseline and as a fallback for unparseable files.
 *
 * Every file gets these chunks regardless of content — imports, comments,
 * blank lines are all included. This is intentionally "dumb" so we can
 * measure how much the function-level strategy improves retrieval.
 */
export function fixed40Chunker(source: string, _fileName: string): Chunk[] {
  return createFixed40Chunks(source, 'fixed40');
}
