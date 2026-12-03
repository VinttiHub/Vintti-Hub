#!/usr/bin/env python3
"""Negocios sin empresa → la empresa de sus contactos (decisión de la owner, 2026-12-03).

Lo mismo que hace `deals.adopt_contact_company()` desde ahora al cambiar contactos, pero para
los que ya estaban así: sólo si todos los contactos con empresa del negocio son de la MISMA
(con dos distintas no se elige). Cada asociación queda en el historial con
source = «auto:empresa_del_contacto». Al 2026-12-03 eran 199: 194 se asocian y 5 no se parecen a su empresa
(`deals.company_fits`: ni el nombre ni el dominio del mail) y quedan con el aviso para una persona.

No corre workflows: ningún workflow de empresa mira datos del negocio y los de contacto leen
la empresa del contacto, que no cambia. Lo que haga falta lo toma el tick horario.

    cd backend
    python scripts/adopt_deal_companies.py           # en seco: lista lo que haría
    python scripts/adopt_deal_companies.py --apply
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

from psycopg2.extras import RealDictCursor  # noqa: E402

from db import get_connection  # noqa: E402
from prospecting import deals  # noqa: E402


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
                SELECT d.id, d.name, d.stage_key, MIN(co.name) AS company, MIN(co.id) AS company_id,
                       MIN(co.domain) AS domain, ARRAY_AGG(ct.email) AS emails, COUNT(DISTINCT co.id) AS n
                  FROM prospect_deals d
                  JOIN prospect_deal_contacts dc ON dc.deal_id = d.id
                  JOIN prospect_contacts ct ON ct.id = dc.contact_id
                  JOIN prospect_companies co ON co.id = ct.company_id
                 WHERE d.company_id IS NULL AND co.is_dummy = d.is_dummy
                 GROUP BY d.id, d.name, d.stage_key
                 ORDER BY d.id
                """
            )
            rows = cur.fetchall()
            one = [r for r in rows if r["n"] == 1]
            ok = [r for r in one if deals.company_fits(r["name"], r["company"], r["domain"], r["emails"])]
            review = [r for r in one if r not in ok]
            skip = [r for r in rows if r["n"] > 1]
            for r in ok:
                print(f"negocio {r['id']} ({r['name']}, {r['stage_key']}) -> empresa {r['company_id']} ({r['company']})")
            for r in review:
                print(f"REVISAR negocio {r['id']} ({r['name']}, {r['stage_key']}): su contacto es de "
                      f"«{r['company']}» ({', '.join(e for e in r['emails'] if e)}): no se parece, queda con el aviso")
            for r in skip:
                print(f"SE DEJA negocio {r['id']} ({r['name']}): sus contactos son de {r['n']} empresas distintas")
            print(f"\n{len(ok)} a asociar · {len(review)} para revisar · {len(skip)} con varias empresas · "
                  f"por etapa: {dict(Counter(r['stage_key'] for r in ok))}")
            if not args.apply:
                print("(en seco: no se escribió nada)")
                return
            done = deals.adopt_contact_company(cur, [r["id"] for r in ok], None)
            print(f"asociados: {len(done)}")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
