import type { TSchema } from "typebox";

/** system 工作区契约和工具声明共用生成器，约束只从原 Schema 读取。 */
export function create_schema_renderer(named_schemas: ReadonlyMap<TSchema, string>) {
  // 递归 Schema 的本地定义各生成一个命名类型，`$ref` 只输出类型名，自引用由此停止展开。
  const local_definitions = new Map<string, TSchema>();
  for (const schema of named_schemas.keys()) register_local_definitions(schema);
  const declared = [
    ...named_schemas,
    ...[...local_definitions].map(([name, schema]) => [schema, name] as const),
  ]; // 先输出显式命名类型，再追加递归局部定义。
  return {
    render: render_schema,
    declarations: () =>
      declared
        .map(
          ([schema, name]) =>
            `${schema_comment(schema)}type ${name} = ${render_schema(schema, schema, false)};`,
        )
        .join("\n\n"),
  };

  /** 递归登记 `$defs` 提供的定义，同名定义内容不一致时显式失败。 */
  function register_local_definitions(schema: unknown): void {
    if (typeof schema !== "object" || schema === null) return;
    const defs = (schema as { $defs?: Record<string, TSchema> }).$defs ?? {};
    for (const [name, definition] of Object.entries(defs)) {
      const known = local_definitions.get(name);
      if (known !== undefined && JSON.stringify(known) !== JSON.stringify(definition))
        throw new Error(`Conflicting Workspace schema local definition: ${name}`);
      local_definitions.set(name, definition);
    }
    for (const child of Object.values(schema)) register_local_definitions(child);
  }

  /** 仅展开当前命名类型的定义，其余命名类型使用引用；新增 Schema 结构须同步支持。 */
  function render_schema(schema: TSchema, definition?: TSchema, annotate = true): string {
    const unsupported = Object.keys(schema).find((key) => !SUPPORTED_SCHEMA_KEYS.has(key));
    if (unsupported !== undefined)
      throw new Error(`Unsupported Agent Workspace schema keyword: ${unsupported}`);
    const named = named_schemas.get(schema);
    if (named !== undefined && definition !== schema) return named;
    const comment = annotate ? schema_comment(schema) : "";
    const value = schema as unknown as Record<string, unknown>;
    const ref = value.$ref;
    if (ref !== undefined) {
      // 未经命名 Schema 登记的引用没有对应声明，必须失败而不是输出悬空类型名。
      if (typeof ref !== "string" || !local_definitions.has(ref))
        throw new Error(
          `Unresolved Workspace schema reference: ${typeof ref === "string" ? ref : JSON.stringify(ref)}`,
        );
      return `${comment}${ref}`;
    }
    if (Array.isArray(value.enum))
      return `${comment}(${value.enum.map((entry) => JSON.stringify(entry)).join(" | ")})`;
    if ("const" in value) return `${comment}${JSON.stringify(value.const)}`;
    if (Array.isArray(value.anyOf)) {
      if (value.type !== undefined)
        throw new Error("Workspace schema compositions must use explicit complete branches.");
      const branches = value.anyOf.map((entry: TSchema) => render_schema(entry, definition));
      return branches.some((branch: string) => branch.includes("\n"))
        ? `${comment}(\n${branches.map((branch: string) => indent(`| ${branch}`)).join("\n")}\n)`
        : `${comment}(${branches.join(" | ")})`;
    }
    if (value.type === "string" || value.type === "boolean" || value.type === "null")
      return `${comment}${value.type}`;
    if (value.type === "number" || value.type === "integer") return `${comment}number`;
    if (value.type === "array") {
      // TypeBox 用固定 `items` 数组和 `additionalItems: false` 表示元组。
      if (Array.isArray(value.items)) {
        if (value.additionalItems !== false)
          throw new Error("Workspace tuple must reject additional items.");
        const items = value.items.map((item) => render_schema(item as TSchema, definition));
        return `${comment}[${items.join(", ")}]`;
      }
      return `${comment}Array<${render_schema(value.items as TSchema, definition)}>`;
    }
    if (value.type === "object") {
      const properties = (value.properties ?? {}) as Record<string, TSchema>;
      const required = new Set(Array.isArray(value.required) ? (value.required as string[]) : []);
      const fields = Object.entries(properties).map(
        ([name, property]) =>
          `${named_schemas.has(property) ? "" : schema_comment(property)}${render_property_name(name)}${required.has(name) ? "" : "?"}: ${render_schema(property, definition, false)}`,
      );
      const pattern = value.patternProperties as Record<string, TSchema> | undefined;
      if (pattern !== undefined) {
        const entries = Object.entries(pattern);
        // Type.Record(Type.String(), ...) 使用唯一的任意字符串键模式。
        if (entries.length !== 1 || entries[0]?.[0] !== "^.*$")
          throw new Error("Unsupported Workspace record key pattern.");
        fields.push(`[key: string]: ${render_schema(entries[0][1], definition)}`);
      }
      if (value.additionalProperties === true) fields.push("[key: string]: unknown");
      const object =
        fields.length === 0 ? "" : `{\n${fields.map((field) => indent(`${field};`)).join("\n")}\n}`;
      if (typeof value.additionalProperties === "object" && value.additionalProperties !== null) {
        // 索引约束与字段相交，避免可选字段的隐含 undefined 使声明自身无法编译。
        const additional = `Record<string, ${render_schema(value.additionalProperties as TSchema, definition)}>`;
        return `${comment}${object ? `(${object} & ${additional})` : additional}`;
      }
      return `${comment}${object || "Record<string, never>"}`;
    }
    throw new Error("Unsupported Agent Workspace schema in model description.");
  }
}

/** 渲染为模型可读约束说明的 TypeBox 校验键映射。 */
const SCHEMA_CONSTRAINTS = {
  minimum: "最小值",
  exclusiveMinimum: "大于",
  maximum: "最大值",
  minItems: "最少项数",
  maxItems: "最多项数",
  minLength: "最短字符数",
  maxLength: "最长字符数",
  minProperties: "最少字段数",
  pattern: "字符串格式",
  default: "省略时",
  uniqueItems: "元素唯一",
} as const;
// 未支持的约束必须显式失败，避免模型声明静默丢失实际校验条件。
const SUPPORTED_SCHEMA_KEYS = new Set([
  "type",
  "const",
  "enum",
  "anyOf",
  "items",
  "additionalItems",
  "properties",
  "required",
  "additionalProperties",
  "patternProperties",
  "description",
  "$ref", // 输出本地定义的类型名
  "$defs", // 提供本地定义，不输出为记录字段
  "$id", // 本地定义自带的标识，类型名取自 `$defs` 键
  ...Object.keys(SCHEMA_CONSTRAINTS),
]);

/** 按句与换行展开 JSDoc；仅有一条说明时使用单行注释。 */
function schema_comment(schema: TSchema): string {
  const value = schema as unknown as Record<string, unknown>;
  const parts: string[] = [];
  if (typeof value.description === "string")
    parts.push(
      ...value.description
        .split(/(?<=。)|\r?\n/u)
        .map((part) => part.trim())
        .filter(Boolean),
    );
  if (value.type === "integer") parts.push("整数");
  for (const [key, label] of Object.entries(SCHEMA_CONSTRAINTS)) {
    if (value[key] !== undefined) parts.push(`${label}: ${JSON.stringify(value[key])}`);
  }
  // 转义注释结束符，避免字段说明中的文本改变生成声明的语法。
  const lines = parts.map((part) => part.replaceAll("*/", "*\\/"));
  if (lines.length === 0) return "";
  return lines.length === 1
    ? `/** ${lines[0]} */\n`
    : `/**\n${lines.map((line) => ` * ${line}`).join("\n")}\n */\n`;
}

/** 标识符键保持简洁，其余属性名使用 JSON 字符串语法。 */
function render_property_name(name: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(name) ? name : JSON.stringify(name);
}

/** 递归结果整体缩进，使字段、嵌套结构和注释共享层级。 */
function indent(value: string): string {
  return value
    .split("\n")
    .map((line) => `  ${line}`)
    .join("\n");
}
