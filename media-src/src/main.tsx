import '@lobehub/ui/theme.css';
import '@lobehub/ui/style.css';

import {
  INSERT_ALERT_COMMAND,
  INSERT_CHECK_LIST_COMMAND,
  INSERT_CODEMIRROR_COMMAND,
  INSERT_COLLAPSIBLE_COMMAND,
  INSERT_FOOTNOTE_COMMAND,
  INSERT_HEADING_COMMAND,
  INSERT_HORIZONTAL_RULE_COMMAND,
  INSERT_MATH_COMMAND,
  INSERT_ORDERED_LIST_COMMAND,
  INSERT_TABLE_COMMAND,
  INSERT_UNORDERED_LIST_COMMAND,
  ReactAlertPlugin,
  ReactBlockPlugin,
  ReactCodePlugin,
  ReactCollapsiblePlugin,
  ReactFootnotePlugin,
  ReactHRPlugin,
  ReactImagePlugin,
  ReactLinkPlugin,
  ReactListPlugin,
  ReactLiteXmlPlugin,
  ReactMathPlugin,
  ReactTablePlugin,
  ReactToolbarPlugin,
  ReactVirtualBlockPlugin,
  type IEditor,
} from '@lobehub/editor';
import { Editor, EditorProvider, useEditor } from '@lobehub/editor/react';
import { ConfigProvider, Text as LobeText, ThemeScope, setLobeTheme } from '@lobehub/ui';
import { REDO_COMMAND, SELECT_ALL_COMMAND, UNDO_COMMAND } from 'lexical';
import { JSON_SCHEMA, load as loadYaml } from 'js-yaml';
import { remark } from 'remark';
import {
  ChevronDownIcon,
  ChevronRightSquareIcon,
  ChevronUpIcon,
  CodeXmlIcon,
  Heading1Icon,
  Heading2Icon,
  Heading3Icon,
  InfoIcon,
  ListIcon,
  ListOrderedIcon,
  ListTodoIcon,
  MinusIcon,
  PanelLeftIcon,
  SearchIcon,
  SigmaIcon,
  SquareDashedBottomCodeIcon,
  SuperscriptIcon,
  Table2Icon,
  XIcon,
} from 'lucide-react';
import * as motion from 'motion/react-m';
import React, {
  Component,
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { createRoot } from 'react-dom/client';

import { collectSelectionText, installClipboardBridge, isCodeSelectionTarget } from './clipboard';
import {
  buildLeadingHtmlPrefix,
  sanitizeGitHubHtml,
  splitLeadingHtmlHeader,
} from './htmlHeader';
import InlineToolbar from './InlineToolbar';
import { enEditorLocale, getEditorLocale } from './locale';
import ReactMermaidCodemirrorPlugin, {
  EditorThemeContext,
  type EditorThemeType,
} from './MermaidCodemirrorPlugin';

import './main.css';

declare global {
  interface Window {
    acquireVsCodeApi?: () => {
      getState: () => unknown;
      postMessage: (message: unknown) => void;
      setState: (state: unknown) => void;
    };
  }
}

type ThemeType = EditorThemeType;
type TocStyle = 'rail' | 'sidebar';

interface EditorOptions {
  editorMaxWidth?: number;
  tocStyle?: TocStyle;
  useVscodeThemeColor?: boolean;
}

type HostMessage =
  | {
      command: 'update';
      content: string;
      meta?: {
        fileName: string;
        filePath: string;
        relativePath: string;
      };
      options?: EditorOptions;
      theme?: ThemeType;
      type?: 'init' | 'update';
    }
  | {
      command: 'config';
      options?: EditorOptions;
    }
  | {
      command: 'theme';
      theme: ThemeType;
    }
  | {
      command: 'perform-copy';
    }
  | {
      command: 'upload-image-result';
      requestId: string;
      ok: boolean;
      url?: string;
      error?: string;
    };

const vscode =
  window.acquireVsCodeApi?.() ?? {
    getState: () => undefined,
    postMessage: (_message: unknown) => undefined,
    setState: (_state: unknown) => undefined,
  };

const safeTemplate = (raw: string, params?: Record<string, unknown>) => {
  if (!params) return raw;
  return raw.replace(/{{\s*([\w.]+)\s*}}/g, (_match, key) => {
    const value = params[key as string];
    return value === undefined || value === null ? '' : String(value);
  });
};

// YAML frontmatter block: opening `---` on the first line, closing `---` before
// the first blank line. Inner lines must be non-blank so a document that merely
// starts with a thematic break is not mistaken for frontmatter.
const FRONTMATTER_PATTERN = /^---[^\S\n]*\r?\n(?:[ \t]*[^\s][^\n]*\r?\n)*?[ \t]*---[^\S\n]*(?:\r?\n|$)/;

interface FrontMatterSplit {
  body: string;
  frontMatter: string | null;
  frontMatterText: string;
}

const splitFrontMatter = (markdown: string): FrontMatterSplit => {
  const match = FRONTMATTER_PATTERN.exec(markdown);
  if (!match) {
    return { body: markdown, frontMatter: null, frontMatterText: '' };
  }

  const frontMatter = match[0];
  const frontMatterText = frontMatter
    .replace(/^---[^\S\n]*\r?\n/, '')
    .replace(/[ \t]*---[^\S\n]*(?:\r?\n)?$/, '');

  return { body: markdown.slice(frontMatter.length), frontMatter, frontMatterText };
};

const joinFrontMatter = (frontMatter: string | null, body: string): string =>
  frontMatter ? `${frontMatter}${body}` : body;

const buildFrontMatterBlock = (text: string): string => `---\n${text.replace(/\r?\n+$/, '')}\n---\n`;

const hasLeadingH1Heading = (markdownBody: string): boolean => /^\s*#\s+\S/.test(markdownBody);

// Convert unsupported top-level raw HTML blocks into fenced html blocks so
// Lexical never throws on root-level text fallthrough. Preserve `<details>`
// blocks because ReactCollapsiblePlugin handles them natively.
const sanitizeHtmlBlocksForParser = (markdown: string): string => {
  if (!markdown.includes('<')) return markdown;

  let tree;
  try {
    tree = remark().parse(markdown);
  } catch {
    return markdown;
  }

  const htmlNodes = (tree.children ?? []).filter(
    (node): node is typeof node & { position: { start: { offset: number }; end: { offset: number } }; value: string } => {
      if (
        node.type !== 'html' ||
        node.position?.start?.offset == null ||
        node.position?.end?.offset == null
      ) {
        return false;
      }
      const value = typeof (node as any).value === 'string' ? (node as any).value.trim() : '';
      if (/^<\/?(details|summary)(\s|>|$)/i.test(value)) {
        return false;
      }
      return true;
    },
  );
  if (htmlNodes.length === 0) return markdown;

  let result = '';
  let cursor = 0;
  for (const node of htmlNodes) {
    const start = node.position.start.offset;
    const end = node.position.end.offset;
    if (start < cursor || end > markdown.length) continue;

    result += markdown.slice(cursor, start);
    const raw = markdown.slice(start, end).replace(/\r/g, '').replace(/\n$/, '');
    const longestBacktickRun = Math.max(...[...raw.matchAll(/`+/g)].map((match) => match[0].length), 0);
    const fence = '`'.repeat(Math.max(3, longestBacktickRun + 1));
    result += `${fence}html\n${raw}\n${fence}\n`;
    cursor = end;
  }
  result += markdown.slice(cursor);
  return result;
};

interface FrontMatterParseResult {
  data: Record<string, unknown> | null;
  error: boolean;
}

const parseFrontMatterData = (text: string): FrontMatterParseResult => {
  try {
    const loaded = loadYaml(text, { schema: JSON_SCHEMA });
    if (loaded && typeof loaded === 'object' && !Array.isArray(loaded) && Object.keys(loaded).length > 0) {
      return { data: loaded as Record<string, unknown>, error: false };
    }
    return { data: null, error: false };
  } catch {
    return { data: null, error: true };
  }
};

const FrontMatterValue = ({ value }: { value: unknown }) => {
  if (value === null || value === undefined || value === '') {
    return null;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) return null;
    return (
      <ul className="editor-frontmatter-list">
        {value.map((item, index) => (
          <li key={index}>
            <FrontMatterValue value={item} />
          </li>
        ))}
      </ul>
    );
  }

  if (typeof value === 'object') {
    return <FrontMatterTable data={value as Record<string, unknown>} nested />;
  }

  return <span className="editor-frontmatter-text">{String(value)}</span>;
};

const FrontMatterTable = ({
  data,
  nested = false,
}: {
  data: Record<string, unknown>;
  nested?: boolean;
}) => (
  <table className={`editor-frontmatter-table${nested ? ' editor-frontmatter-table--nested' : ''}`}>
    <tbody>
      {Object.entries(data).map(([key, value]) => (
        <tr key={key}>
          <th scope="row">{key}</th>
          <td>
            <FrontMatterValue value={value} />
          </td>
        </tr>
      ))}
    </tbody>
  </table>
);

const fileToBase64 = (file: File) =>
  new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image file.'));
    reader.onload = () => {
      const raw = typeof reader.result === 'string' ? reader.result : '';
      const base64 = raw.includes(',') ? raw.slice(raw.indexOf(',') + 1) : raw;
      resolve(base64);
    };
    reader.readAsDataURL(file);
  });

const createRequestId = () =>
  typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;

// Crisp inline SVG Markdown badge (replaces separate light/dark PNG files and
// automatically follows currentColor in light, dark, and high-contrast themes).
const MarkdownBadgeIcon = () => (
  <svg
    aria-hidden="true"
    className="editor-doc-title-icon-svg"
    fill="none"
    viewBox="0 0 28 22"
    xmlns="http://www.w3.org/2000/svg"
  >
    <rect fill="currentColor" height="22" rx="6" width="28" />
    <path
      d="M5.5 15.5V6.5L9.5 10.75L13.5 6.5V15.5M20 6.5V15M20 15L17 12M20 15L23 12"
      stroke="var(--page-bg, #ffffff)"
      strokeLinecap="round"
      strokeLinejoin="round"
      strokeWidth="2.1"
    />
  </svg>
);

interface EditorAppProps {
  onThemeChange: (theme: ThemeType) => void;
  theme: ThemeType;
}

interface TocItem {
  depth: number;
  id: string;
  level: number;
  text: string;
}

const tocTitleId = 'toc-document-title';
const tocHeadingSelector =
  ".editor-frame [data-lexical-editor='true'] h1[data-toc-id], .editor-frame [data-lexical-editor='true'] h2[data-toc-id], .editor-frame [data-lexical-editor='true'] h3[data-toc-id], .editor-frame [data-lexical-editor='true'] h4[data-toc-id], .editor-frame [data-lexical-editor='true'] h5[data-toc-id], .editor-frame [data-lexical-editor='true'] h6[data-toc-id]";
const tocActiveSelector = `${tocHeadingSelector}, .editor-doc-title[data-toc-id]`;

const isSameToc = (a: TocItem[], b: TocItem[]) => {
  if (a.length !== b.length) return false;
  for (let index = 0; index < a.length; index += 1) {
    if (a[index].id !== b[index].id) return false;
    if (a[index].depth !== b[index].depth) return false;
    if (a[index].level !== b[index].level) return false;
    if (a[index].text !== b[index].text) return false;
  }
  return true;
};

interface SearchTextSegment {
  end: number;
  node: Text;
  start: number;
}

interface TextSearchMatch {
  range: Range;
  scopeElement: HTMLElement;
}

interface TextSearchResult {
  limitReached: boolean;
  matches: TextSearchMatch[];
}

interface SearchHighlightRegistry {
  delete: (name: string) => void;
  set: (name: string, value: unknown) => void;
}

const CODEMIRROR_SELECTOR = '.cm-container, .cm-textarea, .cm-language-select, .CodeMirror';
const EDITOR_ROOT_SELECTOR = ".editor-frame [data-lexical-editor='true']";
const SEARCH_SCOPE_SELECTOR = 'h1, h2, h3, h4, h5, h6, p, li, blockquote, td, th, pre, .cm-content, .cm-line';
const SEARCH_HIGHLIGHT_NAME = 'editor-search-match';
const SEARCH_HIGHLIGHT_ACTIVE_NAME = 'editor-search-current';
const SEARCH_MATCH_LIMIT = 1000;

const getSearchSeedFromTarget = (target: HTMLElement | null) => {
  const normalized = collectSelectionText(target).replace(/\s+/g, ' ').trim();
  if (!normalized || normalized.length > 200) {
    return undefined;
  }
  return normalized;
};

const writeClipboardText = window.acquireVsCodeApi
  ? installClipboardBridge((message) => vscode.postMessage(message))
  : (text: string) => navigator.clipboard.writeText(text);

const copySelectionToHost = (text: string) => {
  void writeClipboardText(text).catch((error) => console.error('Copy failed:', error));
};

const escapeSelectorValue = (value: string) => {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
    return CSS.escape(value);
  }
  return value.replace(/(["\\#.;?+*~':!^$\[\]()=>|/@])/g, '\\$1');
};

const createHeadingAnchorValue = (text: string) =>
  text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase()
    .replace(/[^\p{Letter}\p{Number}\s-]/gu, '')
    .replace(/\s+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

const createHeadingAnchorId = (text: string, counts: Map<string, number>) => {
  const base = createHeadingAnchorValue(text) || 'section';
  const nextCount = counts.get(base) ?? 0;
  counts.set(base, nextCount + 1);
  return nextCount === 0 ? base : `${base}-${nextCount}`;
};

const findHashTarget = (href: string) => {
  const rawHash = href.startsWith('#') ? href.slice(1) : href;
  if (!rawHash) return null;

  let decodedHash = rawHash;
  try {
    decodedHash = decodeURIComponent(rawHash);
  } catch {
    // keep raw hash
  }

  const candidates = Array.from(
    new Set([rawHash, decodedHash, createHeadingAnchorValue(rawHash), createHeadingAnchorValue(decodedHash)]),
  ).filter(Boolean);

  for (const candidate of candidates) {
    const byId = document.getElementById(candidate);
    if (byId) return byId;

    const selector = `[name="${escapeSelectorValue(candidate)}"]`;
    const byName = document.querySelector<HTMLElement>(selector);
    if (byName) return byName;
  }

  return null;
};

const getEditorRootElement = () => document.querySelector<HTMLElement>(EDITOR_ROOT_SELECTOR);

const clearSearchHighlights = () => {
  const highlightRegistry = (
    globalThis as typeof globalThis & {
      CSS?: { highlights?: SearchHighlightRegistry };
    }
  ).CSS?.highlights;

  highlightRegistry?.delete(SEARCH_HIGHLIGHT_NAME);
  highlightRegistry?.delete(SEARCH_HIGHLIGHT_ACTIVE_NAME);
};

const applySearchHighlights = (matches: TextSearchMatch[], activeIndex: number) => {
  clearSearchHighlights();

  const HighlightCtor = (window as Window & {
    Highlight?: new (...ranges: Range[]) => unknown;
  }).Highlight;
  const highlightRegistry = (
    globalThis as typeof globalThis & {
      CSS?: { highlights?: SearchHighlightRegistry };
    }
  ).CSS?.highlights;

  if (!HighlightCtor || !highlightRegistry || matches.length === 0) {
    return false;
  }

  highlightRegistry.set(
    SEARCH_HIGHLIGHT_NAME,
    new HighlightCtor(...matches.map((item) => item.range.cloneRange())),
  );

  const activeMatch = matches[activeIndex];
  if (activeMatch) {
    highlightRegistry.set(SEARCH_HIGHLIGHT_ACTIVE_NAME, new HighlightCtor(activeMatch.range.cloneRange()));
  }

  return true;
};

const getSearchScopeElement = (textNode: Text, root: HTMLElement) => {
  const parentElement = textNode.parentElement;
  if (!parentElement) return root;

  const scopedElement = parentElement.closest<HTMLElement>(SEARCH_SCOPE_SELECTOR);
  if (scopedElement && root.contains(scopedElement)) {
    return scopedElement;
  }

  let candidate = parentElement;
  while (candidate.parentElement && candidate.parentElement !== root && root.contains(candidate.parentElement)) {
    candidate = candidate.parentElement;
  }

  return candidate;
};

const findSearchSegmentIndex = (segments: SearchTextSegment[], offset: number) => {
  for (let index = 0; index < segments.length; index += 1) {
    if (offset < segments[index].end) {
      return index;
    }
  }
  return Math.max(segments.length - 1, 0);
};

const createSearchRangeFromOffsets = (
  segments: SearchTextSegment[],
  startOffset: number,
  endOffset: number,
) => {
  const startSegment = segments[findSearchSegmentIndex(segments, startOffset)];
  const endSegment = segments[findSearchSegmentIndex(segments, Math.max(startOffset, endOffset - 1))];
  const range = document.createRange();

  range.setStart(startSegment.node, startOffset - startSegment.start);
  range.setEnd(endSegment.node, endOffset - endSegment.start);

  return range;
};

const collectTextSearchResults = (root: HTMLElement, rawQuery: string): TextSearchResult => {
  const query = rawQuery.trim().toLocaleLowerCase();
  if (!query) {
    return { limitReached: false, matches: [] };
  }

  const scopes = new Map<HTMLElement, { segments: SearchTextSegment[]; text: string }>();
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) => {
      if (!(node instanceof Text)) return NodeFilter.FILTER_REJECT;
      if (!node.data) return NodeFilter.FILTER_REJECT;

      const parentElement = node.parentElement;
      if (!parentElement) return NodeFilter.FILTER_REJECT;
      if (parentElement.closest('[aria-hidden="true"]')) return NodeFilter.FILTER_REJECT;
      if (parentElement.closest('.cm-header-toolbar, .cm-language-select, .lobe-float-toolbar')) {
        return NodeFilter.FILTER_REJECT;
      }

      return NodeFilter.FILTER_ACCEPT;
    },
  });

  while (walker.nextNode()) {
    const textNode = walker.currentNode as Text;
    const scopeElement = getSearchScopeElement(textNode, root);
    const bucket = scopes.get(scopeElement) ?? { segments: [], text: '' };
    const start = bucket.text.length;

    bucket.text += textNode.data;
    bucket.segments.push({
      end: bucket.text.length,
      node: textNode,
      start,
    });
    scopes.set(scopeElement, bucket);
  }

  const matches: TextSearchMatch[] = [];
  let limitReached = false;

  for (const [scopeElement, bucket] of scopes) {
    if (!bucket.text) continue;

    const haystack = bucket.text.toLocaleLowerCase();
    let fromIndex = 0;

    while (matches.length < SEARCH_MATCH_LIMIT) {
      const matchIndex = haystack.indexOf(query, fromIndex);
      if (matchIndex === -1) break;

      matches.push({
        range: createSearchRangeFromOffsets(bucket.segments, matchIndex, matchIndex + query.length),
        scopeElement,
      });
      fromIndex = matchIndex + Math.max(1, query.length);
    }

    if (matches.length >= SEARCH_MATCH_LIMIT) {
      limitReached = true;
      break;
    }
  }

  return { limitReached, matches };
};

const revealSearchMatch = (match: TextSearchMatch, behavior: ScrollBehavior = 'smooth') => {
  const rect = match.range.getBoundingClientRect();
  const topThreshold = 88;
  const bottomThreshold = window.innerHeight - 40;

  if (rect.height > 0 && rect.top >= topThreshold && rect.bottom <= bottomThreshold) {
    return;
  }

  match.scopeElement.scrollIntoView({
    behavior,
    block: 'center',
    inline: 'nearest',
  });
};

const navigateToHash = (href: string) => {
  const target = findHashTarget(href);
  if (!target) return false;

  target.scrollIntoView({ behavior: 'smooth', block: 'start' });

  if (typeof history !== 'undefined') {
    history.replaceState(null, '', href);
  }

  return true;
};

const getRailTickWidth = (depth: number) => {
  if (depth <= 0) return 18;
  if (depth === 1) return 14;
  if (depth === 2) return 10;
  return 7;
};

const EDITOR_SURFACE_STYLE: React.CSSProperties = {
  minHeight: '100%',
  paddingBottom: 96,
};

const EditorApp = ({ theme, onThemeChange }: EditorAppProps) => {
  const editor = useEditor();

  const locale = useMemo(() => getEditorLocale(), []);
  const userLanguage = navigator.language.toLowerCase();

  const [fileName, setFileName] = useState<string>('Untitled.md');
  const [editorMaxWidth, setEditorMaxWidth] = useState<number>(780);
  const [useVscodeThemeColor, setUseVscodeThemeColor] = useState<boolean>(
    () => document.body.dataset.useVscodeThemeColor !== '0',
  );
  const [tocStyle, setTocStyle] = useState<TocStyle>('rail');
  const [docHasLeadingH1, setDocHasLeadingH1] = useState<boolean>(false);
  const [leadingHtmlSource, setLeadingHtmlSource] = useState<string | null>(null);
  const [leadingHtmlHasH1, setLeadingHtmlHasH1] = useState<boolean>(false);
  const [leadingHtmlEditMode, setLeadingHtmlEditMode] = useState<boolean>(false);
  const [frontMatterText, setFrontMatterText] = useState<string | null>(null);
  const [frontMatterRawMode, setFrontMatterRawMode] = useState(false);
  const [tocItems, setTocItems] = useState<TocItem[]>([]);
  const [tocCollapsed, setTocCollapsed] = useState<boolean>(true);
  const [railExpanded, setRailExpanded] = useState<boolean>(false);
  const [viewportWidth, setViewportWidth] = useState<number>(() => window.innerWidth);
  const [activeTocId, setActiveTocId] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [searchMatchCount, setSearchMatchCount] = useState(0);
  const [searchActiveIndex, setSearchActiveIndex] = useState(0);
  const [searchLimitReached, setSearchLimitReached] = useState(false);
  const [searchRefreshVersion, setSearchRefreshVersion] = useState(0);
  const deferredSearchQuery = useDeferredValue(searchQuery);

  const titleText = useMemo(() => {
    const name = fileName?.trim() || 'Untitled';
    const stripped = name.replace(/\.(md|markdown)$/i, '');
    return stripped || name;
  }, [fileName]);

  // Automatically hide the redundant filename banner whenever the document already
  // starts with an H1 heading (either Markdown `# Title` or GitHub HTML `<h1>`).
  const shouldShowDocumentTitle = !docHasLeadingH1 && !leadingHtmlHasH1;

  const sanitizedLeadingHtml = useMemo(
    () => (leadingHtmlSource !== null ? sanitizeGitHubHtml(leadingHtmlSource) : ''),
    [leadingHtmlSource],
  );

  const frontMatterParsed = useMemo(
    () => (frontMatterText === null ? null : parseFrontMatterData(frontMatterText)),
    [frontMatterText],
  );

  const mainScrollRef = useRef<HTMLElement | null>(null);
  const readyRef = useRef(false);
  const applyingRemoteRef = useRef(false);
  const hasUserInteractionRef = useRef(false);
  const lastSyncedMarkdownRef = useRef<string>('');
  const pendingRemoteContentRef = useRef<string | null>(null);
  const frontMatterRef = useRef<string | null>(null);
  const frontMatterTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const leadingHtmlPrefixRef = useRef<string | null>(null);
  const leadingHtmlTrailingGapRef = useRef<string>('\n\n');
  const leadingHtmlTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const editorInitializedRef = useRef(false);
  const tocRafRef = useRef<number | undefined>(undefined);
  const activeTocRafRef = useRef<number | undefined>(undefined);
  const searchRefreshRafRef = useRef<number | undefined>(undefined);
  const tocHeadingNodesRef = useRef<HTMLElement[]>([]);
  const tocHasTitleItemRef = useRef(false);
  const searchInputRef = useRef<HTMLInputElement | null>(null);
  const searchMatchesRef = useRef<TextSearchMatch[]>([]);
  const searchOpenRef = useRef(false);
  const searchQueryRef = useRef('');
  const railCloseTimerRef = useRef<number | undefined>(undefined);
  const uploadResolversRef = useRef(
    new Map<string, { reject: (reason?: unknown) => void; resolve: (value: { url: string }) => void }>(),
  );
  const normalizedSearchQuery = deferredSearchQuery.trim();

  const applyOptions = useCallback((options?: EditorOptions) => {
    if (!options) return;
    if (typeof options.editorMaxWidth === 'number') {
      setEditorMaxWidth(options.editorMaxWidth);
    }
    if (typeof options.useVscodeThemeColor === 'boolean') {
      setUseVscodeThemeColor(options.useVscodeThemeColor);
    }
    if (options.tocStyle === 'rail' || options.tocStyle === 'sidebar') {
      setTocStyle(options.tocStyle);
    }
  }, []);

  const scheduleSearchRefresh = useCallback(() => {
    if (!searchOpenRef.current || !searchQueryRef.current.trim()) {
      return;
    }

    if (searchRefreshRafRef.current !== undefined) {
      window.cancelAnimationFrame(searchRefreshRafRef.current);
    }

    searchRefreshRafRef.current = window.requestAnimationFrame(() => {
      setSearchRefreshVersion((previous) => previous + 1);
      searchRefreshRafRef.current = undefined;
    });
  }, []);

  const focusSearchInput = useCallback(() => {
    window.requestAnimationFrame(() => {
      searchInputRef.current?.focus();
      searchInputRef.current?.select();
    });
  }, []);

  const openSearch = useCallback(
    (seedQuery?: string) => {
      const nextQuery = seedQuery?.trim();
      setSearchOpen(true);
      if (nextQuery) {
        setSearchQuery(nextQuery);
      }
      focusSearchInput();
    },
    [focusSearchInput],
  );

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    clearSearchHighlights();
  }, []);

  const jumpToSearchMatch = useCallback(
    (direction: 1 | -1) => {
      setSearchActiveIndex((previous) => {
        if (searchMatchCount <= 0) return 0;
        const next = previous + direction;
        if (next < 0) return searchMatchCount - 1;
        if (next >= searchMatchCount) return 0;
        return next;
      });
    },
    [searchMatchCount],
  );

  const focusEditorWithoutScrolling = useCallback(() => {
    const scrollEl = mainScrollRef.current;
    const previousScrollTop = scrollEl?.scrollTop ?? window.scrollY;

    window.requestAnimationFrame(() => {
      const editorRoot = getEditorRootElement();

      if (editorRoot) {
        try {
          editorRoot.focus({ preventScroll: true });
        } catch {
          editorRoot.focus();
          if (scrollEl) scrollEl.scrollTop = previousScrollTop;
        }
        return;
      }

      editor.focus();
      if (scrollEl) scrollEl.scrollTop = previousScrollTop;
    });
  }, [editor]);

  const updateTocFromDom = useCallback(() => {
    const editorRoot = getEditorRootElement();
    const headingNodes = editorRoot
      ? Array.from(editorRoot.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6'))
      : [];

    const extracted = headingNodes
      .map((node) => {
        const level = Number.parseInt(node.tagName.slice(1), 10);
        const text = node.textContent?.trim() ?? '';
        return { level, node, text };
      })
      .filter((item) => Boolean(item.text));

    const firstHeading = extracted[0];
    setDocHasLeadingH1(Boolean(firstHeading && firstHeading.level === 1));

    const headingAnchorCounts = new Map<string, number>();
    const minLevel = extracted.reduce((min, item) => Math.min(min, item.level), 6);
    const activeNodes: HTMLElement[] = [];

    const nextItems: TocItem[] = extracted.map((item, index) => {
      const id = `toc-heading-${index}`;
      const anchorId = createHeadingAnchorId(item.text, headingAnchorCounts);
      item.node.dataset.tocId = id;
      item.node.id = anchorId;
      activeNodes.push(item.node);
      return {
        depth: Math.max(0, item.level - minLevel),
        id,
        level: item.level,
        text: item.text,
      };
    });

    headingNodes.forEach((node) => {
      const text = node.textContent?.trim() ?? '';
      if (text) return;
      delete node.dataset.tocId;
      node.removeAttribute('id');
    });

    tocHeadingNodesRef.current = activeNodes;

    const includeTitleInToc = nextItems.length > 0 && shouldShowDocumentTitle;
    tocHasTitleItemRef.current = includeTitleInToc;
    if (includeTitleInToc) {
      nextItems.unshift({
        depth: 0,
        id: tocTitleId,
        level: 1,
        text: titleText,
      });
    }

    setTocItems((previous) => (isSameToc(previous, nextItems) ? previous : nextItems));

    if (nextItems.length === 0) {
      setTocCollapsed(true);
      setRailExpanded(false);
      setActiveTocId(null);
    }
  }, [shouldShowDocumentTitle, titleText]);

  const updateActiveTocFromScroll = useCallback(() => {
    const nativeSelection = window.getSelection();
    const selectionAnchorNode = nativeSelection?.anchorNode ?? null;
    const selectionAnchorElement =
      selectionAnchorNode instanceof Element
        ? selectionAnchorNode
        : selectionAnchorNode?.parentElement ?? null;
    const activeHeadingBySelection = selectionAnchorElement?.closest<HTMLElement>(tocActiveSelector);
    const activeHeadingId = activeHeadingBySelection?.dataset.tocId ?? null;
    if (activeHeadingId) {
      setActiveTocId((previous) => (previous === activeHeadingId ? previous : activeHeadingId));
      return;
    }

    const headingNodes = tocHeadingNodesRef.current;
    if (headingNodes.length === 0) {
      setActiveTocId(null);
      return;
    }

    const anchorY = Math.max(56, Math.min(96, window.innerHeight * 0.12));
    const hysteresis = 6;

    let currentId = tocHasTitleItemRef.current
      ? tocTitleId
      : headingNodes[0].dataset.tocId ?? null;

    for (const node of headingNodes) {
      if (!node.isConnected) continue;
      const id = node.dataset.tocId;
      if (!id) continue;

      if (node.getBoundingClientRect().top <= anchorY + hysteresis) {
        currentId = id;
      } else {
        break;
      }
    }

    setActiveTocId((previous) => (previous === currentId ? previous : currentId));
  }, []);

  const scheduleActiveTocSync = useCallback(() => {
    if (activeTocRafRef.current !== undefined) {
      return;
    }

    activeTocRafRef.current = window.requestAnimationFrame(() => {
      activeTocRafRef.current = undefined;
      updateActiveTocFromScroll();
    });
  }, [updateActiveTocFromScroll]);

  const scheduleTocSync = useCallback(() => {
    if (tocRafRef.current !== undefined) {
      window.cancelAnimationFrame(tocRafRef.current);
    }

    tocRafRef.current = window.requestAnimationFrame(() => {
      tocRafRef.current = undefined;
      updateTocFromDom();
      scheduleActiveTocSync();
    });
  }, [scheduleActiveTocSync, updateTocFromDom]);

  useEffect(() => {
    searchOpenRef.current = searchOpen;
  }, [searchOpen]);

  useEffect(() => {
    searchQueryRef.current = searchQuery;
  }, [searchQuery]);

  useEffect(() => {
    setSearchActiveIndex(0);
  }, [normalizedSearchQuery]);

  useEffect(() => {
    if (!searchOpen || !normalizedSearchQuery) {
      searchMatchesRef.current = [];
      setSearchMatchCount(0);
      setSearchLimitReached(false);
      clearSearchHighlights();
      return;
    }

    const editorRoot = getEditorRootElement();
    if (!editorRoot) {
      searchMatchesRef.current = [];
      setSearchMatchCount(0);
      setSearchLimitReached(false);
      clearSearchHighlights();
      return;
    }

    const { limitReached, matches } = collectTextSearchResults(editorRoot, normalizedSearchQuery);
    searchMatchesRef.current = matches;
    setSearchMatchCount(matches.length);
    setSearchLimitReached(limitReached);
    setSearchActiveIndex((previous) => (matches.length === 0 ? 0 : Math.min(previous, matches.length - 1)));
  }, [normalizedSearchQuery, searchOpen, searchRefreshVersion]);

  useEffect(() => {
    if (!searchOpen || !normalizedSearchQuery) {
      clearSearchHighlights();
      return;
    }

    const matches = searchMatchesRef.current;
    if (matches.length === 0) {
      clearSearchHighlights();
      return;
    }

    applySearchHighlights(matches, searchActiveIndex);
    const activeMatch = matches[searchActiveIndex];
    if (activeMatch) {
      revealSearchMatch(activeMatch, 'smooth');
    }
  }, [normalizedSearchQuery, searchActiveIndex, searchMatchCount, searchOpen]);

  const syncTimerRef = useRef<number | undefined>(undefined);

  const patchEditorTranslation = useCallback(
    (instance: IEditor) => {
      const originalT = instance.t?.bind(instance);

      instance.t = ((key: string, params?: Record<string, unknown>) => {
        const raw = locale[key] ?? enEditorLocale[key] ?? (originalT as any)?.(key, params) ?? key;
        if (typeof raw !== 'string') return key;
        return safeTemplate(raw, params);
      }) as IEditor['t'];
    },
    [locale],
  );

  const scheduleTocSyncRef = useRef(scheduleTocSync);
  scheduleTocSyncRef.current = scheduleTocSync;
  const scheduleSearchRefreshRef = useRef(scheduleSearchRefresh);
  scheduleSearchRefreshRef.current = scheduleSearchRefresh;

  const getFullMarkdown = useCallback(() => {
    const body = String(editor.getDocument('markdown') ?? '');
    const withHtml = leadingHtmlPrefixRef.current ? `${leadingHtmlPrefixRef.current}${body}` : body;
    return joinFrontMatter(frontMatterRef.current, withHtml);
  }, [editor]);

  const setEditorMarkdown = useCallback(
    (markdown: string) => {
      const split = splitFrontMatter(markdown);
      const htmlSplit = splitLeadingHtmlHeader(split.body);
      const body = sanitizeHtmlBlocksForParser(htmlSplit.body);
      frontMatterRef.current = split.frontMatter;
      leadingHtmlPrefixRef.current = htmlSplit.rawPrefix;
      leadingHtmlTrailingGapRef.current = htmlSplit.trailingGap || '\n\n';

      const nextFrontMatterText = split.frontMatter !== null ? split.frontMatterText : null;
      const nextLeadingHtmlSource = htmlSplit.rawPrefix !== null ? htmlSplit.source : null;
      setFrontMatterText((previous) => (previous === nextFrontMatterText ? previous : nextFrontMatterText));
      setLeadingHtmlSource((previous) =>
        previous === nextLeadingHtmlSource ? previous : nextLeadingHtmlSource,
      );
      setLeadingHtmlHasH1(htmlSplit.hasH1);
      setDocHasLeadingH1(hasLeadingH1Heading(body));

      const fullReconstructed = joinFrontMatter(
        split.frontMatter,
        htmlSplit.rawPrefix ? `${htmlSplit.rawPrefix}${body}` : body,
      );

      if (!readyRef.current) {
        pendingRemoteContentRef.current = body;
        return;
      }

      const currentMarkdown = String(editor.getDocument('markdown') ?? '');
      if (currentMarkdown === body) {
        lastSyncedMarkdownRef.current = fullReconstructed;
        return;
      }

      hasUserInteractionRef.current = false;
      applyingRemoteRef.current = true;
      editor.setDocument('markdown', body, { keepId: true });
      applyingRemoteRef.current = false;

      lastSyncedMarkdownRef.current = fullReconstructed;
      scheduleTocSyncRef.current();
      scheduleSearchRefreshRef.current();
    },
    [editor],
  );

  const handleEditorInit = useCallback(
    (instance: IEditor) => {
      readyRef.current = true;
      patchEditorTranslation(instance);

      if (!editorInitializedRef.current) {
        editorInitializedRef.current = true;
        const pendingContent = pendingRemoteContentRef.current;
        if (typeof pendingContent === 'string') {
          applyingRemoteRef.current = true;
          instance.setDocument('markdown', pendingContent, { keepId: true });
          applyingRemoteRef.current = false;
        }
        const initialBody = String(instance.getDocument('markdown') ?? '');
        const withHtml = leadingHtmlPrefixRef.current
          ? `${leadingHtmlPrefixRef.current}${initialBody}`
          : initialBody;
        lastSyncedMarkdownRef.current = joinFrontMatter(frontMatterRef.current, withHtml);
      }
      pendingRemoteContentRef.current = null;

      scheduleTocSyncRef.current();
    },
    [patchEditorTranslation],
  );

  const syncToHostImmediate = useCallback(() => {
    if (syncTimerRef.current !== undefined) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = undefined;
    }

    if (applyingRemoteRef.current || !hasUserInteractionRef.current) {
      return;
    }

    const markdown = getFullMarkdown();
    if (markdown === lastSyncedMarkdownRef.current) {
      return;
    }

    lastSyncedMarkdownRef.current = markdown;

    vscode.postMessage({
      command: 'edit',
      content: markdown,
    });
  }, [getFullMarkdown]);

  const syncToHost = useCallback(() => {
    if (applyingRemoteRef.current || !hasUserInteractionRef.current) {
      return;
    }

    if (syncTimerRef.current !== undefined) {
      window.clearTimeout(syncTimerRef.current);
    }

    syncTimerRef.current = window.setTimeout(() => {
      syncTimerRef.current = undefined;
      syncToHostImmediate();
    }, 280);
  }, [syncToHostImmediate]);

  const handleSave = useCallback(() => {
    if (syncTimerRef.current !== undefined) {
      window.clearTimeout(syncTimerRef.current);
      syncTimerRef.current = undefined;
    }

    const markdown = getFullMarkdown();
    lastSyncedMarkdownRef.current = markdown;

    vscode.postMessage({
      command: 'save',
      content: markdown,
    });
  }, [getFullMarkdown]);

  const handleFrontMatterChange = useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>) => {
      const value = event.target.value;
      frontMatterRef.current = value.trim() ? buildFrontMatterBlock(value) : null;
      setFrontMatterText(value);
      hasUserInteractionRef.current = true;
      syncToHost();
    },
    [syncToHost],
  );

  useEffect(() => {
    const textarea = frontMatterTextareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${textarea.scrollHeight}px`;
  }, [frontMatterText, frontMatterRawMode]);

  const handleLeadingHtmlChange = useCallback(
    (event: React.ChangeEvent<HTMLTextAreaElement>) => {
      const value = event.target.value;
      leadingHtmlPrefixRef.current = buildLeadingHtmlPrefix(
        value,
        leadingHtmlTrailingGapRef.current,
      );
      setLeadingHtmlSource(value);
      setLeadingHtmlHasH1(/<h1[\s>]/i.test(value));
      hasUserInteractionRef.current = true;
      syncToHost();
    },
    [syncToHost],
  );

  useEffect(() => {
    const textarea = leadingHtmlTextareaRef.current;
    if (!textarea) return;
    textarea.style.height = 'auto';
    textarea.style.height = `${textarea.scrollHeight}px`;
  }, [leadingHtmlSource, leadingHtmlEditMode]);

  const handleImageUpload = useCallback(
    async (file: File): Promise<{ url: string }> => {
      const requestId = createRequestId();
      const dataBase64 = await fileToBase64(file);

      return new Promise<{ url: string }>((resolve, reject) => {
        const timeout = window.setTimeout(() => {
          uploadResolversRef.current.delete(requestId);
          reject(
            new Error(
              userLanguage.startsWith('zh') ? '图片保存超时，请重试。' : 'Image upload timed out.',
            ),
          );
        }, 30_000);

        uploadResolversRef.current.set(requestId, {
          reject: (reason) => {
            window.clearTimeout(timeout);
            reject(reason);
          },
          resolve: (value) => {
            window.clearTimeout(timeout);
            resolve(value);
          },
        });

        vscode.postMessage({
          command: 'upload-image',
          dataBase64,
          fileName: file.name,
          mimeType: file.type,
          requestId,
        });
      });
    },
    [userLanguage],
  );

  const slashItems = useMemo(() => {
    const data = [
      {
        icon: Heading1Icon,
        key: 'h1',
        label: locale['slash.h1'] || 'Heading 1',
        onSelect: (currentEditor: IEditor) => {
          currentEditor.dispatchCommand(INSERT_HEADING_COMMAND, { tag: 'h1' });
        },
      },
      {
        icon: Heading2Icon,
        key: 'h2',
        label: locale['slash.h2'] || 'Heading 2',
        onSelect: (currentEditor: IEditor) => {
          currentEditor.dispatchCommand(INSERT_HEADING_COMMAND, { tag: 'h2' });
        },
      },
      {
        icon: Heading3Icon,
        key: 'h3',
        label: locale['slash.h3'] || 'Heading 3',
        onSelect: (currentEditor: IEditor) => {
          currentEditor.dispatchCommand(INSERT_HEADING_COMMAND, { tag: 'h3' });
        },
      },
      { type: 'divider' as const },
      {
        icon: ListTodoIcon,
        key: 'tl',
        label: locale['typobar.taskList'] || 'Task List',
        onSelect: (currentEditor: IEditor) => {
          currentEditor.dispatchCommand(INSERT_CHECK_LIST_COMMAND, undefined);
        },
      },
      {
        icon: ListIcon,
        key: 'ul',
        label: locale['typobar.bulletList'] || 'Bulleted list',
        onSelect: (currentEditor: IEditor) => {
          currentEditor.dispatchCommand(INSERT_UNORDERED_LIST_COMMAND, undefined);
        },
      },
      {
        icon: ListOrderedIcon,
        key: 'ol',
        label: locale['typobar.numberList'] || 'Numbered list',
        onSelect: (currentEditor: IEditor) => {
          currentEditor.dispatchCommand(INSERT_ORDERED_LIST_COMMAND, undefined);
        },
      },
      { type: 'divider' as const },
      {
        icon: InfoIcon,
        key: 'alert',
        label: locale['slash.alert'] || 'Callout Alert',
        onSelect: (currentEditor: IEditor) => {
          currentEditor.dispatchCommand(INSERT_ALERT_COMMAND, { alertType: 'note' });
        },
      },
      {
        icon: ChevronRightSquareIcon,
        key: 'details',
        label: locale['slash.collapsible'] || 'Collapsible Section',
        onSelect: (currentEditor: IEditor) => {
          currentEditor.dispatchCommand(INSERT_COLLAPSIBLE_COMMAND, undefined);
        },
      },
      {
        icon: MinusIcon,
        key: 'hr',
        label: locale['slash.hr'] || 'Divider',
        onSelect: (currentEditor: IEditor) => {
          currentEditor.dispatchCommand(INSERT_HORIZONTAL_RULE_COMMAND, {});
        },
      },
      {
        icon: Table2Icon,
        key: 'table',
        label: locale['slash.table'] || 'Table',
        onSelect: (currentEditor: IEditor) => {
          currentEditor.dispatchCommand(INSERT_TABLE_COMMAND, { columns: '3', rows: '3' });
        },
      },
      {
        icon: SquareDashedBottomCodeIcon,
        key: 'codeblock',
        label: locale['typobar.codeblock'] || 'Code block',
        onSelect: (currentEditor: IEditor) => {
          currentEditor.dispatchCommand(INSERT_CODEMIRROR_COMMAND, undefined);
          queueMicrotask(() => currentEditor.focus());
        },
      },
      {
        icon: SigmaIcon,
        key: 'tex',
        label: locale['slash.tex'] || 'TeX Formula',
        onSelect: (currentEditor: IEditor) => {
          currentEditor.dispatchCommand(INSERT_MATH_COMMAND, { code: 'x^2 + y^2 = z^2' });
          queueMicrotask(() => currentEditor.focus());
        },
      },
      {
        icon: SuperscriptIcon,
        key: 'footnote',
        label: locale['slash.footnote'] || 'Footnote',
        onSelect: (currentEditor: IEditor) => {
          currentEditor.dispatchCommand(INSERT_FOOTNOTE_COMMAND, undefined);
        },
      },
    ];

    return data.map((item) => {
      if ('type' in item && item.type === 'divider') return item;

      const current = item as {
        icon: any;
        key: string;
        label: string;
        onSelect: (currentEditor: IEditor) => void;
      };

      return {
        ...current,
        extra: (
          <LobeText code fontSize={12} type={'secondary'}>
            {current.key}
          </LobeText>
        ),
        style: {
          minWidth: 220,
        },
      };
    }) as any;
  }, [locale]);

  const slashOption = useMemo(() => ({ items: slashItems }), [slashItems]);

  // Memoize plugins so unrelated React state updates (TOC active item, search UI,
  // viewport width) never cause @lobehub/editor to rebuild its plugin elements.
  const editorPlugins = useMemo(
    () => [
      ReactLiteXmlPlugin,
      ReactListPlugin,
      ReactCodePlugin,
      ReactMermaidCodemirrorPlugin,
      ReactHRPlugin,
      Editor.withProps(ReactImagePlugin, {
        defaultBlockImage: true,
        handleUpload: handleImageUpload,
      }),
      ReactLinkPlugin,
      ReactTablePlugin,
      ReactMathPlugin,
      ReactAlertPlugin,
      ReactCollapsiblePlugin,
      ReactFootnotePlugin,
      ReactVirtualBlockPlugin,
      Editor.withProps(ReactBlockPlugin, { anchorPadding: 0 }),
      Editor.withProps(ReactToolbarPlugin, {
        children: <InlineToolbar floating editor={editor} labels={locale} />,
      }),
    ],
    [editor, handleImageUpload, locale],
  );

  // Lightweight update listener: no full-tree traversal and no JSON.stringify on every keystroke.
  useEffect(() => {
    patchEditorTranslation(editor);

    const lexicalEditor = editor.getLexicalEditor?.();
    if (!lexicalEditor) return;

    const unregister = lexicalEditor.registerUpdateListener(({ dirtyElements, dirtyLeaves }) => {
      if (dirtyElements.size === 0 && dirtyLeaves.size === 0) return;

      syncToHost();
      scheduleTocSyncRef.current();
      scheduleSearchRefreshRef.current();
    });

    return () => unregister();
  }, [editor, patchEditorTranslation, syncToHost]);

  useEffect(() => {
    return () => {
      if (tocRafRef.current !== undefined) window.cancelAnimationFrame(tocRafRef.current);
      if (activeTocRafRef.current !== undefined) window.cancelAnimationFrame(activeTocRafRef.current);
      if (searchRefreshRafRef.current !== undefined) window.cancelAnimationFrame(searchRefreshRafRef.current);
      if (syncTimerRef.current !== undefined) window.clearTimeout(syncTimerRef.current);
      if (railCloseTimerRef.current !== undefined) window.clearTimeout(railCloseTimerRef.current);
      clearSearchHighlights();
    };
  }, []);

  useEffect(() => {
    const isEditorTarget = (target: EventTarget | null) => {
      if (!(target instanceof HTMLElement)) return false;
      return Boolean(
        target.closest('.editor-frame') ||
          target.closest('.lobe-float-toolbar') ||
          target.closest('[data-floating-ui-portal]') ||
          target.closest('[role="menu"]') ||
          target.closest('[role="dialog"]'),
      );
    };

    const markUserInteraction = (event: Event) => {
      if (!isEditorTarget(event.target)) return;
      hasUserInteractionRef.current = true;
    };

    const events: Array<keyof DocumentEventMap> = [
      'beforeinput',
      'cut',
      'drop',
      'input',
      'keydown',
      'paste',
      'pointerdown',
    ];

    events.forEach((eventName) => {
      document.addEventListener(eventName, markUserInteraction, true);
    });

    return () => {
      events.forEach((eventName) => {
        document.removeEventListener(eventName, markUserInteraction, true);
      });
    };
  }, []);

  useEffect(() => {
    const handleResize = () => {
      setViewportWidth(window.innerWidth);
      scheduleActiveTocSync();
    };

    window.addEventListener('resize', handleResize, { passive: true });
    return () => window.removeEventListener('resize', handleResize);
  }, [scheduleActiveTocSync]);

  // Single passive scroll listener on the primary scroll container + selectionchange.
  useEffect(() => {
    const scrollEl = mainScrollRef.current;
    const handleScroll = () => {
      scheduleActiveTocSync();
    };

    scrollEl?.addEventListener('scroll', handleScroll, { passive: true });
    document.addEventListener('selectionchange', handleScroll);
    scheduleActiveTocSync();

    return () => {
      scrollEl?.removeEventListener('scroll', handleScroll);
      document.removeEventListener('selectionchange', handleScroll);
    };
  }, [scheduleActiveTocSync, tocItems.length]);

  useEffect(() => {
    scheduleTocSync();
  }, [shouldShowDocumentTitle, scheduleTocSync]);

  const setEditorMarkdownRef = useRef(setEditorMarkdown);
  setEditorMarkdownRef.current = setEditorMarkdown;
  const onThemeChangeRef = useRef(onThemeChange);
  onThemeChangeRef.current = onThemeChange;
  const applyOptionsRef = useRef(applyOptions);
  applyOptionsRef.current = applyOptions;

  useEffect(() => {
    const handleMessage = (event: MessageEvent<HostMessage>) => {
      const message = event.data;
      if (!message || typeof message !== 'object' || !('command' in message)) {
        return;
      }

      if (message.command === 'theme') {
        onThemeChangeRef.current(message.theme ?? 'light');
        return;
      }

      if (message.command === 'config') {
        applyOptionsRef.current(message.options);
        return;
      }

      if (message.command === 'perform-copy') {
        const target = document.activeElement;
        if (
          isCodeSelectionTarget(target) ||
          target instanceof HTMLInputElement ||
          target instanceof HTMLTextAreaElement
        ) {
          const selectedText = collectSelectionText(target);
          if (selectedText) copySelectionToHost(selectedText);
        } else {
          document.execCommand('copy');
        }
        return;
      }

      if (message.command === 'upload-image-result') {
        const resolver = uploadResolversRef.current.get(message.requestId);
        if (!resolver) return;
        uploadResolversRef.current.delete(message.requestId);

        if (message.ok && message.url) {
          resolver.resolve({ url: message.url });
        } else {
          resolver.reject(
            new Error(
              message.error || (userLanguage.startsWith('zh') ? '图片保存失败。' : 'Image upload failed.'),
            ),
          );
        }
        return;
      }

      if (message.command === 'update') {
        if (message.theme) onThemeChangeRef.current(message.theme);
        applyOptionsRef.current(message.options);

        if (message.meta?.fileName) setFileName(message.meta.fileName);
        if (typeof message.content === 'string') {
          setEditorMarkdownRef.current(message.content);
        }
      }
    };

    window.addEventListener('message', handleMessage);
    vscode.postMessage({ command: 'ready' });

    return () => {
      window.removeEventListener('message', handleMessage);
      uploadResolversRef.current.forEach((resolver) => {
        resolver.reject(new Error(userLanguage.startsWith('zh') ? '编辑器已关闭。' : 'Editor closed.'));
      });
      uploadResolversRef.current.clear();
    };
  }, [userLanguage]);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    document.body.dataset.theme = theme;
    document.body.dataset.useVscodeThemeColor = useVscodeThemeColor ? '1' : '0';
    setLobeTheme({ appearance: theme });
  }, [theme, useVscodeThemeColor]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      const key = event.key.toLowerCase();
      const hasPrimaryModifier = event.metaKey || event.ctrlKey;
      const isInCodeMirror = Boolean(target?.closest(CODEMIRROR_SELECTOR));
      const isInEditorArea = Boolean(target?.closest(EDITOR_ROOT_SELECTOR));
      const hasSearchQuery = Boolean(searchQueryRef.current.trim());
      const canNavigateSearch = searchOpenRef.current && hasSearchQuery;

      if (hasPrimaryModifier && key === 'f') {
        event.preventDefault();
        openSearch(target?.closest('.editor-search') ? undefined : getSearchSeedFromTarget(target));
        return;
      }

      if ((hasPrimaryModifier && key === 'g') || (key === 'f3' && canNavigateSearch)) {
        if (!canNavigateSearch) return;
        event.preventDefault();
        jumpToSearchMatch(event.shiftKey ? -1 : 1);
        return;
      }

      if (key === 'escape' && searchOpenRef.current && !target?.closest('.editor-search')) {
        if (isInCodeMirror) return;
        event.preventDefault();
        closeSearch();
        return;
      }

      if (
        hasPrimaryModifier &&
        key === 'c' &&
        !event.shiftKey &&
        !event.altKey &&
        isCodeSelectionTarget(target)
      ) {
        const selectedText = collectSelectionText(target);
        if (selectedText) {
          event.preventDefault();
          event.stopImmediatePropagation();
          copySelectionToHost(selectedText);
        }
        return;
      }

      if (!hasPrimaryModifier) return;

      if (key === 's') {
        event.preventDefault();
        handleSave();
        return;
      }

      if (isInCodeMirror || !isInEditorArea) return;

      const lexicalEditor = editor.getLexicalEditor?.();
      if (!lexicalEditor) return;

      if (key === 'a') {
        event.preventDefault();
        lexicalEditor.dispatchCommand(SELECT_ALL_COMMAND, event);
        return;
      }

      const isUndo = key === 'z' && !event.shiftKey;
      const isRedo = key === 'y' || (key === 'z' && event.shiftKey);
      if (isUndo || isRedo) {
        event.preventDefault();
        lexicalEditor.dispatchCommand(isUndo ? UNDO_COMMAND : REDO_COMMAND, undefined);
      }
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [closeSearch, editor, handleSave, jumpToSearchMatch, openSearch]);

  useEffect(() => {
    const handleCopy = (event: ClipboardEvent) => {
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (!isCodeSelectionTarget(target)) return;
      const selectedText = collectSelectionText(target);
      event.preventDefault();
      event.stopImmediatePropagation();
      if (!selectedText) return;
      if (event.clipboardData) {
        event.clipboardData.setData('text/plain', selectedText);
      }
      copySelectionToHost(selectedText);
    };

    document.addEventListener('copy', handleCopy, true);
    return () => document.removeEventListener('copy', handleCopy, true);
  }, []);

  useEffect(() => {
    const nativeWindowOpen = window.open.bind(window);

    window.open = ((url?: string | URL, target?: string, features?: string) => {
      if (!url) {
        return nativeWindowOpen(url as string | URL, target, features);
      }

      const href = String(url).trim();
      if (!href || /^(about:blank|javascript:)/i.test(href)) {
        return nativeWindowOpen(url as string | URL, target, features);
      }

      vscode.postMessage({
        command: 'open-link',
        href,
      });

      return null;
    }) as typeof window.open;

    return () => {
      window.open = nativeWindowOpen;
    };
  }, []);

  useEffect(() => {
    const clickHandler = (event: MouseEvent) => {
      const target = event.target as HTMLElement | null;
      if (!target) return;

      const anchor = target.closest('a') as HTMLAnchorElement | null;
      const href = anchor?.getAttribute('href')?.trim();
      if (!href) return;

      if (href.startsWith('#') && navigateToHash(href)) {
        event.preventDefault();
        event.stopPropagation();
        event.stopImmediatePropagation?.();
        return;
      }

      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation?.();
      vscode.postMessage({
        command: 'open-link',
        href,
      });
    };

    document.addEventListener('click', clickHandler, true);
    return () => {
      document.removeEventListener('click', clickHandler, true);
    };
  }, []);

  const isMarkdownFile = useMemo(() => /\.(md|markdown)$/i.test(fileName || ''), [fileName]);
  const searchHasResults = searchMatchCount > 0;
  const searchResultLabel = useMemo(() => {
    if (!normalizedSearchQuery) {
      return locale['search.idle'] || 'Type to search';
    }

    if (searchMatchCount === 0) {
      return locale['search.noResults'] || 'No results';
    }

    const totalLabel = searchLimitReached ? `${searchMatchCount}+` : String(searchMatchCount);
    return `${Math.min(searchActiveIndex + 1, searchMatchCount)}/${totalLabel}`;
  }, [locale, normalizedSearchQuery, searchActiveIndex, searchLimitReached, searchMatchCount]);

  const handleMainClick = useCallback(
    (event: React.MouseEvent<HTMLElement>) => {
      const target = event.target as HTMLElement | null;
      if (target?.closest('.editor-doc-head')) return;
      if (target?.closest('.editor-frontmatter')) return;
      if (target?.closest('.editor-html-header')) return;
      if (target?.closest('.editor-toc')) return;
      if (target?.closest('.editor-toc-rail')) return;
      if (target?.closest('.editor-toc-toggle')) return;
      if (target?.closest('.editor-toc-hotspot')) return;
      if (target?.closest('.mermaid-preview-panel')) return;
      if (target?.closest('.mermaid-preview-canvas')) return;
      if (target?.closest('.cm-header-toolbar')) return;
      if (target?.closest('.cm-container')) return;
      if (target?.closest('.cm-language-select')) return;
      if (target?.closest('.cm-textarea')) return;
      if (target?.closest(".editor-frame [data-lexical-editor='true']")) return;
      if (window.getSelection()?.type === 'Range') return;
      editor.focus();
    },
    [editor],
  );

  const handleTocJump = useCallback((id: string) => {
    const headingElement = document.querySelector<HTMLElement>(`[data-toc-id="${id}"]`);
    if (!headingElement) return;
    setActiveTocId(id);
    headingElement.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }, []);

  const showToc = tocItems.length > 0;
  const useRailToc = showToc && tocStyle === 'rail';
  const useSidebarToc = showToc && tocStyle === 'sidebar';
  const tocDocked = useSidebarToc && viewportWidth >= editorMaxWidth + 300;
  const tocFloating = useSidebarToc && !tocDocked;
  const tocExpanded = useSidebarToc && !tocCollapsed;

  const openToc = useCallback(() => {
    setTocCollapsed(false);
  }, []);

  const closeTocForHover = useCallback(() => {
    if (!tocFloating) return;
    if (!window.matchMedia('(hover: hover)').matches) return;
    setTocCollapsed(true);
  }, [tocFloating]);

  const handleRailEnter = useCallback(() => {
    if (railCloseTimerRef.current !== undefined) {
      window.clearTimeout(railCloseTimerRef.current);
      railCloseTimerRef.current = undefined;
    }
    setRailExpanded(true);
  }, []);

  const handleRailLeave = useCallback(() => {
    if (railCloseTimerRef.current !== undefined) {
      window.clearTimeout(railCloseTimerRef.current);
    }
    railCloseTimerRef.current = window.setTimeout(() => {
      railCloseTimerRef.current = undefined;
      setRailExpanded(false);
    }, 180);
  }, []);

  useEffect(() => {
    if (!useSidebarToc) return;
    if (tocDocked) {
      setTocCollapsed(false);
    }
  }, [useSidebarToc, tocDocked]);

  const isZh = userLanguage.startsWith('zh');

  return (
    <div className="app-shell" style={{ '--editor-max-width': `${editorMaxWidth}px` } as React.CSSProperties}>
      <main
        className={`editor-main ${tocDocked && tocExpanded ? 'editor-main-has-toc' : ''}`}
        ref={mainScrollRef}
        onClick={handleMainClick}
      >
        {useSidebarToc && (
          <>
            {tocFloating && tocCollapsed && (
              <div
                aria-hidden="true"
                className="editor-toc-hotspot"
                onMouseEnter={openToc}
                onPointerDown={(event) => {
                  event.stopPropagation();
                  openToc();
                }}
              />
            )}
            <button
              aria-label={
                tocExpanded
                  ? isZh
                    ? '收起目录'
                    : 'Collapse table of contents'
                  : isZh
                    ? '展开目录'
                    : 'Expand table of contents'
              }
              className={`editor-toc-toggle ${tocFloating ? 'editor-toc-toggle--floating' : 'editor-toc-toggle--docked'}`}
              type="button"
              onClick={(event) => {
                event.stopPropagation();
                setTocCollapsed((previous) => !previous);
              }}
              onMouseEnter={tocFloating && tocCollapsed ? openToc : undefined}
            >
              <PanelLeftIcon size={16} strokeWidth={1.8} />
            </button>
          </>
        )}

        {useRailToc && (
          <aside
            aria-label={locale['toc.ariaLabel'] || 'Table of contents'}
            className={`editor-toc-rail ${railExpanded ? 'is-expanded' : ''}`}
            onClick={(event) => event.stopPropagation()}
            onMouseEnter={handleRailEnter}
            onMouseLeave={handleRailLeave}
          >
            <button
              aria-expanded={railExpanded}
              aria-label={locale['toc.expand'] || 'Expand table of contents'}
              className="editor-toc-rail-lines"
              type="button"
              onClick={() => setRailExpanded((previous) => !previous)}
            >
              {tocItems.slice(0, 32).map((item) => (
                <span
                  key={item.id}
                  className={`editor-toc-rail-line ${activeTocId === item.id ? 'is-active' : ''}`}
                  style={{ width: `${getRailTickWidth(item.depth)}px` }}
                />
              ))}
            </button>
            <div
              className={`editor-toc-rail-panel ${railExpanded ? 'is-open' : 'is-closed'}`}
              onWheel={(event) => event.stopPropagation()}
            >
              <div className="editor-toc-rail-header">{locale['toc.title'] || 'Outline'}</div>
              <nav className="editor-toc-list" role="navigation">
                {tocItems.map((item) => (
                  <button
                    key={item.id}
                    className={`editor-toc-item ${activeTocId === item.id ? 'is-active' : ''}`}
                    data-depth={item.depth}
                    data-level={item.level}
                    style={{ '--toc-depth': item.depth } as React.CSSProperties}
                    title={item.text}
                    type="button"
                    onClick={() => handleTocJump(item.id)}
                  >
                    {item.text}
                  </button>
                ))}
              </nav>
            </div>
          </aside>
        )}

        {searchOpen && (
          <div
            className="editor-search"
            role="search"
            onClick={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
          >
            <span aria-hidden="true" className="editor-search-icon">
              <SearchIcon size={15} strokeWidth={1.9} />
            </span>
            <input
              ref={searchInputRef}
              aria-label={locale['search.placeholder'] || 'Find in document'}
              className="editor-search-input"
              placeholder={locale['search.placeholder'] || 'Find in document'}
              spellCheck={false}
              type="text"
              value={searchQuery}
              onChange={(event) => {
                setSearchQuery(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  jumpToSearchMatch(event.shiftKey ? -1 : 1);
                  return;
                }

                if (event.key === 'Escape') {
                  event.preventDefault();
                  closeSearch();
                  focusEditorWithoutScrolling();
                }
              }}
            />
            <span className={`editor-search-count ${searchHasResults ? '' : 'is-empty'}`}>
              {searchResultLabel}
            </span>
            <button
              aria-label={locale['search.previous'] || 'Previous result'}
              className="editor-search-action"
              disabled={!searchHasResults}
              type="button"
              onClick={() => jumpToSearchMatch(-1)}
            >
              <ChevronUpIcon size={16} strokeWidth={1.9} />
            </button>
            <button
              aria-label={locale['search.next'] || 'Next result'}
              className="editor-search-action"
              disabled={!searchHasResults}
              type="button"
              onClick={() => jumpToSearchMatch(1)}
            >
              <ChevronDownIcon size={16} strokeWidth={1.9} />
            </button>
            <button
              aria-label={locale['search.close'] || 'Close search'}
              className="editor-search-action"
              type="button"
              onClick={() => {
                closeSearch();
                focusEditorWithoutScrolling();
              }}
            >
              <XIcon size={16} strokeWidth={1.9} />
            </button>
          </div>
        )}

        <div className="editor-layout">
          {useSidebarToc && (
            <aside
              className={`editor-toc ${tocFloating ? 'editor-toc--floating' : 'editor-toc--docked'} ${tocExpanded ? 'is-open' : 'is-closed'}`}
              onClick={(event) => event.stopPropagation()}
              onMouseLeave={tocFloating ? closeTocForHover : undefined}
              onTouchMove={(event) => event.stopPropagation()}
              onWheel={(event) => event.stopPropagation()}
            >
              <nav className="editor-toc-list" role="navigation">
                {tocItems.map((item) => (
                  <button
                    key={item.id}
                    className={`editor-toc-item ${activeTocId === item.id ? 'is-active' : ''}`}
                    data-depth={item.depth}
                    data-level={item.level}
                    style={{ '--toc-depth': item.depth } as React.CSSProperties}
                    title={item.text}
                    type="button"
                    onClick={() => handleTocJump(item.id)}
                  >
                    {item.text}
                  </button>
                ))}
              </nav>
            </aside>
          )}
          <div className="editor-content">
            <div className="editor-frame">
              {shouldShowDocumentTitle && (
                <div className="editor-doc-head">
                  <h1 className="editor-doc-title" data-toc-id={showToc ? tocTitleId : undefined}>
                    {isMarkdownFile && (
                      <span aria-hidden="true" className="editor-doc-title-icon">
                        <MarkdownBadgeIcon />
                      </span>
                    )}
                    {titleText}
                  </h1>
                </div>
              )}
              {frontMatterText !== null &&
                (() => {
                  const parseError = frontMatterParsed?.error ?? false;
                  const tableData = parseError ? null : frontMatterParsed?.data ?? null;
                  const showRaw = frontMatterRawMode || tableData === null;

                  return (
                    <div
                      className="editor-frontmatter"
                      onClick={(event) => event.stopPropagation()}
                      onPointerDown={(event) => event.stopPropagation()}
                    >
                      <div className="editor-frontmatter-head">
                        <span className={`editor-frontmatter-badge${parseError ? ' is-error' : ''}`}>YAML</span>
                        {parseError && (
                          <span className="editor-frontmatter-label editor-frontmatter-label--error">
                            {isZh ? 'YAML 解析失败，请修正格式' : 'Invalid YAML, please fix the format'}
                          </span>
                        )}
                        <button
                          aria-pressed={showRaw}
                          className="editor-frontmatter-toggle"
                          type="button"
                          onClick={() => setFrontMatterRawMode((previous) => !previous)}
                        >
                          {showRaw ? (isZh ? '预览' : 'Preview') : isZh ? '编辑' : 'Edit'}
                        </button>
                      </div>
                      {showRaw ? (
                        <textarea
                          ref={frontMatterTextareaRef}
                          aria-label="YAML frontmatter"
                          className="editor-frontmatter-code"
                          rows={1}
                          spellCheck={false}
                          value={frontMatterText}
                          onChange={handleFrontMatterChange}
                        />
                      ) : (
                        <div className="editor-frontmatter-body">
                          <FrontMatterTable data={tableData!} />
                        </div>
                      )}
                    </div>
                  );
                })()}
              {leadingHtmlSource !== null && (
                <section
                  className={`editor-html-header ${leadingHtmlEditMode ? 'is-editing' : ''}`}
                  onClick={(event) => event.stopPropagation()}
                  onPointerDown={(event) => event.stopPropagation()}
                >
                  <button
                    aria-pressed={leadingHtmlEditMode}
                    className="editor-html-header-toggle"
                    title={leadingHtmlEditMode ? (isZh ? '预览 HTML 头部' : 'Preview HTML header') : isZh ? '编辑 HTML 源码' : 'Edit HTML source'}
                    type="button"
                    onClick={() => setLeadingHtmlEditMode((previous) => !previous)}
                  >
                    <CodeXmlIcon size={13} strokeWidth={1.9} />
                    <span>{leadingHtmlEditMode ? (isZh ? '预览' : 'Preview') : 'HTML'}</span>
                  </button>
                  {leadingHtmlEditMode ? (
                    <textarea
                      ref={leadingHtmlTextareaRef}
                      aria-label="HTML header source"
                      className="editor-html-header-code"
                      rows={3}
                      spellCheck={false}
                      value={leadingHtmlSource}
                      onChange={handleLeadingHtmlChange}
                    />
                  ) : (
                    <div
                      className="editor-html-header-preview"
                      dangerouslySetInnerHTML={{ __html: sanitizedLeadingHtml }}
                    />
                  )}
                </section>
              )}
              <Editor
                autoFocus
                content={pendingRemoteContentRef.current ?? ''}
                editor={editor}
                enableHeadingAnchor
                lineEmptyPlaceholder={isZh ? '输入 / 调出命令' : 'Type / for commands'}
                plugins={editorPlugins}
                slashOption={slashOption}
                style={EDITOR_SURFACE_STYLE}
                type={'text'}
                onInit={handleEditorInit}
              />
            </div>
          </div>
        </div>
      </main>
    </div>
  );
};

interface ErrorBoundaryState {
  error: Error | null;
}

class ErrorBoundary extends Component<{ children: React.ReactNode }, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  render() {
    if (this.state.error) {
      return (
        <div style={{ color: 'var(--vscode-errorForeground, #f48771)', fontFamily: 'monospace', padding: '24px' }}>
          <strong>Editor crashed</strong>
          <pre style={{ marginTop: 8, whiteSpace: 'pre-wrap', wordBreak: 'break-word' }}>
            {this.state.error.message}
          </pre>
        </div>
      );
    }
    return this.props.children;
  }
}

const getInitialTheme = (): ThemeType =>
  document.body.dataset.theme === 'dark' || document.documentElement.dataset.theme === 'dark'
    ? 'dark'
    : 'light';

const Root = () => {
  const locale = useMemo(() => getEditorLocale(), []);
  const editorProviderConfig = useMemo(() => ({ locale }), [locale]);
  const [theme, setTheme] = useState<ThemeType>(getInitialTheme);

  const handleThemeChange = useCallback((nextTheme: ThemeType) => {
    setTheme(nextTheme);
  }, []);

  return (
    <ThemeScope appearance={theme} className="lobe-theme-root">
      <ConfigProvider enableCustomFonts={false} motion={motion as any}>
        <EditorProvider config={editorProviderConfig}>
          <EditorThemeContext.Provider value={theme}>
            <EditorApp onThemeChange={handleThemeChange} theme={theme} />
          </EditorThemeContext.Provider>
        </EditorProvider>
      </ConfigProvider>
    </ThemeScope>
  );
};

const rootNode = document.getElementById('root');
if (!rootNode) {
  throw new Error('Missing #root element');
}

createRoot(rootNode).render(
  <ErrorBoundary>
    <Root />
  </ErrorBoundary>,
);
