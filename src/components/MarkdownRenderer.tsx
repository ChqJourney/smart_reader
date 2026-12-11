import ReactMarkdown, { type Components } from "react-markdown";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { invoke } from "@tauri-apps/api/core";
import { save } from "@tauri-apps/plugin-dialog";
import { error as logError } from "@tauri-apps/plugin-log";
import { useTranslation } from "react-i18next";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import { defaultSchema, type Schema } from "hast-util-sanitize";
import type { Root, Html } from "mdast";
import type { Root as HastRoot, Element } from "hast";
import "katex/dist/katex.min.css";
import { useModal } from "../hooks/useModal";
import { copyToClipboard } from "../utils/clipboard";
import Icon from "./Icon";
import "./MarkdownRenderer.css";
import {
  citationNavigation,
  type CitationNavigation,
  type PdfReferenceKind,
  type ValidatedCitation,
} from "../services/citations";
import { createCitationLinksPlugin } from "../utils/citationLinks";
import { normalizeMathDelimiters } from "../utils/markdownContent";

interface MarkdownRendererProps {
  content: string;
  className?: string;
  citations?: ValidatedCitation[];
  onCitationClick?: (navigation: CitationNavigation) => void;
}

interface ErrorBoundaryProps {
  content: string;
  className: string;
  children: React.ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  content: string;
}

const SVG_DOLLAR = "\uE000specreader-svg-dollar\uE001";

function remarkSvgDocument(source: string) {
  return (tree: Root) => {
    const html: Html = { type: "html", value: source };
    tree.children = [html];
  };
}

// Markdown 会在空行处切断 raw HTML。按原位置重建完整 SVG，避免 <text>
// 等内容被解析成 SVG 外部的段落。
function remarkWholeSvgBlocks(source: string) {
  return (tree: Root) => {
    for (let start = 0; start < tree.children.length; start++) {
      const startNode = tree.children[start];
      if (startNode.type !== "html" || !/<svg[\s>]/i.test(startNode.value)) {
        continue;
      }
      for (let end = start; end < tree.children.length; end++) {
        const endNode = tree.children[end];
        const startOffset = startNode.position?.start.offset;
        const endOffset = endNode.position?.end.offset;
        if (startOffset === undefined || endOffset === undefined) continue;
        const raw = source.slice(startOffset, endOffset);
        const closing = raw.toLowerCase().lastIndexOf("</svg>");
        if (closing === -1) continue;
        const replacement: Html = {
          type: "html",
          value: raw
            .slice(0, closing + 6)
            .split("$")
            .join(SVG_DOLLAR),
          position: {
            start: startNode.position!.start,
            end: endNode.position!.end,
          },
        };
        tree.children.splice(start, end - start + 1, replacement);
        break;
      }
    }
  };
}

// rehype-raw 会把 $...$ 转成 <code>，HTML 解析器随后会把它移出 SVG。
// 先保护美元符号，raw HTML 解析完成后立即还原，避免 KaTeX 的 HTML
// 节点进入 SVG <text>。
function rehypeRestoreSvgDollars() {
  const restore = (value: string) => value.split(SVG_DOLLAR).join("$");
  const visit = (parent: HastRoot | Element) => {
    for (const child of parent.children) {
      if (child.type === "text") {
        child.value = restore(child.value);
        continue;
      }
      if (child.type !== "element") continue;
      for (const [name, value] of Object.entries(child.properties)) {
        if (typeof value === "string") child.properties[name] = restore(value);
        if (Array.isArray(value)) {
          child.properties[name] = value.map((item) =>
            typeof item === "string" ? restore(item) : item
          );
        }
      }
      visit(child);
    }
  };
  return (tree: HastRoot) => visit(tree);
}

// 扩展 sanitize schema：保留 KaTeX 所需的 class/style，并允许常见 SVG 标签。
const svgTagNames = [
  "svg",
  "g",
  "path",
  "circle",
  "rect",
  "line",
  "polyline",
  "polygon",
  "ellipse",
  "defs",
  "use",
  "symbol",
  "text",
  "tspan",
  "title",
  "marker",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
];

const svgAttributes = [
  "xmlns",
  "viewBox",
  "width",
  "height",
  "fill",
  "stroke",
  "strokeWidth",
  "strokeLinecap",
  "strokeLinejoin",
  "d",
  "cx",
  "cy",
  "r",
  "x",
  "y",
  "x1",
  "y1",
  "x2",
  "y2",
  "points",
  "rx",
  "ry",
  "transform",
  "opacity",
  "fillOpacity",
  "fillRule",
  "strokeOpacity",
  "strokeDasharray",
  "strokeDashoffset",
  "strokeMiterlimit",
  "fontFamily",
  "fontSize",
  "fontStyle",
  "fontWeight",
  "textAnchor",
  "dominantBaseline",
  "markerStart",
  "markerMid",
  "markerEnd",
  "markerWidth",
  "markerHeight",
  "markerUnits",
  "refX",
  "refY",
  "orient",
  "offset",
  "stopColor",
  "stopOpacity",
  "gradientUnits",
  "gradientTransform",
  "spreadMethod",
  "fx",
  "fy",
  "fr",
  "clipPath",
  "clipPathUnits",
  "clipRule",
];

const svgTagAttributes = Object.fromEntries(
  svgTagNames.map((tagName) => [
    tagName,
    [...(defaultSchema.attributes?.[tagName] ?? []), ...svgAttributes],
  ])
);

const sanitizeSchema: Schema = {
  ...defaultSchema,
  tagNames: [...(defaultSchema.tagNames ?? []), ...svgTagNames],
  attributes: {
    ...(defaultSchema.attributes ?? {}),
    "*": [...(defaultSchema.attributes?.["*"] ?? []), "className", "style"],
    a: [
      ...(defaultSchema.attributes?.a ?? []).filter((attribute) =>
        Array.isArray(attribute)
          ? attribute[0] !== "className"
          : attribute !== "className"
      ),
      "className",
      "dataCitationId",
      "dataCitationPage",
      "dataCitationPrintedPage",
      "dataCitationKind",
      "dataCitationReference",
      "dataCitationReferenceId",
    ],
    ...svgTagAttributes,
  },
};

function MarkdownTable({
  children,
  className = "",
  ...props
}: React.ComponentPropsWithoutRef<"table">) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const { contentRef } = useModal({
    open: expanded,
    onClose: () => setExpanded(false),
  });
  const table = (
    <table {...props} className={`markdown-table ${className}`}>
      {children}
    </table>
  );

  return (
    <>
      <div className="markdown-table-card">
        <div className="markdown-table-toolbar">
          <span>{t("markdown.table")}</span>
          <button
            type="button"
            className="markdown-icon-btn"
            onClick={() => setExpanded(true)}
            aria-label={t("markdown.expandTable")}
            title={t("markdown.expandTable")}
          >
            <Icon name="maximize" size={13} />
          </button>
        </div>
        <div className="markdown-table-scroll">{table}</div>
      </div>
      {expanded &&
        createPortal(
          <div
            className="markdown-dialog-overlay"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setExpanded(false);
            }}
          >
            <div
              ref={contentRef}
              className="markdown-dialog markdown-table-dialog"
              role="dialog"
              aria-modal="true"
              aria-label={t("markdown.tableDialog")}
            >
              <div className="markdown-dialog-header">
                <h3>{t("markdown.tableDialog")}</h3>
                <button
                  type="button"
                  className="markdown-icon-btn"
                  onClick={() => setExpanded(false)}
                  aria-label={t("common.close")}
                  title={t("common.close")}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
              <div className="markdown-table-dialog-scroll">{table}</div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}

interface SvgPreviewProps extends React.ComponentPropsWithoutRef<"svg"> {
  source?: string;
  isComplete?: boolean;
}

function serializeSvg(container: HTMLDivElement | null): string {
  const svg = container?.querySelector("svg");
  if (!svg) return "";
  const serialized = svg.outerHTML;
  return /\sxmlns\s*=/.test(serialized)
    ? serialized
    : serialized.replace(/<svg/, '<svg xmlns="http://www.w3.org/2000/svg"');
}

function SvgPreview({
  source,
  isComplete = true,
  children,
  ...svgProps
}: SvgPreviewProps) {
  const { t } = useTranslation();
  const [mode, setMode] = useState<"preview" | "source">(
    isComplete ? "preview" : "source"
  );
  const [expanded, setExpanded] = useState(false);
  const [serializedSource, setSerializedSource] = useState("");
  const previewRef = useRef<HTMLDivElement>(null);
  const { contentRef } = useModal({
    open: expanded,
    onClose: () => setExpanded(false),
  });

  useEffect(() => {
    if (isComplete) setMode("preview");
  }, [isComplete]);

  useEffect(() => {
    if (mode !== "preview" || !isComplete) return;
    const serialized = serializeSvg(previewRef.current);
    if (serialized) setSerializedSource(serialized);
  }, [children, isComplete, mode, source]);

  const graphic =
    source === undefined ? (
      <svg {...svgProps}>{children}</svg>
    ) : (
      <ReactMarkdown
        remarkPlugins={[[remarkSvgDocument, source]]}
        rehypePlugins={[rehypeRaw, [rehypeSanitize, sanitizeSchema]]}
        components={{
          svg: ({ node: _node, ...props }) => <svg {...props} />,
        }}
      >
        {source}
      </ReactMarkdown>
    );

  const getSvgSource = () =>
    serializeSvg(previewRef.current) || serializedSource;

  const handleCopy = () => {
    const content = getSvgSource();
    if (!content) return;
    void copyToClipboard(content).catch((err) =>
      logError(`Failed to copy SVG: ${err}`)
    );
  };

  const handleDownload = async () => {
    const content = getSvgSource();
    if (!content) return;
    try {
      const filePath = await save({
        defaultPath: "diagram.svg",
        filters: [{ name: "SVG", extensions: ["svg"] }],
      });
      if (!filePath) return;
      await invoke("export_text_file", { filePath, content });
    } catch (err) {
      logError(`Failed to export SVG: ${err}`);
    }
  };

  return (
    <>
      <div className="markdown-svg-card">
        <div className="markdown-svg-toolbar">
          <div
            className="markdown-svg-tabs"
            aria-label={t("markdown.svgDialog")}
          >
            <button
              type="button"
              className={mode === "preview" ? "active" : ""}
              onClick={() => setMode("preview")}
              disabled={!isComplete}
              aria-pressed={mode === "preview"}
            >
              {t("markdown.preview")}
            </button>
            <button
              type="button"
              className={mode === "source" ? "active" : ""}
              onClick={() => setMode("source")}
              aria-pressed={mode === "source"}
            >
              {t("markdown.source")}
            </button>
          </div>
          <div className="markdown-svg-actions">
            <button
              type="button"
              className="markdown-icon-btn"
              onClick={handleCopy}
              disabled={!isComplete}
              aria-label={t("markdown.copySvg")}
              title={t("markdown.copySvg")}
            >
              <Icon name="copy" size={13} />
            </button>
            <button
              type="button"
              className="markdown-icon-btn"
              onClick={() => void handleDownload()}
              disabled={!isComplete}
              aria-label={t("markdown.downloadSvg")}
              title={t("markdown.downloadSvg")}
            >
              <Icon name="download" size={13} />
            </button>
            <button
              type="button"
              className="markdown-icon-btn"
              onClick={() => setExpanded(true)}
              disabled={!isComplete}
              aria-label={t("markdown.expandSvg")}
              title={t("markdown.expandSvg")}
            >
              <Icon name="maximize" size={13} />
            </button>
          </div>
        </div>
        {mode === "preview" && isComplete ? (
          <div ref={previewRef} className="markdown-svg-stage">
            {graphic}
          </div>
        ) : (
          <pre className="markdown-svg-source">
            <code>{source ?? serializedSource}</code>
          </pre>
        )}
      </div>
      {expanded &&
        createPortal(
          <div
            className="markdown-dialog-overlay"
            onMouseDown={(event) => {
              if (event.target === event.currentTarget) setExpanded(false);
            }}
          >
            <div
              ref={contentRef}
              className="markdown-dialog markdown-svg-dialog"
              role="dialog"
              aria-modal="true"
              aria-label={t("markdown.svgDialog")}
            >
              <div className="markdown-dialog-header">
                <h3>{t("markdown.svgDialog")}</h3>
                <button
                  type="button"
                  className="markdown-icon-btn"
                  onClick={() => setExpanded(false)}
                  aria-label={t("common.close")}
                  title={t("common.close")}
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
              <div
                className="markdown-svg-dialog-stage"
                onScroll={(event) => event.stopPropagation()}
              >
                {graphic}
              </div>
            </div>
          </div>,
          document.body
        )}
    </>
  );
}

// 流式输出中可能出现在数学公式中间被截断，导致 remark-math 解析失败。
// ErrorBoundary 在 Markdown 解析异常时降级为纯文本，避免整个消息白屏。
class MarkdownErrorBoundary extends React.Component<
  ErrorBoundaryProps,
  ErrorBoundaryState
> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, content: props.content };
  }

  static getDerivedStateFromError(): Partial<ErrorBoundaryState> {
    return { hasError: true };
  }

  static getDerivedStateFromProps(
    props: ErrorBoundaryProps,
    state: ErrorBoundaryState
  ): Partial<ErrorBoundaryState> | null {
    return props.content === state.content
      ? null
      : { hasError: false, content: props.content };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className={`markdown-content ${this.props.className}`}>
          {this.props.content}
        </div>
      );
    }
    return this.props.children;
  }
}

// 包一层 memo：流式输出时 AiChatPanel 每次状态更新都会重渲染，
// content、citations 与回调均未变化的历史消息不必重跑
// react-markdown（解析 + KaTeX 渲染成本高）。
function MarkdownRenderer({
  content,
  className = "",
  citations = [],
  onCitationClick,
}: MarkdownRendererProps) {
  const { t } = useTranslation();
  const citationById = useMemo(
    () => new Map(citations.map((citation) => [citation.evidenceId, citation])),
    [citations]
  );
  const citationPlugin = useMemo(
    () => createCitationLinksPlugin(citations, Boolean(onCitationClick)),
    [citations, onCitationClick]
  );
  const normalizedContent = useMemo(
    () => normalizeMathDelimiters(content, SVG_DOLLAR),
    [content]
  );
  const contentRef = useRef(normalizedContent);
  contentRef.current = normalizedContent;
  const citationByIdRef = useRef(citationById);
  citationByIdRef.current = citationById;
  const onCitationClickRef = useRef(onCitationClick);
  onCitationClickRef.current = onCitationClick;
  const tRef = useRef(t);
  tRef.current = t;
  const components = useMemo<Components>(
    () => ({
      a: ({ node: _node, ...props }) => {
        const citationData = props as Record<string, unknown>;
        const citationId = citationData["data-citation-id"] as
          string | undefined;
        const page = Number(citationData["data-citation-page"]);
        const printedPage = citationData["data-citation-printed-page"] as
          string | undefined;
        const referenceKind = citationData["data-citation-kind"] as
          PdfReferenceKind | undefined;
        const referenceLabel = citationData["data-citation-reference"] as
          string | undefined;
        const referenceId = citationData["data-citation-reference-id"] as
          string | undefined;
        const reference =
          referenceKind && referenceLabel && referenceId
            ? {
                kind: referenceKind,
                label: referenceLabel,
                normalizedId: referenceId,
              }
            : undefined;
        if (!citationId && !page && !printedPage && !reference) {
          return <a target="_blank" rel="noopener noreferrer" {...props} />;
        }
        const citation = citationId
          ? citationByIdRef.current.get(citationId)
          : undefined;
        const verified = citation?.status === "verified";
        return (
          <a
            {...props}
            title={tRef.current(
              verified ? "citations.verified" : "citations.unverified"
            )}
            onClick={(event) => {
              event.preventDefault();
              if (citation) {
                onCitationClickRef.current?.(citationNavigation(citation));
              } else {
                onCitationClickRef.current?.({
                  citationId,
                  page: page || undefined,
                  printedPage,
                  reference,
                  verified: false,
                });
              }
            }}
          />
        );
      },
      table: ({ node: _node, ...props }) => <MarkdownTable {...props} />,
      svg: ({ node: _node, ...props }) => <SvgPreview {...props} />,
      p: ({ node: _node, children, ...props }) => {
        const onlyChild = React.Children.toArray(children)[0];
        const isSvg =
          React.isValidElement<{
            node?: { tagName?: string };
          }>(onlyChild) && onlyChild.props.node?.tagName === "svg";
        return React.Children.count(children) === 1 && isSvg ? (
          <>{children}</>
        ) : (
          <p {...props}>{children}</p>
        );
      },
      pre: ({ node: _node, children, ...props }) => {
        const onlyChild = React.Children.toArray(children)[0];
        const isSvgCode =
          React.isValidElement<{
            node?: { tagName?: string };
            className?: string;
          }>(onlyChild) &&
          onlyChild.props.node?.tagName === "code" &&
          /language-svg\b/i.test(onlyChild.props.className ?? "");
        return React.Children.count(children) === 1 && isSvgCode ? (
          <>{children}</>
        ) : (
          <pre {...props}>{children}</pre>
        );
      },
      code: ({ node, className, children, ...props }) => {
        if (!/language-svg\b/i.test(className ?? "")) {
          return (
            <code className={className} {...props}>
              {children}
            </code>
          );
        }
        const start = node?.position?.start.offset;
        const end = node?.position?.end.offset;
        const isComplete =
          start === undefined || end === undefined
            ? true
            : contentRef.current.slice(start, end).trimEnd().endsWith("```");
        return (
          <SvgPreview
            source={String(children).replace(/\n$/, "")}
            isComplete={isComplete}
          />
        );
      },
    }),
    []
  );
  return (
    <MarkdownErrorBoundary content={content} className={className}>
      <div className={`markdown-content ${className}`}>
        <ReactMarkdown
          remarkPlugins={[
            remarkGfm,
            remarkMath,
            [remarkWholeSvgBlocks, normalizedContent],
          ]}
          rehypePlugins={[
            rehypeRaw,
            rehypeRestoreSvgDollars,
            citationPlugin,
            [rehypeSanitize, sanitizeSchema],
            rehypeKatex,
          ]}
          components={components}
        >
          {normalizedContent}
        </ReactMarkdown>
      </div>
    </MarkdownErrorBoundary>
  );
}

export default React.memo(MarkdownRenderer);
