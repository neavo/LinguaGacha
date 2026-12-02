import path from "node:path";
import { ModelProviderCatalog } from "../backend/model/model-provider-catalog";

export const providers = new ModelProviderCatalog(path.resolve("builtin/providers"));
