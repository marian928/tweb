import { badRequest } from "../domain/errors.js";

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const POSITIVE_INT = /^[1-9]\d{0,8}$/;

function realDate(text) {
  if (!DATE.test(text)) return false;
  const date = new Date(`${text}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === text;
}

export const field = Object.freeze({
  enumOf: (values, fallback) => ({ kind: "enum", values, fallback }),
  int: (min, max, fallback) => ({ kind: "int", min, max, fallback }),
  date: () => ({ kind: "date" }),
  text: (max) => ({ kind: "text", max }),
});

export function parseQuery(query, schema) {
  const result = {};
  for (const key of Object.keys(query)) {
    if (!Object.hasOwn(schema, key)) throw badRequest("invalid_query", `Unknown query parameter: ${key}`);
  }
  for (const [key, rule] of Object.entries(schema)) {
    const raw = query[key];
    if (raw === undefined) {
      if (rule.fallback !== undefined) result[key] = rule.fallback;
      continue;
    }
    if (typeof raw !== "string" || raw.trim() === "") throw badRequest("invalid_query", `${key} must be a single non-empty value`);
    const value = raw.trim();
    switch (rule.kind) {
      case "enum":
        if (!rule.values.includes(value)) throw badRequest("invalid_query", `${key} must be one of: ${rule.values.join(", ")}`);
        result[key] = value;
        break;
      case "int": {
        const number = Number(value);
        if (!POSITIVE_INT.test(value) || number < rule.min || number > rule.max) {
          throw badRequest("invalid_query", `${key} must be an integer between ${rule.min} and ${rule.max}`);
        }
        result[key] = number;
        break;
      }
      case "date":
        if (!realDate(value)) throw badRequest("invalid_query", `${key} must be a date YYYY-MM-DD`);
        result[key] = value;
        break;
      default:
        if (value.length > rule.max) throw badRequest("invalid_query", `${key} must be at most ${rule.max} characters`);
        result[key] = value;
    }
  }
  return result;
}

export function parseId(value, what) {
  if (typeof value !== "string" || !POSITIVE_INT.test(value)) throw badRequest("invalid_id", `${what} id must be a positive integer`);
  return Number(value);
}
