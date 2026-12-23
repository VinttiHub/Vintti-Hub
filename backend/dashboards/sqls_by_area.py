"""SQLs by Area — sub-pestaña «SQLs» del Management Dashboard (docs/dashboard.html).

Todos los SQLs de la empresa en un solo panel, partidos por área. Devuelve FILAS a nivel
registro (como los Paneles de Prospecting): el front agrupa por período y por área, así la
barra, la celda y el detalle salen de las mismas filas.

Áreas (decisión de la owner, 2026-12-14):
  - Sales / MKT / Otros: la fuente de la pestaña Sales del dashboard, la tabla `account`
    (una fila por cuenta, fecha = `SQL_ANCHOR` de `_sql_anchor.py`, sin cuentas internas) pero de
    TODAS las cuentas, sin el filtro Outbound + Mariano/Bahía. El área sale del **Conversion
    Channel** de la cuenta (no del Origin): «Outbound…» = Sales, canales de marketing = MKT, el
    resto (Referral, Import, NA, Other, vacío) = Otros. (La 1ª versión leía Prospecting; la owner
    pidió la fuente del dashboard: Prospecting daba 239 SQLs en 2026 contra 217 de `account`.)
    Cada fila trae además `origin` y `area_origin` (misma `area_of()` aplicada al Origin): el
    selector «Conversion Channel | Origin» del front elige cuál de las dos áreas usar.
    Si la cuenta tiene negocio en Prospecting, el canal, el Origin y la SQL Date (desde el corte) salen del
    negocio, porque la cuenta guarda los del día en que se creó (ver `_sql_rows`).
  - AM: la regla de la card «New opportunities by AM» (`datasets/new_opps_am_detail.py`).
    Si cambia una de las dos reglas de origen, revisar ésta.
"""
from __future__ import annotations

from datetime import date

from dashboards.datasets._am_scope import am_history
from dashboards.datasets._sql_anchor import SQL_ANCHOR, SQL_CUTOVER
from prospecting.panels import _person_name_sql

AREAS = ("AM", "Sales", "MKT", "Otros")

# Conversion Channel → MKT (opciones de `prospecting/contact_fields.py`).
MKT_CHANNELS = (
    "website organic", "social media", "ai", "webinar", "paid media", "event",
    "email marketing", "newsletter", "press action",
)


def area_of(channel) -> str:
    """Área de un Conversion Channel o de un Origin (misma regla para los dos)."""
    c = (channel or "").strip().lower()
    if c.startswith("outbound"):
        return "Sales"
    if c in MKT_CHANNELS:
        return "MKT"
    return "Otros"


def _names(cur, emails) -> dict:
    emails = sorted(emails)
    if not emails:
        return {}
    cur.execute(
        f"SELECT e, {_person_name_sql('e')} AS name FROM UNNEST(%s::text[]) AS t(e)",
        (emails,),
    )
    return {r["e"]: r["name"] for r in cur.fetchall()}


def _am_rows(cur, date_from: date, date_to: date) -> list:
    """Misma regla que `new_opps_am_detail.query()`, con el rango Desde/Hasta."""
    cur.execute(
        """
        SELECT o.opportunity_id,
               COALESCE(a.client_name, '')            AS client_name,
               COALESCE(o.opp_position_name, '')      AS position_name,
               COALESCE(o.opp_model, '')              AS opp_model,
               COALESCE(o.opp_stage, '')              AS stage,
               LOWER(TRIM(o.opp_sales_lead))          AS am_email,
               COALESCE(NULLIF(o.nda_signature_or_start_date::text, '')::date,
                        NULLIF(o.opp_close_date::text, '')::date) AS opened
          FROM opportunity o
          LEFT JOIN account a ON a.account_id = o.account_id
         WHERE o.opp_type = 'New'
           AND COALESCE(a.vintti_internal, FALSE) = FALSE
           AND TRIM(LOWER(o.opp_stage)) <> 'closed lost'
           AND TRIM(LOWER(o.opp_sales_lead)) = ANY(%s)
           AND COALESCE(NULLIF(o.nda_signature_or_start_date::text, '')::date,
                        NULLIF(o.opp_close_date::text, '')::date) BETWEEN %s AND %s
         ORDER BY opened, o.opportunity_id
        """,
        (list(am_history()), date_from, date_to),
    )
    rows = [dict(r) for r in cur.fetchall()]
    names = _names(cur, {r["am_email"] for r in rows if r["am_email"]})
    out = []
    for r in rows:
        d = r["opened"].isoformat() if r["opened"] else None
        out.append({
            "area": "AM",
            "date": d,
            "who": r["client_name"],
            "what": r["position_name"],
            "model": r["opp_model"],
            "stage": r["stage"],
            "channel": "",
            "origin": "",
            "area_origin": "AM",
            "owner": names.get(r["am_email"], r["am_email"] or ""),
            "opportunity_id": r["opportunity_id"],
        })
    return out


def _sql_rows(cur, date_from: date, date_to: date) -> list:
    """Cuentas del CRM con SQL en el rango: la fuente de la pestaña Sales del dashboard.

    La cuenta guarda el canal y la SQL Date del momento en que se creó (y la SQL Date sólo se
    escribe si estaba vacía), así que si después corrigen el canal o mueven la reunión en el
    negocio de Prospecting, la cuenta queda vieja (caso The Type Founders, 2026-12-15: cuenta
    Website Organic / 3-dic, negocio Outbound / 9-dic). Por eso, si la cuenta tiene negocio:
      - canal = Conversion Channel del contacto del negocio, si no el del negocio, si no el de la cuenta;
      - Origin = misma precedencia (contacto del negocio, negocio, `account.where_come_from`);
      - fecha = si el ancla de la cuenta es desde el corte, la mínima SQL Date (desde el corte) de
        sus negocios (misma regla que `_mkt_sql_anchor.py`). Antes del corte no cambia nada.
    """
    cur.execute(
        f"""
        WITH acc AS (
            SELECT a.*, {SQL_ANCHOR} AS anchor
              FROM account a
             WHERE {SQL_ANCHOR} IS NOT NULL
               AND COALESCE(a.vintti_internal, FALSE) = FALSE
        ),
        deal_sql AS (
            SELECT d.account_id, MIN(NULLIF(d.props->>'sql_date', '')::date) AS sql_d
              FROM prospect_deals d
             WHERE d.account_id IS NOT NULL AND NOT d.is_dummy
               AND NULLIF(d.props->>'sql_date', '')::date >= DATE '{SQL_CUTOVER}'
             GROUP BY d.account_id
        ),
        fixed AS (
            SELECT acc.*,
                   CASE WHEN acc.anchor >= DATE '{SQL_CUTOVER}' AND ds.sql_d IS NOT NULL
                        THEN ds.sql_d ELSE acc.anchor END AS sql_d
              FROM acc
              LEFT JOIN deal_sql ds ON ds.account_id = acc.account_id
        )
        SELECT f.account_id,
               COALESCE(f.client_name, '')                                      AS client_name,
               TRIM(CONCAT_WS(' ', NULLIF(f.name, ''), NULLIF(f.surname, '')))  AS contact,
               COALESCE(NULLIF(TRIM(f.mail), ''), '')                           AS email,
               COALESCE(pd.channel, NULLIF(TRIM(f.conversion_channel), ''))     AS channel,
               COALESCE(pd.origin, NULLIF(TRIM(f.where_come_from), ''))        AS origin,
               COALESCE(NULLIF(TRIM(f.account_status), ''), '')                 AS stage,
               LOWER(NULLIF(TRIM(f.account_manager), ''))                       AS seller,
               f.sql_d
          FROM fixed f
          LEFT JOIN LATERAL (
              SELECT COALESCE(NULLIF(TRIM(ct.props->>'conversion_channel'), ''),
                              NULLIF(TRIM(d.props->>'conversion_channel'), '')) AS channel,
                     COALESCE(NULLIF(TRIM(ct.props->>'origin'), ''),
                              NULLIF(TRIM(d.props->>'origin'), '')) AS origin
                FROM prospect_deals d
                LEFT JOIN LATERAL (
                    SELECT c.props FROM prospect_deal_contacts dc
                      JOIN prospect_contacts c ON c.id = dc.contact_id AND NOT c.is_dummy
                     WHERE dc.deal_id = d.id
                     ORDER BY c.id LIMIT 1
                ) ct ON TRUE
               WHERE d.account_id = f.account_id AND NOT d.is_dummy
               ORDER BY NULLIF(d.props->>'sql_date', '')::date NULLS LAST, d.id DESC
               LIMIT 1
          ) pd ON TRUE
         WHERE f.sql_d BETWEEN %s AND %s
         ORDER BY f.sql_d, f.client_name
        """,
        (date_from, date_to),
    )
    rows = [dict(r) for r in cur.fetchall()]
    names = _names(cur, {r["seller"] for r in rows if r["seller"]})
    out = []
    for r in rows:
        out.append({
            "area": area_of(r["channel"]),
            "date": r["sql_d"].isoformat() if r["sql_d"] else None,
            "who": r["client_name"],
            "what": r["contact"] or r["email"] or "",
            "model": "",
            "stage": r["stage"],
            "channel": r["channel"] or "",
            "origin": r["origin"] or "",
            "area_origin": area_of(r["origin"]),
            "owner": names.get(r["seller"], r["seller"] or ""),
            "account_id": r["account_id"],
        })
    return out


def rows(cur, date_from: date, date_to: date) -> dict:
    am = _am_rows(cur, date_from, date_to)
    sqls = _sql_rows(cur, date_from, date_to)
    return {
        "rows": sorted(am + sqls, key=lambda r: (r["date"] or "", r["area"])),
        "areas": list(AREAS),
        "definition": {
            "mkt_channels": list(MKT_CHANNELS),
            "sql_cutover": SQL_CUTOVER,
        },
    }
