import type { DatabaseSync, StatementSync } from "node:sqlite";

declare module "node:sqlite" {
  // Node 26 已将 `DatabaseSync` / `StatementSync` 更名为 `Database` / `Statement`，待 `@types/node` 跟进后删除本声明。
  export const Database: typeof DatabaseSync;
  export type Database = DatabaseSync;
  export type Statement = StatementSync;
}

declare global {
  interface Uint8ArrayConstructor {
    // Electron 46 / Chromium 160 与 Node 26 已原生支持；为尚未支持 ES2026 的编辑器 TypeScript 服务补齐声明。
    fromBase64(
      string: string,
      options?: {
        alphabet?: "base64" | "base64url" | undefined;
        lastChunkHandling?: "loose" | "strict" | "stop-before-partial" | undefined;
      },
    ): Uint8Array<ArrayBuffer>;
  }

  namespace NodeJS {
    interface ProcessEnv {
      VITE_PUBLIC?: string; // 开发启动时注入，生产环境可按产物位置回退
    }
  }
}
