from datetime import date

from flask import Blueprint, jsonify, request
from psycopg2.extras import RealDictCursor

from db import get_connection, users_has_color
from profile_routes import _current_year_ar, _parse_timeoff_reason_meta, _timeoff_days_in_year

bp = Blueprint('users_basic', __name__)


HIDDEN_USER_EMAILS = {
    'agustina.barbero@vintti.com',
    'pilar.fernandez@vintti.com',
}

SALES_LEAD_EMAILS = {
    'agustin@vintti.com',
    'bahia@vintti.com',
    'lara@vintti.com',
    'mariano@vintti.com',
    'mia@vintti.com',
    'jazmin@vintti.com',  # sales lead de las búsquedas internas (Vintti Interno)
}

SALES_LEAD_NAME_OVERRIDES = {
    'agustin@vintti.com': 'Agustín',
    'bahia@vintti.com': 'Bahía',
    'lara@vintti.com': 'Lara',
    'mariano@vintti.com': 'Mariano',
    'mia@vintti.com': 'Mia Cavanagh',
}


def _next_year_vacation_by_user(cur):
    """{user_id: días hábiles de vacaciones aprobadas que caen el año que viene (hora Argentina)}.

    Una sola query para toda la lista; el conteo de días es el mismo que usa el perfil
    (`profile_routes._timeoff_days_in_year`: lun-vie menos feriados y días libres de Vintti).
    """
    try:
        next_year = _current_year_ar() + 1
        cur.execute("""
            SELECT user_id, start_date, end_date, reason
              FROM time_off_requests
             WHERE LOWER(kind) = 'vacation'
               AND LOWER(status) = 'approved'
               AND end_date >= %s
               AND start_date <= %s
        """, (date(next_year, 1, 1), date(next_year, 12, 31)))
        out = {}
        for r in cur.fetchall():
            _, half = _parse_timeoff_reason_meta(r["reason"])
            days = _timeoff_days_in_year("vacation", r["start_date"], r["end_date"], next_year, is_half_day=half)
            if days > 0:
                out[r["user_id"]] = out.get(r["user_id"], 0.0) + days
        return out
    except Exception:
        # Es un dato extra: si falla, la tabla sigue cargando sin la línea de 2027.
        import logging
        logging.exception("next-year vacation lookup failed")
        return {}


@bp.route('/users')
def users_list_or_by_email():
    """
    GET /users
    - sin params -> lista usuarios ACTIVOS (los desactivados/soft-delete se ocultan)
    - ?email=foo@bar.com -> filtra por email exacto (case-insensitive), aunque esté inactivo
    - ?include_inactive=1 -> incluye también los inactivos
    """
    email = request.args.get("email")
    include_inactive = str(request.args.get("include_inactive") or "").strip().lower() in {"1", "true", "yes"}

    try:
        conn = get_connection()
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            base_select = """
                WITH pto_usage AS (
                  SELECT
                    user_id,
                    SUM(
                      CASE
                        WHEN LOWER(kind) = 'vintti_day' AND LOWER(status) = 'approved'
                          THEN (
                            LEAST(end_date::date, (date_trunc('year', CURRENT_DATE)::date + INTERVAL '1 year' - INTERVAL '1 day')::date)
                            - GREATEST(start_date::date, date_trunc('year', CURRENT_DATE)::date)
                            + 1
                          )
                        ELSE 0
                      END
                    ) AS approved_vintti_days,
                    SUM(
                      CASE
                        WHEN LOWER(kind) = 'holiday' AND LOWER(status) = 'approved'
                          THEN (
                            LEAST(end_date::date, (date_trunc('year', CURRENT_DATE)::date + INTERVAL '1 year' - INTERVAL '1 day')::date)
                            - GREATEST(start_date::date, date_trunc('year', CURRENT_DATE)::date)
                            + 1
                          )
                        ELSE 0
                      END
                    ) AS approved_holidays
                  FROM time_off_requests
                  WHERE end_date::date >= date_trunc('year', CURRENT_DATE)::date
                    AND start_date::date < (date_trunc('year', CURRENT_DATE) + INTERVAL '1 year')::date
                  GROUP BY user_id
                )
                SELECT
                  u.user_id,
                  u.user_name,
                  u.nickname,
                  u.email_vintti,
                  u.role,
                  u.emergency_contact,
                  u.ingreso_vintti_date,
                  u.fecha_nacimiento,
                  u.avatar_url,
                  COALESCE(u.vacaciones_acumuladas, 0)    AS vacaciones_acumuladas,
                  COALESCE(u.vacaciones_habiles, 0)       AS vacaciones_habiles,
                  COALESCE(u.vacaciones_consumidas, 0)    AS vacaciones_consumidas,
                  COALESCE(pto_usage.approved_vintti_days, 0) AS vintti_days_consumidos,
                  COALESCE(pto_usage.approved_holidays, 0) AS feriados_consumidos,
                  u.team,
                  u.lider,
                  u.color,
                  COALESCE(aua.is_active, TRUE) AS is_active
                FROM users u
                LEFT JOIN pto_usage ON pto_usage.user_id = u.user_id
                LEFT JOIN admin_user_access aua ON aua.user_id = u.user_id
            """

            # Antes de correr la migración la columna no existe: devolvemos NULL
            # en su lugar para no romper toda la página.
            if not users_has_color(cur):
                base_select = base_select.replace("u.color,", "NULL::text AS color,")

            if email:
                # Lookup puntual: devuelve el usuario aunque esté inactivo.
                cur.execute(base_select + " WHERE LOWER(u.email_vintti) = LOWER(%s)", (email,))
            elif include_inactive:
                cur.execute(base_select)
            else:
                # Por defecto ocultamos los desactivados (soft delete) de todo el hub.
                cur.execute(base_select + " WHERE COALESCE(aua.is_active, TRUE) = TRUE")

            rows = cur.fetchall()
            next_year_vac = _next_year_vacation_by_user(cur)

        conn.close()

        # Vacaciones ya aprobadas que caen el año que viene: la tabla Team PTO las muestra
        # aparte ("+X in 2027") para que no se lean como descontadas de este año.
        next_year = _current_year_ar() + 1
        rows = [dict(row) for row in rows]
        for row in rows:
            days = next_year_vac.get(row.get("user_id"), 0.0)
            row["vacaciones_proximo_anio"] = int(days) if float(days).is_integer() else days
            row["vacaciones_proximo_anio_year"] = next_year

        def _normalize_dates(row):
            for key in ("ingreso_vintti_date", "fecha_nacimiento"):
                value = row.get(key)
                if hasattr(value, "isoformat"):
                    row[key] = value.isoformat()
                elif isinstance(value, str) and len(value) >= 10:
                    row[key] = value[:10]
            return row

        return jsonify([_normalize_dates(dict(row)) for row in rows])

    except Exception as exc:
        import traceback
        print(traceback.format_exc())
        return jsonify({"error": str(exc)}), 500


@bp.route('/users/reports')
def users_by_leader():
    leader_id = request.args.get("leader_id") or request.args.get("user_id")
    if not leader_id:
        return jsonify({"error": "leader_id is required"}), 400

    try:
        conn = get_connection()
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            color_col = "u.color" if users_has_color(cur) else "NULL::text"
            cur.execute(
                f"""
                SELECT
                  u.user_id,
                  u.user_name,
                  u.nickname,
                  u.email_vintti,
                  u.role,
                  u.avatar_url,
                  u.team,
                  u.lider,
                  {color_col} AS color
                FROM users u
                LEFT JOIN admin_user_access aua ON aua.user_id = u.user_id
                WHERE u.lider = %s
                  AND COALESCE(aua.is_active, TRUE) = TRUE
                ORDER BY LOWER(u.user_name) ASC
                """,
                (leader_id,),
            )
            rows = cur.fetchall()
        conn.close()
        return jsonify([dict(row) for row in rows])
    except Exception as exc:
        import traceback
        print(traceback.format_exc())
        return jsonify({"error": str(exc)}), 500


def _list_users_by_role(role_type: str):
    try:
        conn = get_connection()
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                SELECT
                    u.user_id,
                    u.user_name,
                    u.email_vintti,
                    u.avatar_url,
                    ur.role_type
                FROM user_roles ur
                JOIN users u ON u.user_id = ur.user_id
                LEFT JOIN admin_user_access aua ON aua.user_id = u.user_id
                WHERE ur.role_type = %s
                  AND COALESCE(aua.is_active, TRUE)
                  AND COALESCE(LOWER(TRIM(u.email_vintti)), '') <> ALL(%s)
                ORDER BY LOWER(u.user_name), LOWER(u.email_vintti)
                """,
                (role_type, list(HIDDEN_USER_EMAILS)),
            )
            rows = cur.fetchall()
        conn.close()
        return jsonify(rows)
    except Exception as exc:
        import traceback
        print(traceback.format_exc())
        return jsonify({"error": str(exc)}), 500


@bp.route('/users/recruiters')
def list_recruiters():
    return _list_users_by_role('recruiter')


# Mismo patrón que `prospecting.constants.BDR_ROLE_PATTERN`: `users.role` es texto libre.
BDR_ROLE_PATTERN = '%BDR%'


@bp.route('/users/access')
def current_user_access():
    """Qué pestañas le tocan a quien mira, según su ROL y no según una lista de emails.

    Lo lee `docs/assets/js/sidebar.js` (cacheado 10 min) para que una recruiter o un BDR
    nuevo vea lo mismo que el resto apenas se lo da de alta con su rol en el panel de
    admin. Antes eran listas copiadas en 6 archivos JS y cada alta había que sumarla a mano
    (Benjamin 2026-09-29, Luz 2026-10-26).

    - `is_recruiter`: fila `user_roles.role_type='recruiter'`, igual que `/users/recruiters`.
    - `is_bdr`: `users.role` contiene "BDR". NO es `prospecting.store.has_access()`, que
      también da True a los admins y editores de workflows (mia, manuela): a esas no se las
      limita a CRM + Opportunities.
    """
    email = (request.headers.get('X-User-Email') or request.args.get('email') or '').strip().lower()
    out = {'email': email, 'is_recruiter': False, 'is_bdr': False}
    if not email:
        return jsonify(out)
    conn = None
    try:
        conn = get_connection()
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                SELECT
                    EXISTS (SELECT 1 FROM user_roles ur
                             WHERE ur.user_id = u.user_id
                               AND ur.role_type = 'recruiter') AS is_recruiter,
                    UPPER(COALESCE(u.role, '')) LIKE %s AS is_bdr
                FROM users u
                LEFT JOIN admin_user_access aua ON aua.user_id = u.user_id
                WHERE LOWER(TRIM(u.email_vintti)) = %s
                  AND COALESCE(aua.is_active, TRUE)
                LIMIT 1
                """,
                (BDR_ROLE_PATTERN, email),
            )
            row = cur.fetchone()
        if row:
            out['is_recruiter'] = bool(row['is_recruiter'])
            out['is_bdr'] = bool(row['is_bdr'])
        return jsonify(out)
    except Exception as exc:
        import traceback
        print(traceback.format_exc())
        return jsonify({'error': str(exc)}), 500
    finally:
        if conn is not None:
            conn.close()


# Roles de `users.role` que significan "Account Manager". Es el MISMO campo que edita
# el organigrama, a proposito: el 2026-09-21 Lara paso a Chief of Staff y Pilar a AM, y
# hasta entonces 'lara@vintti.com' estaba escrito a mano en el JS que reasigna la cuenta
# al ganarla, o sea que el cambio de organigrama no llegaba a ningun lado.
ACCOUNT_MANAGER_ROLES = ('AM', 'ACCOUNT MANAGER')


@bp.route('/users/account-managers')
def list_account_managers():
    """Los Account Managers activos, segun `users.role`.

    Lo usan `crm.js` y `account-details.js` para saber a quien asignarle una cuenta
    cuando pasa a Active Client. Devuelve una lista (puede haber mas de un AM); el
    front toma el primero por orden alfabetico de nombre, que es estable.
    """
    conn = None
    try:
        conn = get_connection()
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute(
                """
                SELECT
                    u.user_id,
                    u.user_name,
                    LOWER(TRIM(u.email_vintti)) AS email_vintti,
                    u.role,
                    u.avatar_url
                FROM users u
                LEFT JOIN admin_user_access aua ON aua.user_id = u.user_id
                WHERE UPPER(TRIM(COALESCE(u.role, ''))) IN %s
                  AND COALESCE(aua.is_active, TRUE)
                  AND NULLIF(TRIM(u.email_vintti), '') IS NOT NULL
                  AND LOWER(TRIM(u.email_vintti)) <> ALL(%s)
                ORDER BY LOWER(u.user_name), LOWER(u.email_vintti)
                """,
                (ACCOUNT_MANAGER_ROLES, list(HIDDEN_USER_EMAILS)),
            )
            rows = cur.fetchall()
        return jsonify(rows)
    except Exception as exc:
        import traceback
        print(traceback.format_exc())
        return jsonify({"error": str(exc)}), 500
    finally:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass


@bp.route('/users/sales-leads')
def list_sales_leads():
    """
    Returns the distinct Sales Leads detected in the CRM accounts table.
    The list is derived from accounts so filters always show active owners.
    """
    conn = None
    try:
        conn = get_connection()
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute("""
                WITH normalized AS (
                  SELECT
                    LOWER(TRIM(a.account_manager)) AS email
                  FROM account a
                  WHERE a.account_manager IS NOT NULL
                    AND TRIM(a.account_manager) <> ''
                  GROUP BY 1
                )
                SELECT
                  u.user_id,
                  n.email,
                  n.email AS email_vintti,
                  COALESCE(NULLIF(u.user_name, ''), n.email) AS user_name,
                  u.avatar_url
                FROM normalized n
                LEFT JOIN users u ON LOWER(TRIM(u.email_vintti)) = n.email
                ORDER BY COALESCE(NULLIF(u.user_name, ''), n.email) ASC;
            """)
            rows = [dict(row) for row in (cur.fetchall() or [])]

            cur.execute(
                """
                SELECT
                  user_id,
                  LOWER(TRIM(email_vintti)) AS email,
                  LOWER(TRIM(email_vintti)) AS email_vintti,
                  COALESCE(NULLIF(user_name, ''), LOWER(TRIM(email_vintti))) AS user_name,
                  avatar_url
                FROM users
                WHERE LOWER(TRIM(email_vintti)) = ANY(%s)
                """,
                (list(SALES_LEAD_EMAILS),),
            )
            rows.extend(dict(row) for row in (cur.fetchall() or []))

        deduped = {}
        for row in rows:
            email = str(row.get("email_vintti") or row.get("email") or "").strip().lower()
            if not email:
                continue
            row["email"] = email
            row["email_vintti"] = email
            if email in SALES_LEAD_NAME_OVERRIDES and (not row.get("user_name") or row.get("user_name") == email):
                row["user_name"] = SALES_LEAD_NAME_OVERRIDES[email]
            deduped[email] = row

        for email in SALES_LEAD_EMAILS:
            if email not in deduped:
                deduped[email] = {
                    "user_id": None,
                    "email": email,
                    "email_vintti": email,
                    "user_name": SALES_LEAD_NAME_OVERRIDES.get(email, email),
                    "avatar_url": None,
                }

        result = sorted(deduped.values(), key=lambda row: str(row.get("user_name") or row.get("email_vintti") or "").lower())
        return jsonify(result), 200
    except Exception as exc:
        print("Error fetching sales leads:", exc)
        return jsonify({"error": str(exc)}), 500
    finally:
        if conn:
            conn.close()
