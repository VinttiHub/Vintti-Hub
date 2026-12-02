#!/usr/bin/env python3
"""Negocios Hub → HubSpot (lógica en `prospecting/hubspot_deals_push.py`).

En seco por defecto: no escribe ni en la base ni en HubSpot, muestra qué mandaría.
--apply sólo escribe si además está HUBSPOT_DEAL_PUSH_ENABLED=true.

Uso:
    cd backend
    python scripts/push_deals_to_hubspot.py --limit 200                 # en seco
    python scripts/push_deals_to_hubspot.py --deal-id 123            # uno, en seco
    HUBSPOT_DEAL_PUSH_ENABLED=true python scripts/push_deals_to_hubspot.py --deal-id 123 --apply
"""
from __future__ import annotations

import argparse
import json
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

from db import get_connection  # noqa: E402
from prospecting import hubspot_deals_push  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--deal-id", type=int)
    ap.add_argument("--limit", type=int, default=300)
    ap.add_argument("--out", help="archivo JSON donde dejar el reporte completo")
    args = ap.parse_args()
    conn = get_connection()
    try:
        rep = hubspot_deals_push.push(conn, dry_run=not args.apply, deal_id=args.deal_id,
                                         limit=args.limit, log=lambda m: print(m, flush=True))
    finally:
        conn.close()
    text = json.dumps(rep, indent=2, ensure_ascii=False, default=str)
    if args.out:
        Path(args.out).write_text(text, encoding="utf-8")
        print(json.dumps({k: rep[k] for k in rep if k != "muestra"}, indent=2, ensure_ascii=False, default=str))
        print(f"\nReporte completo en {args.out}")
    else:
        print(text)


if __name__ == "__main__":
    main()
