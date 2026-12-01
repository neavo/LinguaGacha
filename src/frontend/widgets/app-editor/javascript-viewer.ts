import { javascriptLanguage } from "@codemirror/lang-javascript";
import { highlightTree, tagHighlighter } from "@lezer/highlight";
import { CODE_TOKEN_TAGS, type AppViewerRange, type AppCodeTokenKind } from "./code-token-tags";
const javascript_viewer_highlighter = tagHighlighter(
  CODE_TOKEN_TAGS.map(({ tag, kind }) => ({ tag, class: kind })),
);

/** 与编辑器共用语义色映射，范围使用解析器的 UTF-16 偏移。 */
export function read_javascript_viewer_ranges(source: string): AppViewerRange[] {
  const ranges: AppViewerRange[] = [];
  highlightTree(
    javascriptLanguage.parser.parse(source),
    javascript_viewer_highlighter,
    (start, end, kind) => {
      ranges.push({ start, end, kind: kind as AppCodeTokenKind }); // 高亮器的类名只来自 `CODE_TOKEN_TAGS`
    },
  );
  return ranges;
}
