"""Tablas del CRM de prospección y todo lo que las escribe.

Esquema autocreado (`CREATE TABLE IF NOT EXISTS`), sin migración a mano: igual que
staffing_extra / cv_reviews. Tres tablas:

  * `prospect_companies`       — una fila por empresa.
  * `prospect_company_events`  — historial: quién (persona, Clay o workflow) cambió
                                 qué campo y de qué valor a cuál. Sin esto no hay forma
                                 de auditar un workflow.
  * `prospect_workflow_runs`   — cada corrida de un workflow (dry run incluido).

Ojo con dos trampas ya conocidas del repo:
  * un `%` literal en el SQL (incluso en un comentario) rompe psycopg2: los patrones
    de ILIKE van siempre como parámetro.
  * desempaquetar un RealDictCursor devuelve las CLAVES, no los valores.
"""
from __future__ import annotations

import random
import re
import unicodedata
import unicodedata
from datetime import date, datetime, timedelta

from psycopg2.extras import Json

from prospecting.constants import (
    ACTION_APPS,
    AI_MODEL,
    ACTION_GROUPS,
    ACTIONS,
    BRANCHES,
    DELAYS,
    EVENTS,
    SCHEDULES,
    TRIGGERS,
    WEEKDAYS,
    ADMIN_EMAILS,
    OWNER_MANAGERS,
    EXTRA_ACCESS_EMAILS,
    AUTOMATION_REAL_DATA,
    DEFAULT_WORKFLOWS,
    EDITABLE_FIELDS,
    FIELDS,
    FIELDS_BY_KEY,
    OPERATORS,
    OPERATORS_BY_TYPE,
    PERIODS,
    PHONE_COUNTRIES,
    WORKFLOW_EDITORS,
    BDR_FIELDS,
    BDR_ROLE_PATTERN,
    CLAY_FIELDS,
    NOT_ICP_REASONS,
    SIZES,
    STATUS_DQL,
    STATUS_IN_PROGRESS,
    STATUS_QUALIFIED,
    STATUS_RECYCLED,
    STATUS_SQL,
    STATUSES,
)

# --------------------------------------------------------------------------- #
# Schema
# --------------------------------------------------------------------------- #
_SCHEMA_READY = False


_SA_EMAIL = []


def _sheets_service_account() -> str | None:
    """Mail de la service account de Google (con quién compartir el Sheet de la acción
    «Crear fila de Google Sheet»). Se calcula una vez por proceso."""
    if not _SA_EMAIL:
        try:
            from utils.sheets_utils import sheets_credentials

            _SA_EMAIL.append(sheets_credentials().service_account_email)
        except Exception:
            return None
    return _SA_EMAIL[0]


def ensure_schema(cur) -> None:
    global _SCHEMA_READY
    if _SCHEMA_READY:
        return
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_companies (
            id                        BIGSERIAL PRIMARY KEY,
            clay_record_id            TEXT,
            domain                    TEXT,
            name                      TEXT NOT NULL,
            website                   TEXT,
            linkedin_url              TEXT,
            description               TEXT,
            industry                  TEXT,
            keywords                  TEXT,
            technologies              TEXT,
            job_types                 TEXT,
            open_jobs                 INTEGER,
            founded_year              INTEGER,
            size                      TEXT,
            city                      TEXT,
            state                     TEXT,
            country                   TEXT,
            lead_source               TEXT,
            week_label                TEXT,
            prospecting_status        TEXT,
            prospecting_owner_email   TEXT,
            prospecting_owner_apollo  TEXT,
            prospecting_start_date    DATE,
            not_icp_reason            TEXT,
            is_dummy                  BOOLEAN NOT NULL DEFAULT FALSE,
            raw_payload               JSONB,
            created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """
    )
    cur.execute(
        """
        CREATE UNIQUE INDEX IF NOT EXISTS uq_prospect_companies_clay
          ON prospect_companies (clay_record_id)
          WHERE clay_record_id IS NOT NULL
        """
    )
    cur.execute(
        """
        CREATE INDEX IF NOT EXISTS ix_prospect_companies_domain
          ON prospect_companies (domain)
        """
    )
    cur.execute(
        """
        CREATE INDEX IF NOT EXISTS ix_prospect_companies_owner_week
          ON prospect_companies (prospecting_owner_email, week_label)
        """
    )
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_company_events (
            id          BIGSERIAL PRIMARY KEY,
            company_id  BIGINT NOT NULL REFERENCES prospect_companies(id) ON DELETE CASCADE,
            actor       TEXT,
            source      TEXT NOT NULL,
            field       TEXT,
            old_value   TEXT,
            new_value   TEXT,
            at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """
    )
    cur.execute(
        """
        CREATE INDEX IF NOT EXISTS ix_prospect_company_events_company
          ON prospect_company_events (company_id, at DESC)
        """
    )
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_workflow_runs (
            id            BIGSERIAL PRIMARY KEY,
            workflow_key  TEXT NOT NULL,
            as_of         DATE NOT NULL,
            dry_run       BOOLEAN NOT NULL,
            only_dummy    BOOLEAN NOT NULL DEFAULT FALSE,
            triggered_by  TEXT,
            affected      INTEGER NOT NULL DEFAULT 0,
            details       JSONB,
            created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """
    )
    # Columnas agregadas después de la primera versión: la tabla ya existe en RDS,
    # así que el CREATE de arriba no las suma — van acá.
    # "Id de la empresa" de la planilla es el id de HubSpot: se guarda para la
    # migración (cruzar lo importado con HubSpot), no es la clave del Hub.
    cur.execute("ALTER TABLE prospect_companies ADD COLUMN IF NOT EXISTS hubspot_company_id TEXT")
    # Sync HubSpot -> Hub (prospecting/hubspot_companies.py): último valor visto en HubSpot
    # por campo. HubSpot gana sólo cuando su valor cambia respecto de esta foto.
    cur.execute("ALTER TABLE prospect_companies ADD COLUMN IF NOT EXISTS hubspot_seen JSONB")
    # La importación masiva desde HubSpot (scripts/import_hubspot_companies.py) cruza
    # por este id en lotes de ~165 k empresas.
    cur.execute(
        "CREATE INDEX IF NOT EXISTS ix_prospect_companies_hubspot ON prospect_companies (hubspot_company_id) "
        "WHERE hubspot_company_id IS NOT NULL"
    )
    # Para encontrar una empresa por su LinkedIn en cada alta (company_merge.Finder, 2026-12-23). En
    # producción lo crea antes scripts/create_company_dedupe_index.py, sin bloquear la tabla.
    cur.execute("SELECT to_regclass('ix_prospect_companies_linkedin') AS i")
    if cur.fetchone()["i"] is None:
        cur.execute(f"CREATE INDEX IF NOT EXISTS ix_prospect_companies_linkedin ON prospect_companies (({LINKEDIN_KEY_SQL}))")
    # Tier y Remote? (2026-11-03): los mandaba Clay a HubSpot y no tenían dónde caer.
    cur.execute("ALTER TABLE prospect_companies ADD COLUMN IF NOT EXISTS tier TEXT")
    cur.execute("ALTER TABLE prospect_companies ADD COLUMN IF NOT EXISTS remote_jobs TEXT")

    # Workflows editables desde la página (ver prospecting/rules.py).
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_workflows (
            id           BIGSERIAL PRIMARY KEY,
            name         TEXT NOT NULL,
            description  TEXT,
            enabled      BOOLEAN NOT NULL DEFAULT FALSE,
            reenroll     BOOLEAN NOT NULL DEFAULT TRUE,
            conditions   JSONB NOT NULL,
            actions      JSONB NOT NULL,
            created_by   TEXT,
            updated_by   TEXT,
            created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """
    )
    # Reinscripción apagada = una empresa entra una sola vez: acá queda anotada.
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_workflow_enrollments (
            workflow_id  BIGINT NOT NULL REFERENCES prospect_workflows(id) ON DELETE CASCADE,
            company_id   BIGINT NOT NULL REFERENCES prospect_companies(id) ON DELETE CASCADE,
            enrolled_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (workflow_id, company_id)
        )
        """
    )
    cur.execute("ALTER TABLE prospect_workflow_runs ADD COLUMN IF NOT EXISTS workflow_id BIGINT")
    # La tabla de arriba (prospect_workflow_enrollments) era de la primera versión
    # (sin estado). Queda sin uso: el motor con esperas y ramas usa las de abajo.

    # Motor con estado (prospecting/engine.py). Un workflow pasa a ser
    # disparador + grafo de pasos; `conditions` / `actions` quedan para los
    # workflows de la versión anterior, que workflows.normalize() convierte.
    for col in ("trigger", "steps", "unenroll", "goal", "settings"):
        cur.execute(f"ALTER TABLE prospect_workflows ADD COLUMN IF NOT EXISTS {col} JSONB")
    cur.execute("ALTER TABLE prospect_workflows ALTER COLUMN conditions DROP NOT NULL")
    cur.execute("ALTER TABLE prospect_workflows ALTER COLUMN actions DROP NOT NULL")
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_wf_enrollments (
            id             BIGSERIAL PRIMARY KEY,
            workflow_id    BIGINT NOT NULL REFERENCES prospect_workflows(id) ON DELETE CASCADE,
            company_id     BIGINT NOT NULL REFERENCES prospect_companies(id) ON DELETE CASCADE,
            status         TEXT NOT NULL,          -- active | waiting | completed | unenrolled | goal_met | failed
            current_node   TEXT,
            wake_at        TIMESTAMPTZ,
            wait_deadline  TIMESTAMPTZ,            -- espera "hasta que se cumpla algo"
            source         TEXT,                   -- trigger | manual | workflow:<id> | event | schedule
            enrolled_by    TEXT,
            enrolled_at    TIMESTAMPTZ NOT NULL,
            finished_at    TIMESTAMPTZ,
            last_error     TEXT
        )
        """
    )
    cur.execute(
        """
        CREATE INDEX IF NOT EXISTS ix_prospect_wf_enrollments_due
          ON prospect_wf_enrollments (wake_at)
          WHERE status IN ('active', 'waiting')
        """
    )
    cur.execute(
        """
        CREATE INDEX IF NOT EXISTS ix_prospect_wf_enrollments_wf_company
          ON prospect_wf_enrollments (workflow_id, company_id)
        """
    )
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_wf_step_log (
            id             BIGSERIAL PRIMARY KEY,
            enrollment_id  BIGINT NOT NULL REFERENCES prospect_wf_enrollments(id) ON DELETE CASCADE,
            node_id        TEXT,
            kind           TEXT NOT NULL,           -- enrolled | action | delay | branch | wake | finished | error ...
            summary        TEXT,
            detail         JSONB,
            ok             BOOLEAN NOT NULL DEFAULT TRUE,
            at             TIMESTAMPTZ NOT NULL
        )
        """
    )
    cur.execute(
        "CREATE INDEX IF NOT EXISTS ix_prospect_wf_step_log_enr ON prospect_wf_step_log (enrollment_id, id)"
    )
    # Memoria de "ya cumplía": se inscribe sólo en la transición no cumple -> cumple,
    # que es como reinscribe HubSpot.
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_wf_match_state (
            workflow_id  BIGINT NOT NULL REFERENCES prospect_workflows(id) ON DELETE CASCADE,
            company_id   BIGINT NOT NULL REFERENCES prospect_companies(id) ON DELETE CASCADE,
            matching     BOOLEAN NOT NULL,
            changed_at   TIMESTAMPTZ NOT NULL,
            PRIMARY KEY (workflow_id, company_id)
        )
        """
    )
    # Turno del reparto entre BDRs, por workflow y paso.
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_wf_rotation (
            workflow_id  BIGINT NOT NULL REFERENCES prospect_workflows(id) ON DELETE CASCADE,
            node_id      TEXT NOT NULL,
            last_index   INTEGER NOT NULL,
            PRIMARY KEY (workflow_id, node_id)
        )
        """
    )
    # Última vez que disparó un workflow por horario.
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_wf_schedule_state (
            workflow_id  BIGINT PRIMARY KEY REFERENCES prospect_workflows(id) ON DELETE CASCADE,
            last_fired   TIMESTAMPTZ NOT NULL
        )
        """
    )
    # ---- Contactos (2026-10-07) ------------------------------------------ #
    # Columnas propias sólo las que se filtran / ordenan seguido; el resto de las
    # ~90 propiedades (prospecting/contact_fields.py) vive en `props`, así sumar
    # una no requiere ALTER.
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_contacts (
            id           BIGSERIAL PRIMARY KEY,
            company_id   BIGINT NOT NULL REFERENCES prospect_companies(id) ON DELETE CASCADE,
            email        TEXT,
            first_name   TEXT,
            last_name    TEXT,
            owner_email  TEXT,
            lead_life    TEXT,
            is_primary   BOOLEAN NOT NULL DEFAULT FALSE,
            is_dummy     BOOLEAN NOT NULL DEFAULT FALSE,
            props        JSONB NOT NULL DEFAULT '{}'::jsonb,
            created_by   TEXT,
            created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """
    )
    cur.execute("CREATE INDEX IF NOT EXISTS ix_prospect_contacts_company ON prospect_contacts (company_id)")
    cur.execute("CREATE INDEX IF NOT EXISTS ix_prospect_contacts_email ON prospect_contacts (LOWER(email))")
    # Contactos de HubSpot (prospecting/hubspot_contacts.py, 2026-11-04): id de HubSpot,
    # foto del último valor visto (el sync pisa sólo cuando HubSpot cambia) y el payload.
    cur.execute("ALTER TABLE prospect_contacts ADD COLUMN IF NOT EXISTS hubspot_contact_id TEXT")
    cur.execute("ALTER TABLE prospect_contacts ADD COLUMN IF NOT EXISTS hubspot_seen JSONB")
    cur.execute("ALTER TABLE prospect_contacts ADD COLUMN IF NOT EXISTS raw_payload JSONB")
    cur.execute(
        "CREATE INDEX IF NOT EXISTS ix_prospect_contacts_hubspot ON prospect_contacts (hubspot_contact_id) "
        "WHERE hubspot_contact_id IS NOT NULL"
    )
    # El historial de un contacto va a la misma tabla de eventos: así aparece
    # también en la actividad de su empresa, como en HubSpot.
    cur.execute("ALTER TABLE prospect_company_events ADD COLUMN IF NOT EXISTS contact_id BIGINT")
    cur.execute(
        "CREATE INDEX IF NOT EXISTS ix_prospect_company_events_contact ON prospect_company_events (contact_id) "
        "WHERE contact_id IS NOT NULL"
    )
    # Empresa en Qualified / SQL sin un contacto con los obligatorios completos.
    cur.execute(
        "ALTER TABLE prospect_companies ADD COLUMN IF NOT EXISTS contact_incomplete BOOLEAN NOT NULL DEFAULT FALSE"
    )
    # Workflows sobre contactos.
    cur.execute("ALTER TABLE prospect_workflows ADD COLUMN IF NOT EXISTS object TEXT NOT NULL DEFAULT 'company'")
    # Carpetas de workflows (anidadas; parent_id NULL = raíz). Borrar una carpeta sube su
    # contenido a la de arriba (folders.delete_folder); el ON DELETE SET NULL es la red.
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_wf_folders (
            id          BIGSERIAL PRIMARY KEY,
            name        TEXT NOT NULL,
            parent_id   BIGINT REFERENCES prospect_wf_folders(id) ON DELETE SET NULL,
            created_by  TEXT,
            created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """
    )
    cur.execute(
        "ALTER TABLE prospect_workflows ADD COLUMN IF NOT EXISTS folder_id BIGINT "
        "REFERENCES prospect_wf_folders(id) ON DELETE SET NULL"
    )
    cur.execute("ALTER TABLE prospect_wf_enrollments ADD COLUMN IF NOT EXISTS contact_id BIGINT")
    # Contactos SIN empresa, como en HubSpot (2026-11-04, decisión de la owner): un contacto,
    # su historial y sus inscripciones pueden no tener empresa. Antes iban a la bandeja.
    cur.execute("ALTER TABLE prospect_contacts ALTER COLUMN company_id DROP NOT NULL")
    cur.execute("ALTER TABLE prospect_company_events ALTER COLUMN company_id DROP NOT NULL")
    cur.execute("ALTER TABLE prospect_wf_enrollments ALTER COLUMN company_id DROP NOT NULL")
    cur.execute(
        "CREATE INDEX IF NOT EXISTS ix_prospect_wf_enrollments_wf_contact "
        "ON prospect_wf_enrollments (workflow_id, contact_id) WHERE contact_id IS NOT NULL"
    )
    # Para asociar solos por dominio los contactos sin empresa cuando llega su empresa.
    cur.execute(
        "CREATE INDEX IF NOT EXISTS ix_prospect_contacts_orphan_domain "
        "ON prospect_contacts ((split_part(LOWER(email), '@', 2))) WHERE company_id IS NULL"
    )
    # Memoria "ya cumplía" por registro (empresa o contacto, según el workflow).
    # Reemplaza a prospect_wf_match_state, que sólo sabía de empresas.
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_wf_match (
            workflow_id  BIGINT NOT NULL REFERENCES prospect_workflows(id) ON DELETE CASCADE,
            record_id    BIGINT NOT NULL,
            matching     BOOLEAN NOT NULL,
            changed_at   TIMESTAMPTZ NOT NULL,
            PRIMARY KEY (workflow_id, record_id)
        )
        """
    )
    cur.execute(
        """
        INSERT INTO prospect_wf_match (workflow_id, record_id, matching, changed_at)
        SELECT workflow_id, company_id, matching, changed_at FROM prospect_wf_match_state
        ON CONFLICT DO NOTHING
        """
    )
    # Última reunión vista de cada contacto (`settings.rebook`, 2026-12-22): engine.rebook().
    cur.execute("ALTER TABLE prospect_wf_match ADD COLUMN IF NOT EXISTS seen_meeting TIMESTAMPTZ")
    # Registros eliminados (Acciones → Eliminar, 2026-11-06): quién borró qué, y la lista
    # que frena a Clay y al sync de HubSpot de volver a crearlos (is_deleted()).
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_deleted_records (
            id              BIGSERIAL PRIMARY KEY,
            object          TEXT NOT NULL,
            record_id       BIGINT NOT NULL,
            name            TEXT,
            hubspot_id      TEXT,
            clay_record_id  TEXT,
            domain          TEXT,
            email           TEXT,
            deleted_by      TEXT,
            deleted_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """
    )
    cur.execute("CREATE INDEX IF NOT EXISTS prospect_deleted_hs_idx ON prospect_deleted_records (object, hubspot_id)")
    cur.execute("CREATE INDEX IF NOT EXISTS prospect_deleted_clay_idx ON prospect_deleted_records (clay_record_id)")
    cur.execute("CREATE INDEX IF NOT EXISTS prospect_deleted_domain_idx ON prospect_deleted_records (object, domain)")
    # Fusión de contactos (2026-11-27): el id de HubSpot del que se fue queda bloqueado y apunta al
    # que quedó (el sync de negocios traduce ese id para atar sus negocios).
    cur.execute("ALTER TABLE prospect_deleted_records ADD COLUMN IF NOT EXISTS merged_into BIGINT")
    # «No son duplicados» (2026-11-27): pares que una persona descartó en la lista de duplicados.
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_contact_not_dup (
            a_id         BIGINT NOT NULL,
            b_id         BIGINT NOT NULL,
            dismissed_by TEXT,
            dismissed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (a_id, b_id)
        )
        """
    )
    # Empresas duplicadas (company_merge.py, 2026-12-22): copia de la fila que se fue, pares
    # descartados, y qué eventos del historial eran de la que se fusionó.
    cur.execute("ALTER TABLE prospect_deleted_records ADD COLUMN IF NOT EXISTS snapshot JSONB")
    cur.execute("ALTER TABLE prospect_company_events ADD COLUMN IF NOT EXISTS merged_from BIGINT")
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_company_not_dup (
            a_id         BIGINT NOT NULL,
            b_id         BIGINT NOT NULL,
            dismissed_by TEXT,
            dismissed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            PRIMARY KEY (a_id, b_id)
        )
        """
    )
    # Gente que aparece en propiedades de persona (Scheduled By) y no está en `users`:
    # ex-BDRs que sólo existen como owners de HubSpot. Sólo para mostrar su nombre.
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_people (
            email       TEXT PRIMARY KEY,
            name        TEXT,
            source      TEXT,
            updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
        """
    )
    # Inicio y fin de cada BDR (Paneles, 2026-11-13): sembrada con la tabla de la owner.
    from prospecting import panels
    panels.ensure_tenure(cur)
    # Vistas guardadas de la tabla, por persona (views.py).
    from prospecting import views
    views.ensure_schema(cur)
    # Contactos que llegan de Calendly vía Zapier (inbound.py).
    from prospecting import inbound
    inbound.ensure_schema(cur)
    # Negocios (deals.py, 2026-11-04).
    from prospecting import deals
    deals.ensure_schema(cur)
    # Qué negocios ya cumplieron en los workflows `settings.per_deal` (engine, 2026-12-22).
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_wf_deal_match (
            workflow_id  BIGINT NOT NULL REFERENCES prospect_workflows(id) ON DELETE CASCADE,
            contact_id   BIGINT NOT NULL REFERENCES prospect_contacts(id) ON DELETE CASCADE,
            deal_id      BIGINT NOT NULL REFERENCES prospect_deals(id) ON DELETE CASCADE,
            matched_at   TIMESTAMPTZ NOT NULL,
            PRIMARY KEY (workflow_id, contact_id, deal_id)
        )
        """
    )
    # Propiedades editables desde la página (properties.py, 2026-11-25) + props de empresa.
    from prospecting import properties
    properties.ensure_schema(cur)
    _seed_default_workflows(cur)
    _SCHEMA_READY = True


def _seed_default_workflows(cur) -> None:
    """Siembra el workflow que vino de HubSpot sólo si la tabla NUNCA tuvo filas.

    Se mira la secuencia y no sólo si está vacía: si alguien borra todos los
    workflows a propósito, no tienen que reaparecer en el próximo arranque.
    """
    cur.execute("SELECT is_called FROM prospect_workflows_id_seq")
    if cur.fetchone()["is_called"]:
        return
    for wf in DEFAULT_WORKFLOWS:
        cur.execute(
            """
            INSERT INTO prospect_workflows
                (name, description, enabled, reenroll, trigger, steps, settings, created_by, updated_by)
            VALUES (%s, %s, %s, %s, %s, %s, %s, 'system', 'system')
            """,
            (wf["name"], wf["description"], wf["enabled"], wf["reenroll"],
             Json(wf["trigger"]), Json(wf["steps"]), Json({})),
        )


# --------------------------------------------------------------------------- #
# Acceso: rol BDR en `users.role` (texto libre); la owner entra por ADMIN_EMAILS
# --------------------------------------------------------------------------- #
def list_bdrs(cur) -> list[dict]:
    """BDRs activos: los que pueden ser Prospecting Owner.

    Sólo el rol BDR. Los admins entran a la página (has_access) pero no son owners:
    hasta el 2026-10-28 pgonzales salía en todos los desplegables de owner y el
    round robin de Clay le podía asignar empresas."""
    cur.execute(
        """
        SELECT u.user_id AS id, LOWER(TRIM(u.email_vintti)) AS email, u.user_name AS name, u.role
          FROM users u
          LEFT JOIN admin_user_access aua ON aua.user_id = u.user_id
         WHERE COALESCE(aua.is_active, TRUE)
           AND NULLIF(TRIM(u.email_vintti), '') IS NOT NULL
           AND UPPER(COALESCE(u.role, '')) LIKE %s
         ORDER BY LOWER(u.user_name)
        """,
        (BDR_ROLE_PATTERN,),
    )
    return [dict(r) for r in cur.fetchall()]


def team_leads_named(cur) -> list[dict]:
    """TEAM_LEADS con `lead` = el nombre de pila del líder en el Hub («Anita», no el «Ana» de la
    planilla). Si no está en users, queda el de TEAM_LEADS. Sólo para mostrar (Settings, chips)."""
    from prospecting.constants import TEAM_LEADS
    cur.execute(
        "SELECT LOWER(TRIM(email_vintti)) AS email, user_name FROM users WHERE LOWER(TRIM(email_vintti)) = ANY(%s)",
        ([t["email"] for t in TEAM_LEADS],),
    )
    names = {r["email"]: (r["user_name"] or "").strip().split(" ")[0] for r in cur.fetchall()}
    return [dict(t, lead=names.get(t["email"]) or t["lead"]) for t in TEAM_LEADS]


def bdr_teams(cur, bdrs: list[dict] | None = None) -> list[dict]:
    """Equipos (TEAM_LEADS) con sus BDRs ACTIVOS según el líder en el Hub (`users.lider`).
    Para los chips «VinttiKids / NextGen» de «Rotar registro al propietario»."""
    from prospecting import panels
    if bdrs is None:
        bdrs = list_bdrs(cur)
    active = {b["email"] for b in bdrs}
    team_of = panels.team_map(cur)
    return [dict(t, members=sorted(e for e in active if team_of.get(e) == t["key"]))
            for t in team_leads_named(cur)]


def bdr_team_list(cur) -> dict:
    """Settings → «Equipos de BDRs»: cada BDR activo con su líder en el Hub y su equipo.
    `team` None = no sale en los paneles por equipo (líder vacío o que no es Ana/Justo)."""
    from prospecting.constants import TEAM_LEADS
    key_of = {t["email"]: t["key"] for t in TEAM_LEADS}
    cur.execute(
        """
        SELECT LOWER(TRIM(u.email_vintti)) AS email, u.user_name AS name,
               LOWER(TRIM(l.email_vintti)) AS lead_email, l.user_name AS lead_name
          FROM users u
          LEFT JOIN users l ON l.user_id = u.lider
          LEFT JOIN admin_user_access aua ON aua.user_id = u.user_id
         WHERE COALESCE(aua.is_active, TRUE)
           AND NULLIF(TRIM(u.email_vintti), '') IS NOT NULL
           AND UPPER(COALESCE(u.role, '')) LIKE %s
         ORDER BY LOWER(u.user_name)
        """,
        (BDR_ROLE_PATTERN,),
    )
    rows = [dict(r, team=key_of.get(r["lead_email"])) for r in cur.fetchall()]
    return {"bdrs": rows, "teams": team_leads_named(cur)}


def set_bdr_team(cur, email: str, team: str) -> dict:
    """Pone de líder (`users.lider`) al de `team` para el BDR `email`. Lo mismo que el campo
    «Leader» del admin de profile.html: cambia también Dream Team, PTO y offboarding."""
    from prospecting.constants import TEAM_LEADS
    email = (email or "").strip().lower()
    lead = next((t for t in TEAM_LEADS if t["key"] == team), None)
    if not email or not lead:
        raise ValueError("Elegí un BDR y un equipo válido.")
    cur.execute("SELECT user_id FROM users WHERE LOWER(TRIM(email_vintti)) = %s LIMIT 1", (lead["email"],))
    lr = cur.fetchone()
    if not lr:
        raise ValueError(f"No encuentro a {lead['lead']} ({lead['email']}) en users.")
    cur.execute(
        """
        UPDATE users SET lider = %s
         WHERE LOWER(TRIM(email_vintti)) = %s AND UPPER(COALESCE(role, '')) LIKE %s
        RETURNING user_id
        """,
        (lr["user_id"], email, BDR_ROLE_PATTERN),
    )
    if not cur.fetchone():
        raise ValueError("Ese usuario no es BDR.")
    return {"email": email, "team": team, "lead_email": lead["email"]}


def list_former_owners(cur) -> list[dict]:
    """Owners que ya no son BDR activos pero todavía tienen empresas o contactos a su nombre
    (Victoria, Abril…). Sólo para FILTRAR: nunca se ofrecen para asignar (2026-12-02)."""
    active = {b["email"] for b in list_bdrs(cur)}
    cur.execute(
        """
        SELECT o.email, MAX(u.user_name) AS name, SUM(o.n)::int AS n
          FROM (SELECT LOWER(TRIM(prospecting_owner_email)) AS email, COUNT(*) AS n
                  FROM prospect_companies
                 WHERE NULLIF(TRIM(prospecting_owner_email), '') IS NOT NULL
                 GROUP BY 1
                UNION ALL
                SELECT LOWER(TRIM(owner_email)), COUNT(*)
                  FROM prospect_contacts
                 WHERE NULLIF(TRIM(owner_email), '') IS NOT NULL
                 GROUP BY 1) o
          LEFT JOIN users u ON LOWER(TRIM(u.email_vintti)) = o.email
         GROUP BY o.email
        """
    )
    out = [dict(r) for r in cur.fetchall() if r["email"] not in active]
    return sorted(out, key=lambda r: (r.get("name") or r["email"]).lower())


def has_access(cur, email: str) -> bool:
    email = (email or "").strip().lower()
    if not email:
        return False
    if email in ADMIN_EMAILS or email in WORKFLOW_EDITORS or email in EXTRA_ACCESS_EMAILS:
        return True
    return any(b["email"] == email for b in list_bdrs(cur))


# --------------------------------------------------------------------------- #
# Quién puede cambiar el Prospecting Owner (2026-11-13, pedido de la owner)
# --------------------------------------------------------------------------- #
# Desde el 2026-11-24: OWNER_MANAGERS (pgonzales, bahia, justo, ana, manuela, lara, mia) lo cambian
# siempre; cualquier otra persona con acceso (los BDRs), sólo con la empresa en Recycled
# (status de ANTES del cambio). Ya no depende de `users.lider`. Sólo frena las rutas de
# usuario (PATCH, edición masiva, alta manual): Clay, workflows y los syncs de HubSpot
# siguen escribiendo el owner como antes.
OWNER_LOCKED_MSG = ("Only Bahía, Justo, Ana, Manuela, Mía, Lara or Priscilla can change the Prospecting Owner, "
                    "unless the company is Recycled.")


def led_bdr_emails(cur, email: str) -> list[str]:
    """Emails de los BDRs activos cuyo líder (`users.lider`) es esta persona."""
    email = (email or "").strip().lower()
    if not email:
        return []
    cur.execute(
        """
        SELECT LOWER(TRIM(u.email_vintti)) AS email
          FROM users u
          JOIN users l ON l.user_id = u.lider
          LEFT JOIN admin_user_access aua ON aua.user_id = u.user_id
         WHERE COALESCE(aua.is_active, TRUE)
           AND NULLIF(TRIM(u.email_vintti), '') IS NOT NULL
           AND UPPER(COALESCE(u.role, '')) LIKE %s
           AND LOWER(TRIM(l.email_vintti)) = %s
        """,
        (BDR_ROLE_PATTERN, email),
    )
    return [r["email"] for r in cur.fetchall()]


def can_change_owner(cur, email: str, company: dict, led: list[str] | None = None) -> tuple[bool, str]:
    """(puede, motivo). `company` = la fila actual (owner y status de ANTES del cambio).
    `led` ya no se usa (era la regla del líder); queda por compatibilidad de los call sites."""
    email = (email or "").strip().lower()
    if email in ADMIN_EMAILS or email in OWNER_MANAGERS:
        return True, ""
    if (company.get("prospecting_status") or "") == STATUS_RECYCLED:
        return True, ""
    return False, OWNER_LOCKED_MSG


# --------------------------------------------------------------------------- #
# Normalización del payload de Clay
# --------------------------------------------------------------------------- #
def _norm_key(k: str) -> str:
    k = unicodedata.normalize("NFKD", str(k)).encode("ascii", "ignore").decode()
    return re.sub(r"[^a-z0-9]+", "_", k.lower()).strip("_")


# Clave normalizada del JSON de Clay -> columna. Acepta el snake_case que
# documentamos para la columna "HTTP API" de Clay y también los nombres de la
# planilla de propiedades de HubSpot, para que el mapeo en Clay sea a ojo.
_ALIASES = {
    "name": ["name", "company_name", "nombre_de_la_empresa", "company"],
    "clay_record_id": ["clay_record_id", "clay_id", "record_id"],
    "hubspot_company_id": ["hubspot_company_id", "hubspot_id", "id_de_la_empresa", "record_id_hubspot"],
    "website": ["website", "url_del_sitio_web", "domain", "company_domain", "url"],
    "linkedin_url": ["linkedin_url", "linkedin", "pagina_corporativa_de_linkedin", "company_linkedin_url"],
    "description": ["description", "descripcion"],
    "industry": ["industry", "industria"],
    "keywords": ["keywords", "keywords_of_the_company"],
    "technologies": ["technologies", "tech_stack"],
    "job_types": ["job_types", "tipo_de_vacantes"],
    "open_jobs": ["open_jobs", "numero_de_vacantes_abiertas", "job_openings", "totaljobsfound", "total_jobs_found"],
    "founded_year": ["founded_year", "founded"],
    "size": ["size", "company_size", "employee_count_range"],
    "city": ["city", "ciudad"],
    "state": ["state", "estado"],
    "country": ["country", "pais"],
    "lead_source": ["lead_source"],
    "tier": ["tier"],
    # Clay lo manda como checkbox ("Remote Jobs"); en HubSpot era "Remote?".
    "remote_jobs": ["remote_jobs", "remote", "is_remote"],
    "week_label": ["week_label", "semana", "week"],
    "prospecting_status": ["prospecting_status"],
    "prospecting_owner_email": ["prospecting_owner_email", "prospecting_owner", "prospecting_owner_hubspot", "owner_email"],
    # El ID del BDR en el Hub (users.user_id): lo que reparte el round robin de Clay.
    "prospecting_owner_id": ["prospecting_owner_id", "owner_id", "bdr_id", "hub_owner_id"],
    "prospecting_start_date": ["prospecting_start_date"],
    "not_icp_reason": ["not_icp_reason"],
}
_ALIAS_TO_COL = {alias: col for col, aliases in _ALIASES.items() for alias in aliases}


def normalize_domain(website: str | None) -> str | None:
    """El sitio sin esquema, www, ruta, puerto ni adornos invisibles. Lo que no puede ser un sitio
    («aa», «www.») → None: comparar por eso juntaría empresas distintas."""
    if not website:
        return None
    d = unicodedata.normalize("NFKC", str(website))
    d = "".join(ch for ch in d if unicodedata.category(ch) != "Cf").strip().lower().replace("\\", "/")
    d = re.sub(r"^[a-z]+:/+", "", d)
    d = re.split(r"[/?#\s,;]", d, maxsplit=1)[0].rpartition("@")[2]
    d = d.split(":")[0].strip(".")
    if d.startswith("www."):
        d = d[4:]
    return d if "." in d else None


# La misma clave que normalize_linkedin_company, en SQL. Tiene índice con ESTA expresión
# (ix_prospect_companies_linkedin): si cambia una letra, cada búsqueda lee la tabla entera.
LINKEDIN_KEY_SQL = "lower(substring(linkedin_url from '/((?:company|school|showcase)/[^/?#]+)'))"

_LI_COMPANY_RE = re.compile(r"linkedin\.com/((?:company|school|showcase)/[^/?#\s]+)", re.I)


def normalize_linkedin_company(url: str | None) -> str | None:
    """Clave comparable de la página de LinkedIn de una empresa: `company/<slug>` en minúsculas.
    Ignora esquema, www./es., /about/, ?trk=… Una URL que no es de empresa (/in/…) → None.
    En SQL: lower(substring(linkedin_url from '/((?:company|school|showcase)/[^/?#]+)'))."""
    if not url:
        return None
    m = _LI_COMPANY_RE.search(str(url).strip())
    return m.group(1).lower() if m else None


def _to_int(v):
    if v is None or v == "":
        return None
    try:
        return int(float(str(v).replace(",", "").strip()))
    except (TypeError, ValueError):
        return None


def _to_date(v):
    if not v:
        return None
    if isinstance(v, date):
        return v
    s = str(v).strip()[:10]
    try:
        return datetime.strptime(s, "%Y-%m-%d").date()
    except ValueError:
        return None


def _clean_text(v):
    if v is None:
        return None
    if isinstance(v, (list, tuple)):
        v = ", ".join(str(x) for x in v if x not in (None, ""))
    s = str(v).strip()
    return s or None


def clean_value(col: str, v):
    if col in ("open_jobs", "founded_year"):
        return _to_int(v)
    if col == "prospecting_start_date":
        return _to_date(v)
    if col in ("prospecting_owner_email", "prospecting_owner_id"):
        s = _clean_text(v)
        return s.lower() if s else None
    if col == "remote_jobs":
        # El checkbox de Clay llega como true/false: se guarda Yes/No, como en HubSpot.
        if isinstance(v, bool):
            return "Yes" if v else "No"
        s = _clean_text(v)
        if s and s.lower() in ("true", "1", "yes", "si", "sí"):
            return "Yes"
        if s and s.lower() in ("false", "0", "no"):
            return "No"
        return s
    if col == "week_label":
        s = _clean_text(v)
        # "39" -> "Semana 39", igual que lo cargaban en HubSpot.
        if s and s.isdigit():
            s = f"Semana {int(s)}"
        return s
    return _clean_text(v)


def map_clay_payload(payload: dict) -> dict:
    out: dict = {}
    for k, v in (payload or {}).items():
        col = _ALIAS_TO_COL.get(_norm_key(k))
        if col and col not in out:
            out[col] = clean_value(col, v)
    return out


# --------------------------------------------------------------------------- #
# Escrituras
# --------------------------------------------------------------------------- #
def _fmt(v) -> str | None:
    if v is None:
        return None
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (list, tuple)):
        return ", ".join(str(x) for x in v)
    if isinstance(v, (date, datetime)):
        return v.isoformat()
    return str(v)


def log_event(cur, company_id: int, source: str, actor: str | None,
              field: str | None = None, old=None, new=None, contact_id: int | None = None,
              deal_id: int | None = None) -> None:
    if deal_id is None:
        cur.execute(
            """
            INSERT INTO prospect_company_events (company_id, actor, source, field, old_value, new_value, contact_id)
            VALUES (%s, %s, %s, %s, %s, %s, %s)
            """,
            (company_id, actor, source, field, _fmt(old), _fmt(new), contact_id),
        )
        return
    cur.execute(
        """
        INSERT INTO prospect_company_events (company_id, actor, source, field, old_value, new_value, contact_id, deal_id)
        VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
        """,
        (company_id, actor, source, field, _fmt(old), _fmt(new), contact_id, deal_id),
    )


# Con `"recycle": true` en el body (tablas «Recycle» de Clay) estos BDR_FIELDS se
# pisan aunque tengan valor: la empresa ya existe y se reasigna a otro BDR/semana.
RECYCLE_OVERWRITE_FIELDS = ("prospecting_owner_email", "week_label")


def upsert_from_clay(cur, payload: dict, is_dummy: bool = False, recycle: bool = False) -> dict:
    """Crea o actualiza una empresa con lo que manda Clay.

    Match por `clay_record_id`; si no, company_merge.Finder (sitio, LinkedIn, nombre). Los campos
    de enriquecimiento (CLAY_FIELDS) se actualizan siempre que Clay mande un valor;
    los que trabaja el BDR (BDR_FIELDS) sólo se rellenan si están vacíos: un
    re-envío de Clay nunca deshace lo que hizo una persona o un workflow.

    `recycle=True`: si la empresa ya existe, le pisa owner y semana
    (RECYCLE_OVERWRITE_FIELDS) con lo que venga; lead_source ya se pisa siempre. Si no
    existe, se crea igual que sin recycle: así una sola tabla de Clay manda juntas las
    empresas nuevas y las recicladas.
    """
    data = map_clay_payload(payload)
    if not data.get("name"):
        raise ValueError("Falta el nombre de la empresa (name / company_name).")
    owner_warning = resolve_owner(cur, data)
    domain = normalize_domain(data.get("website"))
    clay_id = data.get("clay_record_id")

    # Dummies y reales no se mezclan: una prueba nunca actualiza la empresa real del
    # mismo dominio, ni al revés. El clay_record_id es único en toda la tabla, así
    # que si la misma fila de Clay ya entró del otro lado se rechaza en vez de
    # convertirla.
    from prospecting import company_merge
    finder = company_merge.Finder(cur, [data], is_dummy=is_dummy)  # traba primero, busca después
    existing = None
    if clay_id:
        cur.execute("SELECT * FROM prospect_companies WHERE clay_record_id = %s", (clay_id,))
        existing = cur.fetchone()
        if existing is not None and bool(existing.get("is_dummy")) != bool(is_dummy):
            raise ValueError(
                "Esa fila de Clay ya entró como prueba (dummy): borrá las dummies desde el Test panel y volvé a mandarla."
                if existing.get("is_dummy") else
                "Esa fila de Clay ya existe como empresa real: no se puede mandar como prueba (is_dummy)."
            )
    if existing is None and clay_id and not is_dummy:
        # Esa fila de Clay se fusionó en otra empresa: se actualiza la que quedó.
        existing = company_merge.merged_by_clay(cur, clay_id)
        if existing is not None and existing.get("domain"):
            data.pop("website", None)  # manda el sitio de la que quedó
            domain = None
    elif existing is not None and existing.get("domain") and (
            not domain or finder.merged_into(domain) == existing["id"]):
        # Sin un sitio válido, o con el de una empresa que se fusionó en ésta (la que queda hereda
        # el id de Clay): sigue el suyo.
        data.pop("website", None)
        domain = None
    if existing is None:
        hit, why = finder.find(data)
        if hit is not None:
            cur.execute("SELECT * FROM prospect_companies WHERE id = %s", (hit["id"],))
            existing = cur.fetchone()
            if why == "linkedin" and existing["domain"] and not company_merge.is_shared(existing["domain"]):
                data.pop("website", None)  # es ella, con otro sitio: queda el que ya tenía
                domain = None

    if existing is None and not is_dummy and is_deleted(cur, "company", clay_record_id=clay_id, domain=domain):
        raise ValueError("Esta empresa se eliminó en el Hub: no se vuelve a crear. "
                         "Para que vuelva, quitala de «Registros eliminados» (Configuración).")
    if existing is None:
        cols = ["name", "clay_record_id", "domain", "is_dummy", "raw_payload"]
        vals = [data["name"], clay_id, domain, is_dummy, Json(payload)]
        for c in CLAY_FIELDS + BDR_FIELDS:
            if c != "name" and data.get(c) is not None:
                cols.append(c)
                vals.append(data[c])
        if "lead_source" not in cols:
            cols.append("lead_source")
            vals.append("Clay")
        cur.execute(
            f"INSERT INTO prospect_companies ({', '.join(cols)}) "
            f"VALUES ({', '.join(['%s'] * len(vals))}) RETURNING id",
            vals,
        )
        new_id = cur.fetchone()["id"]
        log_event(cur, new_id, "clay", None, None, None, "created")
        # Cada propiedad que nace con valor cuenta como actualizada (como en HubSpot):
        # sin esto «actualizado hoy» / «cambia una propiedad» nunca veían a una empresa
        # recién llegada de Clay (el workflow 2 no la agarraba). Igual que los contactos.
        created_changes = [
            (c, None, v) for c, v in zip(cols, vals)
            if c not in ("clay_record_id", "domain", "is_dummy", "raw_payload") and v not in (None, "")
        ]
        for field, old, new in created_changes:
            log_event(cur, new_id, "clay", None, field, old, new)
        return _with_warning(
            {"id": new_id, "action": "created",
             "changes_detail": [{"field": f, "old": o, "new": n} for f, o, n in created_changes]},
            owner_warning,
        )

    sets, vals, changes = [], [], []
    for c in CLAY_FIELDS:
        v = data.get(c)
        if v is not None and v != existing.get(c):
            sets.append(f"{c} = %s")
            vals.append(v)
            changes.append((c, existing.get(c), v))
    for c in BDR_FIELDS:
        v = data.get(c)
        cur_v = existing.get(c)
        overwrite = recycle and c in RECYCLE_OVERWRITE_FIELDS and v != "" and v != cur_v
        if v is not None and (cur_v is None or cur_v == "" or overwrite):
            sets.append(f"{c} = %s")
            vals.append(v)
            changes.append((c, cur_v, v))
    if clay_id and not existing.get("clay_record_id"):
        sets.append("clay_record_id = %s")
        vals.append(clay_id)
    if domain and domain != existing.get("domain"):
        sets.append("domain = %s")
        vals.append(domain)
    sets.append("raw_payload = %s")
    vals.append(Json(payload))
    sets.append("updated_at = NOW()")
    cur.execute(
        f"UPDATE prospect_companies SET {', '.join(sets)} WHERE id = %s",
        vals + [existing["id"]],
    )
    for field, old, new in changes:
        log_event(cur, existing["id"], "clay", None, field, old, new)
    return _with_warning(
        {"id": existing["id"], "action": "updated", "changed": [c[0] for c in changes],
         "changes_detail": [{"field": f, "old": o, "new": n} for f, o, n in changes]},
        owner_warning,
    )


def _with_warning(result: dict, warning: str | None) -> dict:
    if warning:
        result["owner_warning"] = warning
    return result


def resolve_owner(cur, data: dict) -> str | None:
    """Deja en `data["prospecting_owner_email"]` el email de un BDR, o nada.

    Clay reparte las empresas con un round robin de IDs del Hub (`users.user_id`),
    como antes repartía IDs de owner de HubSpot. Acepta el id en
    `prospecting_owner_id` o un número suelto en el campo del owner, y también un
    email, pero sólo si es de un BDR: un owner que no coincide con nadie dejaba la
    empresa asignada a un texto que ningún BDR ve como suyo. Devuelve el aviso para
    la celda de Clay cuando no matchea; la empresa entra igual, sin owner.
    """
    raw_id = data.pop("prospecting_owner_id", None)
    raw = data.pop("prospecting_owner_email", None)
    if raw_id is None and raw is None:
        return None
    bdrs = list_bdrs(cur)
    if raw_id is not None or (raw or "").isdigit():
        key = str(raw_id if raw_id is not None else raw).strip()
        match = next((b for b in bdrs if str(b["id"]) == key), None)
        if match is None:
            return f"No hay un BDR con id {key}: la empresa entró sin owner."
    else:
        match = next((b for b in bdrs if b["email"] == raw), None)
        if match is None:
            return f"{raw} no es un BDR del Hub: la empresa entró sin owner."
    data["prospecting_owner_email"] = match["email"]
    return None


MANUAL_COMPANY_FIELDS = ("name", "website", "linkedin_url", "industry", "size", "city", "state", "country",
                         "prospecting_owner_email")


class CompanyExists(LookupError):
    """Ya está en el Hub (company_merge.door_match): la ruta responde 409 con ella."""

    def __init__(self, existing: dict):
        super().__init__("exists")
        self.existing = existing


def create_company(cur, data: dict, actor: str | None) -> dict:
    """Alta manual (botón «Nueva empresa» y «Crear empresa» del panel del contacto).

    Freno por sitio web y LinkedIn (company_merge.Finder); sin ninguno de los dos no se crea. La
    lista de borrados NO frena: lo decide una persona. Cada campo con valor queda como
    cambio desde vacío (igual que Clay), así «cambia una propiedad» / «actualizado hoy»
    la ven y el owner dispara el workflow 2. Devuelve la fila con `_changes`."""
    vals = {}
    for k in MANUAL_COMPANY_FIELDS + ("lead_source",):
        f = FIELDS_BY_KEY.get(k)
        if f is not None and f["type"] == "enum" and data.get(k) not in (None, ""):
            clean_contact_value(f, data.get(k))  # tiene que estar en la lista
        v = clean_value(k, data.get(k))
        if v not in (None, ""):
            vals[k] = v
    # Propiedades nuevas de empresa (Configuración → Propiedades): van a props.
    props = {}
    for f in FIELDS:
        if f.get("storage") == "props" and f["key"] in (data or {}):
            v = clean_contact_value(f, data[f["key"]])
            if v is not None:
                props[f["key"]] = v
    if not vals.get("name"):
        raise ValueError("Falta el nombre de la empresa.")
    vals.setdefault("lead_source", "Manual")
    owner = vals.get("prospecting_owner_email")
    if owner and owner not in {b["email"] for b in list_bdrs(cur)}:
        raise ValueError("El Prospecting Owner tiene que ser un BDR activo.")
    domain = normalize_domain(vals.get("website"))
    if not domain and not normalize_linkedin_company(vals.get("linkedin_url")):
        raise ValueError("Poné el sitio web o la página de LinkedIn de la empresa (linkedin.com/company/…): "
                         "sin uno de los dos no se puede saber si ya existe.")
    from prospecting import company_merge
    hit, why = company_merge.Finder(cur, [vals]).find(vals)
    if hit:
        raise CompanyExists({**{k: hit.get(k) for k in ("id", "name", "domain", "prospecting_status",
                                                        "prospecting_owner_email")}, "why": company_merge.WHY[why]})
    cols = list(vals) + ["domain", "is_dummy", "props"]
    params = list(vals.values()) + [domain, False, Json(props)]
    cur.execute(
        f"INSERT INTO prospect_companies ({', '.join(cols)}) VALUES ({', '.join(['%s'] * len(cols))}) RETURNING *",
        params,
    )
    row = flatten_company(cur.fetchone())
    log_event(cur, row["id"], "user", actor, None, None, "created")
    changes = [{"field": k, "old": None, "new": v} for k, v in {**vals, **props}.items()]
    for ch in changes:
        log_event(cur, row["id"], "user", actor, ch["field"], None, ch["new"])
    return {**row, "_changes": changes}


def update_company(cur, company_id: int, patch: dict, actor: str, source: str = "user",
                   current: dict | None = None, validate: bool = False) -> dict | None:
    """Aplica `patch` (ya filtrado a columnas editables) y deja un evento por campo.

    La fila devuelta trae `_changes` ([{field, old, new}]): con eso se disparan los
    workflows "cuando cambia una propiedad" (engine.emit_event).
    `current`: la fila ya leída con FOR UPDATE por quien llama (el motor), para no releerla.
    `validate`: edición a mano desde la página (PATCH, edición masiva): un desplegable sólo acepta
    valores de su lista. Clay, HubSpot y los workflows no validan (no se pierde una llegada)."""
    if current is not None:
        row = current
    else:
        cur.execute("SELECT * FROM prospect_companies WHERE id = %s FOR UPDATE", (company_id,))
        row = cur.fetchone()
    if row is None:
        return None
    row = flatten_company(row)
    sets, vals, changes = [], [], []
    new_props = dict(row.get("props") or {})
    for col, raw in patch.items():
        f = FIELDS_BY_KEY.get(col)
        if f is not None and f.get("storage") == "props":
            # Propiedad nueva (Configuración → Propiedades): vive en props, tipada como en contactos.
            v = clean_contact_value(f, raw) if validate else _clean_prop_loose(f, raw)
            if v != row.get(col):
                if v is None:
                    new_props.pop(col, None)
                else:
                    new_props[col] = v
                changes.append((col, row.get(col), v))
            continue
        if validate and f is not None and f["type"] == "enum" and col != "prospecting_status":
            clean_contact_value(f, raw)  # el valor tiene que estar en la lista (sólo lo manual)
        v = clean_value(col, raw)
        if v != row.get(col):
            sets.append(f"{col} = %s")
            vals.append(v)
            changes.append((col, row.get(col), v))
    if not changes:
        return {**dict(row), "_changes": []}
    site = next((c for c in changes if c[0] == "website"), None)
    if site:  # el dominio con el que se detectan duplicadas sigue al sitio
        sets.append("domain = %s")
        vals.append(normalize_domain(site[2]))
    if any(c[0] in new_props or c[0] in (row.get("props") or {}) for c in changes):
        sets.append("props = %s")
        vals.append(Json(new_props))
    sets.append("updated_at = NOW()")
    cur.execute(
        f"UPDATE prospect_companies SET {', '.join(sets)} WHERE id = %s RETURNING *",
        vals + [company_id],
    )
    updated = flatten_company(cur.fetchone())
    for col, old, new in changes:
        log_event(cur, company_id, source, actor, col, old, new)
    from prospecting import prop_sync  # lazy: prop_sync importa store
    prop_sync.propagate(cur, "company", company_id, [{"field": f, "old": o, "new": n} for f, o, n in changes],
                        actor, source)
    out = dict(updated)
    if "prospecting_status" in patch:
        out["contact_incomplete"] = recompute_contact_incomplete(cur, company_id, status=out["prospecting_status"])
    return {**out, "_changes": [{"field": f, "old": o, "new": n} for f, o, n in changes]}


def _clean_prop_loose(f: dict, raw):
    """Valor de una propiedad nueva de empresa sin frenar (Clay, workflows): si no valida, el
    texto tal cual, como hace Clay con las columnas."""
    try:
        return clean_contact_value(f, raw)
    except ValueError:
        return _clean_text(raw)


def flatten_company(row) -> dict | None:
    """Columnas + `props` (propiedades nuevas de empresa) en un solo dict. Conserva `props`:
    update_company la necesita para mergear."""
    if row is None:
        return None
    r = dict(row)
    props = r.get("props") or {}
    return {**props, **r}


# --------------------------------------------------------------------------- #
# Lecturas
# --------------------------------------------------------------------------- #
LIST_COLUMNS = """
    id, hubspot_company_id, props, name, domain, website, linkedin_url, description, industry,
    keywords, technologies, job_types, size, city, state, country,
    open_jobs, founded_year, lead_source, tier, remote_jobs, week_label, prospecting_status,
    prospecting_owner_email, prospecting_start_date,
    not_icp_reason, is_dummy, created_at, updated_at, contact_incomplete,
    (SELECT COUNT(*) FROM prospect_contacts ct WHERE ct.company_id = prospect_companies.id) AS contacts_count
"""

SORTS = {
    "created_desc": "created_at DESC, id DESC",
    "created_asc": "created_at ASC, id ASC",
    "name": "LOWER(name) ASC, id ASC",
    "start_asc": "prospecting_start_date ASC NULLS LAST, id ASC",
    "open_jobs_desc": "open_jobs DESC NULLS LAST, id DESC",
    "week_desc": "week_label DESC NULLS LAST, id DESC",
}


def _order_sql(sort) -> str:
    return order_sql("company", sort)


def _sql_lit(v: str) -> str:
    """Literal SQL de una constante del catálogo (opciones de una lista): nunca entra texto del usuario."""
    return "'" + str(v).replace("'", "''") + "'"


def _sort_value(obj: str, field: dict) -> str:
    """El campo como valor ordenable. En contactos las propiedades viven en `props` (texto):
    el cast se protege con un patrón, así un valor mal cargado queda vacío en vez de romper la lista."""
    key, ty = field["key"], field["type"]
    if field.get("storage") == "col" or (obj == "company" and field.get("storage") != "props"):
        return ("" if obj == "company" else "ct.") + key
    tbl = "prospect_companies" if obj == "company" else "ct"
    raw = f"NULLIF({tbl}.props->>'{key}', '')"
    if ty == "number":
        return f"(CASE WHEN {raw} ~ '^-?[0-9]+([.][0-9]+)?$' THEN ({raw})::numeric END)"
    if ty == "date":
        return f"(CASE WHEN {raw} ~ '^[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}' THEN LEFT({raw}, 10)::date END)"
    if ty == "datetime":
        return f"(CASE WHEN {raw} ~ '^[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}' THEN ({raw})::timestamptz END)"
    if ty == "bool":
        return f"(CASE WHEN {raw} IN ('true', 'false') THEN ({raw})::boolean END)"
    if ty == "multi":
        return f"({tbl}.props->'{key}')"
    return raw


def order_sql(obj: str, sort) -> str:
    """ORDER BY de la tabla de empresas o de contactos. `sort` = `<campo>:<modo>` (ver
    views.SORT_MODES) o, en empresas, una clave vieja de SORTS. Vacíos siempre al final."""
    from prospecting.contact_fields import CONTACT_FIELDS_BY_KEY
    from prospecting.views import parse_sort

    idcol = "id" if obj == "company" else "ct.id"
    if obj == "company" and sort in SORTS:
        return SORTS[sort]
    parsed = parse_sort(sort, obj)
    if not parsed:
        return SORTS["created_desc"] if obj == "company" else "ct.created_at DESC, ct.id DESC"
    key, mode = parsed
    d = "ASC" if mode in ("asc", "list_asc") else "DESC"
    # Orden alfabético en español (ICU): «Agustin Penna» antes que «Agustina», «ábaco» con la a.
    # La intercalación de la base (en_US) ignora los espacios y daba el orden al revés.
    text = lambda e: f'LOWER(NULLIF(TRIM(({e})::text), \'\')) COLLATE "es-x-icu"'
    if key == "contacts_count":
        expr = "(SELECT COUNT(*) FROM prospect_contacts x WHERE x.company_id = prospect_companies.id)"
    elif key == "name" and obj == "contact":
        expr = text("CONCAT_WS(' ', ct.first_name, ct.last_name)")
    elif key == "hub_company":
        expr = text("c.name")
    elif key == "created_at" and obj == "contact":
        expr = "ct.created_at"
    else:
        field = (FIELDS_BY_KEY if obj == "company" else CONTACT_FIELDS_BY_KEY)[key]
        ty, e = field["type"], _sort_value(obj, field)
        if mode.startswith("list") and field.get("options"):
            expr = f"array_position(ARRAY[{', '.join(_sql_lit(o) for o in field['options'])}]::text[], ({e})::text)"
        elif ty in ("owner", "user"):
            # Por el nombre de la persona, no por su email.
            expr = text(f"COALESCE((SELECT u.user_name FROM users u WHERE LOWER(TRIM(u.email_vintti)) = LOWER(TRIM({e})) LIMIT 1), {e})")
        elif ty == "multi":
            expr = (f"(SELECT LOWER(string_agg(v, ', ' ORDER BY v)) FROM jsonb_array_elements_text("
                    f"CASE WHEN jsonb_typeof({e}) = 'array' THEN {e} ELSE '[]'::jsonb END) v) COLLATE \"es-x-icu\"")
        elif key == "week_label":
            # «Semana 9» antes que «Semana 10»: por el número, después por el texto.
            expr = f"NULLIF(REGEXP_REPLACE({e}, '[^0-9]', '', 'g'), '')::bigint {d} NULLS LAST, {text(e)}"
        elif ty in ("number", "date", "datetime", "bool"):
            expr = e
        else:
            expr = text(e)
    return f"{expr} {d} NULLS LAST, {idcol} {d}"


def _company_where(f: dict) -> tuple[str, list]:
    """WHERE de la tabla de empresas (filtros de la página + avanzados ya validados).
    Lo usan la lista y la edición masiva «todas las del filtro»: tienen que dar lo mismo."""
    where, params = [], []

    dummy = f.get("dummy") or "exclude"
    if dummy == "only":
        where.append("is_dummy")
    elif dummy != "include":
        where.append("NOT is_dummy")

    owner = f.get("owner")
    if owner == "__none__":
        where.append("NULLIF(prospecting_owner_email, '') IS NULL")
    elif owner:
        where.append("prospecting_owner_email = %s")
        params.append(owner.lower())

    week = f.get("week")
    if week == "__none__":
        where.append("NULLIF(week_label, '') IS NULL")
    elif week == "__current__":
        # Vista fija «This Week» (2026-11-09): la semana ISO de hoy en hora Argentina,
        # sin importar mayúsculas ni espacios (hay «semana 44» y «SEMANA 41» cargadas).
        where.append("LOWER(BTRIM(week_label)) = LOWER(%s)")
        params.append(current_week_label())
    elif week:
        where.append("week_label = %s")
        params.append(week)

    status = f.get("status")
    if status == "__none__":
        where.append("NULLIF(prospecting_status, '') IS NULL")
    elif status:
        where.append("prospecting_status = %s")
        params.append(status)

    if f.get("start_from"):
        where.append("prospecting_start_date >= %s")
        params.append(_to_date(f["start_from"]))
    if f.get("start_to"):
        where.append("prospecting_start_date <= %s")
        params.append(_to_date(f["start_to"]))

    if f.get("contact_incomplete") in ("1", "true"):
        where.append("contact_incomplete")
    if isinstance(f.get("ids"), list):  # vista segmento (lo resuelve el route, nunca el query string)
        where.append("id = ANY(%s)")
        params.append(f["ids"])
    q = (f.get("q") or "").strip()
    if q:
        where.append("(name ILIKE %s OR domain ILIKE %s OR hubspot_company_id = %s)")
        params += [f"%{q}%", f"%{q}%", q]

    # Filtros avanzados de una vista: el route ya los validó con
    # rules.validate_conditions(); se traducen con el mismo compilador de los workflows.
    advanced = f.get("advanced")
    if isinstance(advanced, dict) and advanced.get("groups"):
        from prospecting.rules import compile_conditions
        now = datetime.now().astimezone()
        from prospecting.engine import as_of_of
        adv_sql, adv_params = compile_conditions(advanced, as_of_of(now), now, "company")
        where.append(adv_sql)
        params += adv_params

    return (("WHERE " + " AND ".join(where)) if where else ""), params


def company_ids(cur, f: dict, sort=None) -> list[int]:
    """Todas las empresas que cumplen los filtros de la tabla, sin paginar. Con `sort` (aunque
    sea "") en el orden de la tabla: «las primeras N» son las de arriba; si no, por id."""
    where_sql, params = _company_where(f)
    order = "id" if sort is None else _order_sql(sort)
    cur.execute(f"SELECT id FROM prospect_companies {where_sql} ORDER BY {order}", params)
    return [r["id"] for r in cur.fetchall()]


def list_companies(cur, f: dict) -> dict:
    where_sql, params = _company_where(f)
    order = _order_sql(f.get("sort"))
    page = max(1, _to_int(f.get("page")) or 1)
    size = min(200, max(10, _to_int(f.get("page_size")) or 50))

    cur.execute(f"SELECT COUNT(*) AS n FROM prospect_companies {where_sql}", params)
    total = cur.fetchone()["n"]
    cur.execute(
        f"SELECT {LIST_COLUMNS} FROM prospect_companies {where_sql} "
        f"ORDER BY {order} LIMIT %s OFFSET %s",
        params + [size, (page - 1) * size],
    )
    rows = [flatten_company(r) for r in cur.fetchall()]
    return {"total": total, "page": page, "page_size": size, "rows": rows}


def get_company(cur, company_id: int) -> dict | None:
    cur.execute("SELECT * FROM prospect_companies WHERE id = %s", (company_id,))
    row = cur.fetchone()
    if row is None:
        return None
    row = flatten_company(row)
    cur.execute(
        """
        SELECT e.actor, e.source, e.field, e.old_value, e.new_value, e.at, e.contact_id, e.merged_from,
               NULLIF(TRIM(CONCAT_WS(' ', ct.first_name, ct.last_name)), '') AS contact_name,
               e.deal_id, d.name AS deal_name
          FROM prospect_company_events e
          LEFT JOIN prospect_contacts ct ON ct.id = e.contact_id
          LEFT JOIN prospect_deals d ON d.id = e.deal_id
         WHERE e.company_id = %s
         ORDER BY e.at DESC, e.id DESC
         LIMIT 300
        """,
        (company_id,),
    )
    row["events"] = [dict(r) for r in cur.fetchall()]
    row["contacts"] = [{**c, "missing_required": contact_missing(c)} for c in company_contacts(cur, company_id)]
    from prospecting import deals
    row["deals"] = deals.company_deals(cur, company_id)
    return row


def property_history(cur, obj: str, record_id: int, field: str) -> dict | None:
    """Historial de UNA propiedad (el «ver historial» de HubSpot): cada cambio con quién y
    cuándo, el más nuevo primero, más el valor con el que nació el registro. Sale de
    prospect_company_events, el mismo log de la actividad, sin su tope de 300 eventos.
    Desde el 2026-11-03 Clay registra al crear cada campo con valor (cambio desde vacío);
    para las empresas anteriores el valor inicial es el `old_value` del cambio más viejo, o
    el actual si la propiedad nunca cambió."""
    from prospecting.contact_fields import CONTACT_FIELDS_BY_KEY

    catalog = FIELDS_BY_KEY if obj == "company" else CONTACT_FIELDS_BY_KEY
    if field not in catalog:
        raise ValueError("Esa propiedad no existe.")
    if obj == "company":
        cur.execute(f"SELECT id, created_at, {field} AS value FROM prospect_companies WHERE id = %s", (record_id,))
        rec = cur.fetchone()
        where, created_ev = "company_id = %s AND contact_id IS NULL AND deal_id IS NULL AND merged_from IS NULL", "created"
    else:
        rec = get_contact(cur, record_id)
        if rec is not None:
            rec = {"id": rec["id"], "created_at": rec.get("created_at"), "value": rec.get(field)}
        where, created_ev = "contact_id = %s", "contact_created"
    if rec is None:
        return None
    cur.execute(
        f"""
        SELECT actor, source, old_value, new_value, at FROM prospect_company_events
         WHERE {where} AND field = %s ORDER BY at DESC, id DESC LIMIT 500
        """,
        (record_id, field),
    )
    changes = [dict(r) for r in cur.fetchall()]
    cur.execute(
        f"SELECT actor, source, at FROM prospect_company_events WHERE {where} AND field IS NULL "
        "AND new_value = %s ORDER BY at, id LIMIT 1",
        (record_id, created_ev),
    )
    created = cur.fetchone()
    created = dict(created) if created else {"actor": None, "source": None, "at": rec.get("created_at")}
    # Un contacto creado con valores los registra como cambio desde vacío: ese ES el valor inicial.
    initial = changes[-1]["old_value"] if changes else _fmt(rec.get("value"))
    created["value"] = initial
    return {"field": field, "current": _fmt(rec.get("value")), "changes": changes, "created": created}


def current_week_label() -> str:
    """«Semana N» de hoy (semana ISO, lunes a domingo, hora Argentina): el formato de
    `week_label` que mandan Clay y HubSpot."""
    from dashboards.datasets._now import today_ar

    return f"Semana {today_ar().isocalendar()[1]}"


def list_weeks(cur) -> list[str]:
    cur.execute(
        """
        SELECT DISTINCT week_label FROM prospect_companies
         WHERE NULLIF(week_label, '') IS NOT NULL
        """
    )
    weeks = [r["week_label"] for r in cur.fetchall()]

    def key(w):
        m = re.search(r"(\d+)", w)
        return (int(m.group(1)) if m else -1, w)

    return sorted(weeks, key=key, reverse=True)


# --------------------------------------------------------------------------- #
# Datos dummy (para probar workflows sin tocar datos reales)
# --------------------------------------------------------------------------- #
_W1 = ["Blue", "North", "Bright", "Summit", "Green", "Atlas", "Iron", "Nova", "Cedar",
       "Pioneer", "Harbor", "Silver", "Quantum", "Maple", "Vertex", "Coral", "Echo", "Lumen"]
_W2 = ["Path", "Ledger", "Labs", "Partners", "Accounting", "Analytics", "Health", "Logistics",
       "Media", "Capital", "Tax", "Systems", "Works", "Group", "Advisors", "Cloud"]
_INDUSTRIES = ["Accounting", "Software", "Healthcare", "Marketing", "Logistics",
               "Real Estate", "Legal Services", "Financial Services", "E-commerce"]
_TECH = ["HubSpot, Salesforce", "QuickBooks, Xero", "AWS, React", "Shopify, Klaviyo",
         "NetSuite", "Google Workspace, Slack"]
_JOBS = ["Bookkeeper, Accountant", "Customer Support", "Software Engineer",
         "Marketing Coordinator", "Executive Assistant", "Sales Development Rep"]
_PLACES = [("Austin", "TX"), ("Miami", "FL"), ("Chicago", "IL"), ("Denver", "CO"),
           ("New York", "NY"), ("Seattle", "WA"), ("Atlanta", "GA"), ("Boston", "MA")]


def seed_dummies(cur, n: int, owners: list[str], today: date) -> list[int]:
    """Crea `n` empresas `is_dummy` con la forma exacta de un payload de Clay.

    Las In Progress tienen start date entre 10 y 90 días atrás, así que el
    workflow de Recycle a 60 días tiene casos de los dos lados del corte.
    """
    rnd = random.Random()
    owners = owners or sorted(ADMIN_EMAILS)
    iso_week = today.isocalendar()[1]
    weeks = [f"Semana {w}" for w in range(max(1, iso_week - 4), iso_week + 1)]
    ids = []
    for i in range(n):
        name = f"{rnd.choice(_W1)} {rnd.choice(_W2)} (dummy)"
        slug = re.sub(r"[^a-z0-9]+", "", name.lower().replace("(dummy)", ""))
        city, state = rnd.choice(_PLACES)
        roll = rnd.random()
        status, reason, owner, start, week = None, None, None, None, rnd.choice(weeks)
        if roll < 0.55:
            status = STATUS_IN_PROGRESS
            owner = rnd.choice(owners)
            start = today - timedelta(days=rnd.randint(10, 90))
        elif roll < 0.75:
            status = STATUS_DQL
            owner = rnd.choice(owners)
            reason = rnd.choice(NOT_ICP_REASONS[:-1])
            start = today - timedelta(days=rnd.randint(5, 40))
        elif roll < 0.85:
            status = STATUS_RECYCLED
        else:
            week = None  # recién llegada de Clay, sin asignar
        payload = {
            "clay_record_id": f"dummy-{today.isoformat()}-{rnd.randint(100000, 999999)}-{i}",
            "company_name": name,
            "website": f"https://www.{slug}{i}.example.com",
            "linkedin_url": f"https://www.linkedin.com/company/{slug}{i}",
            "description": f"Empresa de prueba generada para testear workflows ({name}).",
            "industry": rnd.choice(_INDUSTRIES),
            "keywords": "outsourcing, remote team, latam",
            "technologies": rnd.choice(_TECH),
            "job_types": rnd.choice(_JOBS),
            "open_jobs": rnd.choice([None, 1, 2, 3, 5, 8, 12, 17, 25, 50]),
            "founded_year": rnd.randint(1985, 2022),
            "size": rnd.choice(SIZES[:5]),
            "city": city,
            "state": state,
            "country": "United States",
            "lead_source": "Clay",
            "tier": rnd.choice(["Tier 1", "Tier 2", "Tier 3"]),
            "remote_jobs": rnd.choice([True, False]),
            "semana": week,
            "prospecting_status": status,
            "prospecting_owner_email": owner,
            "prospecting_start_date": start.isoformat() if start else None,
            "not_icp_reason": reason,
        }
        ids.append(upsert_from_clay(cur, payload, is_dummy=True)["id"])
    return ids


def delete_dummies(cur) -> int:
    cur.execute("DELETE FROM prospect_deals WHERE is_dummy")
    cur.execute("DELETE FROM prospect_inbound_contacts WHERE is_dummy")
    cur.execute("DELETE FROM prospect_companies WHERE is_dummy")
    return cur.rowcount


def _object_schema() -> dict:
    """Campos de cada objeto para el editor de workflows y las fichas. Una lista
    (no un dict) para que jsonify no les cambie el orden."""
    from prospecting.contact_fields import CONTACT_FIELDS, CONTACT_GROUPS, REQUIRED_ON_QUALIFIED
    from prospecting.objects import OBJECTS

    def fields(obj, src):
        meta = OBJECTS[obj]
        return [{**f, "editable": f["key"] in meta["editable"], "history": f["key"] in meta["history"]} for f in src]

    return {
        "company": {"label": OBJECTS["company"]["label"], "fields": fields("company", FIELDS),
                    "owner_field": OBJECTS["company"]["owner_field"]},
        "contact": {"label": OBJECTS["contact"]["label"], "fields": fields("contact", CONTACT_FIELDS),
                    "owner_field": OBJECTS["contact"]["owner_field"], "groups": CONTACT_GROUPS,
                    "required_on_qualified": REQUIRED_ON_QUALIFIED},
    }


def _deal_schema(cur) -> dict:
    from prospecting import deals
    from prospecting.deal_fields import DEAL_GROUPS

    return {"fields": deals.field_defs(cur),
            "groups": DEAL_GROUPS, "pipelines": deals.pipelines(cur), "export_fields": deals.export_fields()}


def _deal_condition_schema(cur) -> list[dict]:
    from prospecting.objects import OBJECTS
    from prospecting.workflows import deal_condition_options

    opts = deal_condition_options(cur)
    out = []
    for key, f in OBJECTS["deal"]["fields"].items():
        g = {k: v for k, v in f.items() if k != "sql"}
        g.update(editable=False, history=False)
        if g["type"] == "enum":
            g["options"] = opts.get(key, [])
        out.append(g)
    return out


def _workflow_objects() -> dict:
    """Como _object_schema(), más los calculados de empresa (objects.COMPANY_COMPUTED), que
    sólo sirven en condiciones: no van en las fichas."""
    from prospecting.objects import COMPANY_COMPUTED

    out = _object_schema()
    out["company"]["fields"] = out["company"]["fields"] + [
        {**{k: v for k, v in f.items() if k != "sql"}, "editable": False, "history": False}
        for f in COMPANY_COMPUTED.values()
    ]
    return out


def options(cur) -> dict:
    bdrs = list_bdrs(cur)
    return {
        "users": list_users(cur),
        "objects": _object_schema(),
        "statuses": STATUSES,
        # Editables desde Configuración → Propiedades: salen del catálogo (con su override).
        "not_icp_reasons": FIELDS_BY_KEY.get("not_icp_reason", {}).get("options") or NOT_ICP_REASONS,
        "sizes": FIELDS_BY_KEY.get("size", {}).get("options") or SIZES,
        "bdrs": bdrs,
        "bdr_teams": bdr_teams(cur, bdrs),
        "former_owners": list_former_owners(cur),
        "weeks": list_weeks(cur),
        "export_fields": {"company": export_fields("company"), "contact": export_fields("contact")},
        # Negocios (deals.py): catálogo de la ficha y pipelines del tablero. Va aparte de
        # `objects` a propósito: los workflows todavía no tienen objeto «negocio».
        "deals": _deal_schema(cur),
        # Lo que necesita el constructor de workflows de la página.
        "workflow_schema": {
            "fields": [
                {**f, "editable": f["key"] in EDITABLE_FIELDS}
                for f in FIELDS
            ],
            "operators": OPERATORS,
            "operators_by_type": OPERATORS_BY_TYPE,
            "periods": [{"value": k, "label": v} for k, v in PERIODS.items()],
            "actions": ACTIONS,
            "action_groups": ACTION_GROUPS,
            "action_apps": ACTION_APPS,
            "phone_countries": [{"value": k, "label": v} for k, v in PHONE_COUNTRIES.items()],
            "sheets_service_account": _sheets_service_account(),
            "ai_model": AI_MODEL,
            "triggers": TRIGGERS,
            "events": EVENTS,
            "schedules": SCHEDULES,
            "delays": DELAYS,
            "branches": BRANCHES,
            "weekdays": WEEKDAYS,
            "history_fields": sorted(set(EDITABLE_FIELDS) | set(CLAY_FIELDS)),
            "objects": _workflow_objects(),
            # Campos de negocio para las condiciones `deal.*` («Algún negocio · …»). Aparte
            # de `objects`: no hay workflows de negocio.
            "deal_fields": _deal_condition_schema(cur),
            # jsonify ordena las claves alfabéticamente: el orden de los menús va aparte.
            "order": {
                "actions": list(ACTIONS), "triggers": list(TRIGGERS), "events": list(EVENTS),
                "schedules": list(SCHEDULES), "delays": list(DELAYS), "branches": list(BRANCHES),
            },
            # Fase de prueba: lo automático sólo toca dummies (ver constants.py).
            "automation_real_data": AUTOMATION_REAL_DATA,
        },
    }



# --------------------------------------------------------------------------- #
# Contactos
# --------------------------------------------------------------------------- #
_EMAIL_OK = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


def clean_contact_value(field: dict, v, strict: bool = True):
    """Valor tipado de una propiedad de contacto. Levanta ValueError si no sirve.
    `strict=False` (HubSpot, Calendly, Clay, prop_sync, workflows): en una propiedad de sistema
    pasada a desplegable (`loose_options`), un valor fuera de la lista se guarda igual."""
    from prospecting.rules import parse_datetime, parse_number  # evita import circular

    ty = field["type"]
    label = field["label"]
    if v is None or (isinstance(v, str) and not v.strip()) or (isinstance(v, list) and not v):
        return None
    if ty == "bool":
        if isinstance(v, bool):
            return v
        s = str(v).strip().lower()
        if s in ("true", "1", "sí", "si", "yes"):
            return True
        if s in ("false", "0", "no"):
            return False
        raise ValueError(f"{label}: tiene que ser sí o no.")
    if ty == "multi":
        vals = v if isinstance(v, list) else [x.strip() for x in str(v).split(",")]
        vals = [str(x) for x in vals if str(x).strip()]
        opts = field.get("options")
        if opts and any(x not in opts for x in vals):
            raise ValueError(f"{label}: hay un valor que no está en la lista.")
        return vals or None
    if ty == "number":
        n = parse_number(v)
        if n is None:
            raise ValueError(f"{label}: tiene que ser un número.")
        return int(n) if n == int(n) else n
    if ty == "date":
        d = _to_date(v)
        if d is None:
            raise ValueError(f"{label}: fecha inválida.")
        return d.isoformat()
    if ty == "datetime":
        dt = parse_datetime(v)
        if dt is None:
            raise ValueError(f"{label}: fecha y hora inválidas.")
        return dt.isoformat()
    s = str(v).strip()
    if ty in ("email", "owner", "user"):
        s = s.lower()
        if not _EMAIL_OK.match(s):
            raise ValueError(f"{label}: mail inválido.")
        return s
    if ty == "enum" and s not in (field.get("options") or []) and (strict or not field.get("loose_options")):
        raise ValueError(f"{label}: «{s}» no está en la lista.")
    return s


def _flatten_contact(row) -> dict:
    """Columnas + props en un solo dict (así lo leen la página y el motor)."""
    from prospecting.contact_fields import CONTACT_COLUMNS

    r = dict(row)
    props = r.pop("props", None) or {}
    # Internas del sync de HubSpot: ni la página ni el motor las leen como propiedades.
    r.pop("raw_payload", None)
    r.pop("hubspot_seen", None)
    out = {**props, **r}
    for k in CONTACT_COLUMNS:
        out.setdefault(k, None)
    out["name"] = " ".join(x for x in (r.get("first_name"), r.get("last_name")) if x) or (r.get("email") or "Sin nombre")
    return out


def contact_missing(contact: dict) -> list[str]:
    from prospecting.contact_fields import REQUIRED_ON_QUALIFIED

    return [k for k in REQUIRED_ON_QUALIFIED if contact.get(k) in (None, "", [])]


def recompute_contact_incomplete(cur, company_id: int | None, status: str | None = None) -> bool:
    """Empresa en Qualified / SQL sin ningún contacto con los obligatorios completos.
    `status`: el Prospecting Status si quien llama ya lo tiene (no hace falta releerlo).
    Sólo se leen los contactos cuando está en Qualified / SQL. Contacto sin empresa: nada."""
    if company_id is None:
        return False
    if status is None:
        cur.execute("SELECT prospecting_status FROM prospect_companies WHERE id = %s", (company_id,))
        r = cur.fetchone()
        if r is None:
            return False
        status = r["prospecting_status"]
    needs = status in (STATUS_QUALIFIED, STATUS_SQL)
    incomplete = needs and not any(not contact_missing(c) for c in company_contacts(cur, company_id))
    cur.execute("UPDATE prospect_companies SET contact_incomplete = %s WHERE id = %s", (incomplete, company_id))
    return incomplete


def company_contacts(cur, company_id: int) -> list[dict]:
    cur.execute(
        "SELECT * FROM prospect_contacts WHERE company_id = %s ORDER BY is_primary DESC, created_at, id",
        (company_id,),
    )
    return [_flatten_contact(r) for r in cur.fetchall()]


class DuplicateEmail(ValueError):
    """Ese mail ya es de otro contacto del Hub (dummies incluidos)."""


def _check_duplicate_email(cur, email: str | None, exclude_id: int | None = None) -> None:
    if not email:
        return
    cur.execute(
        """
        SELECT ct.id, COALESCE(c.name, 'sin empresa') AS company
          FROM prospect_contacts ct LEFT JOIN prospect_companies c ON c.id = ct.company_id
         WHERE LOWER(ct.email) = LOWER(%s) AND (%s::bigint IS NULL OR ct.id <> %s)
         LIMIT 1
        """,
        (email, exclude_id, exclude_id),
    )
    dup = cur.fetchone()
    if dup:
        raise DuplicateEmail(f"Ya existe un contacto con el mail {email} (en {dup['company']}).")


def _split_contact_data(data: dict, strict: bool = True) -> tuple[dict, dict]:
    """(columnas, props) ya validados. Ignora claves que no son del catálogo."""
    from prospecting.contact_fields import CONTACT_FIELDS_BY_KEY

    cols, props = {}, {}
    for k, v in (data or {}).items():
        f = CONTACT_FIELDS_BY_KEY.get(k)
        if not f:
            continue
        val = clean_contact_value(f, v, strict)
        (cols if f["storage"] == "col" else props)[k] = val
    return cols, props


def create_contact(cur, company_id: int | None, data: dict, actor: str | None, source: str = "user",
                   is_dummy: bool = False) -> dict:
    """`company_id` None = contacto sin empresa (como en HubSpot): no es principal de nada y
    `is_dummy` lo dice quien llama (con empresa, lo hereda de ella)."""
    if company_id is not None:
        cur.execute("SELECT id, is_dummy FROM prospect_companies WHERE id = %s", (company_id,))
        comp = cur.fetchone()
        if comp is None:
            raise LookupError("company")
    else:
        comp = {"is_dummy": bool(is_dummy)}
    cols, props = _split_contact_data(data, strict=(source == "user"))
    _check_duplicate_email(cur, cols.get("email"))
    first = False
    if company_id is not None:
        cur.execute("SELECT COUNT(*) AS n FROM prospect_contacts WHERE company_id = %s", (company_id,))
        first = cur.fetchone()["n"] == 0
    names = list(cols)
    cur.execute(
        f"""
        INSERT INTO prospect_contacts (company_id, is_dummy, is_primary, props, created_by
                                       {''.join(', ' + c for c in names)})
        VALUES (%s, %s, %s, %s, %s {''.join(', %s' for _ in names)})
        RETURNING *
        """,
        [company_id, comp["is_dummy"], company_id is not None and (bool(data.get("is_primary")) or first),
         Json({k: v for k, v in props.items() if v is not None}), actor] + [cols[c] for c in names],
    )
    row = _flatten_contact(cur.fetchone())
    log_event(cur, company_id, source, actor, None, None, "contact_created", contact_id=row["id"])
    changes = [{"field": k, "old": None, "new": v} for k, v in {**cols, **props}.items() if v is not None]
    for ch in changes:
        log_event(cur, company_id, source, actor, ch["field"], None, ch["new"], contact_id=row["id"])
    recompute_contact_incomplete(cur, company_id)
    return {**row, "_changes": changes}


def update_contact(cur, contact_id: int, patch: dict, actor: str | None, source: str = "user") -> dict | None:
    cur.execute("SELECT * FROM prospect_contacts WHERE id = %s FOR UPDATE", (contact_id,))
    raw = cur.fetchone()
    if raw is None:
        return None
    before = _flatten_contact(raw)
    cols, props = _split_contact_data(patch, strict=(source == "user"))
    if "email" in cols:
        _check_duplicate_email(cur, cols["email"], exclude_id=contact_id)
    changes = []
    for k, v in {**cols, **props}.items():
        if before.get(k) != v:
            changes.append({"field": k, "old": before.get(k), "new": v})
    if "is_primary" in patch and raw["company_id"] is not None and bool(patch["is_primary"]) != raw["is_primary"]:
        if patch["is_primary"]:
            cur.execute("UPDATE prospect_contacts SET is_primary = FALSE WHERE company_id = %s", (raw["company_id"],))
        cur.execute("UPDATE prospect_contacts SET is_primary = %s WHERE id = %s", (bool(patch["is_primary"]), contact_id))
    if changes:
        new_props = dict(raw["props"] or {})
        for k, v in props.items():
            if v is None:
                new_props.pop(k, None)
            else:
                new_props[k] = v
        sets = [f"{c} = %s" for c in cols] + ["props = %s", "updated_at = NOW()"]
        cur.execute(
            f"UPDATE prospect_contacts SET {', '.join(sets)} WHERE id = %s",
            [cols[c] for c in cols] + [Json(new_props), contact_id],
        )
        for ch in changes:
            log_event(cur, raw["company_id"], source, actor, ch["field"], ch["old"], ch["new"], contact_id=contact_id)
        recompute_contact_incomplete(cur, raw["company_id"])
        from prospecting import prop_sync  # lazy: prop_sync importa store
        prop_sync.propagate(cur, "contact", contact_id, changes, actor, source)
    cur.execute("SELECT * FROM prospect_contacts WHERE id = %s", (contact_id,))
    return {**_flatten_contact(cur.fetchone()), "_changes": changes}


def delete_contact(cur, contact_id: int, actor: str | None) -> bool:
    return delete_contacts(cur, [contact_id], actor)["deleted"] == 1


# --------------------------------------------------------------------------- #
# Eliminar (Acciones → Eliminar). Lo borrado queda en prospect_deleted_records:
# es el registro y además la lista que frena a Clay / HubSpot de recrearlo.
# --------------------------------------------------------------------------- #
def _close_open_enrollments(cur, col: str, ids: list[int], why: str) -> None:
    cur.execute(
        f"""
        UPDATE prospect_wf_enrollments
           SET status = 'unenrolled', finished_at = NOW(), wake_at = NULL, wait_deadline = NULL, last_error = %s
         WHERE {col} = ANY(%s) AND status IN ('active', 'waiting')
        """,
        (why, ids),
    )


def _forget_matches(cur, obj: str, ids: list[int]) -> None:
    """La memoria «ya cumplía» de los workflows de ese objeto (record_id no tiene FK)."""
    cur.execute(
        """
        DELETE FROM prospect_wf_match m USING prospect_workflows w
         WHERE w.id = m.workflow_id AND COALESCE(w.object, 'company') = %s AND m.record_id = ANY(%s)
        """,
        (obj, ids),
    )


def delete_contacts(cur, ids: list[int], actor: str | None) -> dict:
    """Borra contactos. Su historial queda (prospect_company_events no tiene FK al
    contacto) con un evento `contact_deleted:<nombre>`; sus inscripciones abiertas se
    cierran; el id de HubSpot queda bloqueado para que el sync no lo recree."""
    ids = sorted({int(i) for i in ids})
    if not ids:
        return {"deleted": 0}
    cur.execute(
        "DELETE FROM prospect_contacts WHERE id = ANY(%s) "
        "RETURNING id, company_id, first_name, last_name, email, hubspot_contact_id",
        (ids,),
    )
    rows = [dict(r) for r in cur.fetchall()]
    if not rows:
        return {"deleted": 0}
    gone = [r["id"] for r in rows]
    _close_open_enrollments(cur, "contact_id", gone, "El contacto se eliminó.")
    _forget_matches(cur, "contact", gone)
    companies = set()
    for r in rows:
        name = " ".join(x for x in (r["first_name"], r["last_name"]) if x) or r["email"] or f"#{r['id']}"
        cur.execute(
            """
            INSERT INTO prospect_deleted_records (object, record_id, name, hubspot_id, email, deleted_by)
            VALUES ('contact', %s, %s, %s, %s, %s)
            """,
            (r["id"], name, r["hubspot_contact_id"], (r["email"] or "").lower() or None, actor),
        )
        log_event(cur, r["company_id"], "user", actor, None, None, f"contact_deleted:{name}", contact_id=r["id"])
        if r["company_id"] is not None:
            companies.add(r["company_id"])
    for cid in companies:
        recompute_contact_incomplete(cur, cid)
    return {"deleted": len(rows)}


def delete_companies(cur, ids: list[int], actor: str | None) -> dict:
    """Borra empresas. Como en HubSpot, sus contactos NO se borran: quedan sin empresa,
    con su historial y sus inscripciones (las FK de company_id son ON DELETE CASCADE:
    hay que soltarlos antes). Los negocios quedan sin empresa (FK SET NULL)."""
    ids = sorted({int(i) for i in ids})
    if not ids:
        return {"deleted": 0, "contacts_unlinked": 0}
    cur.execute(
        "SELECT id, name, hubspot_company_id, clay_record_id, domain FROM prospect_companies WHERE id = ANY(%s)",
        (ids,),
    )
    comps = [dict(r) for r in cur.fetchall()]
    if not comps:
        return {"deleted": 0, "contacts_unlinked": 0}
    ids = [c["id"] for c in comps]
    names = {c["id"]: c["name"] for c in comps}
    cur.execute("SELECT id, company_id FROM prospect_contacts WHERE company_id = ANY(%s) FOR UPDATE", (ids,))
    was = {r["id"]: r["company_id"] for r in cur.fetchall()}
    unlinked = sorted(was)
    if unlinked:
        cur.execute(
            "UPDATE prospect_contacts SET company_id = NULL, is_primary = FALSE, updated_at = NOW() WHERE id = ANY(%s)",
            (unlinked,),
        )
        # Historial e inscripciones del contacto sobreviven a la empresa.
        cur.execute(
            "UPDATE prospect_company_events SET company_id = NULL WHERE company_id = ANY(%s) AND contact_id IS NOT NULL",
            (ids,),
        )
        cur.execute(
            "UPDATE prospect_wf_enrollments SET company_id = NULL WHERE company_id = ANY(%s) AND contact_id IS NOT NULL",
            (ids,),
        )
        for ctid in unlinked:
            log_event(cur, None, "user", actor, "company", names.get(was.get(ctid)) or "(empresa eliminada)", None,
                      contact_id=ctid)
    _forget_matches(cur, "company", ids)
    for c in comps:
        cur.execute(
            """
            INSERT INTO prospect_deleted_records (object, record_id, name, hubspot_id, clay_record_id, domain, deleted_by)
            VALUES ('company', %s, %s, %s, %s, %s, %s)
            """,
            (c["id"], c["name"], c["hubspot_company_id"], c["clay_record_id"], c["domain"], actor),
        )
    cur.execute("DELETE FROM prospect_companies WHERE id = ANY(%s)", (ids,))
    return {"deleted": len(comps), "contacts_unlinked": len(unlinked)}


def is_deleted(cur, obj: str, hubspot_id=None, clay_record_id=None, domain=None) -> bool:
    """¿Alguien lo eliminó en el Hub? Lo preguntan Clay y el sync de HubSpot antes de CREAR
    (Calendly no: una persona que vuelve a agendar es un lead nuevo)."""
    conds, params = [], [obj]
    if hubspot_id:
        conds.append("hubspot_id = %s")
        params.append(str(hubspot_id))
    if clay_record_id:
        conds.append("clay_record_id = %s")
        params.append(str(clay_record_id))
    if domain:
        conds.append("domain = %s")
        params.append(domain)
    if not conds:
        return False
    cur.execute(f"SELECT 1 FROM prospect_deleted_records WHERE object = %s AND ({' OR '.join(conds)}) LIMIT 1", params)
    return cur.fetchone() is not None


def deleted_hubspot_ids(cur, obj: str, hs_ids: list) -> set:
    if not hs_ids:
        return set()
    cur.execute("SELECT hubspot_id FROM prospect_deleted_records WHERE object = %s AND hubspot_id = ANY(%s)",
                (obj, [str(x) for x in hs_ids]))
    return {r["hubspot_id"] for r in cur.fetchall()}


def list_deleted(cur, limit: int = 500) -> list[dict]:
    cur.execute(
        "SELECT id, object, record_id, name, hubspot_id, clay_record_id, domain, email, deleted_by, deleted_at, "
        "merged_into "
        # Las empresas fusionadas no van: no están borradas, y son cientos (company_merge.py).
        "FROM prospect_deleted_records WHERE NOT (object = 'company' AND merged_into IS NOT NULL) ORDER BY deleted_at DESC, id DESC LIMIT %s",
        (limit,),
    )
    return [dict(r) for r in cur.fetchall()]


# --------------------------------------------------------------------------- #
# Fusionar contactos (2026-11-27). Lo decide una persona desde el panel del contacto: elige cuál
# queda y, en los conflictos, qué valor gana. Nunca automático por nombre.
# --------------------------------------------------------------------------- #
# No se comparan como propiedades: el email lo maneja la fusión (el del otro va a Other emails).
_MERGE_SKIP = {"email", "additional_emails"}


def _merge_empty(v) -> bool:
    return v is None or v == "" or v == []


def _merge_same(a, b) -> bool:
    from prospecting.prop_sync import _same
    return _same(a, b)


def _email_domain(email) -> str:
    return (email or "").strip().lower().rpartition("@")[2]


def _merge_score(c: dict) -> tuple:
    """Cuál conviene que quede: mail con dominio de empresa > más datos > el más viejo."""
    from prospecting.contact_fields import CONTACT_FIELDS
    from prospecting.inbound import FREE_EMAIL_DOMAINS

    dom = _email_domain(c.get("email"))
    corporate = 1 if dom and dom not in FREE_EMAIL_DOMAINS else 0
    filled = sum(1 for f in CONTACT_FIELDS if not _merge_empty(c.get(f["key"])))
    created = c.get("created_at")
    return (corporate, filled, -(created.timestamp() if hasattr(created, "timestamp") else 0))


def _contact_for_merge(cur, contact_id: int, lock: bool = False) -> dict | None:
    cur.execute(
        "SELECT ct.*, c.name AS company_name FROM prospect_contacts ct "
        "LEFT JOIN prospect_companies c ON c.id = ct.company_id WHERE ct.id = %s" + (" FOR UPDATE OF ct" if lock else ""),
        (contact_id,),
    )
    r = cur.fetchone()
    if r is None:
        return None
    out = _flatten_contact(r)
    cur.execute("SELECT COUNT(*) AS n FROM prospect_deal_contacts WHERE contact_id = %s", (contact_id,))
    out["deal_count"] = cur.fetchone()["n"]
    return out


def merge_candidates(cur, contact_id: int, q: str = "", limit: int = 12) -> list[dict]:
    """Posibles duplicados: mismo nombre (primero los de la misma empresa); con `q`, búsqueda
    por nombre / mail. Mismo mundo dummy o real."""
    cur.execute("SELECT * FROM prospect_contacts WHERE id = %s", (contact_id,))
    me = cur.fetchone()
    if me is None:
        raise LookupError("contact")
    q = (q or "").strip()
    if q:
        cond = ("(ct.email ILIKE %s OR CONCAT_WS(' ', ct.first_name, ct.last_name) ILIKE %s "
                "OR ct.props->>'additional_emails' ILIKE %s)")
        params = [f"%{q}%"] * 3
    else:
        if not (me["first_name"] or me["last_name"]):
            return []
        cond = ("LOWER(TRIM(COALESCE(ct.first_name, ''))) = LOWER(TRIM(COALESCE(%s, ''))) "
                "AND LOWER(TRIM(COALESCE(ct.last_name, ''))) = LOWER(TRIM(COALESCE(%s, '')))")
        params = [me["first_name"], me["last_name"]]
    cur.execute(
        f"""
        SELECT ct.id, ct.first_name, ct.last_name, ct.email, ct.company_id, c.name AS company_name,
               ct.hubspot_contact_id, ct.created_at,
               (SELECT COUNT(*) FROM prospect_deal_contacts x WHERE x.contact_id = ct.id) AS deal_count
          FROM prospect_contacts ct LEFT JOIN prospect_companies c ON c.id = ct.company_id
         WHERE ct.id <> %s AND ct.is_dummy = %s AND {cond}
         ORDER BY (ct.company_id IS NOT DISTINCT FROM %s) DESC, ct.created_at
         LIMIT %s
        """,
        [contact_id, bool(me["is_dummy"])] + params + [me["company_id"], limit],
    )
    out = []
    for r in cur.fetchall():
        r = dict(r)
        r["name"] = " ".join(x for x in (r["first_name"], r["last_name"]) if x) or r["email"] or f"#{r['id']}"
        r["same_company"] = r["company_id"] is not None and r["company_id"] == me["company_id"]
        out.append(r)
    return out


def merge_preview(cur, a_id: int, b_id: int) -> dict:
    """Los dos contactos, cuál se sugiere que quede y las propiedades donde difieren (la página
    arma «se pasan solos» y «conflictos» según cuál quede)."""
    from prospecting.contact_fields import CONTACT_FIELDS

    if a_id == b_id:
        raise ValueError("Elegí otro contacto.")
    a, b = _contact_for_merge(cur, a_id), _contact_for_merge(cur, b_id)
    if a is None or b is None:
        raise LookupError("contact")
    if bool(a.get("is_dummy")) != bool(b.get("is_dummy")):
        raise ValueError("Un contacto de prueba no se fusiona con uno real.")
    rows = []
    for f in CONTACT_FIELDS:
        k = f["key"]
        if k in _MERGE_SKIP:
            continue
        va, vb = a.get(k), b.get(k)
        if _merge_empty(va) and _merge_empty(vb) or _merge_same(va, vb):
            continue
        rows.append({"key": k, "label": f["label"], "type": f["type"], "a": va, "b": vb})

    def card(c):
        return {"id": c["id"], "name": c["name"], "email": c.get("email"), "additional_emails": c.get("additional_emails"),
                "company_id": c.get("company_id"), "company_name": c.get("company_name"),
                "hubspot_contact_id": c.get("hubspot_contact_id"), "deal_count": c.get("deal_count"),
                "created_at": c.get("created_at"), "is_primary": c.get("is_primary")}

    keep = a if _merge_score(a) >= _merge_score(b) else b
    return {"a": card(a), "b": card(b), "suggested_keep": keep["id"], "fields": rows}


def duplicate_groups(cur, limit: int = 300) -> list[dict]:
    """Todos los posibles duplicados (2026-11-27, la lista general de Contactos → Duplicados).

    Par = mismo nombre y apellido (sin mayúsculas ni espacios de más) y además: misma empresa, o
    uno sin empresa, o el mismo dominio de mail de empresa. Nombres distintos en empresas
    distintas son otras personas. Los pares descartados («No son duplicados») no vuelven. Los
    pares se juntan en grupos (3 «John Doe» = un grupo). Sin dummies."""
    from prospecting.inbound import FREE_EMAIL_DOMAINS

    cur.execute(
        """
        WITH k AS (
            SELECT id, company_id, split_part(LOWER(COALESCE(email, '')), '@', 2) AS dom,
                   LOWER(REGEXP_REPLACE(TRIM(CONCAT_WS(' ', first_name, last_name)), '\\s+', ' ', 'g')) AS nm
              FROM prospect_contacts
             WHERE NOT is_dummy AND NULLIF(TRIM(first_name), '') IS NOT NULL AND NULLIF(TRIM(last_name), '') IS NOT NULL
        )
        SELECT a.id AS a_id, b.id AS b_id, a.dom AS a_dom, b.dom AS b_dom,
               (a.company_id IS NOT NULL AND a.company_id = b.company_id) AS same_co,
               (a.company_id IS NULL OR b.company_id IS NULL) AS one_orphan
          FROM k a JOIN k b ON a.nm = b.nm AND a.id < b.id
         WHERE NOT EXISTS (SELECT 1 FROM prospect_contact_not_dup x WHERE x.a_id = a.id AND x.b_id = b.id)
        """
    )
    parent = {}

    def find(x):
        while parent.setdefault(x, x) != x:
            parent[x] = parent[parent[x]]
            x = parent[x]
        return x

    for r in cur.fetchall():
        same_dom = r["a_dom"] and r["a_dom"] == r["b_dom"] and r["a_dom"] not in FREE_EMAIL_DOMAINS
        if r["same_co"] or r["one_orphan"] or same_dom:
            parent[find(r["a_id"])] = find(r["b_id"])
    groups = {}
    for x in list(parent):
        groups.setdefault(find(x), []).append(x)
    groups = [g for g in groups.values() if len(g) > 1]
    if not groups:
        return []
    ids = [i for g in groups for i in g]
    cur.execute(
        """
        SELECT ct.*, c.name AS company_name,
               (SELECT COUNT(*) FROM prospect_deal_contacts x WHERE x.contact_id = ct.id) AS deal_count
          FROM prospect_contacts ct LEFT JOIN prospect_companies c ON c.id = ct.company_id
         WHERE ct.id = ANY(%s)
        """,
        (ids,),
    )
    rows = {}
    for r in cur.fetchall():
        f = _flatten_contact(r)
        f["deal_count"] = r["deal_count"]
        rows[r["id"]] = f
    out = []
    for g in groups:
        cs = sorted((rows[i] for i in g if i in rows), key=_merge_score, reverse=True)
        if len(cs) < 2:
            continue
        out.append({
            "suggested_keep": cs[0]["id"],
            "with_deals": sum(1 for c in cs if c["deal_count"]),
            "contacts": [{"id": c["id"], "name": c["name"], "email": c.get("email"),
                          "company_id": c.get("company_id"), "company_name": c.get("company_name"),
                          "deal_count": c["deal_count"], "hubspot_contact_id": c.get("hubspot_contact_id"),
                          "created_at": c.get("created_at")} for c in cs],
        })
    # Primero los que tienen negocios (los que más molestan), después por nombre.
    out.sort(key=lambda g: (-g["with_deals"], g["contacts"][0]["name"].lower()))
    return out[:limit]


def dismiss_duplicates(cur, ids: list, actor: str | None) -> int:
    """«No son duplicados»: guarda todos los pares del grupo."""
    ids = sorted({int(i) for i in ids or [] if str(i).strip()})
    n = 0
    for i, a in enumerate(ids):
        for b in ids[i + 1:]:
            cur.execute("INSERT INTO prospect_contact_not_dup (a_id, b_id, dismissed_by) VALUES (%s, %s, %s) "
                        "ON CONFLICT DO NOTHING", (a, b, actor))
            n += cur.rowcount
    return n


def _join_emails(*parts) -> list[str]:
    out = []
    for p in parts:
        for e in str(p or "").replace(";", ",").split(","):
            e = e.strip().lower()
            if e and e not in out:
                out.append(e)
    return out


def merge_contacts(cur, keep_id: int, drop_id: int, choices: dict | None, actor: str | None) -> dict:
    """Fusiona `drop_id` en `keep_id` sin disparar workflows (pedido de la owner, 2026-12-10):
    ni «cuando cambia una propiedad» ni inscripciones por filtro, ahora ni en el cron. Lo que la
    fusión hace cumplir queda como «ya cumplía» (engine.absorb_new_matches). Las inscripciones
    que ya existían se mueven al que queda y siguen su curso."""
    from prospecting import engine

    keep_id, drop_id = int(keep_id), int(drop_id)
    cur.execute("SELECT id, company_id FROM prospect_contacts WHERE id = ANY(%s)", ([keep_id, drop_id],))
    companies = {r["company_id"] for r in cur.fetchall()} - {None}
    contacts = [keep_id, drop_id]
    now = engine.utcnow()
    before = engine.filter_snapshot(cur, companies, contacts, now)
    with engine.silenced():
        res = _merge_contacts(cur, keep_id, drop_id, choices, actor)
    cur.execute("SELECT company_id FROM prospect_contacts WHERE id = %s", (keep_id,))
    row = cur.fetchone()
    if row and row["company_id"] is not None:
        companies.add(row["company_id"])
    res["workflow_matches_absorbed"] = engine.absorb_new_matches(cur, before, companies, [keep_id], now)
    return res


def _merge_contacts(cur, keep_id: int, drop_id: int, choices: dict | None, actor: str | None) -> dict:
    """Fusiona `drop_id` en `keep_id` y borra `drop_id` (sin silenciar: usar merge_contacts).

    `choices`: {propiedad: "other"} para los conflictos donde gana el valor del que se va
    (también "email": "other" = el mail del otro pasa a ser el principal). Lo que el que queda
    tiene vacío y el otro no, se pasa solo. Se mueven negocios, historial, inscripciones a
    workflows, memoria de workflows y la bandeja de inbound."""
    from prospecting.contact_fields import CONTACT_FIELDS

    keep_id, drop_id = int(keep_id), int(drop_id)
    if keep_id == drop_id:
        raise ValueError("Elegí otro contacto.")
    choices = choices or {}
    # Orden fijo de locks: el id menor primero (dos fusiones cruzadas no se trancan).
    first, second = sorted((keep_id, drop_id))
    _contact_for_merge(cur, first, lock=True)
    _contact_for_merge(cur, second, lock=True)
    keep, drop = _contact_for_merge(cur, keep_id), _contact_for_merge(cur, drop_id)
    if keep is None or drop is None:
        raise LookupError("contact")
    if bool(keep.get("is_dummy")) != bool(drop.get("is_dummy")):
        raise ValueError("Un contacto de prueba no se fusiona con uno real.")

    # 1. Qué se le escribe al que queda.
    patch = {}
    for f in CONTACT_FIELDS:
        k = f["key"]
        if k in _MERGE_SKIP:
            continue
        kv, dv = keep.get(k), drop.get(k)
        if _merge_empty(dv) or _merge_same(kv, dv):
            continue
        if _merge_empty(kv) or choices.get(k) == "other":
            patch[k] = dv
    main_email = keep.get("email")
    if choices.get("email") == "other" and drop.get("email"):
        main_email = drop["email"]
        patch["email"] = drop["email"]
    others = [e for e in _join_emails(keep.get("email"), keep.get("additional_emails"), drop.get("email"),
                                      drop.get("additional_emails")) if e != (main_email or "").strip().lower()]
    if others != _join_emails(keep.get("additional_emails")):
        patch["additional_emails"] = ", ".join(others) or None

    # 2. Todo lo que apunta al que se va pasa al que queda.
    cur.execute("INSERT INTO prospect_deal_contacts (deal_id, contact_id) "
                "SELECT deal_id, %s FROM prospect_deal_contacts WHERE contact_id = %s ON CONFLICT DO NOTHING",
                (keep_id, drop_id))
    cur.execute("SELECT deal_id FROM prospect_deal_contacts WHERE contact_id = %s", (drop_id,))
    deal_ids = [r["deal_id"] for r in cur.fetchall()]
    cur.execute("DELETE FROM prospect_deal_contacts WHERE contact_id = %s", (drop_id,))
    cur.execute("UPDATE prospect_company_events SET contact_id = %s WHERE contact_id = %s", (keep_id, drop_id))
    # Inscripciones: si los dos están adentro del mismo workflow, la del que se va se cierra.
    cur.execute(
        """
        UPDATE prospect_wf_enrollments e
           SET status = 'unenrolled', finished_at = NOW(), wake_at = NULL, wait_deadline = NULL,
               last_error = 'Contacto fusionado: sigue la inscripción del que quedó.'
         WHERE e.contact_id = %s AND e.status IN ('active', 'waiting')
           AND EXISTS (SELECT 1 FROM prospect_wf_enrollments k WHERE k.contact_id = %s
                        AND k.workflow_id = e.workflow_id AND k.status IN ('active', 'waiting'))
        """,
        (drop_id, keep_id),
    )
    cur.execute("UPDATE prospect_wf_enrollments SET contact_id = %s, company_id = COALESCE(company_id, %s) "
                "WHERE contact_id = %s", (keep_id, keep.get("company_id"), drop_id))
    # Memoria «ya cumplía» de los workflows de contactos (record_id = id del contacto).
    cur.execute(
        """
        DELETE FROM prospect_wf_match m USING prospect_workflows w
         WHERE w.id = m.workflow_id AND COALESCE(w.object, 'company') = 'contact' AND m.record_id = %s
           AND EXISTS (SELECT 1 FROM prospect_wf_match k WHERE k.workflow_id = m.workflow_id AND k.record_id = %s)
        """,
        (drop_id, keep_id),
    )
    cur.execute(
        """
        UPDATE prospect_wf_match m SET record_id = %s FROM prospect_workflows w
         WHERE w.id = m.workflow_id AND COALESCE(w.object, 'company') = 'contact' AND m.record_id = %s
        """,
        (keep_id, drop_id),
    )
    cur.execute("UPDATE prospect_inbound_contacts SET contact_id = %s WHERE contact_id = %s", (keep_id, drop_id))

    # 3. Se borra el que se va (después de mover todo; antes del patch, así su mail queda libre).
    cur.execute("DELETE FROM prospect_contacts WHERE id = %s", (drop_id,))
    hs_moved = False
    if drop.get("hubspot_contact_id"):
        if not keep.get("hubspot_contact_id"):
            cur.execute("UPDATE prospect_contacts SET hubspot_contact_id = %s WHERE id = %s",
                        (drop["hubspot_contact_id"], keep_id))
            hs_moved = True
        else:
            # Bloqueado: el sync de HubSpot no lo recrea; el de negocios lo traduce a `keep`.
            cur.execute(
                """
                INSERT INTO prospect_deleted_records (object, record_id, name, hubspot_id, email, deleted_by, merged_into)
                VALUES ('contact', %s, %s, %s, %s, %s, %s)
                """,
                (drop_id, f"{drop['name']} (fusionado en {keep['name']})", drop["hubspot_contact_id"],
                 (drop.get("email") or "").lower() or None, actor, keep_id),
            )
    log_event(cur, keep.get("company_id") or drop.get("company_id"), "merge", actor, None, None,
              f"contact_merged:{drop['name']} ({drop.get('email') or '#' + str(drop_id)})", contact_id=keep_id)

    # 4. Empresa y primario.
    if keep.get("company_id") is None and drop.get("company_id") is not None:
        set_contact_company(cur, keep_id, drop["company_id"], actor, source="merge")
    if drop.get("is_primary") and drop.get("company_id") is not None:
        cur.execute("SELECT company_id FROM prospect_contacts WHERE id = %s", (keep_id,))
        if cur.fetchone()["company_id"] == drop["company_id"]:
            cur.execute("UPDATE prospect_contacts SET is_primary = (id = %s) WHERE company_id = %s",
                        (keep_id, drop["company_id"]))

    # 5. Los valores (historial + prop_sync + workflows, como cualquier edición).
    res = update_contact(cur, keep_id, patch, actor, source="merge") if patch else None
    from prospecting import prop_sync
    cur.execute("SELECT deal_id FROM prospect_deal_contacts WHERE contact_id = %s", (keep_id,))
    for r in cur.fetchall():
        prop_sync.summary_for_contacts(cur, r["deal_id"], actor)
    for cid in {keep.get("company_id"), drop.get("company_id")} - {None}:
        recompute_contact_incomplete(cur, cid)
    return {"kept": keep_id, "dropped": drop_id, "fields": sorted(patch), "deals_moved": len(deal_ids),
            "hubspot_id_moved": hs_moved, "_changes": (res or {}).get("_changes") or []}


def allow_back(cur, deleted_id: int) -> bool:
    """Saca un registro de la lista de bloqueo: vuelve con el próximo envío de Clay / HubSpot."""
    cur.execute("DELETE FROM prospect_deleted_records WHERE id = %s", (deleted_id,))
    return cur.rowcount == 1


def set_contact_company(cur, contact_id: int, company_id: int | None, actor: str | None,
                        source: str = "user") -> dict | None:
    """Asigna, cambia o quita la empresa de un contacto. Deja el cambio en el historial
    (en la actividad de las dos empresas) y recalcula «Completá el contacto» de ambas.
    Devuelve {"old", "new", "changed"} o None si el contacto no existe."""
    cur.execute("SELECT id, company_id, is_dummy, is_primary FROM prospect_contacts WHERE id = %s FOR UPDATE",
                (contact_id,))
    ct = cur.fetchone()
    if ct is None:
        return None
    old = ct["company_id"]
    if company_id is not None:
        cur.execute("SELECT id, name, is_dummy FROM prospect_companies WHERE id = %s", (company_id,))
        comp = cur.fetchone()
        if comp is None:
            raise LookupError("company")
        if bool(comp["is_dummy"]) != bool(ct["is_dummy"]):
            raise ValueError("Un contacto de prueba sólo se asocia a una empresa de prueba (y al revés).")
    if old == company_id:
        return {"old": old, "new": company_id, "changed": False}
    first = False
    if company_id is not None:
        cur.execute("SELECT COUNT(*) AS n FROM prospect_contacts WHERE company_id = %s", (company_id,))
        first = cur.fetchone()["n"] == 0
    cur.execute(
        "UPDATE prospect_contacts SET company_id = %s, is_primary = %s, updated_at = NOW() WHERE id = %s",
        (company_id, first, contact_id),
    )
    # Sus inscripciones abiertas siguen al contacto (para el alcance por empresa del motor).
    cur.execute(
        "UPDATE prospect_wf_enrollments SET company_id = %s WHERE contact_id = %s AND status IN ('active', 'waiting')",
        (company_id, contact_id),
    )

    def _name(cid):
        if cid is None:
            return None
        cur.execute("SELECT name FROM prospect_companies WHERE id = %s", (cid,))
        r = cur.fetchone()
        return r["name"] if r else f"#{cid}"

    old_name, new_name = _name(old), _name(company_id)
    # Una fila por empresa real (con «sin empresa» de un lado, una sola: si no, el historial
    # del contacto mostraba el cambio dos veces).
    for cid in ({old, company_id} - {None}) or {None}:
        log_event(cur, cid, source, actor, "company", old_name, new_name, contact_id=contact_id)
    recompute_contact_incomplete(cur, old)
    recompute_contact_incomplete(cur, company_id)
    if company_id is not None:
        # Sus negocios sin empresa pasan a la suya si es la única (deals.adopt_contact_company).
        from prospecting import deals as deals_store
        cur.execute("SELECT deal_id FROM prospect_deal_contacts WHERE contact_id = %s", (contact_id,))
        deals_store.adopt_contact_company(cur, [r["deal_id"] for r in cur.fetchall()], actor)
    return {"old": old, "new": company_id, "changed": True}


def email_domain(email: str | None) -> str | None:
    from prospecting.inbound import FREE_EMAIL_DOMAINS

    if not email or "@" not in email:
        return None
    d = email.rsplit("@", 1)[1].strip().lower()
    return d if d and d not in FREE_EMAIL_DOMAINS else None


def attach_contacts_for_company(cur, company_id: int, actor: str | None = None,
                                source: str = "auto") -> list[int]:
    """Llegó (o se completó) una empresa: los contactos SIN empresa cuyo mail es de su
    dominio se le asocian solos. Sólo si ese dominio es de UNA sola empresa."""
    cur.execute("SELECT domain, is_dummy FROM prospect_companies WHERE id = %s", (company_id,))
    comp = cur.fetchone()
    if comp is None or not comp["domain"]:
        return []
    from prospecting.inbound import FREE_EMAIL_DOMAINS
    if comp["domain"] in FREE_EMAIL_DOMAINS:
        return []
    cur.execute(
        "SELECT COUNT(*) AS n FROM prospect_companies WHERE domain = %s AND is_dummy = %s",
        (comp["domain"], comp["is_dummy"]),
    )
    if cur.fetchone()["n"] != 1:
        return []
    cur.execute(
        """
        SELECT id FROM prospect_contacts
         WHERE company_id IS NULL AND split_part(LOWER(email), '@', 2) = %s AND is_dummy = %s
         ORDER BY id
        """,
        (comp["domain"], comp["is_dummy"]),
    )
    ids = [r["id"] for r in cur.fetchall()]
    for cid in ids:
        set_contact_company(cur, cid, company_id, actor, source=source)
    return ids


def get_contact(cur, contact_id: int) -> dict | None:
    cur.execute(
        """
        SELECT ct.*, c.name AS company_name, c.prospecting_status AS company_status
          FROM prospect_contacts ct LEFT JOIN prospect_companies c ON c.id = ct.company_id
         WHERE ct.id = %s
        """,
        (contact_id,),
    )
    raw = cur.fetchone()
    if raw is None:
        return None
    out = _flatten_contact(raw)
    out["missing_required"] = contact_missing(out)
    cur.execute(
        """
        SELECT actor, source, field, old_value, new_value, at FROM prospect_company_events
         WHERE contact_id = %s ORDER BY at DESC, id DESC LIMIT 200
        """,
        (contact_id,),
    )
    out["events"] = [dict(r) for r in cur.fetchall()]
    from prospecting import deals
    out["deals"] = deals.contact_deals(cur, contact_id)
    out["sql_dates"] = deals.contact_sql_dates(cur, contact_id)
    return out


def _contact_where(f: dict) -> tuple[str, list]:
    """WHERE de la pestaña Contacts (sobre `ct` LEFT JOIN `c`: hay contactos sin empresa).
    Lo usan la lista y la edición masiva."""
    where, params = [], []
    dummy = f.get("dummy") or "exclude"
    if dummy == "only":
        where.append("ct.is_dummy")
    elif dummy != "include":
        where.append("NOT ct.is_dummy")
    if f.get("lead_life"):
        where.append("ct.lead_life = %s")
        params.append(f["lead_life"])
    if f.get("owner") == "__none__":
        where.append("NULLIF(ct.owner_email, '') IS NULL")
    elif f.get("owner"):
        where.append("ct.owner_email = %s")
        params.append(f["owner"].lower())
    if isinstance(f.get("ids"), list):  # vista segmento
        where.append("ct.id = ANY(%s)")
        params.append(f["ids"])
    if f.get("company") == "none":  # «Sin empresa»
        where.append("ct.company_id IS NULL")
    elif f.get("company") == "any":
        where.append("ct.company_id IS NOT NULL")
    if f.get("company_id"):
        where.append("ct.company_id = %s")
        params.append(_to_int(f["company_id"]))
    q = (f.get("q") or "").strip()
    if q:
        where.append("(ct.email ILIKE %s OR CONCAT_WS(' ', ct.first_name, ct.last_name) ILIKE %s OR c.name ILIKE %s "
                     "OR ct.props->>'additional_emails' ILIKE %s)")
        params += [f"%{q}%"] * 4
    # Filtros avanzados (vistas de contactos, 2026-11-06): el route ya los validó. El
    # compilador de los workflows escribe para `FROM prospect_contacts` sin alias, y acá
    # la tabla es `ct` con LEFT JOIN `c`: por eso va como subconsulta.
    advanced = f.get("advanced")
    if isinstance(advanced, dict) and advanced.get("groups"):
        from prospecting.engine import as_of_of
        from prospecting.rules import compile_conditions
        now = datetime.now().astimezone()
        adv_sql, adv_params = compile_conditions(advanced, as_of_of(now), now, "contact")
        where.append(f"ct.id IN (SELECT prospect_contacts.id FROM prospect_contacts WHERE {adv_sql})")
        params += adv_params
    return (("WHERE " + " AND ".join(where)) if where else ""), params


def contact_ids(cur, f: dict, sort=None) -> list[int]:
    """Todos los contactos que cumplen los filtros de la pestaña, sin paginar (con `sort`, en el
    orden de la tabla, como company_ids)."""
    where_sql, params = _contact_where(f)
    order = "ct.id" if sort is None else order_sql("contact", sort)
    cur.execute(f"SELECT ct.id FROM prospect_contacts ct LEFT JOIN prospect_companies c ON c.id = ct.company_id {where_sql} ORDER BY {order}", params)
    return [r["id"] for r in cur.fetchall()]


# Exportar a CSV: el catálogo de cada objeto + las calculadas que muestra la tabla.
_EXPORT_EXTRA = {
    "company": [{"key": "domain", "label": "Dominio", "type": "text"},
                {"key": "contacts_count", "label": "Contactos", "type": "number"},
                {"key": "id", "label": "Id (Hub)", "type": "number"}],
    # `company_name` ya es una propiedad del contacto (lo que dijo él): la del Hub va aparte.
    "contact": [{"key": "hub_company", "label": "Empresa (en el Hub)", "type": "text"},
                {"key": "created_at", "label": "Fecha de creación", "type": "date"},
                {"key": "id", "label": "Id (Hub)", "type": "number"}],
}


def export_fields(obj: str) -> list[dict]:
    from prospecting.contact_fields import CONTACT_FIELDS

    src = FIELDS if obj == "company" else CONTACT_FIELDS
    return [{"key": f["key"], "label": f["label"], "type": f["type"], "group": f.get("group")} for f in src
            if not f.get("hidden")] + _EXPORT_EXTRA[obj]


def export_rows(cur, obj: str, ids: list[int], sort=None) -> list[dict]:
    """Los registros a exportar, en el orden de la tabla."""
    if obj == "company":
        cur.execute(f"SELECT {LIST_COLUMNS} FROM prospect_companies WHERE id = ANY(%s) ORDER BY {order_sql('company', sort)}", (ids,))
        return [flatten_company(r) for r in cur.fetchall()]
    cur.execute(
        f"""
        SELECT ct.*, c.name AS hub_company FROM prospect_contacts ct
          LEFT JOIN prospect_companies c ON c.id = ct.company_id
         WHERE ct.id = ANY(%s) ORDER BY {order_sql('contact', sort)}
        """,
        (ids,),
    )
    return [_flatten_contact(r) for r in cur.fetchall()]


def list_contacts(cur, f: dict) -> dict:
    where_sql, params = _contact_where(f)
    page = max(1, _to_int(f.get("page")) or 1)
    size = min(200, max(10, _to_int(f.get("page_size")) or 25))
    base = f"FROM prospect_contacts ct LEFT JOIN prospect_companies c ON c.id = ct.company_id {where_sql}"
    cur.execute(f"SELECT COUNT(*) AS n {base}", params)
    total = cur.fetchone()["n"]
    cur.execute(
        f"""
        SELECT ct.*, c.name AS company_name, c.name AS hub_company, c.prospecting_status AS company_status,
               ct.props->>'company_name' AS contact_company_name {base}
         ORDER BY {order_sql('contact', f.get('sort'))} LIMIT %s OFFSET %s
        """,
        params + [size, (page - 1) * size],
    )
    # `company_name` acá es la empresa del Hub (lo leen workflows y fichas); la propiedad del
    # contacto con ese nombre viaja como `contact_company_name` para las columnas de las vistas.
    return {"total": total, "page": page, "page_size": size, "rows": [_flatten_contact(r) for r in cur.fetchall()]}


def remember_people(cur, people: dict, source: str) -> None:
    """{email: nombre} -> prospect_people. Un nombre vacío no pisa uno conocido."""
    for email, name in (people or {}).items():
        if not email:
            continue
        cur.execute(
            """
            INSERT INTO prospect_people (email, name, source) VALUES (%s, %s, %s)
            ON CONFLICT (email) DO UPDATE
               SET name = COALESCE(EXCLUDED.name, prospect_people.name), updated_at = NOW()
            """,
            (email.strip().lower(), name, source),
        )


def list_users(cur) -> list[dict]:
    """Usuarios activos del Hub (para propiedades tipo `user`, p. ej. Scheduled By)."""
    cur.execute(
        """
        SELECT LOWER(TRIM(u.email_vintti)) AS email, u.user_name AS name
          FROM users u LEFT JOIN admin_user_access aua ON aua.user_id = u.user_id
         WHERE COALESCE(aua.is_active, TRUE) AND NULLIF(TRIM(u.email_vintti), '') IS NOT NULL
         ORDER BY LOWER(u.user_name)
        """
    )
    return [dict(r) for r in cur.fetchall()]


_FIRST = ["Adam", "Laura", "Diego", "Sofía", "Mark", "Julia", "Tom", "Ana", "Kevin", "Emma", "Luis", "Grace"]
_LAST = ["Spence", "Miller", "García", "Brown", "Rossi", "Smith", "Kim", "López", "Walsh", "Nguyen"]


def seed_dummy_contacts(cur, company_ids: list[int], owners: list[str], today: date) -> int:
    """1 a 3 contactos dummy por empresa, con Lead Life variado y algunas reuniones,
    para probar los workflows de contacto (p. ej. el de Qualified)."""
    from prospecting.contact_fields import CONTACT_FIELDS_BY_KEY, LEAD_LIFE

    rnd = random.Random()
    owners = owners or sorted(ADMIN_EMAILS)
    n = 0
    for cid in company_ids:
        cur.execute("SELECT domain, name FROM prospect_companies WHERE id = %s", (cid,))
        comp = cur.fetchone()
        dom = (comp and comp["domain"]) or f"dummy{cid}.example.com"
        for i in range(rnd.randint(1, 3)):
            first, last = rnd.choice(_FIRST), rnd.choice(_LAST)
            lead_life = rnd.choice(LEAD_LIFE[:7])
            data = {
                "first_name": first,
                "last_name": last,
                "email": f"{first.lower()}.{last.lower()}.{cid}.{i}@{dom}".replace("í", "i").replace("ó", "o"),
                "position": rnd.choice(CONTACT_FIELDS_BY_KEY["position"]["options"][:10]),
                "lead_life": lead_life,
                "owner_email": rnd.choice(owners),
                "linkedin_url": f"https://www.linkedin.com/in/{first.lower()}-{last.lower()}-{cid}{i}",
                "origin": rnd.choice(CONTACT_FIELDS_BY_KEY["origin"]["options"][:6]),
                "total_calls": rnd.randint(0, 8),
                "first_intro_call_completed": rnd.random() < 0.4,
            }
            if lead_life in ("MQL (AE)", "SQL (AE)", "MQL (BDRs)") and rnd.random() < 0.7:
                when = datetime.combine(today + timedelta(days=rnd.randint(-10, 14)), datetime.min.time()).replace(hour=rnd.choice([10, 12, 15]))
                data["meeting_datetime"] = when.isoformat()
            create_contact(cur, cid, data, actor="seed", source="seed")
            n += 1
    return n
