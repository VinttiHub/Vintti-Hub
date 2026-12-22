"""Paneles de métricas de BDRs (sección «Paneles» de prospecting.html).

Cada panel devuelve FILAS a nivel registro, no agregados: el front agrupa por período y
por persona, así el número de una barra y su detalle salen de las mismas filas por
construcción. Se calcula en vivo sobre las tablas del Hub (sin caché).

Para sumar un panel: una función `(cur, date_from, date_to) -> dict` en `PANELS`.
"""
from __future__ import annotations

from datetime import date

from prospecting.constants import BDR_ROLE_PATTERN, NOT_ICP_REASONS, TEAM_LEADS

# --------------------------------------------------------------------------- #
# SQLs by BDR — réplica del reporte de HubSpot (filtros de la owner, 2026-11-06)
# --------------------------------------------------------------------------- #
# El equipo de Vintti AI queda fuera de TODAS las métricas (owner, 2026-12-22). Se excluye SÓLO
# por persona: si una BDR agenda un lead de Vintti AI, le cuenta a ella (no filtrar por el check
# «Vintti AI» ni por el pipeline).
VINTTI_AI_PEOPLE = (
    "mia@vintti.com",               # Mia Cavanagh
    "valentinacadirola@vintti.com", # Valentina Cadirola
)
# AEs / dirección: no son BDRs.
_AE_SCHEDULERS = (
    "bahia@vintti.com",             # Bahía Larcamón
    "agustin@vintti.com",           # Agustín Morrone
    "mariano@vintti.com",           # Mariano Salinas
)
# Scheduled By que los paneles dejan afuera.
EXCLUDED_SCHEDULERS = _AE_SCHEDULERS + VINTTI_AI_PEOPLE
# Equipos con su propio panel: «Scheduled By es cualquiera de …» del reporte de HubSpot.
# Desde 2026-12-17 es sólo RESPALDO: el equipo sale de `users.lider` (team_map()); esta lista
# cuenta para quien no tiene a Ana/Justo de líder en el Hub (los que ya no son BDR: Abril…).
TEAMS = {
    # «SQLs by BDR - VinttiKids» (2026-11-06)
    "vinttikids": (
        "abril@vintti.com",       # Abril Acosta
        "victoria@vintti.com",    # Victoria Frech
        "valeria@vintti.com",     # Valeria Arias
        "catalina@vintti.com",    # Catalina Berardi
        "joel@vintti.com",        # Joel Salomone
        "bartolome@vintti.com",   # Bartolomé Rossi
        "marcos@vintti.com",      # Marcos Gonzalez del Solar
    ),
    # «SQLs by BDR - NextGen» (2026-11-06)
    "nextgen": (
        "lunaberto@vintti.com",        # Luna Berto
        "santiago.botana@vintti.com",  # Santiago Botana
        "matias@vintti.com",           # Matias Lopez Ferrando
        "agustina@vintti.com",         # Agustina Valentini
        "agustin.penna@vintti.com",    # Agustin Penna
        "magali@vintti.com",           # Magalí Müller
        "matias.larran@vintti.com",    # Matias Larran
        "luca.garegnani@vintti.com",   # Luca Garegnani
    ),
}
# Segmento «Internal Team» de HubSpot: contactos del propio equipo.
INTERNAL_DOMAINS = ("vintti.com",)
# El reporte de HubSpot pedía además «Meeting Date & Time después del 01/01/2026»: acá es
# «Meeting Date & Time conocido» y el corte lo da Desde/Hasta del panel (2026-11-06). 2026 da
# igual; sólo aparecen los 2 SQLs de dic-2025. «SQL Date» no existe antes del 25-11-2025.


def _person_name_sql(col: str) -> str:
    """Nombre de una persona por email: users (cualquier estado) → prospect_people → email."""
    return f"""COALESCE(
        (SELECT u.user_name FROM users u WHERE LOWER(TRIM(u.email_vintti)) = {col} LIMIT 1),
        (SELECT pp.name FROM prospect_people pp WHERE pp.email = {col}),
        INITCAP(SPLIT_PART({col}, '@', 1)))"""


def sqls_by_bdr(cur, date_from: date | None, date_to: date | None, team: str | None = None) -> dict:
    """Contactos distintos con negocio en SQL, por SQL Date (Deal) y Scheduled By.

    Los 5 filtros del reporte de HubSpot:
      1. Scheduled By conocido.
      2. Scheduled By fuera de EXCLUDED_SCHEDULERS.
      3. Contacto fuera del segmento Internal Team (email de INTERNAL_DOMAINS).
      4. Meeting Date & Time conocido (HubSpot: > 01-01-2026; acá lo corta Desde/Hasta).
      5. Algún negocio asociado con SQL Date (Deal): su fecha es la dimensión.
    Un contacto con varios negocios cuenta una vez por SQL Date distinta (como HubSpot).
    Con `team`, además Scheduled By tiene que ser de ese equipo (team_members())."""
    where, params = [], []
    members = team_members(cur, team) if team else None
    if members:
        where.append("LOWER(ct.props->>'scheduled_by') = ANY(%s)")
        params.append(members)
    if date_from:
        where.append("(d.props->>'sql_date')::date >= %s")
        params.append(date_from)
    if date_to:
        where.append("(d.props->>'sql_date')::date <= %s")
        params.append(date_to)
    extra = "".join(" AND " + w for w in where)
    domains = " AND ".join("ct.email NOT ILIKE %s" for _ in INTERNAL_DOMAINS)
    cur.execute(
        f"""
        WITH base AS (
            SELECT DISTINCT ON (ct.id, (d.props->>'sql_date')::date)
                   ct.id AS contact_id,
                   NULLIF(TRIM(CONCAT_WS(' ', ct.first_name, ct.last_name)), '') AS contact_name,
                   ct.email,
                   ct.company_id,
                   c.name AS company_name,
                   d.id AS deal_id,
                   d.name AS deal_name,
                   d.pipeline_key, d.stage_key,
                   (d.props->>'sql_date')::date AS sql_date,
                   ct.props->>'meeting_datetime' AS meeting_datetime,
                   LOWER(ct.props->>'scheduled_by') AS scheduled_by
              FROM prospect_contacts ct
              JOIN prospect_deal_contacts dc ON dc.contact_id = ct.id
              JOIN prospect_deals d ON d.id = dc.deal_id
              LEFT JOIN prospect_companies c ON c.id = ct.company_id
             WHERE NOT ct.is_dummy AND NOT d.is_dummy
               AND NULLIF(ct.props->>'scheduled_by', '') IS NOT NULL
               AND LOWER(ct.props->>'scheduled_by') <> ALL(%s)
               AND ({domains} OR ct.email IS NULL)
               AND NULLIF(ct.props->>'meeting_datetime', '') IS NOT NULL
               AND NULLIF(d.props->>'sql_date', '') IS NOT NULL
               {extra}
             ORDER BY ct.id, (d.props->>'sql_date')::date, d.id
        )
        SELECT b.*, {_person_name_sql('b.scheduled_by')} AS scheduled_by_name,
               st.label AS stage_label
          FROM base b
          LEFT JOIN prospect_deal_stages st ON st.pipeline_key = b.pipeline_key AND st.stage_key = b.stage_key
         ORDER BY b.sql_date, b.contact_id
        """,
        [list(EXCLUDED_SCHEDULERS), *[f"%@{d}" for d in INTERNAL_DOMAINS], *params],
    )
    rows = []
    for r in cur.fetchall():
        r = dict(r)
        r["sql_date"] = r["sql_date"].isoformat() if r["sql_date"] else None
        r["date"] = r["sql_date"]  # la dimensión: el front agrupa siempre por `date`
        r.pop("pipeline_key", None)
        r.pop("stage_key", None)
        rows.append(r)
    return {
        "rows": rows,
        "people_order": people_order(cur),
        "roster": roster(cur, team, EXCLUDED_SCHEDULERS),
        "definition": {
            "excluded_schedulers": list(EXCLUDED_SCHEDULERS),
            "internal_domains": list(INTERNAL_DOMAINS),
            "team": _names(cur, members) if members else None,
        },
    }


def intro_calls(cur, date_from: date | None, date_to: date | None, team: str | None = None) -> dict:
    """Intro calls: contactos por Date of Meeting Scheduled y Scheduled By (2026-11-07).

    Los filtros del reporte «Intro calls by BDR» de HubSpot:
      1. Scheduled By conocido y fuera de EXCLUDED_SCHEDULERS.
      2. Contacto fuera del segmento Internal Team (email de INTERNAL_DOMAINS).
      3. Meeting Date & Time conocido (HubSpot: dentro de 2026; acá lo corta Desde/Hasta).
      4. Date of Meeting Scheduled conocido: es la dimensión.
    Sin negocios: un contacto, una intro call. Con `team`, Scheduled By ∈ team_members()."""
    where, params = [], []
    members = team_members(cur, team) if team else None
    if members:
        where.append("LOWER(ct.props->>'scheduled_by') = ANY(%s)")
        params.append(members)
    if date_from:
        where.append("(ct.props->>'date_of_meeting_scheduled')::date >= %s")
        params.append(date_from)
    if date_to:
        where.append("(ct.props->>'date_of_meeting_scheduled')::date <= %s")
        params.append(date_to)
    extra = "".join(" AND " + w for w in where)
    domains = " AND ".join("ct.email NOT ILIKE %s" for _ in INTERNAL_DOMAINS)
    cur.execute(
        f"""
        WITH base AS (
            SELECT ct.id AS contact_id,
                   NULLIF(TRIM(CONCAT_WS(' ', ct.first_name, ct.last_name)), '') AS contact_name,
                   ct.email,
                   ct.company_id,
                   c.name AS company_name,
                   (ct.props->>'date_of_meeting_scheduled')::date AS date,
                   ct.props->>'meeting_datetime' AS meeting_datetime,
                   ct.lead_life,
                   LOWER(ct.props->>'scheduled_by') AS scheduled_by
              FROM prospect_contacts ct
              LEFT JOIN prospect_companies c ON c.id = ct.company_id
             WHERE NOT ct.is_dummy
               AND NULLIF(ct.props->>'scheduled_by', '') IS NOT NULL
               AND LOWER(ct.props->>'scheduled_by') <> ALL(%s)
               AND ({domains} OR ct.email IS NULL)
               AND NULLIF(ct.props->>'meeting_datetime', '') IS NOT NULL
               AND NULLIF(ct.props->>'date_of_meeting_scheduled', '') IS NOT NULL
               {extra}
        )
        SELECT b.*, {_person_name_sql('b.scheduled_by')} AS scheduled_by_name
          FROM base b
         ORDER BY b.date, b.contact_id
        """,
        [list(EXCLUDED_SCHEDULERS), *[f"%@{d}" for d in INTERNAL_DOMAINS], *params],
    )
    rows = []
    for r in cur.fetchall():
        r = dict(r)
        r["date"] = r["date"].isoformat() if r["date"] else None
        rows.append(r)
    return {
        "rows": rows,
        "people_order": people_order(cur),
        "roster": roster(cur, team, EXCLUDED_SCHEDULERS),
        "definition": {
            "excluded_schedulers": list(EXCLUDED_SCHEDULERS),
            "internal_domains": list(INTERNAL_DOMAINS),
            "team": _names(cur, members) if members else None,
        },
    }


# Lead Quality: el reporte de HubSpot excluye a los AEs; Vintti AI, desde 2026-12-22 (antes
# Valentina Cadirola contaba acá).
LQ_EXCLUDED_SCHEDULERS = _AE_SCHEDULERS + VINTTI_AI_PEOPLE


def lead_quality(cur, date_from: date | None, date_to: date | None, team: str | None = None) -> dict:
    """Lead Quality: por qué las intro calls no pasaron a SQL (2026-11-07).

    Contactos con «MQL (AE) Lost Reason» por mes de Meeting Date & Time (UTC, como HubSpot),
    con el motivo (`reason`) y Scheduled By en cada fila: el panel general desglosa por
    motivo y «x BDR» por persona. Filtros del reporte de HubSpot:
      1. MQL (AE) Lost Reason conocido. Incluye el que vino del negocio (prop_sync, decisión
         de la owner 2026-11-07): por eso da 175 y HubSpot 162.
      2. Lead Life alguna vez Closed Lost: no se aplica, todos los que tienen motivo lo
         cumplen (verificado en HubSpot y en el Hub).
      3. Scheduled By conocido y fuera de LQ_EXCLUDED_SCHEDULERS.
      4. Meeting Date & Time conocido (es la dimensión)."""
    where, params = [], []
    members = team_members(cur, team) if team else None
    if members:
        where.append("LOWER(ct.props->>'scheduled_by') = ANY(%s)")
        params.append(members)
    day = "((ct.props->>'meeting_datetime')::timestamptz AT TIME ZONE 'UTC')::date"
    if date_from:
        where.append(f"{day} >= %s")
        params.append(date_from)
    if date_to:
        where.append(f"{day} <= %s")
        params.append(date_to)
    extra = "".join(" AND " + w for w in where)
    cur.execute(
        f"""
        WITH base AS (
            SELECT ct.id AS contact_id,
                   NULLIF(TRIM(CONCAT_WS(' ', ct.first_name, ct.last_name)), '') AS contact_name,
                   ct.email,
                   ct.company_id,
                   c.name AS company_name,
                   {day} AS date,
                   ct.props->>'meeting_datetime' AS meeting_datetime,
                   ct.props->>'mql_ae_lost_reason' AS reason,
                   ct.lead_life,
                   LOWER(ct.props->>'scheduled_by') AS scheduled_by
              FROM prospect_contacts ct
              LEFT JOIN prospect_companies c ON c.id = ct.company_id
             WHERE NOT ct.is_dummy
               AND NULLIF(ct.props->>'mql_ae_lost_reason', '') IS NOT NULL
               AND NULLIF(ct.props->>'scheduled_by', '') IS NOT NULL
               AND LOWER(ct.props->>'scheduled_by') <> ALL(%s)
               AND NULLIF(ct.props->>'meeting_datetime', '') IS NOT NULL
               {extra}
        )
        SELECT b.*, {_person_name_sql('b.scheduled_by')} AS scheduled_by_name
          FROM base b
         ORDER BY b.date, b.contact_id
        """,
        [list(LQ_EXCLUDED_SCHEDULERS), *params],
    )
    rows = []
    for r in cur.fetchall():
        r = dict(r)
        r["date"] = r["date"].isoformat() if r["date"] else None
        rows.append(r)
    from prospecting.deal_fields import MQL_LOST_REASONS
    return {
        "rows": rows,
        "people_order": people_order(cur),
        "reasons": list(MQL_LOST_REASONS),  # orden fijo = color fijo por motivo
        "roster": roster(cur, team, LQ_EXCLUDED_SCHEDULERS),
        "definition": {
            "excluded_schedulers": list(LQ_EXCLUDED_SCHEDULERS),
            "internal_domains": [],
            "team": _names(cur, members) if members else None,
        },
    }


def people_order(cur) -> list[str]:
    """Las personas con algún SQL o alguna intro call, en orden de aparición (su primera).
    El front asigna los colores con esta lista en TODOS los paneles: así Abril tiene el
    mismo color en cada gráfico, y alguien nuevo se agrega al final sin correr a nadie.
    Sin los AEs para que alcance la paleta. Mia y Valentina Cadirola ya no salen en ningún panel
    pero conservan su lugar: sacarlas le correría el color a las demás."""
    cur.execute(
        """
        WITH firsts AS (
            SELECT LOWER(ct.props->>'scheduled_by') AS email, (d.props->>'sql_date')::date AS at
              FROM prospect_contacts ct
              JOIN prospect_deal_contacts dc ON dc.contact_id = ct.id
              JOIN prospect_deals d ON d.id = dc.deal_id
             WHERE NOT ct.is_dummy AND NOT d.is_dummy
               AND NULLIF(ct.props->>'scheduled_by', '') IS NOT NULL
               AND NULLIF(d.props->>'sql_date', '') IS NOT NULL
            UNION ALL
            SELECT LOWER(ct.props->>'scheduled_by'), (ct.props->>'date_of_meeting_scheduled')::date
              FROM prospect_contacts ct
             WHERE NOT ct.is_dummy
               AND NULLIF(ct.props->>'scheduled_by', '') IS NOT NULL
               AND NULLIF(ct.props->>'meeting_datetime', '') IS NOT NULL
               AND NULLIF(ct.props->>'date_of_meeting_scheduled', '') IS NOT NULL
        )
        SELECT email FROM firsts
         WHERE email <> ALL(%s)
         GROUP BY 1
         ORDER BY BOOL_OR(email = ANY(%s)), MIN(at), 1
        """,
        # Valentina Cadirola va al final, donde siempre estuvo (mismo motivo).
        (list(_AE_SCHEDULERS), ["valentinacadirola@vintti.com"]),
    )
    order = [r["email"] for r in cur.fetchall()]
    # Owners de empresas Not ICP que no agendaron nada: al final, así no corren a nadie.
    cur.execute(
        """
        SELECT LOWER(prospecting_owner_email) AS email
          FROM prospect_companies
         WHERE NOT is_dummy AND NULLIF(not_icp_reason, '') IS NOT NULL
           AND NULLIF(prospecting_owner_email, '') IS NOT NULL
         GROUP BY 1
         ORDER BY MIN(created_at), 1
        """
    )
    seen = set(order)
    order += [r["email"] for r in cur.fetchall() if r["email"] not in seen]
    return order


def not_icp_reason(cur, date_from: date | None = None, date_to: date | None = None) -> dict:
    """Not ICP Reason (grupo «Rendimiento de Islas», 2026-11-10): empresas por motivo,
    desglosadas por Prospecting Owner. Igual que el reporte de HubSpot: todas, sin fecha
    (`date_from` / `date_to` se ignoran), con el motivo en alguno de los 6 de la lista.
    Las que no tienen owner van con `owner` NULL («Sin owner» en el front).
    Sin las de Mia ni Valentina Cadirola (VINTTI_AI_PEOPLE, 2026-12-22)."""
    cur.execute(
        f"""
        SELECT c.id AS company_id, c.name, c.domain, c.not_icp_reason AS reason,
               c.prospecting_status AS status, NULLIF(TRIM(c.lead_source), '') AS lead_source, CASE WHEN c.week_label ~ '[0-9]' THEN 'Semana ' || SUBSTRING(c.week_label FROM '[0-9]+')
                    ELSE NULLIF(TRIM(c.week_label), '') END AS week,
               LOWER(NULLIF(c.prospecting_owner_email, '')) AS owner,
               CASE WHEN NULLIF(c.prospecting_owner_email, '') IS NULL THEN NULL
                    ELSE {_person_name_sql("LOWER(c.prospecting_owner_email)")} END AS owner_name
          FROM prospect_companies c
         WHERE NOT c.is_dummy AND c.not_icp_reason = ANY(%s)
           AND LOWER(TRIM(COALESCE(c.prospecting_owner_email, ''))) <> ALL(%s)
         ORDER BY c.name
        """,
        (list(NOT_ICP_REASONS), list(VINTTI_AI_PEOPLE)),
    )
    return {
        "rows": [dict(r) for r in cur.fetchall()],
        "people_order": people_order(cur),
        "reasons": list(NOT_ICP_REASONS),  # orden fijo = color fijo por motivo
    }


# --------------------------------------------------------------------------- #
# Inicio y fin de cada BDR (2026-11-13): la línea del mapa de calor de los paneles.
# --------------------------------------------------------------------------- #
# El Hub no tiene estas fechas completas (ex-BDRs sin fila en `users`, cambios de puesto sin
# fecha, `ingreso_vintti_date` que no siempre coincide): la fuente es la tabla «Status of
# Contract» que pasó la owner. La siembra va con ON CONFLICT DO NOTHING: lo que se corrija
# después desde «Altas y bajas» nunca se pisa. Luca Gianni (2/9/2025 – 10/10/2025) quedó
# afuera: no tiene email conocido ni actividad en los paneles.
SEED_TENURE = [
    # (email, nombre, inicio, fin)
    ("abril@vintti.com", "Abril Acosta", "2025-09-02", None),
    ("felicitas@vintti.com", "Felicitas Gandolfo", "2025-09-02", "2026-02-27"),
    ("felipe@vintti.com", "Felipe Daurat", "2025-09-02", "2026-04-30"),
    ("pilaraiassa@vintti.com", "Pilar Aiassa", "2025-12-01", "2026-03-13"),
    ("juliana@vintti.com", "Juliana Alvarez", "2026-01-12", "2026-06-11"),
    ("vianney@vintti.com", "Vianney Sargenton", "2026-01-20", "2026-08-31"),
    ("agustina@vintti.com", "Agustina Valentini", "2026-01-20", None),
    ("ana@vintti.com", "Anita Novick", "2026-02-02", "2026-09-15"),
    ("manuela@vintti.com", "Manuela Fernandez", "2026-02-02", "2026-05-11"),
    ("sofia@vintti.com", "Sofia Luppi", "2026-02-09", "2026-04-30"),
    ("valeria@vintti.com", "Valeria Arias", "2026-03-02", None),
    ("magali@vintti.com", "Magalí Muller", "2026-03-02", None),
    ("justo@vintti.com", "Justo Esponda", "2026-03-04", "2026-07-31"),
    ("thomas@vintti.com", "Thomas Walmsley", "2026-06-01", "2026-07-31"),
    ("bartolome@vintti.com", "Bartolomé Rossi", "2026-06-01", None),
    ("lunaberto@vintti.com", "Luna Berto", "2026-06-15", None),
    ("victor@vintti.com", "Victor Sales", "2026-06-15", "2026-08-21"),
    ("bianca@vintti.com", "Bianca Morselli", "2026-06-15", "2026-07-07"),
    ("delfina@vintti.com", "Delfina Ezcurra", "2026-07-06", "2026-08-15"),
    ("joel@vintti.com", "Joel Salomone", "2026-08-03", None),
    ("pedro@vintti.com", "Pedro Restelli", "2026-08-03", "2026-08-27"),
    ("luca.garegnani@vintti.com", "Luca Garegnani", "2026-08-24", None),
    ("santiago.botana@vintti.com", "Santiago Botana", "2026-08-24", "2026-10-06"),
    ("matias@vintti.com", "Matias Lopez Ferrando", "2026-09-01", None),
    ("catalina@vintti.com", "Catalina Berardi", "2026-09-01", None),
    ("marcos@vintti.com", "Marcos Gonzales", "2026-10-01", None),
    ("matias.larran@vintti.com", "Matias Larran", "2026-10-01", None),
    ("victoria@vintti.com", "Victoria Frech", "2026-10-01", None),
    ("agustin.penna@vintti.com", "Agustin Penna", "2026-10-12", None),
]
END_REASONS = ("left", "role_change")


def ensure_tenure(cur) -> None:
    cur.execute(
        """
        CREATE TABLE IF NOT EXISTS prospect_bdr_tenure (
            email       TEXT PRIMARY KEY,
            name        TEXT,
            start_date  DATE,
            end_date    DATE,
            end_reason  TEXT,
            updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
            updated_by  TEXT
        )
        """
    )
    # Motivo del fin: si sigue activa en el Hub, cambió de puesto (Ana y Justo → BDM,
    # Manuela → SOA); si no, dejó Vintti.
    from psycopg2.extras import execute_values
    execute_values(
        cur,
        """
        INSERT INTO prospect_bdr_tenure (email, name, start_date, end_date, end_reason, updated_by)
        SELECT v.email, v.name, v.s::date, v.e::date,
               CASE WHEN v.e IS NULL THEN NULL
                    WHEN EXISTS (SELECT 1 FROM users u JOIN admin_user_access a ON a.user_id = u.user_id
                                  WHERE LOWER(TRIM(u.email_vintti)) = v.email AND a.is_active)
                    THEN 'role_change' ELSE 'left' END,
               'seed:owner-2026-11-13'
          FROM (VALUES %s) AS v(email, name, s, e)
        ON CONFLICT (email) DO NOTHING
        """,
        SEED_TENURE,
        template="(%s, %s, %s, %s)",
    )


def tenure(cur) -> dict:
    """{email: {start, end, reason, role, name}}; `role` = puesto actual (para «Pasó a BDM»)."""
    cur.execute(
        """
        SELECT t.email, t.name, t.start_date, t.end_date, t.end_reason,
               (SELECT u.role FROM users u WHERE LOWER(TRIM(u.email_vintti)) = t.email LIMIT 1) AS role
          FROM prospect_bdr_tenure t
         ORDER BY t.start_date NULLS LAST, t.email
        """
    )
    return {r["email"]: {
        "name": r["name"],
        "start": r["start_date"].isoformat() if r["start_date"] else None,
        "end": r["end_date"].isoformat() if r["end_date"] else None,
        "reason": r["end_reason"],
        "role": r["role"],
    } for r in cur.fetchall()}


def save_tenure(cur, email: str, start, end, reason, actor: str) -> dict:
    email = (email or "").strip().lower()
    if "@" not in email:
        raise ValueError("Email inválido.")
    if reason not in (None, "", *END_REASONS):
        raise ValueError("Motivo inválido.")
    if start and end and end < start:
        raise ValueError("El fin es anterior al inicio.")
    cur.execute(
        f"""
        INSERT INTO prospect_bdr_tenure (email, name, start_date, end_date, end_reason, updated_at, updated_by)
        VALUES (%s, {_person_name_sql("%s")}, %s, %s, %s, NOW(), %s)
        ON CONFLICT (email) DO UPDATE SET start_date = EXCLUDED.start_date, end_date = EXCLUDED.end_date,
               end_reason = EXCLUDED.end_reason, updated_at = NOW(), updated_by = EXCLUDED.updated_by
        """,
        (email, email, email, email, start, end, (reason or None) if end else None, actor),
    )
    return tenure(cur)


def _names(cur, emails: list[str]) -> list[str]:
    cur.execute(
        f"SELECT {_person_name_sql('e')} AS name FROM UNNEST(%s::text[]) WITH ORDINALITY AS t(e, i) ORDER BY i",
        (emails,),
    )
    return [r["name"] for r in cur.fetchall()]


# --------------------------------------------------------------------------- #
# Outbound Performance Review (2026-11-30): réplica de la planilla de la owner
# («Outbound Weekly» / «Outbound Monthly»). Sólo staff: ver STAFF_PANELS.
# --------------------------------------------------------------------------- #
# Líder de cada equipo: la fila «Ana» / «Justo» de la planilla. Quién es de cada equipo sale de
# `users.lider` (2026-11-30): una BDR nueva que da de alta Ana entra sola, sin tocar TEAMS.
# TEAM_LEADS vive en constants.py (lo valida rules.py para el token `team:<key>`).


def team_bdrs(cur) -> list[dict]:
    """BDRs (activos o no) cuyo líder en el Hub es Ana o Justo, con su rango de actividad.

    `start` / `end` (último día, inclusive): lo cargado en «Altas y bajas» (prospect_bdr_tenure)
    gana; si falta, el alta en el Hub (admin_user_access.created_at) y, si está desactivada,
    el día anterior a `deactivated_at` (Abril, desactivada el lunes 16-nov, ya no cuenta esa
    semana). Sin fila en admin_user_access = activa desde siempre. La tabla de tenure la
    crea store.ensure_schema() al abrir el request."""
    cur.execute(
        """
        SELECT LOWER(TRIM(u.email_vintti)) AS email, u.user_name AS name,
               LOWER(TRIM(l.email_vintti)) AS lead_email,
               COALESCE(t.start_date, (aua.created_at AT TIME ZONE 'America/Argentina/Buenos_Aires')::date) AS start,
               COALESCE(t.end_date, CASE WHEN aua.is_active IS FALSE
                   THEN (COALESCE(aua.deactivated_at, aua.updated_at) AT TIME ZONE 'America/Argentina/Buenos_Aires')::date - 1
                   END) AS "end"
          FROM users u
          JOIN users l ON l.user_id = u.lider
          LEFT JOIN admin_user_access aua ON aua.user_id = u.user_id
          LEFT JOIN prospect_bdr_tenure t ON t.email = LOWER(TRIM(u.email_vintti))
         WHERE UPPER(COALESCE(u.role, '')) LIKE %s
           AND NULLIF(TRIM(u.email_vintti), '') IS NOT NULL
           AND LOWER(TRIM(l.email_vintti)) = ANY(%s)
         ORDER BY 1
        """,
        (BDR_ROLE_PATTERN, [t["email"] for t in TEAM_LEADS]),
    )
    return [dict(r) for r in cur.fetchall()]


def team_map(cur, bdrs: list[dict] | None = None) -> dict:
    """{email: clave de equipo}. Gana el líder actual en el Hub (`users.lider`, team_bdrs());
    la lista fija TEAMS queda para quien no tiene a Ana/Justo de líder (ya no es BDR).
    Misma regla en todos los paneles por equipo, Outbound Review y el Slack semanal."""
    if bdrs is None:
        bdrs = team_bdrs(cur)
    key_of_lead = {t["email"]: t["key"] for t in TEAM_LEADS}
    out = {e: k for k, members in TEAMS.items() for e in members}
    out.update({b["email"]: key_of_lead[b["lead_email"]] for b in bdrs})
    return out


def roster(cur, team: str | None = None, excluded=()) -> list[dict]:
    """BDRs activos que el panel muestra AUNQUE no tengan filas (con 0), para ver que están y en
    qué equipo (2026-12-17). Con `team`, sólo los de ese equipo (team_members); sin los que el
    panel deja afuera (`excluded`, p. ej. EXCLUDED_SCHEDULERS)."""
    from prospecting.store import list_bdrs
    members = set(team_members(cur, team)) if team else None
    return [{"email": b["email"], "name": b["name"] or b["email"]}
            for b in list_bdrs(cur)
            if b["email"] not in excluded and (members is None or b["email"] in members)]


def team_members(cur, team: str) -> list[str]:
    """Emails del equipo `team` según team_map() (activos o no: la historia sigue contando)."""
    return sorted(e for e, k in team_map(cur).items() if k == team)


# Lead Source de la EMPRESA del contacto → fila de «Prospecting & Workflows». Clave en
# minúsculas. «MKT workflows» y «Comeback workflows» quedan PENDIENTES (2026-11-30): en la
# base no hay ningún valor que los identifique; las variantes «Recycle …» tampoco están
# decididas. Lo que no está acá va a «other» (se ve como «Otros · sin clasificar»), y la
# empresa sin valor o con «HubSpot» (relleno de la importación) a «none» («Sin source»).
SOURCE_BUCKETS = {
    "apollo": "apollo",
    "apollo (claude)": "apollo",
    "requested from apollo": "apollo",
    "clay": "clay",
}
NO_SOURCE_VALUES = ("", "hubspot")


def source_bucket(lead_source) -> str:
    v = (lead_source or "").strip().lower()
    if v in NO_SOURCE_VALUES:
        return "none"
    return SOURCE_BUCKETS.get(v, "other")


def _week_close_utc(d: date):
    """Cierre de la semana (lunes a domingo) de `d`: domingo 23:59:59 hora Argentina, en UTC."""
    from datetime import datetime, timedelta, timezone
    sunday = d + timedelta(days=6 - d.weekday())
    return datetime(sunday.year, sunday.month, sunday.day, 23, 59, 59,
                    tzinfo=timezone(timedelta(hours=-3))).astimezone(timezone.utc)


def _rebooked_intros(cur, intros: list) -> list:
    """Intro calls que el contacto volvió a agendar (2026-12-01).

    Al reagendar, el workflow 21 / el sync pisan «Date of Meeting Scheduled» y la intro call
    vieja desaparece de su semana; la planilla de la owner (una foto por semana) ya la había
    contado. Cada fecha anterior que seguía vigente al cerrar su semana (domingo 23:59 AR) y
    que cae en otra semana que la actual vuelve como una fila más (`rebooked_to` = fecha nueva).
    Correcciones dentro de la misma semana (12 → 13) no suman nada. Las reparaciones de datos
    (`source` 'repair_…', p. ej. `scripts/restore_meeting_scheduled_20261203.py`) no son
    reagendas: devolver una fecha mala a su valor no vuelve a contar la mala."""
    if not intros:
        return []
    by_id = {r["contact_id"]: r for r in intros}
    cur.execute(
        """
        SELECT contact_id, at, old_value, new_value
          FROM prospect_company_events
         WHERE field = 'date_of_meeting_scheduled' AND contact_id = ANY(%s)
           AND NULLIF(old_value, '') IS NOT NULL
           AND source NOT LIKE 'repair_%%'
         ORDER BY contact_id, at
        """,
        (list(by_id),),
    )
    out, seen = [], set()
    for e in cur.fetchall():
        base = by_id.get(e["contact_id"])
        try:
            old = date.fromisoformat(str(e["old_value"])[:10])
            cur_d = date.fromisoformat(str(base["date"])[:10])
        except (TypeError, ValueError):
            continue
        if old.isocalendar()[:2] == cur_d.isocalendar()[:2] or e["at"] <= _week_close_utc(old):
            continue
        key = (e["contact_id"], old)
        if key in seen:
            continue
        seen.add(key)
        r = dict(base)
        r["date"] = old.isoformat()
        r["rebooked_to"] = str(e["new_value"] or "")[:10] or None
        out.append(r)
    return out


def outbound_review(cur, date_from: date | None = None, date_to: date | None = None) -> dict:
    """Filas de intro calls, SQLs y «Timing», con equipo y Lead Source.

    Reusa `intro_calls()`, `sqls_by_bdr()` y `lead_quality()` tal cual (mismos filtros que sus
    paneles: si cambian ellos, cambia esto). `kind` = intro / sql / timing; `date` es la fecha
    de cada panel (Date of Meeting Scheduled / SQL Date / Meeting Date & Time). Les agrega:
      - `team`: vinttikids / nextgen / None, por el líder de Scheduled By (`users.lider`;
        si ya no es BDR, TEAMS).
      - `lead_source` / `source_bucket`: el de la empresa del contacto (SOURCE_BUCKETS).
    Lead Quality % = (SQLs + Timing) / intro calls de los 30 días que terminan el último día
    del período (el front arma la ventana). Sin corte de fechas."""
    intros = intro_calls(cur, None, None)["rows"]
    intros += _rebooked_intros(cur, intros)
    sqls = sqls_by_bdr(cur, None, None)["rows"]
    # Lead Quality (2026-12-01, definición de la owner): (SQLs + «Timing») / intro calls de los
    # últimos 30 días. Los Timing son los del panel «Lead Quality» (MQL (AE) Lost Reason, por
    # Meeting Date & Time): mismas filas, así cuadran con ese gráfico.
    timings = [r for r in lead_quality(cur, None, None)["rows"] if r.get("reason") == "Timing"]
    ids = sorted({r["contact_id"] for r in intros} | {r["contact_id"] for r in sqls} | {r["contact_id"] for r in timings})
    extra = {}
    if ids:
        cur.execute(
            """
            SELECT ct.id AS contact_id, NULLIF(TRIM(c.lead_source), '') AS lead_source
              FROM prospect_contacts ct
              LEFT JOIN prospect_companies c ON c.id = ct.company_id
             WHERE ct.id = ANY(%s)
            """,
            (ids,),
        )
        extra = {r["contact_id"]: dict(r) for r in cur.fetchall()}
    bdrs = team_bdrs(cur)
    # Equipo de cada fila: el líder actual en el Hub; si ya no es BDR, la lista fija de TEAMS.
    team_of = team_map(cur, bdrs)
    rows = []
    for kind, src in (("intro", intros), ("sql", sqls), ("timing", timings)):
        for r in src:
            x = extra.get(r["contact_id"]) or {}
            r = dict(r)
            r["kind"] = kind
            r["team"] = team_of.get(r.get("scheduled_by"))
            r["lead_source"] = x.get("lead_source")
            r["source_bucket"] = source_bucket(x.get("lead_source"))
            rows.append(r)
    return {
        "rows": rows,
        "people_order": people_order(cur),
        "teams": [dict(t, bdrs=[{"email": b["email"], "name": b["name"],
                                 "start": b["start"].isoformat() if b["start"] else None,
                                 "end": b["end"].isoformat() if b["end"] else None}
                                for b in bdrs if b["lead_email"] == t["email"]])
                  for t in TEAM_LEADS],
        "definition": {
            "excluded_schedulers": list(EXCLUDED_SCHEDULERS),
            "internal_domains": list(INTERNAL_DOMAINS),
            "source_buckets": SOURCE_BUCKETS,
        },
    }


# Paneles que no ven los BDRs (sólo staff: admin + WORKFLOW_EDITORS + EXTRA_ACCESS_EMAILS).
STAFF_PANELS = {"outbound_review"}


PANELS = {
    "outbound_review": outbound_review,
    "sqls_by_bdr": sqls_by_bdr,
    "sqls_by_bdr_vinttikids": lambda cur, f, t: sqls_by_bdr(cur, f, t, team="vinttikids"),
    "sqls_by_bdr_nextgen": lambda cur, f, t: sqls_by_bdr(cur, f, t, team="nextgen"),
    "intro_calls": intro_calls,
    "intro_calls_vinttikids": lambda cur, f, t: intro_calls(cur, f, t, team="vinttikids"),
    "intro_calls_nextgen": lambda cur, f, t: intro_calls(cur, f, t, team="nextgen"),
    "lead_quality": lead_quality,
    "lead_quality_vinttikids": lambda cur, f, t: lead_quality(cur, f, t, team="vinttikids"),
    "lead_quality_nextgen": lambda cur, f, t: lead_quality(cur, f, t, team="nextgen"),
    "not_icp_reason": not_icp_reason,
}


# --------------------------------------------------------------------------- #
# Faltan datos (2026-12-03): qué le falta a un registro para contar en un panel.
# --------------------------------------------------------------------------- #
# Las BDRs pierden SQLs / intro calls porque falta un campo que exigen los filtros de arriba.
# Las reglas de acá REPLICAN esos WHERE campo por campo: si cambia un filtro de sqls_by_bdr /
# intro_calls / lead_quality, cambiar su regla en `_contact_gaps` / `deal_gaps`.
# Atribución (decisión de la owner): Scheduled By; si falta, el owner del contacto y si no, el
# Prospecting Owner de la empresa, SÓLO si es BDR. Sin BDR (inbound de MKT) no se avisa nada.
# Ese respaldo (sin Scheduled By) corre sólo para OUTBOUND (owner, 2026-12-10): Origin =
# Outbound o Conversion Channel «Outbound…». Un Website Organic de la empresa de una BDR no se
# le pide (antes: 56 de 58 avisos eran de MKT y Manuela les cargó Scheduled By por error).
# Lo mismo en negocios (2026-12-15): `_deal_gap` sin a quién atribuirlo no avisa.
GAPS_SINCE = date(2026, 1, 1)  # el YTD de los paneles
GAP_METRICS = {"intro": "Intro call", "sql": "SQL", "lq": "Lead Quality", "association": "Empresa del negocio"}
_CONTACT_GAP_FIELDS = ("scheduled_by", "meeting_datetime", "date_of_meeting_scheduled", "mql_ae_lost_reason")


def _gap_label(key: str) -> str:
    from prospecting.contact_fields import CONTACT_FIELDS_BY_KEY

    f = CONTACT_FIELDS_BY_KEY.get(key)
    return f["label"] if f else key


def _bdr_emails(cur) -> set[str]:
    cur.execute(
        "SELECT LOWER(TRIM(email_vintti)) AS e FROM users "
        "WHERE UPPER(COALESCE(role, '')) LIKE %s AND NULLIF(TRIM(email_vintti), '') IS NOT NULL",
        (BDR_ROLE_PATTERN,),
    )
    return {r["e"] for r in cur.fetchall()}


def _is_internal(email) -> bool:
    e = (email or "").lower()
    return any(e.endswith("@" + d) for d in INTERNAL_DOMAINS)


def _is_outbound(r: dict) -> bool:
    """Origin = Outbound, o Conversion Channel Outbound / Outbound - Instagram / TikTok / Facebook
    (un lead de MKT que convirtió por outbound también cuenta)."""
    origin = (r.get("origin") or "").strip().lower()
    conv = (r.get("conversion_channel") or "").strip().lower()
    return origin == "outbound" or conv.startswith("outbound")


def _day(v) -> str | None:
    """'2026-03-04T15:00:00Z' / '2026-03-04' / date -> '2026-03-04'."""
    if not v:
        return None
    return v.isoformat()[:10] if hasattr(v, "isoformat") else str(v)[:10]


def _contact_candidates(cur, contact_id: int | None = None) -> list[dict]:
    """Contactos con alguna señal de intro call / SQL / Lead Quality, con todo lo que miran las reglas."""
    where = "ct.id = %s" if contact_id else (
        "(NULLIF(ct.props->>'scheduled_by', '') IS NOT NULL OR NULLIF(ct.props->>'meeting_datetime', '') IS NOT NULL"
        " OR NULLIF(ct.props->>'date_of_meeting_scheduled', '') IS NOT NULL"
        " OR NULLIF(ct.props->>'mql_ae_lost_reason', '') IS NOT NULL OR ct.lead_life = 'Closed Lost'"
        " OR EXISTS (SELECT 1 FROM prospect_deal_contacts dc JOIN prospect_deals d ON d.id = dc.deal_id"
        "            WHERE dc.contact_id = ct.id AND NOT d.is_dummy AND NULLIF(d.props->>'sql_date', '') IS NOT NULL))")
    cur.execute(
        f"""
        SELECT ct.id AS contact_id,
               COALESCE(NULLIF(TRIM(CONCAT_WS(' ', ct.first_name, ct.last_name)), ''), ct.email) AS name,
               ct.email, ct.company_id, c.name AS company_name, ct.lead_life, ct.created_at,
               NULLIF(ct.props->>'scheduled_by', '') AS scheduled_by,
               NULLIF(ct.props->>'meeting_datetime', '') AS meeting_datetime,
               NULLIF(ct.props->>'date_of_meeting_scheduled', '') AS date_of_meeting_scheduled,
               NULLIF(ct.props->>'mql_ae_lost_reason', '') AS mql_ae_lost_reason,
               NULLIF(ct.props->>'origin', '') AS origin,
               NULLIF(ct.props->>'conversion_channel', '') AS conversion_channel,
               LOWER(NULLIF(ct.owner_email, '')) AS contact_owner,
               LOWER(NULLIF(c.prospecting_owner_email, '')) AS company_owner,
               (SELECT MAX((d.props->>'sql_date')::date) FROM prospect_deal_contacts dc
                  JOIN prospect_deals d ON d.id = dc.deal_id
                 WHERE dc.contact_id = ct.id AND NOT d.is_dummy
                   AND NULLIF(d.props->>'sql_date', '') IS NOT NULL) AS sql_date
          FROM prospect_contacts ct
          LEFT JOIN prospect_companies c ON c.id = ct.company_id
         WHERE NOT ct.is_dummy AND {where}
        """,
        (contact_id,) if contact_id else (),
    )
    return [dict(r) for r in cur.fetchall()]


def _attributed(r: dict, bdrs: set[str]) -> str | None:
    sb = (r.get("scheduled_by") or "").strip().lower()
    if sb:
        return sb
    if not _is_outbound(r):
        return None
    for e in (r.get("contact_owner"), r.get("company_owner")):
        if e and e in bdrs:
            return e
    return None


def _contact_gaps(r: dict, bdrs: set[str]) -> list[dict]:
    """Faltantes de UN contacto: [{metric, date, attributed_to, missing: [keys]}]. Mismas
    reglas para la ficha y para la bandeja: no pueden diferir."""
    who = _attributed(r, bdrs)
    if not who:
        return []
    since = GAPS_SINCE.isoformat()
    has = {k: bool(r.get(k)) for k in _CONTACT_GAP_FIELDS}
    meeting_day = _day(r.get("meeting_datetime"))
    out = []

    def add(metric, day, required):
        missing = [k for k in required if not has[k]]
        if missing and day and day >= since:
            out.append({"metric": metric, "date": day, "attributed_to": who, "missing": missing})

    internal = _is_internal(r.get("email"))
    # Intro call (intro_calls): señal = la reunión (Meeting o Date of Meeting Scheduled).
    if not internal and who not in EXCLUDED_SCHEDULERS and (has["meeting_datetime"] or has["date_of_meeting_scheduled"]):
        add("intro", _day(r.get("date_of_meeting_scheduled")) or meeting_day,
            ("scheduled_by", "meeting_datetime", "date_of_meeting_scheduled"))
    # SQL (sqls_by_bdr), lo del contacto: un negocio con SQL Date y al contacto le falta algo.
    if not internal and who not in EXCLUDED_SCHEDULERS and r.get("sql_date"):
        add("sql", _day(r["sql_date"]), ("scheduled_by", "meeting_datetime"))
    # Lead Quality (lead_quality): con motivo le falta lo demás; Closed Lost con reunión y sin
    # haber llegado a SQL le falta el motivo.
    if who not in LQ_EXCLUDED_SCHEDULERS:
        if has["mql_ae_lost_reason"]:
            add("lq", meeting_day or _day(r.get("created_at")), ("scheduled_by", "meeting_datetime"))
        elif r.get("lead_life") == "Closed Lost" and has["meeting_datetime"] and not r.get("sql_date"):
            add("lq", meeting_day, ("mql_ae_lost_reason", "scheduled_by"))
    return out


def _sql_stage_range(cur) -> dict:
    """{pipeline_key: (position de 'sql', position de la ganada)}: SQL … Closed Win."""
    cur.execute(
        """
        SELECT pipeline_key,
               MAX(position) FILTER (WHERE stage_key = 'sql') AS lo,
               MAX(position) FILTER (WHERE is_won) AS hi
          FROM prospect_deal_stages GROUP BY 1
        """
    )
    return {r["pipeline_key"]: (r["lo"], r["hi"]) for r in cur.fetchall() if r["lo"] is not None and r["hi"] is not None}


def _deal_candidates(cur, deal_id: int | None = None) -> list[dict]:
    """Negocios sin SQL Date que están (o pasaron) por SQL … Closed Win."""
    cur.execute(
        f"""
        SELECT d.id AS deal_id, d.name, d.company_id, c.name AS company_name, d.pipeline_key,
               d.stage_key, st.position, st.label AS stage_label, st.is_closed, st.is_won,
               d.stage_dates, d.created_at,
               (SELECT LOWER(NULLIF(ct.props->>'scheduled_by', '')) FROM prospect_deal_contacts dc
                  JOIN prospect_contacts ct ON ct.id = dc.contact_id
                 WHERE dc.deal_id = d.id AND NULLIF(ct.props->>'scheduled_by', '') IS NOT NULL
                 ORDER BY ct.id LIMIT 1) AS scheduled_by,
               LOWER(NULLIF(c.prospecting_owner_email, '')) AS company_owner,
               EXISTS (SELECT 1 FROM prospect_deal_contacts dc
                         JOIN prospect_contacts ct ON ct.id = dc.contact_id
                        WHERE dc.deal_id = d.id
                          AND (LOWER(TRIM(COALESCE(ct.props->>'origin', ''))) = 'outbound'
                               OR LOWER(TRIM(COALESCE(ct.props->>'conversion_channel', ''))) LIKE 'outbound%%')
                      ) AS has_outbound
          FROM prospect_deals d
          LEFT JOIN prospect_companies c ON c.id = d.company_id
          LEFT JOIN prospect_deal_stages st ON st.pipeline_key = d.pipeline_key AND st.stage_key = d.stage_key
         WHERE NOT d.is_dummy AND NULLIF(d.props->>'sql_date', '') IS NULL
           {"AND d.id = %s" if deal_id else ""}
        """,
        (deal_id,) if deal_id else (),
    )
    return [dict(r) for r in cur.fetchall()]


def _deal_gap(r: dict, ranges: dict, positions: dict, bdrs: set[str]) -> dict | None:
    """SQL Date faltante + sugerencia: la primera entrada a una etapa SQL … Closed Win
    (`stage_dates`). Sugerencia, nunca se escribe sola."""
    rg = ranges.get(r["pipeline_key"])
    if not rg:
        return None
    lo, hi = rg
    reached = []
    for k, ts in (r.get("stage_dates") or {}).items():
        pk, _, sk = k.partition(":")
        pos = positions.get((pk, sk))
        if pk == r["pipeline_key"] and pos is not None and lo <= pos <= hi and ts:
            reached.append(str(ts))
    in_range = r.get("position") is not None and lo <= r["position"] <= hi
    if not in_range and not reached:
        return None
    suggestion = _day(min(reached)) if reached else None
    day = suggestion or _day(r.get("created_at"))
    if not day or day < GAPS_SINCE.isoformat():
        return None
    # Sin Scheduled By, la BDR dueña de la empresa sólo si algún contacto es outbound (_is_outbound).
    who = r.get("scheduled_by") or (r["company_owner"] if r.get("has_outbound") and r.get("company_owner") in bdrs else None)
    # Sin BDR (inbound de MKT / referral / AM) o de un excluido no se avisa: sqls_by_bdr exige
    # Scheduled By fuera de EXCLUDED_SCHEDULERS, así que cargar la SQL Date no lo haría contar
    # (2026-12-15: 12 negocios «Sin BDR» en la bandeja, ninguno de una ex-BDR).
    if not who or who in EXCLUDED_SCHEDULERS:
        return None
    return {"metric": "sql", "date": day, "attributed_to": who, "missing": ["sql_date"],
            "suggestion": {"key": "sql_date", "value": suggestion} if suggestion else None}


def _unassociated_deals(cur, deal_id: int | None = None) -> list[dict]:
    """Negocios SIN empresa cuyos contactos sí tienen (2026-12-03: Arcady Media / Accountants
    Group). Sin empresa, los workflows y la cuenta del hub no ven al negocio por la empresa.
    Sugerencia: la empresa del primer contacto (al 2026-12-03 ninguno tenía dos distintas)."""
    cur.execute(
        f"""
        SELECT d.id AS deal_id, d.name, st.label AS stage_label, d.stage_key, d.created_at,
               co.id AS suggest_company_id, co.name AS suggest_company_name,
               (SELECT LOWER(NULLIF(ct.props->>'scheduled_by', '')) FROM prospect_deal_contacts dc
                  JOIN prospect_contacts ct ON ct.id = dc.contact_id
                 WHERE dc.deal_id = d.id AND NULLIF(ct.props->>'scheduled_by', '') IS NOT NULL
                 ORDER BY ct.id LIMIT 1) AS scheduled_by
          FROM prospect_deals d
          LEFT JOIN prospect_deal_stages st ON st.pipeline_key = d.pipeline_key AND st.stage_key = d.stage_key
          JOIN LATERAL (
                SELECT c.id, c.name FROM prospect_deal_contacts dc
                  JOIN prospect_contacts ct ON ct.id = dc.contact_id
                  JOIN prospect_companies c ON c.id = ct.company_id
                 WHERE dc.deal_id = d.id
                 ORDER BY dc.created_at, ct.id LIMIT 1) co ON TRUE
         WHERE NOT d.is_dummy AND d.company_id IS NULL
           {"AND d.id = %s" if deal_id else ""}
        """,
        (deal_id,) if deal_id else (),
    )
    return [dict(r) for r in cur.fetchall()]


def _association_gap(r: dict) -> dict:
    return {"metric": "association", "metric_label": GAP_METRICS["association"],
            "missing": [{"key": "company_id", "label": "Empresa asociada"}],
            "suggestion": {"key": "company_id", "value": r["suggest_company_id"],
                           "label": r["suggest_company_name"]}}


def _stage_positions(cur) -> dict:
    cur.execute("SELECT pipeline_key, stage_key, position FROM prospect_deal_stages")
    return {(r["pipeline_key"], r["stage_key"]): r["position"] for r in cur.fetchall()}


def _missing_out(keys: list[str], deal: bool = False) -> list[dict]:
    return [{"key": k, "label": "SQL Date (negocio)" if deal and k == "sql_date" else _gap_label(k)} for k in keys]


def contact_gaps(cur, contact_id: int) -> list[dict]:
    """Para la ficha del contacto: [{metric, metric_label, missing: [{key, label}]}]."""
    rows = _contact_candidates(cur, contact_id)
    if not rows:
        return []
    return [{"metric": g["metric"], "metric_label": GAP_METRICS[g["metric"]], "missing": _missing_out(g["missing"])}
            for g in _contact_gaps(rows[0], _bdr_emails(cur))]


def deal_gaps(cur, deal_id: int) -> list[dict]:
    """Para la ficha del negocio (staff): SQL Date faltante con su sugerencia."""
    out = [_association_gap(r) for r in _unassociated_deals(cur, deal_id)]
    rows = _deal_candidates(cur, deal_id)
    g = _deal_gap(rows[0], _sql_stage_range(cur), _stage_positions(cur), _bdr_emails(cur)) if rows else None
    if g:
        out.append({"metric": "sql", "metric_label": GAP_METRICS["sql"], "missing": _missing_out(g["missing"], deal=True),
                    "suggestion": g["suggestion"]})
    return out


def metric_gaps(cur, email: str | None = None, with_deals: bool = True) -> dict:
    """Bandeja «Faltan datos»: todo lo que no cuenta por un campo vacío. Con `email`, sólo lo
    atribuido a esa persona (lo que ve una BDR). `with_deals`: los negocios, sólo staff."""
    bdrs = _bdr_emails(cur)
    rows = []
    for r in _contact_candidates(cur):
        for g in _contact_gaps(r, bdrs):
            rows.append({"kind": "contact", "metric": g["metric"], "metric_label": GAP_METRICS[g["metric"]],
                         "contact_id": r["contact_id"], "name": r["name"], "email": r["email"],
                         "company_id": r["company_id"], "company_name": r["company_name"], "date": g["date"],
                         "attributed_to": g["attributed_to"], "missing": _missing_out(g["missing"])})
    if with_deals:
        ranges, positions = _sql_stage_range(cur), _stage_positions(cur)
        for r in _deal_candidates(cur):
            g = _deal_gap(r, ranges, positions, bdrs)
            if g:
                rows.append({"kind": "deal", "metric": "sql", "metric_label": GAP_METRICS["sql"],
                             "deal_id": r["deal_id"], "name": r["name"], "stage_label": r["stage_label"],
                             "company_id": r["company_id"], "company_name": r["company_name"], "date": g["date"],
                             "attributed_to": g["attributed_to"], "missing": _missing_out(g["missing"], deal=True),
                             "suggestion": g["suggestion"]})
        # Negocios sin empresa: en la bandeja sin los Closed Lost (129 al 2026-12-03, ruido);
        # en la ficha del negocio el aviso sale siempre (deal_gaps).
        for r in _unassociated_deals(cur):
            if r["stage_key"] == "closed_lost" or _day(r["created_at"]) < GAPS_SINCE.isoformat():
                continue
            # Lo de Mia / Valentina tampoco va en la bandeja (sí en la ficha del negocio).
            if r["scheduled_by"] in VINTTI_AI_PEOPLE:
                continue
            g = _association_gap(r)
            rows.append({"kind": "deal", "metric": "association", "metric_label": g["metric_label"],
                         "deal_id": r["deal_id"], "name": r["name"], "stage_label": r["stage_label"],
                         "company_id": None, "company_name": None, "date": _day(r["created_at"]),
                         "attributed_to": r["scheduled_by"], "missing": g["missing"], "suggestion": g["suggestion"]})
    if email:
        e = email.strip().lower()
        rows = [x for x in rows if x["attributed_to"] == e]
    people = sorted({x["attributed_to"] for x in rows if x["attributed_to"]})
    names = dict(zip(people, _names(cur, people))) if people else {}
    for x in rows:
        x["attributed_name"] = names.get(x["attributed_to"]) if x["attributed_to"] else None
    rows.sort(key=lambda x: (x["date"] or ""), reverse=True)
    return {"rows": rows, "metrics": GAP_METRICS, "since": GAPS_SINCE.isoformat()}
