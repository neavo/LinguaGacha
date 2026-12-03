import { api_fetch } from "@frontend/app/desktop/desktop-api";
import { read_project_language_preference } from "@frontend/features/project-language/project-language-preference";
import type { ProjectLoadPayload } from "./use-project-load";

export function request_temporary_project(): Promise<ProjectLoadPayload> {
  return api_fetch("/api/session/project/create-temporary", {
    languages: read_project_language_preference(),
  });
}
