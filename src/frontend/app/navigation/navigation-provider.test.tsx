import { type JSX, act } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";

import { AppNavigationProvider } from "@frontend/app/navigation/navigation-provider";
import { useAppNavigation } from "@frontend/app/navigation/navigation-context";

/** 通过公开导航接口观察路由和跨页请求。 */
function NavigationProbe(): JSX.Element {
  const navigation = useAppNavigation();
  return (
    <>
      <output>
        {navigation.selected_route}:{navigation.proofreading_lookup_intent?.keyword ?? "none"}:
        {navigation.proofreading_lookup_intent?.scope ?? "none"}:
        {navigation.skill_lookup_intent?.name ?? "none"}:
        {navigation.files_lookup_intent?.file_path ?? "none"}
      </output>
      <button onClick={() => navigation.navigate_to_route("files")}>导航</button>
      <button
        onClick={() =>
          navigation.push_proofreading_lookup_intent({
            keyword: "角色名",
            is_regex: false,
            scope: "src",
          })
        }
      >
        查找
      </button>
      <button onClick={navigation.clear_proofreading_lookup_intent}>清除</button>
      <button onClick={() => navigation.navigate_to_agent({ text: "安装技能" })}>安装</button>
      <button onClick={navigation.clear_agent_input_request}>消费输入请求</button>
      <button onClick={() => navigation.navigate_to_skill("review")}>技能</button>
      <button onClick={navigation.clear_skill_lookup_intent}>清技能</button>
      <button onClick={() => navigation.navigate_to_file("data/a.json")}>文件</button>
      <button onClick={navigation.clear_files_lookup_intent}>清文件</button>
      <span>{navigation.agent_input_request?.text}</span>
    </>
  );
}

describe("AppNavigationProvider", () => {
  it("传递导航请求并按工程隔离文件与校对查找意图", async () => {
    const navigate_to_route = vi.fn();
    const clear_agent_input_request = vi.fn();
    const container = document.createElement("div");
    const root = createRoot(container);
    const render = async (project_id: string) => {
      await act(async () => {
        root.render(
          <AppNavigationProvider
            project_id={project_id}
            selected_route="agent"
            navigate_to_route={navigate_to_route}
            agent_input_request={{ text: "审校请求" }}
            clear_agent_input_request={clear_agent_input_request}
          >
            <NavigationProbe />
          </AppNavigationProvider>,
        );
      });
    };
    await render("project-a");

    const buttons = container.querySelectorAll("button");
    await act(async () => buttons[0]?.click());
    expect(navigate_to_route).toHaveBeenCalledWith("files");

    await act(async () => buttons[1]?.click());
    expect(container.querySelector("output")?.textContent).toBe("agent:角色名:src:none:none");

    await act(async () => buttons[2]?.click());
    expect(container.querySelector("output")?.textContent).toBe("agent:none:none:none:none");

    await act(async () => buttons[3]?.click());
    expect(navigate_to_route).toHaveBeenLastCalledWith("agent", {
      text: "安装技能",
    });
    expect(container.querySelector("span")?.textContent).toBe("审校请求");
    await act(async () => buttons[4]?.click());
    expect(clear_agent_input_request).toHaveBeenCalledOnce();

    // 技能意图全局生效，文件意图随工程切换隔离。
    await act(async () => buttons[5]?.click());
    await act(async () => buttons[7]?.click());
    expect(navigate_to_route).toHaveBeenCalledWith("skills");
    expect(navigate_to_route).toHaveBeenCalledWith("files");
    expect(container.querySelector("output")?.textContent).toBe(
      "agent:none:none:review:data/a.json",
    );
    await render("project-b");
    expect(container.querySelector("output")?.textContent).toBe("agent:none:none:review:none");
    await act(async () => buttons[6]?.click());
    await render("project-a");
    await act(async () => buttons[8]?.click());
    expect(container.querySelector("output")?.textContent).toBe("agent:none:none:none:none");

    await act(async () => root.unmount());
  });
});
