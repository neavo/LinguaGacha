import type { FontSizePreference } from "@frontend/app/appearance/appearance-context";
import type { ResolvedThemeMode } from "@gui/bridge-types";
import {
  createMermaidPlugin,
  type DiagramPlugin,
  type MermaidConfig,
  type MermaidInstance,
} from "@streamdown/mermaid";

const MAX_CACHED_DIAGRAMS = 64;
const MERMAID_NODE_RADIUS = 4;
const MERMAID_EDGE_LABEL_RADIUS = 3;

// 节点和连线几何不在 Mermaid 主题变量中，通过官方 themeCSS 保留应用图表样式。
const MERMAID_THEME_CSS = `
  .node rect.basic.label-container,
  .cluster rect {
    rx: ${MERMAID_NODE_RADIUS}px;
    ry: ${MERMAID_NODE_RADIUS}px;
  }
  .edgePath .path,
  .flowchart-link {
    stroke-linecap: round;
    stroke-linejoin: round;
  }
  .edgeLabel rect {
    rx: ${MERMAID_EDGE_LABEL_RADIUS}px;
    ry: ${MERMAID_EDGE_LABEL_RADIUS}px;
  }
`;

type CachedSvg = Readonly<{ render_id: string; svg: string }>;

const plugins = new Map<string, DiagramPlugin>();
const svg_cache = new Map<string, Promise<CachedSvg>>();

/** 同一外观只创建一个 Mermaid 插件；真正出现图表时才读取已投影的 CSS 令牌。 */
export function get_agent_mermaid_plugin(
  theme: ResolvedThemeMode,
  font_size: FontSizePreference,
): DiagramPlugin {
  const appearance_key = `${theme}:${font_size}`;
  const existing = plugins.get(appearance_key);
  if (existing !== undefined) return existing;

  let mermaid: MermaidInstance | null = null;
  const render_with_config = async (
    id: string,
    chart: string,
    override_config?: MermaidConfig,
  ): Promise<{ svg: string }> => {
    mermaid ??= createMermaidPlugin({ config: build_mermaid_config(theme) }).getMermaid();
    const cache_scope =
      override_config === undefined
        ? appearance_key
        : `${appearance_key}\0${JSON.stringify(override_config)}`;
    const cache_key = `${cache_scope}\0${chart}`;
    let pending = svg_cache.get(cache_key);
    if (pending === undefined) {
      const renderer = mermaid;
      // Mermaid 底层是模块级单例；旧外观实例再次渲染前先恢复自身主题配置。
      renderer.initialize(override_config ?? {});
      pending = renderer
        .render(id, chart)
        .then(({ svg }) => ({ render_id: id, svg }))
        .catch((error: unknown) => {
          svg_cache.delete(cache_key);
          throw error;
        });
      svg_cache.set(cache_key, pending);
      trim_svg_cache();
    } else {
      svg_cache.delete(cache_key);
      svg_cache.set(cache_key, pending);
    }
    const cached = await pending;
    return {
      svg: cached.render_id === id ? cached.svg : cached.svg.replaceAll(cached.render_id, id),
    };
  };

  const default_instance: MermaidInstance = {
    initialize(config) {
      mermaid?.initialize(config);
    },
    render: (id, chart) => render_with_config(id, chart),
  };

  const plugin: DiagramPlugin = {
    name: "mermaid",
    type: "diagram",
    language: "mermaid",
    getMermaid(config) {
      if (config === undefined) return default_instance;
      return {
        initialize(next_config) {
          mermaid?.initialize(next_config);
        },
        render: (id, chart) => render_with_config(id, chart, config),
      };
    },
  };
  plugins.set(appearance_key, plugin);
  return plugin;
}

/** 图表配色消费应用令牌，正文标准字号沿用根级 `--ui-font-size-13` 基线差值。 */
function build_mermaid_config(theme: ResolvedThemeMode): MermaidConfig {
  const style = getComputedStyle(document.documentElement);
  const token = (name: string): string => style.getPropertyValue(name).trim();
  const base_font_size = Number.parseFloat(style.getPropertyValue("--ui-font-size-base"));
  const font_size = Number.isFinite(base_font_size) ? `${base_font_size - 1}px` : undefined;
  return {
    theme: "base",
    fontFamily: "var(--ui-font-family-base)",
    themeCSS: MERMAID_THEME_CSS,
    flowchart: { curve: "rounded" },
    themeVariables: {
      darkMode: theme === "dark",
      background: token("--popover"),
      primaryColor: token("--popover"),
      primaryTextColor: token("--foreground"),
      primaryBorderColor: token("--border"),
      secondaryColor: token("--accent"),
      tertiaryColor: token("--secondary"),
      lineColor: token("--muted-foreground"),
      arrowheadColor: token("--muted-foreground"),
      clusterBkg: token("--background"),
      clusterBorderColor: token("--border"),
      edgeLabelBackground: token("--background"),
      titleColor: token("--foreground"),
      strokeWidth: 1,
      fontFamily: "var(--ui-font-family-base)",
      ...(font_size !== undefined && { fontSize: font_size }),
    },
  };
}

function trim_svg_cache(): void {
  while (svg_cache.size > MAX_CACHED_DIAGRAMS) {
    const oldest = svg_cache.keys().next().value;
    if (oldest === undefined) return;
    svg_cache.delete(oldest);
  }
}
