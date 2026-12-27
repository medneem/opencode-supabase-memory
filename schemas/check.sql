SELECT
    to_regclass('public.memory_projects') IS NOT NULL
    AND to_regclass('public.memory_observations') IS NOT NULL
    AND to_regclass('public.memory_entities') IS NOT NULL
    AND to_regclass('public.memory_entity_observations') IS NOT NULL
    AND to_regclass('public.memory_all_observations') IS NOT NULL
    AND to_regprocedure('public.memory_assert_service_role()') IS NOT NULL
    AND to_regprocedure('public.memory_add_observations(text,jsonb,text)') IS NOT NULL
    AND to_regprocedure('public.memory_create_entities(text,jsonb)') IS NOT NULL
    AND to_regprocedure('public.memory_delete_entities(text,text[])') IS NOT NULL
AS ready;
