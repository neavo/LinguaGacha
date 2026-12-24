import { vi } from "vitest";
import type { NativeFs } from "../native/native-fs";

/** 只拦截指定实例的重命名，测试可在真实移动前后注入失败或取消。 */
export function spy_rename(
  native: NativeFs,
  handler: (from: string, to: string, move: () => Promise<void>) => Promise<void>,
) {
  const rename = native.rename_async.bind(native);
  return vi
    .spyOn(native, "rename_async")
    .mockImplementation((from, to, options) => handler(from, to, () => rename(from, to, options)));
}
