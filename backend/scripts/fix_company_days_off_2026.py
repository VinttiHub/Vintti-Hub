#!/usr/bin/env python3
"""Devuelve los días del 24 y 31-dic-2026 a quien ya tenía aprobadas vacaciones que los cruzan.

Desde el 2026-11-25 esos dos días son libres para todo Vintti y no se descuentan
(`VINTTI_COMPANY_DAYS_OFF` en profile_routes.py). Los pedidos pendientes ya se cuentan bien
al aprobarse, y el uso recalculado también. Lo que queda mal es el contador
`users.vacaciones_consumidas` de los pedidos que se aprobaron ANTES: al aprobar se le sumó el
total del cálculo viejo, y el perfil muestra max(contador, recalculado), así que seguirían
apareciendo los días de más (ej.: 21→31-dic sumó 8 y ahora son 6).

Este script resta la diferencia (viejo − nuevo) de cada pedido aprobado, sin bajar nunca del
uso real 2026 recalculado desde los pedidos (que ya excluye el 24 y el 31). Así no resta de más
a quien se aprobó DESPUÉS del cambio (ya sumó bien) ni a quien ya corrigió
`fix_next_year_vacation_2026.py` (que también topea en el uso real).

Uso:
    cd backend
    python scripts/fix_company_days_off_2026.py            # dry-run: sólo el reporte
    python scripts/fix_company_days_off_2026.py --apply    # escribe

Idempotente: cada pedido corregido queda en `company_days_off_fixes` y no se vuelve a restar.
"""
from __future__ import annotations

import argparse
import os
import sys
from datetime import timedelta

_BACKEND = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _BACKEND)

from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(_BACKEND, ".env"))  # RDS_PASSWORD, igual que app.py

from psycopg2.extras import RealDictCursor  # noqa: E402

from db import get_connection  # noqa: E402
from profile_routes import (  # noqa: E402
    VINTTI_COMPANY_DAYS_OFF,
    _parse_timeoff_reason_meta,
    _timeoff_total_days,
    _timeoff_usage_for_year,
    us_federal_holidays_observed_for_year,
)

FIRST = min(VINTTI_COMPANY_DAYS_OFF)
LAST = max(VINTTI_COMPANY_DAYS_OFF)


def old_total(sd, ed, is_half_day):
    """Cálculo de antes del cambio: lun-vie menos feriados de EE.UU., sin días libres de Vintti."""
    hols = set()
    for y in range(sd.year, ed.year + 1):
        hols |= us_federal_holidays_observed_for_year(y)
    n, cur = 0, sd
    while cur <= ed:
        if cur.weekday() < 5 and cur not in hols:
            n += 1
        cur += timedelta(days=1)
    if is_half_day and sd == ed and n >= 1:
        return 0.5
    return float(n)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--apply", action="store_true")
    args = ap.parse_args()

    conn = get_connection()
    try:
        with conn, conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute("""
                CREATE TABLE IF NOT EXISTS company_days_off_fixes (
                    request_id BIGINT PRIMARY KEY,
                    user_id    BIGINT NOT NULL,
                    days_back  NUMERIC NOT NULL,
                    fixed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
            """)
            cur.execute("""
                SELECT r.id, r.user_id, u.user_name, r.start_date, r.end_date, r.reason, r.updated_at,
                       COALESCE(u.vacaciones_consumidas, 0) AS consumidas
                  FROM time_off_requests r
                  JOIN users u ON u.user_id = r.user_id
                 WHERE LOWER(r.kind) = 'vacation'
                   AND LOWER(r.status) = 'approved'
                   AND r.end_date >= %s AND r.start_date <= %s
                   AND NOT EXISTS (SELECT 1 FROM company_days_off_fixes f WHERE f.request_id = r.id)
                 ORDER BY u.user_name, r.start_date
            """, (FIRST, LAST))
            rows = cur.fetchall()

            todo = []
            for r in rows:
                _, half = _parse_timeoff_reason_meta(r["reason"])
                before = old_total(r["start_date"], r["end_date"], half)
                after = _timeoff_total_days("vacation", r["start_date"], r["end_date"], is_half_day=half)
                diff = before - after
                if diff > 0:
                    todo.append((r, before, after, diff))

            if not todo:
                print("No hay pedidos aprobados para corregir.")
                return

            # Por persona: el contador nunca baja del uso real 2026 recalculado desde los pedidos.
            by_user = {}
            for r, before, after, diff in todo:
                u = by_user.setdefault(r["user_id"], {"name": r["user_name"], "consumidas": float(r["consumidas"]), "reqs": [], "back": 0.0})
                u["reqs"].append((r, diff))
                u["back"] += diff
            for uid, u in by_user.items():
                u["real"] = float(_timeoff_usage_for_year(cur, uid, 2026)["vacation"])
                u["new"] = max(u["real"], u["consumidas"] - u["back"])

            print(f"{'Persona':<28} {'Pedido':>7}  {'Fechas':<23} {'Aprobado':<10} {'Antes':>5} {'Ahora':>5} {'Devuelve':>8}")
            for r, before, after, diff in todo:
                approved = r["updated_at"].strftime("%Y-%m-%d") if r.get("updated_at") else "—"
                print(f"{(r['user_name'] or '')[:28]:<28} {r['id']:>7}  "
                      f"{r['start_date']} → {r['end_date']} {approved:<10} {before:>5g} {after:>5g} {diff:>8g}")
            print("(Aprobado = último cambio del pedido. Si es del 25-nov en adelante ya sumó bien;")
            print(" el tope en el uso real evita restarle de más.)")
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
                for r, diff in u["reqs"]:
                    cur.execute(
                        "INSERT INTO company_days_off_fixes (request_id, user_id, days_back) VALUES (%s, %s, %s)",
                        (r["id"], uid, diff),
                    )
            print(f"\nAplicado: {len(todo)} pedido(s) corregido(s).")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
