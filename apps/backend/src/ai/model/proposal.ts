import type { ToolDefinition } from "./contracts";

import { AiError } from "../ai.types";

export interface ProposalOptions {
  firstDraft?: boolean;
  programBlocks?: boolean;
  concise?: boolean;
  fields?: string[];
  required?: string[];
  files?: string[];
  check?: (proposal: Record<string, unknown>) => void;
}

type Shape = {
  type: string;
  enum?: (string | number)[];
  nullable?: boolean;
  properties?: Record<string, Shape>;
  required?: string[];
  items?: Shape;
  minItems?: number;
  maxItems?: number;
};

// Keep the actual parser, including byte, pattern, range and authorization checks, on the server.
function wire(schema: Shape): object {
  const { type, nullable, properties, required, items } = schema;
  return {
    type: nullable ? [type, "null"] : type,
    ...(schema.enum && { enum: schema.enum }),
    ...(items && { items: wire(items), minItems: schema.minItems, maxItems: schema.maxItems }),
    ...(properties && {
      properties: Object.fromEntries(Object.entries(properties).map(([k, v]) => [k, wire(v)])),
      required: required ?? [],
      additionalProperties: false
    })
  };
}

export function proposalTools(tools: ToolDefinition[], head: string, options: ProposalOptions): ToolDefinition[] {
  // Before a traditional author has listed or written anything, no
  // authorized artifact handles exist for read, patch or experiment calls.
  return tools
    .filter(
      t =>
        !options.firstDraft ||
        ["list_files", "search_files", "write_file", "submit_artifacts", "request_review"].includes(t.name)
    )
    .map(tool => {
      const submit = tool.name === "submit_artifacts";
      const review = tool.name === "request_review";
      const shape: Shape = structuredClone(tool.schema) as Shape;
      if (submit || review) {
        const allowed = submit ? options.fields : ["ambiguity", "alternatives"];
        for (const key of Object.keys(shape.properties))
          if (key === "manifest" || (allowed && !allowed.includes(key))) delete shape.properties[key];
        if (submit && options.concise) {
          delete shape.properties.algorithm;
          delete shape.properties.invariants;
        }
        shape.required = [
          ...new Set([
            ...shape.required.filter(k => k in shape.properties),
            ...(submit ? (options.required ?? []) : [])
          ])
        ];
        if (submit && options.files?.length) {
          const { files } = shape.properties;
          files.items.properties.name.enum = options.files;
          files.maxItems = options.files.length;
          files.minItems = shape.properties.targets ? options.files.length - 4 + 1 : options.files.length;
        }
        if (submit && shape.properties.cases) {
          delete shape.properties.cases.items.properties.edges;
          delete shape.properties.cases.items.properties.bounds;
        }
      }
      return {
        name: tool.name,
        description: submit ? "Propose for verification." : tool.description,
        schema: wire(shape) as ToolDefinition["schema"],
        parse(value) {
          if (review) return tool.parse({ ...value, evidence: [] });
          if (!submit) return tool.parse(value);
          const parsed = tool.parse({
            ...value,
            manifest: head,
            ...(options.files?.length === 0 && { files: [] }),
            ...(options.concise && { algorithm: "Not applicable", invariants: "Not applicable" })
          });
          if (
            (parsed.cases as Record<string, unknown>[] | undefined)?.some(item => "bounds" in item || "edges" in item)
          )
            throw new AiError("INVALID_TOOL_CALL");
          if (options.files && (parsed.files as { name: string }[]).some(f => !options.files.includes(f.name)))
            throw new AiError("INVALID_TOOL_CALL");
          options.check?.(parsed);
          return parsed;
        }
      };
    });
}

function notation(schema: Shape): string {
  const { type, properties, required = [], items } = schema;
  if (schema.enum) return schema.enum.join("|");
  if (items) return `[${notation(items)}]`;
  if (!properties) return Array.isArray(type) ? type.join("|") : type;
  const fields = Object.entries(properties).map(([k, v]) => `${k + (required.includes(k) ? "" : "?")}:${notation(v)}`);
  const text = `{${fields.join(",")}}`;
  return text === "{id:string,revision:integer,digest:string}" ? "Ref" : text;
}

export function signatures(tools: ToolDefinition[]) {
  const lines = tools.map(t => t.name + notation(t.schema as Shape));
  const refs = lines.some(l => l.includes("Ref"));
  return ["? optional.", ...(refs ? ["Ref={id:string,revision:integer,digest:string}."] : []), ...lines].join("\n");
}
