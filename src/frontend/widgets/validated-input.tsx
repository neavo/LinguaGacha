import { type ComponentProps, type ReactNode, useEffect, useId, useState } from "react";
import { Tooltip as BaseTooltip } from "@base-ui/react/tooltip";
import type { FieldValidationInput } from "./use-field-validation";
import { TriangleAlert } from "lucide-react";
import {
  InputGroup,
  InputGroupAddon,
  InputGroupButton,
  InputGroupInput,
  InputGroupText,
} from "@frontend/shadcn/input-group";
import { Tooltip, TooltipContent, TooltipTrigger } from "@frontend/shadcn/tooltip";
import "@frontend/widgets/validated-input.css";

/** 提交被拦截时主动展开提示，实时校验沿用图标自身的悬停和聚焦交互。 */
export function FieldErrorAddon({ message, reveal = 0 }: { message: string; reveal?: number }) {
  const [handle] = useState(() => BaseTooltip.createHandle());
  const id = useId();
  useEffect(() => {
    if (!reveal) return;
    handle.open(id);
    const dismiss = () => handle.close();
    document.addEventListener("input", dismiss, { capture: true, once: true });
    return () => document.removeEventListener("input", dismiss, true);
  }, [handle, id, reveal]);
  return (
    <Tooltip handle={handle}>
      <TooltipTrigger
        id={id}
        render={
          <InputGroupButton
            size="icon-xs"
            aria-label={message}
            className="validated-input__warning"
          >
            <TriangleAlert />
          </InputGroupButton>
        }
      />
      <TooltipContent side="bottom">{message}</TooltipContent>
    </Tooltip>
  );
}

type Props = ComponentProps<typeof InputGroupInput> &
  Omit<FieldValidationInput, "ref"> & {
    suffix?: ReactNode;
  };

/** 输入框、错误原因和固定后缀共用一行，输入焦点仍由字段持有。 */
export function ValidatedInput({ error_message, reveal, className, suffix, ...input }: Props) {
  return (
    <InputGroup className={className}>
      <InputGroupInput {...input} aria-invalid={error_message ? true : undefined} />
      {(error_message || suffix) && (
        <InputGroupAddon align="inline-end">
          {error_message && <FieldErrorAddon message={error_message} reveal={reveal} />}
          {suffix && <InputGroupText>{suffix}</InputGroupText>}
        </InputGroupAddon>
      )}
    </InputGroup>
  );
}
