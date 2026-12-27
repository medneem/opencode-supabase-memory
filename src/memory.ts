import { readFile } from "node:fs/promises";
import type { Config } from "./config.js";

export const ROOT = "__project_observations__";
export type Entity = {
  name: string;
  entityType: string;
  observations: string[];
};
type Row = {
  name: string;
  entity_type: string;
  entity_name: string | null;
  content: string;
  created_at: string;
};
type Hit = { entity_name: string; entity_type: string; distance: number };
const words = (s: string) => [
  ...new Set(s.toLowerCase().match(/[\p{L}\p{N}_]+/gu)),
];
const quoted = (s: string) => `"${s.replace(/[\\"]/g, "\\$&")}"`;

export class SchemaError extends Error {}

export class Memory {
  private ready?: Promise<void>;
  constructor(
    readonly c: Config,
    private http = fetch,
  ) {}

  private async request<T>(
    url: string,
    headers: Record<string, string>,
    body?: unknown,
    method = body ? "POST" : "GET",
    timeout = 5000,
  ): Promise<T> {
    const r = await this.http(url, {
      method,
      headers: { "Content-Type": "application/json", ...headers },
      redirect: "error",
      signal: AbortSignal.timeout(timeout),
      body: JSON.stringify(body),
    });
    if (!r.ok) {
      if (r.status === 404 && url.startsWith(`${this.c.url}/rest/v1/`)) {
        const code = (await r.json().catch(() => null))?.code;
        if (code === "PGRST202" || code === "PGRST205")
          throw new SchemaError("Объекты памяти недоступны. Проверьте SUPABASE_ACCESS_TOKEN и доступ к Data API.");
      }
      throw new Error(`HTTP ${r.status}`);
    }
    const text = await r.text();
    return JSON.parse(text || "null");
  }

  private rest<T>(path: string, body?: unknown, method?: string) {
    const { url, secretKey } = this.c;
    const headers: Record<string, string> = { apikey: secretKey };
    if (secretKey.startsWith("eyJ"))
      headers.Authorization = `Bearer ${secretKey}`;
    if (method === "DELETE" || method === "PATCH")
      headers.Prefer = "return=representation";
    return this.request<T>(`${url}/rest/v1/${path}`, headers, body, method);
  }

  private async connect() {
    const { url, secretKey, accessToken, autoInit, dimensions } = this.c;
    if (!url || !secretKey)
      throw new Error("Укажите SUPABASE_URL и SUPABASE_SECRET_KEY");
    const probe = () => this.rest("rpc/memory_assert_service_role", {});
    let missing = false;
    try {
      await probe();
    } catch (e) {
      if (!(e instanceof SchemaError) || !autoInit || !accessToken) throw e;
      missing = true;
    }
    const ref = /^https:\/\/([a-z0-9]+)\.supabase\.co$/.exec(url)?.[1];
    if (!autoInit || !accessToken || !ref) {
      if (missing) throw new SchemaError("Для создания схемы нужен URL https://<ref>.supabase.co");
      return;
    }
    const query = (sql: string) =>
      this.request<{ ready: boolean }[]>(
        `https://api.supabase.com/v1/projects/${ref}/database/query`,
        { Authorization: `Bearer ${accessToken}` },
        { query: sql },
        "POST",
        30000,
      );
    const check = await readFile(new URL("../schemas/check.sql", import.meta.url), "utf8");
    const result = await query(check);
    const ready = result?.[0]?.ready;
    if (typeof ready !== "boolean")
      throw new SchemaError("Не удалось проверить схему Supabase");
    if (ready && !missing) return;
    if (!ready) {
      if (dimensions > 2000) throw new Error("Проверьте параметры инициализации схемы");
      const sql = await readFile(
        new URL("../schemas/supabase_schema.sql", import.meta.url),
        "utf8",
      );
      await query(sql.replaceAll("{{embedding_dimensions}}", String(dimensions)));
    }
    // После DDL PostgREST обновляет кеш асинхронно.
    for (const delay of [0, 200, 500, 1000, 2000]) {
      if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
      try {
        await probe();
        return;
      } catch (e) {
        if (!(e instanceof SchemaError)) throw e;
      }
    }
    throw new SchemaError("Схема пока недоступна через Data API. Повторите /memory.");
  }
  init() {
    return (this.ready ??= this.connect().catch((e) => {
      this.ready = undefined;
      throw e;
    }));
  }
  private async rpc<T>(name: string, args: object) {
    await this.init();
    return this.rest<T>("rpc/memory_" + name, {
      ...args,
      p_project: this.c.project,
    });
  }
  private async rows(table: string, select: string, order: string, scope: "current" | "all" = "current") {
    await this.init();
    const all: Row[] = [];
    while (true) {
      const params = new URLSearchParams({
        select,
        order,
        offset: String(all.length),
        limit: "500",
      });
      if (table !== "projects" && scope === "current")
        params.set("project", "eq." + this.c.project);
      const page = await this.rest<Row[]>(`memory_${table}?${params}`);
      all.push(...page);
      if (page.length < 500) return all;
    }
  }
  async projects() {
    return (await this.rows("projects", "name", "name")).map((r) => r.name);
  }
  // The local management UI shares the connection, never the active agent's scope.
  async webOverview() {
    const [entities, observations] = await Promise.all([
      this.rows("entities", "project,name,entity_type", "project,name", "all"),
      this.rows("all_observations", "project,entity_name,content,created_at",
        "created_at.desc,project,entity_name,content", "all"),
    ]);
    const safe = (row: Row) => !this.c.sensitive(JSON.stringify(row));
    const visible = observations.filter(safe);
    return {
      entities: entities.filter(safe),
      observations: visible,
      hidden: observations.length - visible.length,
    };
  }
  forProject(project: string) {
    const scoped = new Memory({ ...this.c, project }, this.http);
    scoped.ready = this.ready;
    return scoped;
  }
  async deleteProject() {
    await this.init();
    const params = new URLSearchParams({ name: "eq." + this.c.project });
    const rows = await this.rest<Row[]>(`memory_projects?${params}`, undefined, "DELETE");
    return rows.length;
  }
  async observations() {
    return this.rows(
      "all_observations",
      "entity_name,content,created_at",
      "created_at.desc,entity_name,content",
    );
  }
  async entities() {
    return this.rows("entities", "name,entity_type", "name");
  }
  async graph(names?: string[]) {
    const [nodes, notes] = await Promise.all([
      this.entities(),
      this.observations(),
    ]);
    const map = new Map<string, Entity>();
    if (notes.some((n) => n.entity_name === null))
      map.set(ROOT, {
        name: ROOT,
        entityType: "project_observations",
        observations: [],
      });
    for (const n of nodes)
      map.set(n.name, {
        name: n.name,
        entityType: n.entity_type,
        observations: [],
      });
    for (const n of notes)
      map.get(n.entity_name ?? ROOT)?.observations.push(n.content);
    return [...map.values()].filter((e) => !names || names.includes(e.name));
  }
  private check(value: unknown) {
    if (this.c.sensitive(JSON.stringify(value)))
      throw new Error("Обнаружен возможный секрет");
  }
  async add(observations: string[], name?: string) {
    this.check([observations, name]);
    const values = this.c.dedup
      ? [...new Set(observations.map((s) => s.trim()))]
      : observations;
    const rows = await this.rpc<Row[]>("add_observations", {
      p_observations: values,
      p_entity_name: name ?? null,
    });
    if (name && rows.length) await this.index(name);
    return rows.map((r) => r.content);
  }
  async create(entities: Entity[]) {
    this.check(entities);
    const rows = await this.rpc<(Row & { observations: string[] })[]>(
      "create_entities",
      { p_entities: entities },
    );
    for (const r of rows) await this.index(r.name);
    return rows.map((r) => ({
      name: r.name,
      entityType: r.entity_type,
      observations: r.observations,
    }));
  }
  async remove(names: string[]) {
    await this.rpc("delete_entities", { p_names: names });
    return { ok: true };
  }
  async update(oldText: string, newText: string, name?: string) {
    this.check([oldText, newText, name]);
    const content = this.c.dedup ? newText.trim() : newText;
    if (oldText === content) return { updated: 0 };
    await this.init();
    const params = new URLSearchParams({
      project: "eq." + this.c.project,
      content: `in.(${quoted(oldText)})`,
      select: "content",
    });
    if (name) params.set("entity_name", "eq." + name);
    const rows = await this.rest<Row[]>(
      `memory_${name ? "entity_" : ""}observations?${params}`,
      { content },
      "PATCH",
    );
    if (name && rows.length) await this.index(name);
    return { updated: rows.length };
  }
  async forget(values: string[], name?: string) {
    await this.init();
    const params = new URLSearchParams({
      project: "eq." + this.c.project,
      content: `in.(${values.map(quoted).join(",")})`,
    });
    if (name) params.set("entity_name", "eq." + name);
    const rows = await this.rest<Row[]>(
      `memory_${name ? "entity_" : ""}observations?${params}`,
      undefined,
      "DELETE",
    );
    if (name && rows.length) await this.index(name);
    return rows.length;
  }
  private validate(vector: number[]) {
    if (vector.length !== this.c.dimensions || !vector.every(Number.isFinite))
      throw new Error("Некорректный вектор");
    return vector;
  }
  async upsert(name: string, vector: number[]) {
    await this.rpc("upsert_embedding", {
      p_name: name,
      p_embedding: this.validate(vector),
    });
    return { ok: true };
  }
  async nearest(vector: number[], limit = this.c.limit) {
    const hits = await this.rpc<Hit[]>("search_embeddings", {
      p_embedding: this.validate(vector),
      p_limit: limit,
    });
    return hits.map((h) => ({
      entityName: h.entity_name,
      entityType: h.entity_type,
      distance: h.distance,
    }));
  }
  private async embedding(input: string) {
    this.check(input);
    const { model, apiKey, dimensions } = this.c;
    if (!apiKey) throw new Error("Нет OPENAI_API_KEY");
    const result = await this.request<{ data: { embedding: number[] }[] }>(
      "https://api.openai.com/v1/embeddings",
      { Authorization: `Bearer ${apiKey}` },
      { model, dimensions, input: input.slice(0, 8000) },
    );
    return result.data[0].embedding;
  }
  private async index(name: string) {
    if (!this.c.embed) return;
    try {
      const [e] = await this.graph([name]);
      if (e)
        await this.upsert(
          name,
          await this.embedding(
            [name, e.entityType, ...e.observations].join("\n"),
          ),
        );
    } catch {
      this.warn("обновление вектора");
    }
  }
  warn(stage: string) {
    if (this.c.debug)
      console.warn(`[opencode-supabase-memory] Ошибка: ${stage}`);
  }
  async search(query: string) {
    const terms = words(query).slice(0, 50);
    if (!terms.length) return [];
    await this.init();
    const [entities, hits] = await Promise.all([
      this.graph(),
      this.c.embed
        ? this.embedding(query)
            .then((v) => this.nearest(v))
            .catch(() => {
              this.warn("векторный поиск");
              return [];
            })
        : [],
    ]);
    const score = (text: string) => {
      const lower = text.toLowerCase();
      return terms.filter((t) => lower.includes(t)).length;
    };
    return entities
      .map((e) => {
        const hit = hits.find((h) => h.entityName === e.name);
        const notes = e.observations
          .map((text) => ({ text, n: score(text) }))
          .sort((a, b) => b.n - a.n);
        const rank =
          2 * score(`${e.name} ${e.entityType}`) +
          (notes[0]?.n ?? 0) +
          (hit ? Math.max(0, 1 - hit.distance) : 0);
        return {
          rank,
          entity: {
            ...e,
            observations: notes
              .filter((o) => e.name !== ROOT || o.n)
              .map((o) => o.text),
          },
        };
      })
      .filter(
        (x) =>
          x.rank > 0 &&
          (x.entity.name !== ROOT || x.entity.observations.length),
      )
      .sort((a, b) => b.rank - a.rank)
      .slice(0, this.c.limit)
      .map((x) => x.entity);
  }
}
