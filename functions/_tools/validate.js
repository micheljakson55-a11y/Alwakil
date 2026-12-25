// Minimal JSON-Schema-subset validator for tool arguments.
//
// Tool arguments come from the model, i.e. from untrusted output: they
// are validated against the tool's declared inputSchema before any
// handler runs, unknown properties are rejected, and the handler only
// ever receives the cleaned copy returned here. Supported keywords:
// type (object/array/string/number/integer/boolean), required,
// properties, additionalProperties:false, items, enum, minLength,
// maxLength, minimum, maximum, minItems, maxItems, pattern.
//
// This is deliberately not a full JSON Schema implementation; tool
// schemas in this folder only use the subset above, and the same
// schema object is sent to Gemini as the function declaration.

import { ToolError } from "./errors.js";

function invalid(path, message) {
  throw new ToolError(400, "invalid_args", `${path}: ${message}`);
}

function typeOf(value) {
  if (Array.isArray(value)) return "array";
  if (value === null) return "null";
  return typeof value;
}

export function validateAgainstSchema(schema, value, path = "args") {
  if (!schema || typeof schema !== "object") return value;

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    invalid(path, `must be one of: ${schema.enum.join(", ")}`);
  }

  const type = schema.type;
  if (type) {
    const actual = typeOf(value);
    const ok =
      type === "integer"
        ? typeof value === "number" && Number.isInteger(value)
        : type === "number"
          ? typeof value === "number" && Number.isFinite(value)
          : actual === type;
    if (!ok) invalid(path, `must be of type ${type}`);
  }

  if (typeof value === "string") {
    if (schema.minLength !== undefined && value.length < schema.minLength) {
      invalid(path, `must be at least ${schema.minLength} characters`);
    }
    if (schema.maxLength !== undefined && value.length > schema.maxLength) {
      invalid(path, `must be at most ${schema.maxLength} characters`);
    }
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) {
      invalid(path, "has an invalid format");
    }
  }

  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) {
      invalid(path, `must be >= ${schema.minimum}`);
    }
    if (schema.maximum !== undefined && value > schema.maximum) {
      invalid(path, `must be <= ${schema.maximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) {
      invalid(path, `must contain at least ${schema.minItems} items`);
    }
    if (schema.maxItems !== undefined && value.length > schema.maxItems) {
      invalid(path, `must contain at most ${schema.maxItems} items`);
    }
    return value.map((item, i) =>
      schema.items
        ? validateAgainstSchema(schema.items, item, `${path}[${i}]`)
        : item
    );
  }

  if (value && typeof value === "object") {
    const properties = schema.properties || {};
    for (const key of schema.required || []) {
      if (value[key] === undefined) invalid(path, `"${key}" is required`);
    }
    const clean = {};
    for (const [key, val] of Object.entries(value)) {
      if (val === undefined) continue;
      if (!(key in properties)) {
        if (schema.additionalProperties === false) {
          invalid(path, `unknown property "${key}"`);
        }
        continue; // drop undeclared properties rather than forward them
      }
      clean[key] = validateAgainstSchema(properties[key], val, `${path}.${key}`);
    }
    return clean;
  }

  return value;
}

// Gemini functionDeclarations accept an OpenAPI-flavoured schema.
// Strip keywords outside Gemini's Schema subset (our validator
// still enforces them server-side) so a declaration is never
// rejected for our own bookkeeping fields — one bad keyword must
// not take down the whole tool-calling turn.
const GEMINI_UNSUPPORTED = new Set([
  "additionalProperties", "minLength", "maxLength", "pattern",
  "minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum",
]);
export function toGeminiParameters(schema) {
  if (!schema || typeof schema !== "object") return { type: "object" };
  const out = {};
  for (const [key, val] of Object.entries(schema)) {
    if (GEMINI_UNSUPPORTED.has(key)) continue;
    if (key === "properties" && val && typeof val === "object") {
      out.properties = Object.fromEntries(
        Object.entries(val).map(([k, v]) => [k, toGeminiParameters(v)])
      );
    } else if (key === "items") {
      out.items = toGeminiParameters(val);
    } else {
      out[key] = val;
    }
  }
  if (!out.type) out.type = "object";
  return out;
}
