"""Rango libre Desde / Hasta del tab Marketing (2026-12-16).

Marketing tiene su propio selector de período (Semana / Mes / Q / Año). Este rango sólo
se lee con `periodo=rango`: el `desde`/`hasta` de la barra global de las otras pestañas
también viaja en cada request (el `state` del JS), y sin esta condición cargar un rango
en Sales cambiaría Marketing.

Fecha faltante: sin Hasta -> hoy; sin Desde -> 1-ene del año de Hasta (igual que
`_period.monthly_range`). Si vienen al revés, se invierten.
"""
from __future__ import annotations

from datetime import date

from ._now import today_ar
from ._period import _parse_d

LABEL_RANGO = "Rango"


def range_bounds(filters: dict):
    """(desde, hasta, "Rango") si `periodo=rango`, si no None."""
    p = str(filters.get("periodo") or filters.get("period") or "").strip().lower()
    if p != "rango":
        return None
    hasta = _parse_d(filters.get("hasta")) or today_ar()
    desde = _parse_d(filters.get("desde")) or date(hasta.year, 1, 1)
    if desde > hasta:
        desde, hasta = hasta, desde
    return desde, hasta, LABEL_RANGO
