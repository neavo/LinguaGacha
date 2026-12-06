import { Fragment, type ReactElement } from "react";
import { Tooltip, TooltipTrigger, TooltipContent } from "@frontend/widgets/tooltip";

/** 两种菜单保留各自的键盘语义，共用默认项的排序、分隔和说明。 */
export function LevelOptions<Level extends string>(props: {
  levels: readonly Level[];
  item: (level: Level) => ReactElement;
  separator: ReactElement;
  default_hint: string;
}) {
  return props.levels
    .toSorted((a, b) => Number(a === "DEFAULT") - Number(b === "DEFAULT"))
    .map((level, index) => (
      <Fragment key={level}>
        {level === "DEFAULT" ? (
          <>
            {index > 0 && props.separator}
            <Tooltip>
              <TooltipTrigger render={props.item(level)} />
              <TooltipContent side="right">{props.default_hint}</TooltipContent>
            </Tooltip>
          </>
        ) : (
          props.item(level)
        )}
      </Fragment>
    ));
}
