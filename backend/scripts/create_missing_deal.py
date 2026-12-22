#!/usr/bin/env python3
"""Crea el negocio que «Meeting Scheduled --> Deal created» (#13) no creó (2026-12-22).

Para un contacto que volvió a agendar con sus negocios anteriores cerrados (caso Bramh Gupta: el
workflow sólo miraba quién *pasa* a cumplir; ver `settings.rebook` en engine.py). Usa la acción
«Crear negocio» del propio workflow: mismo nombre, pipeline, etapa y dueño. No inscribe a nadie en
workflows del Hub, ni ahora ni en el cron. El negocio viaja a HubSpot con el envío normal.
Se niega si el contacto no tiene empresa, no tiene una reunión futura o ya tiene un negocio abierto.

En seco por defecto.

    cd backend
    python scripts/create_missing_deal.py --contact 3056 [--apply]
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
from prospecting import deals as D  # noqa: E402
from prospecting import engine, prop_sync, workflows  # noqa: E402
from prospecting.rules import parse_datetime  # noqa: E402

SOURCE = "create_missing_deal"
WORKFLOW_ID = 13


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--contact", type=int, required=True)
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()

    conn = get_connection()
    if not args.apply:
        conn.set_session(readonly=True)
    cur = conn.cursor(cursor_factory=RealDictCursor)
    if args.apply:
        cur.execute("SELECT id FROM prospect_contacts WHERE id = %s FOR UPDATE", (args.contact,))
    now = engine.utcnow()
    ct = engine.load_contact(cur, args.contact)
    if ct is None:
        sys.exit("Ese contacto no existe.")
    meeting = parse_datetime(ct.get("meeting_datetime"))
    print(f"Contacto #{ct['id']} {ct.get('first_name')} {ct.get('last_name')} · empresa {ct.get('company_id')} · "
          f"reunión {meeting} · Lead Life {ct.get('lead_life')}")
    if not ct.get("company_id"):
        sys.exit("No tiene empresa asociada: asociársela primero.")
    if meeting is None or meeting <= now:
        sys.exit("No tiene una reunión futura: revisar a mano.")
    is_open = prop_sync._open_deals_of_contact(cur, args.contact)
    if is_open:
        sys.exit(f"Ya tiene un negocio abierto: {[d['id'] for d in is_open]}.")

    wf = workflows.get_workflow(cur, WORKFLOW_ID)
    want = "vintti_ai" if ct.get("vintti_ai") else "hiring"
    action = next((n["action"] for n in wf["steps"]["nodes"].values()
                   if (n.get("action") or {}).get("type") == "create_deal" and n["action"]["pipeline_key"] == want), None)
    if action is None:
        sys.exit(f"«{wf['name']}» no tiene una acción que cree negocios en {want}.")
    name = engine.render_tokens(cur, action.get("name") or "", ct, "contact").strip()
    if not name:
        sys.exit("El nombre del negocio quedaría vacío.")
    data = {"name": name[:255], "pipeline_key": want, "stage_key": action["stage_key"],
            "owner_email": action.get("owner_email"), "company_id": ct["company_id"], "contact_ids": [ct["id"]]}
    print(f"→ negocio {data}")
    if not args.apply:
        print("En seco: no se escribió nada.")
        return

    companies = {ct["company_id"]}
    before = engine.filter_snapshot(cur, companies, [args.contact], now)
    with engine.silenced():
        deal = D.create_deal(cur, data, None, source=SOURCE, is_dummy=bool(ct["is_dummy"]), check_required=False)
    n = engine.absorb_new_matches(cur, before, companies, [args.contact], now)
    if deal.get("sql_date"):
        conn.rollback()
        sys.exit(f"El negocio nació con SQL Date {deal['sql_date']} (¿heredada?): no se guardó.")
    conn.commit()
    print(f"Listo: negocio #{deal['id']}. Workflows del Hub silenciados: {n}.")


if __name__ == "__main__":
    main()
