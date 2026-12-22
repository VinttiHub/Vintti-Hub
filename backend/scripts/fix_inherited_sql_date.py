#!/usr/bin/env python3
"""Saca la SQL Date que un negocio heredó de otro negocio del mismo contacto (2026-12-22).

Hasta esa fecha `prop_sync.pull_into_deal` le copiaba a un negocio nuevo en Intro Call la SQL
Date de su contacto (= la de un negocio anterior); el envío la mandaba a HubSpot y una
automatización de HubSpot marcaba negocio y contacto como SQL (AE). Caso Gianluca Pavlovic.

En UN negocio y su contacto, en HubSpot y en el Hub:
- negocio: SQL Date vacía y Lead Life (Deal) = MQL (AE);
- contacto: Lead Life = MQL (AE). Su SQL Date (la de su primer SQL) no se toca.
No inscribe a nadie en workflows del Hub, ni ahora ni en el cron. Los de HubSpot no se controlan
desde acá. Se niega si el negocio ya llegó a SQL, si la fecha no la puso la copia automática, o
si otro negocio ABIERTO del contacto llegó a SQL.

Correr --apply DESPUÉS de deployar el arreglo de prop_sync. En seco por defecto.

    cd backend
    python scripts/fix_inherited_sql_date.py --deal 733 --contact 4688 [--apply]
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

from psycopg2.extras import Json, RealDictCursor  # noqa: E402

from db import get_connection  # noqa: E402
from prospecting import deals as D  # noqa: E402
from prospecting import engine, store  # noqa: E402

SOURCE = "fix_inherited_sql_date"
MQL, SQL = "MQL (AE)", "SQL (AE)"


def option_value(client, obj: str, prop: str, label: str) -> str:
    """Valor interno de una opción de HubSpot a partir de su etiqueta."""
    meta = next((p for p in client.get_properties(obj) if p["name"] == prop), None)
    if meta is None:
        sys.exit(f"HubSpot no tiene la propiedad {obj}.{prop}")
    for o in meta.get("options") or []:
        if label in (o.get("label"), o.get("value")):
            return o["value"]
    sys.exit(f"HubSpot: {obj}.{prop} no tiene la opción {label}")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--deal", type=int, required=True)
    ap.add_argument("--contact", type=int, required=True)
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()

    conn = get_connection()
    if not args.apply:
        conn.set_session(readonly=True)
    cur = conn.cursor(cursor_factory=RealDictCursor)
    lock = " FOR UPDATE OF d" if args.apply else ""
    cur.execute(
        "SELECT d.* FROM prospect_deals d JOIN prospect_deal_contacts dc ON dc.deal_id = d.id "
        "WHERE d.id = %s AND dc.contact_id = %s" + lock, (args.deal, args.contact))
    raw = cur.fetchone()
    if raw is None:
        sys.exit("Ese negocio no existe o no es de ese contacto.")
    deal, ct = D._flatten(raw), engine.load_contact(cur, args.contact)
    cur.execute("SELECT source, new_value FROM prospect_company_events WHERE deal_id = %s AND field = 'sql_date' "
                "ORDER BY at DESC, id DESC LIMIT 1", (args.deal,))
    ev = cur.fetchone()
    cur.execute(
        "SELECT d.* FROM prospect_deals d JOIN prospect_deal_contacts dc ON dc.deal_id = d.id "
        "WHERE dc.contact_id = %s AND d.id <> %s", (args.contact, args.deal))
    others = [D._flatten(r) for r in cur.fetchall()]

    print(f"Negocio #{deal['id']} {deal['name']} [{deal['stage_key']}] · SQL Date {deal.get('sql_date')} · "
          f"Lead Life {deal.get('lead_life_deal')}")
    print(f"Contacto #{ct['id']} {ct.get('first_name')} {ct.get('last_name')} · SQL Date {ct.get('sql_date')} · "
          f"Lead Life {ct.get('lead_life')}")
    if not D.lost_before_sql(deal):
        sys.exit("El negocio ya llegó a SQL: no se toca.")
    if not deal.get("sql_date"):
        sys.exit("El negocio no tiene SQL Date: nada que sacar.")
    if not ev or not str(ev["source"]).startswith("sync:"):
        sys.exit(f"La SQL Date no la puso la copia automática ({ev and ev['source']}): no se toca.")
    if any(o["stage_key"] != D.CLOSED_LOST and not D.lost_before_sql(o) for o in others):
        sys.exit("Otro negocio del contacto llegó a SQL y no está perdido: revisar a mano.")

    deal_patch = {"sql_date": None}
    if deal.get("lead_life_deal") == SQL:
        deal_patch["lead_life_deal"] = MQL
    ct_patch = {"lead_life": MQL} if ct.get("lead_life") == SQL else {}
    print(f"→ negocio {deal_patch} · contacto {ct_patch or 'sin cambios'}")

    from utils.hubspot import HubSpotClient
    client = HubSpotClient()
    hs_deal = {"sql_date_deal": ""}
    if "lead_life_deal" in deal_patch:
        hs_deal["lead_life_deal"] = option_value(client, "deals", "lead_life_deal", MQL)
    hs_ct = {"lead_life": option_value(client, "contacts", "lead_life", MQL)} if ct_patch else {}
    print(f"→ HubSpot: negocio {deal.get('hubspot_deal_id')} {hs_deal} · contacto {ct.get('hubspot_contact_id')} {hs_ct}")
    if not args.apply:
        print("En seco: no se escribió nada.")
        return

    # 1. El Hub, sin commit: si algo falla acá, HubSpot todavía no se tocó.
    now = engine.utcnow()
    companies = {deal.get("company_id"), ct.get("company_id")} - {None}
    before = engine.filter_snapshot(cur, companies, [args.contact], now)
    with engine.silenced():
        D.update_deal(cur, args.deal, deal_patch, None, source=SOURCE)
        if ct_patch:
            store.update_contact(cur, args.contact, ct_patch, None, source=SOURCE)
    n = engine.absorb_new_matches(cur, before, companies, [args.contact], now)
    # La foto de HubSpot, para que el próximo sync no lo lea como un cambio.
    cur.execute("UPDATE prospect_deals SET hubspot_seen = hubspot_seen || %s WHERE id = %s AND hubspot_seen IS NOT NULL",
                (Json(deal_patch), args.deal))
    if ct_patch:
        cur.execute("UPDATE prospect_contacts SET hubspot_seen = hubspot_seen || %s "
                    "WHERE id = %s AND hubspot_seen IS NOT NULL", (Json(ct_patch), args.contact))
    # 2. HubSpot y recién ahí el commit.
    if deal.get("hubspot_deal_id"):
        client.update_deal(deal["hubspot_deal_id"], hs_deal)
    if hs_ct and ct.get("hubspot_contact_id"):
        client.update_contact(ct["hubspot_contact_id"], hs_ct)
    conn.commit()
    print(f"Listo. Workflows del Hub silenciados: {n}.")


if __name__ == "__main__":
    main()
