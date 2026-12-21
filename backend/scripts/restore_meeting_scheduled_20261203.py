#!/usr/bin/env python3
"""Devuelve «Date of Meeting Scheduled» a su valor anterior en contactos con reuniones viejas
a los que se les puso la fecha del día entre el 1 y el 5 de diciembre de 2026.

Qué pasó: el 2–3 dic, contactos con reuniones de ene–may 2026 (de BDRs que ya no están)
quedaron con Date of Meeting Scheduled = 2/3 dic, probablemente un workflow con «fecha de
hoy» (`set_today`) que disparó el sync de HubSpot. El panel Intro Calls agrupa por esa fecha
(`panels.intro_calls()`), así que ~28 intro calls viejas aparecieron en la semana del 30/11.

Candidato = evento de `date_of_meeting_scheduled` en la ventana cuya reunión
(`meeting_datetime`) ya había pasado hacía más de un día cuando se escribió: eso no es una
reunión recién agendada. Una reagenda real (reunión futura) no entra.

- Valor a restaurar: el `old_value` del PRIMER evento del contacto en la ventana (lo que tenía
  antes del incidente; casi siempre vacío). Decisión de la owner, 2026-12-08.
- Sólo si el valor actual sigue siendo el `new_value` del ÚLTIMO evento de la ventana: si una
  persona lo cambió después, se saltea.
- Escribe directo en `props` (sin `store.update_*`): no dispara workflows ni prop_sync. Deja
  un evento `source='repair_dms_20261203'`, que `panels._rebooked_intros()` ignora.
- NADIE SE INSCRIBE: en la misma transacción marca «ya cumplía» en los workflows por
  condiciones a quien empezaría a cumplir por la reparación (si no, un workflow tipo «Date of
  Meeting Scheduled vacío → fecha de hoy» la volvería a pisar en el próximo tick). Es el
  blindaje de `backfill_empty_from_hubspot.py` (`_shield`), reusado tal cual.
- No toca HubSpot: eso es `scripts/clear_hubspot_dms_20261203.py`, que se corre después.

Uso:
    cd backend
    python scripts/restore_meeting_scheduled_20261203.py                       # en seco
    python scripts/restore_meeting_scheduled_20261203.py --source 'workflow:%'  # filtra por origen
    python scripts/restore_meeting_scheduled_20261203.py --csv /ruta/plan.csv   # + CSV para revisar
    python scripts/restore_meeting_scheduled_20261203.py --apply                # escribe

Reincidencia del 2026-12-21 (el #21 seguía sin «Date of Meeting Scheduled es desconocido»):
    python scripts/restore_meeting_scheduled_20261203.py --from 2026-12-06 --to 2026-12-22 \
        --source 'workflow:21' --repair-source repair_dms_20261221 [--apply]

Idempotente: después del --apply el valor actual ya no coincide y el contacto se saltea.
"""
from __future__ import annotations

import argparse
import csv
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), ".env"))

from collections import Counter  # noqa: E402

from psycopg2.extras import RealDictCursor  # noqa: E402

from db import get_connection  # noqa: E402
from prospecting import engine  # noqa: E402

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from backfill_empty_from_hubspot import _filter_wfs, _matches, _related, _shield  # noqa: E402

SOURCE = "repair_dms_20261203"
FIELD = "date_of_meeting_scheduled"


def candidates(cur, date_from: str, date_to: str, source_like: str | None) -> list[dict]:
    src = "AND e.source LIKE %(src)s" if source_like else ""
    cur.execute(
        f"""
        WITH ev AS (
            SELECT e.*, ct.props->>'meeting_datetime' AS meeting_datetime
              FROM prospect_company_events e
              JOIN prospect_contacts ct ON ct.id = e.contact_id
             WHERE e.field = %(field)s
               AND e.at >= %(dfrom)s AND e.at < %(dto)s
               AND e.source NOT LIKE 'repair_%%'
               AND NOT ct.is_dummy
               {src}
        ),
        bad AS (
            SELECT contact_id
              FROM ev
             WHERE new_value ~ '^[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}'
               -- la fecha escrita es «hoy» (±1 día por zona horaria): un sync que trae la fecha
               -- real de una reunión vieja (p. ej. 2026-11-10 de Siana Marketing) no es el error.
               AND ABS(LEFT(new_value, 10)::date - at::date) <= 1
               AND meeting_datetime ~ '^[0-9]{{4}}-[0-9]{{2}}-[0-9]{{2}}'
               AND (meeting_datetime)::timestamptz < at - interval '1 day'
             GROUP BY contact_id
        ),
        first_last AS (
            SELECT ev.contact_id,
                   (ARRAY_AGG(ev.old_value ORDER BY ev.at, ev.id))[1]         AS restore_to,
                   (ARRAY_AGG(ev.new_value ORDER BY ev.at DESC, ev.id DESC))[1] AS bad_value,
                   STRING_AGG(DISTINCT ev.source, ', ')                         AS sources,
                   MIN(ev.at) AS first_at, MAX(ev.at) AS last_at
              FROM ev JOIN bad USING (contact_id)
             GROUP BY ev.contact_id
        )
        SELECT f.*, ct.company_id, ct.email, ct.hubspot_contact_id,
               NULLIF(TRIM(CONCAT_WS(' ', ct.first_name, ct.last_name)), '') AS name,
               ct.props->>'scheduled_by'     AS scheduled_by,
               ct.props->>'meeting_datetime' AS meeting_datetime,
               ct.props->>%(field)s          AS current_value
          FROM first_last f
          JOIN prospect_contacts ct ON ct.id = f.contact_id
         ORDER BY f.first_at, f.contact_id
        """,
        {"field": FIELD, "dfrom": date_from, "dto": date_to, "src": source_like},
    )
    return [dict(r) for r in cur.fetchall()]


def _d(v) -> str:
    return str(v or "")[:10]


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    ap.add_argument("--from", dest="date_from", default="2026-12-01")
    ap.add_argument("--to", dest="date_to", default="2026-12-06", help="excluyente")
    ap.add_argument("--source", help="filtro LIKE sobre el source del evento (p. ej. 'workflow:%%')")
    ap.add_argument("--csv", help="guarda el plan en este CSV")
    ap.add_argument("--repair-source", default=SOURCE,
                    help="source del evento de reparación (p. ej. repair_dms_20261221 para la reincidencia)")
    ap.add_argument("--apply", action="store_true", help="escribe (sin esto, en seco)")
    args = ap.parse_args()

    conn = get_connection()
    try:
        cur = conn.cursor(cursor_factory=RealDictCursor)
        rows = candidates(cur, args.date_from, args.date_to, args.source)
        todo, skipped = [], []
        for r in rows:
            r["restore_to"] = _d(r["restore_to"])
            (todo if _d(r["current_value"]) == _d(r["bad_value"]) else skipped).append(r)

        print(f"Candidatos: {len(rows)} · a restaurar: {len(todo)} · salteados (cambiados después): {len(skipped)}")
        for r in todo:
            print(f"  #{r['contact_id']:<8} {(r['name'] or '')[:24]:<24} {(r['email'] or '')[:34]:<34} "
                  f"SB={(r['scheduled_by'] or '')[:26]:<26} reunión={_d(r['meeting_datetime'])} "
                  f"{_d(r['current_value'])} → {r['restore_to'] or '(vacío)'}  [{r['sources']}]")
        for r in skipped:
            print(f"  SALTEADO #{r['contact_id']} {r['email']}: hoy {_d(r['current_value']) or '(vacío)'}, "
                  f"la ventana dejó {_d(r['bad_value'])}")

        if args.csv:
            cols = ["contact_id", "name", "email", "hubspot_contact_id", "scheduled_by", "meeting_datetime",
                    "current_value", "restore_to", "sources", "first_at", "last_at"]
            with open(args.csv, "w", newline="") as fh:
                w = csv.DictWriter(fh, fieldnames=cols, extrasaction="ignore")
                w.writeheader()
                w.writerows(todo)
            print(f"CSV: {args.csv}")

        if not args.apply:
            print("En seco: no se escribió nada. Repetir con --apply.")
            return 0

        with conn:
            cur.execute("SET LOCAL lock_timeout = '10s'")
            now = engine.utcnow()
            wfs = _filter_wfs(cur)
            rel = _related(cur, [("prospect_contacts", r["contact_id"], r["company_id"], {}, {}, "contact")
                                 for r in todo])
            before = _matches(cur, wfs, rel, now)
            for r in todo:
                if r["restore_to"]:
                    cur.execute(
                        "UPDATE prospect_contacts SET props = COALESCE(props, '{}'::jsonb) || jsonb_build_object(%s, %s) "
                        "WHERE id = %s AND LEFT(COALESCE(props->>%s, ''), 10) = %s RETURNING id",
                        (FIELD, r["restore_to"], r["contact_id"], FIELD, _d(r["bad_value"])),
                    )
                else:
                    cur.execute(
                        "UPDATE prospect_contacts SET props = props - %s "
                        "WHERE id = %s AND LEFT(COALESCE(props->>%s, ''), 10) = %s RETURNING id",
                        (FIELD, r["contact_id"], FIELD, _d(r["bad_value"])),
                    )
                if not cur.fetchone():
                    continue
                cur.execute(
                    "INSERT INTO prospect_company_events (company_id, actor, source, field, old_value, new_value, contact_id) "
                    "VALUES (%s, NULL, %s, %s, %s, %s, %s)",
                    (r["company_id"], args.repair_source, FIELD, _d(r["current_value"]), r["restore_to"] or None, r["contact_id"]),
                )
            stats = Counter()
            _shield(cur, wfs, before, _matches(cur, wfs, rel, now), now, stats)
        print(f"Aplicado: {len(todo)} contactos.")
        for k, v in stats.items():
            print(f"  {v:>5}  {k}")
        return 0
    finally:
        conn.close()


if __name__ == "__main__":
    sys.exit(main())
