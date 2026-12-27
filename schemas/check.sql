SELECT
    EXISTS (SELECT FROM pg_extension WHERE extname = 'vector')
    AND to_regclass('public.memory_projects') IS NOT NULL
    AND to_regclass('public.memory_observations') IS NOT NULL
    AND to_regclass('public.memory_entities') IS NOT NULL
    AND to_regclass('public.memory_entity_observations') IS NOT NULL
    AND to_regclass('public.memory_all_observations') IS NOT NULL
    AND to_regclass('public.memory_embeddings') IS NOT NULL
    AND to_regprocedure('public.memory_assert_service_role()') IS NOT NULL
    AND to_regprocedure('public.memory_add_observations(text,jsonb,text)') IS NOT NULL
    AND to_regprocedure('public.memory_create_entities(text,jsonb)') IS NOT NULL
    AND to_regprocedure('public.memory_delete_entities(text,text[])') IS NOT NULL
    AND CASE WHEN to_regtype('extensions.vector') IS NULL THEN false ELSE
        to_regprocedure('public.memory_upsert_embedding(text,text,extensions.vector)') IS NOT NULL
        AND to_regprocedure('public.memory_search_embeddings(text,extensions.vector,integer)') IS NOT NULL
    END AS ready;
