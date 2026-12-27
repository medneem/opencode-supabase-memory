-- Схема удаленного хранилища Supabase. Плагин создаёт недостающие объекты
-- и подставляет размерность вместо {{embedding_dimensions}}.

-- Расширение pgvector добавляет тип vector для хранения embeddings.
SELECT pg_advisory_xact_lock(hashtext('opencode-supabase-memory'));
CREATE SCHEMA IF NOT EXISTS extensions;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA extensions;
SET LOCAL search_path = public, extensions, pg_catalog;

-- Схема предназначена только для серверного ключа service_role.

-- Реестр проектов. Имя проекта используется как стабильный первичный ключ
-- во всех таблицах, так как оно является идентификатором в MCP API.
CREATE TABLE IF NOT EXISTS public.memory_projects (
    name text PRIMARY KEY
);

-- Уникальные наблюдения проекта, не привязанные к конкретной сущности.
-- Удаление проекта каскадно удаляет его наблюдения, а created_at заполняется
-- базой данных, чтобы время не зависело от часов приложения.
CREATE TABLE IF NOT EXISTS public.memory_observations (
    project text NOT NULL REFERENCES public.memory_projects(name) ON DELETE CASCADE,
    content text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (project, content)
);

-- Ускоряет вывод последних наблюдений в веб-интерфейсе.
CREATE INDEX IF NOT EXISTS memory_observations_created_at_idx
    ON public.memory_observations(created_at DESC);

-- Сущности проекта. Составной первичный ключ разрешает одинаковые имена
-- сущностей в разных проектах и запрещает их дублирование внутри проекта.
CREATE TABLE IF NOT EXISTS public.memory_entities (
    project text NOT NULL REFERENCES public.memory_projects(name) ON DELETE CASCADE,
    name text NOT NULL, entity_type text NOT NULL, PRIMARY KEY(project, name)
);

-- Наблюдения сущностей хранятся отдельно от наблюдений проекта.
CREATE TABLE IF NOT EXISTS public.memory_entity_observations (
    project text NOT NULL,
    entity_name text NOT NULL,
    content text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY(project, entity_name, content),
    FOREIGN KEY(project, entity_name)
        REFERENCES public.memory_entities(project, name) ON DELETE CASCADE
);

-- Единый источник для постраничного журнала браузера памяти.
DO $install$
BEGIN
IF to_regclass('public.memory_all_observations') IS NULL THEN
CREATE VIEW public.memory_all_observations AS
SELECT project, NULL::text AS entity_name, content, created_at
FROM public.memory_observations
UNION ALL
SELECT project, entity_name, content, created_at
FROM public.memory_entity_observations;
ALTER VIEW public.memory_all_observations SET (security_invoker = true);
END IF;
END $install$;

-- Один embedding на сущность. Составной внешний ключ сохраняет целостность
-- и каскадно удаляет вектор вместе с удаленной сущностью.
CREATE TABLE IF NOT EXISTS public.memory_embeddings (
    project text NOT NULL, name text NOT NULL, embedding extensions.vector({{embedding_dimensions}}) NOT NULL,
    PRIMARY KEY(project, name), FOREIGN KEY(project, name) REFERENCES public.memory_entities(project, name) ON DELETE CASCADE
);

-- CREATE TABLE IF NOT EXISTS не проверяет размер существующей vector-колонки.
DO $$
DECLARE
    stored_type text;
BEGIN
    SELECT pg_catalog.format_type(a.atttypid, a.atttypmod)
      INTO stored_type
      FROM pg_catalog.pg_attribute AS a
      JOIN pg_catalog.pg_class AS c ON c.oid = a.attrelid
      JOIN pg_catalog.pg_namespace AS n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname = 'memory_embeddings'
       AND a.attname = 'embedding'
       AND NOT a.attisdropped;
    IF stored_type <> 'vector({{embedding_dimensions}})' THEN
        RAISE EXCEPTION 'Размерность существующих embeddings: %, настроенная: vector({{embedding_dimensions}})', stored_type;
    END IF;
END
$$;

DO $install$
BEGIN
IF to_regprocedure('public.memory_assert_service_role()') IS NULL THEN
CREATE FUNCTION public.memory_assert_service_role()
RETURNS void
LANGUAGE plpgsql
STABLE
SET search_path = pg_catalog, public
AS $$
BEGIN
    IF auth.role() IS DISTINCT FROM 'service_role' THEN
        RAISE EXCEPTION 'Требуется ключ Supabase service_role' USING ERRCODE = '42501';
    END IF;
END
$$;

END IF;
IF to_regprocedure('public.memory_add_observations(text,jsonb,text)') IS NULL THEN
CREATE FUNCTION public.memory_add_observations(
    p_project text, p_observations jsonb, p_entity_name text DEFAULT NULL
)
RETURNS TABLE(content text, ordinal bigint)
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE item record;
    stored_count integer;
    new_count integer;
BEGIN
    IF jsonb_typeof(p_observations) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Наблюдения должны быть JSON-массивом' USING ERRCODE = '22023';
    END IF;
    IF jsonb_array_length(p_observations) > 100 THEN
        RAISE EXCEPTION 'За один запрос можно передать не более 100 наблюдений' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.memory_projects(name) VALUES (p_project) ON CONFLICT DO NOTHING;
    IF p_entity_name IS NOT NULL THEN
        INSERT INTO public.memory_entities(project, name, entity_type)
        VALUES (p_project, p_entity_name, 'observation') ON CONFLICT DO NOTHING;
        SELECT COUNT(*) INTO stored_count
        FROM public.memory_entity_observations
        WHERE project = p_project AND entity_name = p_entity_name;
        SELECT COUNT(*) INTO new_count
        FROM (
            SELECT DISTINCT value #>> '{}' AS content
            FROM jsonb_array_elements(p_observations)
        ) AS incoming
        WHERE NOT EXISTS (
            SELECT 1 FROM public.memory_entity_observations AS observation
            WHERE observation.project = p_project AND observation.entity_name = p_entity_name
              AND observation.content = incoming.content
        );
    END IF;
    IF p_entity_name IS NULL THEN
        SELECT COUNT(*) INTO stored_count
        FROM public.memory_observations
        WHERE project = p_project;
        SELECT COUNT(*) INTO new_count
        FROM (
            SELECT DISTINCT value #>> '{}' AS content
            FROM jsonb_array_elements(p_observations)
        ) AS incoming
        WHERE NOT EXISTS (
            SELECT 1 FROM public.memory_observations AS observation
            WHERE observation.project = p_project AND observation.content = incoming.content
        );
    END IF;
    IF stored_count + new_count > 100 THEN
        RAISE EXCEPTION 'У проекта или сущности может быть не более 100 наблюдений' USING ERRCODE = '22023';
    END IF;
    FOR item IN
        SELECT value #>> '{}' AS value, min(ord)::bigint AS ord
        FROM jsonb_array_elements(p_observations) WITH ORDINALITY AS input(value, ord)
        GROUP BY value #>> '{}'
        ORDER BY min(ord)
    LOOP
        IF p_entity_name IS NULL THEN
            INSERT INTO public.memory_observations(project, content)
            VALUES (p_project, item.value) ON CONFLICT DO NOTHING;
        ELSE
            INSERT INTO public.memory_entity_observations(project, entity_name, content)
            VALUES (p_project, p_entity_name, item.value) ON CONFLICT DO NOTHING;
        END IF;
        IF FOUND THEN content := item.value; ordinal := item.ord; RETURN NEXT; END IF;
    END LOOP;
END
$$;

END IF;
IF to_regprocedure('public.memory_create_entities(text,jsonb)') IS NULL THEN
CREATE FUNCTION public.memory_create_entities(p_project text, p_entities jsonb)
RETURNS TABLE(name text, entity_type text, observations jsonb, ordinal bigint)
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
DECLARE item record;
    entity_id_name text;
    stored_count integer;
    new_count integer;
BEGIN
    IF jsonb_typeof(p_entities) IS DISTINCT FROM 'array' THEN
        RAISE EXCEPTION 'Сущности должны быть JSON-массивом' USING ERRCODE = '22023';
    END IF;
    IF jsonb_array_length(p_entities) > 100 THEN
        RAISE EXCEPTION 'За один запрос можно передать не более 100 сущностей' USING ERRCODE = '22023';
    END IF;
    SELECT COUNT(*) INTO stored_count
    FROM public.memory_entities
    WHERE project = p_project;
    SELECT COUNT(*) INTO new_count
    FROM (
        SELECT DISTINCT input.value->>'name' AS entity_name
        FROM jsonb_array_elements(p_entities) AS input(value)
    ) AS incoming
    WHERE NOT EXISTS (
        SELECT 1 FROM public.memory_entities AS entity
        WHERE entity.project = p_project AND entity.name = incoming.entity_name
    );
    IF stored_count + new_count > 100 THEN
        RAISE EXCEPTION 'В проекте может быть не более 100 сущностей' USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.memory_projects(name) VALUES (p_project) ON CONFLICT DO NOTHING;
    FOR item IN SELECT value, ord FROM jsonb_array_elements(p_entities) WITH ORDINALITY AS input(value, ord) ORDER BY ord LOOP
        entity_id_name := item.value->>'name';
        IF jsonb_typeof(COALESCE(item.value->'observations', '[]'::jsonb)) <> 'array' THEN
            RAISE EXCEPTION 'Наблюдения сущности должны быть JSON-массивом' USING ERRCODE = '22023';
        END IF;
        IF jsonb_array_length(COALESCE(item.value->'observations', '[]'::jsonb)) > 100 THEN
            RAISE EXCEPTION 'У сущности может быть не более 100 наблюдений' USING ERRCODE = '22023';
        END IF;
        INSERT INTO public.memory_entities(project, name, entity_type)
        VALUES (p_project, entity_id_name, item.value->>'entityType')
        ON CONFLICT DO NOTHING;
        IF FOUND THEN
            INSERT INTO public.memory_entity_observations(project, entity_name, content)
            SELECT p_project, entity_id_name, value #>> '{}'
            FROM jsonb_array_elements(COALESCE(item.value->'observations', '[]'::jsonb))
            ON CONFLICT DO NOTHING;
            name := entity_id_name;
            entity_type := item.value->>'entityType';
            observations := COALESCE(item.value->'observations', '[]'::jsonb);
            ordinal := item.ord;
            RETURN NEXT;
        END IF;
    END LOOP;
END
$$;

END IF;
IF to_regprocedure('public.memory_delete_entities(text,text[])') IS NULL THEN
CREATE FUNCTION public.memory_delete_entities(p_project text, p_names text[])
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
    DELETE FROM public.memory_entities WHERE project = p_project AND name = ANY(p_names);
END
$$;

END IF;
IF to_regprocedure('public.memory_upsert_embedding(text,text,extensions.vector)') IS NULL THEN
CREATE FUNCTION public.memory_upsert_embedding(
    p_project text, p_name text, p_embedding extensions.vector({{embedding_dimensions}})
)
RETURNS void
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
    IF NOT EXISTS (SELECT 1 FROM public.memory_entities WHERE project = p_project AND name = p_name) THEN
        RAISE EXCEPTION 'Сущность с именем % не найдена', p_name USING ERRCODE = '22023';
    END IF;
    INSERT INTO public.memory_embeddings(project, name, embedding)
    VALUES (p_project, p_name, p_embedding)
    ON CONFLICT (project, name) DO UPDATE SET embedding = EXCLUDED.embedding;
END
$$;

-- HNSW использует cosine distance. Индекс остается пригодным при росте числа
-- сущностей, а project ниже ограничивает поиск одной областью памяти.
END IF;
END $install$;
CREATE INDEX IF NOT EXISTS memory_embeddings_cosine_hnsw_idx
    ON public.memory_embeddings USING hnsw (embedding extensions.vector_cosine_ops);
CREATE INDEX IF NOT EXISTS memory_embeddings_project_idx
    ON public.memory_embeddings(project);

-- Поиск выполняется в PostgreSQL, чтобы не передавать все векторы приложению.
DO $install$
BEGIN
IF to_regprocedure('public.memory_search_embeddings(text,extensions.vector,integer)') IS NULL THEN
CREATE FUNCTION public.memory_search_embeddings(
    p_project text,
    p_embedding extensions.vector({{embedding_dimensions}}),
    p_limit integer DEFAULT 10
)
RETURNS TABLE(entity_name text, entity_type text, distance double precision)
LANGUAGE plpgsql
SET search_path = pg_catalog, public
AS $$
BEGIN
    -- При фильтрации HNSW сначала просматривает соседей, затем project. Повторное
    -- сканирование гарантирует, что LIMIT не вернет меньше подходящих строк.
    PERFORM set_config('hnsw.iterative_scan', 'strict_order', true);
    RETURN QUERY
    SELECT e.name, e.entity_type,
           (m.embedding OPERATOR(extensions.<=>) p_embedding)::double precision
    FROM public.memory_embeddings AS m
    JOIN public.memory_entities AS e
      ON e.project = m.project AND e.name = m.name
    WHERE m.project = p_project
    ORDER BY m.embedding OPERATOR(extensions.<=>) p_embedding, e.name
    LIMIT LEAST(GREATEST(p_limit, 1), 100);
END
$$;

END IF;
END $install$;
ALTER TABLE public.memory_projects ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_entities ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_entity_observations ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.memory_embeddings ENABLE ROW LEVEL SECURITY;

REVOKE ALL ON public.memory_projects, public.memory_observations, public.memory_entities,
    public.memory_entity_observations, public.memory_embeddings
    FROM anon, authenticated;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.memory_projects, public.memory_observations,
    public.memory_entities, public.memory_entity_observations, public.memory_embeddings
    TO service_role;
GRANT SELECT ON public.memory_all_observations TO service_role;

REVOKE ALL ON FUNCTION public.memory_assert_service_role() FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.memory_add_observations(text, jsonb, text) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.memory_create_entities(text, jsonb) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.memory_delete_entities(text, text[]) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.memory_upsert_embedding(text, text, extensions.vector) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.memory_search_embeddings(text, extensions.vector, integer) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.memory_assert_service_role(),
    public.memory_add_observations(text, jsonb, text), public.memory_create_entities(text, jsonb),
    public.memory_delete_entities(text, text[]),
    public.memory_upsert_embedding(text, text, extensions.vector),
    public.memory_search_embeddings(text, extensions.vector, integer) TO service_role;

-- Просит PostgREST обновить кеш метаданных после изменения схемы.
NOTIFY pgrst, 'reload schema';
