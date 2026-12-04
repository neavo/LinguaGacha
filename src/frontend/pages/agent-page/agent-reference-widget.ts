import { StateField } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import {
  find_agent_reference_ranges,
  resolve_agent_reference_labels,
  type AgentReference,
} from "@shared/agent-reference";
import { create_reference_icon_svg, format_agent_reference_parts } from "./agent-reference-display";

const references = new WeakMap<HTMLElement, AgentReference>(); // 将引用块 DOM 关联到解析后的引用对象，不缓存易漂移的文档坐标

/** CodeMirror 装饰字段：将正文中的合法引用替换为原子不可分割的内联胶囊。 */
export const mention_tokens_field = StateField.define<DecorationSet>({
  create: (state) => create_tokens(state.doc.toString()),
  update: (tokens, transaction) =>
    transaction.docChanged ? create_tokens(transaction.newDoc.toString()) : tokens,
  provide(field) {
    return [
      EditorView.decorations.from(field),
      EditorView.atomicRanges.of((view) => view.state.field(field)),
    ];
  },
});

/** 从鼠标事件目标向上查找命中的引用块元素。 */
export function find_mention_token(event: MouseEvent): HTMLElement | null {
  return event.target instanceof Element
    ? event.target.closest<HTMLElement>(".agent-mention-token")
    : null;
}

/** 读取引用块 DOM 对应的结构化引用，未登记元素返回 undefined。 */
export function read_token_reference(node: HTMLElement): AgentReference | undefined {
  return references.get(node);
}

/** 浮层打开后文档仍可变化。通过当前 DOM 与装饰字段实时定位该引用块的最新区间。 */
export function resolve_token_range(view: EditorView, node: HTMLElement) {
  if (!view.contentDOM.contains(node)) return null;
  const pos = view.posAtDOM(node);
  const range = read_mention_range(view, pos, 1);
  return range?.from === pos ? range : null;
}

/** 查询光标或悬停位置命中的引用块区间，`side < 0` 时探测位置左侧相邻块。 */
export function read_mention_range(view: EditorView, pos: number, side: -1 | 1) {
  const point = side < 0 ? pos - 1 : pos;
  if (point < 0) return null;
  const iter = view.state.field(mention_tokens_field).iter(point);
  if (iter.value !== null && iter.to === point) iter.next(); // 恰好落在前一块右边界时跳过，避免误判相邻块
  const widget = iter.value?.spec.widget;
  if (iter.from > point || !(widget instanceof MentionTokenWidget)) return null;
  return { from: iter.from, to: iter.to, reference: widget.reference };
}

/** 扫描文档文本并批量构建替换装饰集合。 */
function create_tokens(text: string): DecorationSet {
  const ranges = find_agent_reference_ranges(text);
  const labels = resolve_agent_reference_labels(ranges);
  return Decoration.set(
    ranges.map(({ reference, marker, from, to }, index) =>
      Decoration.replace({
        widget: new MentionTokenWidget(reference, marker, labels[index]!),
        inclusive: false,
      }).range(from, to),
    ),
  );
}

/** 编辑器内联引用块的原生 DOM 挂件，避免为每个引用块挂载独立 React 树。 */
class MentionTokenWidget extends WidgetType {
  private static readonly CURSOR_GAP_PX = 1; // 右侧光标与胶囊边框留出 1px 缝隙避免紧贴

  public readonly reference: AgentReference;
  private readonly marker: string;
  private readonly label: string;

  /** 保存引用对象、原始标记文本与消歧后的展示短名。 */
  constructor(reference: AgentReference, marker: string, label: string) {
    super();
    this.reference = reference;
    this.marker = marker;
    this.label = label;
  }

  /** 原文标记和消歧短名同时一致时复用现有 DOM 节点，保持浮层锚点稳定。 */
  public override eq(widget: WidgetType): boolean {
    return (
      widget instanceof MentionTokenWidget &&
      widget.marker === this.marker &&
      widget.label === this.label
    );
  }

  /** 放行点击和右键事件给编辑器外层处理，屏蔽其余原生事件以免干扰原子块选区。 */
  public override ignoreEvent(event: Event): boolean {
    return event.type !== "mousedown" && event.type !== "click" && event.type !== "contextmenu";
  }

  /** 构造含左侧类型图标与语法壳分段的轻量 DOM 节点，并登记到 WeakMap。 */
  public override toDOM(): HTMLElement {
    const token = document.createElement("span");
    token.className = "agent-mention-token agent-mention-token--interactive";
    token.append(create_reference_icon_svg(this.reference.kind));
    for (const part of format_agent_reference_parts(this.reference, this.label)) {
      if (part.value) {
        const value = document.createElement("span");
        value.className = "agent-mention-token__value";
        value.textContent = part.text;
        token.append(value);
      } else {
        token.append(part.text);
      }
    }
    references.set(token, this.reference);
    return token;
  }

  /** 将块首与块尾的光标坐标对齐到胶囊外缘。 */
  public override coordsAt(dom: HTMLElement, pos: number) {
    const rect = dom.getBoundingClientRect();
    const x = pos === 0 ? rect.left : rect.right + MentionTokenWidget.CURSOR_GAP_PX;
    return { left: x, right: x, top: rect.top, bottom: rect.bottom };
  }
}
