import { describe, expect, it, vi } from "vitest";

// Diagnóstico 2026-12-15: tras un bloqueo largo del hilo principal el host usó una
// instancia nueva del módulo que no recibió gateway_start; cronService quedaba vacío.
describe("programador compartido entre instancias del módulo", { timeout: 30_000 }, () => {
  it("una instancia nueva recupera el programador sin gateway_start", async () => {
    const service = { list: vi.fn(async () => []), add: vi.fn(), update: vi.fn(), remove: vi.fn() };
    const getCron = () => service;
    vi.resetModules();
    const first = await import("./cron-sync.js");
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const api = {
      on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
      registerService: () => undefined,
      logger: { info() {}, warn() {}, error() {} },
      pluginConfig: {},
    } as never;
    first.registerQueryCronSync(api);
    await handlers.get("gateway_start")?.({}, { getCron });
    expect(first.currentCronService()).toBe(service);

    vi.resetModules();
    const second = await import("./cron-sync.js");
    expect(second.currentCronService()).toBe(service);
    expect(second.queryScheduleAdministrationService()).toBe(service);
  });

  it("gateway_stop limpia el programador compartido", async () => {
    vi.resetModules();
    const mod = await import("./cron-sync.js");
    const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
    const api = {
      on: (name: string, fn: (event: unknown, ctx: unknown) => unknown) => handlers.set(name, fn),
      registerService: () => undefined,
      logger: { info() {}, warn() {}, error() {} },
      pluginConfig: {},
    } as never;
    mod.registerQueryCronSync(api);
    await handlers.get("gateway_start")?.({}, { getCron: () => ({ list: async () => [] }) });
    await handlers.get("gateway_stop")?.({}, {});
    vi.resetModules();
    const fresh = await import("./cron-sync.js");
    expect(fresh.currentCronService()).toBeUndefined();
  });
});
