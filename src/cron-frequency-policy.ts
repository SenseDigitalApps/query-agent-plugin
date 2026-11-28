/**
 * Política de frecuencia para crones creados desde Query (Juli, Telegram19527).
 *
 * Un cron que despierta al modelo no puede correr más de N veces al día
 * (por defecto 5). Lo más frecuente solo se admite si es determinista:
 * - payload sin modelo (`command`, `script`, `pluginCommand`), o
 * - un disparador condicional (`trigger.script`) que solo despierta al modelo
 *   cuando la condición devuelve `fire: true`.
 *
 * El máximo se configura en `plugins.entries.query.config.scheduleMaxModelRunsPerDay`
 * o con la variable `QUERY_SCHEDULE_MAX_MODEL_RUNS_PER_DAY`. Core aplica la misma
 * regla con `QUERY_SCHEDULE_MAX_MODEL_RUNS_PER_DAY`; mantener ambos valores iguales.
 */

export const DEFAULT_MAX_MODEL_RUNS_PER_DAY = 5;
const DAY_MS = 86_400_000;
// Un stream sin gate puede disparar cada lote; OpenClaw impone 30 s entre disparos.
const STREAM_MIN_INTERVAL_MS = 30_000;
// `/loop` y el pacing sin mínimo pueden bajar hasta 1 minuto.
const PACING_FLOOR_MS = 60_000;
const DETERMINISTIC_PAYLOADS = new Set(["command", "script", "pluginCommand"]);

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

let configuredMax: unknown;

/** Registra la configuración del plugin; llamarlo al registrar el canal. */
export function configureCronFrequencyPolicy(pluginConfig?: Record<string, unknown>): void {
  configuredMax = pluginConfig?.scheduleMaxModelRunsPerDay;
}

function positiveInteger(value: unknown): number | undefined {
  const number = typeof value === "string" && value.trim() ? Number(value) : value;
  return typeof number === "number" && Number.isInteger(number) && number >= 1 ? number : undefined;
}

export function maxModelRunsPerDay(
  pluginConfig: unknown = configuredMax === undefined ? undefined : { scheduleMaxModelRunsPerDay: configuredMax },
  env: NodeJS.ProcessEnv = process.env,
): number {
  const fromConfig = isRecord(pluginConfig) ? positiveInteger(pluginConfig.scheduleMaxModelRunsPerDay) : undefined;
  return fromConfig ?? positiveInteger(env.QUERY_SCHEDULE_MAX_MODEL_RUNS_PER_DAY) ?? DEFAULT_MAX_MODEL_RUNS_PER_DAY;
}

export function durationMs(value: unknown): number | undefined {
  if (typeof value === "number") return Number.isFinite(value) && value > 0 ? value : undefined;
  if (typeof value !== "string") return undefined;
  const match = /^\s*(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?\s*$/i.exec(value);
  if (!match) return undefined;
  const unit = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: DAY_MS }[(match[2] ?? "ms").toLowerCase() as "ms"];
  const result = Number(match[1]) * unit;
  return result > 0 ? result : undefined;
}

/** Cuántos valores distintos acepta un campo cron (segundos, minutos u horas). */
function fieldCount(field: string, min: number, max: number): number | undefined {
  const values = new Set<number>();
  for (const part of field.split(",")) {
    const match = /^(\*|\?|\d+)(?:-(\d+))?(?:\/(\d+))?$/.exec(part.trim());
    if (!match) return undefined;
    const step = match[3] === undefined ? 1 : Number(match[3]);
    if (step < 1) return undefined;
    const wildcard = match[1] === "*" || match[1] === "?";
    if (wildcard && match[2] !== undefined) return undefined;
    const start = wildcard ? min : Number(match[1]);
    // `a/n` recorre desde a hasta el máximo, como croner.
    const end = wildcard ? max : match[2] !== undefined ? Number(match[2]) : match[3] !== undefined ? max : start;
    if (start < min || end > max || start > end) return undefined;
    for (let value = start; value <= end; value += step) values.add(value);
  }
  return values.size || undefined;
}

const CRON_MACROS: Record<string, number> = {
  "@yearly": 1, "@annually": 1, "@monthly": 1, "@weekly": 1, "@daily": 1, "@midnight": 1, "@hourly": 24,
};

/**
 * Máximo de ejecuciones en un mismo día. Día del mes, mes y día de la semana solo
 * eligen qué días corre, no cuántas veces; por eso basta con segundos×minutos×horas.
 */
export function cronRunsPerDay(expr: string): number | undefined {
  const text = expr.trim().toLowerCase();
  if (text in CRON_MACROS) return CRON_MACROS[text];
  const fields = text.split(/\s+/);
  if (fields.length !== 5 && fields.length !== 6) return undefined;
  const [seconds, minutes, hours] = fields.length === 6 ? fields : ["0", ...fields];
  const counts = [fieldCount(seconds, 0, 59), fieldCount(minutes, 0, 59), fieldCount(hours, 0, 23)];
  if (counts.some((count) => count === undefined)) return undefined;
  return counts.reduce((total, count) => total! * count!, 1);
}

/** Ejecuciones por día de la programación; `undefined` si no se puede calcular. */
export function scheduleRunsPerDay(job: Json): number | undefined {
  const schedule = isRecord(job.schedule) ? job.schedule : undefined;
  let runs: number | undefined;
  switch (schedule?.kind) {
    case "at":
    case "on-exit":
      runs = 1;
      break;
    case "every": {
      const every = durationMs(schedule.everyMs ?? schedule.every);
      runs = every ? Math.ceil(DAY_MS / every) : undefined;
      break;
    }
    case "cron":
      runs = typeof schedule.expr === "string" ? cronRunsPerDay(schedule.expr) : undefined;
      break;
    case "stream":
      runs = DAY_MS / STREAM_MIN_INTERVAL_MS;
      break;
    default:
      return undefined;
  }
  if (runs !== undefined && isRecord(job.pacing) && schedule?.kind !== "at") {
    // El propio modelo puede proponer el siguiente chequeo hasta pacing.min.
    const floor = durationMs(job.pacing.min) ?? PACING_FLOOR_MS;
    runs = Math.max(runs, Math.ceil(DAY_MS / floor));
  }
  return runs;
}

/** agentTurn y systemEvent despiertan al modelo; un tipo desconocido también cuenta como modelo. */
export function payloadUsesModel(job: Json): boolean {
  const kind = isRecord(job.payload) ? job.payload.kind : undefined;
  return !(typeof kind === "string" && DETERMINISTIC_PAYLOADS.has(kind));
}

export function hasConditionTrigger(job: Json): boolean {
  return isRecord(job.trigger) && typeof job.trigger.script === "string" && job.trigger.script.trim().length > 0;
}

export type CronFrequencyEvaluation = {
  runsPerDay?: number;
  usesModel: boolean;
  conditionTrigger: boolean;
  max: number;
  violates: boolean;
};

export function evaluateCronFrequency(job: Json, max = maxModelRunsPerDay()): CronFrequencyEvaluation {
  const runsPerDay = scheduleRunsPerDay(job);
  const usesModel = payloadUsesModel(job);
  const conditionTrigger = hasConditionTrigger(job);
  const limited = usesModel && !conditionTrigger;
  return { runsPerDay, usesModel, conditionTrigger, max, violates: limited && (runsPerDay === undefined || runsPerDay > max) };
}

/** Job resultante de aplicar un patch nativo (payload, delivery y trigger se fusionan). */
export function mergeCronPatch(current: Json, patch: Json): Json {
  const merged: Json = { ...current, ...patch };
  for (const field of ["payload", "delivery", "trigger"]) {
    if (isRecord(current[field]) && isRecord(patch[field])) merged[field] = { ...current[field], ...patch[field] };
    if (patch[field] === null) delete merged[field];
  }
  return merged;
}

export function cronFrequencyMessage(evaluation: CronFrequencyEvaluation): string {
  const observed = evaluation.runsPerDay === undefined
    ? "no se pudo calcular cuántas veces corre al día"
    : `correría hasta ${evaluation.runsPerDay} veces al día`;
  return `Esta tarea usa el modelo y ${observed}; en Query las tareas con modelo pueden correr ` +
    `como máximo ${evaluation.max} veces al día. Baja la frecuencia (por ejemplo, horas fijas como ` +
    `"0 8,12,17 * * *"), o hazla determinista: un comando o script sin modelo, o un disparador ` +
    `condicional (trigger.script) que solo despierte al modelo cuando haya algo nuevo.`;
}

/**
 * Devuelve el motivo de rechazo o `undefined` si el cambio se permite.
 * Pausar siempre se permite. Una tarea existente que ya incumplía puede editarse
 * (renombrarla, por ejemplo) mientras no suba su frecuencia ni pase a usar modelo.
 */
export function checkCronFrequency(after: Json, before?: Json, max = maxModelRunsPerDay()): string | undefined {
  if (before && after.enabled === false) return undefined;
  // Sin horario no hay nada que medir; el programador nativo rechaza ese job.
  if (!isRecord(after.schedule)) return undefined;
  const next = evaluateCronFrequency(after, max);
  if (!next.violates) return undefined;
  if (before && before.enabled !== false) {
    const previous = evaluateCronFrequency(before, max);
    if (previous.violates && previous.usesModel === next.usesModel && next.runsPerDay !== undefined &&
        previous.runsPerDay !== undefined && next.runsPerDay <= previous.runsPerDay) return undefined;
  }
  return cronFrequencyMessage(next);
}

export class CronFrequencyError extends Error {
  constructor(readonly detail: string) {
    super("query_cron_frequency_exceeded");
  }
}
