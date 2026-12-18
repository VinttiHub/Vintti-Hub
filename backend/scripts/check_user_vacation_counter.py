#!/usr/bin/env python3
"""Sólo lectura: explica de dónde sale el contador `vacaciones_consumidas` de una persona.

Compara el contador con lo que dicen sus pedidos (aprobados en el año, rechazados que
pudieron haber estado aprobados antes, y las correcciones de los scripts).

Uso:
    cd backend
    python3 scripts/check_user_vacation_counter.py "Manu"
"""
from __future__ import annotations

import os
import sys

_BACKEND = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, _BACKEND)

from dotenv import load_dotenv  # noqa: E402

load_dotenv(os.path.join(_BACKEND, ".env"))

from psycopg2.extras import RealDictCursor  # noqa: E402

from db import get_connection  # noqa: E402
from profile_routes import (  # noqa: E402
    _current_year_ar,
    _parse_timeoff_reason_meta,
    _timeoff_days_in_year,
    _timeoff_total_days,
)


def _table_exists(cur, name):
    cur.execute("SELECT to_regclass(%s) AS t", (name,))
    return cur.fetchone()["t"] is not None


def main():
    if len(sys.argv) < 2:
        print('Uso: python3 scripts/check_user_vacation_counter.py "Nombre"')
        return
    name = sys.argv[1]
    year = _current_year_ar()

    conn = get_connection()
    try:
        conn.set_session(readonly=True)
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute("""
                SELECT user_id, user_name, ingreso_vintti_date, updated_at,
                       COALESCE(vacaciones_acumuladas, 0) AS acumuladas,
                       COALESCE(vacaciones_habiles, 0)    AS habiles,
                       COALESCE(vacaciones_consumidas, 0) AS consumidas
                  FROM users
                 WHERE user_name ILIKE %s
                 ORDER BY user_name
            """, ("%" + name + "%",))
            users = cur.fetchall()
            if not users:
                print("No encontré a nadie con ese nombre.")
                return

            for u in users:
                uid = u["user_id"]
                print("=" * 96)
                print(f"{u['user_name']} (user_id {uid}) · ingreso {u['ingreso_vintti_date']} · "
                      f"usuario modificado por última vez {u['updated_at']}")
                print(f"Contador vacaciones_consumidas = {float(u['consumidas']):g} · "
                      f"acumuladas = {float(u['acumuladas']):g} · habiles = {float(u['habiles']):g}")

                cur.execute("""
                    SELECT id, kind, start_date, end_date, reason, status, created_at, updated_at
                      FROM time_off_requests
                     WHERE user_id = %s AND LOWER(kind) = 'vacation'
                     ORDER BY start_date
                """, (uid,))
                reqs = cur.fetchall()

                print(f"\n{'Pedido':>6}  {'Fechas':<23} {'Estado':<9} {'Días tot':>8} {'Días ' + str(year):>9}  "
                      f"{'Creado':<16} {'Últ. cambio':<16}")
                approved_year = 0.0
                rejected_year = 0.0
                for r in reqs:
                    _, half = _parse_timeoff_reason_meta(r["reason"])
                    total = _timeoff_total_days("vacation", r["start_date"], r["end_date"], is_half_day=half)
                    in_year = _timeoff_days_in_year("vacation", r["start_date"], r["end_date"], year, is_half_day=half)
                    st = str(r["status"] or "").lower()
                    if st == "approved":
                        approved_year += in_year
                    elif st == "rejected":
                        rejected_year += in_year
                    fmt = lambda d: d.strftime("%Y-%m-%d %H:%M") if d else "—"  # noqa: E731
                    print(f"{r['id']:>6}  {r['start_date']} → {r['end_date']} {st:<9} "
                          f"{total:>8g} {in_year:>9g}  {fmt(r['created_at']):<16} {fmt(r['updated_at']):<16}"
                          + ("  (medio día)" if half else ""))

                for table, label in (("company_days_off_fixes", "script 24/31-dic devolvió"),
                                     ("next_year_vacation_fixes", "script 2027 devolvió")):
                    if _table_exists(cur, table):
                        cur.execute(f"SELECT COALESCE(SUM(days_back), 0) AS s, COUNT(*) AS n FROM {table} WHERE user_id = %s", (uid,))
                        row = cur.fetchone()
                        print(f"\n{label}: {float(row['s']):g} día(s) en {row['n']} pedido(s)")

                diff = float(u["consumidas"]) - approved_year
                print(f"\nAprobado que cae en {year}: {approved_year:g} · contador: {float(u['consumidas']):g} "
                      f"· diferencia: {diff:g}")
                if rejected_year:
                    print(f"Rechazados que caen en {year}: {rejected_year:g} día(s). Si alguno estuvo aprobado antes, "
                          "el contador se quedó con esos días (rechazar después no los devuelve).")
    finally:
        conn.close()


if __name__ == "__main__":
    main()
