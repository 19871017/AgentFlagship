import { previewAsset, usePreviewImage } from './LocalPreview';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { AnimatePresence, motion } from 'framer-motion';
import {
  AlertTriangle,
  ArrowUpRight,
  AtSign,
  Box,
  Brain,
  Check,
  ChevronDown,
  Code2,
  Copy,
  Crown,
  Download,
  ExternalLink,
  Eye,
  FileText,
  Image as ImageIcon,
  LayoutGrid,
  Loader2,
  Maximize2,
  Minimize2,
  Paperclip,
  Pencil,
  Puzzle,
  Send,
  ShieldCheck,
  Sparkles,
  Terminal,
  Upload,
  Users,
  X,
  Zap,
} from 'lucide-react';
import {
  SUPERVISOR_STREAM_THREAD_ID,
  assessTaskComplexity,
  getThinkingLevelMeta,
  type AgentInfo,
  type Attachment,
  type ChatMessage,
  type DeliveryVerificationResult,
  type PlanPayload,
  type ThinkingMode,
} from '@agent-office/shared';
import { RouteStageBadge, ThinkingLevelBadge } from './ThinkingLevelBadge';
import { DispatchAdvice } from './DispatchAdvice';
import type { DispatchSelection } from '@agent-office/shared';
import { RoutePreview } from './RunEconomics';
import { useOfficeStore } from '../store/useOfficeStore';
import { isVisible } from '../utils/timeline';
import { historyWindow, HISTORY_PAGE_SIZE } from '../utils/historyWindow';
import { RecoveryPanel } from './RecoveryPanel';
import {
  formatBytes,
  formatDuration,
  formatTimeHms,
  getAgentStatusMeta,
  getThreadStatusMeta,
  SPRING_CONFIG,
} from '../utils/format';
import { CliBrandIcon, getCliTheme, getCliTileStyle } from '../utils/cliTheme';
import { groupThreadsIntoRuns } from '../utils/threadBatches';

const ENGLISH_REASONING_LEAD_RE =
  /^(?:The user\s+(?:is asking|wants|asked|referred|mentioned|has)|Looking at\s+|Let me\s+|I\s+(?:need to|should|will|'ll|am going to|can\b|just need|don't need)|We\s+need to\s+|First,\s+let me|Okay,\s+|Now\s+let me)/i;

/** 兜底剥离历史消息中混入的英文思考前导段（仅在明确接续中文正文时触发） */
function stripLeadingEnglishReasoning(text: string): string {
  if (!text) return '';
  const totalCjk = (text.match(/[\u4e00-\u9fa5]/g) || []).length;
  if (totalCjk < 15) return text;
  const trimmed = text.trimStart();
  if (!ENGLISH_REASONING_LEAD_RE.test(trimmed)) return text;

  const lines = trimmed.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const lineTrim = lines[i].trim();
    if (!lineTrim) continue;
    if (
      /^(?:[\u4e00-\u9fa5]|#{1,6}\s+[\u4e00-\u9fa5*]|\*\*[\u4e00-\u9fa5]|[-*]\s+(?:\*\*)?[\u4e00-\u9fa5]|\d+[.)]\s+(?:\*\*)?[\u4e00-\u9fa5])/.test(
        lineTrim
      )
    ) {
      const rest = lines.slice(i).join('\n').trim();
      if ((rest.match(/[\u4e00-\u9fa5]/g) || []).length >= 15) return rest;
    }
  }

  const inlineTransitionRe =
    /(?:[.!?])\s*(?=(?:[\u4e00-\u9fa5]|#{1,6}\s*[\u4e00-\u9fa5*]|\*\*[\u4e00-\u9fa5]))/g;
  let match: RegExpExecArray | null;
  while ((match = inlineTransitionRe.exec(trimmed)) !== null) {
    const idx = match.index + match[0].length;
    const prefix = trimmed.slice(0, idx);
    if ((prefix.match(/"/g) || []).length % 2 === 1) continue;
    if (/「[^」]*$/.test(prefix) || /（[^）]*$/.test(prefix)) continue;
    const rest = trimmed.slice(idx).trim();
    if ((rest.match(/[\u4e00-\u9fa5]/g) || []).length >= 15) return rest;
  }
  return text;
}

/** 剥离方案书详情中的“注入的项目长期经验记忆”段落（兼容历史消息） */
function sanitizePlanMarkdownForDisplay(rawMarkdown: string): string {
  if (!rawMarkdown) return '';
  return rawMarkdown
    .replace(/\r\n/g, '\n')
    .replace(/\n?###\s*(?:\d+\.\s*)?注入的项目长期经验记忆[\s\S]*?(?=\n###\s|$)/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * 清洗主 Agent 汇报正文：保留完整模型 Markdown 与代码块，剥离 Codex 思考/exec 内部流转储与内核系统噪音行
 */
function sanitizeSupervisorReport(rawContent: string, isStreaming = false): string {
  const withoutThinking = (rawContent || '')
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/<(?:think|thinking|thought)>[\s\S]*?<\/(?:think|thinking|thought)>/gi, '')
    .replace(/<(?:think|thinking|thought)>[\s\S]*$/gi, '');

  const lines = withoutThinking.split('\n');
  // 兼容清理历史已入库的 Codex 原始终端流转储（保留首行状态摘要 + 最后一个独立 `codex` 行后的纯净回答）
  const hasCodexRawDump =
    lines.some((l) => l.trim().toLowerCase() === 'codex') &&
    lines.some(
      (l) =>
        l.trim().toLowerCase().startsWith('user [推理模式:') ||
        l.trim().toLowerCase() === 'user' ||
        l.trim().toLowerCase() === 'exec'
    );

  if (hasCodexRawDump) {
    let lastCodexIdx = -1;
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].trim().toLowerCase() === 'codex') {
        lastCodexIdx = i;
      }
    }
    if (lastCodexIdx !== -1) {
      const headerLine = lines.find((l) => /^\s*(?:✅|❌|本轮工作任务)/.test(l));
      const answerLines: string[] = [];
      for (let i = lastCodexIdx + 1; i < lines.length; i++) {
        const t = lines[i].trim();
        if (
          t.toLowerCase() === 'tokens used' ||
          t.startsWith('[进程退出 code=') ||
          t.startsWith('[超时保护]')
        ) {
          break;
        }
        answerLines.push(lines[i]);
      }
      while (answerLines.length > 0 && /^\d{1,3}(?:,\d{3})+$/.test(answerLines[answerLines.length - 1].trim())) {
        answerLines.pop();
      }
      const pureAnswer = answerLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
      if (pureAnswer) {
        return headerLine ? `${headerLine.trim()}\n\n${pureAnswer}` : pureAnswer;
      }
    }
  }

  const cleanLines: string[] = [];
  let skippingCompaction = false;
  for (const line of lines) {
    const t = line.trim();
    if (t === '## Objective') {
      skippingCompaction = true;
      continue;
    }
    if (skippingCompaction) {
      if (
        t.startsWith('---') ||
        t.startsWith('#### ') ||
        (t.length >= 20 &&
          !t.startsWith('#') &&
          !t.startsWith('-') &&
          !t.startsWith('*') &&
          !/^(?:Ran |Investigating |Cannot |Repo |Working tree|No source)/i.test(t))
      ) {
        skippingCompaction = false;
      } else {
        continue;
      }
    }
    if (
      t.startsWith('[AgentOffice]') ||
      t.startsWith('[AgentFlagship]') ||
      t.startsWith('[成本路由]') ||
      t.startsWith('[进程退出') ||
      t.startsWith('[API 推理]') ||
      t.startsWith('[思考调度]') ||
      t.startsWith('[模型自适应切换]') ||
      t.startsWith('[路由自动降级]') ||
      t.startsWith('[claude-code:') ||
      /^warning:\s+/i.test(t) ||
      /^Fetching available models/i.test(t) ||
      /^>\s+[\w.-]+\s+·\s+[\w./:-]+$/.test(t)
    ) {
      continue;
    }
    cleanLines.push(line);
  }
  let normalized = cleanLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
  if (!isStreaming && normalized) {
    normalized = stripLeadingEnglishReasoning(normalized);
    const fenceCount = (normalized.match(/```/g) || []).length;
    if (fenceCount % 2 === 1) {
      normalized += '\n```';
    }
  }
  return normalized;
}

/** 构造安全的独立预览 HTML 文档 */
function buildPreviewSrcDoc(code: string, lang: string): string {
  const trimmed = code.trim();
  const lower = trimmed.toLowerCase();
  if (lower.includes('<!doctype') || lower.includes('<html')) {
    return trimmed;
  }
  const isPureSvg = lang === 'svg' || (lower.startsWith('<svg') && !lower.includes('<body'));
  if (isPureSvg) {
    return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body { width: 100%; height: 100%; background: #f8fafc; display: flex; align-items: center; justify-content: center; overflow: auto; }
    svg { max-width: 96%; max-height: 96%; height: auto; display: block; }
  </style>
</head>
<body>${trimmed}</body>
</html>`;
  }
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
</head>
<body>${trimmed}</body>
</html>`;
}

/** HTML / SVG 成品实时可视化预览组件（默认展示渲染结果，支持切换源码/放大/新窗口/下载） */
const HtmlSvgPreviewBlock: React.FC<{ code: string; lang: string }> = ({ code, lang }) => {
  const [viewMode, setViewMode] = useState<'preview' | 'code'>('preview');
  const [tall, setTall] = useState(false);
  const [copied, setCopied] = useState(false);

  const lineCount = useMemo(() => code.split('\n').length, [code]);
  const srcDoc = useMemo(() => buildPreviewSrcDoc(code, lang), [code, lang]);
  const isSvg = lang === 'svg' || (!code.toLowerCase().includes('<html') && code.toLowerCase().includes('<svg'));

  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };

  const handleOpenWindow = () => {
    const blob = new Blob([srcDoc], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank', 'noopener,noreferrer');
    window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
  };

  const handleDownload = () => {
    const blob = new Blob([srcDoc], { type: 'text/html;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = isSvg ? 'svg-preview.html' : 'preview.html';
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <div className="my-2.5 rounded-lg border border-ao-hairline bg-ao-canvas overflow-hidden shadow-xs">
      <div className="px-3 py-1.5 border-b border-ao-hairline bg-ao-rail flex flex-wrap items-center justify-between gap-2 text-[11px]">
        <div className="flex items-center gap-2">
          <span className="inline-flex items-center gap-1.5 font-medium text-ao-primary">
            <Eye className="w-3.5 h-3.5 text-emerald-500" />
            <span>{isSvg ? 'SVG 实时预览' : 'HTML 实时预览'}</span>
          </span>
          <span className="text-ao-muted font-mono-tabular">{lineCount} 行</span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setViewMode('preview')}
            className={`h-6 px-2 rounded border text-[11px] flex items-center gap-1 cursor-pointer ${
              viewMode === 'preview'
                ? 'bg-ao-active border-ao-hairline text-ao-primary font-medium'
                : 'bg-transparent border-transparent text-ao-muted hover:text-ao-primary'
            }`}
          >
            <Eye className="w-3 h-3" />
            <span>预览</span>
          </button>
          <button
            type="button"
            onClick={() => setViewMode('code')}
            className={`h-6 px-2 rounded border text-[11px] flex items-center gap-1 cursor-pointer ${
              viewMode === 'code'
                ? 'bg-ao-active border-ao-hairline text-ao-primary font-medium'
                : 'bg-transparent border-transparent text-ao-muted hover:text-ao-primary'
            }`}
          >
            <Code2 className="w-3 h-3" />
            <span>源码</span>
          </button>
          {viewMode === 'preview' && (
            <button
              type="button"
              onClick={() => setTall((v) => !v)}
              className="h-6 px-2 rounded border border-ao-hairline bg-ao-surface hover:bg-ao-hover text-[11px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 cursor-pointer"
            >
              {tall ? <Minimize2 className="w-3 h-3" /> : <Maximize2 className="w-3 h-3" />}
              <span>{tall ? '还原' : '放大'}</span>
            </button>
          )}
          <button
            type="button"
            onClick={handleOpenWindow}
            className="h-6 px-2 rounded border border-ao-hairline bg-ao-surface hover:bg-ao-hover text-[11px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 cursor-pointer"
          >
            <ExternalLink className="w-3 h-3" />
            <span>新窗口</span>
          </button>
          <button
            type="button"
            onClick={handleDownload}
            className="h-6 px-2 rounded border border-ao-hairline bg-ao-surface hover:bg-ao-hover text-[11px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 cursor-pointer"
          >
            <Download className="w-3 h-3" />
            <span>下载</span>
          </button>
          <button
            type="button"
            onClick={handleCopy}
            className="h-6 px-2 rounded border border-ao-hairline bg-ao-surface hover:bg-ao-hover text-[11px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 cursor-pointer"
          >
            {copied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
            <span>{copied ? '已复制' : '复制'}</span>
          </button>
        </div>
      </div>

      {viewMode === 'preview' ? (
        <iframe
          title="HTML/SVG 实时预览"
          sandbox="allow-scripts"
          srcDoc={srcDoc}
          style={{ height: tall ? '560px' : '380px' }}
          className="w-full bg-white border-0 block"
        />
      ) : (
        <pre className="p-3 text-[11.5px] leading-relaxed font-mono-tabular text-ao-secondary overflow-x-auto max-h-[380px] overflow-y-auto m-0">
          <code>{code}</code>
        </pre>
      )}
    </div>
  );
};

/** 常规代码块卡片（带语言标签与一键复制） */
const CodeBlockCard: React.FC<{ code: string; lang: string }> = ({ code, lang }) => {
  const [copied, setCopied] = useState(false);
  const handleCopy = () => {
    void navigator.clipboard?.writeText(code).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1600);
    });
  };
  return (
    <div className="my-2 rounded-md border border-ao-hairline bg-ao-canvas overflow-hidden">
      <div className="px-2.5 py-1 border-b border-ao-hairline bg-ao-rail flex items-center justify-between text-[10.5px] text-ao-muted font-mono-tabular">
        <span>{lang || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="flex items-center gap-1 text-ao-secondary hover:text-ao-primary cursor-pointer"
        >
          {copied ? <Check className="w-3 h-3 text-emerald-500" /> : <Copy className="w-3 h-3" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="p-2.5 text-[11.5px] leading-relaxed font-mono-tabular text-ao-primary overflow-x-auto m-0">
        <code>{code}</code>
      </pre>
    </div>
  );
};

function isSafeLinkHref(href?: string): boolean {
  if (!href) return false;
  const trimmed = href.trim();
  return /^(?:https?:\/\/|mailto:|\/api\/)/i.test(trimmed);
}

function buildWorkspaceAssetUrl(
  rawPath: string,
  sessionId?: string,
  threadId?: string,
): string | null {
  const cleaned = rawPath.trim();
  if (!cleaned) return null;
  if (/^(?:https?:\/\/|\/api\/|data:image\/)/i.test(cleaned)) {
    return cleaned;
  }
  if (/^[a-z][a-z0-9+.-]*:/i.test(cleaned)) {
    return null;
  }
  const rel = cleaned.replace(/^\.\//, '').replace(/\\/g, '/');
  if (!rel || rel.startsWith('/') || rel.split('/').includes('..')) {
    return null;
  }
  const query = new URLSearchParams({ path: rel });
  if (sessionId) query.set('sessionId', sessionId);
  if (threadId) query.set('threadId', threadId);
  return `/api/workspace/asset?${query.toString()}`;
}

/** Markdown 内嵌图片预览卡片（自动解析工作区相对路径与断图降级） */
const MarkdownImageCard: React.FC<{
  src?: string;
  alt?: string;
  sessionId?: string;
  threadId?: string;
}> = ({ src, alt, sessionId, threadId }) => {
  const [failed, setFailed] = useState(false);
  const resolvedSrc = useMemo(
    () => (src ? buildWorkspaceAssetUrl(src, sessionId, threadId) : null),
    [src, sessionId, threadId],
  );

  const imageSrc = usePreviewImage(resolvedSrc);
  if (!resolvedSrc || !imageSrc || failed) {
    return (
      <span className="inline-flex items-center gap-1.5 my-1 px-2.5 py-1.5 rounded-md border border-ao-hairline bg-ao-canvas text-[11.5px] text-ao-secondary">
        <ImageIcon className="w-3.5 h-3.5 text-ao-muted shrink-0" />
        <span>{alt || '图片产物'}</span>
        {src && (
          <code className="text-[10.5px] text-ao-muted font-mono-tabular break-all">{src}</code>
        )}
      </span>
    );
  }

  return (
    <span className="block my-2 rounded-lg border border-ao-hairline bg-ao-canvas overflow-hidden max-w-full">
      <span className="px-2.5 py-1 border-b border-ao-hairline bg-ao-rail flex items-center justify-between gap-2 text-[10.5px] text-ao-muted">
        <span className="flex items-center gap-1.5 truncate">
          <ImageIcon className="w-3 h-3 text-emerald-500 shrink-0" />
          <span className="truncate">{alt || '图片预览'}</span>
        </span>
        {!resolvedSrc.startsWith('data:') && (
          <a
            href={resolvedSrc}
            onClick={previewAsset}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-ao-secondary hover:text-ao-primary shrink-0"
          >
            <ExternalLink className="w-3 h-3" />
            <span>原图</span>
          </a>
        )}
      </span>
      <span className="block p-2 bg-ao-surface/50 text-center">
        <img
          src={imageSrc}
          alt={alt || 'Agent 输出图片'}
          loading="lazy"
          onError={() => setFailed(true)}
          className="max-h-[360px] max-w-full w-auto mx-auto rounded object-contain"
        />
      </span>
    </span>
  );
};

function createFeedbackMarkdownComponents(ctx: { sessionId?: string; threadId?: string }) {
  return {
    a: ({ href, children }: { href?: string; children?: React.ReactNode }) => {
      if (!isSafeLinkHref(href)) {
        return <span className="text-ao-secondary underline decoration-dotted">{children}</span>;
      }
      return (
        <a
          href={href}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-0.5 text-sky-600 dark:text-sky-400 hover:underline break-all"
        >
          <span>{children}</span>
          <ExternalLink className="w-3 h-3 inline shrink-0 opacity-75" />
        </a>
      );
    },
    img: ({ src, alt }: { src?: string; alt?: string }) => (
      <MarkdownImageCard
        src={src}
        alt={alt}
        sessionId={ctx.sessionId}
        threadId={ctx.threadId}
      />
    ),
    pre: ({ children }: { children?: React.ReactNode }) => {
      const child = React.Children.toArray(children)[0];
      if (React.isValidElement<{ className?: string; children?: React.ReactNode }>(child)) {
        const className = child.props?.className || '';
        const langMatch = /language-([\w-]+)/i.exec(className);
        const lang = (langMatch?.[1] || '').toLowerCase();
        const rawCode = String(child.props?.children ?? '').replace(/\n$/, '');
        const lower = rawCode.trim().toLowerCase();
        const isHtmlOrSvg =
          ((lang === 'html' || lang === 'htm') &&
            (lower.includes('<html') ||
              lower.includes('<!doctype') ||
              lower.includes('<svg') ||
              lower.includes('<body'))) ||
          ((lang === 'svg' || lang === 'xml') && lower.includes('<svg')) ||
          (!lang &&
            (lower.startsWith('<!doctype html') ||
              lower.startsWith('<html') ||
              (lower.startsWith('<svg') && lower.includes('</svg>'))));
        if (isHtmlOrSvg && rawCode.length > 0) {
          const resolvedLang =
            lang || (lower.includes('<svg') && !lower.includes('<html') ? 'svg' : 'html');
          return <HtmlSvgPreviewBlock code={rawCode} lang={resolvedLang} />;
        }
        if (rawCode.length > 0) {
          return <CodeBlockCard code={rawCode} lang={lang} />;
        }
      }
      return <pre>{children}</pre>;
    },
  };
}

/** 流式期间若末尾存在未闭合的长代码块，则拆出前置说明正文与代码流折叠信息 */
function splitStreamingCodeFence(
  text: string,
  isStreaming: boolean,
): { prose: string; openFence?: { lang: string; code: string; lines: number } } {
  if (!isStreaming || !text) return { prose: text };
  const matches = Array.from(text.matchAll(/```([\w-]*)\n/g));
  if (matches.length % 2 === 0 || matches.length === 0) {
    return { prose: text };
  }
  const lastOpen = matches[matches.length - 1];
  const openIdx = lastOpen.index ?? -1;
  if (openIdx < 0) return { prose: text };
  const codeBody = text.slice(openIdx + lastOpen[0].length);
  const lineCount = codeBody.split('\n').length;
  if (lineCount <= 4) {
    return { prose: text };
  }
  return {
    prose: text.slice(0, openIdx).trimEnd(),
    openFence: {
      lang: (lastOpen[1] || 'code').toLowerCase(),
      code: codeBody,
      lines: lineCount,
    },
  };
}

interface PendingAttachmentItem {
  localId: string;
  fileName: string;
  size: number;
  uploading: boolean;
  previewObjectUrl?: string;
  attachment?: Attachment;
  error?: string;
}

/** 高亮正文中的 @Agent 与 /skill:xxx 标记 */
function renderFormattedText(content: string): React.ReactNode {
  const tokens = content.split(/(@[\w.-]+|\/skill:[^\s]+)/g);
  return tokens.map((part, idx) => {
    if (part.startsWith('@')) {
      return (
        <span
          key={idx}
          className="inline-block px-1.5 py-0.2 mx-0.5 rounded bg-ao-active text-ao-primary font-mono-tabular text-[12px]"
        >
          {part}
        </span>
      );
    }
    if (part.startsWith('/skill:')) {
      return (
        <span
          key={idx}
          className="inline-block px-1.5 py-0.2 mx-0.5 rounded bg-amber-500/15 border border-amber-500/30 text-amber-700 dark:text-amber-300 font-mono-tabular text-[12px]"
        >
          {part}
        </span>
      );
    }
    return <React.Fragment key={idx}>{part}</React.Fragment>;
  });
}

/**
 * 自适应平滑流式逐字展开 Hook：
 * - 非流式历史消息直接零开销全量返回
 * - 流式消息通过 rAF 自适应追赶展开，收到小 token 实时显现，收到整段时丝滑逐字展开
 */
function useSmoothStreamText(targetText: string, isStreaming: boolean): string {
  const [shownLen, setShownLen] = useState<number>(() => (isStreaming ? 0 : targetText.length));
  const targetRef = useRef(targetText);
  targetRef.current = targetText;

  useEffect(() => {
    if (!isStreaming) {
      setShownLen(targetText.length);
      return;
    }
    if (shownLen > targetText.length) {
      setShownLen(targetText.length);
      return;
    }
    if (shownLen === targetText.length) return;

    let rafId: number | null = null;
    const step = () => {
      rafId = null;
      const latest = targetRef.current;
      setShownLen((prev) => {
        if (prev >= latest.length) return latest.length;
        const remaining = latest.length - prev;
        let next =
          remaining <= 6 ? latest.length : prev + Math.max(2, Math.ceil(remaining / 7));
        if (next < latest.length) {
          const code = latest.charCodeAt(next - 1);
          if (code >= 0xd800 && code <= 0xdbff) {
            next += 1;
          }
        }
        return Math.min(latest.length, next);
      });
    };
    rafId = requestAnimationFrame(step);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
    };
  }, [targetText, isStreaming, shownLen]);

  if (!isStreaming) return targetText;
  return targetText.slice(0, shownLen);
}

/**
 * 将后端拼接的“系统任务总结头 + #### 💬 执行说明与回答 + 真正正文”拆分：
 * 台前直接呈现真正回答正文，系统总结与子任务清单收进可展开的过程详情。
 */
function splitFeedbackSummaryAndBody(report: string): {
  processSummary: string;
  answerBody: string;
} {
  const trimmed = report.trim();
  if (!trimmed) return { processSummary: '', answerBody: '' };

  // 匹配后端 orchestrator 拼接的标准分隔锚点（---\n#### 💬 ...）
  const headingRegex = /(?:^|\n)(?:---\s*\n+)?####\s*💬[^\n]*\n?/;
  const match = headingRegex.exec(trimmed);
  if (!match || match.index === undefined) {
    return { processSummary: '', answerBody: trimmed };
  }

  const before = trimmed.slice(0, match.index).trim();
  const matchedHeading = match[0];
  const after = trimmed.slice(match.index + matchedHeading.length).trim();

  if (!after) {
    return { processSummary: '', answerBody: trimmed };
  }

  // 若存在多个子任务回答块（仍有后续 #### 💬），保留首块标题便于区分不同 Agent
  const hasMultipleAnswers = /(?:^|\n)####\s*💬/.test(after);
  const answerBody = hasMultipleAnswers
    ? `${matchedHeading.replace(/^\s*---\s*/, '').trim()}\n\n${after}`
    : after;

  return {
    processSummary: before,
    answerBody,
  };
}

/** 工作任务汇报与模型原生回答卡片（极简模式：正文直出，核验与工程入口折叠按需展开） */
const ExecutionFeedbackCard: React.FC<{
  message: ChatMessage;
}> = ({ message }) => {
  const openStageFloat = useOfficeStore((s) => s.openStageFloat);
  const selectThread = useOfficeStore((s) => s.selectThread);
  const ptyBuffers = useOfficeStore((s) => s.ptyBuffers);
  const activeSession = useOfficeStore((s) => s.activeSession);
  const threads = useOfficeStore((s) => s.threads);
  const [expanded, setExpanded] = useState(false);
  const [showProcess, setShowProcess] = useState(false);
  const [showStreamingRawCode, setShowStreamingRawCode] = useState(false);

  const isStreaming = Boolean(message.streaming);

  const deliveryCheck = useMemo<DeliveryVerificationResult | null>(() => {
    if (isStreaming || !message.linkedThreadId || threads.length === 0) return null;
    const linked = threads.find((t) => t.id === message.linkedThreadId);
    if (!linked) return null;
    const batchThreads = linked.runId
      ? threads.filter((t) => t.runId === linked.runId)
      : [linked];
    const checksList = batchThreads
      .map((t) => t.receipt?.deliveryCheck)
      .filter((d): d is DeliveryVerificationResult => Boolean(d));
    if (checksList.length === 0) return null;
    if (checksList.length === 1) return checksList[0];

    const byKind = new Map<string, DeliveryVerificationResult['checks'][number]>();
    const assetsMap = new Map<string, DeliveryVerificationResult['landedAssets'][number]>();
    const linkSet = new Set<string>();
    const expectedSet = new Set<DeliveryVerificationResult['expectedKinds'][number]>();
    for (const dc of checksList) {
      dc.expectedKinds.forEach((k) => expectedSet.add(k));
      dc.links.forEach((u) => linkSet.add(u));
      dc.landedAssets.forEach((a) => assetsMap.set(a.path, a));
      for (const item of dc.checks) {
        const prev = byKind.get(item.kind);
        if (!prev) {
          byKind.set(item.kind, { ...item });
        } else {
          prev.required = prev.required || item.required;
          prev.ok = prev.ok && item.ok;
          prev.count = (prev.count ?? 0) + (item.count ?? 0);
          prev.detail = `${prev.detail}；${item.detail}`;
        }
      }
    }
    const mergedChecks = Array.from(byKind.values());
    const missingLabels = mergedChecks.filter((c) => c.required && !c.ok).map((c) => c.label);
    const passed = missingLabels.length === 0;
    return {
      passed,
      expectedKinds: Array.from(expectedSet),
      checks: mergedChecks,
      missingLabels,
      links: Array.from(linkSet).slice(0, 12),
      landedAssets: Array.from(assetsMap.values()).slice(0, 12),
      summary: passed ? '多任务交付物均已核验落地' : `缺少或未通过交付项：${missingLabels.join('、')}`,
    };
  }, [isStreaming, message.linkedThreadId, threads]);

  const markdownComponents = useMemo(
    () =>
      createFeedbackMarkdownComponents({
        sessionId: activeSession?.id,
        threadId: message.linkedThreadId,
      }),
    [activeSession?.id, message.linkedThreadId],
  );

  const hasWarning =
    !isStreaming &&
    (Boolean(deliveryCheck && !deliveryCheck.passed) ||
      /未合入|未授权|未确认合入|未生成可验收|候选已保留/.test(message.content) ||
      message.content.includes('❌') ||
      message.content.includes('未能完成') ||
      message.content.includes('未能通过') ||
      message.content.includes('⚠️'));
  const managed = threads.some(t => t.id === message.linkedThreadId && t.runId?.startsWith('run_plan_'));
  const cleanedReport = managed ? message.content : sanitizeSupervisorReport(message.content, isStreaming);
  const { processSummary, answerBody } = useMemo(
    () =>
      isStreaming || managed
        ? { processSummary: '', answerBody: cleanedReport }
        : splitFeedbackSummaryAndBody(cleanedReport),
    [cleanedReport, isStreaming, managed],
  );
  const smoothReport = useSmoothStreamText(answerBody, isStreaming);
  const streamSplit = useMemo(
    () => splitStreamingCodeFence(smoothReport, isStreaming),
    [smoothReport, isStreaming],
  );
  const isLongReport = !isStreaming && answerBody.length > 700;
  const barColor = isStreaming ? '#38BDF8' : hasWarning ? '#F59E0B' : '#10B981';
  const terminalThreadId =
    message.linkedThreadId ||
    (ptyBuffers[SUPERVISOR_STREAM_THREAD_ID] || isStreaming
      ? SUPERVISOR_STREAM_THREAD_ID
      : undefined);

  const previewableAssets = useMemo(
    () =>
      (deliveryCheck?.landedAssets ?? []).filter(
        (a) => a.kind === 'image' || a.kind === 'html_svg',
      ),
    [deliveryCheck?.landedAssets],
  );

  const hasProcessDrawer =
    Boolean(processSummary) ||
    Boolean(deliveryCheck && !isStreaming) ||
    Boolean(message.linkedThreadId && !isStreaming) ||
    Boolean(terminalThreadId);

  return (
    <div
      data-testid={`feedback-card-${message.id}`}
      className="bg-ao-surface border border-ao-hairline rounded-xl overflow-hidden shadow-xs"
    >
      {/* 极简顶栏：只保留回复者、状态与时间，工程按钮与核验详情折叠至「过程与工具」 */}
      <div className="px-3.5 py-2 border-b border-ao-hairline/70 flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 flex-1 text-[13px]">
          <span
            className={`w-2 h-2 rounded-full shrink-0 ${isStreaming ? 'animate-pulse' : ''}`}
            style={{ backgroundColor: barColor }}
          />
          <span className="font-semibold text-ao-primary break-words">
            {message.senderName || '主控 Agent'}
          </span>
          {isStreaming ? (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded-full bg-sky-500/12 border border-sky-500/30 text-[11px] text-sky-600 dark:text-sky-300 font-medium shrink-0 whitespace-nowrap">
              <span>回复中</span>
            </span>
          ) : hasWarning ? (
            <span className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded-full bg-amber-500/12 border border-amber-500/30 text-[11px] text-amber-700 dark:text-amber-300 font-medium shrink-0 whitespace-nowrap">
              <span>需关注</span>
            </span>
          ) : null}
          <span className="text-[11.5px] text-ao-muted font-mono-tabular shrink-0 whitespace-nowrap">
            {formatTimeHms(message.timestamp)}
          </span>
        </div>
        <div className="flex items-center gap-1.5 shrink-0 ml-auto">
          {isLongReport && (
            <button
              type="button"
              onClick={() => setExpanded((v) => !v)}
              className="h-6 px-2 rounded-md bg-ao-canvas hover:bg-ao-active border border-ao-hairline text-[11.5px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 whitespace-nowrap cursor-pointer"
            >
              <span>{expanded ? '收起' : '展开全文'}</span>
              <ChevronDown
                className={`w-3 h-3 transition-transform ${expanded ? 'rotate-180' : ''}`}
              />
            </button>
          )}
          {hasProcessDrawer && (
            <button
              type="button"
              onClick={() => setShowProcess((v) => !v)}
              className="h-6 px-2 rounded-md bg-ao-canvas hover:bg-ao-active border border-ao-hairline text-[11.5px] text-ao-muted hover:text-ao-primary flex items-center gap-1 whitespace-nowrap cursor-pointer"
              title="查看执行过程、交付核验与终端入口"
            >
              <span>{showProcess ? '收起过程' : '过程与工具'}</span>
              <ChevronDown
                className={`w-3 h-3 transition-transform ${showProcess ? 'rotate-180' : ''}`}
              />
            </button>
          )}
        </div>
      </div>

      {/* 可展开的「过程与工具」抽屉（默认收起，保持主界面清爽） */}
      {showProcess && hasProcessDrawer && (
        <div className="px-3.5 py-2.5 border-b border-ao-hairline bg-ao-canvas/70 space-y-2 text-[11.5px]">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => openStageFloat('2d')}
              className="h-6 px-2 rounded bg-ao-surface hover:bg-ao-active border border-ao-hairline text-[11.5px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 whitespace-nowrap cursor-pointer"
            >
              <LayoutGrid className="w-3 h-3 text-ao-accent" />
              <span>2D 路由</span>
            </button>
            {message.linkedThreadId && !isStreaming && (
              <button
                type="button"
                data-testid="feedback-open-worktree-btn"
                onClick={() => selectThread(message.linkedThreadId!, true, true, 'receipt')}
                className="h-6 px-2 rounded bg-ao-surface hover:bg-ao-active border border-ao-hairline text-[11.5px] text-emerald-600 dark:text-emerald-400 hover:text-ao-primary flex items-center gap-1 whitespace-nowrap cursor-pointer"
              >
                <Check className="w-3 h-3" />
                <span>代码工作树</span>
              </button>
            )}
            {terminalThreadId && (
              <button
                type="button"
                data-testid="feedback-open-terminal-btn"
                onClick={() => selectThread(terminalThreadId, true, true, 'terminal')}
                className="h-6 px-2 rounded bg-ao-surface hover:bg-ao-active border border-ao-hairline text-[11.5px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 whitespace-nowrap cursor-pointer"
              >
                <Terminal className="w-3 h-3 text-ao-accent" />
                <span>实时终端</span>
              </button>
            )}
          </div>

          {deliveryCheck && !isStreaming && (
            <div
              data-testid={`delivery-check-bar-${message.id}`}
              className="flex flex-wrap items-center gap-1.5 text-[11px]"
            >
              <span
                className={`inline-flex items-center gap-1 font-medium ${
                  deliveryCheck.passed
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-amber-600 dark:text-amber-400'
                }`}
                title={deliveryCheck.summary}
              >
                {deliveryCheck.passed ? (
                  <ShieldCheck className="w-3.5 h-3.5 shrink-0" />
                ) : (
                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                )}
                <span>{deliveryCheck.passed ? '检测到交付产物' : '交付待核实'}</span>
              </span>
              {deliveryCheck.checks
                .filter((c) => c.required || c.ok)
                .map((c) => (
                  <span
                    key={c.kind}
                    title={c.detail}
                    className={`inline-flex items-center gap-1 px-1.5 py-0.2 rounded border text-[10.5px] font-mono-tabular ${
                      c.ok
                        ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-700 dark:text-emerald-300'
                        : 'bg-amber-500/12 border-amber-500/30 text-amber-700 dark:text-amber-300'
                    }`}
                  >
                    <span>{c.ok ? '✓' : '✕'}</span>
                    <span>{c.label}</span>
                    {typeof c.count === 'number' && c.count > 0 && <span>({c.count})</span>}
                  </span>
                ))}
            </div>
          )}

          {processSummary && (
            <div className="pt-1.5 border-t border-ao-hairline/70 ao-markdown text-[11.5px] text-ao-secondary">
              <ReactMarkdown remarkPlugins={[remarkGfm]}>{processSummary}</ReactMarkdown>
            </div>
          )}
        </div>
      )}

      {/* 核心回答正文区 */}
      <div
        className={`px-3.5 py-3 ao-markdown text-[13px] overflow-y-auto ${
          expanded || isStreaming ? 'max-h-none' : 'max-h-[460px]'
        }`}
      >
        {managed ? <div className="whitespace-pre-wrap break-words">{answerBody}</div> : isStreaming && !smoothReport ? (
          <div className="flex items-center gap-2 text-[12px] text-ao-muted py-1">
            <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-500" />
            <span>正在接收 Agent 实时流式响应...</span>
          </div>
        ) : (
          <>
            {(streamSplit.prose || !streamSplit.openFence) && (
              <ReactMarkdown
                remarkPlugins={[remarkGfm]}
                components={markdownComponents}
              >
                {streamSplit.prose ||
                  '工作任务已执行完毕，请在右侧工作栏查看详细代码工作树与终端信息。'}
              </ReactMarkdown>
            )}
            {streamSplit.openFence && (
              <div className="my-2 rounded-lg border border-sky-500/30 bg-sky-500/5 overflow-hidden">
                <div className="px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-[11.5px]">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 flex-1 text-ao-primary">
                    <Loader2 className="w-3.5 h-3.5 animate-spin text-sky-500 shrink-0" />
                    <span className="font-medium">
                      正在生成 {streamSplit.openFence.lang.toUpperCase()} 成品代码
                    </span>
                    <span className="text-ao-muted font-mono-tabular">
                      {streamSplit.openFence.lines} 行 · {streamSplit.openFence.code.length} 字符（完成后自动可视化预览）
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => setShowStreamingRawCode((v) => !v)}
                    className="h-6 px-2 rounded border border-ao-hairline bg-ao-surface hover:bg-ao-hover text-[11px] text-ao-secondary hover:text-ao-primary shrink-0 whitespace-nowrap ml-auto cursor-pointer"
                  >
                    {showStreamingRawCode ? '隐藏源码' : '查看源码'}
                  </button>
                </div>
                {showStreamingRawCode && (
                  <pre className="px-3 py-2 border-t border-ao-hairline text-[11px] font-mono-tabular text-ao-secondary max-h-[240px] overflow-y-auto m-0">
                    <code>{streamSplit.openFence.code}</code>
                  </pre>
                )}
              </div>
            )}
            {isStreaming && !streamSplit.openFence && (
              <span
                aria-hidden="true"
                className="inline-block w-1.5 h-3.5 ml-1 align-middle bg-sky-500 animate-pulse rounded-xs"
              />
            )}
          </>
        )}
      </div>
      {previewableAssets.length > 0 && !isStreaming && (
        <div className="px-3.5 py-2 border-t border-ao-hairline/70 bg-ao-canvas/40 flex flex-wrap items-center gap-1.5">
          {previewableAssets.map((asset) => {
            const assetUrl = buildWorkspaceAssetUrl(
              asset.path,
              activeSession?.id,
              message.linkedThreadId,
            );
            if (!assetUrl) return null;
            return (
              <a
                key={asset.path}
                href={assetUrl}
                onClick={previewAsset}
                target="_blank"
                rel="noopener noreferrer"
                title={`点击在新窗口预览工作区文件：${asset.path}`}
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border border-sky-500/30 bg-sky-500/10 text-sky-700 dark:text-sky-300 hover:bg-sky-500/20 text-[11px] font-mono-tabular"
              >
                {asset.kind === 'image' ? (
                  <ImageIcon className="w-3 h-3 shrink-0" />
                ) : (
                  <Eye className="w-3 h-3 shrink-0" />
                )}
                <span className="max-w-[160px] truncate">{asset.path}</span>
                <ExternalLink className="w-2.5 h-2.5 shrink-0 opacity-80" />
              </a>
            );
          })}
        </div>
      )}
    </div>
  );
};

/** 方案流式编排中占位卡片（默认仅显示精简状态，按需展开中间思考文本） */
const StreamingPlanCard: React.FC<{ message: ChatMessage }> = ({ message }) => {
  const selectThread = useOfficeStore((s) => s.selectThread);
  const [showThinking, setShowThinking] = useState(false);
  const smoothPlan = useSmoothStreamText(message.content, Boolean(message.streaming));

  return (
    <div className="bg-ao-surface border border-ao-hairline rounded-lg overflow-hidden shadow-sm">
      <div className="h-[2px] w-full bg-amber-500 animate-pulse" />
      <div className="px-3.5 py-2.5 flex flex-wrap items-center justify-between gap-x-2 gap-y-1.5 text-[13.5px]">
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <Loader2 className="w-4 h-4 animate-spin text-amber-500 shrink-0" />
          <span className="font-medium text-ao-primary truncate">
            {message.senderName || '皇冠主控'} · 正在思考并拆解当前任务...
          </span>
        </div>
        <div className="flex flex-wrap items-center gap-1.5 shrink-0 ml-auto">
          <button
            type="button"
            onClick={() => setShowThinking((v) => !v)}
            className="h-7 px-2.5 rounded bg-ao-canvas hover:bg-ao-active border border-ao-hairline text-[12px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 whitespace-nowrap cursor-pointer"
          >
            <span>{showThinking ? '隐藏思考过程' : '查看思考过程'}</span>
            <ChevronDown
              className={`w-3.5 h-3.5 transition-transform ${showThinking ? 'rotate-180' : ''}`}
            />
          </button>
          <button
            type="button"
            onClick={() => selectThread(SUPERVISOR_STREAM_THREAD_ID, true, true, 'terminal')}
            className="h-7 px-2.5 rounded bg-ao-canvas hover:bg-ao-active border border-ao-hairline text-[12px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 whitespace-nowrap cursor-pointer"
          >
            <Terminal className="w-3.5 h-3.5 text-ao-accent" />
            <span>实时终端</span>
          </button>
        </div>
      </div>
      {showThinking && (
        <div className="px-3.5 py-2.5 border-t border-ao-hairline ao-markdown text-[12.5px] max-h-[260px] overflow-y-auto">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{smoothPlan}</ReactMarkdown>
          <span
            aria-hidden="true"
            className="inline-block w-1.5 h-3.5 ml-1 align-middle bg-amber-500 animate-pulse rounded-xs"
          />
        </div>
      )}
    </div>
  );
};

/** 方案确认单精密卡片子组件（默认突出展示当前任务拆解，思考与方案详情按需展开） */
const PlanApprovalCard: React.FC<{
  message: ChatMessage;
  plan: PlanPayload;
}> = ({ message, plan }) => {
  const approvePlan = useOfficeStore((s) => s.approvePlan);
  const revisePlan = useOfficeStore((s) => s.revisePlan);
  const cancelPlan = useOfficeStore((s) => s.cancelPlan);

  const [reviseMode, setReviseMode] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [cardExpanded, setCardExpanded] = useState(false);
  const [selection,setSelection]=useState<DispatchSelection>();
  const choices=selection?.choices ?? [];
  const locks=Object.fromEntries(choices.flatMap(choice=>{
    const id=choice.member;
    return id ? [[choice.taskId,id]] : [];
  }));
  const [previewBudget,setPreviewBudget]=useState('');
  const overBudget=previewBudget!=='' && (!Number.isInteger(Number(previewBudget)) || Number(previewBudget)<plan.proposedTasks.length);

  const cleanedPlanMarkdown = useMemo(
    () => sanitizePlanMarkdownForDisplay(plan.planMarkdown),
    [plan.planMarkdown],
  );
  const hasDetails = cleanedPlanMarkdown.length > 0;
  const detailsVisible = plan.proposedTasks.length === 0 ? hasDetails : showDetails && hasDetails;

  const isPending = plan.status === 'PENDING';
  const topLineColor =
    plan.status === 'APPROVED'
      ? '#10B981'
      : plan.status === 'CANCELLED'
        ? '#EF4444'
        : '#F59E0B';

  const statusText =
    plan.status === 'APPROVED'
      ? '已批准'
      : plan.status === 'REVISION_REQUESTED'
        ? '已提交修订'
        : plan.status === 'CANCELLED'
          ? '已取消'
          : plan.proposedTasks.length ? '待确认' : '规划受阻';

  // 非待确认状态的方案书默认收起为单行极简胶囊，避免与下方正式回答形成双卡堆叠
  if (!isPending && !cardExpanded) {
    return (
      <div className="flex items-center justify-between gap-2 px-3 py-1.5 rounded-lg bg-ao-canvas/80 border border-ao-hairline/80 text-[12px]">
        <div className="flex items-center gap-2 min-w-0">
          <span
            className="w-1.5 h-1.5 rounded-full shrink-0"
            style={{ backgroundColor: topLineColor }}
          />
          <span className="text-ao-secondary font-medium truncate">
            {plan.planningInfo?.source === 'template' ? '本地模板方案' : plan.skillName ? `执行方案 [${plan.skillName}]` : '执行方案'}
            {plan.planningInfo && plan.planningInfo.stageCount > 1 && ` · 阶段 ${plan.planningInfo.stage}/${plan.planningInfo.stageCount}`}
          </span>
          <span style={{ color: topLineColor }} className="shrink-0 font-medium">
            · {statusText}
          </span>
          {plan.proposedTasks.length > 0 && (
            <span className="text-ao-muted font-mono-tabular shrink-0">
              ({plan.proposedTasks.length} 项任务)
            </span>
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => setCardExpanded(true)}
            className="text-[11.5px] text-ao-muted hover:text-ao-primary flex items-center gap-0.5 cursor-pointer whitespace-nowrap"
          >
            <span>展开方案</span>
            <ChevronDown className="w-3 h-3" />
          </button>
          <span className="text-[11px] text-ao-muted font-mono-tabular whitespace-nowrap">
            {formatTimeHms(message.timestamp)}
          </span>
        </div>
      </div>
    );
  }

  const handlePlanAction = async () => {
    if(overBudget) return;
    setSubmitting(true);
    try {
      if (plan.proposedTasks.length === 0) {
        await revisePlan(plan.planId, '请保留原目标和附件，重新生成可执行方案。', message.id);
        return;
      }
      await approvePlan(plan.planId, message.id, undefined, plan.revisionCount, selection);
    } finally {
      setSubmitting(false);
    }
  };

  const handleSubmitRevise = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!feedback.trim()) return;
    setSubmitting(true);
    try {
      await revisePlan(plan.planId, feedback.trim(), message.id);
      setFeedback('');
      setReviseMode(false);
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancel = async () => {
    setSubmitting(true);
    try {
      await cancelPlan(plan.planId, message.id);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div data-pending-plan={isPending || undefined} className="bg-ao-surface border border-ao-hairline rounded-lg overflow-hidden shadow-sm">
      <div className="h-[2px] w-full" style={{ backgroundColor: topLineColor }} />

      {/* 卡片顶栏：采用弹性换行布局，避免多徽章与右侧操作区在窄宽下重叠或裁切 */}
      <div className="px-3.5 py-2.5 border-b border-ao-hairline flex flex-wrap items-center justify-between gap-x-2.5 gap-y-1.5">
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 min-w-0 flex-1 text-[13.5px]">
          <span className="inline-flex items-center gap-1.5 min-w-0 max-w-full">
            <Puzzle className="w-3.5 h-3.5 text-amber-500 shrink-0" />
            <span className="text-ao-primary font-medium truncate">
              {plan.skillName ? `已挂载 [${plan.skillName}]` : '主控执行方案书'}
            </span>
          </span>
          {plan.prerequisiteSkills && plan.prerequisiteSkills.length > 0 && (
            <span
              title={`本轮前置技能：${plan.prerequisiteSkills.join('、')}`}
              className="shrink-0 inline-flex items-center gap-1 px-1.5 py-0.5 rounded bg-amber-500/12 border border-amber-500/30 text-[10.5px] text-amber-700 dark:text-amber-300 font-medium whitespace-nowrap"
            >
              <ShieldCheck className="w-3 h-3 shrink-0" />
              <span>
                前置: {plan.prerequisiteSkills[0]}
                {plan.prerequisiteSkills.length > 1
                  ? ` +${plan.prerequisiteSkills.length - 1}`
                  : ''}
              </span>
            </span>
          )}
          <span className="text-ao-muted shrink-0">·</span>
          <span style={{ color: topLineColor }} className="font-medium shrink-0 whitespace-nowrap">
            {statusText}
          </span>
          {plan.revisionCount > 0 && (
            <span className="text-[10.5px] px-1.5 py-0.2 rounded bg-ao-elevated border border-ao-hairline text-ao-secondary font-mono-tabular shrink-0 whitespace-nowrap">
              v{plan.revisionCount + 1}
            </span>
          )}
          {plan.thinkingLevel && (
            <ThinkingLevelBadge
              level={plan.thinkingLevel}
              reason={plan.thinkingReason}
              testId="plan-thinking-badge"
            />
          )}
          {plan.workerRoutePreview && (
            <RouteStageBadge
              stage={plan.workerRoutePreview.stage}
              modelId={plan.workerRoutePreview.modelId}
              reason={plan.workerRoutePreview.reason}
              fallbackTrail={plan.workerRoutePreview.fallbackTrail}
              testId="plan-worker-route-badge"
            />
          )}
        </div>
        <div className="flex items-center gap-2 shrink-0 ml-auto whitespace-nowrap">
          {!isPending && (
            <button
              type="button"
              onClick={() => setCardExpanded(false)}
              className="text-[12px] text-ao-muted hover:text-ao-primary flex items-center gap-0.5 whitespace-nowrap cursor-pointer"
            >
              <span>收起方案</span>
              <ChevronDown className="w-3.5 h-3.5 rotate-180" />
            </button>
          )}
          {hasDetails && plan.proposedTasks.length > 0 && (
            <button
              type="button"
              onClick={() => setShowDetails((v) => !v)}
              className="text-[12px] text-ao-muted hover:text-ao-primary flex items-center gap-0.5 whitespace-nowrap cursor-pointer"
            >
              <span>{showDetails ? '收起思考详情' : '查看思考与方案详情'}</span>
              <ChevronDown
                className={`w-3.5 h-3.5 transition-transform ${showDetails ? 'rotate-180' : ''}`}
              />
            </button>
          )}
          <span className="text-[12px] text-ao-muted font-mono-tabular whitespace-nowrap">
            {formatTimeHms(message.timestamp)}
          </span>
        </div>
      </div>

      {/* 拟派发子任务列表（当前任务拆解主体，默认直观展示） */}
      {plan.planningInfo && (
        <div data-testid="plan-diagnostics" className="px-3.5 py-2 text-xs text-ao-secondary break-words border-b border-ao-hairline">
          <div>
            {{ api: 'API 规划', cli: 'CLI 规划', template: '本地模板（未调用模型）', blocked: '规划受阻' }[plan.planningInfo.source]}
            {plan.planningInfo.model && ` · ${plan.planningInfo.model}`} · {plan.planningInfo.elapsedMs} ms
            {plan.planningInfo.repaired && ' · 已修复结构'} · 第 {plan.planningInfo.stage}/{plan.planningInfo.stageCount} 阶段
            {plan.previousStageSha && ` · 上阶段 ${plan.previousStageSha.slice(0, 12)}`}
          </div>
          {!!plan.remainingStages?.length && (
            <details className="mt-1">
              <summary className="cursor-pointer">后续 {plan.remainingStages.flat().length} 项将在前一阶段成功后逐阶段请求确认</summary>
              {plan.remainingStages.map((stage, index) => <div key={index}>
                第 {plan.planningInfo!.stage + index + 1} 阶段 · {stage.map(t => t.title).join('、')}
              </div>)}
            </details>
          )}
          {(plan.planningInfo.attempts.length > 0 || !!plan.planningDiagnostics?.length) && (
            <details className="mt-1">
              <summary className="cursor-pointer">规划记录与诊断</summary>
              {plan.planningInfo.attempts.map((attempt, i) => <div key={i}>
                {attempt.source.toUpperCase()} · {attempt.model} · {attempt.repair ? '结构修复' : '生成'} · {attempt.elapsedMs} ms ·
                {{ ok: '成功', invalid: '结构无效', failed: '失败', timeout: '超时' }[attempt.result]}
              </div>)}
              {plan.planningDiagnostics?.map((reason, i) => <div key={i}>{reason}</div>)}
            </details>
          )}
        </div>
      )}

      {plan.proposedTasks.length > 0 && (
        <div className="px-3.5 py-3">
          {isPending && <RoutePreview key={plan.planId+':'+plan.revisionCount} plan={plan} budget={previewBudget} setBudget={setPreviewBudget} locks={locks}/>}
          {isPending && plan.proposedTasks.length>0 && <DispatchAdvice sessionId={message.sessionId} plan={plan}
            selection={selection} onChange={setSelection} disabled={submitting}/>}
          {isPending && selection && <div role="status" className="mt-2 text-xs font-medium text-teal-700 dark:text-teal-300">
            待确认：{choices.map(c=>c.taskId+' → '+(c.action==='decline'?'不采纳，默认调度':'锁定 '+c.member)).join('；')}
            <button type="button" className="ml-2 underline" disabled={submitting} onClick={()=>setSelection(undefined)}>清空选择</button>
          </div>}
          {!isPending && plan.dispatchDecisions?.map(d=><p key={d.taskId} className="text-xs text-ao-secondary">
            {d.taskId} · 建议 {d.suggested}（一次回传 {d.first}/{d.tasks}） · {d.action==='accept'?'已采纳':d.action==='change'?'改选 '+d.member:'未采纳'}
          </p>)}
          <div className="text-[12px] text-ao-muted my-1.5 flex items-center justify-between">
            <span>当前任务拆解</span>
            <span className="font-mono-tabular">{plan.proposedTasks.length} 项</span>
          </div>
          <div className="border border-ao-hairline rounded-md divide-y divide-ao-hairline bg-ao-canvas">
            {plan.proposedTasks.map((task, index) => {
              const worker = isPending && locks[task.id] && typeof locks[task.id] === 'string' ? locks[task.id] : undefined;
              const cliTheme = getCliTheme(worker || task.agentId || task.agentName);
              return (
                <div key={task.id} className="px-3 py-2 flex items-start justify-between gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap sm:flex-nowrap items-center gap-x-2 gap-y-1 text-[13.5px]">
                      <span className="text-ao-muted font-mono-tabular text-[12px] shrink-0">
                        #{index + 1}
                      </span>
                      <span
                        className="inline-flex items-center gap-1 px-1.5 py-0.2 rounded border text-[10.5px] font-mono-tabular shrink-0 whitespace-nowrap"
                        style={{
                          color: cliTheme.brandColor,
                          backgroundColor: cliTheme.softBg,
                          borderColor: cliTheme.borderTint,
                        }}
                      >
                        <CliBrandIcon agentIdOrName={worker || task.agentId || task.agentName} size={11} />
                        <span>{worker ? '待锁定 '+worker : task.agentName || task.agentId}</span>
                      </span>
                      <span className="text-ao-primary font-medium min-w-0 flex-1 break-words">
                        {task.title}
                      </span>
                    </div>
                    {task.targetFiles.length > 0 && (
                      <div className="mt-1 flex flex-wrap gap-1 pl-6">
                        {task.targetFiles.map((file) => (
                          <span
                            key={file}
                            className="text-[10.5px] text-ao-muted font-mono-tabular px-1.5 py-0.2 rounded bg-ao-hover"
                          >
                            {file}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Markdown 方案详情与思考说明（默认收起，点击按需展开） */}
      {detailsVisible && (
        <div className="px-3.5 py-2.5 border-t border-ao-hairline ao-markdown max-h-[420px] overflow-y-auto">
          <ReactMarkdown remarkPlugins={[remarkGfm]}>{cleanedPlanMarkdown}</ReactMarkdown>
        </div>
      )}

      {/* 历史修订意见 */}
      {plan.feedbackHistory && plan.feedbackHistory.length > 0 && (
        <div className="px-3.5 pb-2.5 space-y-1">
          {plan.feedbackHistory.map((fb, idx) => (
            <div
              key={idx}
              className="text-[11.5px] text-ao-secondary bg-ao-canvas border-l-2 border-amber-500/60 px-2.5 py-1.5 rounded-r"
            >
              <span className="text-ao-muted font-mono-tabular mr-1.5">意见 #{idx + 1}:</span>
              {fb}
            </div>
          ))}
        </div>
      )}

      {/* 底部三按钮操作栏（仅待确认状态可用） */}
      {isPending && (
        <div className="px-3.5 py-2.5 bg-ao-elevated border-t border-ao-hairline">
          {reviseMode ? (
            <form onSubmit={handleSubmitRevise} className="space-y-2">
              <textarea
                value={feedback}
                onChange={(e) => setFeedback(e.target.value)}
                rows={2}
                placeholder="输入修改意见，例如：将鉴权模块拆分为独立测试线程..."
                className="w-full p-2.5 rounded-md bg-ao-surface border border-ao-strong focus:border-amber-500/60 outline-none text-[12.5px] text-ao-primary resize-none"
                autoFocus
              />
              <div className="flex items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setReviseMode(false)}
                  className="h-7 px-2.5 rounded-md border border-ao-hairline text-[11.5px] text-ao-secondary hover:text-ao-primary cursor-pointer"
                >
                  取消编辑
                </button>
                <button
                  type="submit"
                  disabled={submitting || !feedback.trim()}
                  className="h-7 px-3 rounded-md bg-amber-500/15 border border-amber-500/40 text-amber-700 dark:text-amber-300 text-[11.5px] font-medium hover:bg-amber-500/25 disabled:opacity-40 cursor-pointer"
                >
                  提交修改意见
                </button>
              </div>
            </form>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              {selection && <p className="w-full text-xs text-ao-primary">确认后生效：{choices.map(c=>c.taskId+' → '+(c.member ?? '默认调度')).join('；')}</p>}
              {overBudget && <p role="status" className="w-full text-xs text-amber-700 dark:text-amber-300">试算上限不足。请修改方案，或调整、清空上限后再确认。</p>}
              <button
                type="button"
                disabled={submitting || overBudget}
                onClick={() => void handlePlanAction()}
                className="h-7 px-3 rounded-md bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-700 dark:text-emerald-300 text-[12px] font-medium flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer"
              >
                {plan.proposedTasks.length > 0 && <Check className="w-3.5 h-3.5" />}
                <span>{plan.proposedTasks.length ? '确认方案，立即派发' : '重新规划'}</span>
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => setReviseMode(true)}
                className="h-7 px-3 rounded-md bg-ao-surface hover:bg-ao-hover border border-ao-hairline text-ao-secondary hover:text-ao-primary text-[12px] flex items-center gap-1.5 transition-colors disabled:opacity-50 cursor-pointer"
              >
                <Pencil className="w-3 h-3" />
                <span>提出修改意见</span>
              </button>
              <button
                type="button"
                disabled={submitting}
                onClick={() => void handleCancel()}
                className="h-7 px-2.5 rounded-md bg-transparent hover:bg-red-500/10 border border-transparent hover:border-red-500/30 text-ao-muted hover:text-red-600 dark:hover:text-red-300 text-[12px] flex items-center gap-1 transition-colors disabled:opacity-50 cursor-pointer"
              >
                <X className="w-3.5 h-3.5" />
                <span>取消</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
};

/**
 * 中间靠下主聊天协作区：
 * - 顶部：横向可滚动「在岗 CLI 矩阵」精致微卡片（Micro-Badges）
 * - 中部：单列居中阅读时间轴（max-w-[820px]）
 * - 底部：居中沉浸式指令发送舱（min-h-[104px] 自动增高至 240px + 快捷键胶囊底栏）
 */
export const GroupChat: React.FC = () => {
  const activeSession = useOfficeStore((s) => s.activeSession);
  const agents = useOfficeStore((s) => s.agents);
  const messages = useOfficeStore((s) => s.messages);
  const recoveryCount = useOfficeStore((s) => s.recoveries.length + s.deliveries.length + Number(!!s.recoveryError));
  const threads = useOfficeStore((s) => s.threads);
  const skills = useOfficeStore((s) => s.skills);
  const selectedThreadId = useOfficeStore((s) => s.selectedThreadId);
  const pendingMentionInsert = useOfficeStore((s) => s.pendingMentionInsert);
  const thinkingMode = useOfficeStore((s) => s.thinkingMode);

  const selectThread = useOfficeStore((s) => s.selectThread);
  const openStageFloat = useOfficeStore((s) => s.openStageFloat);
  const openSettings = useOfficeStore((s) => s.openSettings);
  const sendMessage = useOfficeStore((s) => s.sendMessage);
  const uploadAttachment = useOfficeStore((s) => s.uploadAttachment);
  const setPreviewAttachment = useOfficeStore((s) => s.setPreviewAttachment);
  const setThinkingMode = useOfficeStore((s) => s.setThinkingMode);
  const consumePendingMention = useOfficeStore((s) => s.consumePendingMention);

  const [inputText, setInputText] = useState('');
  const [sending, setSending] = useState(false);
  const [draggingOver, setDraggingOver] = useState(false);
  const [pendingAttachments, setPendingAttachments] = useState<PendingAttachmentItem[]>([]);
  const [thinkingMenuOpen, setThinkingMenuOpen] = useState(false);
  const [prerequisitesActive, setPrerequisitesActive] = useState(true);

  // @ / / Command 快捷补全浮层状态
  const [commandMenu, setCommandMenu] = useState<{
    trigger: '@' | '/';
    query: string;
    startIndex: number;
  } | null>(null);
  const [commandHighlight, setCommandHighlight] = useState(0);

  const timelineScrollRef = useRef<HTMLDivElement | null>(null);
  const timelineEndRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const thinkingDropdownRef = useRef<HTMLDivElement | null>(null);
  const dragCounterRef = useRef(0);

  // 点击外部或按 Esc 自动收起思考档位菜单
  useEffect(() => {
    if (!thinkingMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      if (
        thinkingDropdownRef.current &&
        !thinkingDropdownRef.current.contains(e.target as Node)
      ) {
        setThinkingMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setThinkingMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [thinkingMenuOpen]);

  // 根据输入文本、附件大小与显式 Skill 实时预判复杂度
  const liveComplexity = useMemo(() => {
    const skillMatch = inputText.match(/\/skill:([^\s]+)/);
    const attachmentTotalBytes = pendingAttachments.reduce((sum, item) => sum + item.size, 0);
    return assessTaskComplexity({
      text: inputText,
      attachmentCount: pendingAttachments.length,
      attachmentTotalBytes,
      skillName: skillMatch?.[1],
      mode: thinkingMode,
    });
  }, [inputText, pendingAttachments, thinkingMode]);

  const hasComposerDraft =
    inputText.trim().length > 0 || pendingAttachments.length > 0;

  // 主聊天仅保留：我与主 Agent 对话 + 工作任务汇总反馈（过滤子 Agent 接单卡片与内部返工刷屏）
  const mainChatMessages = useMemo(() => messages.filter(isVisible), [messages]);
  const sessionId = activeSession?.id;
  const history = useOfficeStore(s => s.history);
  const turnPage = useOfficeStore(s => s.turnPage);
  const [historyEnd, setHistoryEnd] = useState<string>();
  const page = useMemo(() => {
    if (!history) return historyWindow(mainChatMessages, historyEnd);
    return {
      visible: mainChatMessages, start: history.start, total: history.total,
      end: history.start + history.ids.length,
      older: history.start > 0 ? history.ids[0] : undefined, newer: history.ids.at(-1),
      pending: mainChatMessages.filter(m => m.planPayload?.status === 'PENDING').length,
    };
  }, [mainChatMessages, historyEnd, history]);
  const pageKey = history && page.end < page.total ? history.ids.at(-1) : historyEnd;
  const browsing = page.end < page.total;
  const followTail = useRef(true);
  const lastMessage = mainChatMessages.at(-1);
  const lastMsgContentLen = lastMessage?.streaming ? lastMessage.content.length : 0;

  useLayoutEffect(() => {
    setHistoryEnd(undefined);
    followTail.current = true;
  }, [sessionId]);

  useLayoutEffect(() => {
    if (historyEnd && !browsing) setHistoryEnd(undefined);
    const scroller = timelineScrollRef.current;
    if (!scroller) return;
    followTail.current = !browsing;
    scroller.scrollTop = browsing ? 0 : scroller.scrollHeight;
  }, [historyEnd, pageKey, browsing, sessionId]);

  useLayoutEffect(() => {
    const scroller = timelineScrollRef.current;
    if (!browsing && scroller && followTail.current) scroller.scrollTop = scroller.scrollHeight;
  }, [browsing, lastMessage?.id, lastMsgContentLen, recoveryCount]);

  // 监听来自全局 ⌘K 面板 / 底部栏等外部组件的文本插入事件
  useEffect(() => {
    const onInsert = (evt: Event) => {
      const detail = (evt as CustomEvent<string | { text?: string }>).detail;
      const text = typeof detail === 'string' ? detail : detail?.text;
      if (!text) return;
      setInputText((prev) => {
        const prefix = prev && !prev.endsWith(' ') ? `${prev} ` : prev;
        return `${prefix}${text}`;
      });
      requestAnimationFrame(() => textareaRef.current?.focus());
    };
    window.addEventListener('ao:insert-composer-text', onInsert);
    return () => window.removeEventListener('ao:insert-composer-text', onInsert);
  }, []);

  // 输入框随内容自动增高（82px 起步，最高 220px）
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    const nextHeight = Math.min(220, Math.max(82, el.scrollHeight));
    el.style.height = `${nextHeight}px`;
  }, [inputText]);

  useEffect(() => {
    if (!pendingMentionInsert) return;
    setInputText((prev) => {
      const prefix = prev && !prev.endsWith(' ') ? `${prev} ` : prev;
      return `${prefix}@${pendingMentionInsert} `;
    });
    consumePendingMention();
    textareaRef.current?.focus();
  }, [pendingMentionInsert, consumePendingMention]);

  useEffect(() => {
    return () => {
      pendingAttachments.forEach((item) => {
        if (item.previewObjectUrl) URL.revokeObjectURL(item.previewObjectUrl);
      });
    };
  }, []);

  const enabledSkills = useMemo(() => skills.filter((s) => s.enabled), [skills]);
  const enabledPrerequisiteSkills = useMemo(
    () => enabledSkills.filter((s) => s.isPrerequisite),
    [enabledSkills]
  );
  const readyAgents = useMemo(() => agents.filter((a) => a.installed), [agents]);

  const supervisorAgent = useMemo(() => {
    if (!activeSession) return agents.find((a) => a.isSupervisor) ?? agents[0];
    return (
      agents.find((a) => a.id === activeSession.supervisorAgentId) ??
      agents.find((a) => a.isSupervisor) ??
      agents[0]
    );
  }, [agents, activeSession]);

  // 在岗 CLI 矩阵排序：主控最前 -> 已安装优先 -> 名称排序
  const matrixAgents = useMemo(() => {
    return [...agents].sort((a, b) => {
      const aSup = Number(a.id === supervisorAgent?.id);
      const bSup = Number(b.id === supervisorAgent?.id);
      if (aSup !== bSup) return bSup - aSup;
      const aInst = Number(a.installed);
      const bInst = Number(b.installed);
      if (aInst !== bInst) return bInst - aInst;
      return a.displayName.localeCompare(b.displayName);
    });
  }, [agents, supervisorAgent?.id]);

  const commandCandidates = useMemo(() => {
    if (!commandMenu) return [];
    const q = commandMenu.query.toLowerCase();
    if (commandMenu.trigger === '@') {
      return readyAgents
        .filter(
          (a) =>
            a.name.toLowerCase().includes(q) || a.displayName.toLowerCase().includes(q),
        )
        .map((a) => ({
          id: a.id,
          agentId: a.id,
          label: a.displayName,
          subLabel: `@${a.name}`,
          insertText: `@${a.name} `,
          kind: a.kind,
        }));
    }
    return enabledSkills
      .filter(
        (sk) =>
          sk.name.toLowerCase().includes(q) ||
          sk.filename.replace(/\.md$/i, '').toLowerCase().includes(q)
      )
      .map((sk) => {
        const slug = sk.filename.replace(/\.md$/i, '');
        const scopeTag = sk.isPrerequisite
          ? sk.prerequisiteScope === 'supervisor'
            ? '[前置·主控] '
            : sk.prerequisiteScope === 'worker'
              ? '[前置·执行] '
              : '[前置] '
          : '';
        return {
          id: sk.id,
          agentId: undefined,
          label: sk.name,
          subLabel: `${scopeTag}${sk.description || 'Skill SOP'}`,
          insertText: `/skill:${slug} `,
          kind: 'skill' as const,
        };
      });
  }, [commandMenu, readyAgents, enabledSkills]);

  const detectCommandTrigger = (value: string, cursorPos: number) => {
    const beforeCursor = value.slice(0, cursorPos);
    const match = beforeCursor.match(/(?:^|\s)([@/])([^\s]*)$/);
    if (match) {
      const trigger = match[1] as '@' | '/';
      const query = match[2];
      const startIndex = beforeCursor.length - query.length - 1;
      setCommandMenu({ trigger, query, startIndex });
      setCommandHighlight(0);
    } else {
      setCommandMenu(null);
    }
  };

  const applyCommandCandidate = (insertText: string) => {
    if (!commandMenu || !textareaRef.current) return;
    const cursorPos = textareaRef.current.selectionStart ?? inputText.length;
    const before = inputText.slice(0, commandMenu.startIndex);
    const after = inputText.slice(cursorPos);
    const next = `${before}${insertText}${after}`;
    setInputText(next);
    setCommandMenu(null);
    requestAnimationFrame(() => {
      if (!textareaRef.current) return;
      const pos = before.length + insertText.length;
      textareaRef.current.focus();
      textareaRef.current.setSelectionRange(pos, pos);
    });
  };

  const handleUploadFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;

      for (const file of list) {
        const localId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const isImage = file.type.startsWith('image/');
        const previewObjectUrl = isImage ? URL.createObjectURL(file) : undefined;

        setPendingAttachments((prev) => [
          ...prev,
          {
            localId,
            fileName: file.name,
            size: file.size,
            uploading: true,
            previewObjectUrl,
          },
        ]);

        try {
          const uploaded = await uploadAttachment(file);
          setPendingAttachments((prev) =>
            prev.map((item) =>
              item.localId === localId
                ? { ...item, uploading: false, attachment: uploaded }
                : item,
            ),
          );
        } catch (err) {
          setPendingAttachments((prev) =>
            prev.map((item) =>
              item.localId === localId
                ? {
                    ...item,
                    uploading: false,
                    error: err instanceof Error ? err.message : '上传失败',
                  }
                : item,
            ),
          );
        }
      }
    },
    [uploadAttachment],
  );

  const removePendingAttachment = (localId: string) => {
    setPendingAttachments((prev) => {
      const target = prev.find((i) => i.localId === localId);
      if (target?.previewObjectUrl) URL.revokeObjectURL(target.previewObjectUrl);
      return prev.filter((i) => i.localId !== localId);
    });
  };

  const handleSend = async () => {
    const trimmed = inputText.trim();
    const readyAtts = pendingAttachments
      .filter((i) => !i.uploading && i.attachment)
      .map((i) => i.attachment!);

    if ((!trimmed && readyAtts.length === 0) || sending) return;
    if (pendingAttachments.some((i) => i.uploading)) return;

    let targetAgentId: string | undefined;
    const mentionMatch = trimmed.match(/@([\w.-]+)/);
    if (mentionMatch) {
      const token = mentionMatch[1].toLowerCase();
      const matched = agents.find(
        (a) =>
          a.name.toLowerCase() === token ||
          a.displayName.toLowerCase() === token ||
          a.id.toLowerCase() === token,
      );
      if (matched) targetAgentId = matched.id;
    }

    let skillName: string | undefined;
    const skillMatch = trimmed.match(/\/skill:([^\s]+)/);
    if (skillMatch) {
      skillName = skillMatch[1];
    }

    setSending(true);
    try {
      await sendMessage({
        content: trimmed || '请查收附件并开始分析。',
        attachmentIds: readyAtts.map((a) => a.id),
        targetAgentId,
        skillName,
        disablePrerequisites: enabledPrerequisiteSkills.length > 0 ? !prerequisitesActive : false,
      });
      if (history && browsing) void turnPage('latest');
      setHistoryEnd(undefined);
      followTail.current = true;
      timelineEndRef.current?.scrollIntoView({ block: 'end' });
      setInputText('');
      setCommandMenu(null);
      pendingAttachments.forEach((item) => {
        if (item.previewObjectUrl) URL.revokeObjectURL(item.previewObjectUrl);
      });
      setPendingAttachments([]);
    } finally {
      setSending(false);
    }
  };

  const handleTextareaKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (commandMenu && commandCandidates.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setCommandHighlight((i) => (i + 1) % commandCandidates.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setCommandHighlight((i) => (i - 1 + commandCandidates.length) % commandCandidates.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        applyCommandCandidate(commandCandidates[commandHighlight].insertText);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setCommandMenu(null);
        return;
      }
    }

    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSend();
    }
  };

  const handlePaste = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageFiles: File[] = [];
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      void handleUploadFiles(imageFiles);
    }
  };

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current += 1;
    if (e.dataTransfer.types.includes('Files')) {
      setDraggingOver(true);
    }
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current = Math.max(0, dragCounterRef.current - 1);
    if (dragCounterRef.current === 0) {
      setDraggingOver(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    dragCounterRef.current = 0;
    setDraggingOver(false);
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      void handleUploadFiles(e.dataTransfer.files);
    }
  };

  const threadMap = useMemo(() => {
    const map = new Map<string, (typeof threads)[number]>();
    threads.forEach((t) => map.set(t.id, t));
    return map;
  }, [threads]);

  const agentMap = useMemo(() => {
    const map = new Map<string, AgentInfo>();
    agents.forEach((a) => map.set(a.id, a));
    return map;
  }, [agents]);

  const runBatches = useMemo(() => groupThreadsIntoRuns(threads), [threads]);
  const latestBatch = runBatches[0] ?? null;

  const liveThreads = useMemo(
    () =>
      (latestBatch?.threads ?? []).filter((t) =>
        ['PENDING', 'DISPATCHING', 'RUNNING', 'REVIEWING', 'REWORKING'].includes(t.status),
      ),
    [latestBatch],
  );

  // 历史/旧后端兜底：如果最新轮次已全部完成且消息中未含对应的 EXECUTION_FEEDBACK，则合成一条简洁结果反馈卡
  const showSyntheticLatestFeedback = useMemo(() => {
    if (browsing || !latestBatch || latestBatch.threads.some(t => t.runId?.startsWith('run_plan_')) || latestBatch.threads.length === 0 || liveThreads.length > 0) {
      return false;
    }
    const latestThreadIds = new Set(latestBatch.threads.map((t) => t.id));
    const hasNativeFeedback = mainChatMessages.some(
      (m) =>
        m.type === 'EXECUTION_FEEDBACK' &&
        ((m.linkedThreadId && latestThreadIds.has(m.linkedThreadId)) ||
          m.timestamp >= latestBatch.startedAt),
    );
    return !hasNativeFeedback;
  }, [latestBatch, liveThreads.length, mainChatMessages, browsing]);

  /** 工具底栏点击触发 @ 点名或 / 技能补全菜单 */
  const insertTriggerChar = (trigger: '@' | '/') => {
    const el = textareaRef.current;
    const currentVal = inputText;
    const cursorPos = el ? (el.selectionStart ?? currentVal.length) : currentVal.length;
    const before = currentVal.slice(0, cursorPos);
    const after = currentVal.slice(cursorPos);
    const needsSpace = before.length > 0 && !/\s$/.test(before);
    const inserted = `${needsSpace ? ' ' : ''}${trigger}`;
    const nextVal = `${before}${inserted}${after}`;
    const nextCursor = before.length + inserted.length;
    setInputText(nextVal);
    detectCommandTrigger(nextVal, nextCursor);
    requestAnimationFrame(() => {
      if (!textareaRef.current) return;
      textareaRef.current.focus();
      textareaRef.current.setSelectionRange(nextCursor, nextCursor);
    });
  };

  /** 点击在岗 CLI 微卡片直接插入 @agentName */
  const handleInsertAgentMention = (agentName: string) => {
    setInputText((prev) => {
      const prefix = prev && !prev.endsWith(' ') ? `${prev} ` : prev;
      return `${prefix}@${agentName} `;
    });
    setCommandMenu(null);
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  };

  const isEmptyState = mainChatMessages.length === 0 && !showSyntheticLatestFeedback && !recoveryCount;

  return (
    <div
      onDragEnter={handleDragEnter}
      onDragOver={(e) => e.preventDefault()}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className="relative h-full w-full flex flex-col bg-ao-canvas overflow-hidden"
    >
      {/* 主画布中心透明暗标 Logo 水印（空状态清晰低调呈现，对话开始后自动淡隐） */}
      <div
        aria-hidden="true"
        className="pointer-events-none select-none absolute inset-0 z-0 flex flex-col items-center justify-center pb-28 transition-opacity duration-300"
      >
        <img
          src="/agentflagship-watermark.png"
          alt=""
          className={`h-auto transition-all duration-300 ${
            isEmptyState
              ? 'w-[220px] sm:w-[250px] opacity-[0.09] saturate-[0.65] dark:opacity-[0.1] dark:brightness-[2.1] dark:saturate-[0.42]'
              : 'w-[190px] sm:w-[210px] opacity-[0.035] saturate-[0.4] dark:opacity-[0.04] dark:brightness-[2.1] dark:saturate-[0.35]'
          }`}
        />
        {isEmptyState && (
          <span className="mt-3 text-[13px] font-semibold tracking-[0.28em] uppercase text-ao-primary opacity-[0.16] dark:opacity-[0.14]">
            AgentFlagship
          </span>
        )}
      </div>
      {/* 拖拽上传覆盖提示层 */}
      <AnimatePresence>
        {draggingOver && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            className="absolute inset-4 z-40 rounded-xl bg-ao-glass backdrop-blur-md border border-dashed border-ao-strong flex flex-col items-center justify-center gap-2 pointer-events-none"
          >
            <Upload className="w-6 h-6 text-ao-secondary" />
            <span className="text-[13px] text-ao-primary font-medium">
              释放以上传开发文档或 UI 截图至当前会话
            </span>
            <span className="text-[11.5px] text-ao-muted">
              CLI 主控将直接读取本机绝对路径 · API 模型自动转码注入
            </span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* 顶部「在岗 CLI 矩阵」横向微卡片条（桌面端已收敛至 LeftRail 空间导轨，仅窄屏显示以释放垂直空间） */}
      <div className="md:hidden shrink-0 w-full px-4 sm:px-6 pt-2.5 pb-2 border-b border-ao-hairline bg-ao-canvas">
        <div className="w-full max-w-[820px] mx-auto flex items-center gap-2.5">
          <div className="shrink-0 flex items-center gap-1.5 pr-1">
            <span className="text-[11px] font-medium text-ao-secondary">在岗 CLI</span>
            <span className="px-1.5 py-0.2 rounded-full bg-ao-elevated border border-ao-hairline text-[10px] font-mono-tabular text-ao-muted">
              {readyAgents.length}
            </span>
          </div>

          <div
            data-testid="on-duty-cli-matrix"
            className="flex-1 min-w-0 flex items-center gap-2 overflow-x-auto no-scrollbar py-0.5"
          >
            {matrixAgents.map((agent) => {
              const cliTheme = getCliTheme(agent.id || agent.name, agent.kind);
              const statusMeta = getAgentStatusMeta(agent.status);
              const isSupervisor = agent.id === supervisorAgent?.id;
              const isSpinning =
                agent.status === 'RUNNING' ||
                agent.status === 'PLANNING' ||
                agent.status === 'AWAITING_PLAN_APPROVAL';
              const isError = agent.status === 'REWORKING';
              const isIdleReady = agent.installed && agent.status === 'IDLE';

              return (
                <button
                  key={agent.id}
                  type="button"
                  data-testid={`cli-micro-card-${agent.id}`}
                  onClick={() => handleInsertAgentMention(agent.name)}
                  title={`点击插入 @${agent.name}（${statusMeta.label}${agent.installed ? '' : ' · 未安装'}）`}
                  className={`group shrink-0 h-8 pl-1.5 pr-2.5 rounded-lg border bg-ao-surface hover:bg-ao-elevated transition-all flex items-center gap-2 cursor-pointer ${
                    agent.installed
                      ? 'border-ao-hairline hover:border-ao-strong'
                      : 'border-ao-hairline opacity-55'
                  }`}
                >
                  {/* 品牌原生 App Icon 瓷砖底板 */}
                  <span
                    className="w-5 h-5 rounded-[5px] flex items-center justify-center shrink-0"
                    style={getCliTileStyle(cliTheme)}
                  >
                    <CliBrandIcon
                      agentIdOrName={agent.id || agent.name}
                      kind={agent.kind}
                      size={12}
                      onTile
                    />
                  </span>

                  {/* 名称 + 皇冠 */}
                  <span className="text-[11.5px] font-medium text-ao-primary whitespace-nowrap">
                    {agent.displayName}
                  </span>
                  {isSupervisor && (
                    <Crown className="w-3 h-3 text-amber-500 shrink-0" aria-label="当前主控" />
                  )}

                  {/* CLI / API 类型角标 */}
                  <span
                    className="text-[9.5px] px-1 py-0.2 rounded font-mono-tabular uppercase border leading-tight shrink-0"
                    style={{
                      color: cliTheme.brandColor,
                      backgroundColor: cliTheme.softBg,
                      borderColor: cliTheme.borderTint,
                    }}
                  >
                    {cliTheme.badgeLabel}
                  </span>

                  {/* 状态灯：运行中旋转环 / 异常红点 / 空闲绿点 / 离线灰点 */}
                  {isSpinning ? (
                    <Loader2
                      className="w-3 h-3 animate-spin shrink-0"
                      style={{ color: statusMeta.color }}
                      aria-label={statusMeta.label}
                    />
                  ) : (
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      aria-label={statusMeta.label}
                      style={{
                        backgroundColor: isError
                          ? '#EF4444'
                          : isIdleReady
                            ? '#10B981'
                            : '#71717A',
                      }}
                    />
                  )}
                </button>
              );
            })}
          </div>
        </div>
      </div>

      {/* 居中阅读时间轴区（主 Agent 对话 + 工作任务反馈） */}
      {page.total > HISTORY_PAGE_SIZE && (
        <nav aria-label="对话历史" className="relative z-10 flex flex-wrap justify-center items-center gap-x-3 gap-y-1 px-3 py-1.5 text-xs text-ao-secondary border-b border-ao-hairline">
          <button type="button" data-testid="history-older" disabled={!page.older}
            className="text-ao-accent disabled:text-ao-muted disabled:opacity-50" onClick={() => history ? void turnPage('older') : setHistoryEnd(page.older)}>较早一页</button>
          <span className="font-mono-tabular">{page.start + 1}–{page.end} / {page.total}</span>
          {browsing && <>
            <button type="button" data-testid="history-newer" className="text-ao-accent" onClick={() => history ? void turnPage('newer') : setHistoryEnd(page.newer)}>较新一页</button>
            <button type="button" data-testid="history-latest" className="text-ao-accent" onClick={() => history ? void turnPage('latest') : setHistoryEnd(undefined)}>
              回到最新（<span>{page.total - page.end} 条</span>）
            </button>
          </>}
          {page.pending > 0 && <button type="button" data-testid="history-pending"
            className="rounded bg-amber-500/10 px-2 py-1 text-amber-700 dark:text-amber-300"
            onClick={() => timelineScrollRef.current?.querySelector('[data-pending-plan]')?.scrollIntoView({ block: 'start' })}>
            待确认方案 · {page.pending}（跨页保留）
          </button>}
        </nav>
      )}
      <div ref={timelineScrollRef} className="relative z-10 flex-1 min-h-0 overflow-y-auto px-4 sm:px-6"
        onScroll={e => {
          const el = e.currentTarget;
          followTail.current = el.scrollHeight - el.scrollTop - el.clientHeight < 140;
        }}>
        <div className="w-full max-w-[840px] mx-auto h-full flex flex-col">
          {isEmptyState ? (
            <div className="flex-1 min-h-[120px]" />
          ) : (
            <div className="py-5 space-y-4">
              {page.visible.map((msg, msgIndex) => {
                // 1. 用户指令条目：右对齐主题色气泡，与左侧 Agent 回复形成清晰「一问一答」视觉分区
                if (msg.type === 'USER_TEXT') {
                  return (
                    <div
                      key={msg.id}
                      className={`flex flex-col items-end ${
                        msgIndex > 0 ? 'pt-4 border-t border-ao-hairline/50' : ''
                      }`}
                    >
                      <div className="max-w-[84%] rounded-2xl rounded-tr-sm px-4 py-2.5 bg-ao-accent/10 border border-ao-accent/25 space-y-1.5">
                        <div className="flex items-center justify-end gap-2">
                          {msg.skillUsed && (
                            <span className="text-[11px] px-1.5 py-0.2 rounded bg-ao-elevated border border-ao-hairline text-amber-700 dark:text-amber-300 font-mono-tabular">
                              /skill:{msg.skillUsed}
                            </span>
                          )}
                          <span className="text-[11px] font-semibold text-ao-accent">
                            我
                          </span>
                          <span className="text-[11px] text-ao-muted font-mono-tabular">
                            {formatTimeHms(msg.timestamp)}
                          </span>
                        </div>
                        <div className="text-[14.5px] text-ao-primary leading-[1.65] whitespace-pre-wrap break-words">
                          {renderFormattedText(msg.content)}
                        </div>

                        {msg.attachments && msg.attachments.length > 0 && (
                          <div className="pt-1 flex flex-wrap justify-end gap-1.5">
                            {msg.attachments.map((att) => (
                              <button
                                key={att.id}
                                type="button"
                                onClick={() => setPreviewAttachment(att)}
                                className="h-7 px-2.5 rounded-md bg-ao-surface hover:bg-ao-elevated border border-ao-hairline hover:border-ao-strong flex items-center gap-1.5 text-[11.5px] text-ao-secondary hover:text-ao-primary transition-colors cursor-pointer"
                              >
                                {att.kind === 'image' ? (
                                  <ImageIcon className="w-3.5 h-3.5 text-emerald-500" />
                                ) : (
                                  <FileText className="w-3.5 h-3.5 text-ao-muted" />
                                )}
                                <span className="truncate max-w-[180px]">{att.originalName}</span>
                                <span className="text-[10.5px] text-ao-muted font-mono-tabular">
                                  {formatBytes(att.size)}
                                </span>
                              </button>
                            ))}
                          </div>
                        )}
                      </div>
                    </div>
                  );
                }

                // 2. 方案确认单 / 主控规划卡片（含流式规划中状态）
                if (msg.type === 'SUPERVISOR_PLAN' && !msg.planPayload) {
                  return <StreamingPlanCard key={msg.id} message={msg} />;
                }

                if (
                  (msg.type === 'PLAN_APPROVAL_CARD' || msg.type === 'SUPERVISOR_PLAN') &&
                  msg.planPayload
                ) {
                  return <PlanApprovalCard key={JSON.stringify([msg.sessionId,msg.id,msg.planPayload.planId,msg.planPayload.revisionCount])} message={msg} plan={msg.planPayload} />;
                }

                // 3. 主 Agent 工作任务完成汇报卡片（保留完整模型回答与代码块，支持展开全文）
                if (msg.type === 'EXECUTION_FEEDBACK') {
                  return <ExecutionFeedbackCard key={msg.id} message={msg} />;
                }

                // 4. 必要全局系统事件条目
                return (
                  <div
                    key={msg.id}
                    className="flex items-baseline gap-2.5 text-[12px] text-ao-muted pl-1"
                  >
                    <span className="text-[10.5px] text-ao-muted font-mono-tabular shrink-0">
                      {formatTimeHms(msg.timestamp)}
                    </span>
                    <span className="leading-relaxed break-words">{msg.content}</span>
                  </div>
                );
              })}

              {/* 历史/旧内核最新轮次结果汇报兜底卡片（纯净自然语言，无终端黑框） */}
              {showSyntheticLatestFeedback && latestBatch && (
                <div
                  data-testid="synthetic-run-feedback-card"
                  className="bg-ao-surface border border-ao-hairline rounded-lg overflow-hidden shadow-sm"
                >
                  <div
                    className="h-[2px] w-full"
                    style={{
                      backgroundColor: latestBatch.threads.some((t) => t.status === 'FAILED')
                        ? '#F59E0B'
                        : '#10B981',
                    }}
                  />
                  <div className="px-3.5 py-2 border-b border-ao-hairline flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 text-[12px]">
                      <Crown className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                      <span className="font-semibold text-ao-primary">
                        {supervisorAgent?.displayName || '主控 Agent'} · 工作任务汇报（
                        {latestBatch.threads.filter((t) => t.status === 'DONE').length}/
                        {latestBatch.threads.length} 项完成）
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => openStageFloat('2d')}
                        className="h-6 px-2 rounded bg-ao-canvas hover:bg-ao-active border border-ao-hairline text-[11px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 cursor-pointer"
                      >
                        <LayoutGrid className="w-3 h-3 text-ao-accent" />
                        <span>2D 路由</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => openStageFloat('list')}
                        className="h-6 px-2 rounded bg-ao-canvas hover:bg-ao-active border border-ao-hairline text-[11px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 cursor-pointer"
                      >
                        <Users className="w-3 h-3 text-emerald-500" />
                        <span>完整列表</span>
                      </button>
                    </div>
                  </div>
                  <div className="px-3.5 py-2.5 space-y-2 text-[12.5px]">
                    {latestBatch.threads.map((thr) => {
                      const st = getThreadStatusMeta(thr.status);
                      const dur = thr.receipt?.durationMs
                        ? formatDuration(thr.receipt.durationMs)
                        : '--';
                      return (
                        <div
                          key={thr.id}
                          className="p-2.5 rounded-md bg-ao-canvas border border-ao-hairline flex flex-wrap items-center justify-between gap-2"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <div className="flex items-center gap-2">
                              <span
                                className="text-[11px] font-medium shrink-0"
                                style={{ color: st.color }}
                              >
                                {thr.status === 'DONE' ? '✅' : '❌'} {st.label}
                              </span>
                              <span className="font-medium text-ao-primary truncate">
                                {thr.agentName} · {thr.title}
                              </span>
                              <span className="text-[11px] text-ao-muted font-mono-tabular shrink-0">
                                ({dur})
                              </span>
                            </div>
                            {thr.receipt?.summary && (
                              <div className="text-[11.5px] text-ao-secondary">
                                {thr.receipt.summary}
                              </div>
                            )}
                          </div>
                          <div className="flex items-center gap-1.5 shrink-0 text-[11px]">
                            <button
                              type="button"
                              onClick={() => selectThread(thr.id, true, true, 'receipt')}
                              className="h-6 px-2 rounded bg-ao-surface hover:bg-ao-active border border-ao-hairline text-emerald-600 dark:text-emerald-400 cursor-pointer"
                            >
                              代码工作树
                            </button>
                            <button
                              type="button"
                              onClick={() => selectThread(thr.id, true, true, 'terminal')}
                              className="h-6 px-2 rounded bg-ao-surface hover:bg-ao-active border border-ao-hairline text-ao-secondary hover:text-ao-primary cursor-pointer"
                            >
                              终端
                            </button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
              <RecoveryPanel />
              <div ref={timelineEndRef} />
            </div>
          )}
        </div>
      </div>

      {/* 底部居中悬浮指令输入舱 */}
      <div className="relative z-10 shrink-0 w-full px-4 sm:px-6 pb-4 pt-2">
        <div className="w-full max-w-[840px] mx-auto relative space-y-2">
          {/* 实时执行中任务自然语言进度条：主聊天区不暴露终端原始命令，需要时一键展开右栏终端与工作树 */}
          {liveThreads.length > 0 && (
            <div
              data-testid="chat-live-task-bar"
              className="px-3 py-2 rounded-lg bg-ao-surface border border-ao-accent/40 shadow-sm flex flex-wrap items-center justify-between gap-2 text-[11.5px]"
            >
              <div className="flex items-center gap-2 min-w-0 flex-1">
                <Loader2 className="w-3.5 h-3.5 animate-spin text-emerald-500 shrink-0" />
                <span className="font-medium text-ao-primary truncate">
                  主控正在协同 {liveThreads.map((t) => t.agentName).join(' · ')} 推进工作任务...
                </span>
                <span className="text-ao-muted font-mono-tabular shrink-0">
                  {Math.round(
                    liveThreads.reduce((sum, t) => sum + t.progress, 0) / liveThreads.length,
                  )}
                  %
                </span>
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  data-testid="live-bar-open-2d"
                  onClick={() => openStageFloat('2d')}
                  className="h-6 px-2 rounded bg-ao-canvas hover:bg-ao-active border border-ao-hairline text-[10.5px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 cursor-pointer"
                >
                  <LayoutGrid className="w-3 h-3 text-ao-accent" />
                  <span>2D 路由</span>
                </button>
                <button
                  type="button"
                  data-testid="live-bar-open-3d"
                  onClick={() => openStageFloat('3d')}
                  className="h-6 px-2 rounded bg-ao-canvas hover:bg-ao-active border border-ao-hairline text-[10.5px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 cursor-pointer"
                >
                  <Box className="w-3 h-3 text-ao-accent" />
                  <span>3D 办公室</span>
                </button>
                <button
                  type="button"
                  data-testid="live-bar-open-terminal"
                  onClick={() => selectThread(liveThreads[0].id, true, true, 'terminal')}
                  className="h-6 px-2 rounded bg-ao-canvas hover:bg-ao-active border border-ao-hairline text-[10.5px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 cursor-pointer"
                >
                  <Terminal className="w-3 h-3 text-emerald-500" />
                  <span>右侧终端与代码树</span>
                </button>
              </div>
            </div>
          )}
          {/* @ / / Command 快捷补全浮层 */}
          <AnimatePresence>
            {commandMenu && commandCandidates.length > 0 && (
              <motion.div
                initial={{ opacity: 0, y: 6 }}
                animate={{ opacity: 1, y: 0 }}
                exit={{ opacity: 0, y: 6 }}
                transition={SPRING_CONFIG}
                className="absolute left-0 right-0 bottom-full mb-2 bg-ao-surface border border-ao-strong rounded-lg shadow-ao-card overflow-hidden z-30"
              >
                <div className="px-3 py-1.5 border-b border-ao-hairline flex items-center justify-between text-[11px] text-ao-muted">
                  <span>
                    {commandMenu.trigger === '@' ? '点名直通智能体' : '挂载 Skill 技能 SOP'}
                  </span>
                  <span className="font-mono-tabular">↑↓ / ↵</span>
                </div>
                <div className="max-h-[190px] overflow-y-auto py-1">
                  {commandCandidates.map((cand, idx) => (
                    <button
                      key={cand.id}
                      type="button"
                      onMouseEnter={() => setCommandHighlight(idx)}
                      onClick={() => applyCommandCandidate(cand.insertText)}
                      className={`w-full px-3 py-1.5 flex items-center justify-between text-left text-[12.5px] cursor-pointer ${
                        idx === commandHighlight ? 'bg-ao-active' : 'hover:bg-ao-hover'
                      }`}
                    >
                      <div className="flex items-center gap-2 min-w-0">
                        {cand.kind === 'skill' ? (
                          <Puzzle className="w-3.5 h-3.5 text-amber-500 shrink-0" />
                        ) : (
                          <CliBrandIcon
                            agentIdOrName={cand.agentId || cand.label}
                            kind={cand.kind}
                            size={13}
                            className="shrink-0"
                          />
                        )}
                        <span className="text-ao-primary font-medium truncate">{cand.label}</span>
                        <span className="text-[11px] text-ao-muted font-mono-tabular truncate">
                          {cand.subLabel}
                        </span>
                      </div>
                      <span className="text-[10px] text-ao-muted font-mono-tabular uppercase shrink-0">
                        {cand.kind}
                      </span>
                    </button>
                  ))}
                </div>
              </motion.div>
            )}
          </AnimatePresence>

          {/* 沉浸式悬浮指令输入舱 */}
          <div
            data-testid="immersive-composer"
            className="rounded-2xl bg-ao-surface border border-ao-hairline ao-composer-shell transition-all"
          >
            {/* 待发送附件胶囊条 */}
            <AnimatePresence>
              {pendingAttachments.length > 0 && (
                <motion.div
                  initial={{ opacity: 0, height: 0 }}
                  animate={{ opacity: 1, height: 'auto' }}
                  exit={{ opacity: 0, height: 0 }}
                  className="px-3.5 pt-2.5 flex flex-wrap gap-1.5"
                >
                  {pendingAttachments.map((item) => (
                    <div
                      key={item.localId}
                      className="h-7 pl-1.5 pr-1 rounded-md bg-ao-elevated border border-ao-hairline flex items-center gap-1.5 text-[11px]"
                    >
                      {item.previewObjectUrl ? (
                        <img
                          src={item.previewObjectUrl}
                          alt={item.fileName}
                          onClick={() => item.attachment && setPreviewAttachment(item.attachment)}
                          className="w-4 h-4 rounded-sm object-cover cursor-pointer"
                        />
                      ) : (
                        <FileText className="w-3.5 h-3.5 text-ao-muted" />
                      )}

                      <button
                        type="button"
                        onClick={() => item.attachment && setPreviewAttachment(item.attachment)}
                        className="text-ao-primary truncate max-w-[140px] hover:underline cursor-pointer"
                      >
                        {item.fileName}
                      </button>

                      <span className="text-[10px] text-ao-muted font-mono-tabular">
                        {item.uploading
                          ? '上传中…'
                          : item.error
                            ? '失败'
                            : formatBytes(item.size)}
                      </span>

                      <button
                        type="button"
                        aria-label={`移除附件 ${item.fileName}`}
                        onClick={() => removePendingAttachment(item.localId)}
                        className="p-0.5 text-ao-muted hover:text-ao-primary cursor-pointer"
                      >
                        <X className="w-3 h-3" />
                      </button>
                    </div>
                  ))}
                </motion.div>
              )}
            </AnimatePresence>

            {/* 宽敞多行指令输入框（min-h-[82px]，随内容自动撑高至 220px） */}
            <textarea
              ref={textareaRef}
              data-testid="composer-textarea"
              aria-label="研发指令输入框"
              value={inputText}
              onChange={(e) => {
                const val = e.target.value;
                setInputText(val);
                detectCommandTrigger(val, e.target.selectionStart ?? val.length);
              }}
              onKeyDown={handleTextareaKeyDown}
              onPaste={handlePaste}
              placeholder="输入研发指令，@点名直通 Agent，/ 选择 Skill，或直接拖入 SPEC 文档与 UI 截图..."
              className="w-full min-h-[84px] max-h-[220px] bg-transparent px-4 pt-3.5 pb-2 text-[14.5px] leading-[1.65] text-ao-primary placeholder:text-ao-muted outline-none resize-none overflow-y-auto"
            />

            {/* 轻量工具底栏：左侧无框幽灵微按钮 + 右侧紧凑高对比 发送 ⌘⏎ */}
            <div className="px-3.5 pb-2.5 pt-2 border-t border-ao-hairline flex flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1">
                {/* 隐藏文件选择器 */}
                <input
                  ref={fileInputRef}
                  type="file"
                  multiple
                  className="hidden"
                  onChange={(e) => {
                    if (e.target.files) void handleUploadFiles(e.target.files);
                    e.target.value = '';
                  }}
                />

                {/* 微按钮 1：@ 点名 */}
                <button
                  type="button"
                  data-testid="composer-pill-mention"
                  onClick={() => insertTriggerChar('@')}
                  title="插入 @ 点名直通智能体"
                  className="h-7 px-2.5 rounded-md hover:bg-ao-hover text-[12.5px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 transition-colors cursor-pointer"
                >
                  <AtSign className="w-3.5 h-3.5 text-ao-muted" />
                  <span>点名</span>
                </button>

                {/* 微按钮 2：技能 SOP */}
                <button
                  type="button"
                  data-testid="composer-pill-skill"
                  onClick={() => insertTriggerChar('/')}
                  title="选择或挂载 Skill 技能 SOP"
                  className="h-7 px-2.5 rounded-md hover:bg-ao-hover text-[12.5px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 transition-colors cursor-pointer"
                >
                  <Puzzle className="w-3.5 h-3.5 text-amber-500" />
                  <span>技能</span>
                </button>

                {/* 微按钮 2.5：前置规范快捷开关 */}
                {enabledPrerequisiteSkills.length > 0 ? (
                  <button
                    type="button"
                    data-testid="composer-pill-prerequisites"
                    onClick={() => setPrerequisitesActive((v) => !v)}
                    title={
                      prerequisitesActive
                        ? `当前已启用 ${enabledPrerequisiteSkills.length} 项前置技能（${enabledPrerequisiteSkills
                            .map((s) => s.name)
                            .join('、')}），点击可在本轮临时暂停自动注入`
                        : '前置技能已在本轮暂停注入，点击恢复自动注入'
                    }
                    className={`h-7 px-2.5 rounded-md text-[12.5px] flex items-center gap-1 transition-colors whitespace-nowrap cursor-pointer ${
                      prerequisitesActive
                        ? 'bg-amber-500/12 hover:bg-amber-500/20 text-amber-700 dark:text-amber-300'
                        : 'hover:bg-ao-hover text-ao-muted hover:text-ao-primary'
                    }`}
                  >
                    <ShieldCheck
                      className={`w-3.5 h-3.5 shrink-0 ${
                        prerequisitesActive ? 'text-amber-500' : 'text-ao-muted'
                      }`}
                    />
                    <span className="font-mono-tabular">
                      {prerequisitesActive
                        ? `前置·${enabledPrerequisiteSkills.length}`
                        : '前置·暂停'}
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    data-testid="composer-pill-prerequisites-empty"
                    onClick={() => openSettings('skills')}
                    title="暂无启用中的前置技能，点击前往技能库配置"
                    className="h-7 px-2.5 rounded-md hover:bg-ao-hover text-[12.5px] text-ao-muted hover:text-ao-primary flex items-center gap-1 transition-colors whitespace-nowrap cursor-pointer"
                  >
                    <ShieldCheck className="w-3.5 h-3.5 text-ao-muted shrink-0" />
                    <span>前置</span>
                  </button>
                )}

                {/* 微按钮 3：📎 文档/截图 */}
                <button
                  type="button"
                  data-testid="composer-pill-attachment"
                  aria-label="上传附件文档或截图"
                  onClick={() => fileInputRef.current?.click()}
                  title="上传开发文档或 UI 截图（支持 ⌘V 直接粘贴截图）"
                  className="h-7 px-2.5 rounded-md hover:bg-ao-hover text-[12.5px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 transition-colors cursor-pointer"
                >
                  <Paperclip className="w-3.5 h-3.5 text-ao-muted" />
                  <span>附件</span>
                </button>

                {/* 微按钮 4：思考强度自适应 / 手动档位选择器 */}
                <div ref={thinkingDropdownRef} className="relative flex items-center gap-1.5">
                  <button
                    type="button"
                    data-testid="composer-thinking-selector"
                    data-thinking-mode={thinkingMode}
                    onClick={() => setThinkingMenuOpen((v) => !v)}
                    title={
                      thinkingMode === 'auto'
                        ? '自适应思考调度：根据发送内容与附件复杂度自动调节模型推理强度'
                        : `已手动锁定思考档位：${getThinkingLevelMeta(thinkingMode).label}`
                    }
                    className="h-7 px-2 rounded-md hover:bg-ao-hover text-[11.5px] text-ao-secondary hover:text-ao-primary flex items-center gap-1 transition-colors whitespace-nowrap cursor-pointer"
                  >
                    {thinkingMode === 'auto' ? (
                      <Sparkles className="w-3.5 h-3.5 text-sky-500 shrink-0" />
                    ) : thinkingMode === 'high' ? (
                      <Brain className="w-3.5 h-3.5 text-purple-500 shrink-0" />
                    ) : thinkingMode === 'low' ? (
                      <Zap className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5 text-sky-500 shrink-0" />
                    )}
                    <span>
                      {thinkingMode === 'auto'
                        ? '思考: 自适应'
                        : `思考: ${getThinkingLevelMeta(thinkingMode).label}`}
                    </span>
                    <ChevronDown
                      className={`w-3 h-3 text-ao-muted transition-transform ${
                        thinkingMenuOpen ? 'rotate-180' : ''
                      }`}
                    />
                  </button>

                  {thinkingMode === 'auto' && hasComposerDraft && (
                    <ThinkingLevelBadge
                      level={liveComplexity.level}
                      prefix="自动 → "
                      reason={`复杂度评分 ${liveComplexity.score}/100 · ${liveComplexity.reasons.join('；')}`}
                      testId="composer-thinking-preview"
                    />
                  )}

                  {thinkingMenuOpen && (
                    <div
                      data-testid="composer-thinking-menu"
                      className="absolute left-0 bottom-full mb-2 z-40 w-[252px] rounded-xl bg-ao-surface border border-ao-strong shadow-ao-modal p-1.5"
                    >
                      <div className="px-2 py-1 text-[10.5px] font-medium text-ao-muted flex items-center justify-between border-b border-ao-hairline mb-1">
                        <span>思考强度与模型调度</span>
                        {thinkingMode === 'auto' && hasComposerDraft && (
                          <span className="font-mono-tabular text-ao-secondary">
                            {liveComplexity.score}分
                          </span>
                        )}
                      </div>
                      {(
                        [
                          {
                            mode: 'auto' as ThinkingMode,
                            title: '自适应调度（推荐）',
                            desc: '按需求复杂度动态匹配快速 / 均衡 / 深度推理',
                            color: '#38BDF8',
                            Icon: Sparkles,
                          },
                          {
                            mode: 'low' as ThinkingMode,
                            title: '快速响应（低推理）',
                            desc: '简短问答或单点修改，低延迟优先',
                            color: '#10B981',
                            Icon: Zap,
                          },
                          {
                            mode: 'medium' as ThinkingMode,
                            title: '均衡思考（标准）',
                            desc: '常规工程实现与缺陷修复默认策略',
                            color: '#38BDF8',
                            Icon: Sparkles,
                          },
                          {
                            mode: 'high' as ThinkingMode,
                            title: '深度思考（高强度）',
                            desc: '锁定高推理预算与更强模型进行复杂推演',
                            color: '#A855F7',
                            Icon: Brain,
                          },
                        ] as const
                      ).map((opt) => {
                        const selected = thinkingMode === opt.mode;
                        return (
                          <button
                            key={opt.mode}
                            type="button"
                            data-testid={`thinking-option-${opt.mode}`}
                            onClick={() => {
                              setThinkingMode(opt.mode);
                              setThinkingMenuOpen(false);
                            }}
                            className={`w-full px-2 py-1.5 rounded-lg text-left flex items-start justify-between gap-2 transition-colors cursor-pointer ${
                              selected ? 'bg-ao-active' : 'hover:bg-ao-hover'
                            }`}
                          >
                            <div className="flex items-start gap-2 min-w-0">
                              <opt.Icon
                                className="w-3.5 h-3.5 mt-0.5 shrink-0"
                                style={{ color: opt.color }}
                              />
                              <div className="min-w-0">
                                <div className="text-[12px] font-medium text-ao-primary leading-tight">
                                  {opt.title}
                                </div>
                                <div className="text-[10.5px] text-ao-muted leading-snug mt-0.5">
                                  {opt.desc}
                                </div>
                              </div>
                            </div>
                            {selected && (
                              <Check className="w-3.5 h-3.5 text-ao-accent shrink-0 mt-0.5" />
                            )}
                          </button>
                        );
                      })}
                      <div className="mt-1 pt-1 border-t border-ao-hairline">
                        <button
                          type="button"
                          data-testid="open-routing-settings-from-composer"
                          onClick={() => {
                            setThinkingMenuOpen(false);
                            openSettings('routing');
                          }}
                          className="w-full px-2 py-1 rounded-md text-left text-[11px] text-ao-secondary hover:text-ao-primary hover:bg-ao-hover flex items-center justify-between cursor-pointer"
                        >
                          <span>配置免费优先与手工兜底模型</span>
                          <ArrowUpRight className="w-3 h-3 text-ao-muted" />
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              </div>

              {/* 右侧：高对比度主色提交按钮 */}
              <button
                type="button"
                data-testid="composer-send-button"
                disabled={
                  sending ||
                  pendingAttachments.some((i) => i.uploading) ||
                  (!inputText.trim() && pendingAttachments.length === 0)
                }
                onClick={() => void handleSend()}
                className="h-7 px-3 rounded-lg bg-ao-btn hover:bg-ao-btn-hover text-ao-btn-text font-medium text-[12px] flex items-center gap-1.5 shadow-sm transition-colors disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
              >
                <Send className="w-3 h-3" />
                <span>发送</span>
                <span className="text-[10px] opacity-75 font-mono-tabular">⌘⏎</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
