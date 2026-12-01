#!/usr/bin/env python3
"""Chequeo Hub vs HubSpot de contactos y negocios. SÓLO LECTURA: no escribe ni en la base
ni en HubSpot. La lógica vive en `prospecting/hubspot_compare.py`.

Deja en --out:
  resumen.json   conteos por categoría y por campo
  contactos.csv  una línea por diferencia (o por contacto que falta / sin email / id roto)
  negocios.csv   ídem para negocios

Uso:
    cd backend
    python scripts/compare_hub_hubspot.py --out /tmp/chequeo            # todo
    python scripts/compare_hub_hubspot.py --out /tmp/chequeo --limit 200
"""
from __future__ import annotations

import argparse
import csv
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
from prospecting import hubspot_compare  # noqa: E402


def _write_csv(path: Path, lines: list[dict]) -> None:
    cols = []
    for ln in lines:
        for k in ln:
            if k not in cols:
                cols.append(k)
    with path.open("w", newline="", encoding="utf-8") as fh:
        w = csv.DictWriter(fh, fieldnames=cols or ["sin_lineas"])
        w.writeheader()
        for ln in lines:
            w.writerow(ln)


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", required=True, help="carpeta donde dejar resumen.json y los CSV")
    ap.add_argument("--limit", type=int, default=None, help="sólo los primeros N de cada objeto")
    args = ap.parse_args()
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    conn = get_connection()
    try:
        report = hubspot_compare.compare(conn, limit=args.limit, log=lambda m: print(m, flush=True))
    finally:
        conn.close()

    summary = {"generado": report["generado"]}
    for obj in ("contactos", "negocios"):
        r = report[obj]
        _write_csv(out / f"{obj}.csv", r.pop("lineas"))
        summary[obj] = r
    (out / "resumen.json").write_text(json.dumps(summary, indent=2, ensure_ascii=False, default=str), encoding="utf-8")
    print(json.dumps(summary, indent=2, ensure_ascii=False, default=str))
    print(f"\nCSV en {out}")


if __name__ == "__main__":
    main()
