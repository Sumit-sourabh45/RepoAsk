import { describe, it, expect, vi } from 'vitest';
import { functionChunker, fixed40Chunker, Chunk } from './chunker';

describe('chunker', () => {
  // ─── Rule 1: Top-level function declarations ────────────────────────────────
  describe('Rule 1: Top-level function declarations', () => {
    it('extracts top-level function declarations with correct name and line range', () => {
      const code = [
        '// Line 1: Comment',
        'function add(a: number, b: number): number {',
        '  return a + b;',
        '}',
        '',
        'function subtract(a: number, b: number): number {',
        '  return a - b;',
        '}',
      ].join('\n');

      const chunks = functionChunker(code, 'math.ts');

      expect(chunks).toHaveLength(2);
      expect(chunks[0]).toMatchObject({
        symbolName: 'add',
        startLine: 2,
        endLine: 4,
        strategy: 'function',
      });
      expect(chunks[0].code).toBe(
        ['function add(a: number, b: number): number {', '  return a + b;', '}'].join('\n')
      );

      expect(chunks[1]).toMatchObject({
        symbolName: 'subtract',
        startLine: 6,
        endLine: 8,
        strategy: 'function',
      });
    });
  });

  // ─── Rule 2: Top-level classes and methods ──────────────────────────────────
  describe('Rule 2: Top-level classes and methods', () => {
    it('extracts whole class (if <= 80 lines) AND each method separately with Class.member naming', () => {
      const code = [
        'class Calculator {',
        '  constructor() {',
        '    this.init();',
        '  }',
        '  init(): void {}',
        '  add(a: number, b: number): number {',
        '    return a + b;',
        '  }',
        '  get version(): string {',
        '    return "1.0.0";',
        '  }',
        '}',
      ].join('\n');

      const chunks = functionChunker(code, 'calculator.ts');

      // Chunks expected:
      // 1. Calculator (entire class, lines 1-12)
      // 2. Calculator.constructor (lines 2-4)
      // 3. Calculator.init (line 5)
      // 4. Calculator.add (lines 6-8)
      // 5. Calculator.version (lines 9-11)
      expect(chunks).toHaveLength(5);

      expect(chunks[0]).toMatchObject({
        symbolName: 'Calculator',
        startLine: 1,
        endLine: 12,
        strategy: 'function',
      });
      expect(chunks[1]).toMatchObject({
        symbolName: 'Calculator.constructor',
        startLine: 2,
        endLine: 4,
        strategy: 'function',
      });
      expect(chunks[2]).toMatchObject({
        symbolName: 'Calculator.init',
        startLine: 5,
        endLine: 5,
        strategy: 'function',
      });
      expect(chunks[3]).toMatchObject({
        symbolName: 'Calculator.add',
        startLine: 6,
        endLine: 8,
        strategy: 'function',
      });
      expect(chunks[4]).toMatchObject({
        symbolName: 'Calculator.version',
        startLine: 9,
        endLine: 11,
        strategy: 'function',
      });
    });

    it('skips the whole-class chunk if class > 80 lines, but extracts individual methods', () => {
      // Create a class with > 80 lines total: constructor + largeMethod
      const methodBodyLines = Array.from({ length: 82 }, (_, i) => `    const x${i} = ${i};`);
      const code = [
        'class LargeService {',
        '  constructor() {',
        '    console.log("ready");',
        '  }',
        '  run(): void {',
        ...methodBodyLines,
        '  }',
        '}',
      ].join('\n');

      const chunks = functionChunker(code, 'largeService.ts');

      // Whole class is ~88 lines > 80, so LargeService class chunk is skipped.
      // Methods are extracted: LargeService.constructor and LargeService.run (split if > 80 lines)
      const classChunks = chunks.filter((c) => c.symbolName === 'LargeService');
      expect(classChunks).toHaveLength(0);

      const constructorChunk = chunks.find((c) => c.symbolName === 'LargeService.constructor');
      expect(constructorChunk).toBeDefined();

      const runChunks = chunks.filter((c) => c.symbolName.startsWith('LargeService.run'));
      expect(runChunks.length).toBeGreaterThan(0);
    });
  });

  // ─── Rule 3: Top-level const/let/var arrow and function expressions ────────
  describe('Rule 3: const/let/var arrow and function expressions', () => {
    it('extracts top-level const, let, and var initialized with arrow or function expression', () => {
      const code = [
        'const greet = (name: string): string => {',
        '  return `Hello, ${name}`;',
        '};',
        '',
        'let farewell = function(name: string): string {',
        '  return `Goodbye, ${name}`;',
        '};',
        '',
        'var legacy = function() { return 123; };',
      ].join('\n');

      const chunks = functionChunker(code, 'greetings.ts');

      expect(chunks).toHaveLength(3);
      expect(chunks[0]).toMatchObject({
        symbolName: 'greet',
        startLine: 1,
        endLine: 3,
        strategy: 'function',
      });
      expect(chunks[1]).toMatchObject({
        symbolName: 'farewell',
        startLine: 5,
        endLine: 7,
        strategy: 'function',
      });
      expect(chunks[2]).toMatchObject({
        symbolName: 'legacy',
        startLine: 9,
        endLine: 9,
        strategy: 'function',
      });
    });

    it('extracts Express/CommonJS assignment-style functions and runtime preamble', () => {
      const code = [
        "'use strict';",
        'var express = require("express");',
        'var app = express();',
        '',
        'app.listen = function listen() {',
        '  return 3000;',
        '};',
        '',
        'proto.handle = function(req, res) {',
        '  res.end();',
        '};',
        '',
        'module.exports = function createApplication() {',
        '  return app;',
        '};',
      ].join('\n');

      const chunks = functionChunker(code, 'application.js');
      const names = chunks.map((c) => c.symbolName);

      expect(names).toContain('preamble');
      expect(names).toContain('app.listen');
      expect(names).toContain('proto.handle');
      expect(names).toContain('createApplication');

      const preamble = chunks.find((c) => c.symbolName === 'preamble');
      expect(preamble?.code).toContain('var app = express()');
    });
  });

  // ─── Rule 4: Exported declarations ──────────────────────────────────────────
  describe('Rule 4: Exported declarations', () => {
    it('handles export function, export const, export default, including export keyword in code and range', () => {
      const code = [
        'export function helper(): void {',
        '  console.log("helper");',
        '}',
        '',
        'export const router = () => {',
        '  return "/api";',
        '};',
        '',
        'export default function main(): void {',
        '  helper();',
        '}',
      ].join('\n');

      const chunks = functionChunker(code, 'exports.ts');

      expect(chunks).toHaveLength(3);

      expect(chunks[0]).toMatchObject({
        symbolName: 'helper',
        startLine: 1,
        endLine: 3,
      });
      expect(chunks[0].code.startsWith('export function helper')).toBe(true);

      expect(chunks[1]).toMatchObject({
        symbolName: 'router',
        startLine: 5,
        endLine: 7,
      });
      expect(chunks[1].code.startsWith('export const router')).toBe(true);

      expect(chunks[2]).toMatchObject({
        symbolName: 'main',
        startLine: 9,
        endLine: 11,
      });
      expect(chunks[2].code.startsWith('export default function main')).toBe(true);
    });

    it('handles anonymous export default arrow function', () => {
      const code = [
        'export default () => {',
        '  return "default anonymous export";',
        '};',
      ].join('\n');

      const chunks = functionChunker(code, 'defaultExport.ts');

      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toMatchObject({
        symbolName: 'default',
        startLine: 1,
        endLine: 3,
        strategy: 'function',
      });
      expect(chunks[0].code.startsWith('export default () =>')).toBe(true);
    });
  });

  // ─── Edge Case 1: Nested functions & callbacks ──────────────────────────────
  describe('Edge Case 1: Nested functions and callbacks', () => {
    it('keeps nested functions and callbacks inside parent chunk without creating separate chunks', () => {
      const code = [
        'function processItems(items: number[]): number[] {',
        '  function double(x: number) {',
        '    return x * 2;',
        '  }',
        '  return items.map((item) => {',
        '    return double(item);',
        '  });',
        '}',
      ].join('\n');

      const chunks = functionChunker(code, 'pipeline.ts');

      expect(chunks).toHaveLength(1);
      expect(chunks[0]).toMatchObject({
        symbolName: 'processItems',
        startLine: 1,
        endLine: 8,
      });
      expect(chunks[0].code).toContain('function double');
      expect(chunks[0].code).toContain('items.map');
    });
  });

  // ─── Edge Case 2: Code outside functions / Fixed-40 fallback ────────────────
  describe('Edge Case 2: Unparseable files or files with no functions', () => {
    it('falls back to fixed-40 chunks tagged strategy=function_fallback when file has only imports, types, or constants', () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

      const code = [
        'import { Request, Response } from "express";',
        'export interface User {',
        '  id: string;',
        '  name: string;',
        '}',
        'export type UserId = string;',
        'export const PORT = 3000;',
        'export const API_KEY = "xyz";',
      ].join('\n');

      const chunks = functionChunker(code, 'types.ts');

      expect(warnSpy).toHaveBeenCalled();
      warnSpy.mockRestore();

      expect(chunks.length).toBeGreaterThan(0);
      expect(chunks[0].strategy).toBe('function_fallback');
      expect(chunks[0].symbolName).toBe('chunk_1_8');
      expect(chunks[0].startLine).toBe(1);
      expect(chunks[0].endLine).toBe(8);
    });
  });

  // ─── Edge Case 3: Chunks longer than 80 lines ───────────────────────────────
  describe('Edge Case 3: Chunks longer than 80 lines', () => {
    it('splits a chunk longer than 80 lines with 8-line overlap and part suffixes', () => {
      const bodyLines = Array.from({ length: 98 }, (_, i) => `  const step${i + 1} = ${i + 1};`);
      const code = [
        'function massiveFunction() {',
        ...bodyLines,
        '  return true;',
        '}',
      ].join('\n'); // 1 + 98 + 2 = 101 lines (lines 1 to 101)

      const chunks = functionChunker(code, 'massive.ts');

      expect(chunks).toHaveLength(2);

      // Part 1: lines 1-80 (80 lines)
      expect(chunks[0]).toMatchObject({
        symbolName: 'massiveFunction (part 1/2)',
        startLine: 1,
        endLine: 80,
        strategy: 'function',
      });
      expect(chunks[0].code.split('\n')).toHaveLength(80);

      // Part 2: lines 73-101 (8 lines overlap: 73..80, 29 lines total)
      expect(chunks[1]).toMatchObject({
        symbolName: 'massiveFunction (part 2/2)',
        startLine: 73,
        endLine: 101,
        strategy: 'function',
      });
      expect(chunks[1].code.split('\n')).toHaveLength(29);
    });
  });

  // ─── Edge Case 4: .tsx file with JSX ────────────────────────────────────────
  describe('Edge Case 4: .tsx file with JSX', () => {
    it('parses JSX and TSX syntax correctly using ts.ScriptKind.TSX', () => {
      const code = [
        'import React from "react";',
        '',
        'interface HeaderProps {',
        '  title: string;',
        '}',
        '',
        'export const Header = ({ title }: HeaderProps) => {',
        '  return (',
        '    <header className="site-header">',
        '      <h1>{title}</h1>',
        '    </header>',
        '  );',
        '};',
        '',
        'export function Button({ label }: { label: string }) {',
        '  return <button type="button">{label}</button>;',
        '}',
      ].join('\n');

      const chunks = functionChunker(code, 'Header.tsx');

      expect(chunks).toHaveLength(2);

      expect(chunks[0]).toMatchObject({
        symbolName: 'Header',
        startLine: 7,
        endLine: 13,
        strategy: 'function',
      });
      expect(chunks[0].code).toContain('<header className="site-header">');

      expect(chunks[1]).toMatchObject({
        symbolName: 'Button',
        startLine: 15,
        endLine: 17,
        strategy: 'function',
      });
      expect(chunks[1].code).toContain('<button type="button">{label}</button>');
    });
  });

  // ─── Baseline: fixed40Chunker ───────────────────────────────────────────────
  describe('Baseline: fixed40Chunker', () => {
    it('splits file into consecutive 40-line chunks regardless of content, tagged fixed40', () => {
      const lines = Array.from({ length: 95 }, (_, i) => `// Line ${i + 1}`);
      const code = lines.join('\n');

      const chunks = fixed40Chunker(code, 'anyFile.ts');

      // 95 lines -> 40 + 40 + 15 = 3 chunks
      expect(chunks).toHaveLength(3);

      expect(chunks[0]).toMatchObject({
        symbolName: 'chunk_1_40',
        startLine: 1,
        endLine: 40,
        strategy: 'fixed40',
      });

      expect(chunks[1]).toMatchObject({
        symbolName: 'chunk_41_80',
        startLine: 41,
        endLine: 80,
        strategy: 'fixed40',
      });

      expect(chunks[2]).toMatchObject({
        symbolName: 'chunk_81_95',
        startLine: 81,
        endLine: 95,
        strategy: 'fixed40',
      });
    });
  });
});
