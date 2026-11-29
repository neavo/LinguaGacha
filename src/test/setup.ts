import { afterEach, vi } from "vitest";
import type { AppResources } from "../native/app-resources";

declare module "vitest" {
  /** `globalSetup` 在测试收集前提供只读资源，类型与 Vitest 注入入口保持一致。 */
  export interface ProvidedContext {
    appResources: AppResources;
  }
}

afterEach(() => vi.useRealTimers());
