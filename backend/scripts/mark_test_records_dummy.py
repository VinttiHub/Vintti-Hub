#!/usr/bin/env python3
"""Marca como dummy los contactos y negocios de PRUEBA que quedaron como reales (2026-12-01,
pedido de la owner antes del envío Hub -> HubSpot: si no, el envío los crearía en HubSpot).

Lista explícita, revisada a mano (no por patrón: «testimonialhero», «sitestaff», «blinkstudio»
son clientes reales). NO se marcan: la empresa ROR (rorpartners.com, puede ser real), los
negocios «blink» y sus contactos (nicolas raijel / tomas bollini: nombres reales; el envío
igual no los recrea porque su id ya no existe en HubSpot).

    cd backend
    python scripts/mark_test_records_dummy.py          # en seco
    python scripts/mark_test_records_dummy.py --apply
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
try:
    from dotenv import load_dotenv
    load_dotenv(BACKEND / ".env")
except Exception:
    pass

from psycopg2.extras import RealDictCursor  # noqa: E402

from db import get_connection  # noqa: E402

CONTACT_IDS = [3195, 3659, 3661, 3662, 3664, 4201, 4422, 4532, 8018, 8020, 8899, 9342, 9343, 9372, 9374, 9430]
DEAL_IDS = [128, 329, 330, 360, 492, 509, 511, 515, 516, 518, 519, 520, 572]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()
    conn = get_connection()
    try:
        with conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cur.execute("SELECT id, email, first_name, last_name, is_dummy FROM prospect_contacts "
                        "WHERE id = ANY(%s) ORDER BY id", (CONTACT_IDS,))
            for r in cur.fetchall():
                print(f"contacto {r['id']:>5} {r['email']} ({r['first_name']} {r['last_name']}) dummy={r['is_dummy']}")
            cur.execute("SELECT id, name, stage_key, is_dummy FROM prospect_deals WHERE id = ANY(%s) ORDER BY id",
                        (DEAL_IDS,))
            for r in cur.fetchall():
                print(f"negocio  {r['id']:>5} {r['name']} [{r['stage_key']}] dummy={r['is_dummy']}")
            if not args.apply:
                print("(en seco: no se escribió nada)")
                return
            cur.execute("UPDATE prospect_contacts SET is_dummy = TRUE WHERE id = ANY(%s) AND NOT is_dummy",
                        (CONTACT_IDS,))
            nc = cur.rowcount
            cur.execute("UPDATE prospect_deals SET is_dummy = TRUE WHERE id = ANY(%s) AND NOT is_dummy", (DEAL_IDS,))
            print(f"marcados: {nc} contactos, {cur.rowcount} negocios")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
