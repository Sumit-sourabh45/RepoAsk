import React, { useState, useEffect, useRef } from 'react';
import {
  ExternalLink,
  Copy,
  Check,
  StopCircle,
  CornerDownLeft,
  RotateCcw,
  RefreshCw,
  AlertCircle,
  Terminal,
  GraduationCap
} from 'lucide-react';

interface Citation {
  filePath: string;
  startLine: number;
  endLine: number;
  symbolName: string;
  githubUrl: string;
}

interface ChatMessage {
  id: string;
  sender: 'user' | 'assistant';
  text: string;
  citations?: Citation[];
  citationsStrategy?: 'function' | 'fixed40';
  interviewMode?: boolean;
  streaming?: boolean;
  timestamp: string;
}

interface InquiryPrompt {
  category: string;
  title: string;
  desc: string;
  query: string;
}

const INQUIRY_PROMPTS: InquiryPrompt[] = [
  {
    category: 'Architecture',
    title: 'System Abstractions & Modules',
    desc: 'Map structural organization, layer boundaries, and core internal dependencies',
    query: 'What is the high-level architecture and how are the core modules organized?'
  },
  {
    category: 'Execution',
    title: 'Bootstrap & Initialization',
    desc: 'Trace application startup, configuration loading, and server bootstrap logic',
    query: 'Where is the main entry point and what happens during the initialization lifecycle?'
  },
  {
    category: 'Dispatch',
    title: 'Request Pipeline & Routing',
    desc: 'Follow incoming request lifecycle across middleware, dispatchers, and handlers',
    query: 'How does an incoming request get routed, processed by middleware, and returned?'
  },
  {
    category: 'Resilience',
    title: 'Error Handling & Fallbacks',
    desc: 'Inspect exception propagation, custom error subclasses, and recovery patterns',
    query: 'What is the global error handling strategy and failure recovery model?'
  }
];

const BENCHMARK_PRESETS = [
  { slug: 'tj/commander.js', url: 'https://github.com/tj/commander.js' },
  { slug: 'expressjs/express', url: 'https://github.com/expressjs/express' },
  { slug: 'reduxjs/redux-toolkit', url: 'https://github.com/reduxjs/redux-toolkit' }
];

export function App() {
  // ─── Repository State ───────────────────────────────────────────────────────
  const [repoUrl, setRepoUrl] = useState('');
  const [repoId, setRepoId] = useState<number | null>(null);
  const [repoName, setRepoName] = useState<string | null>(null);
  const [repoStatus, setRepoStatus] = useState<'pending' | 'indexing' | 'ready' | 'failed' | null>(null);
  const [indexedAt, setIndexedAt] = useState<string | null>(null);
  const [isSubmittingRepo, setIsSubmittingRepo] = useState(false);
  const [repoError, setRepoError] = useState<string | null>(null);

  // ─── Strategy & Chat State ──────────────────────────────────────────────────
  const [strategy, setStrategy] = useState<'function' | 'fixed40'>('function');
  const [interviewMode, setInterviewMode] = useState(false);
  const [question, setQuestion] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [chatHistory, setChatHistory] = useState<ChatMessage[]>([]);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const abortControllerRef = useRef<AbortController | null>(null);
  const transcriptRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);

  // Auto-scroll chat transcript when new tokens arrive
  useEffect(() => {
    if (transcriptRef.current) {
      transcriptRef.current.scrollTop = transcriptRef.current.scrollHeight;
    }
  }, [chatHistory, isStreaming]);

  // Adjust textarea height dynamically
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = 'auto';
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 130)}px`;
    }
  }, [question]);

  // ─── Repository Status Polling ──────────────────────────────────────────────
  useEffect(() => {
    if (!repoId || repoStatus === 'ready' || repoStatus === 'failed') return;

    const interval = setInterval(async () => {
      try {
        const res = await fetch(`/api/repos/${repoId}`);
        if (!res.ok) return;
        const data = await res.json();
        setRepoStatus(data.status);
        if (data.indexedAt) {
          setIndexedAt(new Date(data.indexedAt).toLocaleTimeString());
        }
        if (data.status === 'failed') {
          setRepoError(
            'Repository indexing failed. Verify the repository URL is public and contains JS/TS files, then click Re-index.'
          );
        }
      } catch (err) {
        console.error('Status polling error:', err);
      }
    }, 1500);

    return () => clearInterval(interval);
  }, [repoId, repoStatus]);

  // ─── Submit Repository ──────────────────────────────────────────────────────
  const handleRepoSubmit = async (
    e?: React.FormEvent,
    overrideUrl?: string,
    forceReindex = false
  ) => {
    if (e) e.preventDefault();
    const targetUrl = (overrideUrl || repoUrl).trim();
    if (!targetUrl) {
      setRepoError('Please specify a valid public GitHub repository URL.');
      return;
    }

    setIsSubmittingRepo(true);
    setRepoError(null);
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    setIsStreaming(false);

    try {
      const res = await fetch('/api/repos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ url: targetUrl, force: forceReindex }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || 'Failed to initialize repository indexing');
      }

      if (data.id !== repoId || forceReindex) {
        setChatHistory([]);
      }

      setRepoId(data.id);
      setRepoName(data.name);
      setRepoStatus(data.status);
      setRepoUrl(targetUrl);
      setIndexedAt(data.indexedAt ? new Date(data.indexedAt).toLocaleTimeString() : null);
    } catch (err: any) {
      setRepoError(err.message || 'Error initializing repository');
    } finally {
      setIsSubmittingRepo(false);
    }
  };

  const handleResetRepo = () => {
    setRepoId(null);
    setRepoName(null);
    setRepoStatus(null);
    setIndexedAt(null);
    setChatHistory([]);
    setRepoUrl('');
    setRepoError(null);
  };

  // ─── Send Chat Message ──────────────────────────────────────────────────────
  const sendMessage = async (textPrompt?: string) => {
    const targetQuestion = (textPrompt ?? question).trim();
    if (!targetQuestion || !repoId || isStreaming) return;

    if (repoStatus !== 'ready') {
      alert('The repository is currently indexing. Please wait until indexing completes.');
      return;
    }

    const timestamp = new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const userMessageId = `user-${Date.now()}`;
    const assistantMessageId = `asst-${Date.now()}`;

    setChatHistory((prev) => [
      ...prev,
      { id: userMessageId, sender: 'user', text: targetQuestion, timestamp },
      {
        id: assistantMessageId,
        sender: 'assistant',
        text: '',
        citations: [],
        citationsStrategy: strategy,
        interviewMode,
        streaming: true,
        timestamp,
      },
    ]);

    setQuestion('');
    setIsStreaming(true);

    const controller = new AbortController();
    abortControllerRef.current = controller;

    try {
      const res = await fetch(`/api/repos/${repoId}/ask`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ question: targetQuestion, strategy, interviewMode }),
        signal: controller.signal,
      });

      if (!res.ok) {
        const errorJson = await res.json().catch(() => ({}));
        throw new Error(errorJson.error || `HTTP ${res.status}`);
      }

      const reader = res.body?.getReader();
      if (!reader) throw new Error('Readable stream unavailable');

      const decoder = new TextDecoder();
      let buffer = '';

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        buffer += decoder.decode(value, { stream: true });
        const frames = buffer.split('\n\n');
        buffer = frames.pop() || '';

        for (const frame of frames) {
          if (!frame.trim()) continue;

          let eventName = 'message';
          let dataStr = '';

          for (const line of frame.split('\n')) {
            if (line.startsWith('event: ')) {
              eventName = line.slice(7).trim();
            } else if (line.startsWith('data: ')) {
              dataStr = line.slice(6).trim();
            }
          }

          if (!dataStr) continue;

          try {
            const payload = JSON.parse(dataStr);

            if (eventName === 'token') {
              setChatHistory((prev) =>
                prev.map((msg) =>
                  msg.id === assistantMessageId
                    ? { ...msg, text: msg.text + (payload.text || '') }
                    : msg
                )
              );
            } else if (eventName === 'citations') {
              setChatHistory((prev) =>
                prev.map((msg) =>
                  msg.id === assistantMessageId
                    ? { ...msg, citations: payload as Citation[] }
                    : msg
                )
              );
            } else if (eventName === 'error') {
              setChatHistory((prev) =>
                prev.map((msg) =>
                  msg.id === assistantMessageId
                    ? { ...msg, text: msg.text + `\n\n[Error: ${payload.message}]`, streaming: false }
                    : msg
                )
              );
            } else if (eventName === 'done') {
              setChatHistory((prev) =>
                prev.map((msg) =>
                  msg.id === assistantMessageId ? { ...msg, streaming: false } : msg
                )
              );
            }
          } catch (parseErr) {
            console.warn('Failed parsing SSE payload:', dataStr, parseErr);
          }
        }
      }
    } catch (err: any) {
      if (err.name === 'AbortError') {
        setChatHistory((prev) =>
          prev.map((msg) =>
            msg.id === assistantMessageId
              ? { ...msg, text: msg.text + '\n\n*(Generation stopped by user)*', streaming: false }
              : msg
          )
        );
      } else {
        setChatHistory((prev) =>
          prev.map((msg) =>
            msg.id === assistantMessageId
              ? { ...msg, text: msg.text + `\n\n[Error: ${err.message}]`, streaming: false }
              : msg
          )
        );
      }
    } finally {
      setIsStreaming(false);
      abortControllerRef.current = null;
    }
  };

  const handleCancelStream = () => {
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
    }
  };

  const handleCopyText = (id: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  // Helper to format markdown blocks (fenced code, headings, lists, paragraphs) and nested inline code
  const renderFormattedText = (rawText: string) => {
    if (!rawText) return null;

    const codeBlockRegex = /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g;
    const parts: React.ReactNode[] = [];
    let lastIndex = 0;
    let match;

    while ((match = codeBlockRegex.exec(rawText)) !== null) {
      const precedingText = rawText.slice(lastIndex, match.index);
      if (precedingText) {
        parts.push(renderParagraphs(precedingText, `p-${lastIndex}`));
      }

      const lang = match[1] || 'code';
      const codeSnippet = match[2];
      const blockKey = `code-${match.index}`;

      parts.push(
        <div key={blockKey} className="code-block-box">
          <div className="code-block-top">
            <span>{lang}</span>
            <button
              onClick={() => handleCopyText(blockKey, codeSnippet)}
              className="message-copy-btn"
            >
              {copiedId === blockKey ? <Check size={12} color="#10b981" /> : <Copy size={12} />}
              <span>{copiedId === blockKey ? 'copied' : 'copy'}</span>
            </button>
          </div>
          <pre className="code-block-body">
            <code>{codeSnippet}</code>
          </pre>
        </div>
      );

      lastIndex = match.index + match[0].length;
    }

    const remainingText = rawText.slice(lastIndex);
    if (remainingText) {
      // Handle an unclosed fenced code block cleanly while tokens are still streaming
      const unclosedMatch = remainingText.match(/```([a-zA-Z0-9_-]*)\n([\s\S]*)$/);
      if (unclosedMatch && unclosedMatch.index !== undefined) {
        const beforeCode = remainingText.slice(0, unclosedMatch.index);
        if (beforeCode) {
          parts.push(renderParagraphs(beforeCode, `p-${lastIndex}`));
        }
        parts.push(
          <div key={`code-streaming-${lastIndex}`} className="code-block-box">
            <div className="code-block-top">
              <span>{unclosedMatch[1] || 'code'}</span>
            </div>
            <pre className="code-block-body">
              <code>{unclosedMatch[2]}</code>
            </pre>
          </div>
        );
      } else {
        parts.push(renderParagraphs(remainingText, `p-${lastIndex}`));
      }
    }

    return parts;
  };

  const renderParagraphs = (text: string, keyPrefix: string) => {
    const lines = text.split('\n');
    const nodes: React.ReactNode[] = [];
    let i = 0;

    while (i < lines.length) {
      const rawLine = lines[i];
      const trimmed = rawLine.trim();

      if (!trimmed) {
        i++;
        continue;
      }

      // 0. Horizontal rule (---, ***, ___)
      if (/^[-*_]{3,}$/.test(trimmed)) {
        nodes.push(
          <hr
            key={`${keyPrefix}-hr-${i}`}
            style={{
              border: 'none',
              borderTop: '1px solid var(--border-subtle)',
              margin: '6px 0',
            }}
          />
        );
        i++;
        continue;
      }

      // 1. Markdown headings (#, ##, ###, ####)
      const headingMatch = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (headingMatch) {
        nodes.push(
          <h4
            key={`${keyPrefix}-h-${i}`}
            style={{
              fontSize: headingMatch[1].length <= 2 ? '16px' : '14.5px',
              fontWeight: 700,
              color: '#ffffff',
              marginTop: nodes.length > 0 ? '8px' : '0px',
            }}
          >
            {renderInlineSpans(headingMatch[2])}
          </h4>
        );
        i++;
        continue;
      }

      // 2. Unordered bullet list (- or *) including indented sub-bullets
      if (/^[-*]\s+/.test(trimmed)) {
        const listItems: { text: string; indent: boolean }[] = [];
        while (i < lines.length) {
          const current = lines[i];
          const curTrimmed = current.trim();
          if (!/^[-*]\s+/.test(curTrimmed)) break;
          const isIndented = /^\s{2,}[-*]\s+/.test(current);
          listItems.push({
            text: curTrimmed.replace(/^[-*]\s+/, ''),
            indent: isIndented,
          });
          i++;
        }
        nodes.push(
          <ul
            key={`${keyPrefix}-ul-${i}`}
            style={{
              paddingLeft: '20px',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              margin: '2px 0',
            }}
          >
            {listItems.map((item, lIdx) => (
              <li
                key={lIdx}
                style={{
                  marginLeft: item.indent ? '16px' : '0px',
                  lineHeight: 1.65,
                }}
              >
                {renderInlineSpans(item.text)}
              </li>
            ))}
          </ul>
        );
        continue;
      }

      // 3. Ordered list items (1. , 2. )
      if (/^\d+\.\s+/.test(trimmed)) {
        const orderedItems: string[] = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          orderedItems.push(lines[i].trim().replace(/^\d+\.\s+/, ''));
          i++;
        }
        nodes.push(
          <ol
            key={`${keyPrefix}-ol-${i}`}
            style={{
              paddingLeft: '22px',
              display: 'flex',
              flexDirection: 'column',
              gap: '6px',
              margin: '2px 0',
            }}
          >
            {orderedItems.map((item, oIdx) => (
              <li key={oIdx} style={{ lineHeight: 1.65 }}>
                {renderInlineSpans(item)}
              </li>
            ))}
          </ol>
        );
        continue;
      }

      // 4. Blockquote (> ...)
      if (trimmed.startsWith('> ')) {
        const quoteLines: string[] = [];
        while (i < lines.length && lines[i].trim().startsWith('> ')) {
          quoteLines.push(lines[i].trim().slice(2));
          i++;
        }
        nodes.push(
          <blockquote
            key={`${keyPrefix}-bq-${i}`}
            style={{
              borderLeft: '2px solid var(--copper-primary)',
              paddingLeft: '12px',
              color: 'var(--text-secondary)',
              fontStyle: 'italic',
            }}
          >
            {renderInlineSpans(quoteLines.join(' '))}
          </blockquote>
        );
        continue;
      }

      // 5. Regular paragraph (collect until blank line or structural markdown token)
      const paraLines: string[] = [];
      while (i < lines.length) {
        const cur = lines[i].trim();
        if (
          !cur ||
          /^[-*_]{3,}$/.test(cur) ||
          /^(#{1,4})\s+/.test(cur) ||
          /^[-*]\s+/.test(cur) ||
          /^\d+\.\s+/.test(cur) ||
          cur.startsWith('> ')
        ) {
          break;
        }
        paraLines.push(cur);
        i++;
      }

      if (paraLines.length > 0) {
        nodes.push(
          <p key={`${keyPrefix}-p-${i}`} style={{ lineHeight: 1.7 }}>
            {renderInlineSpans(paraLines.join(' '))}
          </p>
        );
      }
    }

    return (
      <div key={keyPrefix} style={{ display: 'flex', flexDirection: 'column', gap: '10px' }}>
        {nodes}
      </div>
    );
  };

  const renderInlineSpans = (paragraph: string): React.ReactNode => {
    const inlineRegex = /(`[^`]+`|\*\*[^*]+\*\*)/g;
    const tokens = paragraph.split(inlineRegex);

    return tokens.map((token, idx) => {
      if (token.startsWith('`') && token.endsWith('`')) {
        return <code key={idx}>{token.slice(1, -1)}</code>;
      }
      if (token.startsWith('**') && token.endsWith('**')) {
        return (
          <strong key={idx} style={{ color: '#ffffff', fontWeight: 600 }}>
            {renderInlineSpans(token.slice(2, -2))}
          </strong>
        );
      }
      return token;
    });
  };

  return (
    <div className="app-container">
      {/* ─── Top Navigation Header ────────────────────────────────────────── */}
      <header className="top-nav">
        <div className="top-nav-inner">
          <div className="brand-anchor">
            <span className="brand-logomark">RepoAsk</span>
            <span className="brand-tagline">Your codebase, understood</span>
          </div>

          <div className="telemetry-pills">
            <div className="telemetry-pill">
              <span className={`telemetry-dot ${repoStatus === 'indexing' ? 'indexing' : repoStatus === 'failed' ? 'failed' : ''}`} />
              <span>pgvector (HNSW)</span>
            </div>
            <div className="telemetry-pill">
              <span>gemini-3.5-flash-lite</span>
            </div>
            {repoId && (
              <button
                onClick={handleResetRepo}
                className="preset-chip"
                style={{ display: 'flex', alignItems: 'center', gap: '4px' }}
                title="Switch target repository"
              >
                <RotateCcw size={12} />
                <span>Switch Repo</span>
              </button>
            )}
          </div>
        </div>
      </header>

      {/* ─── Main Content Canvas ──────────────────────────────────────────── */}
      <main className="workspace-canvas">
        {/* ─── Ingestion Console Deck ──────────────────────────────────────── */}
        <section className="ingestion-deck">
          <div className="deck-headline-group">
            <div className="deck-eyebrow">
              <Terminal size={14} />
              <span>{repoId ? 'Your repository is ready to explore' : 'Ask questions. Get answers grounded in your code.'}</span>
            </div>
            <h1 className="deck-title">
              {repoId ? <>Ask <span className="deck-title-serif">your repository.</span></> : <>Explore any repository with <span className="deck-title-serif">architectural clarity</span>.</>}
            </h1>
            <p className="deck-description">
              {repoId
                ? 'Ask about architecture, trace a flow, or find where a feature lives. Answers include links to relevant source code.'
                : 'Connect a public GitHub repository to explore how it works. Ask about architecture, trace a flow, or find where a feature lives. Answers include links to relevant source code.'}
            </p>
          </div>

          {/* Ingestion Input Bar */}
          {!repoId && <form onSubmit={handleRepoSubmit} className="ingestion-form-wrap">
            <div className="ingestion-input-bar">
              <span className="ingestion-input-prefix">git::clone</span>
              <input
                id="repo-url-input"
                type="url"
                className="ingestion-text-input"
                placeholder="https://github.com/organization/repository"
                value={repoUrl}
                onChange={(e) => setRepoUrl(e.target.value)}
                disabled={isSubmittingRepo || repoStatus === 'indexing'}
              />
              <button
                id="submit-repo-btn"
                type="submit"
                className="ingestion-submit-btn"
                disabled={isSubmittingRepo || repoStatus === 'indexing' || !repoUrl.trim()}
              >
                {isSubmittingRepo || repoStatus === 'indexing' ? (
                  <span>Indexing Codebase...</span>
                ) : (
                  <>
                    <span>Index Repository</span>
                    <CornerDownLeft size={13} />
                  </>
                )}
              </button>
            </div>

            {repoError && (
              <div style={{ color: '#ef4444', fontFamily: 'var(--font-mono)', fontSize: '12px', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <AlertCircle size={14} />
                <span>{repoError}</span>
              </div>
            )}

            {/* Benchmark Preset Repositories */}
            <div className="presets-strip">
              <span className="deck-eyebrow" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                Test Repositories:
              </span>
              {BENCHMARK_PRESETS.map((preset) => (
                <button
                  key={preset.slug}
                  type="button"
                  className="preset-chip"
                  onClick={() => {
                    setRepoUrl(preset.url);
                    handleRepoSubmit(undefined, preset.url);
                  }}
                  disabled={isSubmittingRepo || repoStatus === 'indexing'}
                >
                  {preset.slug}
                </button>
              ))}
            </div>
          </form>}

          {/* 3 Architectural Pillars */}
          {!repoId && <div className="pillars-grid">
            <div className="pillar-card">
              <div className="pillar-badge">01 · CONNECT</div>
              <div className="pillar-title">Bring your repository</div>
              <div className="pillar-desc">
                Start with any public JavaScript or TypeScript project on GitHub. RepoAsk prepares its code for questions.
              </div>
            </div>

            <div className="pillar-card">
              <div className="pillar-badge">02 · EXPLORE</div>
              <div className="pillar-title">Ask in plain language</div>
              <div className="pillar-desc">
                Understand architecture, follow a request, or find where a feature is implemented.
              </div>
            </div>

            <div className="pillar-card">
              <div className="pillar-badge">03 · VERIFY</div>
              <div className="pillar-title">See the source behind answers</div>
              <div className="pillar-desc">
                Open cited files and line ranges on GitHub to review the context for each answer.
              </div>
            </div>
          </div>}
        </section>

        {/* ─── Active Repository Header Strip ──────────────────────────────── */}
        {repoId && (
          <section className="active-repo-strip" id="repo-status-card">
            <div className="repo-meta-group">
              <span className={`telemetry-dot ${repoStatus === 'indexing' ? 'indexing' : repoStatus === 'failed' ? 'failed' : ''}`} />
              <span className="repo-slug-badge">{repoName || repoUrl}</span>
              <span className={`status-badge ${repoStatus || 'pending'}`}>
                {repoStatus === 'indexing'
                  ? 'INDEXING...'
                  : repoStatus === 'ready'
                    ? 'READY'
                    : repoStatus === 'failed'
                      ? 'FAILED'
                      : repoStatus}
              </span>
              {indexedAt && (
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-muted)' }}>
                  · {indexedAt}
                </span>
              )}
              {(repoStatus === 'ready' || repoStatus === 'failed') && (
                <button
                  type="button"
                  className="preset-chip"
                  style={{ display: 'inline-flex', alignItems: 'center', gap: '4px', marginLeft: '4px' }}
                  onClick={() => handleRepoSubmit(undefined, repoUrl, true)}
                  disabled={isSubmittingRepo}
                  title="Force re-index repository chunks and embeddings"
                >
                  <RefreshCw size={11} />
                  <span>{repoStatus === 'failed' ? 'Retry Index' : 'Re-index'}</span>
                </button>
              )}
            </div>

            <div className="strategy-controls">
              <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11.5px', color: 'var(--text-muted)' }}>
                Chunking Strategy:
              </span>
              <button
                type="button"
                id="strategy-function-btn"
                className={`strategy-btn ${strategy === 'function' ? 'active' : ''}`}
                onClick={() => setStrategy('function')}
              >
                Function (AST)
              </button>
              <button
                type="button"
                id="strategy-fixed40-btn"
                className={`strategy-btn ${strategy === 'fixed40' ? 'active' : ''}`}
                onClick={() => setStrategy('fixed40')}
              >
                Fixed-40 Baseline
              </button>
            </div>
          </section>
        )}

        {/* ─── Conversational Workspace Pane ───────────────────────────────── */}
        <section className="qa-workspace">
          <header className="workspace-header">
            <div>
              <span className="deck-eyebrow" style={{ fontSize: '11px' }}>
                {repoName ? `Ask about ${repoName}` : 'Ask about this repository'}
              </span>
              <p style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-muted)', marginTop: '2px' }}>
                Ask in plain language. Answers include links to relevant code.
              </p>
            </div>
            <div style={{ display: 'flex', alignItems: 'center', gap: '12px', flexWrap: 'wrap' }}>
              <button
                id="interview-mode-toggle"
                type="button"
                role="switch"
                aria-checked={interviewMode}
                className={`strategy-btn ${interviewMode ? 'active' : ''}`}
                style={{ display: 'inline-flex', alignItems: 'center', gap: '6px' }}
                onClick={() => setInterviewMode((prev) => !prev)}
                title="When on, answers include design trade-offs, limitations, and likely interview questions"
              >
                <GraduationCap size={13} />
                <span>Interview Mode: {interviewMode ? 'On' : 'Off'}</span>
              </button>
              {repoStatus === 'ready' && (
                <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--emerald-live)' }}>
                  Ready to explore
                </span>
              )}
            </div>
          </header>

          {/* Transcript Scroll Area */}
          <div ref={transcriptRef} className="workspace-messages" id="chat-messages-container">
            {chatHistory.length === 0 ? (
              <div style={{ display: 'flex', flexDirection: 'column', gap: '14px' }}>
                <span className="deck-eyebrow" style={{ fontSize: '11px', color: 'var(--text-muted)' }}>
                  {repoId ? 'Choose a question or type your own below' : 'Connect a repository to get started'}
                </span>
                <div className="inquiry-grid">
                  {INQUIRY_PROMPTS.map((prompt) => (
                    <button
                      key={prompt.title}
                      type="button"
                      className="inquiry-card"
                      onClick={() => sendMessage(prompt.query)}
                      disabled={!repoId || repoStatus !== 'ready'}
                    >
                      <div className="inquiry-category">{prompt.category}</div>
                      <div className="inquiry-title">{prompt.title}</div>
                      <div className="inquiry-desc">{prompt.desc}</div>
                    </button>
                  ))}
                </div>
              </div>
            ) : (
              chatHistory.map((msg) => (
                <div key={msg.id} className={`message-entry ${msg.sender}`}>
                  <div className="message-meta-row">
                    <span className={`message-label ${msg.sender}`}>
                      {msg.sender === 'user'
                        ? '› user_inquiry'
                        : msg.interviewMode
                          ? '// synthesis · interview mode'
                          : '// synthesis'}
                    </span>
                    <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                      <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-muted)' }}>
                        {msg.timestamp}
                      </span>
                      {msg.text && (
                        <button
                          type="button"
                          className="message-copy-btn"
                          onClick={() => handleCopyText(msg.id, msg.text)}
                          title="Copy response"
                        >
                          {copiedId === msg.id ? (
                            <>
                              <Check size={12} color="#10b981" />
                              <span style={{ color: '#10b981' }}>copied</span>
                            </>
                          ) : (
                            <>
                              <Copy size={12} />
                              <span>copy</span>
                            </>
                          )}
                        </button>
                      )}
                    </div>
                  </div>

                  <div className="message-content">
                    {renderFormattedText(msg.text)}
                    {msg.streaming && (
                      <span className="typing-dots">
                        <span className="typing-dot" />
                        <span className="typing-dot" style={{ animationDelay: '0.2s' }} />
                        <span className="typing-dot" style={{ animationDelay: '0.4s' }} />
                      </span>
                    )}
                  </div>

                  {/* Retrieved Source Citations Drawer */}
                  {msg.citations && msg.citations.length > 0 && (
                    <div className="citations-deck" id="citations-container">
                      <div className="citations-deck-header">
                        <span className="deck-eyebrow" style={{ fontSize: '11px', color: 'var(--copper-soft)' }}>
                          Retrieved Sources ({msg.citations.length}{' '}
                          {msg.citationsStrategy === 'fixed40' ? 'Fixed-40' : 'AST'} Chunks)
                        </span>
                        <span style={{ fontFamily: 'var(--font-mono)', fontSize: '11px', color: 'var(--text-muted)' }}>
                          pgvector + keyword hybrid
                        </span>
                      </div>

                      <div className="citations-grid">
                        {msg.citations.map((cite, cIdx) => (
                          <a
                            key={cIdx}
                            href={cite.githubUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="citation-tile"
                            title={`Inspect ${cite.filePath} lines ${cite.startLine}–${cite.endLine} on GitHub`}
                          >
                            <div style={{ display: 'flex', flexDirection: 'column', gap: '2px', overflow: 'hidden' }}>
                              <span className="citation-symbol">
                                {cite.symbolName || 'chunk'}
                              </span>
                              <span className="citation-filepath">
                                {cite.filePath}
                              </span>
                            </div>
                            <div style={{ display: 'flex', alignItems: 'center', gap: '4px' }}>
                              <span className="citation-span">
                                L{cite.startLine}–L{cite.endLine}
                              </span>
                              <ExternalLink size={12} color="var(--text-muted)" />
                            </div>
                          </a>
                        ))}
                      </div>
                    </div>
                  )}
                </div>
              ))
            )}
          </div>

          {/* Composer Form Bar */}
          <form
            className="composer-row"
            onSubmit={(e) => {
              e.preventDefault();
              sendMessage();
            }}
          >
            <span className="composer-prefix" aria-hidden="true">Ask</span>
            <textarea
              ref={textareaRef}
              id="question-input"
              className="composer-input"
              aria-label="Ask a question about this repository"
              rows={1}
              placeholder={
                !repoId
                  ? 'Submit a GitHub repository above to begin code inquiry...'
                  : repoStatus !== 'ready'
                    ? 'Parsing AST and indexing vector embeddings... Please wait.'
                    : `Ask anything about ${repoName || 'this repository'}…`
              }
              value={question}
              onChange={(e) => setQuestion(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && !e.shiftKey) {
                  e.preventDefault();
                  sendMessage();
                }
              }}
              disabled={isStreaming || repoStatus !== 'ready'}
            />

            <div className="composer-actions">
              {isStreaming ? (
                <button
                  id="cancel-btn"
                  type="button"
                  className="composer-btn-stop"
                  onClick={handleCancelStream}
                >
                  <StopCircle size={14} />
                  <span>Stop</span>
                </button>
              ) : (
                <button
                  id="ask-btn"
                  type="submit"
                  className="composer-btn-send"
                  disabled={!question.trim() || isStreaming || repoStatus !== 'ready'}
                >
                  <span>Ask</span>
                  <CornerDownLeft size={13} />
                </button>
              )}
            </div>
          </form>
        </section>
      </main>
    </div>
  );
}

export default App;
