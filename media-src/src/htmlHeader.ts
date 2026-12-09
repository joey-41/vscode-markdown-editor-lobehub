import { remark } from 'remark';

export interface LeadingHtmlHeaderSplit {
  body: string;
  hasH1: boolean;
  // Verbatim prefix (including trailing whitespace/newlines before body) so
  // `rawPrefix + body` always reproduces the original markdown byte-for-byte.
  rawPrefix: string | null;
  // Trimmed HTML shown in the source editor textarea.
  source: string;
  // Trailing separator between the trimmed source and `body` (usually `\n\n`).
  trailingGap: string;
}

const VISIBLE_HTML_TAG_PATTERN =
  /<(p|div|h[1-6]|img|picture|center|table|a|figure|header|section|span|strong|em|br|hr)\b/i;

const COLLAPSIBLE_TAG_PATTERN = /^<\/?(details|summary)(\s|>|$)/i;

export const splitLeadingHtmlHeader = (markdownBody: string): LeadingHtmlHeaderSplit => {
  if (!markdownBody.includes('<')) {
    return { body: markdownBody, hasH1: false, rawPrefix: null, source: '', trailingGap: '' };
  }

  let tree: { children?: any[] };
  try {
    tree = remark().parse(markdownBody) as { children?: any[] };
  } catch {
    return { body: markdownBody, hasH1: false, rawPrefix: null, source: '', trailingGap: '' };
  }

  const children = tree.children ?? [];
  let htmlEndCount = 0;
  let hasVisibleTag = false;

  for (const node of children) {
    if (
      node.type !== 'html' ||
      node.position?.start?.offset == null ||
      node.position?.end?.offset == null
    ) {
      break;
    }

    const value = typeof node.value === 'string' ? node.value.trim() : '';
    if (COLLAPSIBLE_TAG_PATTERN.test(value)) {
      break;
    }

    if (VISIBLE_HTML_TAG_PATTERN.test(value)) {
      hasVisibleTag = true;
    }
    htmlEndCount += 1;
  }

  if (htmlEndCount === 0 || !hasVisibleTag) {
    return { body: markdownBody, hasH1: false, rawPrefix: null, source: '', trailingGap: '' };
  }

  const lastHtmlNode = children[htmlEndCount - 1];
  const nextNode = children[htmlEndCount];
  const cutOffset =
    nextNode?.position?.start?.offset != null
      ? nextNode.position.start.offset
      : markdownBody.length;

  const rawPrefix = markdownBody.slice(0, cutOffset);
  const rawHtmlOnly = markdownBody.slice(0, lastHtmlNode.position.end.offset);
  const source = rawHtmlOnly.trimEnd();
  const trailingGap = rawPrefix.slice(source.length) || '\n\n';
  const body = markdownBody.slice(cutOffset);

  return {
    body,
    hasH1: /<h1[\s>]/i.test(source),
    rawPrefix,
    source,
    trailingGap,
  };
};

export const buildLeadingHtmlPrefix = (source: string, trailingGap = '\n\n'): string | null => {
  const trimmed = source.replace(/\r\n/g, '\n').trimEnd();
  if (!trimmed.trim()) return null;
  const gap = trailingGap || '\n\n';
  return `${trimmed}${gap}`;
};

const ALLOWED_TAGS = new Set([
  'a',
  'abbr',
  'b',
  'blockquote',
  'br',
  'center',
  'code',
  'dd',
  'del',
  'details',
  'div',
  'dl',
  'dt',
  'em',
  'figcaption',
  'figure',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'i',
  'img',
  'ins',
  'kbd',
  'li',
  'mark',
  'ol',
  'p',
  'picture',
  'pre',
  'q',
  's',
  'samp',
  'section',
  'small',
  'source',
  'span',
  'strong',
  'sub',
  'summary',
  'sup',
  'table',
  'tbody',
  'td',
  'tfoot',
  'th',
  'thead',
  'tr',
  'u',
  'ul',
]);

const DROP_SUBTREE_TAGS = new Set([
  'base',
  'button',
  'embed',
  'form',
  'iframe',
  'input',
  'link',
  'math',
  'meta',
  'noscript',
  'object',
  'script',
  'select',
  'style',
  'svg',
  'template',
  'textarea',
]);

const GLOBAL_ALLOWED_ATTRS = new Set(['align', 'dir', 'title']);

const TAG_ALLOWED_ATTRS: Record<string, Set<string>> = {
  a: new Set(['href', 'rel', 'target']),
  details: new Set(['open']),
  img: new Set(['alt', 'decoding', 'height', 'loading', 'src', 'srcset', 'width']),
  source: new Set(['media', 'srcset', 'type']),
  td: new Set(['colspan', 'rowspan']),
  th: new Set(['colspan', 'rowspan', 'scope']),
};

const isSafeHref = (value: string): boolean => {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('#') || trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return true;
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed);
  if (!hasScheme) return true;
  return /^(https?|mailto|tel):/i.test(trimmed);
};

const isSafeMediaUrl = (value: string): boolean => {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith('/') || trimmed.startsWith('./') || trimmed.startsWith('../')) {
    return true;
  }
  const hasScheme = /^[a-zA-Z][a-zA-Z\d+\-.]*:/.test(trimmed);
  if (!hasScheme) return true;
  return /^(https?:|data:image\/)/i.test(trimmed);
};

const isSafeSrcset = (value: string): boolean =>
  value
    .split(',')
    .map((entry) => entry.trim())
    .filter(Boolean)
    .every((entry) => {
      const urlPart = entry.split(/\s+/)[0] ?? '';
      return isSafeMediaUrl(urlPart);
    });

const sanitizeNode = (node: Node, targetDoc: Document): Node | null => {
  if (node.nodeType === Node.TEXT_NODE) {
    return targetDoc.createTextNode(node.textContent ?? '');
  }

  if (node.nodeType !== Node.ELEMENT_NODE) {
    return null;
  }

  const element = node as Element;
  const tag = element.tagName.toLowerCase();

  if (DROP_SUBTREE_TAGS.has(tag)) {
    return null;
  }

  if (!ALLOWED_TAGS.has(tag)) {
    const fragment = targetDoc.createDocumentFragment();
    for (const child of Array.from(element.childNodes)) {
      const sanitizedChild = sanitizeNode(child, targetDoc);
      if (sanitizedChild) fragment.appendChild(sanitizedChild);
    }
    return fragment;
  }

  const cleanEl = targetDoc.createElement(tag);
  const tagAttrs = TAG_ALLOWED_ATTRS[tag];

  for (const attr of Array.from(element.attributes)) {
    const name = attr.name.toLowerCase();
    const value = attr.value;
    if (!GLOBAL_ALLOWED_ATTRS.has(name) && !tagAttrs?.has(name)) continue;

    if (name === 'href' && !isSafeHref(value)) continue;
    if (name === 'src' && !isSafeMediaUrl(value)) continue;
    if (name === 'srcset' && !isSafeSrcset(value)) continue;

    cleanEl.setAttribute(name, value);
  }

  if (tag === 'a' && /^https?:/i.test(cleanEl.getAttribute('href') ?? '')) {
    cleanEl.setAttribute('rel', 'noopener noreferrer');
  }

  for (const child of Array.from(element.childNodes)) {
    const sanitizedChild = sanitizeNode(child, targetDoc);
    if (sanitizedChild) cleanEl.appendChild(sanitizedChild);
  }

  return cleanEl;
};

export const sanitizeGitHubHtml = (rawHtml: string): string => {
  if (!rawHtml.trim() || typeof DOMParser === 'undefined') {
    return '';
  }

  const parsed = new DOMParser().parseFromString(rawHtml, 'text/html');
  const container = document.createElement('div');

  for (const child of Array.from(parsed.body.childNodes)) {
    const sanitized = sanitizeNode(child, document);
    if (sanitized) container.appendChild(sanitized);
  }

  return container.innerHTML;
};
