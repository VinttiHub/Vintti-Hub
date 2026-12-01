from __future__ import annotations

from datetime import date, datetime
from ._now import today_ar
from ._am_scope import am_history


_AE_LEADS = ("bahia@vintti.com", "mariano@vintti.com")


def _sales_leads() -> tuple[str, ...]:
    """AE + quien tenga (o haya tenido) el rol AM. Antes eran 3 emails escritos
    dentro del SQL, con lara@vintti.com entre ellos."""
    return tuple(dict.fromkeys(_AE_LEADS + am_history()))


# Stages excluded from "pipeline": Deep Dive, NDA Sent, Close Win, Closed Lost y
# Stop (una opp frenada no está activa; decisión de la owner, 2026-12-01).
# Lo comparten active_pipeline, active_pipeline_detail y pipeline_cr_minus_churn.
# NOTE: `%` doubled to `%%` so psycopg2's pyformat parameter substitution
# doesn't interpret SQL ILIKE wildcards as format placeholders.
PIPELINE_EXCLUDE_STAGES_SQL = """
  AND opp_stage IS NOT NULL
  AND TRIM(opp_stage) <> ''
  AND opp_stage NOT ILIKE '%%deep dive%%'
  AND opp_stage NOT ILIKE '%%nda sent%%'
  AND opp_stage NOT ILIKE '%%close%%win%%'
  AND opp_stage NOT ILIKE '%%close%%lost%%'
  AND TRIM(opp_stage) <> 'Stop'
"""


def _parse_date(value: str | None) -> date | None:
    if not value:
        return None
    raw = str(value).strip()
    if not raw:
        return None
    parts = raw.split("-")
    try:
        if len(parts) == 3:
            return date(int(parts[0]), int(parts[1]), int(parts[2]))
        if len(parts) == 2:
            return date(int(parts[0]), int(parts[1]), 1)
    except (ValueError, TypeError):
        return None
    return None


# Pipeline a una fecha pasada. No hay historial de stages, así que se reconstruye
# con las dos fechas que sí hay: estaba abierta al corte si ya había firmado NDA
# (salió de Deep Dive / NDA Sent) y todavía no se había cerrado — o sigue abierta
# hoy, o se cerró (Win/Lost) DESPUÉS del corte. Aproximación: una opp reabierta
# no se distingue, y una abierta sin nda_signature_or_start_date no cuenta.
# Usa el alias `o` de opportunity y el parámetro %(corte)s.
PIPELINE_AT_CORTE_SQL = """
  AND NULLIF(o.nda_signature_or_start_date::text, '')::date <= %(corte)s::date
  AND o.opp_stage IS NOT NULL
  AND TRIM(o.opp_stage) <> ''
  AND (
    (     o.opp_stage NOT ILIKE '%%deep dive%%'
      AND o.opp_stage NOT ILIKE '%%nda sent%%'
      AND o.opp_stage NOT ILIKE '%%close%%win%%'
      AND o.opp_stage NOT ILIKE '%%close%%lost%%'
      AND TRIM(o.opp_stage) <> 'Stop')
    OR (
      (o.opp_stage ILIKE '%%close%%win%%' OR o.opp_stage ILIKE '%%close%%lost%%')
      AND NULLIF(o.opp_close_date::text, '')::date > %(corte)s::date
    )
  )
"""


def _end_of_month(d: date) -> date:
    nxt = date(d.year + (d.month == 12), d.month % 12 + 1, 1)
    return date.fromordinal(nxt.toordinal() - 1)


def resolve_corte(filters: dict) -> date:
    """corte > cutoff > hasta > fin del `mes` filtrado > hoy, topeado a hoy.
    El filtro Mes de la barra llega como `mes` (YYYY-MM), no como `corte`."""
    hoy = today_ar()
    corte = (
        _parse_date(filters.get("corte"))
        or _parse_date(filters.get("cutoff"))
        or _parse_date(filters.get("hasta"))
    )
    if corte is None:
        mes = _parse_date(filters.get("mes"))
        corte = _end_of_month(mes) if mes else hoy
    return min(corte, hoy)


def pipeline_filter_sql(corte: date) -> str:
    """Filtro de opps abiertas: el stage actual si el corte es hoy (mismo número
    de siempre), la reconstrucción por fechas si es un corte pasado."""
    if corte >= today_ar():
        return PIPELINE_EXCLUDE_STAGES_SQL
    return PIPELINE_AT_CORTE_SQL


def query(filters: dict, *_args, **_kwargs) -> tuple[str, dict]:
    corte = resolve_corte(filters)

    sql = f"""
        WITH params AS (
          SELECT
            %(corte)s::date                                AS corte_d,
            (%(corte)s::date - INTERVAL '29 days')::date   AS cr_ini
        ),
        pipeline AS (
          SELECT
            o.opp_model,
            o.opp_type,
            COALESCE(o.expected_revenue, 0)::numeric AS exp_rev
          FROM opportunity o
          LEFT JOIN account a ON a.account_id = o.account_id
          WHERE TRUE
            AND COALESCE(a.vintti_internal, FALSE) = FALSE
            {pipeline_filter_sql(corte)}
        ),
        closed AS (
          SELECT
            o.opp_model,
            TRIM(o.opp_stage) AS stage
          FROM opportunity o
          LEFT JOIN account a ON a.account_id = o.account_id
          CROSS JOIN params p
          WHERE TRIM(o.opp_stage) IN ('Close Win', 'Closed Lost', 'Close Lost')
            AND COALESCE(a.vintti_internal, FALSE) = FALSE
            AND o.opp_close_date IS NOT NULL
            AND NULLIF(o.opp_close_date::text, '')::date >= p.cr_ini
            AND NULLIF(o.opp_close_date::text, '')::date <= p.corte_d
            AND LOWER(COALESCE(TRIM(o.opp_sales_lead), '')) IN %(sales_leads)s
        ),
        win_rates AS (
          SELECT
            COUNT(*) FILTER (WHERE stage = 'Close Win')::numeric
              / NULLIF(COUNT(*) FILTER (
                  WHERE stage IN ('Close Win', 'Closed Lost', 'Close Lost')
                ), 0)                                                                AS win_rate_total,
            COUNT(*) FILTER (WHERE stage = 'Close Win' AND opp_model = 'Staffing')::numeric
              / NULLIF(COUNT(*) FILTER (
                  WHERE stage IN ('Close Win', 'Closed Lost', 'Close Lost')
                    AND opp_model = 'Staffing'
                ), 0)                                                                AS win_rate_staffing,
            COUNT(*) FILTER (WHERE stage = 'Close Win' AND opp_model = 'Recruiting')::numeric
              / NULLIF(COUNT(*) FILTER (
                  WHERE stage IN ('Close Win', 'Closed Lost', 'Close Lost')
                    AND opp_model = 'Recruiting'
                ), 0)                                                                AS win_rate_recruiting
          FROM closed
        ),
        agg AS (
          SELECT
            COUNT(*)::int                                                            AS pipeline_count,
            COUNT(*) FILTER (WHERE opp_model = 'Staffing')::int                      AS pipeline_count_staffing,
            COUNT(*) FILTER (WHERE opp_model = 'Recruiting')::int                    AS pipeline_count_recruiting,
            COUNT(*) FILTER (WHERE opp_type  = 'New')::int                           AS pipeline_count_new,
            COUNT(*) FILTER (WHERE opp_type  = 'Replacement')::int                   AS pipeline_count_replacement,
            COALESCE(SUM(exp_rev), 0)::bigint                                        AS pipeline_revenue
          FROM pipeline
        )
        SELECT
          (SELECT corte_d FROM params)                              AS corte,
          a.pipeline_count,
          a.pipeline_count_staffing,
          a.pipeline_count_recruiting,
          a.pipeline_count_new,
          a.pipeline_count_replacement,
          a.pipeline_revenue,
          ROUND((a.pipeline_revenue::numeric * COALESCE(w.win_rate_total, 0)), 0)::bigint
                                                                    AS pipeline_revenue_weighted,
          ROUND(COALESCE(w.win_rate_total, 0) * 100, 2)::float      AS win_rate_total_pct,
          ROUND(COALESCE(w.win_rate_staffing, 0) * 100, 2)::float   AS win_rate_staffing_pct,
          ROUND(COALESCE(w.win_rate_recruiting, 0) * 100, 2)::float AS win_rate_recruiting_pct
        FROM agg a
        CROSS JOIN win_rates w;
    """

    return sql, {"corte": corte, "sales_leads": _sales_leads()}


DATASET = {
    "key": "active_pipeline",
    "label": "Active Pipeline (count + weighted revenue)",
    "dimensions": [
        {"key": "corte", "label": "Corte", "type": "date"},
    ],
    "measures": [
        {"key": "pipeline_count", "label": "Opps abiertas", "type": "number"},
        {"key": "pipeline_count_staffing", "label": "Opps abiertas — Staffing", "type": "number"},
        {"key": "pipeline_count_recruiting", "label": "Opps abiertas — Recruiting", "type": "number"},
        {"key": "pipeline_count_new", "label": "Opps abiertas — New", "type": "number"},
        {"key": "pipeline_count_replacement", "label": "Opps abiertas — Replacement", "type": "number"},
        {"key": "pipeline_revenue", "label": "Pipeline revenue (bruto)", "type": "currency"},
        {"key": "pipeline_revenue_weighted", "label": "Pipeline revenue (weighted CR 30d)", "type": "currency"},
        {"key": "win_rate_total_pct", "label": "Win rate global 30d", "type": "percent"},
        {"key": "win_rate_staffing_pct", "label": "Win rate Staffing 30d", "type": "percent"},
        {"key": "win_rate_recruiting_pct", "label": "Win rate Recruiting 30d", "type": "percent"},
    ],
    "default_filters": {},
    "query": query,
}
