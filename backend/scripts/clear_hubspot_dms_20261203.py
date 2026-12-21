#!/usr/bin/env python3
"""Paso 2 del arreglo de «Date of Meeting Scheduled» (ver
`scripts/restore_meeting_scheduled_20261203.py`, que se corre ANTES con --apply).

El envío Hub → HubSpot rellena Date of Meeting Scheduled cuando HubSpot lo tiene vacío
(`hubspot_compare.CONTACT_FILL_ONLY`), así que la fecha mala del 2–3 dic pudo haber viajado a
HubSpot. Un vacío del Hub nunca borra HubSpot: hay que limpiarlo a mano.

Toma los contactos que reparó el paso 1 (eventos `source='repair_dms_20261203'`) y, si en
HubSpot `date_of_meeting_scheduled` sigue siendo la fecha mala, le pone el valor restaurado
(vacío = se borra). Si HubSpot tiene otra fecha (la buena, o una que cargó alguien), no la toca.

    cd backend
    python scripts/clear_hubspot_dms_20261203.py           # en seco: sólo lee HubSpot
    python scripts/clear_hubspot_dms_20261203.py --apply   # escribe en HubSpot
    python scripts/clear_hubspot_dms_20261203.py --repair-source repair_dms_20261221 [--apply]  # reincidencia 21/12
"""
from __future__ import annotations

import argparse
import os
import sys
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env"))

from psycopg2.extras import RealDictCursor  # noqa: E402

from db import get_connection  # noqa: E402
from utils.hubspot import HubSpotClient, HubSpotError  # noqa: E402

REPAIR_SOURCE = "repair_dms_20261203"
PROP = "date_of_meeting_scheduled"


def _hs_day(v) -> str:
    """HubSpot devuelve una fecha como 'YYYY-MM-DD' o como ms epoch (medianoche UTC)."""
    s = str(v or "").strip()
    if not s:
        return ""
    if s.isdigit():
        return datetime.fromtimestamp(int(s) / 1000, tz=timezone.utc).date().isoformat()
    return s[:10]


def main() -> int:
    ap = argparse.ArgumentParser(description="Limpia en HubSpot la Date of Meeting Scheduled mala del 2–3 dic")
    ap.add_argument("--repair-source", default=REPAIR_SOURCE,
                    help="source de los eventos del paso 1 (p. ej. repair_dms_20261221)")
    ap.add_argument("--apply", action="store_true", help="escribe en HubSpot (sin esto, en seco)")
    args = ap.parse_args()

    conn = get_connection()
    try:
        cur = conn.cursor(cursor_factory=RealDictCursor)
        cur.execute(
            """
            SELECT DISTINCT ON (e.contact_id) e.contact_id, e.old_value AS bad, e.new_value AS restored,
                   ct.email, ct.hubspot_contact_id
              FROM prospect_company_events e
              JOIN prospect_contacts ct ON ct.id = e.contact_id
             WHERE e.source = %s AND e.field = %s
               AND NULLIF(ct.hubspot_contact_id, '') IS NOT NULL
             ORDER BY e.contact_id, e.at DESC
            """,
            (args.repair_source, PROP),
        )
        rows = {str(r["hubspot_contact_id"]): dict(r) for r in cur.fetchall()}
    finally:
        conn.close()

    if not rows:
        print("No hay contactos reparados con id de HubSpot. ¿Se corrió el paso 1 con --apply?")
        return 0

    client = HubSpotClient()
    found = {str(c["id"]): c for c in client.batch_read("contacts", list(rows), [PROP])}
    updates, same, other, missing = [], 0, [], []
    for hs_id, r in rows.items():
        c = found.get(hs_id)
        if not c:
            missing.append(r["email"])
            continue
        hs_val = _hs_day((c.get("properties") or {}).get(PROP))
        bad, restored = str(r["bad"] or "")[:10], str(r["restored"] or "")[:10]
        if hs_val == restored:
            same += 1
        elif hs_val == bad:
            updates.append((hs_id, {PROP: restored}))
            print(f"  {r['email']:<38} HubSpot {hs_val} → {restored or '(vacío)'}")
        else:
            other.append(f"{r['email']} (HubSpot {hs_val or 'vacío'})")

    print(f"A corregir en HubSpot: {len(updates)} · ya bien: {same} · con otra fecha (no se tocan): "
          f"{len(other)} · no existen en HubSpot: {len(missing)}")
    for o in other:
        print("  OTRA FECHA:", o)

    if not args.apply:
        print("En seco: no se escribió nada en HubSpot. Repetir con --apply.")
        return 0

    try:
        client.batch_update("contacts", updates)
    except HubSpotError:
        for hs_id, props in updates:  # un registro inválido tumba el lote: de a uno
            try:
                client.batch_update("contacts", [(hs_id, props)])
            except HubSpotError as exc:
                print(f"  ERROR {hs_id}: {exc}")
    print(f"Aplicado en HubSpot: {len(updates)} contactos.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
