import { lazy, Suspense, type ComponentProps, type JSX } from "react";

const Content = lazy(() =>
  import("./agent-markdown").then(({ AgentMarkdown }) => ({ default: AgentMarkdown })),
);

/** 第一条 Markdown 到达时才加载排版、公式和图表，等待期间正文仍可读。 */
export function AgentMarkdown(props: ComponentProps<typeof Content>): JSX.Element {
  return (
    <Suspense fallback={props.text}>
      <Content {...props} />
    </Suspense>
  );
}
