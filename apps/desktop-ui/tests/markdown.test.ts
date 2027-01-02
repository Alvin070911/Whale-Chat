import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import MarkdownBody from "../src/components/MarkdownBody";
import { looksLikeMarkdown } from "../src/markdown";

const vectors = JSON.parse(
  readFileSync(new URL("../../android-kotlin/app/src/test/resources/markdown-detection-vectors.json", import.meta.url), "utf8"),
) as { cases: Array<{ name: string; text: string; expected: boolean }> };

function render(text: string): string {
  // react-markdown 会在块级元素之间输出换行；断言结构时统一去掉换行。
  return renderToStaticMarkup(createElement(MarkdownBody, { text })).replace(/\n/g, "");
}

describe("looksLikeMarkdown（主机 / 插件 / Android 共用向量）", () => {
  for (const item of vectors.cases) {
    it(`${item.expected ? "识别" : "不识别"}：${item.name}`, () => {
      expect(looksLikeMarkdown(item.text), JSON.stringify(item.text)).toBe(item.expected);
    });
  }
});

describe("MarkdownBody 渲染", () => {
  it("GFM 表格：表头/表体 + 横向滚动容器", () => {
    const html = render("| 指令 | 说明 |\n| --- | --- |\n| /help | 帮助 |");
    expect(html).toContain('class="md-body"');
    expect(html).toContain('class="md-table-wrap"');
    expect(html).toContain("<table><thead><tr><th>指令</th><th>说明</th></tr></thead><tbody><tr><td>/help</td><td>帮助</td></tr></tbody></table>");
  });

  it("粗体、标题、列表、引用、代码块、行内代码、删除线", () => {
    const html = render("# 标题\n\n**重点** 和 `code`\n\n- 一\n- 二\n\n> 引用\n\n```js\nconsole.log(1)\n```\n\n~~旧~~");
    expect(html).toContain("<h1>标题</h1>");
    expect(html).toContain("<strong>重点</strong>");
    expect(html).toContain("<code>code</code>");
    expect(html).toContain("<ul><li>一</li><li>二</li></ul>");
    expect(html).toContain("<blockquote><p>引用</p></blockquote>");
    expect(html).toContain('<pre><code class="language-js">console.log(1)</code></pre>');
    expect(html).toContain("<del>旧</del>");
  });

  it("有序列表与任务列表", () => {
    const ordered = render("1. 多喝水\n2. 早点睡");
    expect(ordered).toContain("<ol><li>多喝水</li><li>早点睡</li></ol>");
    const tasks = render("- [x] 已完成\n- [ ] 未完成");
    expect(tasks).toContain('type="checkbox"');
    expect(tasks).toContain("已完成");
  });

  it("单个换行保留为 <br>", () => {
    const html = render("# 标题\n第一行\n第二行");
    expect(html).toContain("第一行<br/>第二行");
  });

  it("http(s) 链接可点；危险/非 http 链接降级为普通文字", () => {
    const ok = render("**看** [示例](https://example.com/a)");
    expect(ok).toContain('<a class="md-link" href="https://example.com/a" title="https://example.com/a">示例</a>');
    const js = render("**看** [点我](javascript:alert(1))");
    expect(js).not.toContain("<a");
    expect(js).not.toContain("javascript:");
    expect(js).toContain('<span class="md-link-off">点我</span>');
    const mail = render("**看** [邮件](mailto:a@example.com)");
    expect(mail).not.toContain("<a");
    expect(mail).toContain('<span class="md-link-off">邮件</span>');
  });

  it("远程图片不自动加载：只显示占位与链接", () => {
    const html = render("# 图\n\n![示例图](https://example.com/pic.png)");
    expect(html).not.toContain("<img");
    expect(html).toContain("图片：示例图");
    expect(html).toContain('<a class="md-link" href="https://example.com/pic.png"');
  });

  it("原始 HTML 不解析", () => {
    const html = render("# 标题\n\n<script>alert(1)</script>\n\n<img src=x onerror=alert(1)>");
    expect(html).not.toContain("<script");
    expect(html).not.toContain("<img");
    expect(html).not.toContain("onerror=alert");
  });

  it("@提及在 Markdown 文本节点里保留高亮，代码内不处理", () => {
    const html = render("**重点** @小明 和 `code`");
    expect(html).toContain('<span class="mention">@小明</span>');
    const code = render("- `@小明`\n- @小红");
    expect(code).toContain("<code>@小明</code>");
    expect(code).toContain('<span class="mention">@小红</span>');
  });
});
