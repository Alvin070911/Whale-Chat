import { memo, type ReactNode } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import { openLinkUrl } from "./LinkCardView";
import "../styles/markdown.css";

/** 在 Markdown 文本节点里保留 @某人 高亮；代码块/行内代码/链接内不处理。 */
interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

const MENTION_RE = /@([\u4e00-\u9fa5A-Za-z0-9_]{1,16})/g;

function splitMentions(value: string): HastNode[] {
  const parts: HastNode[] = [];
  let last = 0;
  MENTION_RE.lastIndex = 0;
  let hit: RegExpExecArray | null;
  while ((hit = MENTION_RE.exec(value)) !== null) {
    if (hit.index > last) parts.push({ type: "text", value: value.slice(last, hit.index) });
    parts.push({
      type: "element",
      tagName: "span",
      properties: { className: ["mention"] },
      children: [{ type: "text", value: hit[0] }],
    });
    last = hit.index + hit[0].length;
  }
  if (last < value.length) parts.push({ type: "text", value: value.slice(last) });
  return parts;
}

function walkMentions(node: HastNode, blocked: boolean): void {
  if (!node.children) return;
  const skip = blocked || node.tagName === "code" || node.tagName === "pre" || node.tagName === "a";
  const next: HastNode[] = [];
  for (const child of node.children) {
    if (child.type === "text" && typeof child.value === "string" && !skip && child.value.includes("@")) {
      next.push(...splitMentions(child.value));
    } else {
      walkMentions(child, skip);
      next.push(child);
    }
  }
  node.children = next;
}

function rehypeMentions() {
  return (tree: HastNode): void => {
    walkMentions(tree, false);
  };
}

const REMARK_PLUGINS = [remarkGfm, remarkBreaks];
const REHYPE_PLUGINS = [rehypeMentions];

/** 只放行 http(s)，走现有 openLinkUrl；危险协议降级为普通文字。 */
function safeHttpUrl(value: unknown): string {
  const target = typeof value === "string" ? value.trim() : "";
  return /^https?:\/\//i.test(target) ? target : "";
}

function MarkdownLink({ href, children }: { href?: string | null; children?: ReactNode }) {
  const target = safeHttpUrl(href);
  if (!target) return <span className="md-link-off">{children}</span>;
  return (
    <a
      className="md-link"
      href={target}
      title={target}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        openLinkUrl(target);
      }}
    >
      {children}
    </a>
  );
}

/** 不自动加载任何图片：只显示替代文字和可点击的 http(s) 链接，避免外链泄露与追踪。 */
function MarkdownImage({ src, alt }: { src?: string | null; alt?: string | null }) {
  const target = safeHttpUrl(src);
  const label = typeof alt === "string" && alt.trim() ? alt.trim() : "图片";
  return (
    <span className="md-image">
      <span className="md-image-label">图片：{label}</span>
      {target ? (
        <a
          className="md-link"
          href={target}
          title={target}
          onClick={(event) => {
            event.preventDefault();
            event.stopPropagation();
            openLinkUrl(target);
          }}
        >
          {target}
        </a>
      ) : null}
    </span>
  );
}

const COMPONENTS: Components = {
  a: MarkdownLink,
  img: MarkdownImage,
  table: ({ children }) => (
    <div className="md-table-wrap">
      <table>{children}</table>
    </div>
  ),
};

/**
 * 气泡里的 Markdown 渲染：GFM 表格/任务列表/删除线 + 单换行保留（remark-breaks）。
 * 原件不解析原始 HTML（skipHtml），链接/图片全部走上方自定义组件。
 */
const MarkdownBody = memo(function MarkdownBody({ text, className = "" }: { text: string; className?: string }) {
  return (
    <div className={"md-body" + (className ? " " + className : "")} data-markdown="true">
      <ReactMarkdown
        remarkPlugins={REMARK_PLUGINS}
        rehypePlugins={REHYPE_PLUGINS as never}
        components={COMPONENTS}
        skipHtml
      >
        {text}
      </ReactMarkdown>
    </div>
  );
});

export default MarkdownBody;
