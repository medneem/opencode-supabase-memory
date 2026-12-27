import type { Plugin } from "@opencode/plugin";
import { Memory, ROOT, SchemaError, type Entity } from "./memory.js";

const text = { type: "string", minLength: 1, pattern: "\\S" };
const name = { ...text, maxLength: 256, pattern: `^(?!${ROOT}$).*\\S` };
const array = (items: object) => ({
  type: "array",
  items,
  minItems: 1,
  maxItems: 100,
});
const observations = array(text);
const object = (
  properties: Record<string, object>,
  required = Object.keys(properties),
) => ({ type: "object", properties, required, additionalProperties: false });
const empty = object({});
const notes = object({ observations, entityName: name }, ["observations"]);
const entity = object({
  name,
  entityType: text,
  observations: { ...observations, minItems: 0 },
});

export async function register(ctx: Plugin.Context, db: Memory) {
  const c = db.c;
  await ctx.command.transform((editor) =>
    editor.add({
      name: "memory",
      description: "Память проекта: состояние, поиск и управление",
      async execute({ sessionID, prompt, delivery }) {
        await ctx.session.prompt({
          ...prompt,
          sessionID,
          delivery,
          text: `Use memory_* tools for the current project. Write new observations in the language with ISO 639 code "${c.language}". ${prompt.text.trim() || "Call memory_status and report the result in the user's language."}`,
        });
      },
    }),
  );
  await ctx.tool.transform((editor) => {
    function tool<T>(
      id: string,
      description: string,
      input: ReturnType<typeof object>,
      run: (args: T) => Promise<unknown>,
    ) {
      editor.add({
        name: `memory_${id}`,
        description,
        input,
        async execute(args, context) {
          if (id.startsWith("delete_") || id === "list_projects" || id === "update_observation") {
            await ctx.permission.assert({
              sessionID: context.sessionID,
              agent: context.agent,
              source: {
                type: "tool",
                messageID: context.messageID,
                id: context.id,
              },
              action: `memory_${id}`,
              resources: [c.project],
              save: [c.project],
            });
          }
          try {
            const result = await run(args as T);
            const content = JSON.stringify(result);
            if (c.sensitive(content))
              return { content: "Результат скрыт: возможный секрет." };
            return { content };
          } catch (e) {
            if (e instanceof SchemaError) throw e;
            const reason =
              e instanceof Error &&
              /^(HTTP \d{3}|Укажите SUPABASE_URL и SUPABASE_SECRET_KEY|Обнаружен возможный секрет|Некорректный вектор|Проверьте параметры инициализации схемы)$/.test(
                e.message,
              )
                ? e.message
                : "Проверьте подключение и параметры запроса";
            throw new Error(`Память: ${reason}`);
          }
        },
      });
    }
    tool("status", "Состояние и статистика памяти проекта", empty, async () => {
      const state = {
        project: c.project,
        file: c.file,
        embedding: c.embed,
        autoRecall: c.recall,
        agentInstructions: c.agentInstructions,
        language: c.language,
        autoCapture: c.capture,
      };
      if (!c.url || !c.secretKey)
        return {
          ...state,
          connected: false,
          required: ["SUPABASE_URL", "SUPABASE_SECRET_KEY"],
        };
      const nodes = await db.graph();
      return {
        ...state,
        connected: true,
        entities: nodes.filter((n) => n.name !== ROOT).length,
        observations: nodes.reduce((s, n) => s + n.observations.length, 0),
      };
    });
    if (!c.url || !c.secretKey) return;
    tool(
      "search",
      "Поиск по памяти текущего проекта",
      object({ query: text }),
      async ({ query }: { query: string }) => ({
        entities: await db.search(query),
      }),
    );
    tool(
      "read_graph",
      "Все сущности и наблюдения текущего проекта",
      empty,
      async () => ({ entities: await db.graph() }),
    );
    tool(
      "open_nodes",
      "Открыть сущности по именам",
      object({ names: array(text) }),
      async ({ names }: { names: string[] }) => ({
        entities: await db.graph(names),
      }),
    );
    tool("list_projects", "Список имён проектов по явному запросу", empty, () =>
      db.projects(),
    );
    type Notes = { observations: string[]; entityName?: string };
    tool(
      "add",
      "Добавить факты к сущности или проекту. Не сохранять секреты.",
      notes,
      (a: Notes) => db.add(a.observations, a.entityName),
    );
    tool(
      "update_observation",
      "Заменить точный текст наблюдения. Без entityName — только в проекте. updated: 0 означает, что замены не было.",
      object({ oldText: text, newText: text, entityName: name }, ["oldText", "newText"]),
      (a: { oldText: string; newText: string; entityName?: string }) =>
        db.update(a.oldText, a.newText, a.entityName),
    );
    tool(
      "create_entities",
      "Создать сущности с наблюдениями",
      object({ entities: array(entity) }),
      (a: { entities: Entity[] }) => db.create(a.entities),
    );
    tool(
      "delete_entities",
      "По просьбе пользователя удалить сущности со всеми наблюдениями",
      object({ names: array(name) }),
      (a: { names: string[] }) => db.remove(a.names),
    );
    tool(
      "delete_observations",
      "Удалить точные тексты наблюдений. Без entityName — только из проекта.",
      notes,
      (a: Notes) => db.forget(a.observations, a.entityName),
    );
    const embedding = {
      type: "array",
      items: { type: "number" },
      minItems: c.dimensions,
      maxItems: c.dimensions,
    };
    tool(
      "upsert_embedding",
      "Установить готовый вектор сущности",
      object({ entityName: name, embedding }),
      (a: { entityName: string; embedding: number[] }) =>
        db.upsert(a.entityName, a.embedding),
    );
    tool(
      "search_embeddings",
      "Поиск по готовому вектору",
      object(
        { embedding, limit: { type: "integer", minimum: 1, maximum: 100 } },
        ["embedding"],
      ),
      (a: { embedding: number[]; limit?: number }) =>
        db.nearest(a.embedding, a.limit),
    );
  });
}
