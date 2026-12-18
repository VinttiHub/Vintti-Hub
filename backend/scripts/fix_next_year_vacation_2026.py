#!/usr/bin/env python3
"""Devuelve al saldo 2026 los días de vacaciones aprobadas que caen en 2027.

Hasta el 2026-12-18, al aprobar un pedido de vacaciones se sumaban TODOS sus días a
`users.vacaciones_consumidas`, aunque cayeran el año siguiente (ej.: Luna pidió ene/feb-2027 y
se le descontaron de 2026 → saldo negativo). El perfil muestra max(contador, uso recalculado del
año), así que el contador inflado sigue mandando. Desde ese cambio la aprobación sólo suma los
días del año en curso (`_timeoff_days_in_year`).

Este script resta, por cada pedido aprobado que cruza a 2027, los días que caen en 2027, sin
bajar nunca del uso real 2026 recalculado desde los pedidos (así no resta de más si se corre
después del deploy). Correrlo ANTES del 1-ene-2027: ese día el rollover recalcula el contador desde los
pedidos y ya no hace falta.

Uso:
    cd backend
    python scripts/fix_next_year_vacation_2026.py            # dry-run: sólo el reporte
    python scripts/fix_next_year_vacation_2026.py --apply    # escribe

Idempotente: cada pedido corregido queda en `next_year_vacation_fixes` y no se vuelve a restar.
"""
from __future__ import annotations

import argparse
import os
import sys
from datetime import date

_BACKEND = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _BACKEND)

from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(_BACKEND, ".env"))  # RDS_PASSWORD, igual que app.py

from psycopg2.extras import RealDictCursor  # noqa: E402

from db import get_connection  # noqa: E402
from profile_routes import (  # noqa: E402
    _parse_timeoff_reason_meta,
    _timeoff_days_in_year,
    _timeoff_usage_for_year,
)

SOURCE_YEAR = 2026
NEXT_YEAR = SOURCE_YEAR + 1


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()

    conn = get_connection()
    try:
        with conn, conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute("""
                CREATE TABLE IF NOT EXISTS next_year_vacation_fixes (
                    request_id BIGINT PRIMARY KEY,
                    user_id    BIGINT NOT NULL,
                    days_back  NUMERIC NOT NULL,
                    fixed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
            """)
            cur.execute("""
                SELECT r.id, r.user_id, u.user_name, r.start_date, r.end_date, r.reason,
                       COALESCE(u.vacaciones_consumidas, 0) AS consumidas
                  FROM time_off_requests r
                  JOIN users u ON u.user_id = r.user_id
                 WHERE LOWER(r.kind) = 'vacation'
                   AND LOWER(r.status) = 'approved'
                   AND r.end_date >= %s
                   AND NOT EXISTS (SELECT 1 FROM next_year_vacation_fixes f WHERE f.request_id = r.id)
                 ORDER BY u.user_name, r.start_date
            """, (date(NEXT_YEAR, 1, 1),))
            rows = cur.fetchall()

            todo = []
            for r in rows:
                _, half = _parse_timeoff_reason_meta(r["reason"])
                # Todo lo que cae después de 2026 (normalmente sólo 2027).
                last_year = r["end_date"].year
                back = sum(
                    _timeoff_days_in_year("vacation", r["start_date"], r["end_date"], y, is_half_day=half)
                    for y in range(NEXT_YEAR, last_year + 1)
                )
                if back > 0:
                    todo.append((r, back))

            if not todo:
                print("No hay pedidos aprobados que crucen a 2027.")
                return

            # Por persona: el contador nunca baja del uso real 2026 recalculado desde los pedidos.
            # Así, si un pedido ya se aprobó con la regla nueva (no sumó 2027), no se le resta de más.
            by_user = {}
            for r, back in todo:
                u = by_user.setdefault(r["user_id"], {"name": r["user_name"], "consumidas": float(r["consumidas"]), "reqs": [], "back": 0.0})
                u["reqs"].append((r, back))
                u["back"] += back
            for uid, u in by_user.items():
                real_2026 = float(_timeoff_usage_for_year(cur, uid, SOURCE_YEAR)["vacation"])
                u["real"] = real_2026
                u["new"] = max(real_2026, u["consumidas"] - u["back"])

            print(f"{'Persona':<28} {'Pedido':>7}  {'Fechas':<23} {'Días 2027':>9}")
            for r, back in todo:
                print(f"{(r['user_name'] or '')[:28]:<28} {r['id']:>7}  {r['start_date']} → {r['end_date']} {back:>9g}")
            print(f"\n{'Persona':<28} {'Contador hoy':>12} {'Uso real 2026':>13} {'Contador nuevo':>14}")
            for u in by_user.values():
                print(f"{(u['name'] or '')[:28]:<28} {u['consumidas']:>12g} {u['real']:>13g} {u['new']:>14g}")

            if not args.apply:
                print("\nDry-run: no se escribió nada. Correr con --apply para aplicar.")
                conn.rollback()
                return

            for uid, u in by_user.items():
                if u["new"] < u["consumidas"]:
                    cur.execute("""
                        UPDATE users
                           SET vacaciones_consumidas = %s,
                               updated_at = NOW() AT TIME ZONE 'UTC'
                         WHERE user_id = %s
                    """, (u["new"], uid))
                for r, back in u["reqs"]:
                    cur.execute(
                        "INSERT INTO next_year_vacation_fixes (request_id, user_id, days_back) VALUES (%s, %s, %s)",
                        (r["id"], uid, back),
                    )
            print(f"\nAplicado: {len(todo)} pedido(s) corregido(s).")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
