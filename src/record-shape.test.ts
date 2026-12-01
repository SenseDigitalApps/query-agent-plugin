import { describe, expect, it } from "vitest";
import { shapeRecordResult } from "./record-shape.js";

function bigRecord(rows = 2000) {
  const list = Array.from({ length: rows }, (_, i) => ({ fila: i, nombre: `PERSONA ${i}`, turno: "06:00-14:00" }));
  return {
    ok: true,
    tenant: "public",
    record: {
      id: 126389,
      title: "Noviembre",
      fields: [
        { slug: "estado", label: "Estado", type: "status", value: "Activo" },
        { slug: "rep_empleados", label: "Empleados", type: "repeater", value: list },
      ],
      raw: { estado: "Activo", rep_empleados: list },
    },
  };
}

type Shaped = {
  record: { fields: Array<Record<string, unknown>>; raw?: Record<string, unknown> };
  [key: string]: unknown;
};

describe("shapeRecordResult", () => {
  it("deja intacto un registro pequeño", () => {
    const body = bigRecord(3);
    expect(shapeRecordResult(body)).toEqual(body);
  });

  it("recorta un registro grande sin perder la forma de seguir", () => {
    const out = shapeRecordResult(bigRecord()) as Shaped;
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(48_000);
    expect(out.raw_omitted).toBe(true);
    expect(out.record.raw).toBeUndefined();
    const rep = out.record.fields[1];
    expect(rep.rows_total).toBe(2000);
    expect(rep.rows_offset).toBe(0);
    expect(rep.next_rows_offset).toBe(rep.rows_returned);
    expect(String(out.truncation)).toContain("rows_field");
  });

  it("pagina hasta leer todas las filas", () => {
    const seen: number[] = [];
    let offset: number | null = 0;
    while (offset !== null) {
      const out = shapeRecordResult(bigRecord(), { rows_field: "rep_empleados", rows_offset: offset, rows_limit: 500 }) as Shaped;
      const rep = out.record.fields.find((f) => f.slug === "rep_empleados")!;
      for (const row of rep.value as Array<{ fila: number }>) seen.push(row.fila);
      offset = rep.next_rows_offset as number | null;
    }
    expect(seen).toEqual(Array.from({ length: 2000 }, (_, i) => i));
  });

  it("filtra campos y avisa los que no existen", () => {
    const out = shapeRecordResult(bigRecord(), { fields: ["estado", "nope"] }) as Shaped;
    expect(out.record.fields.map((f) => f.slug)).toEqual(["estado"]);
    expect(out.record.raw).toEqual({ estado: "Activo" });
    expect(out.fields_not_found).toEqual(["nope"]);
  });

  it("explica un rows_field invalido", () => {
    const out = shapeRecordResult(bigRecord(3), { rows_field: "estado" }) as Shaped;
    expect(out.rows_field_error).toContain("no es una lista");
  });

  it("no toca errores", () => {
    const err = { ok: false, error: "record_not_found" };
    expect(shapeRecordResult(err)).toBe(err);
  });
});
