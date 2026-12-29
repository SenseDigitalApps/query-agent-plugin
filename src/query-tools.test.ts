import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { forgetDelegatedAuth, rememberDelegatedAuth } from "./delegated-store.js";
import {
  aggregateQueryRecordsForThread,
  batchProposalRequestBody,
  callQuery,
  clearQueryMetadataCache,
  containsGeneratedArtifactReference,
  queryDeliveryTargetsForThread,
  queryRecordsForThread,
  recordProposalRequestBody,
  postQuery,
  uploadQueryAttachmentForThread,
  proposeQueryImportForThread,
  queryImportStatusForThread,
  repairQueryActionStorageForThread,
  listQueryRecordActionsForThread,
  proposeQueryRecordActionForThread,
  queryRecordActionStatusForThread,
  setQueryReconciliationCommentFieldForThread,
  reconciliationSpecForBackend,
  RECORD_ASSET_GUIDANCE,
  containsRecordAssetReference,
} from "./query-tools.js";

let stateDirectory: string;
let previousStateFile: string | undefined;

describe("action storage repair", () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  beforeEach(() => {
    rememberDelegatedAuth("thread-repair", { token: "repair-token", expires_in: 900 }, "wss://query.test/ws/openclaw-agent/8/", "message-repair");
  });
  afterEach(() => { vi.unstubAllGlobals(); forgetDelegatedAuth("thread-repair"); });

  it("inspects the original action without applying a repair", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ status: "repair_preview", can_repair: true, expected_digest: "snapshot" }) }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await repairQueryActionStorageForThread({ threadId: "thread-repair", actionId: "original", operation: "inspect" }, log);
    expect(result).toMatchObject({ status: "repair_preview", expected_digest: "snapshot" });
    const [url, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://query.test/api/v4/openclaw-agent/actions/original/storage-repair/");
    expect(JSON.parse(String(options.body))).toEqual({ operation: "inspect" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("refuses repair without an inspection digest", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await repairQueryActionStorageForThread({ threadId: "thread-repair", actionId: "original", operation: "repair" }, log)).toMatchObject({ error: "repair_inspection_required" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the original action and digest and preserves idempotent results", async () => {
    const response = { ok: true, status: "already_repaired", mapping: [{ old_id: 9, new_id: 20 }], record_ids: [20] };
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => response }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await repairQueryActionStorageForThread({ threadId: "thread-repair", actionId: "original", operation: "repair", expectedDigest: "snapshot" }, log)).toEqual(response);
    const [, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(options.body))).toEqual({ operation: "repair", expected_digest: "snapshot" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("reconciliation comments", () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  beforeEach(() => {
    rememberDelegatedAuth("thread-rec", { token: "rec-token", expires_in: 900 }, "wss://query.test/ws/openclaw-agent/8/", "message-rec");
  });
  afterEach(() => { vi.unstubAllGlobals(); forgetDelegatedAuth("thread-rec"); });

  it("keeps comment_field on each source when proposing", () => {
    const spec = { right: { label: "Query", sources: [{ module: "pagos", date: "fecha", amount: "valor", comment_field: "comentarios_del_pago" }] }, rules: { kinds: [{ left: "a", right: "b" }] } };
    const out = reconciliationSpecForBackend(spec) as any;
    expect(out.right.sources[0].comment_field).toBe("comentarios_del_pago");
    expect(out.rules.kinds).toEqual([["a", "b"]]);
  });

  it("enables comments on a pending card with PUT and the card version", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ module: "pagos", comment_field: "notas", summary: { version: 4 } }) }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await setQueryReconciliationCommentFieldForThread({ threadId: "thread-rec", actionId: "card-1", version: 3, module: "pagos", commentField: "notas" }, log);
    expect(result).toMatchObject({ comment_field: "notas" });
    const [url, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://query.test/api/v4/openclaw-agent/reconciliations/card-1/comment-field/");
    expect(options.method).toBe("PUT");
    expect(JSON.parse(String(options.body))).toEqual({ version: 3, module: "pagos", comment_field: "notas" });
  });

  it("returns version conflicts with the current version", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => ({ ok: false, status: 409, json: async () => ({ error: "version_conflict", version: 5 }) })));
    expect(await setQueryReconciliationCommentFieldForThread({ threadId: "thread-rec", actionId: "card-1", version: 3, module: "pagos", commentField: "notas" }, log))
      .toMatchObject({ ok: false, error: "version_conflict", version: 5 });
  });
});

describe("reviewed imports", () => {
  afterEach(() => { vi.unstubAllGlobals(); forgetDelegatedAuth("thread-import"); });
  it("sends the normalized CSV attachment and mapping without confirming it", async () => {
    rememberDelegatedAuth("thread-import", { token: "import-token", expires_in: 900 }, "wss://query.test/ws/openclaw-agent/8/", "message-import");
    const fetchMock = vi.fn(async () => ({ ok: true, status: 201, json: async () => ({ action_id: "proposal", requires_confirmation: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    const result = await proposeQueryImportForThread({ threadId: "thread-import", module: "clientes", attachmentId: 123, mapping: { Nombre: "nombre", Nota: null } }, log);
    expect(result).toMatchObject({ requires_confirmation: true });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://query.test/api/v4/openclaw-agent/modules/clientes/imports/propose/");
    expect(JSON.parse(String(options.body))).toEqual({ attachment_id: 123, mapping: { Nombre: "nombre", Nota: null } });
  });
  it("sends the key column only when the import updates existing records", async () => {
    rememberDelegatedAuth("thread-import", { token: "import-token", expires_in: 900 }, "wss://query.test/ws/openclaw-agent/8/", "message-import");
    const fetchMock = vi.fn(async () => ({ ok: true, status: 201, json: async () => ({ action_id: "proposal", requires_confirmation: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
    await proposeQueryImportForThread({ threadId: "thread-import", module: "clientes", attachmentId: 123, matchBy: "documento" }, log);
    const [, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(options.body))).toEqual({ attachment_id: 123, mapping: {}, match_by: "documento" });
  });
  it("preserves queued status rather than reporting completion", async () => {
    rememberDelegatedAuth("thread-import", { token: "import-token", expires_in: 900 }, "wss://query.test/ws/openclaw-agent/8/", "message-import");
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ status: "queued", import_result: { created: 0 } }) }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await queryImportStatusForThread({ threadId: "thread-import", module: "clientes", actionId: "proposal" }, { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() });
    expect(result).toEqual({ status: "queued", import_result: { created: 0 } });
    expect(String((fetchMock.mock.calls[0] as unknown as [URL])[0])).toBe("https://query.test/api/v4/openclaw-agent/modules/clientes/imports/proposal/");
  });
});

describe("manual record actions", () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  beforeEach(() => {
    rememberDelegatedAuth("thread-actions", { token: "actions-token", expires_in: 900 }, "wss://query.test/ws/openclaw-agent/8/", "message-actions");
    clearQueryMetadataCache();
  });
  afterEach(() => { vi.unstubAllGlobals(); forgetDelegatedAuth("thread-actions"); });

  it("lists the buttons the person can run, optionally for one record", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ ok: true, actions: [] }) }));
    vi.stubGlobal("fetch", fetchMock);
    await listQueryRecordActionsForThread({ threadId: "thread-actions", module: "planes_de_descuento", recordId: 150711 }, log);
    expect(String((fetchMock.mock.calls[0] as unknown as [URL])[0])).toBe(
      "https://query.test/api/v4/openclaw-agent/modules/planes_de_descuento/manual-actions/?record_id=150711",
    );
  });

  it("proposes the button without executing it and deduplicates record ids", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 201, json: async () => ({ action_id: "a1", requires_confirmation: true, status: "pending" }) }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await proposeQueryRecordActionForThread(
      { threadId: "thread-actions", module: "planes_de_descuento", action: "Procesar deducciones", recordIds: [1, 2, 2], intent: "Generar cuotas" },
      log,
    );
    expect(result).toMatchObject({ requires_confirmation: true, status: "pending" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://query.test/api/v4/openclaw-agent/modules/planes_de_descuento/manual-actions/propose/");
    expect(options.method).toBe("POST");
    expect(JSON.parse(String(options.body))).toEqual({ action: "Procesar deducciones", record_ids: [1, 2], intent: "Generar cuotas" });
  });

  it("sends the values the button asks for in the same proposal", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, status: 201, json: async () => ({ action_id: "a2", status: "pending" }) }));
    vi.stubGlobal("fetch", fetchMock);
    await proposeQueryRecordActionForThread(
      {
        threadId: "thread-actions", module: "base_operativa_de_personal", action: "Pasar a disponible", recordIds: [17868],
        inputs: { fecha_cambio_base: "2026-12-01", turnos_cliente_al_pasar: "Se quitan" },
      },
      log,
    );
    const [, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(JSON.parse(String(options.body))).toEqual({
      action: "Pasar a disponible", record_ids: [17868],
      inputs: { fecha_cambio_base: "2026-12-01", turnos_cliente_al_pasar: "Se quitan" },
    });
  });

  it("rejects empty or oversized proposals locally", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    expect(await proposeQueryRecordActionForThread({ threadId: "thread-actions", module: "m", action: " ", recordIds: [1] }, log)).toMatchObject({ error: "action_required" });
    expect(await proposeQueryRecordActionForThread({ threadId: "thread-actions", module: "m", action: "x", recordIds: [] }, log)).toMatchObject({ error: "record_ids_required" });
    expect(await proposeQueryRecordActionForThread({ threadId: "thread-actions", module: "m", action: "x", recordIds: Array.from({ length: 51 }, (_, i) => i + 1) }, log)).toMatchObject({ error: "too_many_records" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reads persisted status and keeps queued results as queued", async () => {
    const body = { status: "executed", results: [{ record_id: 1, ok: true, status: "queued", job_id: "j1" }] };
    const fetchMock = vi.fn(async () => ({ ok: true, status: 200, json: async () => body }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await queryRecordActionStatusForThread({ threadId: "thread-actions", module: "m", actionId: "a1" }, log)).toEqual(body);
    expect(String((fetchMock.mock.calls[0] as unknown as [URL])[0])).toBe("https://query.test/api/v4/openclaw-agent/modules/m/manual-actions/a1/");
  });
});

beforeAll(async () => {
  stateDirectory = await mkdtemp(join(tmpdir(), "query-tools-state-"));
  previousStateFile = process.env.QUERY_DELEGATED_AUTH_STATE_FILE;
  process.env.QUERY_DELEGATED_AUTH_STATE_FILE = join(
    stateDirectory,
    "delegated.json",
  );
});

afterAll(async () => {
  if (previousStateFile === undefined) {
    delete process.env.QUERY_DELEGATED_AUTH_STATE_FILE;
  } else {
    process.env.QUERY_DELEGATED_AUTH_STATE_FILE = previousStateFile;
  }
  await rm(stateDirectory, { recursive: true, force: true });
});

describe("query_delivery_targets", () => {
  it("asks Query for the destinations authorized from the creator thread", async () => {
    rememberDelegatedAuth(
      "thread-origin",
      { token: "delegated-origin-token", expires_in: 900 },
      "wss://query.test/ws/openclaw-agent/8/",
      "msg-origin",
    );
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        origin_thread_id: "thread-origin",
        targets: [{ thread_id: "77", name: "Reportes", thread_type: "topic" }],
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

    try {
      const result = await queryDeliveryTargetsForThread("thread-origin", log);
      expect(result).toMatchObject({
        origin_thread_id: "thread-origin",
        targets: [{ thread_id: "77", name: "Reportes" }],
      });
      expect(fetchMock).toHaveBeenCalledWith(
        "https://query.test/api/v4/openclaw-agent/threads/thread-origin/delivery-targets/",
        expect.objectContaining({
          method: "POST",
          headers: expect.objectContaining({
            "X-Query-Delegated-Token": "delegated-origin-token",
          }),
        }),
      );
    } finally {
      vi.unstubAllGlobals();
      forgetDelegatedAuth("thread-origin");
    }
  }, 15_000);
});

describe("correccion de propuestas pendientes", () => {
  it("propagates action_id and merge/replace semantics for one record", () => {
    expect(
      recordProposalRequestBody({
        actionId: "348be349-a33d-11f1-a7b2-d843ae899220",
        fields: { email: "correcto@example.com" },
        replaceProposal: false,
      }),
    ).toEqual({
      action_id: "348be349-a33d-11f1-a7b2-d843ae899220",
      fields: { email: "correcto@example.com" },
      replace_proposal: false,
    });
  });

  it("propagates action_id when replacing a pending batch", () => {
    expect(
      batchProposalRequestBody({
        actionId: "348be349-a33d-11f1-a7b2-d843ae899220",
        items: [{ fields: { nombre: "Corregido" } }],
      }),
    ).toEqual({
      action_id: "348be349-a33d-11f1-a7b2-d843ae899220",
      items: [{ fields: { nombre: "Corregido" } }],
    });
  });
});

describe("containsGeneratedArtifactReference", () => {
  it("detects local generated artifacts in proposed record fields", () => {
    expect(
      containsGeneratedArtifactReference({
        fields: {
          reporte:
            "/home/ubuntu/.openclaw/workspace/tenants/query/agents/elonmusk/workspace/artifacts/reporte.html",
        },
      }),
    ).toBe(true);
  });

  it("detects public URLs that leak a server-local generated artifact path", () => {
    expect(
      containsGeneratedArtifactReference({
        fields: {
          reporte:
            "https://us.itsquery.com/home/ubuntu/.openclaw/workspace/tenants/query/agents/elonmusk/workspace/artifacts/reporte.pdf",
        },
      }),
    ).toBe(true);
  });

  it("detects Windows generated artifacts before a record proposal", () => {
    expect(
      containsGeneratedArtifactReference({
        fields: { reporte: "C:\\workspace\\query\\artifacts\\reporte.xlsx" },
      }),
    ).toBe(true);
  });

  it("does not block ordinary record data", () => {
    expect(
      containsGeneratedArtifactReference({
        title: "Estado de Resultados Query - Junio y Julio 2026",
        fields: {
          estado: "Listo",
          url: "https://apius.itsquery.com/media/public/agent_chat/reporte.pdf",
        },
      }),
    ).toBe(false);
  });
});

describe("query_attachment_send", () => {
  it("reuses the delegated uploader and returns only Query attachment metadata", async () => {
    const directory = await mkdtemp(join(tmpdir(), "query-tool-attachment-"));
    const filePath = join(directory, "dashboard.html");
    await writeFile(filePath, "<h1>Query</h1>", "utf8");
    rememberDelegatedAuth(
      "thread-attachment",
      { token: "delegated-upload-token", expires_in: 900 },
      "wss://query.test/ws/openclaw-agent/8/",
      "msg-attachment",
    );
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 201,
      json: async () => ({
        id: 91,
        kind: "file",
        name: "dashboard.html",
        mime_type: "text/html",
        url: "https://query.test/media/agent_chat/dashboard.html",
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

    try {
      const result = (await uploadQueryAttachmentForThread({
        threadId: "thread-attachment",
        filePath,
        message: "Dashboard listo",
        log,
      })) as Record<string, unknown>;

      expect(result).toMatchObject({
        ok: true,
        thread_id: "thread-attachment",
        public_url: "https://query.test/media/agent_chat/dashboard.html",
        message: "Dashboard listo",
        attachment: {
          id: 91,
          kind: "file",
          name: "dashboard.html",
          url: "https://query.test/media/agent_chat/dashboard.html",
        },
        media: {
          url: "https://query.test/media/agent_chat/dashboard.html",
          attachments: [
            {
              id: 91,
              kind: "file",
              name: "dashboard.html",
              url: "https://query.test/media/agent_chat/dashboard.html",
            },
          ],
        },
      });
      expect(JSON.stringify(result)).not.toContain(filePath);
      expect(fetchMock).toHaveBeenCalledWith(
        "https://query.test/api/v4/openclaw-agent/threads/thread-attachment/attachments/",
        expect.objectContaining({
          method: "POST",
          headers: { "X-Query-Delegated-Token": "delegated-upload-token" },
        }),
      );
    } finally {
      vi.unstubAllGlobals();
      forgetDelegatedAuth("thread-attachment");
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe("cache de metadatos de modulos", () => {
  const SOCKET_URL = "wss://query.test/ws/openclaw-agent/1/";
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    clearQueryMetadataCache();
    fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ modules: ["clientes"] }),
    }));
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    forgetDelegatedAuth("thread-cache");
    forgetDelegatedAuth("thread-otro");
    clearQueryMetadataCache();
  });

  it("no repite la misma lectura de metadatos dentro del TTL", async () => {
    rememberDelegatedAuth(
      "thread-cache",
      { token: "token-ana", expires_in: 900 },
      SOCKET_URL,
      "msg-1",
    );
    const first = await callQuery("thread-cache", "modules/", {}, "query_modules_list", log, {
      cacheable: true,
    });
    const second = await callQuery("thread-cache", "modules/", {}, "query_modules_list", log, {
      cacheable: true,
    });
    expect(second).toEqual(first);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("nunca sirve a una persona la metadata resuelta con la credencial de otra", async () => {
    rememberDelegatedAuth(
      "thread-cache",
      { token: "token-ana", expires_in: 900 },
      SOCKET_URL,
      "msg-1",
    );
    await callQuery("thread-cache", "modules/", {}, "query_modules_list", log, {
      cacheable: true,
    });
    // Mismo endpoint, otra persona: sus permisos pueden ser distintos, asi que
    // la respuesta tiene que volver a pedirse.
    rememberDelegatedAuth(
      "thread-otro",
      { token: "token-luis", expires_in: 900 },
      SOCKET_URL,
      "msg-2",
    );
    await callQuery("thread-otro", "modules/", {}, "query_modules_list", log, {
      cacheable: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("no cachea lo que no se marca como metadata", async () => {
    rememberDelegatedAuth(
      "thread-cache",
      { token: "token-ana", expires_in: 900 },
      SOCKET_URL,
      "msg-1",
    );
    await callQuery("thread-cache", "modules/clientes/records/", {}, "query_records_search", log);
    await callQuery("thread-cache", "modules/clientes/records/", {}, "query_records_search", log);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("no cachea una respuesta de error", async () => {
    rememberDelegatedAuth(
      "thread-cache",
      { token: "token-ana", expires_in: 900 },
      SOCKET_URL,
      "msg-1",
    );
    fetchMock.mockResolvedValue({
      ok: false,
      status: 503,
      json: async () => ({ error: "unavailable" }),
    });
    await callQuery("thread-cache", "modules/", {}, "query_modules_list", log, { cacheable: true });
    await callQuery("thread-cache", "modules/", {}, "query_modules_list", log, { cacheable: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("query_module_categories_list pide /module-categories/, no un nombre inventado", async () => {
    // Regresion: la unica forma correcta de descubrir el id real de una
    // categoria antes de sumarle un modulo en un plan. Nada de adivinar un
    // `group` en el cuerpo de /api/v2/modulos/.
    rememberDelegatedAuth(
      "thread-cache",
      { token: "token-ana", expires_in: 900 },
      SOCKET_URL,
      "msg-1",
    );
    fetchMock.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        results: [{ id: 7, title: "Productividad", slug: "productividad", modules: [] }],
      }),
    });
    const result = await callQuery(
      "thread-cache",
      "module-categories/",
      {},
      "query_module_categories_list",
      log,
      { cacheable: true },
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const requestedUrl = String(fetchMock.mock.calls[0]?.[0]);
    expect(requestedUrl).toContain("/api/v4/openclaw-agent/module-categories/");
    expect(result).toEqual({
      results: [{ id: 7, title: "Productividad", slug: "productividad", modules: [] }],
    });
  });
});

describe("consultas estructuradas de registros", () => {
  const SOCKET_URL = "wss://query.test/ws/openclaw-agent/1/";
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

  beforeEach(() => {
    rememberDelegatedAuth(
      "thread-records",
      { token: "token-registros", expires_in: 900 },
      SOCKET_URL,
      "msg-records",
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    forgetDelegatedAuth("thread-records");
  });

  it("envia filtros simultaneos y proyeccion al endpoint estructurado", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, total_matches: 2, rows: [] }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    await queryRecordsForThread(
      {
        threadId: "thread-records",
        module: "registro_de_horas",
        filters: [
          {
            field: "fecha_a_registrar_registro_horas",
            operator: "between",
            value: ["2026-08-24", "2026-08-30"],
          },
          { field: "author", operator: "eq", value: "JCVARGAS" },
        ],
        columns: ["title", "author", "fecha_a_registrar_registro_horas", "horas"],
        limit: 20,
      },
      log,
    );

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://query.test/api/v4/openclaw-agent/modules/registro_de_horas/records/query/",
    );
    expect(options.method).toBe("POST");
    expect(options.headers).toEqual({
      "X-Query-Delegated-Token": "token-registros",
      "Content-Type": "application/json",
      "X-Request-ID": expect.any(String),
    });
    expect(JSON.parse(String(options.body))).toMatchObject({
      filters: [
        {
          field: "fecha_a_registrar_registro_horas",
          operator: "between",
          value: ["2026-08-24", "2026-08-30"],
        },
        { field: "author", operator: "eq", value: "JCVARGAS" },
      ],
      columns: ["title", "author", "fecha_a_registrar_registro_horas", "horas"],
      limit: 20,
    });
  });

  it("pide a Core que sume y agrupe en vez de hacerlo en el modelo", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        total_records: 2,
        rows: [{ fecha: "2026-08-24", total_horas: 70.5 }],
      }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    await aggregateQueryRecordsForThread(
      {
        threadId: "thread-records",
        module: "registro_de_horas",
        filters: [{ field: "author", operator: "eq", value: "JCVARGAS" }],
        groupBy: ["fecha_a_registrar_registro_horas"],
        metrics: [{ operation: "sum", field: "horas", alias: "total_horas" }],
        dateFilters: [
          {
            field: "fecha_a_registrar_registro_horas",
            from: "2026-08-24",
            to: "2026-08-30",
          },
        ],
      },
      log,
    );

    const [url, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(
      "https://query.test/api/v4/openclaw-agent/modules/registro_de_horas/records/aggregate/",
    );
    expect(JSON.parse(String(options.body))).toMatchObject({
      filters: [{ field: "author", operator: "eq", value: "JCVARGAS" }],
      group_by: ["fecha_a_registrar_registro_horas"],
      metrics: [{ operation: "sum", field: "horas", alias: "total_horas" }],
      date_filters: [
        {
          field: "fecha_a_registrar_registro_horas",
          from: "2026-08-24",
          to: "2026-08-30",
        },
      ],
    });
  });

  it("conserva el GET anterior cuando solo recibe field y value", async () => {
    const fetchMock = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ ok: true, results: [] }),
    }));
    vi.stubGlobal("fetch", fetchMock);

    await queryRecordsForThread(
      {
        threadId: "thread-records",
        module: "clientes",
        field: "estado",
        value: "Activo",
        pageSize: 20,
      },
      log,
    );

    const [url, options] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(String(url)).toBe(
      "https://query.test/api/v4/openclaw-agent/modules/clientes/records/?field.estado=Activo&page_size=20",
    );
    expect(options.method).toBeUndefined();
  });
});


describe("persistent record asset references", () => {
  it("keeps an attachment reference in a real record proposal without treating it as local artifact delivery", () => {
    const fields = { reporte: { attachment_id: 123 }, imagen: { attachment_id: 456 } };
    expect(containsGeneratedArtifactReference({ fields })).toBe(false);
    expect(recordProposalRequestBody({ fields }).fields).toEqual(fields);
  });
});


describe("record asset backend compatibility", () => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
  beforeEach(() => rememberDelegatedAuth("thread-asset", { token: "test-only", expires_in: 900 }, "wss://query.test/ws/openclaw-agent/8/", "message-asset"));
  afterEach(() => { vi.unstubAllGlobals(); forgetDelegatedAuth("thread-asset"); });
  it("does not post references to an old backend", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ name: "reports" }) }));
    vi.stubGlobal("fetch", fetchMock);
    const result = await postQuery("thread-asset", "modules/reports/records/9/propose/", { fields: { report: { attachment_id: 42 } } }, "query_record_propose", log);
    expect(result).toMatchObject({ error: "record_assets_backend_update_required" });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect((fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1]).not.toHaveProperty("method", "POST");
  });
  it("checks support then submits the unmodified attachment reference", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ record_asset_references: true }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ requires_confirmation: true }) });
    vi.stubGlobal("fetch", fetchMock);
    const fields = { report: { attachment_id: 42 } };
    expect(await postQuery("thread-asset", "modules/reports/records/9/propose/", { fields }, "query_record_propose", log)).toMatchObject({ requires_confirmation: true });
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ fields });
  });
  it("checks support before posting references inside repeater rows", async () => {
    const fetchMock = vi.fn().mockResolvedValueOnce({ ok: true, json: async () => ({ record_asset_references: true }) })
      .mockResolvedValueOnce({ ok: true, json: async () => ({ requires_confirmation: true }) });
    vi.stubGlobal("fetch", fetchMock);
    const fields = { rep_adjuntos: [{ file_adjunto: "/media/register_files/a.pdf" }, { file_adjunto: { attachment_id: 7827 } }] };
    expect(containsRecordAssetReference({ fields })).toBe(true);
    await postQuery("thread-asset", "modules/gastos/records/9/propose/", { fields }, "query_record_propose", log);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(JSON.parse(fetchMock.mock.calls[1][1].body)).toEqual({ fields });
  });
  it("tells the agent how to use repeaters and to verify every cell", () => {
    expect(RECORD_ASSET_GUIDANCE).toContain("slug_repetidor: [{columna: {attachment_id: ID}");
    expect(RECORD_ASSET_GUIDANCE).toContain("status=executed no basta");
    expect(RECORD_ASSET_GUIDANCE).toContain("cada celda");
  });
  it("does not add an extra call for ordinary proposals", async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, json: async () => ({ requires_confirmation: true }) }));
    vi.stubGlobal("fetch", fetchMock);
    await postQuery("thread-asset", "modules/reports/records/9/propose/", { fields: { title: "Updated" } }, "query_record_propose", log);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});
