import { describe, expect, it } from "vitest";
import {
  checkCronFrequency,
  cronRunsPerDay,
  evaluateCronFrequency,
  maxModelRunsPerDay,
  mergeCronPatch,
  scheduleRunsPerDay,
} from "./cron-frequency-policy.js";

const agentTurn = { kind: "agentTurn", message: "Revisa." };

describe("ejecuciones por día", () => {
  it.each([
    ["0 8 * * *", 1],
    ["0 8,12,17 * * 1-5", 3],
    ["*/30 * * * *", 48],
    ["0 */4 * * *", 6],
    ["0,30 9-11 * * *", 6],
    ["0 9-17/2 * * *", 5],
    ["5/15 8 * * *", 4],
    ["*/10 * 8 * * *", 6 * 60],
    ["@hourly", 24],
    ["@daily", 1],
    ["0 8 15 * 1", 1],
  ])("%s → %i", (expr, runs) => {
    expect(cronRunsPerDay(expr)).toBe(runs);
  });

  it.each(["", "0 8 * *", "L 8 * * *", "0 25 * * *", "0 8-6 * * *"])("no calcula %j", (expr) => {
    expect(cronRunsPerDay(expr)).toBeUndefined();
  });

  it("cuenta every, at, stream y pacing", () => {
    expect(scheduleRunsPerDay({ schedule: { kind: "every", everyMs: 3_600_000 } })).toBe(24);
    expect(scheduleRunsPerDay({ schedule: { kind: "every", everyMs: 5 * 3_600_000 } })).toBe(5);
    expect(scheduleRunsPerDay({ schedule: { kind: "every", everyMs: 4 * 3_600_000 + 1 } })).toBe(6);
    expect(scheduleRunsPerDay({ schedule: { kind: "every", every: "6h" } })).toBe(4);
    expect(scheduleRunsPerDay({ schedule: { kind: "at", at: "2026-12-01T10:00:00Z" } })).toBe(1);
    expect(scheduleRunsPerDay({ schedule: { kind: "stream" } })).toBe(2880);
    expect(scheduleRunsPerDay({ schedule: { kind: "cron", expr: "0 8 * * *" }, pacing: { min: "15m" } })).toBe(96);
    expect(scheduleRunsPerDay({ schedule: { kind: "cron", expr: "0 8 * * *" }, pacing: { max: "4h" } })).toBe(1440);
  });
});

describe("criterio de la política", () => {
  it("rechaza modelo más de 5 veces al día y admite 5", () => {
    expect(evaluateCronFrequency({ schedule: { kind: "cron", expr: "0 8-12 * * *" }, payload: agentTurn }, 5).violates).toBe(false);
    expect(evaluateCronFrequency({ schedule: { kind: "cron", expr: "0 8-13 * * *" }, payload: agentTurn }, 5).violates).toBe(true);
    expect(evaluateCronFrequency({ schedule: { kind: "every", everyMs: 60_000 }, payload: { kind: "systemEvent", text: "x" } }, 5).violates).toBe(true);
  });

  it("permite alta frecuencia determinista o con trigger.script", () => {
    const every = { kind: "every", everyMs: 60_000 };
    for (const kind of ["command", "script", "pluginCommand"]) {
      expect(evaluateCronFrequency({ schedule: every, payload: { kind } }, 5).violates).toBe(false);
    }
    expect(evaluateCronFrequency({ schedule: every, payload: agentTurn, trigger: { script: "return {fire:false}" } }, 5).violates).toBe(false);
    expect(evaluateCronFrequency({ schedule: every, payload: agentTurn, trigger: { script: "  " } }, 5).violates).toBe(true);
  });

  it("un horario que no se puede calcular con modelo se rechaza", () => {
    expect(checkCronFrequency({ schedule: { kind: "cron", expr: "0 8 L * *" }, payload: agentTurn }, undefined, 5)).toBeUndefined();
    expect(checkCronFrequency({ schedule: { kind: "cron", expr: "0 L * * *" }, payload: agentTurn }, undefined, 5))
      .toContain("no se pudo calcular");
  });

  it("explica la regla y la alternativa en español", () => {
    const message = checkCronFrequency({ schedule: { kind: "every", everyMs: 3_600_000 }, payload: agentTurn }, undefined, 5);
    expect(message).toContain("hasta 24 veces al día");
    expect(message).toContain("máximo 5 veces al día");
    expect(message).toContain("trigger.script");
  });

  it("valida ediciones: subir frecuencia o activar se rechaza; pausar o renombrar una heredada no", () => {
    const before = { enabled: true, schedule: { kind: "cron", expr: "0 8 * * *" }, payload: agentTurn };
    expect(checkCronFrequency(mergeCronPatch(before, { schedule: { kind: "cron", expr: "0 * * * *" } }), before, 5)).toBeDefined();
    const legacy = { enabled: true, schedule: { kind: "every", everyMs: 3_600_000 }, payload: agentTurn };
    expect(checkCronFrequency(mergeCronPatch(legacy, { name: "Nuevo nombre" }), legacy, 5)).toBeUndefined();
    expect(checkCronFrequency(mergeCronPatch(legacy, { schedule: { kind: "every", everyMs: 1_800_000 } }), legacy, 5)).toBeDefined();
    expect(checkCronFrequency(mergeCronPatch(legacy, { enabled: false }), legacy, 5)).toBeUndefined();
    const paused = { ...legacy, enabled: false };
    expect(checkCronFrequency(mergeCronPatch(paused, { enabled: true }), paused, 5)).toBeDefined();
    const deterministic = { enabled: true, schedule: legacy.schedule, payload: { kind: "command", command: "true" } };
    expect(checkCronFrequency(mergeCronPatch(deterministic, { payload: agentTurn }), deterministic, 5)).toBeDefined();
    const gated = { ...legacy, trigger: { script: "return {fire:false}" } };
    expect(checkCronFrequency(mergeCronPatch(gated, { trigger: null }), gated, 5)).toBeDefined();
  });
});

describe("configuración", () => {
  it("usa la configuración del plugin, luego la variable y luego 5", () => {
    expect(maxModelRunsPerDay(undefined, {})).toBe(5);
    expect(maxModelRunsPerDay(undefined, { QUERY_SCHEDULE_MAX_MODEL_RUNS_PER_DAY: "8" })).toBe(8);
    expect(maxModelRunsPerDay({ scheduleMaxModelRunsPerDay: 3 }, { QUERY_SCHEDULE_MAX_MODEL_RUNS_PER_DAY: "8" })).toBe(3);
    expect(maxModelRunsPerDay({ scheduleMaxModelRunsPerDay: 0 }, { QUERY_SCHEDULE_MAX_MODEL_RUNS_PER_DAY: "x" })).toBe(5);
  });
});
