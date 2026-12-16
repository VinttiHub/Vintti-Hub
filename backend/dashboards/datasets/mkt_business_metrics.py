"""Marketing · Métricas de negocio — strip de KPIs company-wide (sin outbound).

Una sola fila con los totales del período seleccionado (semana / mes / q / anio)
y su variación vs el MISMO span del período anterior (MTD vs MTD, YTD vs YTD, etc.):

  - sqls         → contactos que ALCANZARON la etapa SQL (AE) en HubSpot, anclados
                   por `meeting_date___time` (la fecha REAL del meeting = cuando se
                   volvió SQL; NO la de agendamiento), en el período. Desde el
                   2026-10-05, la SQL Date del deal (ver `_mkt_sql_anchor.py`). Misma
                   definición que mkt_sqls_by_origin / mkt_sqls_by_origin_detail.
  - new_clients  → cuentas con su PRIMER Close Win (opp_close_date) en el período.
  - close_rate   → win rate por cliente de lo decidido (cierre en el período):
                   Close Win ÷ (Close Win + solo Closed Lost), a nivel cuenta.
  - net_rev      → fee de Vintti (Staffing ho.fee + Recruiting ho.revenue) de los
                   Close Win cerrados en el período.

Deltas: sqls/new_clients/net_rev en % de cambio; close_rate en puntos (pp).

Marketing-scope: excluye outbound/connected inbox/referral, igual que el resto del tab.

Es un dataset `compute` (no `query`) porque `sqls` se calcula en vivo desde HubSpot;
el resto de los KPIs se siguen calculando con SQL sobre Postgres dentro del mismo
compute (patrón de mkt_leads_by_channel_history.py).
"""
from __future__ import annotations

import os
from calendar import monthrange
from datetime import date, timedelta

from .mkt_sqls_by_origin import period_bounds, LABEL_SEMANA_VENCIDA
from ._mkt_range import LABEL_RANGO
from ._marketing_scope import is_marketing_mql_source, is_non_marketing_origin

# Definición de SQL: `_mkt_sql_anchor.sql_date_of` (etapa ALCANZADA SQL (AE)+; desde el
# 2026-10-05 también un deal que pasó por el stage SQL, aunque se haya perdido).
# Valores exactos de lead_life para acotar el search en HubSpot.
_IN_VALUES = ["MQL (AE)", "SQL (AE)", "Active Client", "Inactive Client", "Closed Lost"]


def _minus_months(d: date, n: int) -> date:
    total = (d.year * 12 + (d.month - 1)) - n
    y, m = divmod(total, 12)
    m += 1
    day = min(d.day, monthrange(y, m)[1])
    return date(y, m, day)


def _prev_bounds(ini: date, fin: date, label: str) -> tuple[date, date]:
    """Período anterior con EXACTAMENTE el mismo span (comparación justa MTD/YTD/...).

    R11 sub-D: antes desplazaba `ini` y `fin` por separado con clamping de día
    (`_minus_months`), lo que daba spans desiguales en bordes de meses de 30/31 días
    (p.ej. jun 15→30 = 16d vs may 15→31 = 17d). Ahora se ancla SOLO el inicio un
    período atrás y el fin = inicio + (fin-ini), garantizando la misma cantidad de días.
    """
    span = fin - ini  # timedelta exacto
    if label == LABEL_RANGO:
        # Rango libre: el tramo del mismo largo inmediatamente anterior.
        p_ini = ini - (span + timedelta(days=1))
    elif label in ("Semana", LABEL_SEMANA_VENCIDA):
        p_ini = ini - timedelta(days=7)
    elif label == "Trimestre":
        p_ini = _minus_months(ini, 3)
    elif label == "Año":
        p_ini = _minus_months(ini, 12)
    else:  # Mes
        p_ini = _minus_months(ini, 1)
    return p_ini, p_ini + span


_MES_ABREV = ("ene", "feb", "mar", "abr", "may", "jun",
              "jul", "ago", "sep", "oct", "nov", "dic")


def _fmt_range(ini: date, fin: date) -> str:
    """'7-13 sep' | '31 ago - 6 sep' | '28 dic 2025 - 3 ene 2026'."""
    if ini.year != fin.year:
        return (f"{ini.day} {_MES_ABREV[ini.month - 1]} {ini.year} - "
                f"{fin.day} {_MES_ABREV[fin.month - 1]} {fin.year}")
    if ini.month != fin.month:
        return (f"{ini.day} {_MES_ABREV[ini.month - 1]} - "
                f"{fin.day} {_MES_ABREV[fin.month - 1]}")
    return f"{ini.day}-{fin.day} {_MES_ABREV[fin.month - 1]}"


def _hs_sql_counts(ini: date, fin: date, pini: date, pfin: date) -> tuple[int, int]:
    """SQLs (etapa alcanzada en HubSpot, ancla meeting_date___time = fecha real del
    meeting; desde el corte, la SQL Date del deal) para el período actual [ini, fin] y
    el anterior [pini, pfin]."""
    from utils.hubspot import HubSpotClient
    from routes.hubspot_routes import (
        _resolve_account_property_maps, _first_mapped_value,
    )

    lead_life_property = (os.environ.get("HUBSPOT_LEAD_LIFE_PROPERTY") or "lead_life").strip()
    # Ancla SQL = fecha REAL del meeting (`meeting_date___time`), no la de agendamiento.
    # Ver mkt_sqls_by_origin: becoming SQL = la reunión ocurrió.
    anchor = (
        os.environ.get("HUBSPOT_SQL_ANCHOR_PROPERTY")
        or os.environ.get("HUBSPOT_MEETING_DATETIME_PROPERTY")
        or "meeting_date___time"
    ).strip()

    client = HubSpotClient()
    pm = _resolve_account_property_maps(client)
    origin_prop = (pm.get("contacts") or {}).get("where_come_from") or "origin"

    contacts = client.search_contacts(
        [{"propertyName": lead_life_property, "operator": "IN", "values": _IN_VALUES}],
        extra_properties=[lead_life_property, anchor, origin_prop, "mql_source"],
    )

    # Desde el 2026-10-05 la fecha (y quién es SQL) la decide `_mkt_sql_anchor`.
    from ._mkt_sql_anchor import deal_sql_dates, sql_date_of
    deal_dates = deal_sql_dates(client)

    cur = prev = 0
    for c in contacts:
        props = c.get("properties") or {}
        d = sql_date_of(c, deal_dates, anchor, lead_life_property)
        if d is None:
            continue
        # Marketing-scope = denylist + import sobre origin (sin conversion_channel).
        if not is_marketing_mql_source((c.get("properties") or {}).get("mql_source")):
            continue
        # Excluir origins que no son marketing (Outbound = Sales), aunque el
        # mql_source diga inbound (contactos mal marcados en HubSpot).
        if is_non_marketing_origin(_first_mapped_value(pm, "where_come_from", contact=c)):
            continue
        if ini <= d <= fin:
            cur += 1
        elif pini <= d <= pfin:
            prev += 1
    return cur, prev


# KPIs no-SQL (new_clients, close_rate, net_rev) — Postgres. `sqls` ya NO sale de aquí.
_PG_SQL = """
    WITH first_close AS (
      SELECT o.account_id, MIN(NULLIF(o.opp_close_date::text, '')::date) AS fd
      FROM opportunity o
      WHERE TRIM(o.opp_stage) = 'Close Win'
        AND NULLIF(o.opp_close_date::text, '') IS NOT NULL
      GROUP BY o.account_id
    ),
    newc AS (
      SELECT
        COUNT(*) FILTER (WHERE fc.fd BETWEEN %(ci)s::date AND %(cf)s::date)::int AS cur,
        COUNT(*) FILTER (WHERE fc.fd BETWEEN %(pi)s::date AND %(pf)s::date)::int AS prev
      FROM first_close fc
      JOIN account a ON a.account_id = fc.account_id
      WHERE LOWER(TRIM(COALESCE(a.where_come_from, ''))) NOT IN ('outbound', 'connected inbox', 'referral', 'import')
        AND COALESCE(a.vintti_internal, FALSE) = FALSE
    ),
    dec AS (
      SELECT a.account_id,
        BOOL_OR(TRIM(o.opp_stage) = 'Close Win')
          FILTER (WHERE NULLIF(o.opp_close_date::text, '')::date BETWEEN %(ci)s::date AND %(cf)s::date) AS won_cur,
        BOOL_OR(TRIM(o.opp_stage) IN ('Close Win', 'Closed Lost'))
          FILTER (WHERE NULLIF(o.opp_close_date::text, '')::date BETWEEN %(ci)s::date AND %(cf)s::date) AS dec_cur,
        BOOL_OR(TRIM(o.opp_stage) = 'Close Win')
          FILTER (WHERE NULLIF(o.opp_close_date::text, '')::date BETWEEN %(pi)s::date AND %(pf)s::date) AS won_prev,
        BOOL_OR(TRIM(o.opp_stage) IN ('Close Win', 'Closed Lost'))
          FILTER (WHERE NULLIF(o.opp_close_date::text, '')::date BETWEEN %(pi)s::date AND %(pf)s::date) AS dec_prev
      FROM account a
      JOIN opportunity o ON o.account_id = a.account_id
      WHERE LOWER(TRIM(COALESCE(a.where_come_from, ''))) NOT IN ('outbound', 'connected inbox', 'referral', 'import')
        AND COALESCE(a.vintti_internal, FALSE) = FALSE
        AND TRIM(o.opp_stage) IN ('Close Win', 'Closed Lost')
        AND NULLIF(o.opp_close_date::text, '') IS NOT NULL
      GROUP BY a.account_id
    ),
    cr AS (
      SELECT
        ROUND(COUNT(*) FILTER (WHERE won_cur)::numeric * 100.0
              / NULLIF(COUNT(*) FILTER (WHERE dec_cur), 0), 1)::float AS cur,
        ROUND(COUNT(*) FILTER (WHERE won_prev)::numeric * 100.0
              / NULLIF(COUNT(*) FILTER (WHERE dec_prev), 0), 1)::float AS prev,
        -- Denominador expuesto a proposito: cuando close_rate viene NULL hay que
        -- poder decir si es "no cerro nada en el periodo" (den = 0, normal los
        -- primeros dias del mes) o una metrica rota. Sin esta columna el guion de
        -- la card es indistinguible de un bug.
        COUNT(*) FILTER (WHERE dec_cur)::int AS den_cur
      FROM dec
    ),
    -- LTV (avg meses activos por cliente de Staffing) — mismo bloque canonico que
    -- mkt_revenue_mix.py. El net revenue de Staffing se proyecta sobre la vida
    -- promedio del cliente (fee * LTV); Recruiting queda one-shot. Asi el KPI
    -- 'Net revenue' del strip reconcilia con la card Revenue mix y su detalle.
    ltv_base AS (
      SELECT c.candidate_id, c.account_id, c.start_d, c.end_d
      FROM (
        SELECT ho.candidate_id, ho.account_id,
          CASE WHEN ho.carga_active IS NOT NULL THEN ho.carga_active::date
               WHEN NULLIF(ho.start_date::text,'') IS NOT NULL THEN ho.start_date::date
               ELSE NULL END AS start_d,
          CASE WHEN ho.carga_inactive IS NOT NULL THEN ho.carga_inactive::date
               WHEN NULLIF(ho.end_date::text,'') IS NULL THEN NULL
               ELSE ho.end_date::date END AS end_d
        FROM hire_opportunity ho
        JOIN opportunity o ON o.opportunity_id = ho.opportunity_id
        LEFT JOIN account a ON a.account_id = ho.account_id
        WHERE ho.account_id IS NOT NULL
          AND o.opp_model = 'Staffing'
          AND COALESCE(a.vintti_internal, FALSE) = FALSE
      ) c
      WHERE c.start_d IS NOT NULL
    ),
    ltv_meses AS (
      SELECT DATE_TRUNC('month', gs)::date AS mes
      FROM generate_series(
        (SELECT MIN(start_d) FROM ltv_base),
        (SELECT MAX(COALESCE(end_d, CURRENT_DATE)) FROM ltv_base),
        INTERVAL '1 month'
      ) gs
    ),
    ltv_activos_mes AS (
      SELECT m.mes, b.account_id, COUNT(DISTINCT b.candidate_id) AS activos
      FROM ltv_meses m
      JOIN ltv_base b
        ON b.start_d < (m.mes + INTERVAL '1 month')
       AND (b.end_d IS NULL OR b.end_d >= m.mes)
      GROUP BY 1, 2
    ),
    ltv_duracion AS (
      SELECT account_id, COUNT(*) AS active_months
      FROM ltv_activos_mes
      WHERE activos > 0
      GROUP BY account_id
    ),
    ltv_months AS (
      SELECT COALESCE(ROUND(AVG(active_months)), 0)::int AS ltv
      FROM ltv_duracion
    ),
    rev_opp AS (
      SELECT o.opportunity_id, NULLIF(o.opp_close_date::text, '')::date AS cdte,
        COALESCE(SUM(CASE WHEN o.opp_model = 'Recruiting' THEN COALESCE(ho.revenue, 0)
                          ELSE COALESCE(ho.fee, 0) * (SELECT ltv FROM ltv_months) END), 0)::numeric AS rev
      FROM opportunity o
      JOIN account a ON a.account_id = o.account_id
      LEFT JOIN hire_opportunity ho ON ho.opportunity_id = o.opportunity_id
      WHERE TRIM(o.opp_stage) = 'Close Win' AND o.opp_model IN ('Staffing', 'Recruiting')
        AND COALESCE(a.vintti_internal, FALSE) = FALSE
        AND LOWER(TRIM(COALESCE(a.where_come_from, ''))) NOT IN ('outbound', 'connected inbox', 'referral', 'import')
        AND NULLIF(o.opp_close_date::text, '') IS NOT NULL
      GROUP BY o.opportunity_id, cdte
    ),
    nr AS (
      SELECT
        COALESCE(SUM(rev) FILTER (WHERE cdte BETWEEN %(ci)s::date AND %(cf)s::date), 0)::bigint AS cur,
        COALESCE(SUM(rev) FILTER (WHERE cdte BETWEEN %(pi)s::date AND %(pf)s::date), 0)::bigint AS prev
      FROM rev_opp
    )
    SELECT
      newc.cur                                     AS new_clients,
      cr.cur                                       AS close_rate,
      cr.den_cur                                   AS close_rate_denom,
      nr.cur                                       AS net_rev,
      CASE WHEN newc.prev > 0 THEN ROUND((newc.cur - newc.prev)::numeric * 100.0 / newc.prev)::float END        AS new_clients_delta,
      CASE WHEN cr.prev IS NOT NULL AND cr.cur IS NOT NULL THEN ROUND((cr.cur - cr.prev)::numeric)::float END    AS close_rate_delta,
      CASE WHEN nr.prev > 0 THEN ROUND((nr.cur - nr.prev)::numeric * 100.0 / nr.prev)::float END                 AS net_rev_delta
    FROM newc, cr, nr;
"""


def compute(filters: dict, *_args, **_kwargs) -> list[dict]:
    from db import get_connection

    ini, fin, label = period_bounds(filters)
    pini, pfin = _prev_bounds(ini, fin, label)

    # SQLs: definición HubSpot (etapa alcanzada), idéntica al embudo.
    sqls_cur, sqls_prev = _hs_sql_counts(ini, fin, pini, pfin)
    sqls_delta = (
        round((sqls_cur - sqls_prev) * 100.0 / sqls_prev) if sqls_prev > 0 else None
    )

    # Resto de KPIs: Postgres.
    conn = get_connection()
    try:
        cur = conn.cursor()
        cur.execute(_PG_SQL, {"ci": ini, "cf": fin, "pi": pini, "pf": pfin})
        cols = [c[0] for c in cur.description]
        row = cur.fetchone()
        cur.close()
        rec = dict(zip(cols, row)) if row else {}
    finally:
        conn.close()

    return [{
        "sqls": sqls_cur,
        "new_clients": rec.get("new_clients"),
        "close_rate": rec.get("close_rate"),
        "close_rate_denom": rec.get("close_rate_denom"),
        "net_rev": rec.get("net_rev"),
        "sqls_delta": float(sqls_delta) if sqls_delta is not None else None,
        "new_clients_delta": rec.get("new_clients_delta"),
        "close_rate_delta": rec.get("close_rate_delta"),
        "net_rev_delta": rec.get("net_rev_delta"),
        "period_label": label,
        # Rango real del periodo, ya formateado. Existe para que la UI pueda rotular
        # "Semana vencida (7-13 sep)" sin recalcular las bounds en JS y arriesgar que
        # la etiqueta diga una semana distinta de la que se conto.
        "period_range": _fmt_range(ini, fin),
    }]


DATASET = {
    "key": "mkt_business_metrics",
    "label": "Marketing · Métricas de negocio (strip KPIs, período)",
    "dimensions": [
        {"key": "period_label", "label": "Período", "type": "string"},
        {"key": "period_range", "label": "Rango del período", "type": "string"},
    ],
    "measures": [
        {"key": "sqls", "label": "SQLs totales", "type": "number"},
        {"key": "new_clients", "label": "New active clients", "type": "number"},
        {"key": "close_rate", "label": "Tasa de cierre", "type": "percent"},
        {"key": "close_rate_denom", "label": "Cuentas decididas (denom.)", "type": "number"},
        {"key": "net_rev", "label": "Net revenue", "type": "currency"},
        {"key": "sqls_delta", "label": "Δ SQLs", "type": "number"},
        {"key": "new_clients_delta", "label": "Δ Clients", "type": "number"},
        {"key": "close_rate_delta", "label": "Δ Tasa cierre (pp)", "type": "number"},
        {"key": "net_rev_delta", "label": "Δ Net revenue", "type": "number"},
    ],
    "default_filters": {"periodo": "mes"},
    "compute": compute,
}
