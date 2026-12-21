# Base de datos

### Database access
`backend/db.py::get_connection()` returns a raw `psycopg2` connection to the shared RDS Postgres instance. Credentials come from env vars (`RDS_PASSWORD`, required, no fallback; `RDS_HOST` / `RDS_PORT` / `RDS_DB` / `RDS_USER` with defaults), set in `backend/.env` locally and in App Runner in prod. The old hardcoded password was rotated on 2026-06-25 and only survives, dead, in git history. Never put the password back in code (the repo is public) and never print it in error messages or logs. Every route asks for its own connection and is responsible for closing it; there is no ORM. **Since 2026-12-21 `get_connection()` comes from a per-process pool** (defined at the end of `db.py`; the credential function above it is untouched and became `_raw_connect`). Why: that day RDS hit `max_connections=81` ("remaining connection slots are reserved for rds_reserved") and the whole Hub was down until App Runner was paused; every request opened a fresh connection with no cap. How it works: a cap per process (`RDS_POOL_MAX`, default 12 for `python app.py`; `gunicorn.conf.py` sets 4 per worker) — when full, the request **waits** up to `RDS_POOL_WAIT` s (20) and then raises `OperationalError`; `close()` does ROLLBACK + `DISCARD ALL` + `set_session` defaults and returns it, so readonly / autocommit / `SET statement_timeout` / `application_name` / session advisory locks / temp tables never leak to the next request; a connection nobody closed returns when Python frees it; a thread that already holds one and asks for another gets an extra outside the cap instead of waiting (avoids deadlock); idle > `RDS_POOL_IDLE` s (120) or alive > `RDS_POOL_LIFETIME` s (1800) are closed (a reaper thread sweeps every 30 s). Using a connection after `close()` raises `InterfaceError` (it may already belong to another request). `db.pool_stats()` shows in_use/idle. Kill switch: `RDS_POOL_DISABLED=1` → old behavior, no code change. Total cap = processes × `RDS_POOL_MAX` × App Runner instances (5) — keep it ≤ ~60. Login (`routes/auth_routes.py`) joins `users` against `admin_user_access` to gate inactive accounts.

### Database migrations
SQL migrations live in `backend/sql/` as dated files (e.g. `20241112_add_google_calendar_tokens.sql`). There is no migration runner — run them manually against the RDS instance when merging a PR that depends on one.

## Convenciones de esquema (recopiladas de los otros docs)

- **Sin migración a mano en lo nuevo**: casi todas las tablas recientes se autocrean con
  `CREATE TABLE IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS` en el primer uso (`ensure_schema()`,
  `_ensure_*`). Las migraciones de `backend/sql/` son las viejas y se corren a mano.
- **Columna nueva del sync de HubSpot → un `_ensure_*` propio**, nunca dentro de
  `_ensure_hubspot_opportunity_columns()` (se cortocircuita en prod). Ver `hubspot.md`.
- **Vacío incluye `''`**: el blur de `docs/` guarda string vacío, no NULL. Un «sólo si está
  vacío» va con `COALESCE(NULLIF(col,''), %s)`, no con `is None` ni `COALESCE(col, %s)`.
- **`opportunity.fee` ≠ fee del MRR**: el del MRR es `hire_opportunity.fee`, con
  `salary_updates` por encima (precedencia en `_mrr_staffing.py:79-95`). Ojo al grepear: `o\.fee`
  también matchea `ho.fee`. `salary_updates.opportunity_id` está siempre en NULL.
- **Columnas espejo `hubspot_*` de `opportunity`**: ningún dataset las lee.
- **Fotos `*_seen`** (`hubspot_model_seen`, `hubspot_dates_seen`, `hubspot_seen` de prospecting):
  guardan el último valor visto en HubSpot, para pisar el hub sólo cuando HubSpot cambia.
- **`nda_signature_or_start_date` es ancla de ~10 datasets**: no se pisa ni se borra a la ligera.
- **Prospecting**: `props` JSONB para propiedades que no son columna (contactos, empresas,
  negocios); tablas `prospect_*` autocreadas. Ver `prospecting.md`.
- **RDS `max_connections=81`**: procesos largos usan una sola conexión secuencial.
