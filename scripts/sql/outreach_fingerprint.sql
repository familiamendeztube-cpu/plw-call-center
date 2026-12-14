-- Read-only fingerprint of the outreach module: the email_outreach schema, its n8n role and every
-- public.plw_outreach* function. scripts/outreach-drift-check.mjs runs it on live and on a local
-- replay of the migrations and compares the two. ACLs are compared as grantee:privilege (grantor
-- left out), function bodies as md5 of pg_get_functiondef.
WITH
fns AS (
  SELECT p.oid, p.proowner, p.proacl, p.prosecdef, p.proconfig, p.provolatile,
         n.nspname || '.' || p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')' AS sig
  FROM pg_proc p
  JOIN pg_namespace n ON n.oid = p.pronamespace
  WHERE n.nspname = 'email_outreach' OR (n.nspname = 'public' AND p.proname LIKE 'plw\_outreach%')
),
rels AS (
  SELECT c.* FROM pg_class c WHERE c.relnamespace = to_regnamespace('email_outreach')
)
SELECT jsonb_build_object(
  'role', (
    SELECT jsonb_build_object('super', rolsuper, 'inherit', rolinherit, 'createrole', rolcreaterole,
      'createdb', rolcreatedb, 'login', rolcanlogin, 'replication', rolreplication, 'bypassrls', rolbypassrls)
    FROM pg_roles WHERE rolname = 'plw_n8n_outreach'
  ),
  'schema', (
    SELECT jsonb_build_object(
      'owner', pg_get_userbyid(n.nspowner),
      'acl', (SELECT COALESCE(jsonb_agg(x ORDER BY x), '[]'::jsonb) FROM (
        SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
               || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '*' ELSE '' END AS x
        FROM aclexplode(COALESCE(n.nspacl, acldefault('n', n.nspowner))) a) s))
    FROM pg_namespace n WHERE n.nspname = 'email_outreach'
  ),
  'relations', (
    SELECT COALESCE(jsonb_object_agg(c.relname, jsonb_build_object(
      'kind', c.relkind,
      'owner', pg_get_userbyid(c.relowner),
      'rls', c.relrowsecurity,
      'force_rls', c.relforcerowsecurity,
      'acl', CASE WHEN c.relkind IN ('r', 'v', 'm', 'S', 'p') THEN
        (SELECT COALESCE(jsonb_agg(x ORDER BY x), '[]'::jsonb) FROM (
          SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
                 || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '*' ELSE '' END AS x
          FROM aclexplode(COALESCE(c.relacl, acldefault(CASE WHEN c.relkind = 'S' THEN 's' ELSE 'r' END::"char", c.relowner))) a) s)
        END,
      'columns', CASE WHEN c.relkind IN ('r', 'v', 'm', 'p') THEN (
        SELECT jsonb_object_agg(att.attname, jsonb_build_object(
          'position', att.attnum,
          'type', format_type(att.atttypid, att.atttypmod),
          'not_null', att.attnotnull,
          'default', pg_get_expr(d.adbin, d.adrelid),
          'identity', att.attidentity,
          'acl', (SELECT COALESCE(jsonb_agg(x ORDER BY x), '[]'::jsonb) FROM (
            SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
                   || ':' || a.privilege_type AS x
            FROM aclexplode(att.attacl) a) s)))
        FROM pg_attribute att
        LEFT JOIN pg_attrdef d ON d.adrelid = att.attrelid AND d.adnum = att.attnum
        WHERE att.attrelid = c.oid AND att.attnum > 0 AND NOT att.attisdropped) END
    )), '{}'::jsonb) FROM rels c
  ),
  'constraints', (
    SELECT COALESCE(jsonb_object_agg(k.conrelid::regclass::text || '.' || k.conname, pg_get_constraintdef(k.oid)), '{}'::jsonb)
    FROM pg_constraint k
    -- NOT NULL is compared per column; newer engines (PGlite) also list it here as contype 'n'.
    WHERE k.connamespace = to_regnamespace('email_outreach') AND k.contype <> 'n'
  ),
  'indexes', (
    SELECT COALESCE(jsonb_object_agg(i.indexrelid::regclass::text, pg_get_indexdef(i.indexrelid)), '{}'::jsonb)
    FROM pg_index i JOIN rels t ON t.oid = i.indrelid
  ),
  'triggers', (
    SELECT COALESCE(jsonb_object_agg(t.tgrelid::regclass::text || '.' || t.tgname, pg_get_triggerdef(t.oid)), '{}'::jsonb)
    FROM pg_trigger t JOIN rels r ON r.oid = t.tgrelid WHERE NOT t.tgisinternal
  ),
  'policies', (
    SELECT COALESCE(jsonb_object_agg(p.tablename || '.' || p.policyname, jsonb_build_object(
      'permissive', p.permissive, 'roles', to_jsonb(p.roles), 'cmd', p.cmd, 'using', p.qual, 'check', p.with_check)), '{}'::jsonb)
    FROM pg_policies p WHERE p.schemaname = 'email_outreach'
  ),
  'functions', (
    SELECT COALESCE(jsonb_object_agg(f.sig, jsonb_build_object(
      'owner', pg_get_userbyid(f.proowner),
      'security_definer', f.prosecdef,
      'volatility', f.provolatile,
      'config', to_jsonb(f.proconfig),
      'definition_md5', md5(pg_get_functiondef(f.oid)),
      'acl', (SELECT COALESCE(jsonb_agg(x ORDER BY x), '[]'::jsonb) FROM (
        SELECT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE pg_get_userbyid(a.grantee) END
               || ':' || a.privilege_type || CASE WHEN a.is_grantable THEN '*' ELSE '' END AS x
        FROM aclexplode(COALESCE(f.proacl, acldefault('f', f.proowner))) a) s))), '{}'::jsonb)
    FROM fns f
  )
) AS fingerprint;
