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

  it("关闭时只读并清报错，开启后拦截非法 JSON、等价免提交、合法对象与空文本按规范提交", async () => {
    container = document.body.appendChild(document.createElement("div"));
    root = createRoot(container);
    const onCommit = vi.fn(async () => true);
    const render = (enabled: boolean) =>
      act(async () =>
        root!.render(
          <RequestJsonCard
            title="Headers"
            description="Desc"
            placeholder="{}"
            invalid_message="invalid-json"
            enabled={enabled}
            value={{ a: 1 }}
            readonly={false}
            onToggle={vi.fn()}
            onCommit={onCommit}
          />,
        ),
      );

    await render(false);
    expect(editor_props?.read_only).toBe(true);
    await render(true);
    await act(async () => editor_props!.on_change("{bad"));
    await act(async () => editor_props!.on_blur?.());
    expect(onCommit).not.toHaveBeenCalled();
    expect(editor_props?.error_message).toBe("invalid-json");

    await render(false);
    expect(editor_props?.error_message).toBeNull();
    await render(true);

    await act(async () => editor_props!.on_change('{"a":1}'));
    await act(async () => editor_props!.on_blur?.());
    expect(onCommit).not.toHaveBeenCalled();

    await act(async () => editor_props!.on_change('{"b":2}'));
    await act(async () => editor_props!.on_blur?.());
    expect(onCommit).toHaveBeenLastCalledWith({ b: 2 });

    await act(async () => editor_props!.on_change("   "));
    await act(async () => editor_props!.on_blur?.());
    expect(onCommit).toHaveBeenLastCalledWith({});
  });
});
