import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";

import { RequestJsonCard } from "./request-json-editor";

let editor_props: {
  value: string;
  error_message: string | null;
  read_only: boolean;
  on_change: (text: string) => void;
  on_blur?: () => void;
} | null = null;

vi.mock("@frontend/widgets/app-editor/app-editor", () => ({
  AppEditor: (props: NonNullable<typeof editor_props>) => {
    editor_props = props;
    return <textarea readOnly={props.read_only} value={props.value} onChange={() => {}} />;
  },
}));

vi.mock("@frontend/widgets/boolean-segmented-toggle", () => ({
  BooleanSegmentedToggle: (props: { value: boolean; on_value_change: (v: boolean) => void }) => (
    <button type="button" onClick={() => props.on_value_change(!props.value)}>
      {String(props.value)}
    </button>
  ),
}));

describe("RequestJsonCard", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

  afterEach(async () => {
    await act(async () => root?.unmount());
    container?.remove();
    container = null;
    root = null;
    editor_props = null;
  });

  async function render_card(overrides: Partial<Parameters<typeof RequestJsonCard>[0]> = {}) {
    if (!container) {
      container = document.createElement("div");
      document.body.append(container);
      root = createRoot(container);
    }
    const onToggle = overrides.onToggle ?? vi.fn();
    const onCommit = overrides.onCommit ?? vi.fn(async () => true);
    await act(async () =>
      root!.render(
        <RequestJsonCard
          title="Headers"
          description="Desc"
          placeholder="{}"
          invalid_message="invalid-json"
          enabled={true}
          value={{}}
          readonly={false}
          onToggle={onToggle}
          onCommit={onCommit}
          {...overrides}
        />,
      ),
    );
    return { onToggle, onCommit };
  }

  it("开关关闭时常驻渲染只读编辑器，开启后拦截非法 JSON 并保留草稿，再关闭时清除报错", async () => {
    await render_card({ enabled: false, value: { a: 1 } });
    expect(editor_props?.read_only).toBe(true);
    expect(editor_props?.value).toBe('{\n  "a": 1\n}');

    const { onCommit } = await render_card({ enabled: true, value: { a: 1 } });
    expect(editor_props?.read_only).toBe(false);

    await act(async () => editor_props!.on_change("{bad"));
    await act(async () => editor_props!.on_blur?.());
    expect(onCommit).not.toHaveBeenCalled();
    expect(editor_props?.error_message).toBe("invalid-json");
    expect(editor_props?.value).toBe("{bad");

    await render_card({ enabled: false, value: { a: 1 } });
    expect(editor_props?.read_only).toBe(true);
    expect(editor_props?.error_message).toBeNull();
    expect(editor_props?.value).toBe('{\n  "a": 1\n}');
  });

  it("合法 JSON 格式化提交，等价基线免提交，空文本提交空对象", async () => {
    const { onCommit } = await render_card({ enabled: true, value: { a: 1 } });

    // 等价格式变更不重复提交
    await act(async () => editor_props!.on_change('{"a":1}'));
    await act(async () => editor_props!.on_blur?.());
    expect(onCommit).not.toHaveBeenCalled();

    // 有效新对象提交
    await act(async () => editor_props!.on_change('{"b":2}'));
    await act(async () => editor_props!.on_blur?.());
    expect(onCommit).toHaveBeenLastCalledWith({ b: 2 });

    // 空文本等价于清空对象
    await act(async () => editor_props!.on_change("   "));
    await act(async () => editor_props!.on_blur?.());
    expect(onCommit).toHaveBeenLastCalledWith({});
  });
});
