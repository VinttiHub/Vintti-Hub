import json
import logging
import os
import re
import threading
import traceback
import uuid
from datetime import date, datetime

from flask import Blueprint, jsonify, request
from psycopg2.extras import RealDictCursor, execute_values

from dashboards.datasets._now import today_ar
from db import get_connection
from utils import services
from utils.account_status import derive_account_status
from utils.batch_permissions import require_batch_delete_permission
from utils.alex import check_screening_questions, screening_question_texts
from utils.client_inactive_alert import (
    TRIGGER_OPPORTUNITY_LOST,
    became_inactive_from_stage_change,
    build_client_inactive_email,
    send_client_inactive_email,
)
from utils.credit_loop import (
    backfill_all_credits,
    create_credit_for_close_win,
    get_available_credit_summary,
    list_account_credits,
    maybe_send_credit_available_email,
    maybe_send_credit_available_email_for_new_opportunity,
    update_credit_status,
)
from utils.hire_state import clear_stale_hire_for_opportunity
from utils.second_interview_refs import SECOND_INTERVIEW_STAGE, start_second_interview_refs_reminder
from utils.sourcing_slack import SOURCING_STAGE, notify_first_sourcing_async
from utils.transactional_email import post_transactional_email
from utils.types import to_bool
from utils.signoff_email import (
    ensure_signoff_sent_column,
    personalize_signoff_body,
    signoff_sent_column_exists,
)
from utils.hr_lead_todo import create_assignment_todo, create_replacement_todo, create_stage_todos
from utils.storage_utils import (
    get_account_pdf_keys,
    make_account_pdf_payload,
    set_account_pdf_keys,
)
from utils.html_utils import clean_html_for_webflow as _clean_html_for_webflow
from utils.html_utils import clean_job_description_html
from utils.am_roster import normalize_account_manager
from utils.opp_model_edits import mark_model_edited

bp = Blueprint('accounts', __name__)


def _ensure_opportunity_stage_date_columns(cursor):
    cursor.execute("ALTER TABLE opportunity ADD COLUMN IF NOT EXISTS deep_dive_date DATE")
    cursor.execute("ALTER TABLE opportunity ADD COLUMN IF NOT EXISTS nda_sent_date DATE")
    cursor.execute("ALTER TABLE opportunity ADD COLUMN IF NOT EXISTS stage_before_closed_lost TEXT")
    # Dia en que la opp paso a Signed. El popup de Signed no pide fecha, asi que se
    # sella al mover el stage; el push la manda a "Candidate Signed Date (Deal)".
    cursor.execute("ALTER TABLE opportunity ADD COLUMN IF NOT EXISTS signed_date DATE")


def _is_deep_dive_stage(stage):
    return str(stage or "").strip().lower() == "deep dive"


def _is_nda_sent_stage(stage):
    return str(stage or "").strip().lower() == "nda sent"


def _is_signed_stage(stage):
    return str(stage or "").strip().lower() == "signed"


def _is_closed_lost_stage(stage):
    return str(stage or "").strip().lower() == "closed lost"


# Stages en los que la contratación sigue siendo real. Cualquier otro stage
# significa que el deal se cayó y el hire debe deshacerse.
STAGES_KEEPING_HIRE = {"signed", "close win", "closed lost"}


def _stage_keeps_hire(stage):
    return str(stage or "").strip().lower() in STAGES_KEEPING_HIRE


def _maybe_push_stage_to_hubspot(opportunity_id, new_stage):
    """Avisa a HubSpot que la opp llegó a Signed / Close Win. NUNCA levanta.

    Es la única regla que importa acá: el stage ya se guardó en el hub y la persona
    ya lo vio moverse. Si HubSpot está caído, si falta el scope de escritura o si el
    deal no está atado, eso es un aviso — no un error que tire abajo el cambio de
    stage, el Credit Loop ni el mail de cliente inactivo que ya corrieron.

    Se importa adentro de la función a propósito: hubspot_routes construye el
    cliente de HubSpot a partir de env vars que init_services() puebla, así que no
    conviene amarrarlo en el import de este módulo.
    """
    try:
        from utils import hubspot_push as hs_push
        if not (hs_push.hub_stage_to_stage_key(new_stage) or hs_push.is_closed_lost(new_stage)):
            return None      # cualquier otro stage no viaja: no es noticia
        from routes.hubspot_routes import _push_enabled, push_opportunity_to_hubspot
        if not _push_enabled():
            return {'pushed': False, 'reason': 'HUBSPOT_PUSH_ENABLED esta apagado'}
        return {'pushed': True, 'resultado': push_opportunity_to_hubspot(opportunity_id)}
    except Exception as exc:  # noqa: BLE001
        logging.exception('HubSpot push fallo para la opp %s', opportunity_id)
        return {'pushed': False, 'error': str(exc)}


def _mark_signed_hire_active(cursor, opportunity_id):
    cursor.execute(
        """
        SELECT candidato_contratado, account_id
        FROM opportunity
        WHERE opportunity_id = %s
        LIMIT 1
        """,
        (opportunity_id,),
    )
    row = cursor.fetchone() or {}
    candidate_id = row.get("candidato_contratado")
    if not candidate_id:
        return False

    cursor.execute(
        """
        INSERT INTO hire_opportunity (candidate_id, opportunity_id, account_id, carga_active)
        VALUES (%s, %s, %s, CURRENT_DATE)
        ON CONFLICT (candidate_id, opportunity_id)
        DO UPDATE SET
            account_id = COALESCE(hire_opportunity.account_id, EXCLUDED.account_id),
            carga_active = COALESCE(hire_opportunity.carga_active, CURRENT_DATE)
        """,
        (candidate_id, opportunity_id, row.get("account_id")),
    )
    clear_stale_hire_for_opportunity(cursor, opportunity_id, candidate_id)
    return True


def _unmark_signed_hire_active(cursor, opportunity_id):
    """Deshace la contratación cuando la opp retrocede a un stage pre-firma.

    Espejo de _mark_signed_hire_active. NO borra la fila de hire_opportunity: el
    formulario público de referencias también escribe ahí (reference_1_*, etc.)
    para candidatos que ni siquiera fueron contratados, así que borrarla perdería
    esa data. Alcanza con limpiar las fechas: los datasets filtran por
    "start_d IS NOT NULL" (carga_active, y si no start_date), de modo que sin
    fechas la fila deja de contar en todas las métricas.
    """
    cursor.execute(
        """
        SELECT candidato_contratado
        FROM opportunity
        WHERE opportunity_id = %s
        LIMIT 1
        """,
        (opportunity_id,),
    )
    row = cursor.fetchone() or {}
    candidate_id = row.get("candidato_contratado")
    if not candidate_id:
        return False

    cursor.execute(
        """
        UPDATE hire_opportunity
           SET carga_active = NULL,
               start_date = NULL
         WHERE candidate_id = %s AND opportunity_id = %s
        """,
        (candidate_id, opportunity_id),
    )

    cursor.execute(
        """
        UPDATE candidates_batches cb
           SET status = NULL
         WHERE cb.candidate_id = %s
           AND cb.status = 'Candidate hired'
           AND EXISTS (
                 SELECT 1
                   FROM batch b
                  WHERE b.batch_id = cb.batch_id
                    AND b.opportunity_id = %s
           )
        """,
        (candidate_id, opportunity_id),
    )

    cursor.execute(
        """
        UPDATE opportunity
           SET candidato_contratado = NULL
         WHERE opportunity_id = %s
        """,
        (opportunity_id,),
    )

    logging.info(
        "↩️ Contratación revertida (fechas limpiadas): opportunity_id=%s candidate_id=%s",
        opportunity_id,
        candidate_id,
    )
    return True


PAIN_POINT_NORMALIZATION = {
    'high salary': 'High salary',
    'no real pain point': 'No real pain point',
    'cultural': 'Cultural fit',
    'cultural fit': 'Cultural fit',
    'time zone': 'Time zone',
    'knowledge': 'No knowledge/time to search',
    'no knowledge': 'No knowledge/time to search',
    'no time': 'No knowledge/time to search',
    'no time to hire': 'No knowledge/time to search',
    'slow hiring processes': 'No knowledge/time to search',
    'workload': 'No knowledge/time to search',
    'no knowledge/time to search': 'No knowledge/time to search',
}

LEAD_SOURCE_NORMALIZATION = {
    'seo': 'Website Organic',
    'website organic': 'Website Organic',
    'event': 'Event',
    'linkedin - agus': 'Social Media',
    'linkedin': 'Social Media',
    'social media': 'Social Media',
    'events': 'Events',
    'outbound': 'Outbound',
    'outbound - linkedin': 'Outbound',
    'outbound – linkedin': 'Outbound',
    'other': 'Other',
    'ai': 'AI',
    'webinar': 'Webinar',
    'paid media': 'Paid Media',
    'referral': 'Referral',
    'connected inbox': 'Connected Inbox',
    'press action': 'Press Action',
    'import': 'Import',
    'na': 'NA',
    'n/a': 'NA',
}

OUTSOURCE_NORMALIZATION = {
    'yes': 'Yes - No info',
    'true': 'Yes - No info',
    '1': 'Yes - No info',
    'y': 'Yes - No info',
    'si': 'Yes - No info',
    'sí': 'Yes - No info',
    'yes - no info': 'Yes - No info',
    'no': 'No',
    'false': 'No',
    '0': 'No',
    'n': 'No',
    'na': 'NA',
    'n/a': 'NA',
    'philippines': 'Philippines',
    'india': 'India',
    'latam': 'LATAM',
    'south africa': 'South Africa',
}


def normalize_pain_point(value):
    if value is None:
        return None
    if isinstance(value, (list, tuple, set)):
        items = []
        seen = set()
        for item in value:
            normalized = normalize_pain_point(item)
            if not normalized:
                continue
            for part in [segment.strip() for segment in str(normalized).split(',') if segment.strip()]:
                key = part.lower()
                if key not in seen:
                    seen.add(key)
                    items.append(part)
        return ", ".join(items) if items else None

    raw = str(value or '').strip()
    if not raw:
        return None
    if ',' in raw:
        parts = [segment.strip() for segment in raw.split(',') if segment.strip()]
        if len(parts) > 1:
            return normalize_pain_point(parts)
    normalized = PAIN_POINT_NORMALIZATION.get(raw.lower())
    return normalized or raw


def normalize_lead_source(value):
    raw = str(value or '').strip()
    if not raw:
        return None
    normalized = LEAD_SOURCE_NORMALIZATION.get(raw.lower())
    return normalized or raw


def normalize_outsource(value):
    if value is None:
        return None
    if isinstance(value, (list, tuple, set)):
        items = []
        seen = set()
        for item in value:
            normalized = normalize_outsource(item)
            if not normalized:
                continue
            for part in [segment.strip() for segment in str(normalized).split(',') if segment.strip()]:
                key = part.lower()
                if key not in seen:
                    seen.add(key)
                    items.append(part)
        return ", ".join(items) if items else None

    raw = str(value or '').strip()
    if not raw:
        return None
    if ',' in raw:
        parts = [segment.strip() for segment in raw.split(',') if segment.strip()]
        if len(parts) > 1:
            return normalize_outsource(parts)
    normalized = OUTSOURCE_NORMALIZATION.get(raw.lower())
    return normalized or raw


OVERVIEW_CLOSED_WIN_STAGES = {
    'close win',
    'close won',
    'closed win',
    'closed won',
    'won',
    'closewin',
    'closewon',
    'closedwin',
    'closedwon',
}
OVERVIEW_LOST_STAGES = {
    'closed lost',
    'close lost',
    'lost',
    'closedlost',
    'closelost',
}


def normalize_overview_stage(value):
    stage = str(value or '').strip().lower()
    if stage == 'closed':
        return 'closed'
    if stage == 'lost':
        return 'lost'
    return 'open'


def classify_overview_opportunity_stage(value):
    stage = str(value or '').strip().lower()
    if not stage:
        return None
    if stage in OVERVIEW_LOST_STAGES or 'lost' in stage:
        return 'lost'
    if stage in OVERVIEW_CLOSED_WIN_STAGES:
        return 'closed'
    return normalize_overview_stage(stage)


def has_active_hire(cursor, opportunity_id):
    """Return True if an opportunity still has an active hire."""
    if opportunity_id is None:
        return False
    cursor.execute(
        """
            SELECT 1
            FROM hire_opportunity h
            JOIN opportunity o ON o.opportunity_id = h.opportunity_id
            WHERE h.opportunity_id = %s
              AND TRIM(COALESCE(o.opp_stage, '')) = 'Close Win'
              AND (
                    h.end_date IS NULL
                    OR LOWER(COALESCE(h.status, '')) = 'active'
                  )
            LIMIT 1
        """,
        (opportunity_id,),
    )
    return cursor.fetchone() is not None


def has_buyout_info(cursor, opportunity_id):
    """Return True if an opportunity has buyout info in hire_opportunity or buyouts."""
    if opportunity_id is None:
        return False
    cursor.execute(
        """
            SELECT 1
            FROM hire_opportunity
            WHERE opportunity_id = %s
              AND (
                    (buyout_dolar IS NOT NULL AND NULLIF(TRIM(CAST(buyout_dolar AS TEXT)), '') IS NOT NULL)
                    OR (buyout_daterange IS NOT NULL AND NULLIF(TRIM(CAST(buyout_daterange AS TEXT)), '') IS NOT NULL)
                  )
            LIMIT 1
        """,
        (opportunity_id,),
    )
    if cursor.fetchone() is not None:
        return True
    cursor.execute(
        """
            SELECT 1
            FROM buyouts b
            JOIN opportunity o
              ON o.account_id = b.account_id
             AND o.candidato_contratado = b.candidate_id
            WHERE o.opportunity_id = %s
            LIMIT 1
        """,
        (opportunity_id,),
    )
    return cursor.fetchone() is not None


def fetch_data_from_table(table_name):
    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute(f"SELECT * FROM {table_name}")
        colnames = [desc[0] for desc in cursor.description]
        rows = cursor.fetchall()
        data = [dict(zip(colnames, row)) for row in rows]
        cursor.close()
        conn.close()
        return data
    except Exception as exc:
        return {"error": str(exc)}


def _normalize_account_lookup(value):
    return re.sub(r"\s+", " ", str(value or "").strip().lower())


def _account_name_candidates(value):
    raw = str(value or "").strip()
    if not raw:
        return []
    candidates = [raw]
    for separator in (" - ", " – ", " — "):
        if separator in raw:
            before = raw.split(separator, 1)[0].strip()
            if before:
                candidates.append(before)
    seen = set()
    unique = []
    for candidate in candidates:
        key = _normalize_account_lookup(candidate)
        if key and key not in seen:
            seen.add(key)
            unique.append(candidate)
    return unique


def _find_account_duplicates(cursor, *, name=None, mail=None):
    matches = []
    seen = set()

    def add_rows(rows, match_type):
        for row in rows or []:
            account_id = row["account_id"] if isinstance(row, dict) else row[0]
            if account_id in seen:
                continue
            seen.add(account_id)
            if isinstance(row, dict):
                matches.append({
                    "account_id": row.get("account_id"),
                    "client_name": row.get("client_name"),
                    "mail": row.get("mail"),
                    "account_manager": row.get("account_manager"),
                    "match_type": match_type,
                })
            else:
                matches.append({
                    "account_id": row[0],
                    "client_name": row[1],
                    "mail": row[2],
                    "account_manager": row[3],
                    "match_type": match_type,
                })

    email = str(mail or "").strip().lower()
    if email:
        cursor.execute(
            """
            SELECT account_id, client_name, mail, account_manager
            FROM account
            WHERE LOWER(TRIM(mail)) = LOWER(TRIM(%s))
            LIMIT 5
            """,
            (email,),
        )
        add_rows(cursor.fetchall(), "email")

    for candidate in _account_name_candidates(name):
        cursor.execute(
            """
            SELECT account_id, client_name, mail, account_manager
            FROM account
            WHERE LOWER(TRIM(client_name)) = LOWER(TRIM(%s))
            LIMIT 5
            """,
            (candidate,),
        )
        add_rows(cursor.fetchall(), "client_name")

    return matches


@bp.route('/accounts/duplicate-check', methods=['GET', 'POST'])
def check_account_duplicates():
    data = request.get_json(silent=True) or {}
    name = request.args.get("name") or data.get("name") or data.get("client_name")
    mail = request.args.get("mail") or data.get("mail")

    try:
        conn = get_connection()
        cursor = conn.cursor(cursor_factory=RealDictCursor)
        matches = _find_account_duplicates(cursor, name=name, mail=mail)
        cursor.close()
        conn.close()
        return jsonify({
            "duplicate": bool(matches),
            "matches": matches,
        })
    except Exception as exc:
        logging.exception("❌ duplicate account check failed")
        return jsonify({"error": str(exc)}), 500

@bp.route('/opportunities')
def get_opportunities():
    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("""
            SELECT o.*, 
                u.user_name AS sales_lead_name,
                a.client_name AS client_name,
                COALESCE(a.vintti_ai, FALSE) AS vintti_ai,
                COALESCE(a.vintti_internal, FALSE) AS vintti_internal
            FROM opportunity o
            LEFT JOIN users u ON o.opp_sales_lead = u.email_vintti
            LEFT JOIN account a ON o.account_id = a.account_id
        """)

        rows = cursor.fetchall()
        colnames = [desc[0] for desc in cursor.description]
        data = [dict(zip(colnames, row)) for row in rows]

        cursor.close()
        conn.close()

        return jsonify(data)
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/accounts/<account_id>')
def get_account_by_id(account_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("""
            WITH h_active AS (
            SELECT DISTINCT ON (opportunity_id, candidate_id)
                    h.opportunity_id, h.candidate_id, h.salary, h.fee, h.revenue, h.start_date
            FROM hire_opportunity h
            JOIN opportunity o ON o.opportunity_id = h.opportunity_id
            WHERE h.end_date IS NULL
              AND TRIM(COALESCE(o.opp_stage, '')) = 'Close Win'
            ORDER BY h.opportunity_id, h.candidate_id, h.start_date DESC NULLS LAST
            )
            SELECT
            COALESCE(SUM(CASE WHEN o.opp_model ILIKE 'recruiting'
                                THEN COALESCE(h.revenue,0) END), 0) AS trr,
            COALESCE(SUM(CASE WHEN o.opp_model ILIKE 'staffing'
                                THEN COALESCE(h.fee,0) END), 0)     AS tsf,
            -- h.salary es numeric(12,2) (salario con centavos); el TSR se sigue
            -- mostrando entero como el resto de los totales.
            ROUND(COALESCE(SUM(CASE WHEN o.opp_model ILIKE 'staffing'
                                THEN COALESCE(h.salary,0)+COALESCE(h.fee,0) END), 0))::bigint AS tsr
            FROM opportunity o
            LEFT JOIN h_active h ON h.opportunity_id = o.opportunity_id
            WHERE o.account_id = %s;
        """, (account_id,))
        trr, tsf, tsr = cursor.fetchone() or (0,0,0)

        # persiste si querés mantener cacheado en 'account'
        cursor.execute("""
            UPDATE account
            SET trr = %s, tsf = %s, tsr = %s
            WHERE account_id = %s
        """, (trr, tsf, tsr, account_id))
        conn.commit()

        cursor.execute("SELECT * FROM account WHERE account_id = %s", (account_id,))
        row = cursor.fetchone()
        if not row:
            cursor.close(); conn.close()
            return jsonify({"error": "Account not found"}), 404

        colnames = [d[0] for d in cursor.description]
        account = dict(zip(colnames, row))
        cursor.close(); conn.close()
        return jsonify(account)
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/accounts/<account_id>/opportunities')
def get_opportunities_by_account(account_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("""
                SELECT 
                    o.*, 
                    c.name AS candidate_name
                FROM opportunity o
                LEFT JOIN candidates c ON o.candidato_contratado = c.candidate_id
                WHERE o.account_id = %s
            """, (account_id,))
        rows = cursor.fetchall()
        if not rows:
            return jsonify([])

        colnames = [desc[0] for desc in cursor.description]
        data = [dict(zip(colnames, row)) for row in rows]

        cursor.close()
        conn.close()

        return jsonify(data)
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@bp.route('/accounts/<int:account_id>/overview-cache', methods=['GET'])
def get_account_overview_cache(account_id):
    """Return cached payloads for closed opportunities in client_overview."""
    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute(
            """
                SELECT
                    co.client_overview_id,
                    co.account_id,
                    co.opportunity_id,
                    co.candidates_batches,
                    co.updated_at,
                    o.opp_stage
                FROM client_overview co
                LEFT JOIN opportunity o ON o.opportunity_id = co.opportunity_id
                WHERE co.account_id = %s
                ORDER BY co.client_overview_id ASC
            """,
            (account_id,),
        )
        rows = cursor.fetchall() or []
        payload = []
        for row in rows:
            client_overview_id, acc_id, opportunity_id, data, updated_at, live_opp_stage = row
            decoded = None
            stage = None
            if data:
                try:
                    decoded = json.loads(data)
                except Exception:
                    logging.warning(
                        "Failed to decode candidates_batches for account %s opportunity %s",
                        account_id,
                        opportunity_id,
                )
            if isinstance(decoded, dict):
                raw_stage = decoded.get('stage')
                if raw_stage is not None:
                    normalized = str(raw_stage).strip().lower()
                    if normalized in ('open', 'closed', 'lost'):
                        stage = normalized
            if stage == 'lost':
                continue
            live_stage = classify_overview_opportunity_stage(live_opp_stage)
            if live_stage == 'lost':
                continue
            if live_stage in ('open', 'closed'):
                stage = live_stage
            payload.append(
                {
                    "client_overview_id": client_overview_id,
                    "account_id": acc_id,
                    "opportunity_id": opportunity_id,
                    "snapshot": decoded,
                    "stage": stage,
                    "updated_at": updated_at.isoformat() if isinstance(updated_at, datetime) else None,
                }
            )
        cursor.close()
        conn.close()
        return jsonify(payload)
    except Exception as e:
        logging.exception("❌ get_account_overview_cache failed")
        return jsonify({"error": str(e)}), 500


@bp.route('/accounts/<int:account_id>/overview-cache', methods=['PUT'])
def upsert_account_overview_cache(account_id):
    """Persist the provided closed opportunity payload into client_overview."""
    try:
        body = request.get_json(silent=True) or {}
        entries = body.get('opportunities')
        if not isinstance(entries, list):
            return jsonify({'error': 'opportunities array is required'}), 400

        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("SELECT COALESCE(MAX(client_overview_id), 0) FROM client_overview")
        next_id = cursor.fetchone()[0] or 0

        saved, updated, skipped, deleted = 0, 0, 0, 0
        for entry in entries:
            try:
                opportunity_id = int(entry.get('opportunity_id'))
            except (TypeError, ValueError):
                skipped += 1
                continue

            snapshot = entry.get('snapshot') or entry.get('candidates_batches') or {}
            if not isinstance(snapshot, dict):
                skipped += 1
                continue
            opportunity_snapshot = snapshot.get('opportunity')
            snapshot_opp_stage = (
                opportunity_snapshot.get('opp_stage')
                if isinstance(opportunity_snapshot, dict)
                else None
            )
            stage = classify_overview_opportunity_stage(
                snapshot_opp_stage or entry.get('stage') or snapshot.get('stage')
            ) or 'open'
            snapshot['stage'] = stage
            updated_at = entry.get('updated_at')
            snapshot['updated_at'] = updated_at

            cursor.execute(
                """
                    SELECT client_overview_id, candidates_batches
                    FROM client_overview
                    WHERE account_id = %s AND opportunity_id = %s
                """,
                (account_id, opportunity_id),
            )
            row = cursor.fetchone()
            existing_id = None
            existing_snapshot = None
            if row:
                existing_id, existing_payload = row
                if existing_payload:
                    try:
                        existing_snapshot = json.loads(existing_payload)
                    except Exception:
                        existing_snapshot = None
                if isinstance(existing_snapshot, dict):
                    existing_snapshot.setdefault('client_overview_id', existing_id)
                    opp_snapshot = existing_snapshot.get('opportunity')
                    if isinstance(opp_snapshot, dict):
                        opp_snapshot.setdefault('client_overview_id', existing_id)
                else:
                    existing_snapshot = None

            if existing_id is None:
                next_id += 1
                target_id = next_id
            else:
                target_id = existing_id

            snapshot['client_overview_id'] = target_id
            snapshot['opportunity_id'] = opportunity_id
            snapshot['account_id'] = account_id
            if isinstance(opportunity_snapshot, dict):
                opportunity_snapshot.setdefault('client_overview_id', target_id)

            payload_json = json.dumps(snapshot, sort_keys=True)

            if stage == 'lost':
                if existing_id is not None:
                    cursor.execute(
                        "DELETE FROM client_overview WHERE client_overview_id = %s",
                        (existing_id,),
                    )
                    deleted += 1
                skipped += 1
                continue

            should_remove_for_inactive_hire = (
                stage == 'closed'
                and not has_active_hire(cursor, opportunity_id)
                and not has_buyout_info(cursor, opportunity_id)
            )
            if should_remove_for_inactive_hire:
                if existing_id is not None:
                    cursor.execute(
                        "DELETE FROM client_overview WHERE client_overview_id = %s",
                        (existing_id,),
                    )
                    deleted += 1
                skipped += 1
                continue

            if existing_id is not None:
                existing_serialized = (
                    json.dumps(existing_snapshot, sort_keys=True)
                    if isinstance(existing_snapshot, dict)
                    else None
                )
                if existing_serialized == payload_json:
                    skipped += 1
                    continue
                cursor.execute(
                    """
                        UPDATE client_overview
                        SET candidates_batches = %s,
                            updated_at = COALESCE(%s::timestamptz, timezone('America/New_York', now()))
                        WHERE client_overview_id = %s
                    """,
                    (payload_json, updated_at, target_id),
                )
                updated += 1
            else:
                cursor.execute(
                    """
                        INSERT INTO client_overview (client_overview_id, account_id, opportunity_id, candidates_batches, updated_at)
                        VALUES (
                            %s, %s, %s, %s,
                            COALESCE(%s::timestamptz, timezone('America/New_York', now()))
                        )
                    """,
                    (target_id, account_id, opportunity_id, payload_json, updated_at),
                )
                saved += 1

        conn.commit()
        cursor.close()
        conn.close()
        return jsonify({'inserted': saved, 'updated': updated, 'deleted': deleted, 'skipped': skipped}), 200
    except Exception as e:
        logging.exception("❌ upsert_account_overview_cache failed")
        return jsonify({'error': str(e)}), 500


@bp.route('/accounts/<int:account_id>/overview-cache/prune-inactive', methods=['POST'])
def prune_inactive_client_overview(account_id):
    """Remove client_overview rows whose hires are no longer active."""
    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute(
            """
                SELECT co.client_overview_id, co.opportunity_id, co.candidates_batches, o.opp_stage
                FROM client_overview co
                LEFT JOIN opportunity o ON o.opportunity_id = co.opportunity_id
                WHERE co.account_id = %s
            """,
            (account_id,),
        )
        rows = cursor.fetchall() or []
        stale_ids = []
        for client_overview_id, opportunity_id, payload, live_opp_stage in rows:
            if not opportunity_id:
                stale_ids.append(client_overview_id)
                continue
            live_stage = classify_overview_opportunity_stage(live_opp_stage)
            if live_stage == 'lost':
                stale_ids.append(client_overview_id)
                continue
            stage = None
            if payload:
                try:
                    decoded = json.loads(payload)
                except Exception:
                    decoded = None
                if isinstance(decoded, dict):
                    stage = normalize_overview_stage(decoded.get('stage'))
            if stage != 'closed':
                continue
            if not has_active_hire(cursor, opportunity_id) and not has_buyout_info(cursor, opportunity_id):
                stale_ids.append(client_overview_id)
        deleted = 0
        if stale_ids:
            cursor.execute(
                "DELETE FROM client_overview WHERE client_overview_id = ANY(%s)",
                (stale_ids,),
            )
            deleted = cursor.rowcount or len(stale_ids)
            conn.commit()
        else:
            conn.commit()
        cursor.close()
        conn.close()
        return jsonify({'deleted': deleted})
    except Exception as e:
        logging.exception("❌ prune_inactive_client_overview failed")
        return jsonify({'error': str(e)}), 500

@bp.route('/opportunities/<int:opportunity_id>')
def get_opportunity_by_id(opportunity_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("""
            SELECT 
                o.*, 
                a.client_name AS account_name,
                a.size AS account_size,
                a.state AS account_state,
                a.linkedin AS account_linkedin,
                a.website AS account_website,
                a.mail AS account_mail,
                a.comments AS account_about,
                a.timezone AS account_timezone,
                -- Con qué marca sale el CV de esta vacante (Vintti vs vintti.ai). Lo lee
                -- el popup de "Send Candidates for Approval" para avisar antes de mandar
                -- y para firmar el mail con el equipo correcto.
                COALESCE(a.vintti_ai, FALSE) AS vintti_ai
            FROM opportunity o
            LEFT JOIN account a ON o.account_id = a.account_id
            WHERE o.opportunity_id = %s
            """, (opportunity_id,))
        row = cursor.fetchone()
        if not row:
            return jsonify({"error": "Opportunity not found"}), 404

        colnames = [desc[0] for desc in cursor.description]
        opportunity = dict(zip(colnames, row))
        for key in ('hr_job_description', 'career_description', 'career_requirements', 'career_additional_info'):
            if isinstance(opportunity.get(key), str):
                opportunity[key] = clean_job_description_html(opportunity[key])

        cursor.close()
        conn.close()

        return jsonify(opportunity)
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@bp.route('/opportunities/<int:opportunity_id>', methods=['DELETE'])
def delete_opportunity(opportunity_id):
    conn = None
    cursor = None
    try:
        conn = get_connection()
        cursor = conn.cursor()

        cursor.execute(
            "DELETE FROM opportunity WHERE opportunity_id = %s",
            (opportunity_id,),
        )
        if cursor.rowcount == 0:
            conn.rollback()
            return jsonify({"error": "Opportunity not found"}), 404

        conn.commit()
        return jsonify({"message": "Opportunity deleted"}), 200
    except Exception as e:
        logging.exception("❌ delete_opportunity failed")
        if conn:
            conn.rollback()
        return jsonify({"error": str(e)}), 500
    finally:
        if cursor:
            cursor.close()
        if conn:
            conn.close()

@bp.route('/opportunities', methods=['POST'])
def create_opportunity():
    data = request.get_json()
    client_name = data.get('client_name')
    opp_model = data.get('opp_model')
    position_name = data.get('position_name')
    sales_lead = data.get('sales_lead')
    opp_type = data.get('opp_type')

    # 🆕 opcionales para Replacement
    replacement_of = data.get('replacement_of')              # candidate_id
    replacement_end_date = data.get('replacement_end_date')  # 'YYYY-MM-DD'

    try:
        conn = get_connection()
        cursor = conn.cursor(cursor_factory=RealDictCursor)

        cursor.execute("SELECT account_id FROM account WHERE client_name = %s LIMIT 1", (client_name,))
        account_row = cursor.fetchone()
        if not account_row:
            return jsonify({'error': f'No account found for client_name: {client_name}'}), 400
        account_id = account_row["account_id"]

        cursor.execute("SELECT COALESCE(MAX(opportunity_id), 0) + 1 AS next_opportunity_id FROM opportunity")
        new_opportunity_id = cursor.fetchone()["next_opportunity_id"]

        cursor.execute("""
            ALTER TABLE opportunity ADD COLUMN IF NOT EXISTS deep_dive_date DATE
        """)

        cursor.execute("""
            INSERT INTO opportunity (
                opportunity_id, account_id, opp_model, opp_position_name, opp_sales_lead,
                opp_type, opp_stage, deep_dive_date, replacement_of, replacement_end_date
            ) VALUES (%s, %s, %s, %s, %s, %s, %s, CURRENT_DATE, %s, %s)
        """, (
            new_opportunity_id, account_id, opp_model, position_name, sales_lead,
            opp_type, 'Deep Dive', replacement_of, replacement_end_date
        ))

        credit_loop_notice = maybe_send_credit_available_email_for_new_opportunity(
            cursor,
            account_id=account_id,
            opportunity_id=new_opportunity_id,
            opp_model=opp_model,
            opp_position_name=position_name,
            client_name=client_name,
        )

        conn.commit()
        cursor.close(); conn.close()
        return jsonify({
            'message': 'Opportunity created successfully',
            'credit_loop_notice': credit_loop_notice,
        }), 201

    except Exception as e:
        import traceback
        print(traceback.format_exc())
        return jsonify({'error': str(e)}), 500


@bp.route('/credit-loop/opportunity-preview', methods=['POST'])
def credit_loop_opportunity_preview():
    data = request.get_json(silent=True) or {}
    client_name = (data.get('client_name') or '').strip()
    opp_model = (data.get('opp_model') or '').strip()
    if not client_name or not opp_model:
        return jsonify({
            "eligible": False,
            "available_credits": 0,
            "available_credit_amount_total": 0,
        }), 200

    try:
        conn = get_connection()
        with conn:
            with conn.cursor(cursor_factory=RealDictCursor) as cursor:
                cursor.execute(
                    """
                    SELECT account_id
                    FROM account
                    WHERE LOWER(TRIM(client_name)) = LOWER(TRIM(%s))
                    LIMIT 1
                    """,
                    (client_name,),
                )
                account_row = cursor.fetchone()
                if not account_row:
                    return jsonify({
                        "eligible": False,
                        "available_credits": 0,
                        "available_credit_amount_total": 0,
                    }), 200

                summary = get_available_credit_summary(
                    cursor,
                    int(account_row["account_id"]),
                    source_model=opp_model,
                )
                return jsonify({
                    "eligible": (summary.get("available_credits") or 0) > 0,
                    "available_credits": summary.get("available_credits") or 0,
                    "available_credit_amount_total": summary.get("available_credit_amount_total") or 0,
                    "model": opp_model,
                }), 200
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@bp.route('/credit-loop/backfill', methods=['POST'])
def backfill_credit_loop():
    try:
        conn = get_connection()
        with conn:
            with conn.cursor(cursor_factory=RealDictCursor) as cursor:
                updated = backfill_all_credits(cursor)
        return jsonify({"success": True, "updated": updated}), 200
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500

@bp.route('/accounts', methods=['GET', 'POST'])
def accounts():
    if request.method == 'GET':
        result = fetch_data_from_table("account")
        if "error" in result:
            return jsonify(result), 500
        return jsonify([{"account_name": row["client_name"]} for row in result])

    elif request.method == 'POST':
        try:
            data = request.get_json()
            print("🟢 Datos recibidos en POST /accounts:", data)

            conn = get_connection()
            cursor = conn.cursor(cursor_factory=RealDictCursor)

            duplicate_matches = _find_account_duplicates(
                cursor,
                name=data.get("name"),
                mail=data.get("mail"),
            )
            if duplicate_matches:
                cursor.close()
                conn.close()
                return jsonify({
                    "error": "duplicate_account",
                    "message": "This account may already exist.",
                    "matches": duplicate_matches,
                }), 409

            outsource = normalize_outsource(data.get("outsource"))

            query = """
                INSERT INTO account (
                    client_name, Size, timezone, state,
                    website, linkedin, comments, mail,
                    where_come_from, lead_source_detail, conversion_channel, referal_source,
                    industry, outsource, pain_points, position, type,
                    name, surname, account_manager
                ) VALUES (
                    %s, %s, %s, %s,
                    %s, %s, %s, %s,
                    %s, %s, %s, %s,
                    %s, %s, %s, %s, %s,
                    %s, %s, %s
                )
            """

            cursor.execute(query, (
                data.get("name"),             # client_name (nombre de la cuenta)
                data.get("size"),
                data.get("timezone"),
                data.get("state"),
                data.get("website"),
                data.get("linkedin"),
                data.get("about"),
                data.get("mail"),
                normalize_lead_source(data.get("where_come_from")),
                data.get("lead_source_detail"),
                data.get("conversion_channel"),
                data.get("referal_source"),

                # 🆕 Nuevos campos
                data.get("industry"),         # industry
                outsource,                    # categorical outsource source
                normalize_pain_point(data.get("pain_points")),  # pain_points
                data.get("position"),         # position
                data.get("type"),             # type
                data.get("contact_name"),     # name (en la tabla)
                data.get("contact_surname"),  # surname (en la tabla)
                data.get("account_manager")   # sales lead / account manager
            ))

            conn.commit()
            cursor.close()
            conn.close()

            return jsonify({"message": "Account created successfully"}), 201

        except Exception as e:
            import traceback
            print(traceback.format_exc())
            return jsonify({"error": str(e)}), 500

@bp.route('/opportunities/<int:opportunity_id>/hubspot-hire-applied', methods=['POST'])
def mark_hubspot_hire_applied(opportunity_id):
    """Sella que alguien ya aplico al hire los valores que trajo HubSpot.

    Lo llama el boton "Aplicar" del panel de la solapa Hire (candidate-details.js)
    para que el panel deje de sugerir los mismos numeros en cada visita. No toca
    ningun monto: los escribe el camino normal de la solapa Hire.
    """
    conn = None
    try:
        conn = get_connection()
        with conn:
            with conn.cursor(cursor_factory=RealDictCursor) as cursor:
                cursor.execute(
                    """
                    UPDATE opportunity
                       SET hubspot_hire_applied_at = NOW()
                     WHERE opportunity_id = %s
                    RETURNING hubspot_hire_applied_at
                    """,
                    (opportunity_id,),
                )
                row = cursor.fetchone()
                if not row:
                    return jsonify({"error": "Opportunity not found"}), 404
        return jsonify({
            "success": True,
            "hubspot_hire_applied_at": row["hubspot_hire_applied_at"],
        }), 200
    except Exception as e:
        logging.exception("mark_hubspot_hire_applied failed")
        return jsonify({"error": str(e)}), 500
    finally:
        if conn:
            conn.close()


@bp.route('/opportunities/<int:opportunity_id>', methods=['PATCH'])
def update_opportunity_stage(opportunity_id):
    data = request.get_json()
    new_stage = data.get('opp_stage')

    if new_stage is None:
        return jsonify({'error': 'opp_stage is required'}), 400

    try:
        conn = get_connection()
        credit_notice = None
        credit_created = None
        client_inactive_payload = None
        with conn:
            with conn.cursor(cursor_factory=RealDictCursor) as cursor:
                cursor.execute(
                    """
                    SELECT opp_stage, account_id
                    FROM opportunity
                    WHERE opportunity_id = %s
                    """,
                    (opportunity_id,),
                )
                row = cursor.fetchone()
                if not row:
                    return jsonify({"error": "Opportunity not found"}), 404
                previous_stage = row.get("opp_stage")
                account_id = row.get("account_id")
                stage_changed = (previous_stage or "").strip() != (new_stage or "").strip()

                # Estado CRM ANTES de mover el stage. Caso que esto cubre: al cliente
                # se le fue el último contractor pero quedó un REEMPLAZO abierto, así
                # que la cuenta estaba en 'Lead in Process' y candidates_routes no
                # avisó. Si ese reemplazo se marca Closed Lost, recién ahí la cuenta
                # queda 'Inactive Client' y el mail sale desde acá.
                account_status_before = derive_account_status(cursor, account_id)

                _ensure_opportunity_stage_date_columns(cursor)

                cursor.execute(
                    """
                    UPDATE opportunity
                    SET opp_stage = %s,
                        deep_dive_date = CASE
                            WHEN %s THEN COALESCE(deep_dive_date, CURRENT_DATE)
                            ELSE deep_dive_date
                        END,
                        nda_sent_date = CASE
                            WHEN %s THEN COALESCE(nda_sent_date, CURRENT_DATE)
                            ELSE nda_sent_date
                        END,
                        signed_date = CASE
                            WHEN %s THEN COALESCE(signed_date, %s)
                            ELSE signed_date
                        END,
                        stage_before_closed_lost = CASE
                            WHEN %s THEN %s
                            ELSE stage_before_closed_lost
                        END
                    WHERE opportunity_id = %s
                    """,
                    (
                        new_stage,
                        stage_changed and _is_deep_dive_stage(new_stage),
                        stage_changed and _is_nda_sent_stage(new_stage),
                        stage_changed and _is_signed_stage(new_stage),
                        today_ar(),
                        stage_changed and _is_closed_lost_stage(new_stage),
                        previous_stage,
                        opportunity_id,
                    ),
                )

                if stage_changed:
                    create_stage_todos(cursor, opportunity_id, new_stage)
                    if _is_signed_stage(new_stage):
                        _mark_signed_hire_active(cursor, opportunity_id)
                    elif not _stage_keeps_hire(new_stage):
                        # La opp retrocede a un stage pre-firma: el deal se cayó,
                        # así que el hire no debe seguir contando en las métricas.
                        _unmark_signed_hire_active(cursor, opportunity_id)

                if str(new_stage or "").strip().lower() == "close win" and account_id:
                    credit_notice = maybe_send_credit_available_email(cursor, opportunity_id)
                    credit_created = create_credit_for_close_win(cursor, opportunity_id)

                if stage_changed:
                    account_status_after = derive_account_status(cursor, account_id)
                    if became_inactive_from_stage_change(account_status_before, account_status_after):
                        client_inactive_payload = build_client_inactive_email(
                            cursor, account_id, TRIGGER_OPPORTUNITY_LOST
                        )

        # Fuera del `with conn`: la transacción ya commiteó, así que el POST del mail
        # no deja la conexión tomada, y si falla el stage igual quedó guardado.
        client_inactive_notice = None
        if client_inactive_payload:
            try:
                client_inactive_notice = send_client_inactive_email(client_inactive_payload)
            except Exception as email_error:
                logging.exception('Failed to send client inactive email')
                client_inactive_notice = {'sent': False, 'error': str(email_error)}

        # Sync INVERSO: el hub le avisa a HubSpot que la opp llegó a Signed / Close Win.
        #
        # Va acá abajo, fuera del `with conn`, por las mismas dos razones que el mail:
        # una llamada HTTP de hasta 30s (con reintentos de rate limit) adentro de la
        # transacción dejaría el cambio de stage abierto todo ese rato, y un error de
        # HubSpot haría rollback de un stage que la persona ya movió.
        #
        # Y además tiene que leer los montos DESPUÉS del commit: create_credit_for_close_win
        # corre adentro de la transacción y el Credit Loop pisa ho.fee/ho.revenue
        # (utils/credit_loop.py:867-902). Leyendo antes le mandaríamos a HubSpot un
        # número que el hub ya no tiene.
        hubspot_push_notice = None
        if stage_changed:
            hubspot_push_notice = _maybe_push_stage_to_hubspot(opportunity_id, new_stage)

        # Aviso a Slack de opp nueva en Sourcing (sólo la primera vez). En un hilo
        # y después del commit, como el resto: nunca frena ni deshace el stage.
        if stage_changed and (new_stage or "").strip() == SOURCING_STAGE:
            notify_first_sourcing_async(opportunity_id, previous_stage)

        return jsonify({
            'success': True,
            'credit_loop_notice': credit_notice,
            'credit_loop_created': credit_created,
            'client_inactive_email_notice': client_inactive_notice,
            'hubspot_push': hubspot_push_notice,
        }), 200

    except Exception as e:
        print("Error updating stage:", e)
        return jsonify({'error': str(e)}), 500

@bp.route('/accounts/<account_id>/candidates')
def get_candidates_by_account(account_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("""
            SELECT Name, employee_revenue, employee_fee, employee_salary, employee_type, peoplemodel
            FROM candidates
            WHERE account_id = %s
        """, (account_id,))
        rows = cursor.fetchall()
        if not rows:
            return jsonify([])

        colnames = [desc[0] for desc in cursor.description]
        data = [dict(zip(colnames, row)) for row in rows]

        cursor.close()
        conn.close()

        return jsonify(data)
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/opportunities/<int:opportunity_id>/candidates')
def get_candidates_by_opportunity(opportunity_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()

        # La columna la crea la migración 20260902 (o el propio endpoint de
        # envío). Acá sólo se lee, así que se consulta el catálogo en vez de
        # hacer un ADD COLUMN en el path de lectura.
        signoff_sent_col = (
            "oc.signoff_email_sent_at"
            if signoff_sent_column_exists(cursor)
            else "NULL::timestamptz AS signoff_email_sent_at"
        )

        cursor.execute(f"""
            SELECT 
                c.candidate_id,
                c.name,
                c.email,
                c.stage AS candidate_stage,
                c.country,
                c.employee_salary,
                c.salary_range,
                COALESCE(bl.is_blacklisted, FALSE) AS is_blacklisted,
                oc.stage_batch,
                COALESCE(
                    NULLIF(TRIM(oc.stage_pipeline), ''),
                    NULLIF(TRIM(c.stage), ''),
                    'Contactado'
                ) AS stage_pipeline,
                COALESCE(
                    NULLIF(TRIM(oc.stage_pipeline), ''),
                    NULLIF(TRIM(c.stage), ''),
                    'Contactado'
                ) AS stage,
                oc.sign_off,
                {signoff_sent_col},
                oc.star
            FROM candidates c
            INNER JOIN opportunity_candidates oc ON c.candidate_id = oc.candidate_id
            LEFT JOIN LATERAL (
                SELECT TRUE AS is_blacklisted
                FROM blacklist b
                WHERE b.candidate_id = c.candidate_id
                LIMIT 1
            ) bl ON TRUE
            WHERE oc.opportunity_id = %s
        """, (opportunity_id,))

        rows = cursor.fetchall()
        colnames = [desc[0] for desc in cursor.description]
        data = [dict(zip(colnames, row)) for row in rows]

        cursor.close()
        conn.close()

        return jsonify(data)

    except Exception as e:
        import traceback
        print("❌ ERROR EN GET /opportunities/<id>/candidates")
        print(traceback.format_exc())
        return jsonify({"error": str(e)}), 500

@bp.route('/batches/<int:batch_id>/candidates', methods=['GET'])
def get_candidates_by_batch(batch_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()
        
        query = """
            SELECT c.*, cb.status
            FROM candidates_batches cb
            JOIN candidates c ON cb.candidate_id = c.candidate_id
            WHERE cb.batch_id = %s
        """
        cursor.execute(query, (batch_id,))
        rows = cursor.fetchall()
        columns = [desc[0] for desc in cursor.description]
        candidates = [dict(zip(columns, row)) for row in rows]

        return jsonify(candidates)
    except Exception as e:
        logging.error(f"Error al obtener candidatos del batch {batch_id}: {e}")
        return jsonify({'error': 'Error al obtener los candidatos del batch'}), 500
    finally:
        if cursor:
            cursor.close()
        if conn:
            conn.close()

# Los campos que arman el bloque contra el que el CV Review califica un CV
# (cv_review_routes._current_jd_block).
_CV_REVIEW_JD_FIELDS = (
    'hr_job_description', 'career_description', 'career_requirements',
    'opp_position_name', 'career_country', 'years_experience',
)


@bp.route('/opportunities/<int:opportunity_id>/fields', methods=['PATCH'])
def update_opportunity_fields(opportunity_id):
    from datetime import date, datetime
    import logging, json

    def _to_date_or_none(v):
        """Soporta 'YYYY-MM-DD' o cualquier string con 'T' (toma solo la fecha)."""
        if v in (None, '', 'null'):
            return None
        if isinstance(v, date) and not isinstance(v, datetime):
            return v  # ya es date
        if isinstance(v, datetime):
            return v.date()
        if isinstance(v, str):
            s = v.strip()
            # caso ideal: 'YYYY-MM-DD'
            try:
                if len(s) == 10 and s[4] == '-' and s[7] == '-':
                    return date.fromisoformat(s)
            except Exception:
                pass
            # si vino como ISO con hora: 'YYYY-MM-DDTHH:MM:SSZ'
            try:
                # no usamos dateutil para no agregar dependencia: cortamos a 10
                return date.fromisoformat(s[:10])
            except Exception:
                raise ValueError(f"Invalid date format for value: {v!r}")
        raise ValueError(f"Unsupported date type for value: {type(v)}")

    data = request.get_json() or {}
    logging.info("📥 PATCH /opportunities/%s/fields payload=%s",
                 opportunity_id, json.dumps(data, default=str))

    candidate_hired_id = data.get('candidato_contratado')

    updatable_fields = [
        'nda_signature_or_start_date',
        'since_sourcing',
        'opp_position_name',
        'opp_model',
        'min_budget',
        'max_budget',
        'min_salary',
        'max_salary',
        'years_experience',
        'fee',
        'opp_comments',
        'first_meeting_recording',
        # Estaba faltando desde que se agrego el input en docs/opportunity-detail.html:
        # el blur PATCHeaba deepdive_recording, no matcheaba ninguna columna de esta
        # lista y la respuesta era 400 "No valid fields provided", que el JS solo
        # loguea. Resultado: 0 de 741 opps tenian el campo cargado.
        'deepdive_recording',
        'opp_close_date',
        # Lo carga el popup de Close Win y es lo que el push le manda a HubSpot,
        # donde la propiedad es obligatoria al cerrar el deal.
        'mkt_collab',
        'opp_sales_lead',
        'opp_hr_lead',
        'hr_job_description',
        'comments',
        'motive_close_lost',
        'client_interviewing_process',
        'replacement_of',
        'replacement_end_date',        # 👈 asegúrate de tratarla como DATE
        'candidato_contratado',
        'cantidad_entrevistados',

        # Career Site
        'career_job_id',
        'career_job',
        'career_country',
        'career_city',
        'career_job_type',
        'career_seniority',
        'career_years_experience',
        'career_experience_level',
        'career_field',
        'career_modality',
        'career_tools',   # JSON/text
        'career_description',
        'career_requirements',
        'career_additional_info',
        'career_published',
        'expected_fee',
        'expected_revenue',
        'details_close_lost'
    ]

    # 🔹 Normaliza HTML ruidoso de Job Description / Career Site antes de persistir
    for key in ('hr_job_description', 'career_description', 'career_requirements', 'career_additional_info'):
        if key in data and isinstance(data[key], str):
            data[key] = clean_job_description_html(data[key])

    # 👉 Campos que deben guardarse como DATE puro (sin hora)
    DATE_FIELDS = {
        'opp_close_date',
        'nda_signature_or_start_date',
        'since_sourcing',
        'replacement_end_date',
    }

    updates, values = [], []
    for field in updatable_fields:
        if field in data:
            val = data[field]
            if field in DATE_FIELDS:
                try:
                    val = _to_date_or_none(val)
                except ValueError as e:
                    return jsonify({'error': str(e), 'field': field}), 400
            updates.append(f"{field} = %s")
            values.append(val)

    if not updates and candidate_hired_id is None:
        logging.warning("⚠️ Nada que actualizar y sin candidato_contratado")
        return jsonify({'error': 'No valid fields provided'}), 400

    try:
        conn = get_connection()
        with conn:
            with conn.cursor(cursor_factory=RealDictCursor) as cursor:
                previous_model = None
                if "opp_model" in data:
                    cursor.execute(
                        "SELECT opp_model FROM opportunity WHERE opportunity_id = %s",
                        (opportunity_id,),
                    )
                    previous_model = (cursor.fetchone() or {}).get("opp_model")

                previous = None
                if "opp_hr_lead" in data or "replacement_of" in data:
                    cursor.execute(
                        """
                        SELECT opp_hr_lead, replacement_of
                        FROM opportunity
                        WHERE opportunity_id = %s
                        """,
                        (opportunity_id,),
                    )
                    previous = cursor.fetchone() or {}
                # 1) Update de opportunity (sin ::date — ya enviamos objetos date)
                if updates:
                    logging.info("🛠 SET %s", ', '.join(updates))
                    values.append(opportunity_id)
                    cursor.execute(f"""
                        UPDATE opportunity
                           SET {', '.join(updates)}
                         WHERE opportunity_id = %s
                    """, values)
                    logging.info("✅ UPDATE opportunity (%s filas)", cursor.rowcount)

                    # Que el sync de HubSpot no pise esta correccion la primera vez que
                    # vea el deal (utils/opp_model_edits.py, caso founderfirst #825).
                    if "opp_model" in data:
                        mark_model_edited(cursor, opportunity_id, previous_model, data.get("opp_model"))

                # 2) Efectos de Close Win (si vino candidato_contratado)
                if candidate_hired_id is not None:
                    try:
                        candidate_hired_id = int(candidate_hired_id)
                    except (TypeError, ValueError):
                        return jsonify({'error': 'candidato_contratado must be an integer'}), 400

                    # SOLO los batches de ESTA opportunity: el fallback sin filtro
                    # de opp que había acá pisaba batches de otras opps del mismo
                    # candidato cuando no tenía batch en esta.
                    cursor.execute("""
                        UPDATE candidates_batches cb
                           SET status = %s
                         WHERE cb.candidate_id = %s
                           AND EXISTS (
                                 SELECT 1
                                   FROM batch b
                                  WHERE b.batch_id = cb.batch_id
                                    AND b.opportunity_id = %s
                           )
                    """, ('Candidate hired', candidate_hired_id, opportunity_id))
                    logging.info("🟢 candidates_batches actualizado")

                    # si la opp venía de otro contratado, deshacer su hire
                    clear_stale_hire_for_opportunity(cursor, opportunity_id, candidate_hired_id)

                if previous is not None:
                    new_hr_lead = (data.get("opp_hr_lead") or "").strip() if "opp_hr_lead" in data else None
                    old_hr_lead = (previous.get("opp_hr_lead") or "").strip()
                    if new_hr_lead and new_hr_lead != old_hr_lead:
                        create_assignment_todo(cursor, opportunity_id, new_hr_lead)

                    if "replacement_of" in data:
                        new_replacement = data.get("replacement_of")
                        if new_replacement and new_replacement != previous.get("replacement_of"):
                            create_replacement_todo(cursor, opportunity_id)

        # Fuera del `with conn:` (ya commiteado) y sin levanta: si cambió algo de lo que lee el
        # juez del CV Review, los reviews todavía pendientes se re-califican contra la JD
        # nueva. Adentro compara la huella, así que un blur sin cambios no llama a OpenAI.
        if any(k in data for k in _CV_REVIEW_JD_FIELDS):
            try:
                from routes.cv_review_routes import rescore_pending_for_opportunity
                rescore_pending_for_opportunity(opportunity_id)
            except Exception:
                logging.exception("cv_review rescore trigger failed (opp=%s)", opportunity_id)

        return jsonify({'success': True}), 200

    except Exception as e:
        logging.exception("❌ Error updating opportunity fields (opp=%s)", opportunity_id)
        return jsonify({'error': str(e)}), 500

# Quienes editan los campos de la cuenta con el lapiz de Account Details, y con eso
# escriben en HubSpot (utils/account_hubspot_push.py). Misma lista en
# ACCOUNT_EDITORS de docs/assets/js/account-details.js: si tocas una, toca la otra.
ACCOUNT_EDITORS = {
    "pgonzales@vintti.com",
    "agustin@vintti.com",
    "lara@vintti.com",
    "pilar@vintti.com",
}

# Columnas que hasta el lapiz no se editaban desde ninguna pagina: quedan sólo para
# ACCOUNT_EDITORS. Las demas (size, state, mail, website...) se siguen editando desde
# opportunity-detail por cualquiera, y frenarlas acá rompería esa pantalla.
ACCOUNT_EDITOR_ONLY_FIELDS = {'name', 'surname', 'industry', 'position', 'type', 'credit_loop'}


@bp.route('/accounts/hubspot-options', methods=['GET'])
def account_hubspot_options():
    """Opciones de los campos que en HubSpot son desplegables (read-only)."""
    try:
        from utils.account_hubspot_push import select_options
        return jsonify({'options': select_options()}), 200
    except Exception as exc:  # noqa: BLE001
        logging.exception('No se pudieron leer las opciones de HubSpot')
        return jsonify({'options': {}, 'error': str(exc)[:300]}), 200


@bp.route('/accounts/<account_id>', methods=['PATCH'])
def update_account_fields(account_id):
    data = request.get_json() or {}
    editor_email = (request.headers.get('X-User-Email') or '').strip().lower()
    push_hubspot = str(request.args.get('push_hubspot') or '').lower() in ('1', 'true', 'yes')
    is_editor = editor_email in ACCOUNT_EDITORS
    if (push_hubspot or ACCOUNT_EDITOR_ONLY_FIELDS & set(data)) and not is_editor:
        return jsonify({'error': 'You do not have permission to edit these account fields.'}), 403

    allowed_fields = [
        'client_name',
        'size',
        'state',
        'linkedin',
        'website',
        'mail',
        'comments',
        'timezone',
        'pain_points',
        'priority',
        'contract',
        'where_come_from',
        'lead_source_detail',
        'conversion_channel',
        'calculated_status',
        'account_manager',
        'account_status', 
        'referal_source',
        'outsource',
        'vintti_ai',
        'billing_email',
        'name',
        'surname',
        'industry',
        'position',
        'type',
        'credit_loop',
    ]


    updates = []
    saved = {}
    values = []

    for field in allowed_fields:
        if field in data:
            updates.append(f"{field} = %s")
            if field == 'pain_points':
                values.append(normalize_pain_point(data[field]))
            elif field == 'where_come_from':
                values.append(normalize_lead_source(data[field]))
            elif field == 'outsource':
                values.append(normalize_outsource(data[field]))
            elif field == 'account_manager':
                # Freno contra un front cacheado que todavia manda al AM viejo.
                # Ver utils/am_roster.normalize_account_manager: el 2026-09-21 esto
                # deshizo 80 de las 123 cuentas migradas en cuestion de horas.
                values.append(normalize_account_manager(data[field]))
            else:
                values.append(data[field])
            saved[field] = values[-1]

    if not updates:
        return jsonify({'error': 'No valid fields provided'}), 400

    values.append(account_id)
    previous = {}

    try:
        conn = get_connection()
        cursor = conn.cursor()

        if push_hubspot:
            # Foto de antes: si HubSpot rechaza el valor (email inválido o de otro
            # contacto), se vuelve a esto para que los dos sistemas no queden distintos.
            cursor.execute(
                f"SELECT {', '.join(saved)} FROM account WHERE account_id = %s",
                (account_id,),
            )
            row = cursor.fetchone()
            if row:
                previous = dict(zip(saved, row))

        cursor.execute(f"""
            UPDATE account
            SET {', '.join(updates)}
            WHERE account_id = %s
        """, values)

        conn.commit()
        cursor.close()
        conn.close()

    except Exception as e:
        print("Error updating account fields:", e)
        return jsonify({'error': str(e)}), 500

    response = {'success': True}
    if push_hubspot:
        # Despues del commit y fuera de la transaccion, como _maybe_push_stage_to_hubspot:
        # el valor ya quedo en el hub aunque HubSpot falle. push_account_fields nunca levanta.
        from utils.account_hubspot_push import push_account_fields
        hubspot = push_account_fields(account_id, saved)
        rejected = [
            o['campo'] for o in hubspot.get('omitidos', [])
            if o.get('motivo') == 'invalido' and o.get('campo') in previous
        ] + [
            r['campo'] for r in hubspot.get('rechazados', []) if r.get('campo') in previous
        ]
        if rejected:
            # HubSpot no lo acepta nunca: el hub vuelve al valor anterior. Si no, el
            # hub queda distinto de HubSpot hasta que el sync lo pise (o para siempre,
            # si nadie toca el deal).
            try:
                conn = get_connection()
                with conn:
                    with conn.cursor() as cur:
                        cur.execute(
                            f"UPDATE account SET {', '.join(f'{c} = %s' for c in rejected)} "
                            "WHERE account_id = %s",
                            [previous[c] for c in rejected] + [account_id],
                        )
                conn.close()
                hubspot['revertidos'] = {c: previous[c] for c in rejected}
            except Exception:  # noqa: BLE001
                logging.exception('account %s: no se pudo revertir %s', account_id, rejected)
        response['hubspot'] = hubspot
    return jsonify(response), 200

@bp.route('/accounts/sales-lead/suggest/bulk', methods=['POST'])
def suggest_sales_lead_bulk():
    payload = request.get_json(silent=True) or {}
    account_ids = payload.get("account_ids") or []
    # normaliza ints
    ids = []
    for x in account_ids:
        try:
            ids.append(int(x))
        except Exception:
            pass

    if not ids:
        return jsonify({}), 200

    try:
        conn = get_connection()
        out = {}

        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            # 1) breakdown completo por account
            cur.execute("""
                SELECT
                    o.account_id::int AS account_id,
                    LOWER(TRIM(o.opp_sales_lead)) AS opp_sales_lead,
                    COUNT(*)::int AS cnt,
                    MAX(o.opportunity_id)::int AS last_opportunity_id
                FROM opportunity o
                WHERE o.account_id = ANY(%s)
                  AND o.opp_sales_lead IS NOT NULL
                  AND TRIM(o.opp_sales_lead) <> ''
                GROUP BY 1, 2
                ORDER BY account_id ASC, cnt DESC, last_opportunity_id DESC, opp_sales_lead ASC;
            """, (ids,))
            rows = cur.fetchall() or []

        conn.close()

        # arma breakdown por account y elige top1
        by_acc = {}
        for r in rows:
            acc = r["account_id"]
            by_acc.setdefault(acc, []).append({
                "opp_sales_lead": r["opp_sales_lead"],
                "cnt": r["cnt"],
                "last_opportunity_id": r["last_opportunity_id"],
            })

        for acc_id in ids:
            br = by_acc.get(acc_id, [])
            suggested = br[0]["opp_sales_lead"] if br else None
            out[str(acc_id)] = {
                "suggested_sales_lead": suggested,
                "breakdown": br
            }

        return jsonify(out), 200

    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/accounts/<int:account_id>/sales-lead/suggest', methods=['GET'])
def suggest_sales_lead_for_account(account_id: int):
    """
    Devuelve el sales lead sugerido basado en las opportunities del account:
    - majority winner por opp_sales_lead
    - tie-break: last_opportunity_id más alto
    Response:
      {
        "account_id": 123,
        "suggested_sales_lead": "bahia@vintti.com",
        "breakdown": [
          {"opp_sales_lead":"bahia@vintti.com","cnt":4,"last_opportunity_id":98},
          {"opp_sales_lead":"lara@vintti.com","cnt":2,"last_opportunity_id":77}
        ]
      }
    """
    try:
        conn = get_connection()
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            cur.execute("""
                SELECT
                    LOWER(TRIM(o.opp_sales_lead)) AS opp_sales_lead,
                    COUNT(*)::int AS cnt,
                    MAX(o.opportunity_id)::int AS last_opportunity_id
                FROM opportunity o
                WHERE o.account_id = %s
                  AND o.opp_sales_lead IS NOT NULL
                  AND TRIM(o.opp_sales_lead) <> ''
                GROUP BY 1
                ORDER BY cnt DESC, last_opportunity_id DESC, opp_sales_lead ASC;
            """, (account_id,))
            rows = cur.fetchall() or []

        conn.close()

        suggested = rows[0]["opp_sales_lead"] if rows else None
        return jsonify({
            "account_id": account_id,
            "suggested_sales_lead": suggested,
            "breakdown": rows
        }), 200

    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/opportunities/<int:opportunity_id>/candidates/<int:candidate_id>/stage', methods=['PATCH'])
def update_stage_pipeline(opportunity_id, candidate_id):
    data = request.get_json()
    print("📥 PATCH /stage recibido")
    print("🟡 opportunity_id:", opportunity_id)
    print("🟡 candidate_id:", candidate_id)
    print("🟡 payload:", data)

    stage_pipeline = data.get('stage_pipeline')

    if stage_pipeline is None:
        print("❌ stage_pipeline no recibido")
        return jsonify({'error': 'stage_pipeline is required'}), 400

    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("""
            SELECT stage_pipeline FROM opportunity_candidates
            WHERE opportunity_id = %s AND candidate_id = %s
        """, (opportunity_id, candidate_id))
        prev = cursor.fetchone()
        previous_stage = (prev[0] or '').strip() if prev else ''
        cursor.execute("""
            UPDATE opportunity_candidates
            SET stage_pipeline = %s
            WHERE opportunity_id = %s AND candidate_id = %s
        """, (stage_pipeline, opportunity_id, candidate_id))
        conn.commit()
        cursor.close()
        conn.close()
        print("✅ stage_pipeline actualizado")

        # Entró a Second Interview: mail de referencias a Agostina + la recruiter,
        # que se repite cada 24 h hasta que marquen "References filled". Va después
        # del commit y nunca levanta: un mail fallido no deshace el movimiento.
        reminder = None
        if (str(stage_pipeline).strip() == SECOND_INTERVIEW_STAGE
                and previous_stage != SECOND_INTERVIEW_STAGE):
            reminder = start_second_interview_refs_reminder(opportunity_id, candidate_id)
        return jsonify({'success': True, 'references_reminder': reminder}), 200
    except Exception as e:
        print("❌ ERROR DB:", e)
        return jsonify({'error': str(e)}), 500

@bp.route('/opportunities/<int:opportunity_id>/candidates/<int:candidate_id>/signoff', methods=['PATCH'])
def update_signoff_status(opportunity_id, candidate_id):
    data = request.get_json()
    sign_off = data.get('sign_off')

    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("""
            UPDATE opportunity_candidates
            SET sign_off = %s
            WHERE opportunity_id = %s AND candidate_id = %s
        """, (sign_off, opportunity_id, candidate_id))
        conn.commit()
        cursor.close()
        conn.close()
        return jsonify({'success': True}), 200
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@bp.route('/opportunities/<int:opportunity_id>/signoff-emails', methods=['POST'])
def send_signoff_emails(opportunity_id):
    """Manda el mail de sign off, uno por candidato, y deja registro.

    Un mail por destinatario (no un solo mail con todos en el `to`, que haria
    que cada candidato rechazado vea las direcciones de los demas) y con el
    placeholder XXX del template reemplazado por su nombre.

    Se saltea a quien ya recibio el sign off EN ESTA vacante
    (`opportunity_candidates.signoff_email_sent_at`).
    """
    data = request.get_json(silent=True) or {}
    raw_ids = data.get('candidate_ids') or []
    subject = (data.get('subject') or '').strip()
    body = data.get('body') or ''

    candidate_ids = []
    for cid in raw_ids:
        try:
            candidate_ids.append(int(cid))
        except (TypeError, ValueError):
            continue

    if not candidate_ids:
        return jsonify({'error': 'candidate_ids is required'}), 400
    if not subject or not body.strip():
        return jsonify({'error': 'subject and body are required'}), 400

    result = {'sent': [], 'skipped': [], 'no_email': [], 'failed': []}

    conn = None
    try:
        conn = get_connection()
        with conn.cursor(cursor_factory=RealDictCursor) as cur:
            ensure_signoff_sent_column(cur)
            conn.commit()

            cur.execute("""
                SELECT c.candidate_id,
                       c.name,
                       c.email,
                       oc.signoff_email_sent_at
                  FROM candidates c
                  INNER JOIN opportunity_candidates oc
                          ON oc.candidate_id = c.candidate_id
                 WHERE oc.opportunity_id = %s
                   AND c.candidate_id = ANY(%s)
            """, (opportunity_id, candidate_ids))
            rows = cur.fetchall()

        for row in rows:
            cid = row['candidate_id']
            name = row['name'] or ''
            email = (row['email'] or '').strip()
            entry = {'candidate_id': cid, 'name': name, 'email': email}

            if row['signoff_email_sent_at']:
                result['skipped'].append(entry)
                continue
            if '@' not in email:
                result['no_email'].append(entry)
                continue

            try:
                # Va por el /send_email FIJO de produccion (post_transactional_email),
                # no por SendGrid directo: el backend corriendo local no llega a
                # SendGrid (CERTIFICATE_VERIFY_FAILED del interceptor TLS de la
                # maquina). Mismo patron que reminders / reference feedback.
                sent = post_transactional_email(
                    [email],
                    subject,
                    personalize_signoff_body(body, name),
                    f'signoff opp {opportunity_id} cand {cid}',
                )
                if not sent.get('sent'):
                    raise RuntimeError(f"/send_email respondio {sent.get('status_code')}")
            except Exception as e:
                logging.exception("🧨 Fallo el sign off de %s (%s)", cid, email)
                result['failed'].append(dict(entry, error=str(e)))
                continue

            with conn.cursor() as cur:
                cur.execute("""
                    UPDATE opportunity_candidates
                       SET signoff_email_sent_at = NOW(),
                           sign_off = 'yes'
                     WHERE opportunity_id = %s AND candidate_id = %s
                """, (opportunity_id, cid))
            conn.commit()
            result['sent'].append(entry)

        found = {r['candidate_id'] for r in rows}
        for cid in candidate_ids:
            if cid not in found:
                result['failed'].append({
                    'candidate_id': cid,
                    'error': 'candidate not in this opportunity',
                })

        return jsonify(result), 200

    except Exception as e:
        print("❌ ERROR EN POST /opportunities/<id>/signoff-emails")
        print(traceback.format_exc())
        return jsonify({'error': str(e)}), 500
    finally:
        if conn:
            conn.close()

@bp.route('/opportunities/<int:opportunity_id>/candidates/<int:candidate_id>/star', methods=['PATCH'])
def update_candidate_star(opportunity_id, candidate_id):
    try:
        data = request.get_json()
        star_value = data.get('star')

        conn = get_connection()
        cursor = conn.cursor()

        cursor.execute("""
            UPDATE opportunity_candidates
            SET star = %s
            WHERE opportunity_id = %s AND candidate_id = %s
        """, (star_value, opportunity_id, candidate_id))

        conn.commit()
        cursor.close()
        conn.close()

        return jsonify({"message": "Star updated successfully"})
    except Exception as e:
        print(f"Error updating star: {e}")
        return jsonify({"error": str(e)}), 500

@bp.route('/accounts/<account_id>/opportunities/candidates')
def get_candidates_by_account_opportunities(account_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()

        cursor.execute("""
        SELECT 
            c.candidate_id,
            c.name,
            c.stage,
            COALESCE(bl.is_blacklisted, FALSE) AS is_blacklisted,
            o.opportunity_id,
            o.opp_model,
            o.opp_stage,
            o.opp_position_name,
            o.replacement_of,
            h.salary  AS employee_salary,
            h.fee     AS employee_fee,
            h.revenue AS employee_revenue,
            h.start_date,
            h.end_date,
            CASE
                WHEN h.end_date IS NOT NULL THEN 'inactive'
                WHEN TRIM(COALESCE(o.opp_stage, '')) = 'Close Win' THEN 'active'
                ELSE 'unhired'
            END AS status,
            h.inactive_reason,
            h.inactive_comments,
            h.inactive_vinttierror,
            h.discount_dolar,
            h.discount_daterange,
            h.referral_dolar,
            h.referral_daterange,
            h.buyout_dolar,
            h.buyout_daterange,
            h.setup_fee,
            h.price_type,
            h.working_schedule,
            h.pto,
            h.computer,
            COALESCE(h.extra_perks, h.extraperks) AS extra_perks,
            h.probation_days
            FROM opportunity o
            LEFT JOIN candidates c
                ON o.candidato_contratado = c.candidate_id
            LEFT JOIN LATERAL (
                SELECT TRUE AS is_blacklisted
                FROM blacklist b
                WHERE b.candidate_id = c.candidate_id
                LIMIT 1
            ) bl ON TRUE
            LEFT JOIN hire_opportunity h
                ON h.opportunity_id = o.opportunity_id
            AND h.candidate_id   = c.candidate_id
            WHERE o.account_id = %s
        """, (account_id,))

        
        rows = cursor.fetchall()
        colnames = [desc[0] for desc in cursor.description]
        data = [dict(zip(colnames, row)) for row in rows if row[colnames.index("candidate_id")] is not None]

        cursor.close()
        conn.close()

        return jsonify(data)
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@bp.route('/accounts/<account_id>/buyouts', methods=['GET'])
def list_account_buyouts(account_id):
    """Return every buyout row associated to an account."""
    try:
        conn = get_connection()
        cursor = conn.cursor(cursor_factory=RealDictCursor)
        cursor.execute(
            """
            SELECT
                b.buyout_id,
                b.account_id,
                b.candidate_id,
                b.salary,
                b.revenue,
                b.referral,
                b.referral_date_range,
                b.start_date,
                b.end_date,
                b.probation,
                c.name AS candidate_name
            FROM buyouts b
            LEFT JOIN candidates c ON c.candidate_id = b.candidate_id
            WHERE b.account_id = %s
            ORDER BY b.buyout_id
            """,
            (account_id,),
        )
        rows = cursor.fetchall() or []
        cursor.close()
        conn.close()
        return jsonify(rows)
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@bp.route('/accounts/<int:account_id>/credit-loop', methods=['GET'])
def get_account_credit_loop(account_id):
    try:
        conn = get_connection()
        with conn:
            with conn.cursor(cursor_factory=RealDictCursor) as cursor:
                payload = list_account_credits(cursor, account_id)
        return jsonify(payload), 200
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@bp.route('/accounts/<int:account_id>/credit-loop/<int:credit_id>', methods=['PATCH'])
def patch_account_credit_loop(account_id, credit_id):
    data = request.get_json(silent=True) or {}
    action = data.get('action')
    notes = data.get('notes')
    used_by_opportunity_id = data.get('used_by_opportunity_id')

    try:
        if used_by_opportunity_id not in (None, ''):
            used_by_opportunity_id = int(used_by_opportunity_id)
        else:
            used_by_opportunity_id = None
    except (TypeError, ValueError):
        return jsonify({"error": "used_by_opportunity_id must be an integer"}), 400

    try:
        conn = get_connection()
        with conn:
            with conn.cursor(cursor_factory=RealDictCursor) as cursor:
                updated = update_credit_status(
                    cursor,
                    account_id,
                    credit_id,
                    action=action,
                    used_by_opportunity_id=used_by_opportunity_id,
                    notes=notes,
                )
        return jsonify(updated), 200
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@bp.route('/opportunities/<int:opportunity_id>/credit-loop/sync', methods=['POST'])
def sync_opportunity_credit_loop(opportunity_id):
    try:
        conn = get_connection()
        with conn:
            with conn.cursor(cursor_factory=RealDictCursor) as cursor:
                credit_notice = maybe_send_credit_available_email(cursor, opportunity_id)
                credit_created = create_credit_for_close_win(cursor, opportunity_id)
        return jsonify({
            "success": True,
            "credit_loop_notice": credit_notice,
            "credit_loop_created": credit_created,
        }), 200
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@bp.route('/accounts/<account_id>/buyouts', methods=['POST'])
def create_account_buyout(account_id):
    """Create a buyout row ensuring incremental buyout_id values."""
    try:
        payload = request.get_json() or {}
        candidate_id = payload.get('candidate_id')
        if not candidate_id:
            return jsonify({"error": "candidate_id is required"}), 400

        conn = get_connection()
        cursor = conn.cursor(cursor_factory=RealDictCursor)

        cursor.execute(
            """
            SELECT
                buyout_id,
                account_id,
                candidate_id,
                salary,
                revenue,
                referral,
                referral_date_range,
                start_date,
                end_date,
                probation
            FROM buyouts
            WHERE account_id = %s AND candidate_id = %s
            LIMIT 1
            """,
            (account_id, candidate_id),
        )
        existing = cursor.fetchone()
        if existing:
            cursor.close()
            conn.close()
            return jsonify(existing), 200

        cursor.execute("SELECT COALESCE(MAX(buyout_id), 0) AS max_id FROM buyouts")
        max_row = cursor.fetchone()
        next_id = ((max_row or {}).get('max_id') or 0) + 1

        salary = payload.get('salary')
        revenue = payload.get('revenue')
        referral = payload.get('referral')
        referral_date_range = payload.get('referral_date_range')
        start_date = payload.get('start_date')
        end_date = payload.get('end_date')
        probation = payload.get('probation')

        cursor.execute(
            """
            INSERT INTO buyouts (
                buyout_id,
                account_id,
                candidate_id,
                salary,
                revenue,
                referral,
                referral_date_range,
                start_date,
                end_date,
                probation
            )
            VALUES (%s,%s,%s,%s,%s,%s,%s,%s,%s,%s)
            RETURNING
                buyout_id,
                account_id,
                candidate_id,
                salary,
                revenue,
                referral,
                referral_date_range,
                start_date,
                end_date,
                probation
            """,
            (
                next_id,
                account_id,
                candidate_id,
                salary,
                revenue,
                referral,
                referral_date_range,
                start_date,
                end_date,
                probation,
            ),
        )
        created = cursor.fetchone()
        conn.commit()
        cursor.close()
        conn.close()
        return jsonify(created), 201
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@bp.route('/buyouts/<int:buyout_id>', methods=['PATCH'])
def update_buyout_row(buyout_id):
    """Allow editing any editable column in the buyouts table."""
    try:
        payload = request.get_json() or {}
        editable_fields = (
            'account_id',
            'candidate_id',
            'salary',
            'revenue',
            'referral',
            'referral_date_range',
            'start_date',
            'end_date',
            'probation',
        )
        sets = []
        params = []
        for field in editable_fields:
            if field in payload:
                sets.append(f"{field} = %s")
                params.append(payload[field])

        if not sets:
            return jsonify({"error": "No valid fields to update"}), 400

        params.append(buyout_id)

        conn = get_connection()
        cursor = conn.cursor(cursor_factory=RealDictCursor)
        cursor.execute(
            f"""
            UPDATE buyouts
            SET {', '.join(sets)}
            WHERE buyout_id = %s
            RETURNING
                buyout_id,
                account_id,
                candidate_id,
                salary,
                revenue,
                referral,
                referral_date_range,
                start_date,
                end_date,
                probation
            """,
            params,
        )
        updated = cursor.fetchone()
        conn.commit()
        cursor.close()
        conn.close()

        if not updated:
            return jsonify({"error": "Buyout not found"}), 404

        return jsonify(updated)
    except Exception as exc:
        return jsonify({"error": str(exc)}), 500


@bp.route('/opportunities/<opportunity_id>/batches', methods=['POST'])
def create_batch(opportunity_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()

        # Leer fecha desde el JSON recibido
        data = request.get_json()
        presentation_date = data.get('presentation_date')  # formato YYYY-MM-DD

        # Obtener el batch_id más alto actual
        cursor.execute("SELECT COALESCE(MAX(batch_id), 0) FROM batch")
        current_max_batch_id = cursor.fetchone()[0]
        new_batch_id = current_max_batch_id + 1

        # Obtener cuántos batches tiene esta oportunidad
        cursor.execute("SELECT COUNT(*) FROM batch WHERE opportunity_id = %s", (opportunity_id,))
        batch_count = cursor.fetchone()[0]
        batch_number = batch_count + 1

        # Insertar el nuevo batch con fecha
        cursor.execute("""
            INSERT INTO batch (batch_id, batch_number, opportunity_id, presentation_date)
            VALUES (%s, %s, %s, %s)
        """, (new_batch_id, batch_number, opportunity_id, presentation_date))
        
        conn.commit()
        cursor.close()
        conn.close()

        return jsonify({
            "batch_id": new_batch_id,
            "batch_number": batch_number,
            "opportunity_id": opportunity_id
        }), 201

    except Exception as e:
        print("Error creating batch:", e)
        return jsonify({"error": str(e)}), 500

@bp.route('/opportunities/<int:opportunity_id>/candidates', methods=['POST'])
def link_or_create_candidate(opportunity_id):
    data = request.get_json()
    candidate_id = data.get('candidate_id')
    if candidate_id:
        conn = get_connection()
        cur = conn.cursor()

        # Verificar si ya está relacionado
        cur.execute("""
            SELECT 1 FROM opportunity_candidates
            WHERE opportunity_id = %s AND candidate_id = %s
        """, (opportunity_id, candidate_id))

        if cur.fetchone():
            cur.close(); conn.close()
            return jsonify({"error": "This candidate is already linked to this opportunity."}), 400

        # Si no existe la relación, insertarla
        stage_pipeline = (data.get('stage') or data.get('stage_pipeline') or 'Contactado').strip() or 'Contactado'
        cur.execute("""
            INSERT INTO opportunity_candidates (opportunity_id, candidate_id, stage_pipeline)
            VALUES (%s, %s, %s)
        """, (opportunity_id, candidate_id, stage_pipeline))
        conn.commit()
        cur.close(); conn.close()
        return jsonify({"message": "Linked existing candidate"}), 200

    else:
        data = request.get_json()
        name = data.get('name')
        email = data.get('email')
        phone = data.get('phone')
        linkedin = data.get('linkedin')
        red_flags = data.get('red_flags')
        comments = data.get('comments')
        english_level = data.get('english_level')
        salary_range = data.get('salary_range')
        stage = data.get('stage', 'Contactado')
        country = data.get('country')
        # "Contacted via" del popup del Pipeline (opcional).
        contacted_apriora = bool(to_bool(data.get('contacted_apriora')))
        contacted_whatsapp = bool(to_bool(data.get('contacted_whatsapp')))

        try:
            conn = get_connection()
            cursor = conn.cursor()

            # Mismo freno de duplicados que el modal New (POST /candidates). El front
            # ofrece vincular al existente con {candidate_id}.
            from routes.candidates_routes import (
                _clean_linkedin_for_storage,
                _normalize_linkedin,
                _normalize_phone_digits,
                ensure_contact_channel_columns,
                find_candidate_conflict,
            )
            conflict = find_candidate_conflict(
                cursor,
                email,
                _normalize_phone_digits(phone or ''),
                _normalize_linkedin(_clean_linkedin_for_storage(linkedin or '')),
            )
            if conflict:
                cursor.close()
                conn.close()
                return jsonify(conflict), 409

            # Obtener el siguiente candidate_id
            cursor.execute("SELECT COALESCE(MAX(candidate_id), 0) FROM candidates")
            max_id = cursor.fetchone()[0]
            new_candidate_id = max_id + 1
            created_by = data.get('created_by')
            # Insertar en tabla candidates SIN opportunity_id
            created_at = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
            ensure_contact_channel_columns(cursor)
            cursor.execute("""
                INSERT INTO candidates (
                    candidate_id, name, email, phone, linkedin,
                    red_flags, comments, english_level, salary_range, country, stage, created_by, created_at,
                    contacted_apriora, contacted_whatsapp
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            """, (
                new_candidate_id, name, email, phone, linkedin,
                red_flags, comments, english_level, salary_range, country, stage, created_by, created_at,
                contacted_apriora, contacted_whatsapp
            ))
            # Insertar en tabla intermedia
            cursor.execute("""
                INSERT INTO opportunity_candidates (opportunity_id, candidate_id, stage_pipeline)
                VALUES (%s, %s, %s)
            """, (opportunity_id, new_candidate_id, stage))

            conn.commit()
            cursor.close()
            conn.close()

            return jsonify({"message": "Candidate created and linked successfully", "candidate_id": new_candidate_id}), 201

        except Exception as e:
            return jsonify({"error": str(e)}), 500

@bp.route('/opportunities/<int:opportunity_id>/candidates/link', methods=['POST'])
def link_existing_candidate_to_opportunity(opportunity_id):
    """
    Inserta exclusivamente en opportunity_candidates sin crear registros nuevos.
    Se utiliza desde el pipeline cuando se selecciona un candidato ya existente.
    """
    data = request.get_json() or {}
    candidate_id = data.get('candidate_id')
    stage_pipeline = (data.get('stage') or data.get('stage_pipeline') or 'Contactado').strip() or 'Contactado'

    if not candidate_id:
        return jsonify({"error": "candidate_id is required"}), 400

    conn = None
    cursor = None
    try:
        conn = get_connection()
        cursor = conn.cursor()

        cursor.execute("""
            SELECT 1
            FROM opportunity_candidates
            WHERE opportunity_id = %s AND candidate_id = %s
        """, (opportunity_id, candidate_id))
        if cursor.fetchone():
            return jsonify({"error": "Candidate is already linked to this opportunity."}), 409

        cursor.execute("""
            INSERT INTO opportunity_candidates (opportunity_id, candidate_id, stage_pipeline)
            VALUES (%s, %s, %s)
        """, (opportunity_id, candidate_id, stage_pipeline))

        conn.commit()
        return jsonify({"message": "Candidate linked successfully"}), 201
    except Exception as exc:
        if conn:
            conn.rollback()
        return jsonify({"error": str(exc)}), 500
    finally:
        if cursor:
            cursor.close()
        if conn:
            conn.close()

@bp.route('/opportunity_candidates/stage_batch', methods=['PATCH'])
def update_stage_batch():
    data = request.get_json()
    opportunity_id = data.get('opportunity_id')
    candidate_id = data.get('candidate_id')
    stage_batch = data.get('stage_batch')

    if not all([opportunity_id, candidate_id, stage_batch]):
        return jsonify({'error': 'Missing required fields'}), 400

    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("""
            UPDATE opportunity_candidates
            SET stage_batch = %s
            WHERE opportunity_id = %s AND candidate_id = %s
        """, (stage_batch, opportunity_id, candidate_id))

        conn.commit()
        cursor.close()
        conn.close()

        return jsonify({'success': True}), 200

    except Exception as e:
        return jsonify({'error': str(e)}), 500

@bp.route('/opportunities/<int:opportunity_id>/candidates/<int:candidate_id>', methods=['DELETE'])
def delete_candidate_from_pipeline(opportunity_id, candidate_id):
    try:
        conn = get_connection()
        cur = conn.cursor()

        cur.execute("""
            DELETE FROM opportunity_candidates
            WHERE opportunity_id = %s AND candidate_id = %s
        """, (opportunity_id, candidate_id))
        deleted = cur.rowcount

        conn.commit()
        cur.close()
        conn.close()
        return jsonify({"success": True, "deleted": deleted})
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/batches/<int:batch_id>', methods=['DELETE'])
def delete_batch(batch_id):
    denied = require_batch_delete_permission()
    if denied:
        return denied
    try:
        conn = get_connection()
        cur = conn.cursor()
        cur.execute("DELETE FROM batch WHERE batch_id = %s", (batch_id,))
        conn.commit()
        cur.close(); conn.close()
        return jsonify({'success': True})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@bp.route('/sourcing', methods=['POST'])
def create_sourcing_entry():
    try:
        data = request.get_json()
        print("🟡 Recibido en /sourcing:", data)

        opportunity_id = data.get('opportunity_id')
        user_id = data.get('user_id')
        since_sourcing = data.get('since_sourcing')

        if not all([opportunity_id, user_id, since_sourcing]):
            return jsonify({'error': 'Missing required fields'}), 400

        conn = get_connection()
        cursor = conn.cursor()

        cursor.execute("SELECT COALESCE(MAX(sourcing_id), 0) FROM sourcing")
        new_id = cursor.fetchone()[0] + 1

        cursor.execute("""
            INSERT INTO sourcing (sourcing_id, opportunity_id, user_id, since_sourcing)
            VALUES (%s, %s, %s, %s)
        """, (new_id, opportunity_id, user_id, since_sourcing))

        conn.commit()
        cursor.close()
        conn.close()

        print("🟢 Sourcing insertado con ID:", new_id)
        return jsonify({'success': True, 'sourcing_id': new_id})

    except Exception as e:
        print("❌ ERROR en /sourcing:", str(e))
        return jsonify({'error': str(e)}), 500

@bp.route('/opportunities/<int:opportunity_id>/latest_sourcing_date')
def get_latest_sourcing_date(opportunity_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()

        cursor.execute("""
            SELECT MAX(since_sourcing)
            FROM sourcing
            WHERE opportunity_id = %s
        """, (opportunity_id,))
        result = cursor.fetchone()[0]

        cursor.close()
        conn.close()

        return jsonify({'latest_sourcing_date': result})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@bp.route('/opportunities/<int:opp_id>/pause_days_since_batch', methods=['GET'])
def should_pause_days_since_batch(opp_id):
    conn = get_connection()
    cur = conn.cursor()

    try:
        cur.execute("""
            SELECT MAX(since_sourcing)
            FROM sourcing
            WHERE opportunity_id = %s
        """, (opp_id,))
        sourcing_date = cur.fetchone()[0]

        cur.execute("""
            SELECT presentation_date
            FROM batch
            WHERE opportunity_id = %s
        """, (opp_id,))
        presentation_dates = [row[0] for row in cur.fetchall() if row[0]]

        if not sourcing_date:
            return jsonify({"pause": False})

        pause = any(p > sourcing_date for p in presentation_dates)
        return jsonify({"pause": pause})

    except Exception as e:
        print("Error:", e)
        return jsonify({"error": "Internal server error"}), 500

    finally:
        cur.close()
        conn.close()

@bp.route('/accounts/<account_id>/upload_pdf', methods=['POST'])
def upload_account_pdf(account_id):
    pdf_file = request.files.get('pdf')
    if not pdf_file:
        return jsonify({"error": "Missing PDF file"}), 400

    try:
        # S3 key única
        filename = f"accounts/{account_id}_{uuid.uuid4()}.pdf"

        # Subir a S3
        services.s3_client.upload_fileobj(
            pdf_file,
            services.S3_BUCKET,
            filename,
            ExtraArgs={'ContentType': 'application/pdf'}
        )

        # Actualizar lista de keys en account.pdf_s3 (JSON array)
        conn = get_connection()
        cursor = conn.cursor()

        keys = get_account_pdf_keys(cursor, account_id)
        if filename not in keys:
            keys.append(filename)
        set_account_pdf_keys(cursor, account_id, keys)
        conn.commit()

        # Devolver lista completa con URLs presignadas frescas
        pdfs = make_account_pdf_payload(keys)

        cursor.close()
        conn.close()

        return jsonify({"message": "PDF uploaded", "pdfs": pdfs}), 200

    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/accounts/<account_id>/pdfs', methods=['GET'])
def list_account_pdfs(account_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()

        keys = get_account_pdf_keys(cursor, account_id)
        # Normaliza a JSON array si venía en legacy
        set_account_pdf_keys(cursor, account_id, keys)
        conn.commit()

        pdfs = make_account_pdf_payload(keys)

        cursor.close()
        conn.close()
        return jsonify(pdfs)
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/accounts/<account_id>/pdfs', methods=['DELETE'])
def delete_account_pdf_v2(account_id):
    try:
        data = request.get_json(silent=True) or {}
        key = data.get("key")  # Debe venir tipo "accounts/<account_id>_<uuid>.pdf"
        if not key or not key.startswith("accounts/"):
            return jsonify({"error": "Missing or invalid key"}), 400

        conn = get_connection()
        cursor = conn.cursor()

        # Leer keys actuales
        keys = get_account_pdf_keys(cursor, account_id)

        if key not in keys:
            cursor.close(); conn.close()
            return jsonify({"error": "Key not found for this account"}), 404

        # Eliminar de S3
        services.s3_client.delete_object(Bucket=services.S3_BUCKET, Key=key)

        # Quitar de la lista y persistir
        keys = [k for k in keys if k != key]
        set_account_pdf_keys(cursor, account_id, keys)
        conn.commit()

        pdfs = make_account_pdf_payload(keys)

        cursor.close()
        conn.close()

        return jsonify({"message": "PDF deleted", "pdfs": pdfs}), 200

    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/accounts/<account_id>/delete_pdf', methods=['DELETE'])
def delete_account_pdf(account_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("SELECT pdf_s3 FROM account WHERE account_id = %s", (account_id,))
        row = cursor.fetchone()
        if not row or not row[0]:
            return jsonify({"error": "No PDF found"}), 404

        pdf_url = row[0]
        match = re.search(r"accounts%2F(.+?)\.pdf", pdf_url) or re.search(r"accounts/(.+?\.pdf)", pdf_url)
        if not match:
            return jsonify({"error": "Invalid S3 key"}), 400

        s3_key = f"accounts/{match.group(1)}"
        services.s3_client.delete_object(Bucket=services.S3_BUCKET, Key=s3_key)

        cursor.execute("UPDATE account SET pdf_s3 = NULL WHERE account_id = %s", (account_id,))
        conn.commit()
        cursor.close()
        conn.close()

        return jsonify({"message": "PDF deleted"}), 200

    except Exception as e:
        print("❌ Error deleting PDF:", str(e))
        return jsonify({"error": str(e)}), 500

@bp.route('/accounts/<account_id>/pdfs', methods=['PATCH'])
def rename_account_pdf(account_id):
    """
    JSON body: { "key": "accounts/<old>.pdf", "new_name": "Nuevo nombre.pdf" }
    - Copia el objeto a una nueva key y borra la vieja.
    - Actualiza la lista guardada en account.pdf_s3 (JSON array).
    """
    try:
        data = request.get_json(silent=True) or {}
        key = data.get("key")
        new_name = (data.get("new_name") or "").strip()

        if not key or not key.startswith("accounts/"):
            return jsonify({"error": "Missing or invalid key"}), 400
        if not new_name:
            return jsonify({"error": "Missing new_name"}), 400

        # Sanitizar nombre
        new_name = re.sub(r"[\\/]", "-", new_name)  # sin slashes
        if not new_name.lower().endswith(".pdf"):
            new_name += ".pdf"

        dest_key = f"accounts/{new_name}"

        conn = get_connection()
        cursor = conn.cursor()

        # Leer keys actuales de la cuenta y validar pertenencia
        keys = get_account_pdf_keys(cursor, account_id)
        if key not in keys:
            cursor.close(); conn.close()
            return jsonify({"error": "Key not found for this account"}), 404

        # Evitar colisiones de nombre
        if dest_key in keys and dest_key != key:
            cursor.close(); conn.close()
            return jsonify({"error": "A file with that name already exists"}), 409

        # Renombrar en S3: copy -> delete
        services.s3_client.copy_object(
            Bucket=services.S3_BUCKET,
            CopySource={'Bucket': services.S3_BUCKET, 'Key': key},
            Key=dest_key,
            ContentType='application/pdf',
            MetadataDirective='REPLACE'
        )
        services.s3_client.delete_object(Bucket=services.S3_BUCKET, Key=key)

        # Reemplazar en la lista persistida
        new_keys = [dest_key if k == key else k for k in keys]
        set_account_pdf_keys(cursor, account_id, new_keys)
        conn.commit()

        # Devolver lista con URLs presignadas frescas
        pdfs = make_account_pdf_payload(new_keys)

        cursor.close(); conn.close()
        return jsonify({"message": "PDF renamed", "pdfs": pdfs}), 200

    except Exception as e:
        logging.exception("❌ rename_account_pdf failed")
        return jsonify({"error": str(e)}), 500

@bp.route('/opportunities/<opportunity_id>/batches', methods=['GET'])
def get_batches(opportunity_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()
        # sourcing_date = la última vez que la opp entró a Sourcing antes del batch:
        # la más reciente entre el Start Date (1ª entrada) y las filas de `sourcing`
        # (cada vuelta, popup «New sourcing»). Misma regla que «Batch delivery» del
        # dashboard (batch_delivery_time_*), así los días calzan.
        cursor.execute("""
            WITH b AS (
                SELECT batch_id, batch_number, opportunity_id, presentation_date,
                       NULLIF(presentation_date::text, '')::date AS batch_d
                FROM batch
                WHERE opportunity_id = %s
            ),
            ref AS (
                SELECT
                    b.batch_id,
                    st.start_d,
                    (
                        SELECT MAX(NULLIF(s.since_sourcing::text, '')::date)
                        FROM sourcing s
                        WHERE s.opportunity_id = b.opportunity_id
                          AND NULLIF(s.since_sourcing::text, '')::date <= b.batch_d
                    ) AS resourcing_d
                FROM b
                LEFT JOIN LATERAL (
                    SELECT NULLIF(o.nda_signature_or_start_date::text, '')::date AS start_d
                    FROM opportunity o
                    WHERE o.opportunity_id = b.opportunity_id
                ) st ON st.start_d <= b.batch_d
            )
            SELECT
                b.batch_id, b.batch_number, b.opportunity_id, b.presentation_date,
                to_char(GREATEST(r.start_d, r.resourcing_d), 'YYYY-MM-DD') AS sourcing_date,
                CASE
                    WHEN r.resourcing_d IS NOT NULL
                     AND (r.start_d IS NULL OR r.resourcing_d > r.start_d) THEN 'sourcing'
                    WHEN r.start_d IS NOT NULL THEN 'start_date'
                END AS sourcing_source,
                (b.batch_d - GREATEST(r.start_d, r.resourcing_d)) AS days_to_deliver
            FROM b
            LEFT JOIN ref r ON r.batch_id = b.batch_id
            ORDER BY b.batch_number ASC
        """, (opportunity_id,))
        rows = cursor.fetchall()
        cols = [d[0] for d in cursor.description]
        data = [dict(zip(cols, r)) for r in rows]
        cursor.close(); conn.close()
        return jsonify(data)
    except Exception as e:
        return jsonify({'error': str(e)}), 500
    
@bp.route('/opportunities/<opportunity_id>/candidates_count', methods=['GET'])
def get_candidates_count(opportunity_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()

        cursor.execute("""
            SELECT COUNT(DISTINCT cb.candidate_id)
            FROM batch b
            JOIN candidates_batches cb 
              ON cb.batch_id = b.batch_id
            WHERE b.opportunity_id = %s
        """, (opportunity_id,))

        count = cursor.fetchone()[0] or 0

        cursor.close()
        conn.close()

        return jsonify({
            "opportunity_id": opportunity_id,
            "candidates_count": int(count)
        })

    except Exception as e:
        return jsonify({'error': str(e)}), 500


@bp.route('/opportunities/<opportunity_id>/interviewed_count', methods=['GET'])
def get_interviewed_count(opportunity_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()

        cursor.execute(
            """
                SELECT COUNT(DISTINCT cb.candidate_id)
                FROM batch b
                JOIN candidates_batches cb
                  ON cb.batch_id = b.batch_id
                WHERE b.opportunity_id = %s
                  AND (
                        cb.status IS NULL
                        OR LOWER(TRIM(cb.status)) = 'client interviewing/testing'
                        OR LOWER(TRIM(cb.status)) = 'client rejected after interviewing'
                        OR LOWER(TRIM(cb.status)) = 'client rejected after interview'
                        OR LOWER(TRIM(cb.status)) = 'null'
                      )
            """,
            (opportunity_id,),
        )

        count = cursor.fetchone()[0] or 0

        cursor.close()
        conn.close()

        return jsonify(
            {
                "opportunity_id": opportunity_id,
                "interviewed_count": int(count),
            }
        )

    except Exception as e:
        return jsonify({'error': str(e)}), 500


@bp.route('/opportunities/counts', methods=['GET'])
def get_opportunities_counts():
    """Los dos counts de la tabla de Opportunities, para TODAS las opps, en un request.

    La tabla pedía /candidates_count y /interviewed_count fila por fila: con ~700
    opportunities eran ~1.400 requests, cada uno abriendo su propia conexión a RDS
    (max_connections = 81). Mismo criterio que /opportunities/batch-sourcing-dates.

    Las opps sin batches no aparecen en la respuesta; el front las toma como 0,
    igual que devolvían los endpoints de a uno.

    Las dos cuentas tienen que dar EXACTAMENTE lo mismo que get_candidates_count y
    get_interviewed_count: si se toca el criterio de una, hay que tocar la otra.
    """
    try:
        conn = get_connection()
        cursor = conn.cursor()

        cursor.execute("""
            SELECT
                b.opportunity_id,
                COUNT(DISTINCT cb.candidate_id) AS candidates_count,
                COUNT(DISTINCT cb.candidate_id) FILTER (
                    WHERE cb.status IS NULL
                       OR LOWER(TRIM(cb.status)) = 'client interviewing/testing'
                       OR LOWER(TRIM(cb.status)) = 'client rejected after interviewing'
                       OR LOWER(TRIM(cb.status)) = 'client rejected after interview'
                       OR LOWER(TRIM(cb.status)) = 'null'
                ) AS interviewed_count
            FROM batch b
            JOIN candidates_batches cb
              ON cb.batch_id = b.batch_id
            GROUP BY b.opportunity_id
        """)

        rows = cursor.fetchall()

        cursor.close()
        conn.close()

        return jsonify([
            {
                "opportunity_id": row[0],
                "candidates_count": int(row[1] or 0),
                "interviewed_count": int(row[2] or 0),
            }
            for row in rows
        ])

    except Exception as e:
        return jsonify({'error': str(e)}), 500


@bp.route('/opportunities/<opportunity_id>/alex/interviewed_count', methods=['GET'])
def get_alex_interviewed_count(opportunity_id):
    """Conteo de candidatos entrevistados en Alex AI para esta opportunity.

    El enlace se hace por el `opportunity_id` incrustado en el `name` de la job
    en Alex. Degrada suave: si falta ALEX_API_KEY o Alex falla, responde 200 con
    matched=False para no romper la página de detalle."""
    from utils.alex import AlexClient, AlexError

    try:
        client = AlexClient()
    except AlexError:
        # No hay API key configurada todavía.
        return jsonify({
            "opportunity_id": opportunity_id,
            "interviewed_count": 0,
            "position_id": None,
            "matched": False,
            "configured": False,
        })

    try:
        # ?fresh=1 => saltea el cache de 60s de list_positions. Lo usa el polling de
        # "¿ya está lista?" para detectar la position apenas Apriora la crea, sin
        # esperar a que expire el cache.
        fresh = request.args.get('fresh') in ('1', 'true', 'yes')
        count, position_id, matched = client.count_interviewed_for_opportunity(
            opportunity_id, use_cache=not fresh)
        return jsonify({
            "opportunity_id": opportunity_id,
            "interviewed_count": int(count),
            "position_id": position_id,
            "matched": matched,
            "configured": True,
        })
    except AlexError as e:
        # Error hablando con Alex: no romper la UI, reportar matched=False.
        return jsonify({
            "opportunity_id": opportunity_id,
            "interviewed_count": 0,
            "position_id": None,
            "matched": False,
            "configured": True,
            "error": str(e),
        }), 502


@bp.route('/opportunities/<int:opportunity_id>/alex/interviews', methods=['GET'])
def get_alex_interviews(opportunity_id):
    """Resultados de entrevistas de Alex (score/feedback/video/pdf) cruzados con
    los candidatos del Hub de esta opportunity. El match se hace por email y, si
    no coincide, por nombre. Respuesta keyed por candidate_id del Hub:
        { "interviews": { "<candidate_id>": { overall_score, overall_feedback,
          skills, tags, video_url, pdf_url, matched_by } } }
    Degrada suave si falta la key o Alex falla."""
    from utils.alex import AlexClient, AlexError, match_alex_results_to_candidates

    try:
        client = AlexClient()
    except AlexError:
        return jsonify({
            "opportunity_id": opportunity_id,
            "configured": False, "matched": False, "interviews": {},
        })

    try:
        position_id, alex_results = client.get_interview_results_for_opportunity(opportunity_id)
    except AlexError as e:
        return jsonify({
            "opportunity_id": opportunity_id,
            "configured": True, "matched": False, "interviews": {},
            "error": str(e),
        }), 502

    if position_id is None:
        return jsonify({
            "opportunity_id": opportunity_id,
            "configured": True, "matched": False, "interviews": {},
        })

    # Candidatos del Hub para esta opportunity (mismo join que /candidates).
    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute(
        """
        SELECT c.candidate_id, c.name, c.email
        FROM candidates c
        INNER JOIN opportunity_candidates oc ON c.candidate_id = oc.candidate_id
        WHERE oc.opportunity_id = %s
        """,
        (opportunity_id,),
    )
    hub_candidates = [
        {"candidate_id": row[0], "name": row[1], "email": row[2]}
        for row in cursor.fetchall()
    ]
    cursor.close()
    conn.close()

    interviews = match_alex_results_to_candidates(alex_results, hub_candidates)
    return jsonify({
        "opportunity_id": opportunity_id,
        "configured": True,
        "matched": True,
        "position_id": position_id,
        "interviews": interviews,
    })


# Las 6 preguntas fijas de screening. La definición vive en utils/alex.py, que es
# de donde también sale el template de Apriora y la verificación posterior.
DEFAULT_APRIORA_QUESTIONS = screening_question_texts()

# Contexto extra para sesgar la generación (campo additionalGenerationContext de
# createJob): refuerza el criterio de inglés que va anexado a la JD. Sólo se usa
# en el camino SIN template; con template el criterio es un criterio de verdad.
DEFAULT_APRIORA_GENERATION_CONTEXT = (
    "Always include a grading criterion named \"C1 Level of English\" that scores the "
    "candidate's spoken English against CEFR C1. Do not add a separate question about it."
)


# TTLs del chequeo de preguntas: corto mientras no hay nada que mirar (la
# respuesta cambia sola cuando termina el primer candidato), largo una vez que hay
# al menos una entrevista hecha (el guion de la position ya no cambia).
_QCHECK_TTL_PENDING = 120
_QCHECK_TTL_DONE = 3600


def _apriora_template_id():
    """Id del interview guide template con las 6 preguntas obligatorias, o None.
    Se crea con `python scripts/create_apriora_template.py --apply`; el id va a la
    env en `backend/.env` y en App Runner. Sin env, el sync cae al camino viejo
    (`additionalQuestions`), que Apriora trata como sugerencias."""
    return (os.environ.get("APRIORA_TEMPLATE_ID") or "").strip() or None


def _ensure_apriora_creations_table(cursor):
    """Bitácora de los createJob. Se autocrea, igual que `hubspot_deals_waiting`:
    el Hub tiene que poder correr local sin migraciones a mano."""
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS apriora_job_creations (
            opportunity_id INTEGER PRIMARY KEY,
            job_title      TEXT,
            template_id    TEXT,
            status         TEXT NOT NULL,
            error_message  TEXT,
            interviewer_id TEXT,
            created_at     TIMESTAMPTZ DEFAULT NOW()
        )
    """)


def _record_alex_job_creation(opportunity_id, status, title=None, template_id=None,
                              error_message=None, interviewer_id=None):
    """Deja registrado cómo salió el createJob.

    Sin esto el fallo es mudo: el endpoint devuelve 202 antes de que el hilo
    arranque, la excepción muere en un logging.warning, y el notificador del front
    se rinde a los 8 minutos sin decir nada. Así fue como la opp 790 terminó
    cargada a mano en la UI de Apriora sin que nadie se enterara de que el botón
    había fallado."""
    try:
        conn = get_connection()
        cursor = conn.cursor()
        _ensure_apriora_creations_table(cursor)
        cursor.execute(
            """
            INSERT INTO apriora_job_creations
                (opportunity_id, job_title, template_id, status, error_message,
                 interviewer_id, created_at)
            VALUES (%s, %s, %s, %s, %s, %s, NOW())
            ON CONFLICT (opportunity_id) DO UPDATE SET
                job_title      = EXCLUDED.job_title,
                template_id    = EXCLUDED.template_id,
                status         = EXCLUDED.status,
                error_message  = EXCLUDED.error_message,
                interviewer_id = EXCLUDED.interviewer_id,
                created_at     = NOW()
            """,
            (opportunity_id, title, template_id, status,
             (error_message or None), interviewer_id),
        )
        conn.commit()
        cursor.close()
        conn.close()
    except Exception as e:
        # La bitácora nunca puede tumbar la creación de la entrevista.
        logging.warning("No se pudo registrar el createJob de la opp %s: %s",
                        opportunity_id, e)


def _create_alex_job_bg(opportunity_id, jd_text, title=None):
    """Corre en un hilo: hace el createJob (que en Apriora tarda ~1-2 min) sin
    bloquear la respuesta HTTP. El front detecta que quedó lista cuando la position
    aparece en Apriora (polling); el resultado queda en `apriora_job_creations`
    para que un fallo no pase inadvertido."""
    template_id = _apriora_template_id()
    try:
        from utils.alex import AlexClient
        kwargs = {}
        if template_id:
            # Con template las preguntas obligatorias son parte del guion. Mandar
            # además `additionalQuestions` las haría dos veces.
            kwargs["template_id"] = template_id
        else:
            kwargs["additional_questions"] = DEFAULT_APRIORA_QUESTIONS
            kwargs["additional_generation_context"] = DEFAULT_APRIORA_GENERATION_CONTEXT
        created = AlexClient().create_job(
            external_job_id=opportunity_id,
            job_description=jd_text,
            job_title=title,
            **kwargs,
        )
        # La doc dice que el payload de createJob es el interviewerId, pero según la
        # corrida viene suelto o envuelto: probamos las tres formas y si no, None.
        interviewer_id = None
        if isinstance(created, dict):
            payload = created.get("payload")
            if isinstance(payload, dict):
                payload = payload.get("interviewerId")
            if not isinstance(payload, str):
                payload = None
            interviewer_id = created.get("interviewerId") or payload
        _record_alex_job_creation(opportunity_id, "ok", title=title,
                                  template_id=template_id,
                                  interviewer_id=interviewer_id)
        logging.info("Apriora createJob OK (bg) opp %s title=%r template=%s (jd %s chars)",
                     opportunity_id, title, template_id or "-", len(jd_text))
    except Exception as e:
        _record_alex_job_creation(opportunity_id, "error", title=title,
                                  template_id=template_id, error_message=str(e))
        logging.warning("Apriora createJob (bg) falló opp %s: %s", opportunity_id, e)


@bp.route('/opportunities/<int:opportunity_id>/alex/create_position', methods=['POST'])
def create_alex_position(opportunity_id):
    """Crea en Apriora la job (interviewer) de esta opportunity a partir de su job
    description. Enlaza por externalJobId = opportunity_id. Evita duplicados: si ya
    hay una position vinculada (por externalJobId o por el id en el nombre), no crea otra."""
    from utils.alex import (
        AlexClient, AlexError, html_to_text, account_initials, append_grading_criteria,
    )

    try:
        client = AlexClient()
    except AlexError:
        return jsonify({"error": "Apriora no está configurado (falta ALEX_API_KEY)."}), 400

    conn = get_connection()
    cursor = conn.cursor()
    cursor.execute(
        """
        SELECT o.hr_job_description, o.opp_position_name, a.client_name
        FROM opportunity o
        LEFT JOIN account a ON o.account_id = a.account_id
        WHERE o.opportunity_id = %s
        """,
        (opportunity_id,),
    )
    row = cursor.fetchone()
    cursor.close()
    conn.close()
    if not row:
        return jsonify({"error": "Opportunity not found"}), 404

    jd_text = html_to_text(row[0] or "")
    if len(jd_text.strip()) < 20:
        return jsonify({
            "error": "La opportunity no tiene una job description suficiente para crear la entrevista en Apriora."
        }), 400

    # Título en Apriora = OPPORTUNITY NAME + " | " + INICIALES DE LA ACCOUNT
    # (ej. "Tax Manager | SA"). Va en el campo `jobTitle` de createJob, que es
    # autoritativo: sin él Apriora INFIERE el título leyendo el cuerpo de la JD y se
    # queda con el rol que menciona el texto (la opp 759 "prueba apriora c1/c2" quedó
    # como "Account Executive" porque la JD hablaba de ese puesto).
    #
    # Además limpiamos la cabecera de rol nativa de la JD ("💼 Position: Tax Manager",
    # "Job Title:", "Role:", "Puesto:"…) y anteponemos la nuestra, para que el texto no
    # contradiga al jobTitle.
    opp_name = (row[1] or "").strip()
    initials = account_initials(row[2])
    title = f"{opp_name} | {initials}" if (opp_name and initials) else (opp_name or initials)
    if title:
        jd_body = re.sub(
            r'^\s*[^\w\n]*\s*(?:job\s*title|position|puesto|role|rol)\s*:.*(?:\r?\n)+',
            '', jd_text, count=1, flags=re.IGNORECASE)
        jd_text = f"Job Title: {title}\n\n{jd_body.lstrip()}"

    # Criterios de grading fijos (inglés C1). Van AL FINAL y DESPUÉS del guard de
    # largo mínimo, para que el guard siga midiendo la JD real.
    # Con template no hacen falta: ahí el C1 es un `criteria` de verdad, y pegarlo
    # además a la JD lo duplicaría.
    if not _apriora_template_id():
        jd_text = append_grading_criteria(jd_text)

    # Fire-and-forget: la generación en Apriora tarda ~1-2 min. En vez de bloquear
    # la respuesta, disparamos el createJob en un hilo y devolvemos 202 al instante.
    # El front detecta que quedó lista cuando la position aparece en Apriora (polling).
    # (No hace falta pre-chequear duplicados: el externalJobId es único y Apriora los
    # rechaza; además el botón se deshabilita en la UI si ya existe.)
    # Dejar la fila en "pending" ANTES de arrancar el hilo: así /alex/create_status
    # nunca devuelve el error de un intento anterior mientras este está en curso.
    _record_alex_job_creation(opportunity_id, "pending", title=title,
                              template_id=_apriora_template_id())
    threading.Thread(
        target=_create_alex_job_bg,
        args=(opportunity_id, jd_text, title),
        daemon=True,
    ).start()
    return jsonify({"started": True, "opportunity_id": opportunity_id}), 202


@bp.route('/opportunities/<int:opportunity_id>/alex/create_status', methods=['GET'])
def get_alex_create_status(opportunity_id):
    """Cómo salió el último createJob de esta opportunity.

    Lo consulta `apriora-notifier.js`: antes, cuando el createJob fallaba, el front
    se quedaba poleando 8 minutos y después se rendía sin decir nada — la creación
    parecía "en curso" para siempre y la recruiter terminaba armando la entrevista
    a mano en Apriora (opp 790). Ahora puede mostrar el error real.

    `status`: 'pending' | 'ok' | 'error' | 'unknown' (sin registro: creada antes de
    que existiera esta tabla, o desde otro lado)."""
    try:
        conn = get_connection()
        cursor = conn.cursor(cursor_factory=RealDictCursor)
        _ensure_apriora_creations_table(cursor)
        cursor.execute(
            """
            SELECT opportunity_id, job_title, template_id, status, error_message,
                   interviewer_id, created_at
            FROM apriora_job_creations
            WHERE opportunity_id = %s
            """,
            (opportunity_id,),
        )
        row = cursor.fetchone()
        cursor.close()
        conn.close()
    except Exception as e:
        logging.warning("create_status opp %s falló: %s", opportunity_id, e)
        return jsonify({"opportunity_id": opportunity_id, "status": "unknown"}), 200

    if not row:
        return jsonify({"opportunity_id": opportunity_id, "status": "unknown"})

    created_at = row.get("created_at")
    return jsonify({
        "opportunity_id": opportunity_id,
        "status": row.get("status") or "unknown",
        "job_title": row.get("job_title"),
        "template_id": row.get("template_id"),
        "error": row.get("error_message"),
        "interviewer_id": row.get("interviewer_id"),
        "created_at": created_at.isoformat() if created_at else None,
    })


def _alex_position_created_at(opportunity_id):
    """Cuándo se creó OK la position desde el Hub (None si fue a mano o no hay
    registro). Las preguntas agregadas después — las que tienen `since` en
    APRIORA_SCREENING_QUESTIONS — no se exigen a positions anteriores: su guion
    no se puede editar, y el badge diría «borrala y recreala» sin motivo."""
    try:
        conn = get_connection()
        cursor = conn.cursor()
        _ensure_apriora_creations_table(cursor)
        cursor.execute(
            "SELECT created_at FROM apriora_job_creations "
            "WHERE opportunity_id = %s AND status = 'ok'",
            (opportunity_id,),
        )
        row = cursor.fetchone()
        conn.commit()
        cursor.close()
        conn.close()
        return row[0] if row else None
    except Exception as e:
        logging.warning("question_check: created_at de opp %s falló: %s", opportunity_id, e)
        return None


@bp.route('/opportunities/<int:opportunity_id>/alex/question_check', methods=['GET'])
def get_alex_question_check(opportunity_id):
    """¿Apriora hizo las preguntas obligatorias en esta búsqueda?

    Hace falta porque Apriora puede dropear una en silencio: la opp 792 quedó sin
    la de la computadora propia y las 10 entrevistas salieron así. Como no hay
    endpoint para leer ni editar el guion de una position, lo único que se puede
    hacer es mirar lo que efectivamente se preguntó, y arreglarlo borrando y
    recreando la position a mano en Apriora — o sea que conviene enterarse con el
    primer candidato, no con el décimo.

    Sólo se puede responder cuando hay al menos una entrevista COMPLETADA:
    `questionSummary` no existe antes."""
    from utils import shared_cache
    from utils.alex import AlexClient, AlexError

    # Lo pide pipeline.js en cada carga de Opportunity Detail, y `list_reports` no
    # está cacheado (el de la opp 792 son 200 KB). El guion de una position no
    # cambia nunca una vez generado, así que se puede cachear tranquilo; lo único
    # que se mueve es el conteo de entrevistas.
    cache_key = f"alex__qcheck__{opportunity_id}"
    hit, cached = shared_cache.get(cache_key)
    if hit:
        return jsonify(cached)

    try:
        client = AlexClient()
    except AlexError:
        return jsonify({"opportunity_id": opportunity_id, "configured": False,
                        "matched": False, "questions": []})

    try:
        position = client.find_position_for_opportunity(opportunity_id)
        if not position:
            # Sin position todavía (recién creada o creada a mano con otro nombre):
            # TTL corto, para que el badge aparezca apenas exista.
            out = {"opportunity_id": opportunity_id, "configured": True,
                   "matched": False, "questions": []}
            shared_cache.set(cache_key, out, _QCHECK_TTL_PENDING)
            return jsonify(out)
        position_id = position.get("positionId") or position.get("id")
        reports = client.list_reports(position_id)
    except AlexError as e:
        return jsonify({"opportunity_id": opportunity_id, "configured": True,
                        "matched": False, "questions": [], "error": str(e)}), 502

    if not reports:
        # Sin entrevistas completadas no hay nada que mirar todavía. TTL corto: la
        # respuesta cambia en cuanto el primer candidato termina.
        out = {
            "opportunity_id": opportunity_id, "configured": True, "matched": True,
            "position_id": position_id, "reports": 0, "questions": [],
        }
        shared_cache.set(cache_key, out, _QCHECK_TTL_PENDING)
        return jsonify(out)

    questions = check_screening_questions(reports, _alex_position_created_at(opportunity_id))
    missing = [q for q in questions if not q["asked"]]
    out = {
        "opportunity_id": opportunity_id,
        "configured": True,
        "matched": True,
        "position_id": position_id,
        "reports": len(reports),
        "asked": len(questions) - len(missing),
        "total": len(questions),
        "missing": [q["key"] for q in missing],
        "questions": questions,
    }
    # Con al menos una entrevista hecha la respuesta ya es estable: el guion es el
    # mismo para todos los candidatos de la position.
    shared_cache.set(cache_key, out, _QCHECK_TTL_DONE)
    return jsonify(out)


@bp.route('/batches/<int:batch_id>', methods=['PATCH'])
def update_batch(batch_id):
    try:
        data = request.get_json(silent=True) or {}
        pres = (data.get('presentation_date') or '').strip()
        if not pres:
            return jsonify({'error':'presentation_date is required'}), 400

        conn = get_connection()
        cur = conn.cursor()
        cur.execute("""
            UPDATE batch
            SET presentation_date = %s::date
            WHERE batch_id = %s
        """, (pres, batch_id))
        if cur.rowcount == 0:
            cur.close(); conn.close()
            return jsonify({'error':'Not found'}), 404
        conn.commit()

        # devolver la fila actualizada (opcional)
        cur.execute("""
            SELECT batch_id, batch_number, opportunity_id, presentation_date
            FROM batch WHERE batch_id = %s
        """, (batch_id,))
        row = cur.fetchone()
        cols = [d[0] for d in cur.description]
        cur.close(); conn.close()
        return jsonify(dict(zip(cols, row)))
    except Exception as e:
        return jsonify({'error': str(e)}), 500

__all__ = ['bp']
