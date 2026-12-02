import { type JSX, type ReactNode } from "react";

import type { ModelGroup } from "@domain/model";
import { useI18n } from "@frontend/app/locale/locale-context";
import { MODEL_GROUP_TITLE_KEY } from "@frontend/features/model-selection/model-selection-meta";
import { Card, CardContent } from "@frontend/shadcn/card";

type ModelCategoryCardProps = {
  group: ModelGroup;
  add_action: ReactNode;
  children: ReactNode;
};

/** 展示单个模型分类，跨区拖拽与自定义组排序由页面统一协调。 */
export function ModelCategoryCard(props: ModelCategoryCardProps): JSX.Element {
  const { t } = useI18n();

  return (
    <Card className="model-page__category-card">
      <CardContent className="model-page__category-card-content">
        <header className="model-page__category-header">
          <div className="model-page__category-main">
            <div
              className="model-page__category-accent"
              style={{ backgroundColor: `var(--model-page-accent-${props.group})` }}
              aria-hidden="true"
            />
            <div className="model-page__category-copy">
              <h2 className="model-page__category-title font-medium">
                {t(MODEL_GROUP_TITLE_KEY[props.group])}
              </h2>
              <p className="model-page__category-description">
                {t(`model_page.category.${props.group}.description`)}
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
