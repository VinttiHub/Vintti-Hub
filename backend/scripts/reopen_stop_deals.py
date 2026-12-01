#!/usr/bin/env python3
"""Reabre los negocios que la regla vieja «Stop → Closed Lost» cerró (decisión de la owner,
2026-12-01: Stop es pausa). Los vuelve a la etapa anterior según su evento de etapa y les
pone el Lead Life (Deal) de esa etapa (`deals.LEAD_LIFE_BY_STAGE`).

CORRER DESPUÉS DE DEPLOYAR el cambio de `deals.HUB_TO_DEAL_STAGE`: con el código viejo,
`reflect()` (cada 30 min) los vuelve a cerrar.

No llama a `after_stage` ni a `deal_to_hub`: reabrir no tiene que mover la opp ni mandar el
Slack de Sourcing. Al 2026-12-01 es 1 negocio (381, Light Your Home: nda_signed).

    cd backend
    python scripts/reopen_stop_deals.py           # en seco
    python scripts/reopen_stop_deals.py --apply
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
from prospecting import store  # noqa: E402
from prospecting.deals import LEAD_LIFE_BY_STAGE  # noqa: E402


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()
    conn = get_connection()
    try:
        with conn:
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cur.execute(
                """
                SELECT d.id, d.name, d.company_id, d.stage_key,
                       (SELECT e.old_value FROM prospect_company_events e
                         WHERE e.deal_id = d.id AND e.field = 'stage' AND e.new_value = 'closed_lost'
                           AND e.source = 'opportunity'
                         ORDER BY e.at DESC LIMIT 1) AS antes
                  FROM prospect_deals d JOIN opportunity o ON o.opportunity_id = d.opportunity_id
                 WHERE LOWER(BTRIM(o.opp_stage)) = 'stop' AND d.stage_key = 'closed_lost' AND NOT d.is_dummy
                """
            )
            rows = cur.fetchall()
            for r in rows:
                print(f"negocio {r['id']} ({r['name']}): closed_lost -> {r['antes'] or '(sin etapa anterior: se deja)'}")
                if not args.apply or not r["antes"]:
                    continue
                cur.execute(
                    "UPDATE prospect_deals SET stage_key = %s, updated_at = NOW(), "
                    "props = COALESCE(props, '{}'::jsonb) || jsonb_build_object('lead_life_deal', %s::text) "
                    "WHERE id = %s",
                    (r["antes"], LEAD_LIFE_BY_STAGE.get(r["antes"]), r["id"]),
                )
                store.log_event(cur, r["company_id"], "stop_no_es_closed_lost", None, "stage",
                                "closed_lost", r["antes"], deal_id=r["id"])
            if not args.apply:
                print("(en seco: no se escribió nada)")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
