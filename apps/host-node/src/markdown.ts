/**
 * 保守的 Markdown 自动识别（桌面端、主机、DSH 插件、Android 保持同一套规则与测试向量）。
 * 主机用它在 link-preview 前短路：Markdown 消息整条保留，避免 URL 被拆成卡片后打断语法。
 *
 * 只有在「明确是 Markdown」时才启用渲染，避免误伤普通聊天：
 * - 任何一个块级信号：围栏代码块、GFM 表格、ATX 标题、引用、水平线、Setext 标题、至少两条列表项；
 * - 或者两个及以上行内信号：加粗、行内代码、Markdown 链接/图片、删除线、尖括号自动链接。
 * 单个 *动作* / 单条普通短横线 / 数学式 / 裸 URL 都不算信号。
 */
export function looksLikeMarkdown(raw: string): boolean {
  const text = String(raw ?? "").replace(/\r\n?/g, "\n");
  if (!text.trim()) return false;
  const lines = text.split("\n");

  // 先把围栏代码块摘出去：围栏本身就是强信号；块内的 # / | / ** 不重复参与判断。
  const visible: string[] = [];
  let inFence = false;
  let fenceChar = "`";
  let hasFence = false;
  for (const line of lines) {
    if (!inFence) {
      const open = /^ {0,3}(`{3,}|~{3,})/.exec(line);
      if (open) {
        inFence = true;
        fenceChar = open[1]!.charAt(0);
        hasFence = true;
        visible.push("");
        continue;
      }
      visible.push(line);
    } else {
      if (fenceChar === "`" ? /^ {0,3}`{3,}[ \t]*$/.test(line) : /^ {0,3}~{3,}[ \t]*$/.test(line)) {
        inFence = false;
      }
      visible.push("");
    }
  }
  if (hasFence) return true;

  // GFM 表格：表头行含 |，下一行是分隔行（:?-+:? 用 | 分隔），列数一致。
  const splitRow = (line: string): string[] => {
    let value = line.trim();
    if (value.startsWith("|")) value = value.slice(1);
    if (value.endsWith("|")) value = value.slice(0, -1);
    return value.split("|").map((cell) => cell.trim());
  };
  const isTableDelimiter = (line: string): boolean => {
    if (!line.includes("|") || !line.includes("-")) return false;
    const cells = splitRow(line);
    return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
  };
  for (let index = 0; index + 1 < visible.length; index += 1) {
    const header = visible[index]!;
    const delimiter = visible[index + 1]!;
    if (!header.includes("|") || !isTableDelimiter(delimiter)) continue;
    if (splitRow(header).length === splitRow(delimiter).length) return true;
  }

  // 单行块级信号：ATX 标题、引用、水平线。
  for (const line of visible) {
    if (/^ {0,3}#{1,6}[ \t]+\S/.test(line)) return true;
    if (/^ {0,3}>[ \t]?\S/.test(line)) return true;
    if (/^ {0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/.test(line)) return true;
  }
  // Setext 标题（=== 或 -- 紧跟在文字行后）。
  for (let index = 0; index + 1 < visible.length; index += 1) {
    if (!visible[index]!.trim()) continue;
    if (/^ {0,3}={2,}[ \t]*$/.test(visible[index + 1]!)) return true;
    if (/^ {0,3}-{2,}[ \t]*$/.test(visible[index + 1]!)) return true;
  }
  // 列表：至少两条列表项才算信号（单条「- 普通短横线」不触发）。
  let listItems = 0;
  for (const line of visible) {
    if (/^ {0,3}(?:[-*+]|\d{1,3}[.)])[ \t]+\S/.test(line)) listItems += 1;
  }
  if (listItems >= 2) return true;

  // 行内信号：去掉行内代码后再找其余标记，避免代码内容重复计数。
  const joined = visible.join("\n");
  let evidence = 0;
  const withoutCode = joined.replace(/(?:`{2}[^`\n]+`{2}|`[^`\n]+`)/g, () => {
    evidence += 1;
    return " ";
  });
  const count = (pattern: RegExp): void => {
    const matches = withoutCode.match(pattern);
    if (matches) evidence += matches.length;
  };
  count(/\*\*[^*\n]+?\*\*|__[^_\n]+?__/g);
  count(/!?\[[^\]\n]+\]\((?:https?:\/\/|mailto:)[^)\s]+\)/g);
  count(/~~[^~\n]+~~/g);
  count(/<https?:\/\/[^>\s]+>/g);
  return evidence >= 2;
}
