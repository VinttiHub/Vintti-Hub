"""Fecha de creación de los contactos = la de HubSpot (createdate) cuando es más vieja (2026-12-10).

Hasta hoy el sync de contactos creaba con NOW() (la hora del sync) y, al vincular un contacto
que ya existía en el Hub, conservaba la fecha del Hub aunque en HubSpot fuera anterior. El sync
ya lo hace bien en adelante; este script corrige los ya cargados leyendo `createdate` del
`raw_payload` guardado (sin llamar a la API). Sólo mueve la fecha hacia atrás: queda la más
antigua de las dos. No toca updated_at ni historial ni dispara workflows.

    python scripts/backfill_contact_created_at.py          # en seco: cuenta y muestra ejemplos
    python scripts/backfill_contact_created_at.py --apply
"""
from __future__ import annotations

import argparse
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
BACKEND = HERE.parent
sys.path.insert(0, str(BACKEND))

try:
    from dotenv import load_dotenv
    load_dotenv(BACKEND / ".env")
except Exception:
    pass

from psycopg2.extras import RealDictCursor  # noqa: E402

from db import get_connection  # noqa: E402

# createdate de HubSpot v3 es ISO 8601 ("2024-03-01T12:00:00.000Z"): se castea sólo si lo parece.
_CANDIDATES = """
    FROM prospect_contacts
   WHERE hubspot_contact_id IS NOT NULL
     AND raw_payload->>'createdate' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T'
     AND (raw_payload->>'createdate')::timestamptz < created_at
"""


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true", help="escribir (sin esto, en seco)")
    args = ap.parse_args()

    conn = get_connection()
    try:
        with conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cur.execute("SELECT COUNT(*) AS n " + _CANDIDATES)
            n = cur.fetchone()["n"]
            print(f"Contactos con createdate de HubSpot más vieja que la del Hub: {n}")
            cur.execute(
                "SELECT id, email, created_at, (raw_payload->>'createdate')::timestamptz AS hubspot "
                + _CANDIDATES + " ORDER BY id LIMIT 10"
            )
            for r in cur.fetchall():
                print(f"  #{r['id']} {r['email'] or '—'}: {r['created_at']:%Y-%m-%d} -> {r['hubspot']:%Y-%m-%d}")
            if not args.apply:
                print("En seco: no se escribió nada (usar --apply).")
                return
            cur.execute(
                "UPDATE prospect_contacts SET created_at = (raw_payload->>'createdate')::timestamptz "
                "WHERE id IN (SELECT id " + _CANDIDATES + ")"
            )
            print(f"Actualizados: {cur.rowcount}")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
