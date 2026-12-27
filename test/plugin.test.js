import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { load } from "../dist/config.js";
import { Memory, ROOT } from "../dist/memory.js";
import plugin from "../dist/index.js";
import { createWebServer } from "../dist/web.js";

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "memory-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = {
    XDG_CONFIG_HOME: root,
    SUPABASE_URL: "https://example.supabase.co",
    SUPABASE_SECRET_KEY: "mock-service-key",
  };
  const config = await load("/work/demo", env);
  const calls = [];
  const http = async (url, options) => {
    const u = new URL(url);
    const name = u.pathname.split("/").pop();
    const body = options.body && JSON.parse(options.body);
    calls.push({ u, name, body, options });
    if (options.method === "PATCH")
      return Response.json(body.content === "missing" ? [] : [body]);
    if (options.method === "DELETE") return Response.json([{}]);
    const data = {
      memory_entities: [{ name: "API", entity_type: "server" }],
      memory_all_observations: [
        { entity_name: null, content: "О проекте" },
        { entity_name: "API", content: "Порт сервера" },
      ],
      memory_add_observations: body?.p_observations?.map((content) => ({
        content,
      })),
    };
    return Response.json(data[name] ?? null);
  };
  return { env, config, http, calls, db: new Memory(config, http) };
}

test("Web: defaults, loopback and port validation", async (t) => {
  const { config, env } = await fixture(t);
  assert.deepEqual(config.web, { enabled: true, host: "127.0.0.1", port: 4848 });
  for (const web of [{ host: "0.0.0.0" }, { port: 0 }, { port: 1.2 }, { port: 65536 }]) {
    await writeFile(config.file, JSON.stringify({ web }));
    await assert.rejects(load("/work/demo", env));
  }
  await writeFile(config.file, '{"web":{"enabled":false,"port":5544}}');
  const { web } = await load("/work/demo", env);
  assert.equal(web.enabled, false);
  assert.equal(web.port, 5544);
});

test("Web: local API, project isolation, secret filtering and confirmation", async (t) => {
  const { config, http, calls } = await fixture(t);
  const db = new Memory(config, async (url, opts) => {
    const u = new URL(url);
    if (u.pathname.endsWith("/memory_all_observations") && !u.searchParams.has("project"))
      return Response.json([
        { project: "other", content: "first" },
        { project: "demo", content: "second" },
        { project: "demo", content: config.secretKey },
      ]);
    if (new URL(url).pathname.endsWith("/memory_projects") && opts.method === "GET")
      return Response.json([{ name: "demo" }, { name: "other" }]);
    return http(url, opts);
  });
  const server = createWebServer(() => db);
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = (body, from = origin) => fetch(origin + "/api", {
    method: "POST",
    headers: { origin: from, "Content-Type": "application/json", "X-Memory-UI": "1" },
    body: JSON.stringify({ project: "other", ...body }),
  });
  for (const asset of ["/", "/app.js", "/style.css"]) {
    const response = await fetch(origin + asset);
    assert.equal(response.status, 200);
    assert.doesNotMatch(await response.text(), /[а-яё]/i);
  }
  assert.equal((await fetch(origin + "/package.json")).status, 404);
  assert.equal((await api({ action: "read" }, "https://example.org")).status, 403);
  assert.equal(calls.length, 0);
  assert.equal((await api({ action: "read", project: "unknown" })).status, 404);
  const overview = await (await api({ action: "readAll" })).json();
  assert.deepEqual(overview.observations.map(row => row.project), ["other", "demo"]);
  assert.equal(overview.hidden, 1);
  assert.equal((await api({ action: "deleteProject", project: "*", confirmation: "*" })).status, 404);
  const result = await (await api({ action: "read" })).json();
  assert.equal(result.observations.length, 2);
  assert.equal(calls.at(-1).u.searchParams.get("project"), "eq.other");
  assert.equal(config.project, "demo");
  const secret = await api({ action: "add", content: config.secretKey });
  assert.equal(secret.status, 400);
  assert.ok(!(await secret.text()).includes(config.secretKey));
  assert.equal((await api({ action: "add", content: "note" })).status, 200);
  assert.equal(calls.at(-1).body.p_project, "other");
  for (const action of ["edit", "delete"]) {
    const r = await api({ action, previous: "note", content: "new", entity: "API" });
    assert.deepEqual(await r.json(), { changed: 1 });
    assert.equal(calls.at(-1).u.searchParams.get("entity_name"), "eq.API");
  }
  const count = calls.length;
  assert.equal((await api({ action: "deleteProject", confirmation: "demo" })).status, 400);
  assert.equal(calls.length, count);
  assert.equal((await api({ action: "deleteProject", confirmation: "other" })).status, 200);
  assert.equal(calls.at(-1).u.searchParams.get("name"), "eq.other");
  config.secretKey = "";
  assert.equal((await api({ action: "projects" })).status, 503);
});

test("JSONC: создание, права, окружение и сохранность правок", async (t) => {
  const { config, env } = await fixture(t);
  assert.ok(!(await readFile(config.file, "utf8")).includes('"project"'));
  assert.equal(config.project, "demo");
  assert.equal((await load("/other/demo", env)).project, "demo");
  assert.equal((await stat(config.file)).mode & 0o777, 0o600);
  assert.ok(
    !(await readFile(config.file, "utf8")).includes(env.SUPABASE_SECRET_KEY),
  );
  const custom =
    '{// комментарий\n"project":{"overrides":{"/path/demo":"second"}},}';
  await writeFile(config.file, custom);
  assert.equal((await load("/path/demo", env)).project, "second");
  assert.equal(await readFile(config.file, "utf8"), custom);
  await writeFile(config.file, '{"enabled": "false"}');
  await assert.rejects(load("/path/demo", env));
});
test("Bash fallback: opt-in, literal pair only, no management token", async (t) => {
  const { config, env } = await fixture(t);
  const vars = { XDG_CONFIG_HOME: env.XDG_CONFIG_HOME, HOME: env.XDG_CONFIG_HOME };
  const bash = join(vars.HOME, ".bashrc");
  const exports = `export SUPABASE_URL="https://demo.supabase.co/"
export SUPABASE_SECRET_KEY='sb_secret_test'
export SUPABASE_ACCESS_TOKEN=sbp_unused`;
  await writeFile(bash, exports);
  assert.equal((await load("/work/demo", vars)).secretKey, "");
  await writeFile(config.file, JSON.stringify({ supabase: {
    readBashExports: true, url: "{env:SUPABASE_URL}", secretKey: "{env:SUPABASE_SECRET_KEY}",
  } }));
  const local = await load("/work/demo", { ...vars, SUPABASE_ACCESS_TOKEN: "unused" });
  assert.equal(local.url, "https://demo.supabase.co");
  assert.equal(local.secretKey, "sb_secret_test");
  assert.equal(local.accessToken, "");
  const mixed = await load("/work/demo", { ...vars, SUPABASE_URL: "https://example.com" });
  assert.equal(mixed.secretKey, "");
  await writeFile(bash, exports.replace("demo.supabase.co", "example.com"));
  assert.equal((await load("/work/demo", vars)).secretKey, "");
  await writeFile(bash, exports.replace("sb_secret_test", "$(echo sb_secret_test)"));
  assert.equal((await load("/work/demo", vars)).secretKey, "");
});

test("JSONC: ссылки {env:ИМЯ}, прямые значения и пустые поля", async (t) => {
  const { config, env } = await fixture(t);
  const vars = {
    ...env,
    CUSTOM_KEY: "custom-key",
    CUSTOM_TOKEN: "custom-token",
  };
  const raw = JSON.stringify({
    supabase: {
      url: "{env:SUPABASE_URL}",
      secretKey: "{env:CUSTOM_KEY}",
      accessToken: "{env:CUSTOM_TOKEN}",
    },
  });
  await writeFile(config.file, raw);
  const c = await load("/work/demo", vars);
  assert.equal(c.url, env.SUPABASE_URL);
  assert.equal(c.secretKey, vars.CUSTOM_KEY);
  assert.equal(c.accessToken, vars.CUSTOM_TOKEN);
  assert.ok(c.sensitive(vars.CUSTOM_KEY));
  assert.equal(await readFile(config.file, "utf8"), raw);
  assert.equal((await load("/work/demo", env)).secretKey, "");
  await writeFile(config.file, '{"supabase":{"url":"","secretKey":"direct"}}');
  const direct = await load("/work/demo", env);
  assert.equal(direct.url, env.SUPABASE_URL);
  assert.equal(direct.secretKey, "direct");
  await writeFile(config.file, raw.replace("env:CUSTOM_KEY", "env.CUSTOM_KEY"));
  await assert.rejects(load("/work/demo", vars), /Проверьте настройки/);
});
test("JSONC: старый блок embedding игнорируется", async (t) => {
  const { config, env } = await fixture(t);
  assert.ok(!(await readFile(config.file, "utf8")).includes('"embedding"'));
  assert.equal("embed" in config, false);
  assert.equal("dimensions" in config, false);
  await writeFile(config.file, '{"embedding":{"enabled":true,"dimensions":512}}');
  const custom = await load("/work/demo", env);
  assert.equal("embed" in custom, false);
  assert.equal("dimensions" in custom, false);
  assert.equal(custom.project, "demo");
});
test("Повтор GET при временном сетевом сбое и лимит параллельных запросов", async (t) => {
  const { config, http } = await fixture(t);
  let failures = 1;
  const retryDb = new Memory(config, async (url, opts) => {
    if ((opts.method ?? "GET") === "GET" && failures > 0) {
      failures--;
      throw new TypeError("fetch failed");
    }
    return http(url, opts);
  });
  assert.equal((await retryDb.search("порт"))[0].name, "API");
  assert.equal(failures, 0);

  let posts = 0;
  const writeDb = new Memory(config, async (url, opts) => {
    if ((opts.method ?? "GET") === "POST" && url.includes("memory_add_observations")) {
      posts++;
      throw new TypeError("fetch failed");
    }
    return http(url, opts);
  });
  await assert.rejects(writeDb.add(["факт"]));
  assert.equal(posts, 1);

  let probes = 0;
  const probeDb = new Memory(config, async (url, opts) => {
    if (url.includes("memory_assert_service_role") && probes++ === 0)
      throw new TypeError("fetch failed");
    return http(url, opts);
  });
  assert.equal((await probeDb.search("порт"))[0].name, "API");
  assert.equal(probes, 2);

  let active = 0,
    maxActive = 0;
  const parallelDb = new Memory(config, async (url, opts) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    try {
      return await http(url, opts);
    } finally {
      active--;
    }
  });
  const results = await Promise.all(
    Array.from({ length: 8 }, () => parallelDb.search("порт")),
  );
  assert.equal(results.every((r) => r[0].name === "API"), true);
  assert.ok(maxActive <= 3, `maxActive=${maxActive}`);
});
test("Поиск, проектные наблюдения и изоляция", async (t) => {
  const { db, calls } = await fixture(t);
  assert.equal((await db.search("ПОРТ"))[0].name, "API");
  assert.equal((await db.graph([ROOT]))[0].observations[0], "О проекте");
  for (const { u } of calls.slice(1))
    assert.equal(u.searchParams.get("project"), "eq.demo");
  assert.equal(
    calls.filter((c) => c.name === "memory_assert_service_role").length,
    1,
  );
});
test("RPC: дубликаты, фильтрация секретов и точное удаление", async (t) => {
  const { db, calls } = await fixture(t);
  await assert.rejects(db.add(["password=example"]));
  assert.equal(calls.length, 0);
  assert.deepEqual(await db.add(["порт", " порт "], "API"), ["порт"]);
  assert.equal(calls.at(-1).body.p_project, "demo");
  assert.equal(await db.forget(['тест,"а"'], "API"), 1);
  const { u, name } = calls.at(-1);
  assert.equal(name, "memory_entity_observations");
  assert.equal(u.searchParams.get("content"), 'in.("тест,\\"а\\"")');
  assert.equal(u.searchParams.get("entity_name"), "eq.API");
});
test("Поиск только текстовый и не обращается к embeddings", async (t) => {
  const { db, calls } = await fixture(t);
  assert.equal((await db.search("порт"))[0].name, "API");
  assert.equal(
    calls.some((c) => /embedding/.test(c.name) || c.name === "embeddings"),
    false,
  );
  assert.ok(calls.slice(1).every((c) => c.u.searchParams.get("project") === "eq.demo"));
});
test("Автоматическая настройка пустой, неполной и готовой базы", async (t) => {
  const { config } = await fixture(t);
  config.accessToken = "mock-management";
  for (const state of ["empty", "partial", "ready"]) {
    let probes = 0;
    const queries = [];
    const db = new Memory(config, async (url, options) => {
      if (new URL(url).hostname === "api.supabase.com") {
        assert.equal(options.headers.Authorization, "Bearer mock-management");
        assert.equal(options.headers.apikey, undefined);
        queries.push(JSON.parse(options.body).query);
        return Response.json([{ ready: state === "ready" }]);
      }
      assert.equal(options.headers.Authorization, undefined);
      if (++probes <= 2 && state === "empty")
        return Response.json({ code: "PGRST202" }, { status: 404 });
      return Response.json(null);
    });
    await Promise.all([db.init(), db.init()]);
    assert.match(queries[0], /to_regprocedure/);
    assert.equal(queries.length, state === "ready" ? 1 : 2);
    if (state !== "ready") {
      assert.doesNotMatch(queries[1], /vector|embedding|DROP TABLE|CREATE OR REPLACE/);
    }
  }
});
test("Нет изменений при ошибках доступа, без токена и при старом запрете", async (t) => {
  const { config, env } = await fixture(t);
  for (const status of [401, 403, 404, 500]) {
    const db = new Memory({ ...config, accessToken: "mock" }, async () =>
      Response.json({}, { status }),
    );
    await assert.rejects(db.init(), new RegExp(`HTTP ${status}`));
  }
  await writeFile(config.file, '{"supabase":{"autoInitSchema":false,"accessToken":"mock"}}');
  for (const c of [config, await load("/work/demo", env)]) {
    const db = new Memory(c, async (url) => {
      assert.equal(new URL(url).hostname, "example.supabase.co");
      return Response.json({ code: "PGRST202" }, { status: 404 });
    });
    await assert.rejects(db.init(), /SUPABASE_ACCESS_TOKEN/);
  }
});
test("Замена одного наблюдения в проекте или сущности", async (t) => {
  const { db, calls } = await fixture(t);
  await assert.rejects(db.update("old", "password=example"));
  assert.equal(calls.length, 0);
  assert.deepEqual(await db.update('old,"a"', " new ", "API"), { updated: 1 });
  const { u, name, options, body } = calls.at(-1);
  assert.equal(name, "memory_entity_observations");
  assert.equal(options.method, "PATCH");
  assert.equal(options.headers.Prefer, "return=representation");
  assert.deepEqual(body, { content: "new" });
  assert.equal(u.searchParams.get("project"), "eq.demo");
  assert.equal(u.searchParams.get("entity_name"), "eq.API");
  assert.equal(u.searchParams.get("content"), 'in.("old,\\"a\\"")');
  assert.deepEqual(await db.update("old", "missing"), { updated: 0 });
  assert.equal(calls.at(-1).name, "memory_observations");
  assert.equal(calls.at(-1).u.searchParams.has("entity_name"), false);
});

test("OpenCode: инструкции без автопоиска, режим Plan и отключение", async (t) => {
  const { config, env, http } = await fixture(t);
  assert.equal(config.capture, false);
  assert.equal(config.language, "ru");
  await writeFile(config.file, '{"memory":{"language":"invalid code"}}');
  await assert.rejects(load("/work/demo", env), /Проверьте настройки/);
  assert.equal(config.agentInstructions, true);
  const old = process.env;
  process.env = { ...env };
  t.after(() => { process.env = old; });
  t.mock.method(globalThis, "fetch", http);
  for (const agentInstructions of [true, false]) {
    await writeFile(config.file, JSON.stringify({
      memory: { autoRecall: false, agentInstructions }, web: { enabled: false },
    }));
    const hooks = {};
    const cleanup = await plugin.setup({
      location: { project: { directory: "/work/demo" } },
      command: { transform() {} },
      tool: { transform() {} },
      session: { hook: (key, f) => (hooks[key] = f) },
    });
    t.after(cleanup);
    for (const agent of ["build", "plan"]) {
      const system = [];
      await hooks.context({ sessionID: "test", agent, system });
      assert.equal(system.length, Number(agentInstructions));
      if (!agentInstructions) continue;
      assert.match(system[0].text, /memory_search/);
      assert.equal(system[0].text.includes("memory_update_observation"), agent === "build");
      if (agent === "plan") assert.match(system[0].text, /Read only/);
    }
  }
});

test("OpenCode: команда, контекст, сжатие, завершение и сбой сети", async (t) => {
  const { config, env, http, calls } = await fixture(t);
  await writeFile(config.file, '{"memory":{"autoCapture":true,"language":"EN"},"web":{"enabled":false}}');
  const prompts = [];
  const tools = [],
    hooks = {},
    commands = [];
  const old = process.env;
  process.env = { ...env };
  t.after(() => {
    process.env = old;
  });
  const mock = t.mock.method(globalThis, "fetch", http);
  let idle;
  const wait = new Promise((resolve) => {
    idle = resolve;
  });
  const model = { providerID: "test", id: "test" };
  const cleanup = await plugin.setup({
    location: { project: { directory: "/work/demo" } },
    command: { transform: (f) => f({ add: (v) => commands.push(v) }) },
    tool: { transform: (f) => f({ add: (v) => tools.push(v) }) },
    event: {
      async *subscribe() {
        await wait;
        yield { data: { sessionID: "session" } };
      },
    },
    session: {
      prompt: ({ text }) => prompts.push(text),
      hook: (key, f) => (hooks[key] = f),
      context: async () => [
        { type: "user", text: "порт" },
        {
          type: "assistant",
          finish: "stop",
          model,
          content: [{ type: "text", text: "Готово" }],
        },
      ],
    },
    experimental: {
      generate: { text: async ({ prompt }) => {
        prompts.push(prompt);
        return { text: '["Agreed port"]' };
      } },
    },
  });
  t.after(cleanup);
  assert.equal(tools.length, 10);
  assert.ok(tools.some((tool) => tool.name === "memory_update_observation"));
  assert.equal(commands[0].name, "memory");
  await commands[0].execute({ sessionID: "session", prompt: { text: "save" } });
  const event = {
    sessionID: "session",
    agent: "build",
    model,
    system: [],
    messages: [{ role: "user", content: [{ type: "text", text: "порт" }] }],
  };
  await hooks.context(event);
  assert.match(event.system[0].text, /memory_open_nodes/);
  assert.match(event.system[0].text, /ISO 639 code "en"/);
  assert.match(event.system[1].text, /Порт сервера/);
  await hooks.compaction(event);
  idle();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(prompts.length, 3);
  for (const prompt of prompts) assert.match(prompt, /ISO 639 code "en"/);
  assert.equal(
    calls.filter((c) => c.name === "memory_add_observations").length,
    2,
  );
  mock.mock.mockImplementation(async () => {
    throw new Error("offline");
  });
  const system = [];
  await hooks.context({ ...event, sessionID: "other", system });
  assert.deepEqual(system, [event.system[0]]);
});
