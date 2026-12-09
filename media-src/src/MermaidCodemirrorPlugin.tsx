import { ReactCodemirrorPlugin, useLexicalComposerContext } from '@lobehub/editor';
import {
  CodeXmlIcon,
  Maximize2Icon,
  Minimize2Icon,
  RotateCcwIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from 'lucide-react';
import React, {
  createContext,
  type FC,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';

export type EditorThemeType = 'dark' | 'light';

export const EditorThemeContext = createContext<EditorThemeType>('light');

interface ReactMermaidCodemirrorPluginProps {
  className?: string;
}

const isMermaidLanguage = (language?: string) => {
  const normalized = language?.trim().toLowerCase();
  return normalized === 'mermaid' || normalized === 'mmd';
};

// Lazy-load mermaid (~2.4 MB with graph layout deps) only when a Mermaid block
// actually enters the viewport, keeping cold-start bundle tiny for regular docs.
let mermaidModulePromise: Promise<typeof import('mermaid')> | null = null;
let initializedMermaidTheme: EditorThemeType | null = null;

const getMermaid = async (theme: EditorThemeType) => {
  if (!mermaidModulePromise) {
    // Load d3-transition alongside mermaid so ESM splitting preserves Selection.prototype.transition
    mermaidModulePromise = Promise.all([
      import('mermaid'),
      import('d3-transition').catch(() => undefined),
    ]).then(([mod]) => mod);
  }
  const mod = await mermaidModulePromise;
  const mermaid = mod.default;

  if (initializedMermaidTheme !== theme) {
    mermaid.initialize({
      securityLevel: 'strict',
      startOnLoad: false,
      suppressErrorRendering: true,
      theme: theme === 'dark' ? 'dark' : 'default',
    });
    initializedMermaidTheme = theme;
  }

  return mermaid;
};

interface MermaidPreviewProps {
  code: string;
  codeExpanded: boolean;
  onToggleCode: () => void;
}

const MermaidPreview: FC<MermaidPreviewProps> = ({ code, codeExpanded, onToggleCode }) => {
  const theme = useContext(EditorThemeContext);
  const isZh = useMemo(() => navigator.language.toLowerCase().startsWith('zh'), []);

  const [error, setError] = useState<string | null>(null);
  const [isEmpty, setIsEmpty] = useState(false);
  const [isLoading, setIsLoading] = useState(false);
  const [hasEnteredViewport, setHasEnteredViewport] = useState(false);
  const [scale, setScale] = useState(1);
  const [isDragging, setIsDragging] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);

  const sectionRef = useRef<HTMLElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const positionRef = useRef({ x: 0, y: 0 });
  const scaleRef = useRef(1);
  const dragStartRef = useRef({ x: 0, y: 0 });
  const isPointerDownRef = useRef(false);
  const renderTokenRef = useRef(0);
  const hasRenderedOnceRef = useRef(false);

  const applyTransform = useCallback((x: number, y: number, nextScale: number, animate = false) => {
    const contentEl = contentRef.current;
    if (!contentEl) return;
    contentEl.style.transition = animate ? 'transform 140ms cubic-bezier(0.2, 0, 0, 1)' : 'none';
    contentEl.style.transform = `translate3d(${x}px, ${y}px, 0) scale(${nextScale})`;
  }, []);

  const updateScale = useCallback(
    (updater: (prev: number) => number) => {
      setScale((prev) => {
        const next = updater(prev);
        scaleRef.current = next;
        applyTransform(positionRef.current.x, positionRef.current.y, next, true);
        return next;
      });
    },
    [applyTransform],
  );

  const zoomIn = useCallback(() => {
    updateScale((prev) => Math.min(4, Math.round((prev + 0.2) * 10) / 10));
  }, [updateScale]);

  const zoomOut = useCallback(() => {
    updateScale((prev) => Math.max(0.2, Math.round((prev - 0.2) * 10) / 10));
  }, [updateScale]);

  const resetZoom = useCallback(() => {
    positionRef.current = { x: 0, y: 0 };
    scaleRef.current = 1;
    setScale(1);
    applyTransform(0, 0, 1, true);
  }, [applyTransform]);

  const toggleFullscreen = useCallback(() => {
    setIsFullscreen((prev) => !prev);
  }, []);

  const handleDoubleClick = useCallback(() => {
    if (scaleRef.current !== 1 || positionRef.current.x !== 0 || positionRef.current.y !== 0) {
      resetZoom();
    } else {
      updateScale(() => 1.6);
    }
  }, [resetZoom, updateScale]);

  const handleWheel = useCallback(
    (event: React.WheelEvent) => {
      if (event.ctrlKey || event.metaKey || scaleRef.current !== 1 || isFullscreen) {
        event.preventDefault();
        event.stopPropagation();
        const delta = event.deltaY < 0 ? 0.15 : -0.15;
        updateScale((prev) => Math.min(4, Math.max(0.2, Number((prev + delta).toFixed(2)))));
      }
    },
    [isFullscreen, updateScale],
  );

  const handlePointerDown = useCallback((event: React.PointerEvent) => {
    if (event.button !== 0) return;
    isPointerDownRef.current = true;
    dragStartRef.current = {
      x: event.clientX - positionRef.current.x,
      y: event.clientY - positionRef.current.y,
    };
    (event.currentTarget as HTMLElement).setPointerCapture(event.pointerId);
    setIsDragging(true);
  }, []);

  // Mutate transform directly during pointer drag to keep pan 60fps with zero React re-renders.
  const handlePointerMove = useCallback(
    (event: React.PointerEvent) => {
      if (!isPointerDownRef.current) return;
      const nextX = event.clientX - dragStartRef.current.x;
      const nextY = event.clientY - dragStartRef.current.y;
      positionRef.current = { x: nextX, y: nextY };
      applyTransform(nextX, nextY, scaleRef.current, false);
    },
    [applyTransform],
  );

  const handlePointerUp = useCallback((event: React.PointerEvent) => {
    isPointerDownRef.current = false;
    setIsDragging(false);
    try {
      (event.currentTarget as HTMLElement).releasePointerCapture(event.pointerId);
    } catch {
      // ignore
    }
  }, []);

  // Defer loading & rendering off-screen diagrams until near the viewport.
  useEffect(() => {
    if (hasEnteredViewport) return;
    const target = sectionRef.current;
    if (!target || typeof IntersectionObserver === 'undefined') {
      setHasEnteredViewport(true);
      return;
    }

    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setHasEnteredViewport(true);
          observer.disconnect();
        }
      },
      { rootMargin: '220px 0px' },
    );

    observer.observe(target);
    return () => observer.disconnect();
  }, [hasEnteredViewport]);

  useEffect(() => {
    if (!isFullscreen) return;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setIsFullscreen(false);
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [isFullscreen]);

  useEffect(() => {
    if (!hasEnteredViewport) return;

    const target = containerRef.current;
    if (!target) return;

    const source = code.replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
    if (!source) {
      target.innerHTML = '';
      setIsEmpty(true);
      setIsLoading(false);
      setError(null);
      return;
    }

    setIsEmpty(false);
    renderTokenRef.current += 1;
    const currentToken = renderTokenRef.current;
    const delay = hasRenderedOnceRef.current ? 260 : 0;

    if (!hasRenderedOnceRef.current) {
      setIsLoading(true);
    }

    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const mermaid = await getMermaid(theme);
          if (!containerRef.current || currentToken !== renderTokenRef.current) return;

          const { bindFunctions, svg } = await mermaid.render(
            `mermaid-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`,
            source,
          );

          if (!containerRef.current || currentToken !== renderTokenRef.current) return;

          containerRef.current.innerHTML = svg;
          bindFunctions?.(containerRef.current);
          hasRenderedOnceRef.current = true;
          setError(null);
          setIsLoading(false);
        } catch (reason) {
          if (!containerRef.current || currentToken !== renderTokenRef.current) return;

          containerRef.current.innerHTML = '';
          setIsLoading(false);
          setError(
            reason instanceof Error
              ? reason.message
              : isZh
                ? 'Mermaid 渲染失败'
                : 'Failed to render Mermaid diagram',
          );
        }
      })();
    }, delay);

    return () => window.clearTimeout(timer);
  }, [code, hasEnteredViewport, isZh, theme]);

  return (
    <section
      className={`mermaid-preview-panel ${isFullscreen ? 'mermaid-preview-panel--fullscreen' : ''}`}
      ref={sectionRef}
      onClick={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div className="mermaid-preview-toolbar">
        <button
          aria-label={codeExpanded ? (isZh ? '隐藏源码' : 'Hide code') : isZh ? '编辑源码' : 'Edit code'}
          className={`mermaid-preview-btn ${codeExpanded ? 'is-active' : ''}`}
          title={codeExpanded ? (isZh ? '隐藏源码' : 'Hide code') : isZh ? '编辑 Mermaid 源码' : 'Edit Mermaid code'}
          type="button"
          onClick={onToggleCode}
        >
          <CodeXmlIcon size={14} />
        </button>
        {!isEmpty && !error && (
          <>
            <span aria-hidden="true" className="mermaid-preview-divider" />
            <button
              aria-label={isZh ? '缩小' : 'Zoom out'}
              className="mermaid-preview-btn"
              disabled={scale <= 0.2}
              title={isZh ? '缩小 (Ctrl/Cmd + 滚轮向下)' : 'Zoom out'}
              type="button"
              onClick={zoomOut}
            >
              <ZoomOutIcon size={14} />
            </button>
            <span
              className="mermaid-preview-scale-text"
              title={isZh ? '点击还原 100%' : 'Click to reset to 100%'}
              onClick={resetZoom}
            >
              {Math.round(scale * 100)}%
            </span>
            <button
              aria-label={isZh ? '放大' : 'Zoom in'}
              className="mermaid-preview-btn"
              disabled={scale >= 4}
              title={isZh ? '放大 (Ctrl/Cmd + 滚轮向上)' : 'Zoom in'}
              type="button"
              onClick={zoomIn}
            >
              <ZoomInIcon size={14} />
            </button>
            <button
              aria-label={isZh ? '还原比例' : 'Reset view'}
              className="mermaid-preview-btn"
              title={isZh ? '还原视图' : 'Reset view'}
              type="button"
              onClick={resetZoom}
            >
              <RotateCcwIcon size={13} />
            </button>
            <button
              aria-label={
                isFullscreen ? (isZh ? '退出全屏' : 'Exit fullscreen') : isZh ? '全屏查看' : 'Fullscreen'
              }
              className="mermaid-preview-btn"
              title={
                isFullscreen
                  ? isZh
                    ? '退出全屏 (Esc)'
                    : 'Exit fullscreen'
                  : isZh
                    ? '全屏查看'
                    : 'Fullscreen'
              }
              type="button"
              onClick={toggleFullscreen}
            >
              {isFullscreen ? <Minimize2Icon size={14} /> : <Maximize2Icon size={14} />}
            </button>
          </>
        )}
      </div>

      <div className="mermaid-preview-body">
        {isEmpty ? (
          <div className="mermaid-preview-empty">
            {isZh ? 'Mermaid 代码块为空，点击右上角代码图标编辑' : 'Empty Mermaid block — click code icon to edit'}
          </div>
        ) : (
          <div
            className={`mermaid-preview-viewport ${scale !== 1 || isFullscreen ? 'is-grabbable' : ''} ${isDragging ? 'is-dragging' : ''}`}
            onDoubleClick={handleDoubleClick}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            onWheel={handleWheel}
          >
            {isLoading && (
              <div className="mermaid-preview-loading">
                {isZh ? '正在渲染 Mermaid 图表…' : 'Rendering Mermaid diagram…'}
              </div>
            )}
            <div className="mermaid-preview-content" ref={contentRef}>
              <div className="mermaid-preview-canvas" ref={containerRef} />
            </div>
          </div>
        )}
        {error && <div className="mermaid-preview-error">{error}</div>}
      </div>
    </section>
  );
};

interface MermaidEnhancedBlockProps {
  children: ReactNode;
  code: string;
}

const MermaidEnhancedBlock: FC<MermaidEnhancedBlockProps> = ({ children, code }) => {
  const [codeExpanded, setCodeExpanded] = useState(() => !code.trim());
  const toggleCode = useCallback(() => setCodeExpanded((prev) => !prev), []);

  return (
    <div className={`mermaid-codeblock ${codeExpanded ? 'is-code-expanded' : 'is-code-collapsed'}`}>
      <div className="mermaid-codeblock-source">{children}</div>
      <MermaidPreview code={code} codeExpanded={codeExpanded} onToggleCode={toggleCode} />
    </div>
  );
};

type WrappedDecorator = ((node: any, editor: any) => any) & { __mermaidWrapped?: boolean };
interface DecoratorKernel {
  getDecorator: (name: string) => WrappedDecorator | undefined;
  registerDecorator: (name: string, decorator: WrappedDecorator) => void;
  unregisterDecorator: (name: string) => boolean;
}

const wrapCodemirrorDecorator = (kernel: Partial<DecoratorKernel>) => {
  const baseDecorator = kernel.getDecorator?.('codemirror');
  if (!baseDecorator || baseDecorator.__mermaidWrapped) return;

  const wrapped: WrappedDecorator = (node, lexicalEditor) => {
    const rendered = baseDecorator(node, lexicalEditor);
    if (!isMermaidLanguage(node?.lang)) {
      return rendered;
    }
    return <MermaidEnhancedBlock code={String(node?.code ?? '')}>{rendered}</MermaidEnhancedBlock>;
  };
  wrapped.__mermaidWrapped = true;

  kernel.unregisterDecorator?.('codemirror');
  kernel.registerDecorator?.('codemirror', wrapped);
};

class MermaidDecoratorPlugin {
  static pluginName = 'MermaidDecoratorPlugin';

  constructor(kernel: DecoratorKernel) {
    wrapCodemirrorDecorator(kernel);
  }

  onInit() {
    // Decorator wrapping already happened in constructor right after CodemirrorPlugin.
  }

  destroy() {
    // No cleanup required.
  }
}

const ReactMermaidCodemirrorPlugin: FC<ReactMermaidCodemirrorPluginProps> = ({ className }) => {
  const [editor] = useLexicalComposerContext();

  // Child `<ReactCodemirrorPlugin />`'s useLayoutEffect registers CodemirrorPlugin first;
  // registering MermaidDecoratorPlugin right after guarantees its constructor runs
  // immediately after CodemirrorPlugin registers the `'codemirror'` decorator.
  useLayoutEffect(() => {
    editor.registerPlugin(MermaidDecoratorPlugin as any);
    wrapCodemirrorDecorator(editor as unknown as Partial<DecoratorKernel>);
  }, [editor]);

  return <ReactCodemirrorPlugin className={className} />;
};

ReactMermaidCodemirrorPlugin.displayName = 'ReactMermaidCodemirrorPlugin';

export default ReactMermaidCodemirrorPlugin;
