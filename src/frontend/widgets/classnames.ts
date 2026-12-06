import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/** 合并条件类名并按 Tailwind 冲突规则保留后者。 */
export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}
