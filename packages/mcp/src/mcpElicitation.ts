/** Map MCP elicitation onto the existing question UI, with the asking
 * server named so the prompt cannot be mistaken for a CodePilot question. */

import type { QuestionAnswers, QuestionRequest, QuestionSpec } from "@codepilot/contracts/permissions.js";
import type { McpElicitationResult } from "./mcpTypes.js";

const ACCEPT = "Accept";
const DECLINE = "Decline";

type JsonSchema = {
  type?: string | undefined;
  title?: string | undefined;
  description?: string | undefined;
  enum?: unknown[] | undefined;
  default?: unknown | undefined;
  properties?: Record<string, JsonSchema> | undefined;
  required?: string[] | undefined;
};

export interface McpElicitationAsk {
  request: QuestionRequest;
  toResult(answers: QuestionAnswers): McpElicitationResult;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function fieldQuestion(id: string, schema: JsonSchema, required: boolean): QuestionSpec {
  const title = schema.title || id;
  const prompt = schema.description ? `${title}: ${schema.description}` : title;
  const enums = Array.isArray(schema.enum) ? schema.enum.filter((v): v is string => typeof v === "string") : [];
  if (enums.length > 0) {
    return {
      id,
      header: title,
      question: prompt,
      options: enums.map((label) => ({ label })),
    };
  }
  if (schema.type === "boolean") {
    return {
      id,
      header: title,
      question: prompt,
      options: [{ label: "Yes" }, { label: "No" }],
    };
  }
  return {
    id,
    header: title,
    question: required ? prompt : `${prompt} (optional)`,
  };
}

function coerceField(schema: JsonSchema | undefined, raw: string | string[] | undefined): unknown {
  const text = Array.isArray(raw) ? raw[0] : raw;
  if (text === undefined || text === "") return undefined;
  if (schema?.type === "boolean") return text === "Yes" || text === "true";
  if (schema?.type === "number" || schema?.type === "integer") {
    const n = Number(text);
    if (Number.isFinite(n)) return n;
    return schema.default !== undefined ? schema.default : text;
  }
  return text;
}

export function elicitationToAsk(serverName: string, params: unknown): McpElicitationAsk {
  const rec = asRecord(params) ?? {};
  const message = typeof rec.message === "string" ? rec.message : "The server is requesting input.";
  const mode = rec.mode === "url" || typeof rec.url === "string" ? "url" : "form";
  const url = typeof rec.url === "string" ? rec.url : "";
  const schema = (asRecord(rec.requestedSchema) ?? {}) as JsonSchema;
  const properties = schema.properties ?? {};
  const required = new Set(schema.required ?? []);

  const sourceWarning = `Requested by MCP server "${serverName}".`;
  const questions: QuestionSpec[] = [];
  if (mode === "url") {
    questions.push({
      id: "__url__",
      header: `MCP · ${serverName}`,
      question: message,
      warning: url ? `${sourceWarning}\n${url}` : sourceWarning,
      options: [{ label: ACCEPT }, { label: DECLINE }],
    });
  } else {
    const keys = Object.keys(properties);
    if (keys.length === 0) {
      questions.push({
        id: "__confirm__",
        header: `MCP · ${serverName}`,
        question: message,
        warning: sourceWarning,
        options: [{ label: ACCEPT }, { label: DECLINE }],
      });
    } else {
      questions.push({
        id: "__intro__",
        header: `MCP · ${serverName}`,
        question: message,
        warning: sourceWarning,
      });
      for (const key of keys) {
        questions.push(fieldQuestion(key, properties[key] ?? {}, required.has(key)));
      }
    }
  }

  const request: QuestionRequest = {
    requestId: `mcp-elicit-${serverName}`,
    source: { kind: "mcp", server: serverName },
    questions,
  };

  return {
    request,
    toResult(answers: QuestionAnswers): McpElicitationResult {
      if (Object.keys(answers).length === 0) return { action: "cancel" };
      if (mode === "url") {
        const choice = answers.__url__;
        const label = Array.isArray(choice) ? choice[0] : choice;
        if (label === ACCEPT) return { action: "accept" };
        if (label === DECLINE) return { action: "decline" };
        return { action: "cancel" };
      }
      if (questions[0]?.id === "__confirm__") {
        const choice = answers.__confirm__;
        const label = Array.isArray(choice) ? choice[0] : choice;
        if (label === ACCEPT) return { action: "accept", content: {}, data: {} };
        if (label === DECLINE) return { action: "decline" };
        return { action: "cancel" };
      }
      const data: Record<string, unknown> = {};
      for (const key of Object.keys(properties)) {
        const schema = properties[key];
        const value = coerceField(schema, answers[key]);
        if (value !== undefined) data[key] = value;
        else if (schema && "default" in schema) data[key] = schema.default;
      }
      return { action: "accept", content: data, data };
    },
  };
}

export async function handleMcpElicitation(
  serverName: string,
  params: unknown,
  askUser: (req: QuestionRequest) => Promise<QuestionAnswers>,
): Promise<McpElicitationResult> {
  const ask = elicitationToAsk(serverName, params);
  try {
    const answers = await askUser(ask.request);
    return ask.toResult(answers);
  } catch {
    return { action: "cancel" };
  }
}
