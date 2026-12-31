import fs from "node:fs";

// Manifest v1 is defined by ../../manifest/schema.json alone. This reads that
// file, so the doctor needs no install. A keyword it does not know is an
// error, never a pass: a schema change turns this red instead of lax.
export const MANIFEST_MAX_BYTES = 65_536;
const SCHEMA = new URL("../../manifest/schema.json", import.meta.url);
const KEYWORDS = new Set([
  "$schema", "definitions", "$ref", "type", "const", "enum", "pattern", "maxLength", "required",
  "properties", "additionalProperties", "items", "minItems", "maxItems", "uniqueItems", "oneOf",
]);
const TYPES = {
  object: (value) => value !== null && typeof value === "object" && !Array.isArray(value),
  array: Array.isArray,
  string: (value) => typeof value === "string",
  boolean: (value) => typeof value === "boolean",
};
const canonical = (value) =>
  JSON.stringify(value, (_, item) =>
    TYPES.object(item) ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : 1))) : item);
const distinct = (items) => new Set(items.map(canonical)).size === items.length;

function matches(value, rule, root) {
  const unknown = Object.keys(rule).find((key) => !KEYWORDS.has(key));
  if (unknown || (rule.type !== undefined && !Object.hasOwn(TYPES, rule.type)) ||
      (rule.additionalProperties !== undefined && rule.additionalProperties !== false))
    throw new TypeError("Unsupported manifest schema keyword");
  if (rule.$ref) {
    const name = /^#\/definitions\/([a-z]+)$/.exec(rule.$ref)?.[1];
    if (!name || !Object.hasOwn(root.definitions ?? {}, name)) throw new TypeError("Unsupported manifest schema keyword");
    return matches(value, root.definitions[name], root);
  }
  if (rule.oneOf && rule.oneOf.filter((option) => matches(value, option, root)).length !== 1) return false;
  if (rule.type && !TYPES[rule.type](value)) return false;
  if ("const" in rule && value !== rule.const) return false;
  if (rule.enum && !rule.enum.includes(value)) return false;
  if (typeof value === "string" &&
      ((rule.maxLength !== undefined && [...value].length > rule.maxLength) ||
       (rule.pattern !== undefined && !new RegExp(rule.pattern, "u").test(value)))) return false;
  if (Array.isArray(value))
    return !(value.length < (rule.minItems ?? 0) || value.length > (rule.maxItems ?? Infinity) ||
      (rule.uniqueItems && !distinct(value)) ||
      (rule.items && !value.every((item) => matches(item, rule.items, root))));
  if (TYPES.object(value)) {
    const properties = rule.properties ?? {};
    return !((rule.required ?? []).some((key) => !Object.hasOwn(value, key)) ||
      (rule.additionalProperties === false && Object.keys(value).some((key) => !Object.hasOwn(properties, key))) ||
      Object.keys(properties).some((key) => Object.hasOwn(value, key) && !matches(value[key], properties[key], root)));
  }
  return true;
}

export function validateManifest(value, schema = JSON.parse(fs.readFileSync(SCHEMA, "utf8"))) {
  const unique = (items, key) => new Set(items.map((item) => item[key])).size === items.length;
  if (!matches(value, schema, schema) || !unique(value.capabilities, "operation") || !unique(value.config, "key"))
    throw new TypeError("Invalid connector manifest");
  return value;
}

// Plain JSON only, size checked before parsing. An adapter is never imported to read its manifest.
export function readManifest(path) {
  const raw = fs.readFileSync(path);
  if (raw.length > MANIFEST_MAX_BYTES) throw new TypeError("Invalid connector manifest");
  return validateManifest(JSON.parse(raw.toString("utf8")));
}
