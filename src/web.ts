import { createServer, type IncomingMessage, type Server } from "node:http";
import { readFile } from "node:fs/promises";
import { Memory, ROOT } from "./memory.js";

class WebError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function body(req: IncomingMessage) {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    if (length > 65536) throw new WebError(413, "Request too large.");
    chunks.push(chunk);
  }
  try {
    const data = JSON.parse(Buffer.concat(chunks).toString());
    if (data && typeof data === "object" && !Array.isArray(data))
      return data as Record<string, unknown>;
  } catch {}
  throw new WebError(400, "Invalid request.");
}

function field(value: unknown, max = 12000) {
  if (typeof value !== "string" || !value.trim() || value.length > max)
    throw new WebError(400, "Check the text and entity name.");
  return value;
}

async function api(db: Memory, input: Record<string, unknown>) {
  const { action, project, entity, content, previous, confirmation } = input;
  if (!db.c.url || !db.c.secretKey)
    throw new WebError(503, "Set SUPABASE_URL and SUPABASE_SECRET_KEY in OpenCode, then run /reload.");
  if (action === "projects")
    return { projects: await db.projects(), current: db.c.project };
  if (action === "readAll") return db.webOverview();
  if (typeof project !== "string" || !/^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(project) ||
      (project !== db.c.project && !(await db.projects()).includes(project)))
    throw new WebError(404, "Project unavailable. Refresh the project list.");
  await db.init();
  const scoped = db.forProject(project);
  if (action === "read") {
    const [entities, observations] = await Promise.all([
      scoped.entities(), scoped.observations(),
    ]);
    return { entities, observations };
  }
  if (action === "deleteProject") {
    if (confirmation !== project) throw new WebError(400, "Project name does not match.");
    return { changed: await scoped.deleteProject() };
  }
  const name = entity == null ? undefined : field(entity, 256);
  if (name === ROOT) throw new WebError(400, "Reserved entity name.");
  if (action === "delete")
    return { changed: await scoped.forget([field(previous)], name) };
  const value = field(content).trim();
  if (db.c.sensitive(JSON.stringify([name, value])))
    throw new WebError(400, "Possible secret detected. Remove sensitive information.");
  if (action === "add")
    return { changed: (await scoped.add([value], name)).length };
  if (action === "edit")
    return { changed: (await scoped.update(field(previous), value, name)).updated };
  throw new WebError(400, "Unknown action.");
}

const assets = new Map([
  ["/", ["index.html", "text/html"]],
  ["/app.js", ["app.js", "text/javascript"]],
  ["/style.css", ["style.css", "text/css"]],
]);

export function createWebServer(current: () => Memory) {
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "same-origin");
    res.setHeader("Content-Security-Policy",
      "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'; object-src 'none'");
    const json = (status: number, value: unknown) => {
      res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify(value));
    };
    try {
      const { host, origin } = req.headers;
      const suffix = req.socket.localPort === 80 ? "" : `:${req.socket.localPort}`;
      if (host !== `127.0.0.1${suffix}` && host !== `localhost${suffix}`)
        throw new WebError(403, "Invalid host.");
      const asset = assets.get(req.url ?? "");
      if (asset && req.method === "GET") {
        const data = await readFile(new URL(`../web/${asset[0]}`, import.meta.url));
        res.writeHead(200, { "Content-Type": `${asset[1]}; charset=utf-8` });
        res.end(data);
        return;
      }
      if (req.url !== "/api" || req.method !== "POST")
        throw new WebError(404, "Not found.");
      if (origin !== `http://${host}` || req.headers["x-memory-ui"] !== "1" ||
          req.headers["content-type"] !== "application/json")
        throw new WebError(403, "Use the local web interface.");
      const db = current();
      const result = await api(db, await body(req));
      if (db.c.sensitive(JSON.stringify(result)))
        throw new WebError(403, "Results hidden because they may contain a secret.");
      json(200, result);
    } catch (e) {
      if (e instanceof WebError) json(e.status, { error: e.message });
      else if (e instanceof Error && e.message === "HTTP 409")
        json(409, { error: "This observation already exists." });
      else json(502, { error: "Operation failed. Check Supabase connectivity, permissions and schema." });
    }
  });
}

// Several OpenCode projects can share one server in the same process.
const listeners = new Map<number, { server: Server; clients: Set<Memory> }>();
export function startWeb(db: Memory) {
  const { enabled, port } = db.c.web;
  if (!enabled) return () => {};
  let entry = listeners.get(port);
  if (!entry) {
    const clients = new Set([db]);
    const server = createWebServer(() => [...clients].at(-1)!);
    entry = { server, clients };
    listeners.set(port, entry);
    server.on("error", (e: NodeJS.ErrnoException) => {
      if (listeners.get(port) === entry) listeners.delete(port);
      console.warn(`[opencode-supabase-memory] Web interface unavailable on port ${port}: ${e.code}`);
    });
    const host = db.c.web.host === "localhost" ? "127.0.0.1" : db.c.web.host;
    server.listen(port, host).unref();
  }
  entry.clients.add(db);
  return () => {
    if (!entry.clients.delete(db) || entry.clients.size) return;
    if (listeners.get(port) === entry) listeners.delete(port);
    entry.server.close();
  };
}
