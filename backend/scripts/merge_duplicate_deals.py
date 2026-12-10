#!/usr/bin/env python3
"""Fusiona los negocios de Prospecting que quedaron duplicados (2026-11-24).

La lógica vive en `prospecting/deal_merge.py` (desde 2026-11-27 también corre sola al final de
cada sync de negocios). Este script es para correrla a mano.

Uso:
    cd backend
    python scripts/merge_duplicate_deals.py            # en seco: lista los pares
    python scripts/merge_duplicate_deals.py --apply
    python scripts/merge_duplicate_deals.py --days 90  # cuánto mirar hacia atrás (default 60)
    python scripts/merge_duplicate_deals.py --pair 612 651 [--apply]
        # fusión puntual: queda el primero, se borra el segundo. No exige que estén abiertos ni
        # dentro de la ventana (Powertranz, 2026-12-10: los dos ya estaban en Closed Lost).

Es idempotente: un par ya fusionado no vuelve a aparecer.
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
from prospecting import deal_merge  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--days", type=int, default=60)
    ap.add_argument("--pair", type=int, nargs=2, metavar=("KEEP", "DROP"))
    args = ap.parse_args()

    conn = get_connection()
    cur = conn.cursor(cursor_factory=RealDictCursor)
    if args.pair:
        _merge_pair(conn, cur, *args.pair, apply=args.apply)
        return
    r = deal_merge.run(cur, args.days, apply=args.apply)
    print(f"{r['pares']} pares {'(se fusionan)' if args.apply else '(en seco)'}\n")
    for line in r["detalle"]:
        print(line)
    for e in r["errores"]:
        print("ERROR:", e)
    if args.apply:
        conn.commit()
        print(f"\n{r['fusionados']}/{r['pares']} fusionados.")
    else:
        conn.rollback()
        print("\nEn seco: no se escribió nada. Correr con --apply para fusionar.")
    conn.close()


def _merge_pair(conn, cur, keep_id: int, drop_id: int, apply: bool) -> None:
    cur.execute("SELECT * FROM prospect_deals WHERE id = ANY(%s)", ([keep_id, drop_id],))
    rows = {r["id"]: dict(r) for r in cur.fetchall()}
    missing = [i for i in (keep_id, drop_id) if i not in rows]
    if missing or keep_id == drop_id:
        print("No existe el negocio:" if missing else "Son el mismo negocio:", missing or keep_id)
        conn.close()
        return
    keep, drop = rows[keep_id], rows[drop_id]
    for tag, d in (("queda", keep), ("se borra", drop)):
        print(f"{tag:9} #{d['id']} {d['name']!r} [{d['pipeline_key']}/{d['stage_key']}] "
              f"HubSpot={d.get('hubspot_deal_id') or '-'} opp={d.get('opportunity_id') or '-'} "
              f"creado {d['created_at']:%Y-%m-%d}")
    if keep["pipeline_key"] != drop["pipeline_key"]:
        print("\nOjo: están en pipelines distintos.")
    if keep.get("hubspot_deal_id") and drop.get("hubspot_deal_id"):
        print("\nLos dos tienen id de HubSpot: se pierde el del que se borra (y HubSpot lo volvería a traer). No se fusiona.")
        conn.close()
        return
    if keep.get("opportunity_id") and drop.get("opportunity_id"):
        print("\nLos dos tienen oportunidad del hub: no se fusiona.")
        conn.close()
        return
    if not apply:
        conn.rollback()
        print("\nEn seco: no se escribió nada. Correr con --apply para fusionar.")
        conn.close()
        return
    moved = deal_merge.merge(cur, keep, drop)
    conn.commit()
    print("\nFusionados · " + ("; ".join(moved) or "sin nada que mover"))
    conn.close()


if __name__ == "__main__":
    main()
