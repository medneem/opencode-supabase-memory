import { mkdir, readFile, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parse, type ParseError } from "jsonc-parser";

// Read only a literal URL/key pair. Never source the shell script or combine
// a key from the file with a destination supplied by another environment.
function bashConnection(source: string) {
  const values = new Map<string, string>();
  for (const line of source.split(/\r?\n/)) {
    const match = /^\s*export\s+(SUPABASE_URL|SUPABASE_SECRET_KEY)=(.*)$/.exec(line);
    if (!match) continue;
    const literal = /^(["']?)([\w:/.-]+)\1\s*$/.exec(match[2]);
    values.set(match[1], literal?.[2] ?? "");
  }
  const url = values.get("SUPABASE_URL") ?? "";
  const secretKey = values.get("SUPABASE_SECRET_KEY") ?? "";
  if (!/^https:\/\/[a-z0-9]+\.supabase\.co\/?$/.test(url) ||
      !/^sb_secret_[\w.-]+$/.test(secretKey)) return;
  return { url: url.replace(/\/$/, ""), secretKey };
}

export async function load(directory: string, env = process.env) {
  const root = join(
    env.XDG_CONFIG_HOME || join(homedir(), ".config"),
    "opencode",
  );
  const file = join(root, "opencode-supabase-memory.jsonc");
  const template = await readFile(
    new URL("../opencode-supabase-memory.jsonc", import.meta.url),
    "utf8",
  );
  await mkdir(root, { recursive: true, mode: 0o700 });
  try {
    await writeFile(file, template, { flag: "wx", mode: 0o600 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
  }
  const errors: ParseError[] = [];
  const raw = parse(await readFile(file, "utf8"), errors, {
    allowTrailingComma: true,
  });
  const defaults = parse(template);
  defaults.project = { autoDetect: true, name: null, overrides: {} };
  // В старых файлах сохраняем явный запрет на изменение базы.
  defaults.supabase.autoInitSchema = true;
  defaults.supabase.readBashExports = false;
  const invalid = () => {
    throw new Error(`Проверьте настройки в ${file}`);
  };
  if (errors.length || !raw || typeof raw !== "object" || Array.isArray(raw))
    invalid();
  // Ignore the legacy embedding block from older configs.
  delete raw.embedding;
  function group(key: string) {
    const obj = key ? (raw[key] ?? {}) : raw;
    const base = key ? defaults[key] : defaults;
    if (typeof obj !== "object" || Array.isArray(obj)) invalid();
    for (const [k, v] of Object.entries(obj)) {
      if (
        !Object.hasOwn(base, k) ||
        (k !== "name" && typeof base[k] !== typeof v)
      )
        invalid();
    }
    return { ...base, ...obj };
  }
  const { enabled, debug } = group("");
  const s = group("supabase"),
    m = group("memory"),
    w = group("web"),
    p = group("project");
  if (!p.overrides || Array.isArray(p.overrides)) invalid();
  if (!["127.0.0.1", "localhost"].includes(w.host)) invalid();
  if (!/^[a-z]{2,3}$/i.test(m.language)) invalid();
  const project =
    p.overrides[directory] ??
    p.name ??
    (p.autoDetect ? basename(directory) : "");
  if (
    typeof project !== "string" ||
    !/^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(project)
  )
    invalid();
  for (const [n, max] of [
    [w.port, 65535],
    [m.maxResults, 100],
    [m.maxContextTokens, 32000],
  ]) {
    if (!Number.isInteger(n) || n < 1 || n > max) invalid();
  }
  function setting(value: string, fallback: string): string {
    if (!value) return env[fallback] ?? "";
    const ref = /^\{env:([A-Za-z_][A-Za-z0-9_]*)\}$/.exec(value);
    if (ref) return Object.hasOwn(env, ref[1]) ? env[ref[1]] ?? "" : "";
    if (/\{env[:.]/.test(value)) invalid();
    return value;
  }
  let url = setting(s.url, "SUPABASE_URL").replace(/\/+$/, "");
  if (url && !/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(url)) invalid();
  let secretKey = setting(s.secretKey, "SUPABASE_SECRET_KEY");
  let accessToken = setting(s.accessToken, "SUPABASE_ACCESS_TOKEN");
  if (enabled && s.readBashExports && !url && !secretKey &&
      (!s.url || s.url === "{env:SUPABASE_URL}") &&
      (!s.secretKey || s.secretKey === "{env:SUPABASE_SECRET_KEY}")) {
    const source = await readFile(join(env.HOME || homedir(), ".bashrc"), "utf8")
      .catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return "";
        throw error;
      });
    const pair = bashConnection(source);
    if (pair) {
      ({ url, secretKey } = pair);
      accessToken = "";
    }
  }
  return {
    file,
    enabled: Boolean(enabled),
    debug: Boolean(debug),
    web: {
      enabled: Boolean(w.enabled),
      host: String(w.host),
      port: Number(w.port),
    },
    project: String(project),
    url: String(url),
    secretKey,
    accessToken,
    autoInit: Boolean(s.autoInitSchema),
    recall: Boolean(m.autoRecall),
    agentInstructions: Boolean(m.agentInstructions),
    language: String(m.language).toLowerCase(),
    capture: Boolean(m.autoCapture),
    compact: Boolean(m.captureOnCompaction),
    limit: Number(m.maxResults),
    budget: Number(m.maxContextTokens),
    dedup: Boolean(m.deduplicate),
    sensitive(text: string) {
      return (
        [secretKey, accessToken].some((k) => k && text.includes(k)) ||
        /sb_(secret|publishable|p)_|sbp_|sk-[\w-]{12}|gh[pousr]_|github_pat_|AKIA[A-Z0-9]{16}|eyJ[\w-]+\.[\w-]+\.|bearer\s+\S+|-----BEGIN .*PRIVATE KEY|:\/\/[^/\s]+:[^/\s]+@|(?:пароль|токен|password|token|secret(?:_?key)?|api[_-]?key)\\?["']?\s*[:=]\s*\S/i.test(
          text,
        )
      );
    },
  };
}
export type Config = Awaited<ReturnType<typeof load>>;
