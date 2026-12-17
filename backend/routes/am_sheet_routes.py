"""Account Management → pestaña "AM" del Google Sheet de OKRs 2026.

Botón "Actualizar Sheet AM" (tab Account Management): calcula los valores ACTUALES de
las cards de ese tab y los escribe en la pestaña "AM" del Sheet de OKRs — columna =
semana en curso (última fecha ≤ hoy en la fila 1), fila = label "AMn: …" de la col A.
Gemelo de "Actualizar OKRs" y "Actualizar Sheet AE": usa el mismo motor
(`okr_snapshot_routes._build_tab_snapshot`), acá sólo cambian la pestaña y las métricas.

Layout de la pestaña (2026-12-17): fila 1 = `"" | Owner | Goal | fechas…`. Las fechas
viejas están en DD/MM ("13/01/2026") y desde octubre en MM/DD ("12/14/2026"): con
`date_format: "us"` las DD/MM inválidas se ignoran y las ambiguas viejas (p.ej. "9/2")
quedan antes que las de diciembre, así que la columna elegida es la correcta.
Filas manuales que el botón NO toca: AM1 NPS, AM7 Acciones, AM8 Referrals.

  POST /am/sheet-snapshot/preview  → calcula y devuelve celdas+valores SIN escribir.
  POST /am/sheet-snapshot/commit   → recalcula y ESCRIBE (email-gated).
  GET  /am/sheet-snapshot/debug    → pestañas + primeras filas, para un "no encontré la fila".
"""
from __future__ import annotations

import logging
import os

from flask import Blueprint, jsonify

from utils.sheets_utils import sheets_service, a1_quote
from routes.okr_snapshot_routes import (
    SPREADSHEET_ID as OKR_SPREADSHEET_ID,
    _require_editor, _asof_override, _list_tabs, _find_header_row,
    _build_tab_snapshot, _norm, today_ar,
)

bp = Blueprint("am_sheet", __name__, url_prefix="/am/sheet-snapshot")

SPREADSHEET_ID = os.getenv("AM_SHEET_SPREADSHEET_ID") or OKR_SPREADSHEET_ID

_CHURN = "Churn"
_CUENTAS = "Cuentas"
_RET = "Retención"
_CONV = "Conversión"

# Cada métrica = la card del tab Account Management con el MISMO data-chart y los
# mismos overrides (verificados contra dashboard.html). % en escala 0-100.
METRICS = [
    # Card "3 / 6m Churn" con el toggle en General (data-override-origen="all").
    {"key": "churn_m3", "match": "am2 churn m3", "obj": _CHURN,
     "dataset": "candidate_churn_window_summary", "field": "churn_real_pct", "reduce": "first",
     "fmt": "pct", "filters": {"origen": "all"}},
    {"key": "candidate_churn", "match": "am3 churn candidatos", "obj": _CHURN,
     "dataset": "candidate_churn_30d_summary", "field": "churn_real_pct", "reduce": "first",
     "fmt": "pct", "filters": {}},
    # Sólo Staffing, como la tile de Management › C&C Success y el KR5 de OKRs (pedido de
    # la owner, 2026-12-17). NO la card del tab AM, que es el Total (Staffing+Recruiting,
    # da más alto) y rompería la serie histórica de la fila.
    {"key": "clients_multi", "match": "am4 de clientes con", "obj": _CUENTAS,
     "dataset": "clients_multi_30d_summary", "field": "pct_percent", "reduce": "first",
     "fmt": "pct", "filters": {"modelo": "Staffing"}},
    # Card "CRR + GRR": bajo la etiqueta "CRR" la card muestra el campo grr_pct.
    {"key": "crr", "match": "am5 crr", "obj": _RET,
     "dataset": "crr_30d_summary", "field": "grr_pct", "reduce": "first",
     "fmt": "pct", "filters": {}},
    # Card "NRR", valor GMRR (data-override-metric="Revenue"). Con 2 decimales, como la
    # card (percent2) y como se carga a mano en el Sheet ("98,23%"); el resto va entero.
    {"key": "nrr_gmrr", "match": "am6 net revenue retention", "obj": _RET, "decimals": 2,
     "dataset": "nrr_30d_summary", "field": "nrr_pct", "reduce": "first",
     "fmt": "pct", "filters": {"metric": "Revenue"}},
    # New opportunities by AM, semana Lun–Dom anterior (mismo número que el KR5 de OKRs).
    {"key": "new_leads", "match": "am9 new leads", "obj": _CONV,
     "dataset": "new_opps_am_windows", "field": "opps_last_week", "reduce": "first",
     "fmt": "int", "filters": {}},
    {"key": "conversion_rate", "match": "am10 conversion rate", "obj": _CONV,
     "dataset": "lara_winrate_30d_summary", "field": "conversion_30d_pct", "reduce": "first",
     "fmt": "pct", "filters": {}},
]

TAB = {"key": "am", "date_format": "us", "metrics": METRICS}


def _pick_tab(titles):
    """La pestaña se llama exactamente "AM": match exacto, para no pegarle a otra hoja
    que contenga "am" en el nombre. Sin fallback."""
    for t in titles:
        if _norm(t) == "am":
            return t
    return None


def _build_snapshot():
    svc = sheets_service()
    titles = _list_tabs(svc, SPREADSHEET_ID)
    as_of = _asof_override()
    today = as_of or today_ar()
    tab = _pick_tab(titles)
    if not tab:
        snap = {"key": TAB["key"], "error": "no encontré la pestaña 'AM' en el spreadsheet",
                "cells": []}
    else:
        snap = _build_tab_snapshot(svc, tab, TAB, today, {}, as_of is not None,
                                   spreadsheet_id=SPREADSHEET_ID)
        snap["key"] = TAB["key"]
    cells = snap.get("cells", [])
    ok = [c for c in cells if "error" not in c]
    return {
        "spreadsheet_id": SPREADSHEET_ID,
        "today": today.isoformat(),
        "as_of": as_of.isoformat() if as_of else None,
        "tabs": [snap],
        "ok_count": len(ok),
        "error_count": len(cells) - len(ok),
    }


@bp.route("/preview", methods=["POST"])
def am_sheet_preview():
    gate = _require_editor()
    if gate:
        return gate
    try:
        snap = _build_snapshot()
    except Exception as exc:  # noqa: BLE001
        logging.exception("❌ am sheet preview failed")
        return jsonify({"error": str(exc)}), 500
    return jsonify({"ok": True, "mode": "preview", **snap}), 200


@bp.route("/commit", methods=["POST"])
def am_sheet_commit():
    gate = _require_editor()
    if gate:
        return gate
    try:
        snap = _build_snapshot()
        cells = [c for t in snap["tabs"] for c in t.get("cells", [])]
        good = [c for c in cells if "error" not in c and c.get("write_value") is not None]
        if not good:
            return jsonify({"error": "No hay celdas válidas para escribir", **snap}), 400
        updates = [{"range": f"{a1_quote(c['tab'])}!{c['cell']}", "values": [[c["write_value"]]]}
                   for c in good]
        sheets_service().spreadsheets().values().batchUpdate(
            spreadsheetId=SPREADSHEET_ID,
            body={"valueInputOption": "USER_ENTERED", "data": updates},
        ).execute()
    except Exception as exc:  # noqa: BLE001
        logging.exception("❌ am sheet commit failed")
        return jsonify({"error": str(exc)}), 500

    return jsonify({
        "ok": True, "mode": "commit",
        "cells_written": len(updates),
        "written": [{"tab": c["tab"], "cell": c["cell"], "label": c.get("label"),
                     "display": c.get("display")} for c in good],
        "skipped": [{"tab": c.get("tab"), "key": c["key"], "error": c.get("error")}
                    for c in cells if "error" in c],
    }), 200


@bp.route("/debug", methods=["GET"])
def am_sheet_debug():
    """Abrible en browser: /am/sheet-snapshot/debug?user_email=info@vintti.com"""
    gate = _require_editor()
    if gate:
        return gate
    try:
        svc = sheets_service()
        titles = _list_tabs(svc, SPREADSHEET_ID)
        tab = _pick_tab(titles)
        grid = []
        if tab:
            grid = svc.spreadsheets().values().get(
                spreadsheetId=SPREADSHEET_ID, range=f"{a1_quote(tab)}!A1:H40",
                valueRenderOption="FORMATTED_VALUE").execute().get("values", [])
        hr = _find_header_row(grid, TAB["date_format"], today_ar().year)
    except Exception as exc:  # noqa: BLE001
        logging.exception("❌ am sheet debug failed")
        return jsonify({"error": str(exc)}), 500
    return jsonify({
        "spreadsheet_id": SPREADSHEET_ID, "tabs": titles, "matched_tab": tab,
        "header_row": (hr + 1) if hr is not None else None,
        "preview": [[str(c) for c in (row[:8] if row else [])] for row in grid[:35]],
    }), 200
