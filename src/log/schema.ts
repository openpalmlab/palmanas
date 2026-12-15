// Validation of whole log lines against spec/log-record.schema.json. The schema
// files in spec/ are the single source; they are loaded once and compiled under
// strict mode, as test/spec-schemas.test.ts does.
import { readdirSync, readFileSync } from "node:fs";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ValidateFunction } from "ajv/dist/2020.js";

const SPEC_DIR = new URL("../../spec/", import.meta.url);
const LOG_RECORD = "log-record.schema.json";
const CITATION = "citation.schema.json";

let compiled: { line: ValidateFunction; citation: ValidateFunction } | undefined;

function load(): { line: ValidateFunction; citation: ValidateFunction } {
  if (compiled) return compiled;
  const ajv = new Ajv2020({ strict: true, allErrors: false });
  for (const f of readdirSync(SPEC_DIR).filter((n) => n.endsWith(".schema.json")).sort()) {
    ajv.addSchema(JSON.parse(readFileSync(new URL(f, SPEC_DIR), "utf8")) as object, f);
  }
  const get = (name: string): ValidateFunction => {
    const v = ajv.getSchema(name);
    if (!v) throw new Error(`schema not loaded: ${name}`);
    return v;
  };
  compiled = { line: get(LOG_RECORD), citation: get(CITATION) };
  return compiled;
}

/** null when the value is a valid log line, otherwise a short reason. */
export function lineSchemaError(value: unknown): string | null {
  const v = load().line;
  if (v(value) === true) return null;
  const e = v.errors?.[0];
  return e ? `${e.instancePath || "/"} ${e.message ?? "invalid"}` : "invalid";
}

/** Syntactic citation check (pattern only; start <= end is checked in code). */
export function citationSchemaOk(value: string): boolean {
  return load().citation(value) === true;
}
