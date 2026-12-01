#!/usr/bin/env python3
"""Pasada ÚNICA HubSpot -> Hub (2026-12-01, pedido de la owner antes de apagar el sync entrante):
rellena Origin y Conversion Channel de los negocios que en el Hub están VACÍOS y en HubSpot
tienen valor (~117 negocios en el chequeo). Nunca pisa un valor del Hub.

Escribe directo en `prospect_deals.props` + un evento por campo (source `hubspot_backfill`),
SIN pasar por `deals.update_deal`: Conversion Channel es política `common` en prop_sync y
propagarlo pisaría el canal de sus contactos. Esto sólo completa el negocio.

    cd backend
    python scripts/backfill_deal_channels_from_hubspot.py           # en seco
    python scripts/backfill_deal_channels_from_hubspot.py --apply
"""
from __future__ import annotations

import argparse
import sys
from collections import Counter
from pathlib import Path

BACKEND = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(BACKEND))
try:
    from dotenv import load_dotenv
    load_dotenv(BACKEND / ".env")
except Exception:
    pass

from psycopg2.extras import Json, RealDictCursor  # noqa: E402

from db import get_connection  # noqa: E402
from prospecting import hubspot_deals as hs_deals  # noqa: E402
from prospecting import store  # noqa: E402
from utils.hubspot import HubSpotClient  # noqa: E402

FIELDS = ["origin", "conversion_channel"]


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()
    client = HubSpotClient()
    conn = get_connection()
    try:
        cur = conn.cursor(cursor_factory=RealDictCursor)
        mapping = hs_deals.load_mapping(cur, client)
        cur.execute(
            "SELECT id, name, company_id, hubspot_deal_id, props FROM prospect_deals "
            "WHERE NOT is_dummy AND NULLIF(hubspot_deal_id, '') IS NOT NULL "
            "AND (NULLIF(props->>'origin', '') IS NULL OR NULLIF(props->>'conversion_channel', '') IS NULL)"
        )
        rows = cur.fetchall()
        conn.rollback()
        props = sorted({p for k in FIELDS for p in mapping.fields.get(k, [])})
        by_id = {str(x["id"]): x for x in client.batch_read("deals", [r["hubspot_deal_id"] for r in rows], props)}
        stats = Counter()
        for r in rows:
            rec = by_id.get(str(r["hubspot_deal_id"]))
            if rec is None:
                stats["no está en HubSpot"] += 1
                continue
            data, invalid, _ = mapping.map(rec)
            cur_props = r["props"] or {}
            patch = {k: data[k] for k in FIELDS
                     if k not in invalid and data.get(k) not in (None, "") and cur_props.get(k) in (None, "")}
            for k in invalid & set(FIELDS):
                stats[f"valor de HubSpot inválido: {k}"] += 1
            if not patch:
                continue
            for k, v in patch.items():
                stats[f"{k} = {v}"] += 1
            print(f"negocio {r['id']} ({r['name']}): {patch}")
            if args.apply:
                cur.execute("UPDATE prospect_deals SET props = COALESCE(props, '{}'::jsonb) || %s WHERE id = %s",
                            (Json(patch), r["id"]))
                for k, v in patch.items():
                    store.log_event(cur, r["company_id"], "hubspot_backfill", None, k, None, v, deal_id=r["id"])
                stats["negocios completados"] += 1
        if args.apply:
            conn.commit()
        else:
            print("(en seco: no se escribió nada)")
        for k, v in sorted(stats.items(), key=lambda x: -x[1]):
            print(f"  {v:>4}  {k}")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
