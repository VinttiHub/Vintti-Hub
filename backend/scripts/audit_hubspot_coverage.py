#!/usr/bin/env python3
"""Auditoría completa Hub ↔ HubSpot (contactos, negocios, empresas). SÓLO LECTURA.
Lógica en `prospecting/hubspot_audit.py`. Deja en --out un JSON por objeto + diferencias.csv.

    cd backend
    python scripts/audit_hubspot_coverage.py --out /tmp/auditoria --only contacts,deals
    python scripts/audit_hubspot_coverage.py --out /tmp/auditoria --only companies   # ~165 k, tarda
"""
from __future__ import annotations

import argparse
import csv
import json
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
from prospecting import hubspot_audit  # noqa: E402
from utils.hubspot import HubSpotClient  # noqa: E402

RUNNERS = {"contacts": hubspot_audit.audit_contacts, "deals": hubspot_audit.audit_deals,
           "companies": hubspot_audit.audit_companies}


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True)
    ap.add_argument("--only", default="contacts,deals,companies")
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    client = HubSpotClient()
    for obj in args.only.split(","):
        conn = get_connection()
        try:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            print(f"== {obj}", flush=True)
            rep = RUNNERS[obj](cur, client, log=lambda m: print(m, flush=True))
        finally:
            conn.rollback()
            conn.close()
        lines = rep.pop("lineas")
        with (out / f"{obj}_diferencias.csv").open("w", newline="", encoding="utf-8") as fh:
            w = csv.DictWriter(fh, fieldnames=["objeto", "hub_id", "hubspot_id", "nombre", "campo", "tipo", "hub", "hubspot"])
            w.writeheader()
            w.writerows(lines)
        (out / f"{obj}.json").write_text(json.dumps(rep, indent=2, ensure_ascii=False, default=str), encoding="utf-8")
        print(json.dumps({k: rep[k] for k in ("conteos", "campos_mapeados")}, indent=1, ensure_ascii=False, default=str))
        print("sin campo en el Hub (top 25):")
        for x in rep["propiedades_hubspot_sin_campo_en_el_hub"][:25]:
            print(f"  {x['registros_con_valor']:>7}  {x['propiedad']}  ({x['label']})")
    print(f"\nJSON en {out}")


if __name__ == "__main__":
    main()
