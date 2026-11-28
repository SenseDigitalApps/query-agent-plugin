#!/usr/bin/env node
// Barrido de solo lectura: lista los crones Query que incumplen la política de
// frecuencia (modelo más de N veces al día sin trigger.script). No modifica nada.
//
// Uso:
//   node scripts/cron-frequency-sweep.mjs                 # consulta `openclaw cron list --all --json`
//   node scripts/cron-frequency-sweep.mjs --file jobs.json
//   openclaw cron list --all --json | node scripts/cron-frequency-sweep.mjs --file -
// Opciones: --max N (por defecto la configuración/variable o 5), --all-channels, --json,
//           --include-disabled (por defecto solo informa los activos).
// Requiere `npm run build`: usa la misma regla compilada que aplica el plugin.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const policy = await import(pathToFileURL(join(root, "dist/src/cron-frequency-policy.js")).href);

const args = process.argv.slice(2);
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const file = option("--file");
const max = option("--max") ? Number(option("--max")) : policy.maxModelRunsPerDay();
if (!Number.isInteger(max) || max < 1) throw new Error("--max debe ser un entero positivo");

const raw = file === "-" ? readFileSync(0, "utf8")
  : file ? readFileSync(file, "utf8")
  : execFileSync("openclaw", ["cron", "list", "--all", "--json"], { encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
const parsed = JSON.parse(raw);
const jobs = Array.isArray(parsed) ? parsed : parsed.jobs ?? [];
if (!Array.isArray(parsed) && typeof parsed.total === "number" && parsed.total > jobs.length) {
  console.error(`Aviso: la lista trae ${jobs.length} de ${parsed.total} crones; el barrido es parcial.`);
}

const describe = (schedule = {}) =>
  schedule.kind === "cron" ? `cron ${schedule.expr}${schedule.tz ? ` (${schedule.tz})` : ""}`
  : schedule.kind === "every" ? `every ${Math.round((schedule.everyMs ?? 0) / 60000)} min`
  : schedule.kind ?? "desconocido";

const violations = jobs
  .filter((job) => args.includes("--all-channels") || job.delivery?.channel === "query")
  .filter((job) => args.includes("--include-disabled") || job.enabled !== false)
  .map((job) => ({ job, evaluation: policy.evaluateCronFrequency(job, max) }))
  .filter(({ evaluation }) => evaluation.violates)
  .map(({ job, evaluation }) => ({
    id: job.id,
    name: job.name,
    agentId: job.agentId,
    accountId: job.delivery?.accountId,
    to: job.delivery?.threadId ?? job.delivery?.to,
    channel: job.delivery?.channel,
    enabled: job.enabled !== false,
    schedule: describe(job.schedule),
    runsPerDay: evaluation.runsPerDay ?? null,
    payload: job.payload?.kind,
  }))
  .sort((a, b) => (b.runsPerDay ?? Infinity) - (a.runsPerDay ?? Infinity));

if (args.includes("--json")) {
  console.log(JSON.stringify({ max, evaluated: jobs.length, violations }, null, 2));
} else {
  console.log(`Máximo con modelo: ${max}/día. Crones revisados: ${jobs.length}. Incumplen: ${violations.length}.`);
  for (const item of violations) {
    console.log(`- ${item.id} · ${item.name} · agente ${item.agentId} · ${item.accountId ?? "-"} ${item.to ?? ""} · ` +
      `${item.schedule} · ${item.runsPerDay ?? "?"}/día · ${item.enabled ? "activo" : "pausado"}`);
  }
}
