import { pointerIntersection } from "@dnd-kit/collision";
import { useDroppable } from "@dnd-kit/react";
import { Fragment, type JSX, type ReactNode } from "react";

import { LLM_SELECTION_TARGETS, type ModelGroup } from "@domain/model";
import { useI18n } from "@frontend/app/locale/locale-context";
import { Card, CardContent } from "@frontend/widgets/card/card";

const GROUP_DROP_PRIORITY = 0; // 低于芯片自身的 pointerIntersection (High)，仅承接卡片内间隙与折行留白。
const USAGES_PLACEHOLDER = "{USAGES}"; // 模型分类说明中的用途列表插槽。

type ModelCategoryCardProps = {
  group: ModelGroup | "search";
  drag_disabled: boolean;
  add_action?: ReactNode;
  children: ReactNode;
};

/** 展示单个模型分类，卡片主体作为低优先级同组容器承接芯片间隙与折行留白。 */
export function ModelCategoryCard(props: ModelCategoryCardProps): JSX.Element {
  const { t } = useI18n();
  const { ref } = useDroppable({
    id: `group:${props.group}`,
    // 仅兜底同组指针拖拽在卡片间隙与折行留白上的归属，避免参与键盘排序的最近角竞争。
    accept: (source) =>
      source.type === props.group &&
      !(source.manager?.dragOperation.activatorEvent instanceof KeyboardEvent),
    collisionDetector: pointerIntersection,
    collisionPriority: GROUP_DROP_PRIORITY,
    disabled: props.drag_disabled,
    data: { group: props.group },
  });

  const description_text = t(`model_page.category.${props.group}.description`);
  const [prefix, suffix] = description_text.split(USAGES_PLACEHOLDER); // 含 {USAGES} 的分组说明在插槽处内嵌着色用途列表

  return (
    <Card className="model-page__category-card">
      <CardContent ref={ref} className="model-page__category-card-content">
        <header className="model-page__category-header">
          <div className="model-page__category-main">
            <div
              className="model-page__category-accent"
              style={{ backgroundColor: `var(--model-page-accent-${props.group})` }}
              aria-hidden="true"
            />
            <div className="model-page__category-copy">
              <h2 className="model-page__category-title font-medium">
                {t(`app.model.group.${props.group}`)}
              </h2>
              <p className="model-page__category-description">
                {suffix === undefined ? (
                  description_text
                ) : (
                  <>
                    {prefix}
                    {LLM_SELECTION_TARGETS.map((usage, index) => (
                      <Fragment key={usage}>
                        {index > 0 ? " · " : null}
                        <span className="model-page__category-usage" data-usage={usage}>
                          {t(`app.model.usage.${usage}`)}
                        </span>
                      </Fragment>
                    ))}
                    {suffix}
                  </>
                )}
              </p>
            </div>
          </div>
          <div className="model-page__category-action">{props.add_action}</div>
        </header>

        <div className="model-page__flow-list">{props.children}</div>
      </CardContent>
    </Card>
  );
}
