/**
 * Recorta query_record_get para que quepa en el presupuesto de un resultado de
 * herramienta. OpenClaw corta cualquier resultado de mas de ~64.000 caracteres,
 * y un registro con una tabla grande (repeater) puede pesar 250.000: el agente
 * leia solo el principio y no tenia como pedir el resto.
 *
 * Reglas:
 * - `fields` deja solo esos slugs.
 * - `rows_field` pagina las filas de un campo lista con rows_offset/rows_limit.
 * - Si aun asi no cabe, se omite `raw` (repite los mismos valores) y las listas
 *   mas grandes devuelven solo las filas que caben, con next_rows_offset para
 *   seguir. Nunca se recorta en silencio: cada recorte queda marcado.
 */

export const RECORD_GET_MAX_CHARS = 48_000;
export const DEFAULT_ROWS_LIMIT = 100;
export const MAX_ROWS_LIMIT = 500;

export type RecordShapeOptions = {
  fields?: string[];
  rows_field?: string;
  rows_offset?: number;
  rows_limit?: number;
  maxChars?: number;
};

type RecordField = {
  slug?: unknown;
  value?: unknown;
  rows_total?: number;
  rows_offset?: number;
  rows_returned?: number;
  next_rows_offset?: number | null;
  [key: string]: unknown;
};

type RecordPayload = {
  fields?: RecordField[];
  raw?: Record<string, unknown>;
  [key: string]: unknown;
};

function size(value: unknown): number {
  return JSON.stringify(value)?.length ?? 0;
}

function markPage(field: RecordField, rows: unknown[], offset: number, returned: number): void {
  field.value = rows.slice(offset, offset + returned);
  field.rows_total = rows.length;
  field.rows_offset = offset;
  field.rows_returned = returned;
  field.next_rows_offset = offset + returned < rows.length ? offset + returned : null;
}

/** Cuantas filas desde `offset` caben en `budget` caracteres (al menos una). */
function rowsThatFit(rows: unknown[], offset: number, budget: number): number {
  let used = 2;
  let count = 0;
  for (let i = offset; i < rows.length; i += 1) {
    used += size(rows[i]) + 1;
    if (used > budget && count > 0) break;
    count += 1;
  }
  return count;
}

export function shapeRecordResult(body: unknown, options: RecordShapeOptions = {}): unknown {
  if (!body || typeof body !== "object") return body;
  const outer = body as { record?: unknown; [key: string]: unknown };
  if (!outer.record || typeof outer.record !== "object") return body;
  const record: RecordPayload = { ...(outer.record as RecordPayload) };
  const result: Record<string, unknown> = { ...outer, record };
  const maxChars = options.maxChars ?? RECORD_GET_MAX_CHARS;
  const notes: string[] = [];
  const pages = new Map<RecordField, { rows: unknown[]; offset: number }>();
  let fields = Array.isArray(record.fields) ? record.fields.map((f) => ({ ...f })) : [];

  if (options.fields?.length) {
    const wanted = new Set(options.fields);
    const missing = options.fields.filter((slug) => !fields.some((f) => f.slug === slug));
    fields = fields.filter((f) => typeof f.slug === "string" && wanted.has(f.slug));
    if (record.raw && typeof record.raw === "object") {
      record.raw = Object.fromEntries(Object.entries(record.raw).filter(([slug]) => wanted.has(slug)));
    }
    if (missing.length) result.fields_not_found = missing;
  }

  if (options.rows_field) {
    const target = fields.find((f) => f.slug === options.rows_field);
    if (!target) {
      result.rows_field_error = `El registro no tiene el campo ${options.rows_field}.`;
    } else if (!Array.isArray(target.value)) {
      result.rows_field_error = `El campo ${options.rows_field} no es una lista de filas.`;
    } else {
      const rows = target.value;
      const offset = Math.min(Math.max(0, options.rows_offset ?? 0), rows.length);
      const limit = Math.min(Math.max(1, options.rows_limit ?? DEFAULT_ROWS_LIMIT), MAX_ROWS_LIMIT);
      markPage(target, rows, offset, Math.min(limit, rows.length - offset));
      pages.set(target, { rows, offset });
      // La pagina ya va en fields; raw repetiria la lista completa.
      if (record.raw && typeof record.raw === "object" && options.rows_field in record.raw) {
        const { [options.rows_field]: _omit, ...rest } = record.raw;
        record.raw = rest;
      }
    }
  }
  record.fields = fields;

  if (size(result) > maxChars && record.raw !== undefined) {
    delete record.raw;
    result.raw_omitted = true;
    notes.push("Se omitio raw porque repite los mismos valores de fields.");
  }

  if (size(result) > maxChars) {
    // Recorta primero las listas mas grandes, solo hasta lo que cabe.
    const lists = fields
      .filter((f) => Array.isArray(f.value))
      .sort((a, b) => size(b.value) - size(a.value));
    for (const field of lists) {
      const overflow = size(result) - maxChars;
      if (overflow <= 0) break;
      const page = pages.get(field) ?? { rows: field.value as unknown[], offset: 0 };
      const budget = Math.max(0, size(field.value) - overflow - 1_000);
      const current = (field.value as unknown[]).length;
      markPage(field, page.rows, page.offset, Math.min(current, rowsThatFit(page.rows, page.offset, budget)));
    }
    const paged = fields.filter((f) => f.next_rows_offset != null).map((f) => f.slug);
    if (paged.length) {
      notes.push(
        `Lista incompleta en ${paged.join(", ")}: lee las demas filas con rows_field=<slug> y rows_offset=next_rows_offset hasta que next_rows_offset sea null.`,
      );
    }
  }

  if (size(result) > maxChars) {
    notes.push("Sigue siendo grande: pide solo los campos necesarios con fields.");
  }
  if (notes.length) result.truncation = notes.join(" ");
  return result;
}
