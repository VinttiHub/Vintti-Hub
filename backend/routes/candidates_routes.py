import html
import io
import json
import logging
import re
import traceback
import unicodedata
import uuid
from datetime import date, datetime

from flask import Blueprint, jsonify, request
from psycopg2.extras import RealDictCursor
import requests
from werkzeug.utils import secure_filename

from db import get_connection
from utils import services
from utils.batch_permissions import require_batch_delete_permission
from utils.storage_utils import (
    get_cv_keys,
    get_candidate_tests_documents,
    list_s3_with_prefix,
    make_candidate_tests_payload,
    make_cv_payload,
    set_candidate_tests_documents,
    set_cv_keys,
)
from utils.account_status import derive_account_status
from utils.client_inactive_alert import (
    TRIGGER_LAST_EMPLOYEE_OUT,
    became_inactive_from_hire_change,
    build_client_inactive_email,
    send_client_inactive_email,
)
from utils.credit_loop import remove_unused_credits_for_inactive_source_hires
from utils.transactional_email import (
    email_detail_table,
    email_shell,
    post_transactional_email,
)
from utils.hire_state import clear_stale_hire_for_opportunity
from utils.types import to_bool
from utils.second_interview_refs import ensure_second_interview_refs_schema_standalone
from routes.dashboards_routes import _require_active_user

bp = Blueprint('candidates', __name__)

_LINKEDIN_SCHEME_RE = re.compile(r'^https?://', flags=re.I)
_WHITESPACE_RE = re.compile(r'\s+')
_LINKEDIN_DOMAIN_RE = re.compile(r'linkedin\.com.*', flags=re.I)
_BLACKLIST_COLUMN_CACHE = None

# Únicas personas que pueden SACAR a un candidato de la blacklist (agregar sigue abierto).
# BLACKLIST_REMOVERS de docs/assets/js/candidate-details.js: si tocás una, tocá la otra.
BLACKLIST_REMOVERS = {
    "agostina@vintti.com",
    "agustin@vintti.com",
    "lara@vintti.com",
    "pgonzales@vintti.com",
}

# --------------------------------------------------------------------------- #
# hire_opportunity.replacement_guarantee_days
#
# El arrangement de garantia de un hire de Recruiting (60 o 90 dias). La crea la
# migracion 20260918_add_hire_replacement_guarantee.sql, que se corre a mano;
# estos helpers hacen que el Hub funcione igual antes de correrla.
#
# Van SEPARADOS y con su propio flag de proceso a proposito: una columna nueva
# metida adentro de un ensure que ya cortocircuita no se crea nunca en un entorno
# donde el chequeo ya da True (o sea, en produccion). Es exactamente lo que paso
# con `hubspot_pushed_at` el 2026-09-16 — ver CLAUDE.md.
#
# El ALTER se llama SOLO desde el PATCH. Un ADD COLUMN toma ACCESS EXCLUSIVE sobre
# `hire_opportunity`, y hacerlo en cada lectura deadlockea (mismo razonamiento que
# el comentario de db.py:32). La GET usa la sonda, que solo consulta el catalogo.
# --------------------------------------------------------------------------- #
_HIRE_GUARANTEE_COLUMN_READY = False
_HIRE_GUARANTEE_COLUMN_PRESENT = False


def _ensure_hire_guarantee_column(cur) -> None:
    """Crea la columna si falta. Solo desde el PATCH de /candidates/<id>/hire."""
    global _HIRE_GUARANTEE_COLUMN_READY, _HIRE_GUARANTEE_COLUMN_PRESENT
    if _HIRE_GUARANTEE_COLUMN_READY:
        return
    cur.execute(
        "ALTER TABLE hire_opportunity "
        "ADD COLUMN IF NOT EXISTS replacement_guarantee_days SMALLINT"
    )
    _HIRE_GUARANTEE_COLUMN_READY = True
    _HIRE_GUARANTEE_COLUMN_PRESENT = True


def _hire_has_guarantee_column(cur) -> bool:
    """Sonda de catalogo. No escribe nada.

    Solo se cachea el SI. Un NO cacheado se volveria permanente para ese worker:
    con 12 procesos, el que sondeo antes de que existiera la columna seguiria
    devolviendo None en la GET aunque otro ya la hubiera creado, y el <select> de
    la solapa Hire apareceria vacio con el dato guardado en la base. Mientras
    falta, la sonda es una consulta barata al catalogo por request; una vez que
    esta, no se vuelve a consultar nunca.
    """
    global _HIRE_GUARANTEE_COLUMN_PRESENT
    if _HIRE_GUARANTEE_COLUMN_PRESENT:
        return True
    cur.execute(
        """
        SELECT 1
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name   = 'hire_opportunity'
           AND column_name  = 'replacement_guarantee_days'
         LIMIT 1
        """
    )
    presente = cur.fetchone() is not None
    if presente:
        _HIRE_GUARANTEE_COLUMN_PRESENT = True
    return presente


def _forget_hire_guarantee_column() -> None:
    """Suelta los flags. Se llama despues de un rollback del PATCH.

    El ALTER corre DENTRO de la transaccion del PATCH, asi que un rollback
    posterior tambien se lleva la columna. Si los flags quedaran en True, este
    worker no volveria a intentar crearla nunca y todos los guardados siguientes
    moririan con UndefinedColumn hasta reiniciar el proceso.
    """
    global _HIRE_GUARANTEE_COLUMN_READY, _HIRE_GUARANTEE_COLUMN_PRESENT
    _HIRE_GUARANTEE_COLUMN_READY = False
    _HIRE_GUARANTEE_COLUMN_PRESENT = False


# --------------------------------------------------------------------------- #
# candidates.process_error: el campo "Process Error" del Overview de
# candidate-details. Mismo patron que replacement_guarantee_days: el ALTER sale
# SOLO desde el PATCH y la GET sondea el catalogo, asi no hace falta correr una
# migracion a mano y la GET no rompe antes del primer guardado.
# --------------------------------------------------------------------------- #
_PROCESS_ERROR_COLUMN_READY = False
_PROCESS_ERROR_COLUMN_PRESENT = False


def _ensure_process_error_column(cur) -> None:
    """Crea la columna si falta. Solo desde el PATCH de /candidates/<id>."""
    global _PROCESS_ERROR_COLUMN_READY, _PROCESS_ERROR_COLUMN_PRESENT
    if _PROCESS_ERROR_COLUMN_READY:
        return
    cur.execute("ALTER TABLE candidates ADD COLUMN IF NOT EXISTS process_error TEXT")
    _PROCESS_ERROR_COLUMN_READY = True
    _PROCESS_ERROR_COLUMN_PRESENT = True


def _candidates_has_process_error_column(cur) -> bool:
    """Sonda de catalogo. Solo se cachea el SI (ver _hire_has_guarantee_column)."""
    global _PROCESS_ERROR_COLUMN_PRESENT
    if _PROCESS_ERROR_COLUMN_PRESENT:
        return True
    cur.execute(
        """
        SELECT 1
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name   = 'candidates'
           AND column_name  = 'process_error'
         LIMIT 1
        """
    )
    presente = cur.fetchone() is not None
    if presente:
        _PROCESS_ERROR_COLUMN_PRESENT = True
    return presente


# --------------------------------------------------------------------------- #
# "Contacted via" (Apriora / WhatsApp): dos tildes opcionales que se cargan al
# crear el candidato (modal de Candidates y popup del Pipeline) y se editan en la
# Overview de candidate-details. Se autocrean: se mira el catalogo antes porque
# ALTER TABLE toma ACCESS EXCLUSIVE sobre `candidates` aunque la columna exista.
# --------------------------------------------------------------------------- #
CONTACT_CHANNEL_FIELDS = ('contacted_apriora', 'contacted_whatsapp')
_CONTACT_CHANNEL_COLUMNS_READY = False


def ensure_contact_channel_columns(cur) -> None:
    """Crea contacted_apriora / contacted_whatsapp si faltan (una vez por proceso)."""
    global _CONTACT_CHANNEL_COLUMNS_READY
    if _CONTACT_CHANNEL_COLUMNS_READY:
        return
    cur.execute(
        """
        SELECT column_name
          FROM information_schema.columns
         WHERE table_schema = 'public'
           AND table_name   = 'candidates'
           AND column_name  = ANY(%s)
        """,
        (list(CONTACT_CHANNEL_FIELDS),)
    )
    presentes = {row[0] if not isinstance(row, dict) else row['column_name'] for row in cur.fetchall()}
    for col in CONTACT_CHANNEL_FIELDS:
        if col not in presentes:
            cur.execute(
                f"ALTER TABLE candidates ADD COLUMN IF NOT EXISTS {col} BOOLEAN NOT NULL DEFAULT FALSE"
            )
    _CONTACT_CHANNEL_COLUMNS_READY = True


def _forget_process_error_column() -> None:
    """Suelta los flags tras un rollback del PATCH (el ALTER se va con el)."""
    global _PROCESS_ERROR_COLUMN_READY, _PROCESS_ERROR_COLUMN_PRESENT
    _PROCESS_ERROR_COLUMN_READY = False
    _PROCESS_ERROR_COLUMN_PRESENT = False


def _clean_guarantee_days(value):
    """'' / None -> None; '60' -> 60. Un SMALLINT no traga el string vacio.

    El <select> de la solapa Hire manda '' cuando lo dejan en blanco (mismo caso
    que el resto de los inputs de docs/, ver CLAUDE.md), asi que hay que
    traducirlo a NULL y no dejarlo llegar al UPDATE.
    """
    if value is None:
        return None
    raw = str(value).strip()
    if raw == '' or raw.lower() in ('null', 'none'):
        return None
    try:
        return int(float(raw))
    except (TypeError, ValueError):
        raise ValueError('replacement_guarantee_days must be a number or empty')


_REJECTED_BATCH_STATUSES = {
    'client rejected after interviewing',
}
_REJECTION_ALERT_THRESHOLD = 5
CHURN_EMAIL_RECIPIENTS = [
    'agustin@vintti.com',
    'lara@vintti.com',
    'agostina@vintti.com',
    'pilar@vintti.com',
]
_REFERENCE_CANDIDATE_FIELDS = [
    'references_notes',
    'reference_1_name',
    'reference_1_position',
    'reference_1_company',
    'reference_1_phone',
    'reference_1_email',
    'reference_1_linkedin',
    'reference_2_name',
    'reference_2_position',
    'reference_2_company',
    'reference_2_phone',
    'reference_2_email',
    'reference_2_linkedin',
]
_STRUCTURED_REFERENCE_NOTES_RE = re.compile(
    r'<div[^>]*data-structured-references="true"[^>]*>.*?</div>',
    flags=re.I | re.S,
)


def _strip_structured_reference_notes(html_value):
    return _STRUCTURED_REFERENCE_NOTES_RE.sub('', html_value or '').strip()


def _escape_reference_html(value):
    return (
        str(value or '')
        .replace('&', '&amp;')
        .replace('<', '&lt;')
        .replace('>', '&gt;')
        .replace('"', '&quot;')
        .replace("'", '&#39;')
    )


def _build_structured_reference_notes(reference_values):
    sections = []
    for idx in (1, 2):
        fields = [
            ('Name', f'reference_{idx}_name'),
            ('Position', f'reference_{idx}_position'),
            ('Company', f'reference_{idx}_company'),
            ('Phone', f'reference_{idx}_phone'),
            ('Email', f'reference_{idx}_email'),
            ('LinkedIn', f'reference_{idx}_linkedin'),
        ]
        if not any(str(reference_values.get(field) or '').strip() for _, field in fields):
            continue
        lines = '<br>'.join(
            f'<span data-reference-field="{field}"><strong>{label}:</strong> {_escape_reference_html(str(reference_values.get(field) or "").strip() or "-")}</span>'
            for label, field in fields
        )
        sections.append(f'<p><strong>Reference {idx}</strong><br>{lines}</p>')
    if not sections:
        return ''
    return f'<div data-structured-references="true">{"".join(sections)}</div>'


def _build_hire_churn_email(cur, candidate_id, opportunity_id):
    """Arma {subject, body}. Se llama dentro de la transacción; el POST va después."""
    cur.execute(
        """
        SELECT
            c.name AS candidate_name,
            o.opp_position_name,
            o.opp_model,
            a.client_name,
            h.start_date,
            h.end_date,
            -- Misma regla M3 que la página Staffing (churn_m3_calc en staffing_routes):
            -- se fue antes de cumplir 3 meses desde el start_date.
            (NULLIF(h.end_date::text, '')::date
               < NULLIF(h.start_date::text, '')::date + INTERVAL '3 months') AS is_m3,
            (NULLIF(h.end_date::text, '')::date
               - NULLIF(h.start_date::text, '')::date) AS days_worked,
            h.inactive_reason,
            h.inactive_comments,
            h.inactive_vinttierror
        FROM hire_opportunity h
        LEFT JOIN candidates c ON c.candidate_id = h.candidate_id
        LEFT JOIN opportunity o ON o.opportunity_id = h.opportunity_id
        LEFT JOIN account a ON a.account_id = h.account_id
        WHERE h.candidate_id = %s AND h.opportunity_id = %s
        LIMIT 1
        """,
        (candidate_id, opportunity_id),
    )
    row = cur.fetchone() or {}
    candidate_name = (row.get('candidate_name') or f'Candidate #{candidate_id}').strip()
    is_m3 = row.get('is_m3')
    days_worked = row.get('days_worked')
    if (row.get('opp_model') or '').strip().lower() == 'recruiting':
        m3_label = 'N/A (Recruiting)'
    elif is_m3 is None:
        m3_label = 'Unknown (missing start date)'
    elif is_m3:
        m3_label = f'Yes - left after {days_worked} days, within the first 3 months'
    else:
        m3_label = f'No - left after {days_worked} days'
    detail_rows = [
        ('Employee', candidate_name),
        ('M3 churn', m3_label),
        ('Start date', row.get('start_date')),
        ('End date', row.get('end_date')),
        ('Client', row.get('client_name')),
        ('Role', row.get('opp_position_name')),
        ('Reason', row.get('inactive_reason') or 'Not captured'),
        ('Comments', row.get('inactive_comments')),
        ('Vintti process error', 'Yes' if row.get('inactive_vinttierror') else 'No'),
        ('Opportunity ID', opportunity_id),
    ]
    intro = f'A churn was just logged for <strong>{html.escape(candidate_name)}</strong>.'
    return {
        'subject': f"Churn alert{' (M3)' if is_m3 and m3_label.startswith('Yes') else ''} - {candidate_name}",
        'body': email_shell(intro, email_detail_table(detail_rows)),
    }


def _merge_structured_reference_notes(existing_notes, reference_values):
    manual_notes = _strip_structured_reference_notes(existing_notes or '')
    structured_html = _build_structured_reference_notes(reference_values)
    return '<br>'.join(part for part in [structured_html, manual_notes] if part)


def _normalize_phone_digits(value):
    return re.sub(r'\D', '', value or '')


def _clean_linkedin_for_storage(value):
    if not value:
        return ''
    clean = value.strip()
    if not clean:
        return ''
    if not _LINKEDIN_SCHEME_RE.match(clean):
        clean = f"https://{clean.lstrip('/')}"
    clean = clean.rstrip('/')
    return clean


def _normalize_linkedin(value):
    if not value:
        return ''

    clean = (value or '').strip()
    if not clean:
        return ''

    clean = _WHITESPACE_RE.sub(' ', clean).strip().lower()
    clean = re.sub(r'^https?://', '', clean)
    clean = clean.lstrip('/')
    clean = re.sub(r'^www\.', '', clean)

    if '#' in clean:
        clean = clean.split('#', 1)[0]
    if '?' in clean:
        clean = clean.split('?', 1)[0]

    clean = clean.rstrip('/')

    match = _LINKEDIN_DOMAIN_RE.search(clean)
    if match:
        clean = match.group(0)

    clean = clean.lstrip('/')
    return clean


def _build_star_row(stars):
    safe_stars = max(0, min(5, int(stars or 0)))
    filled = "&#9733;" * safe_stars
    empty = "&#9734;" * (5 - safe_stars)
    return f"{filled}{empty}"


def _rating_email_html(candidate_name, client_name, stars, comments):
    safe_candidate = html.escape(candidate_name or "Candidate")
    safe_client = html.escape(client_name or "Client")
    safe_comments = html.escape(comments or "—")
    star_row = _build_star_row(stars)
    rating_value = f"{int(stars or 0)}/5"

    return f"""
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f7ff;margin:0;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;background:#ffffff;border-radius:16px;box-shadow:0 20px 50px rgba(15,23,42,0.12);overflow:hidden;font-family:Arial,sans-serif;color:#0f172a;">
            <tr>
              <td style="padding:22px 24px;background:linear-gradient(135deg,#eaf0ff,#f8fbff);border-bottom:1px solid #e2e8f0;">
                <div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#64748b;font-weight:600;">New Candidate Rating</div>
                <div style="font-size:20px;font-weight:700;margin-top:6px;">{safe_candidate}</div>
                <div style="font-size:14px;color:#475569;margin-top:4px;">Client: {safe_client}</div>
              </td>
            </tr>
            <tr>
              <td style="padding:20px 24px;">
                <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="border-collapse:collapse;">
                  <tr>
                    <td style="padding:10px 0;font-size:13px;color:#64748b;">Rating</td>
                    <td style="padding:10px 0;font-size:16px;font-weight:700;color:#0f172a;text-align:right;">{rating_value}</td>
                  </tr>
                  <tr>
                    <td colspan="2" style="padding:0 0 14px 0;font-size:18px;color:#f5b400;letter-spacing:2px;text-align:left;">{star_row}</td>
                  </tr>
                </table>
                <div style="padding:14px 16px;border-radius:12px;background:#f8fafc;border:1px solid #e2e8f0;">
                  <div style="font-size:12px;color:#64748b;text-transform:uppercase;letter-spacing:1.5px;font-weight:600;margin-bottom:6px;">Comments</div>
                  <div style="font-size:14px;color:#0f172a;line-height:1.5;">{safe_comments}</div>
                </div>
              </td>
            </tr>
            <tr>
              <td style="padding:16px 24px 22px 24px;font-size:12px;color:#94a3b8;">
                This message was sent automatically from Vintti Hub.
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
    """


def _send_rating_email(to_email, subject, html_body):
    if not to_email:
        return False
    payload = {"to": [to_email], "subject": subject, "body": html_body}
    try:
        resp = requests.post(
            "https://7m6mw95m8y.us-east-2.awsapprunner.com/send_email",
            json=payload,
            timeout=30
        )
        if not resp.ok:
            logging.error("Send rating email failed: %s %s", resp.status_code, resp.text)
        return resp.ok
    except Exception:
        logging.exception("Send rating email failed")
        return False


def _normalize_batch_status(value):
    return re.sub(r'\s+', ' ', str(value or '').strip().lower())


def _is_rejected_batch_status(value):
    return _normalize_batch_status(value) in _REJECTED_BATCH_STATUSES


def _count_rejected_candidates_in_opportunity(cur, opportunity_id):
    cur.execute(
        """
        SELECT COUNT(*)
        FROM candidates_batches cb
        JOIN batch b
          ON b.batch_id = cb.batch_id
        WHERE b.opportunity_id = %s
          AND LOWER(TRIM(cb.status)) IN %s
        """,
        (opportunity_id, tuple(_REJECTED_BATCH_STATUSES)),
    )
    row = cur.fetchone()
    return int(row[0] or 0) if row else 0


def _fetch_rejection_alert_context(cur, batch_id):
    cur.execute(
        """
        SELECT
            b.opportunity_id,
            o.opp_position_name,
            COALESCE(a.client_name, 'Client') AS client_name,
            o.opp_hr_lead
        FROM batch b
        LEFT JOIN opportunity o
          ON o.opportunity_id = b.opportunity_id
        LEFT JOIN account a
          ON a.account_id = o.account_id
        WHERE b.batch_id = %s
        LIMIT 1
        """,
        (batch_id,),
    )
    row = cur.fetchone()
    if not row:
        return None

    return {
        "opportunity_id": row[0],
        "position_name": row[1] or "Role",
        "client_name": row[2] or "Client",
        "hr_lead_email": (row[3] or "").strip().lower(),
    }


def _rejection_alert_email_html(client_name, position_name, opportunity_id, rejected_total):
    safe_client = html.escape(client_name or "Client")
    safe_position = html.escape(position_name or "Role")
    safe_opp_id = html.escape(str(opportunity_id or "—"))
    safe_total = html.escape(str(rejected_total))

    return f"""
    <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="background:#f4f7ff;margin:0;padding:24px 12px;">
      <tr>
        <td align="center">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="max-width:620px;background:#ffffff;border-radius:16px;box-shadow:0 20px 50px rgba(15,23,42,0.12);overflow:hidden;font-family:Arial,sans-serif;color:#0f172a;">
            <tr>
              <td style="padding:22px 24px;background:linear-gradient(135deg,#fff5f5,#fffaf0);border-bottom:1px solid #ffe4e6;">
                <div style="font-size:12px;letter-spacing:2px;text-transform:uppercase;color:#9f1239;font-weight:700;">Rejected Candidates Alert</div>
                <div style="font-size:20px;font-weight:700;margin-top:6px;">Threshold reached</div>
              </td>
            </tr>
            <tr>
              <td style="padding:20px 24px;">
                <p style="font-size:14px;line-height:1.6;color:#334155;margin:0 0 14px 0;">
                  The opportunity has reached <strong>{safe_total} candidates</strong> with status <strong>Client rejected after interviewing</strong>.
                </p>
                <div style="padding:14px 16px;border-radius:12px;background:#f8fafc;border:1px solid #e2e8f0;">
                  <div style="font-size:14px;color:#0f172a;line-height:1.7;">
                    <strong>Client:</strong> {safe_client}<br/>
                    <strong>Position:</strong> {safe_position}<br/>
                    <strong>Opportunity ID:</strong> {safe_opp_id}
                  </div>
                </div>
              </td>
            </tr>
            <tr>
              <td style="padding:16px 24px 22px 24px;font-size:12px;color:#94a3b8;">
                This message was sent automatically from Vintti Hub.
              </td>
            </tr>
          </table>
        </td>
      </tr>
    </table>
    """


def _send_rejection_threshold_email(context, rejected_total):
    if not context:
        return False
    subject = (
        f"Alert: 5 rejected candidates reached — "
        f"{context.get('client_name', 'Client')} | {context.get('position_name', 'Role')}"
    )
    body = _rejection_alert_email_html(
        context.get("client_name"),
        context.get("position_name"),
        context.get("opportunity_id"),
        rejected_total,
    )
    # La supervisión salió de esta alerta a pedido de la owner: va sólo al hr lead.
    # Sin hr lead no hay a quién mandarla; con la lista vacía /send_email fallaría.
    recipients = []
    hr_lead_email = (context.get("hr_lead_email") or "").strip().lower()
    if hr_lead_email:
        recipients.append(hr_lead_email)
    if not recipients:
        logging.info("Rejection alert skipped: no hr lead for opportunity %s",
                     context.get("opportunity_id"))
        return False

    payload = {"to": recipients, "subject": subject, "body": body}
    try:
        resp = requests.post(
            "https://7m6mw95m8y.us-east-2.awsapprunner.com/send_email",
            json=payload,
            timeout=30
        )
        if not resp.ok:
            logging.error("Send rejection alert failed: %s %s", resp.status_code, resp.text)
        return resp.ok
    except Exception:
        logging.exception("Send rejection alert failed")
        return False


def _fetch_rating_email_context(candidate_id, cur):
    cur.execute("SELECT name FROM candidates WHERE candidate_id = %s", (candidate_id,))
    row = cur.fetchone()
    candidate_name = row[0] if row else "Candidate"

    cur.execute("""
        SELECT o.opp_sales_lead, a.client_name
        FROM opportunity o
        JOIN opportunity_candidates oc
          ON oc.opportunity_id = o.opportunity_id
        LEFT JOIN account a
          ON a.account_id = o.account_id
        WHERE oc.candidate_id = %s
          AND o.opp_sales_lead IS NOT NULL
          AND TRIM(o.opp_sales_lead) <> ''
        ORDER BY o.opportunity_id DESC
        LIMIT 1
    """, (candidate_id,))
    row = cur.fetchone()
    if not row:
        return None
    return {
        "candidate_name": candidate_name,
        "sales_lead_email": row[0],
        "client_name": row[1] or "Client"
    }


def _linkedin_normalize_sql(column):
    return f"""
        NULLIF(
            BTRIM(
                REGEXP_REPLACE(
                    REGEXP_REPLACE(
                        REGEXP_REPLACE(
                            REGEXP_REPLACE(
                                REGEXP_REPLACE(
                                    REGEXP_REPLACE(
                                        LOWER(
                                            REGEXP_REPLACE(
                                                TRIM(COALESCE({column}, '')),
                                                '\\s+',
                                                ' ',
                                                'g'
                                            )
                                        ),
                                        '^https?://',
                                        '',
                                        'g'
                                    ),
                                    '^/+',
                                    '',
                                    'g'
                                ),
                                '^www\\.',
                                '',
                                'g'
                            ),
                            '[?#].*$',
                            '',
                            'g'
                        ),
                        '/+$',
                        '',
                        'g'
                    ),
                    '^.*?(linkedin\\.com.*)$',
                    '\\1'
                )
            ),
            ''
        )
    """


MIN_PHONE_DIGITS_FOR_DUPLICATE = 7


def find_candidate_conflict(cursor, email, phone_digits, linkedin_normalized, exclude_id=None):
    """Otro candidato con el mismo email / telefono / LinkedIn. Devuelve el payload del 409
    (`error`, `conflict_fields`, `candidate`) o None.

    Unica definicion para las tres vias que escriben esos datos: el modal New
    (`POST /candidates`), crear desde el pipeline (`POST /opportunities/<id>/candidates`)
    y editar en candidate-details (`PATCH /candidates/<id>`, con `exclude_id`). Hasta el
    2026-10-09 solo la primera chequeaba, y asi nacio un segundo Pablo Acosta (#7344)
    con el email del #484. `cursor` es uno comun (filas como tuplas).
    """
    email = (email or "").strip().lower()
    # Hay ~150 telefonos basura de 1-6 digitos ("1", "549" = solo el codigo de pais):
    # compararlos daria falsos duplicados.
    if phone_digits and len(phone_digits) < MIN_PHONE_DIGITS_FOR_DUPLICATE:
        phone_digits = None
    conflict_clauses = []
    params = []

    if email:
        conflict_clauses.append("LOWER(TRIM(COALESCE(email,''))) = %s")
        params.append(email)
    if phone_digits:
        conflict_clauses.append("regexp_replace(COALESCE(phone,''), '[^0-9]', '', 'g') = %s")
        params.append(phone_digits)
    if linkedin_normalized:
        conflict_clauses.append(f"{_linkedin_normalize_sql('linkedin')} = %s")
        params.append(linkedin_normalized)

    if not conflict_clauses:
        return None

    where_sql = " OR ".join(conflict_clauses)
    exclude_sql = ""
    if exclude_id is not None:
        exclude_sql = "AND candidate_id <> %s"
        params.append(exclude_id)
    cursor.execute(
        f"""
        SELECT candidate_id, name, email, phone, linkedin
        FROM candidates
        WHERE ({where_sql}) {exclude_sql}
        ORDER BY candidate_id
        LIMIT 1
        """,
        tuple(params)
    )
    existing = cursor.fetchone()
    if not existing:
        return None

    existing_candidate = {
        "candidate_id": existing[0],
        "name": existing[1],
        "email": existing[2],
        "phone": existing[3],
        "linkedin": existing[4],
    }
    conflict_fields = []
    if email and (existing_candidate["email"] or "").strip().lower() == email:
        conflict_fields.append("email")
    if phone_digits and _normalize_phone_digits(existing_candidate["phone"]) == phone_digits:
        conflict_fields.append("phone")
    if linkedin_normalized and _normalize_linkedin(existing_candidate["linkedin"]) == linkedin_normalized:
        conflict_fields.append("linkedin")
    label_map = {
        "email": "duplicate email",
        "phone": "duplicate phone",
        "linkedin": "duplicate LinkedIn",
    }
    reason_labels = [label_map.get(field, field) for field in conflict_fields]
    reason_text = " / ".join(reason_labels) if reason_labels else "duplicate candidate data"
    reason_text = reason_text[0].upper() + reason_text[1:]
    return {
        "error": reason_text,
        "conflict_fields": conflict_fields,
        "candidate": existing_candidate,
    }


def _get_blacklist_columns(conn):
    global _BLACKLIST_COLUMN_CACHE
    if _BLACKLIST_COLUMN_CACHE is not None:
        return _BLACKLIST_COLUMN_CACHE

    cur = conn.cursor()
    try:
        cur.execute("""
            SELECT column_name
            FROM information_schema.columns
            WHERE table_name = 'blacklist'
              AND table_schema = 'public'
            ORDER BY ordinal_position
        """)
        rows = cur.fetchall()
        columns = [row[0] for row in rows]
        _BLACKLIST_COLUMN_CACHE = columns
        return columns
    finally:
        cur.close()


def _has_blacklist_linkedin_normalized(conn):
    if conn is None:
        return False
    try:
        columns = _get_blacklist_columns(conn)
    except Exception:
        return False
    return 'linkedin_normalized' in columns


def _blacklist_linkedin_source_expr(has_linkedin_normalized, table_alias=None):
    prefix = f"{table_alias}." if table_alias else ""
    base_column = f"{prefix}linkedin"
    if has_linkedin_normalized:
        normalized_column = f"{prefix}linkedin_normalized"
        return f"COALESCE(NULLIF(BTRIM({normalized_column}), ''), {base_column})"
    return base_column


def _build_blacklist_insert_payload(conn, candidate_row, linkedin_norm, blacklist_id_override=None, columns=None):
    global _BLACKLIST_COLUMN_CACHE
    columns = columns or _get_blacklist_columns(conn)
    insert_columns = []
    values = []
    saw_blacklist_id = False

    for column in columns:
        if column == 'blacklist_id':
            saw_blacklist_id = True
            if blacklist_id_override is not None:
                insert_columns.append('blacklist_id')
                values.append(blacklist_id_override)
            continue

        value = None
        if column == 'linkedin_normalized':
            value = linkedin_norm or None
        elif column == 'notes' and 'comments' in candidate_row:
            value = candidate_row.get('comments')
        else:
            value = candidate_row.get(column)

        insert_columns.append(column)
        values.append(value)

    if blacklist_id_override is not None and not saw_blacklist_id:
        logging.warning("⚠️ blacklist_id column missing from cache; forcing refresh before insert")
        insert_columns.insert(0, 'blacklist_id')
        values.insert(0, blacklist_id_override)
        _BLACKLIST_COLUMN_CACHE = None

    return insert_columns, values


def _find_blacklist_match(cursor, candidate_id, linkedin_value, fallback_to_candidate_id=False):
    linkedin_norm = _normalize_linkedin(linkedin_value)
    match = None
    conn = getattr(cursor, 'connection', None)
    has_linkedin_normalized = _has_blacklist_linkedin_normalized(conn)
    linkedin_source_sql = _blacklist_linkedin_source_expr(has_linkedin_normalized)

    if linkedin_norm:
        cursor.execute(
            f"""
            SELECT *
            FROM blacklist
            WHERE {_linkedin_normalize_sql(linkedin_source_sql)} = %s
            LIMIT 1
            """,
            (linkedin_norm,)
        )
        match = cursor.fetchone()

    if (fallback_to_candidate_id or not linkedin_norm) and candidate_id is not None and not match:
        cursor.execute(
            """
            SELECT *
            FROM blacklist
            WHERE candidate_id = %s
            LIMIT 1
            """,
            (candidate_id,)
        )
        match = cursor.fetchone()

    return match, linkedin_norm


def _bulk_update_candidate_blacklist(cursor, candidate_ids, flag=True):
    """
    Ensure candidates.blacklist matches the provided flag for the given ids.
    Returns the number of rows touched so callers can decide whether to commit.
    """
    unique_ids = sorted({cid for cid in candidate_ids if cid is not None})
    if not unique_ids:
        return 0

    placeholders = ', '.join(['%s'] * len(unique_ids))
    params = [flag, *unique_ids, flag]
    cursor.execute(
        f"""
        UPDATE candidates
        SET blacklist = %s
        WHERE candidate_id IN ({placeholders})
          AND COALESCE(blacklist, FALSE) <> %s
        """,
        params
    )
    return cursor.rowcount


def _sync_candidate_reference_fields_to_hire(cursor, candidate_id, fields):
    sync_fields = {
        field: fields[field]
        for field in _REFERENCE_CANDIDATE_FIELDS
        if field in fields
    }
    if not sync_fields:
        return

    set_cols = [f"{field} = %s" for field in sync_fields.keys()]
    values = list(sync_fields.values()) + [candidate_id]
    cursor.execute(
        f"""
        UPDATE hire_opportunity
        SET {', '.join(set_cols)}
        WHERE candidate_id = %s
        """,
        values,
    )

@bp.route('/candidates/light')
def get_candidates_light():
    try:
        conn = get_connection()
        cursor = conn.cursor(cursor_factory=RealDictCursor)

        cursor.execute("""
            SELECT
              c.candidate_id,
              c.name,
              c.email,
              c.country,
              c.phone,
              c.linkedin,
              CASE
                WHEN EXISTS (
                  SELECT 1
                  FROM opportunity o
                  WHERE o.candidato_contratado = c.candidate_id
                ) THEN '✔️'
                ELSE '❌'
              END AS employee,
              COALESCE(bl.is_blacklisted, FALSE) AS is_blacklisted
            FROM candidates c
            LEFT JOIN LATERAL (
              SELECT TRUE AS is_blacklisted
              FROM blacklist b
              WHERE b.candidate_id = c.candidate_id
              LIMIT 1
            ) bl ON TRUE
            ORDER BY c.candidate_id DESC;
        """)

        rows = cursor.fetchall()
        updated = _bulk_update_candidate_blacklist(
            cursor,
            [row.get('candidate_id') for row in rows if row.get('is_blacklisted')],
            True
        )
        if updated:
            conn.commit()
        cursor.close(); conn.close()
        return jsonify(rows)
    except Exception as e:
        return jsonify({'error': str(e)}), 500

# Columnas "blob" de la tabla candidates: son volcados crudos de scrapers y
# pesan decenas de KB por fila (medido: coresignal_scrapper llega a ~100 KB en
# un solo candidato). Con `SELECT c.*` el listado completo salía ~258 MB / ~20 s.
# Las pantallas que sí las necesitan (candidate-details, resume, ResumeTab.jsx,
# AiAssistantModal.jsx) traen el candidato de a uno por GET /candidates/<id>,
# que las sigue devolviendo intactas.
CANDIDATE_BLOB_COLUMNS = frozenset({
    'coresignal_scrapper',
    'linkedin_scrapper',
    'cv_pdf_scrapper',
    'affinda_scrapper',
})

_candidate_list_columns_cache = None


def _candidate_list_columns(cur):
    """Columnas de `candidates` menos los blobs, cacheadas por proceso.

    Se leen de information_schema en vez de hardcodearlas para que una columna
    nueva aparezca sola en el listado (que es lo que hacía `c.*`), sin que haya
    que acordarse de tocar esta función.
    """
    global _candidate_list_columns_cache
    if _candidate_list_columns_cache is None:
        cur.execute("""
            SELECT column_name
            FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = 'candidates'
            ORDER BY ordinal_position
        """)
        names = [r['column_name'] for r in cur.fetchall()]
        kept = [n for n in names if n not in CANDIDATE_BLOB_COLUMNS]
        if not kept:
            raise RuntimeError('No se pudieron leer las columnas de candidates')
        _candidate_list_columns_cache = ', '.join(f'c."{n}"' for n in kept)
    return _candidate_list_columns_cache


@bp.route('/candidates', methods=['GET'])
def get_candidates():
    search = request.args.get('search')
    if search:
        return search_candidates()
    try:
        conn = get_connection()
        cur = conn.cursor(cursor_factory=RealDictCursor)

        cur.execute(f"""
            SELECT
              {_candidate_list_columns(cur)},
              CASE
                WHEN EXISTS (
                  SELECT 1
                  FROM opportunity o
                  JOIN opportunity_candidates oc ON o.opportunity_id = oc.opportunity_id
                  WHERE oc.candidate_id = c.candidate_id
                    AND o.candidato_contratado = c.candidate_id
                  LIMIT 1
                )
                THEN '✔️'
                ELSE '❌'
              END AS employee,
              COALESCE(bl.is_blacklisted, FALSE) AS is_blacklisted
            FROM candidates c
            LEFT JOIN LATERAL (
              SELECT TRUE AS is_blacklisted
              FROM blacklist b
              WHERE b.candidate_id = c.candidate_id
              LIMIT 1
            ) bl ON TRUE
            ORDER BY c.candidate_id DESC;
        """)

        rows = cur.fetchall()
        updated = _bulk_update_candidate_blacklist(
            cur,
            [row.get('candidate_id') for row in rows if row.get('is_blacklisted')],
            True
        )
        if updated:
            conn.commit()
        cur.close(); conn.close()
        return jsonify(rows)
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/candidates', methods=['POST'])
def create_candidate_without_opportunity():
    data = request.get_json() or {}

    name = (data.get('name') or '').strip()
    email = (data.get('email') or '').strip().lower()
    phone_raw = (data.get('phone') or '').strip()
    linkedin_raw = (data.get('linkedin') or '').strip()
    linkedin_clean = _clean_linkedin_for_storage(linkedin_raw)
    linkedin_normalized = _normalize_linkedin(linkedin_clean)
    phone_digits = _normalize_phone_digits(phone_raw)
    country = (data.get('country') or '').strip() or None
    timezone = (data.get('timezone') or '').strip() or None
    red_flags = data.get('red_flags')
    comments = data.get('comments')
    english_level = data.get('english_level')
    salary_range = data.get('salary_range')
    stage = (data.get('stage') or 'Contactado').strip() or 'Contactado'
    created_by = (data.get('created_by') or '').strip().lower() or None
    candidate_source = (data.get('candidate_source') or '').strip() or None
    candidate_origin = (data.get('candidate_origin') or '').strip() or None
    contacted_apriora = bool(to_bool(data.get('contacted_apriora')))
    contacted_whatsapp = bool(to_bool(data.get('contacted_whatsapp')))

    if not email or not phone_digits or not linkedin_clean:
        return jsonify({"error": "Missing required fields: email, phone and linkedin"}), 400

    name_db = name or None

    try:
        conn = get_connection()
        cursor = conn.cursor()
        has_blacklist_linkedin_normalized = _has_blacklist_linkedin_normalized(conn)

        if linkedin_normalized:
            linkedin_source_sql = _blacklist_linkedin_source_expr(has_blacklist_linkedin_normalized)
            cursor.execute(
                f"""
                SELECT blacklist_id, candidate_id, name, linkedin
                FROM blacklist
                WHERE {_linkedin_normalize_sql(linkedin_source_sql)} = %s
                LIMIT 1
                """,
                (linkedin_normalized,)
            )
            blacklist_row = cursor.fetchone()
            if blacklist_row:
                cursor.close()
                conn.close()
                return jsonify({
                    "error": "Blacklisted candidate",
                    "reason": "blacklisted candidate",
                    "blacklist_entry": {
                        "blacklist_id": blacklist_row[0],
                        "candidate_id": blacklist_row[1],
                        "name": blacklist_row[2],
                        "linkedin": blacklist_row[3],
                    }
                }), 409

        conflict = find_candidate_conflict(cursor, email, phone_digits, linkedin_normalized)
        if conflict:
            cursor.close()
            conn.close()
            return jsonify(conflict), 409

        cursor.execute("SELECT COALESCE(MAX(candidate_id), 0) + 1 FROM candidates")
        new_candidate_id = cursor.fetchone()[0]

        ensure_contact_channel_columns(cursor)
        cursor.execute("""
            INSERT INTO candidates (
                candidate_id, name, email, phone, linkedin,
                red_flags, comments, english_level, salary_range,
                country, timezone, stage, created_by, candidate_source, candidate_origin,
                contacted_apriora, contacted_whatsapp, created_at
            )
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, NOW())
        """, (
            new_candidate_id, name_db, email, phone_digits, linkedin_clean,
            red_flags, comments, english_level, salary_range,
            country, timezone, stage, created_by, candidate_source, candidate_origin,
            contacted_apriora, contacted_whatsapp
        ))

        conn.commit()
        cursor.close()
        conn.close()

        return jsonify({
            "message": "Candidate created successfully",
            "candidate_id": new_candidate_id
        }), 201
    except Exception as exc:
        logging.exception("❌ Error creating candidate without opportunity")
        return jsonify({"error": str(exc)}), 500

# Mapa de tildes para el translate() del buscador (mismo largo en los dos).
# Incluye mayúsculas por si lower() de la base no las baja (collation C).
_SEARCH_ACCENTED = 'áàäâãéèëêíìïîóòöôõúùüûñçÁÀÄÂÃÉÈËÊÍÌÏÎÓÒÖÔÕÚÙÜÛÑÇ'
_SEARCH_PLAIN    = 'aaaaaeeeeiiiiooooouuuuncaaaaaeeeeiiiiooooouuuunc'


def search_candidates():
    # Hay nombres guardados con espacios dobles ("Alejandra  Mejia") y con o sin
    # tilde ("Mejía"/"Mejia"): se normalizan los dos lados para que el buscador
    # del popup Signed/Close Win los encuentre igual.
    raw = ' '.join((request.args.get('search') or '').split())
    q = ''.join(
        ch for ch in unicodedata.normalize('NFD', raw.lower())
        if unicodedata.category(ch) != 'Mn'
    )
    if len(q) < 2:
        return jsonify([])

    conn = get_connection()
    cur = conn.cursor()
    try:
        pattern = f"%{q}%"
        cur.execute(r"""
            SELECT candidate_id, name
            FROM candidates
            WHERE translate(
                    lower(regexp_replace(btrim(name), '\s+', ' ', 'g')),
                    %s, %s
                  ) LIKE %s
            ORDER BY LOWER(name) ASC
            LIMIT 10;
        """, (_SEARCH_ACCENTED, _SEARCH_PLAIN, pattern))
        rows = cur.fetchall()
        return jsonify([{"candidate_id": r[0], "name": r[1]} for r in rows])
    except Exception as exc:
        logging.error("search_candidates failed: %s\n%s", exc, traceback.format_exc())
        return jsonify([]), 200
    finally:
        cur.close(); conn.close()

@bp.route('/candidates/<int:candidate_id>/cvs', methods=['GET'])
def list_candidate_cvs(candidate_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()

        keys = get_cv_keys(cursor, candidate_id)
        # Normaliza a JSON list si era legacy
        set_cv_keys(cursor, candidate_id, keys)
        conn.commit()

        items = make_cv_payload(keys)

        cursor.close(); conn.close()
        return jsonify(items)
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/candidates/<int:candidate_id>/cvs', methods=['POST'])
def upload_candidate_cv(candidate_id):
    """
    FormData: file=<archivo> (pdf o imagen)
    """
    f = request.files.get('file')
    if not f:
        return jsonify({"error": "Missing file"}), 400

    # Validaciones básicas de tipo
    allowed_ext = ('pdf', 'png', 'jpg', 'jpeg', 'webp')
    filename_orig = (f.filename or '').lower()
    ext = filename_orig.rsplit('.', 1)[-1] if '.' in filename_orig else ''
    if ext not in allowed_ext:
        return jsonify({"error": f"Unsupported file type .{ext}. Allowed: {', '.join(allowed_ext)}"}), 400

    try:
        s3_key = f"cvs/resume_{candidate_id}_{uuid.uuid4()}.{ext}"
        content_type = f.mimetype or {
            'pdf': 'application/pdf',
            'png': 'image/png',
            'jpg': 'image/jpeg',
            'jpeg': 'image/jpeg',
            'webp': 'image/webp'
        }.get(ext, 'application/octet-stream')

        # El archivo se lee UNA vez y S3 y Affinda reciben cada uno su copia:
        # upload_fileobj (s3transfer) CIERRA el stream al terminar, y el
        # f.stream.seek(0) de después reventaba con "I/O operation on closed
        # file". La subida andaba, pero Affinda fallaba siempre en silencio y
        # affinda_scrapper no se guardaba nunca. Un CV pesa poco: en memoria va bien.
        file_bytes = f.read()

        # Subir a S3
        services.s3_client.upload_fileobj(
            io.BytesIO(file_bytes),
            services.S3_BUCKET,
            s3_key,
            ExtraArgs={'ContentType': content_type}
        )

        # =========================
        # 🆕 NUEVO: correr Affinda y guardar en candidates.affinda_scrapper
        # =========================
        affinda_json = None
        if ext == 'pdf' and services.affinda_client:
            try:
                file_for_affinda = io.BytesIO(file_bytes)
                # El SDK toma el nombre del archivo de .name (un BytesIO no lo trae).
                file_for_affinda.name = f.filename or f"resume_{candidate_id}.pdf"

                doc = services.affinda_client.create_document(
                    file=file_for_affinda,
                    workspace=services.WORKSPACE_ID,
                    document_type=services.DOC_TYPE_ID,
                    wait=True
                )
                data = doc.data
                try:
                    affinda_json = json.dumps(data)
                except TypeError:
                    try:
                        affinda_json = json.dumps(doc.as_dict())
                    except Exception:
                        affinda_json = json.dumps(getattr(data, "__dict__", {"raw": str(data)}))
            except Exception:
                logging.exception("Affinda extraction failed (candidate_id=%s, key=%s)", candidate_id, s3_key)
        elif ext == 'pdf' and not services.affinda_client:
            logging.warning("Affinda no configurado; omitiendo extracción.")
        # =========================


        conn = get_connection()
        cursor = conn.cursor()

        # 🆕 Guardar resultado de Affinda si lo obtuvimos
        if affinda_json:
            cursor.execute(
                "UPDATE candidates SET affinda_scrapper = %s WHERE candidate_id = %s",
                (affinda_json, candidate_id)
            )

        # Mantener tu lógica de almacenar la lista de CVs en resume.cv_pdf_s3
        keys = get_cv_keys(cursor, candidate_id)
        if s3_key not in keys:
            keys.append(s3_key)
        set_cv_keys(cursor, candidate_id, keys)
        conn.commit()

        items = make_cv_payload(keys)

        cursor.close(); conn.close()
        return jsonify({"message": "CV uploaded", "items": items}), 200

    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/candidates/<int:candidate_id>/cvs', methods=['DELETE'])
def delete_candidate_cv(candidate_id):
    """
    JSON body: { "key": "cvs/<candidate_id>_<uuid>.<ext>" }
    """
    data = request.get_json(silent=True) or {}
    key = data.get("key")
    if not key or not key.startswith("cvs/"):
        return jsonify({"error": "Missing or invalid key"}), 400

    try:
        conn = get_connection()
        cursor = conn.cursor()

        keys = get_cv_keys(cursor, candidate_id)
        if key not in keys:
            cursor.close(); conn.close()
            return jsonify({"error": "Key not found for this candidate"}), 404

        # Eliminar en S3
        services.s3_client.delete_object(Bucket=services.S3_BUCKET, Key=key)

        # Actualizar lista
        keys = [k for k in keys if k != key]
        set_cv_keys(cursor, candidate_id, keys)
        conn.commit()

        items = make_cv_payload(keys)

        cursor.close(); conn.close()
        return jsonify({"message": "CV deleted", "items": items}), 200

    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/candidates/<int:candidate_id>/tests', methods=['GET'])
def list_candidate_tests(candidate_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()

        documents = get_candidate_tests_documents(cursor, candidate_id)
        set_candidate_tests_documents(cursor, candidate_id, documents)
        conn.commit()

        payload = make_candidate_tests_payload(documents)

        cursor.close(); conn.close()
        return jsonify(payload)
    except Exception as exc:
        logging.exception("Failed to list candidate tests (candidate_id=%s)", candidate_id)
        return jsonify({"error": str(exc)}), 500


@bp.route('/candidates/<int:candidate_id>/tests', methods=['POST'])
def upload_candidate_tests(candidate_id):
    files = request.files.getlist('files')
    if not files:
        single = request.files.get('file')
        if single:
            files = [single]
    files = [f for f in files if f and getattr(f, 'filename', '')]
    if not files:
        return jsonify({"error": "Missing files"}), 400

    max_files = 10
    if len(files) > max_files:
        return jsonify({"error": f"Please upload at most {max_files} files per request."}), 400

    try:
        conn = get_connection()
        cursor = conn.cursor()
        documents = get_candidate_tests_documents(cursor, candidate_id)

        for f in files:
            original_name = (f.filename or '').strip() or 'document'
            safe_name = secure_filename(original_name) or 'document'
            s3_key = f"candidate-tests/{candidate_id}/{uuid.uuid4()}_{safe_name}"
            content_type = f.mimetype or 'application/octet-stream'

            try:
                f.stream.seek(0)
            except Exception:
                pass

            services.s3_client.upload_fileobj(
                f,
                services.S3_BUCKET,
                s3_key,
                ExtraArgs={'ContentType': content_type}
            )

            documents.append({
                "key": s3_key,
                "name": original_name,
                "content_type": content_type,
                "size": getattr(f, 'content_length', None),
                "uploaded_at": datetime.utcnow().isoformat() + 'Z',
            })

        set_candidate_tests_documents(cursor, candidate_id, documents)
        conn.commit()

        payload = make_candidate_tests_payload(documents)
        cursor.close(); conn.close()
        return jsonify({"message": "Files uploaded", "items": payload}), 200
    except Exception as exc:
        logging.exception("Failed to upload candidate tests (candidate_id=%s)", candidate_id)
        return jsonify({"error": str(exc)}), 500


@bp.route('/candidates/<int:candidate_id>/tests', methods=['DELETE'])
def delete_candidate_test(candidate_id):
    data = request.get_json(silent=True) or {}
    key = data.get("key")
    if not key:
        return jsonify({"error": "Missing key"}), 400
    prefix = f"candidate-tests/{candidate_id}/"
    if not key.startswith(prefix):
        return jsonify({"error": "Invalid key"}), 400

    try:
        conn = get_connection()
        cursor = conn.cursor()

        documents = get_candidate_tests_documents(cursor, candidate_id)
        if not any(doc.get("key") == key for doc in documents):
            cursor.close(); conn.close()
            return jsonify({"error": "File not found"}), 404

        services.s3_client.delete_object(Bucket=services.S3_BUCKET, Key=key)

        documents = [doc for doc in documents if doc.get("key") != key]
        set_candidate_tests_documents(cursor, candidate_id, documents)
        conn.commit()

        payload = make_candidate_tests_payload(documents)

        cursor.close(); conn.close()
        return jsonify({"message": "File removed", "items": payload}), 200
    except Exception as exc:
        logging.exception("Failed to delete candidate test (candidate_id=%s, key=%s)", candidate_id, key)
        return jsonify({"error": str(exc)}), 500

def _cv_brand_sql(scope_opp):
    """SQL de la marca del CV client-version (`vintti_ai`) y sus parámetros.

    La decide LA VACANTE, no el candidato: la misma persona puede estar en un proceso
    de Vintti AI y en uno de Vintti normal, y el CV tiene que salir con la marca de la
    cuenta a la que se lo está mandando. Por eso `scope_opp` (?opportunity_id=) manda
    cuando viene. Espera el alias `c` para candidates.
    """
    if scope_opp:
        vintti_ai_sql = """
            COALESCE((
              SELECT a_ai.vintti_ai
              FROM opportunity o_ai
              JOIN account a_ai ON a_ai.account_id = o_ai.account_id
              WHERE o_ai.opportunity_id = %s
            ), FALSE) AS vintti_ai"""
        head_params = (scope_opp,)
    else:
        # Sin vacante en la URL (links viejos ya enviados, Account Overview) no hay a
        # quién preguntarle: AI sólo si TODOS los vínculos del candidato son con
        # cuentas AI. Mezclado → Vintti, porque mandarle marca AI a un cliente que no
        # es de AI es el error caro. (GET /candidates sigue con el OR de siempre: ahí
        # el flag es para el filtro Workspace del listado, no para el branding.)
        vintti_ai_sql = """
            (
              (
                EXISTS (
                  SELECT 1
                  FROM opportunity_candidates oc_ai
                  JOIN opportunity o_ai ON o_ai.opportunity_id = oc_ai.opportunity_id
                  JOIN account a_ai ON a_ai.account_id = o_ai.account_id
                  WHERE oc_ai.candidate_id = c.candidate_id
                    AND COALESCE(a_ai.vintti_ai, FALSE)
                ) OR EXISTS (
                  SELECT 1
                  FROM hire_opportunity h_ai
                  JOIN account a_ai ON a_ai.account_id = h_ai.account_id
                  WHERE h_ai.candidate_id = c.candidate_id
                    AND COALESCE(a_ai.vintti_ai, FALSE)
                )
              ) AND NOT (
                EXISTS (
                  SELECT 1
                  FROM opportunity_candidates oc_no
                  JOIN opportunity o_no ON o_no.opportunity_id = oc_no.opportunity_id
                  JOIN account a_no ON a_no.account_id = o_no.account_id
                  WHERE oc_no.candidate_id = c.candidate_id
                    AND NOT COALESCE(a_no.vintti_ai, FALSE)
                ) OR EXISTS (
                  SELECT 1
                  FROM hire_opportunity h_no
                  JOIN account a_no ON a_no.account_id = h_no.account_id
                  WHERE h_no.candidate_id = c.candidate_id
                    AND NOT COALESCE(a_no.vintti_ai, FALSE)
                )
              )
            ) AS vintti_ai"""
        head_params = ()
    return vintti_ai_sql, head_params


@bp.route('/candidates/<int:candidate_id>')
def get_candidate_by_id(candidate_id):
    try:
        # La columna references_filled se autocrea: sin esto el SELECT fallaría en
        # un entorno donde todavía no corrió el recordatorio de Second Interview.
        ensure_second_interview_refs_schema_standalone()
        # Marca del CV client-version: ver _cv_brand_sql().
        scope_opp = request.args.get('opportunity_id', type=int)
        vintti_ai_sql, head_params = _cv_brand_sql(scope_opp)

        conn = get_connection()
        cursor = conn.cursor(cursor_factory=RealDictCursor)
        # contacted_apriora / contacted_whatsapp se autocrean (ver el helper).
        ensure_contact_channel_columns(cursor)
        conn.commit()

        process_error_sql = (
            "c.process_error"
            if _candidates_has_process_error_column(cursor)
            else "NULL::text AS process_error"
        )

        cursor.execute(f"""
            SELECT
                c.name,
                c.country,
                c.timezone,
                c.phone,
                c.email,
                c.linkedin,
                c.candidate_source,
                c.candidate_origin,
                c.english_level,
                c.salary_range,
                c.red_flags,
                c.comments,
                {process_error_sql},
                c.other_process,
                c.vacations,
                c.usa_nationality,
                c.quickbooks,
                c.created_by,
                c.created_at,
                c.linkedin_scrapper,
                c.cv_pdf_scrapper,
                c.discount_dolar,
                c.discount_daterange,
                c.affinda_scrapper,
                c.coresignal_scrapper,
                c.candidate_succes,
                c.check_hr_lead,
                c.references_filled,
                c.contacted_apriora,
                c.contacted_whatsapp,
                c.address,
                c.dni,
                c.compu_propia,
                c.references_notes,
                c.reference_1_name,
                c.reference_1_position,
                c.reference_1_company,
                c.reference_1_phone,
                c.reference_1_email,
                c.reference_1_linkedin,
                c.reference_2_name,
                c.reference_2_position,
                c.reference_2_company,
                c.reference_2_phone,
                c.reference_2_email,
                c.reference_2_linkedin,
                bl.blacklist_id,
                COALESCE(bl.blacklist_id IS NOT NULL, FALSE) AS is_blacklisted,
                -- Marca del CV: la arma el bloque de arriba, según venga o no
                -- ?opportunity_id=. Lo consume resume-readonly.js.
                {vintti_ai_sql}
            FROM candidates c
            LEFT JOIN LATERAL (
                SELECT b.blacklist_id
                FROM blacklist b
                WHERE b.candidate_id = c.candidate_id
                LIMIT 1
            ) bl ON TRUE
            WHERE c.candidate_id = %s
        """, head_params + (candidate_id,))

        candidate = cursor.fetchone()
        if not candidate:
            cursor.close()
            conn.close()
            return jsonify({"error": "Candidate not found"}), 404

        cursor.close()
        conn.close()

        return jsonify(candidate)
    except Exception as e:
        return jsonify({"error": str(e)}), 500


@bp.route('/public/candidates/<int:candidate_id>', methods=['GET'])
def get_public_candidate(candidate_id):
    """Lo único que necesita el CV público (resume-readonly.html): nombre, país y marca.

    Ese link lo abre el cliente sin login, así que no puede pegarle a
    GET /candidates/<id>, que trae email, teléfono, dirección, DNI y referencias.
    No agregues campos acá sin pensar que los ve cualquiera que tenga el link.
    """
    try:
        vintti_ai_sql, head_params = _cv_brand_sql(request.args.get('opportunity_id', type=int))
        conn = get_connection()
        try:
            with conn.cursor(cursor_factory=RealDictCursor) as cursor:
                cursor.execute(f"""
                    SELECT c.name, c.country, {vintti_ai_sql}
                    FROM candidates c
                    WHERE c.candidate_id = %s
                """, head_params + (candidate_id,))
                candidate = cursor.fetchone()
        finally:
            conn.close()
        if not candidate:
            return jsonify({"error": "Candidate not found"}), 404
        return jsonify(candidate)
    except Exception:
        logging.exception("GET /public/candidates/%s", candidate_id)
        return jsonify({"error": "Unable to load candidate"}), 500


# Lo que el CV público muestra. GET /resumes/<id> trae además extract_cv_pdf (el texto
# entero del PDF, con email y teléfono) y cv_pdf_s3: eso no puede llegar al cliente.
PUBLIC_RESUME_FIELDS = (
    'about', 'work_experience', 'education', 'tools', 'languages',
    'video_link', 'stars', 'comments_stars',
)
# Lo único que PATCH /resumes/<id> acepta sin usuario del hub: la calificación del cliente.
PUBLIC_RATING_FIELDS = {'stars', 'comments_stars'}


@bp.route('/public/resumes/<int:candidate_id>', methods=['GET'])
def get_public_resume(candidate_id):
    """El resume del CV público (resume-readonly.html), sin el PDF ni su texto."""
    try:
        conn = get_connection()
        try:
            with conn.cursor(cursor_factory=RealDictCursor) as cursor:
                cursor.execute(
                    f"SELECT {', '.join(PUBLIC_RESUME_FIELDS)} FROM resume WHERE candidate_id = %s",
                    (candidate_id,),
                )
                row = cursor.fetchone()
        finally:
            conn.close()
        if not row:
            # Mismo vacío que GET /resumes/<id>, para que la página pinte igual.
            row = {
                "about": "", "work_experience": "[]", "education": "[]", "tools": "[]",
                "languages": "[]", "video_link": "", "stars": 0, "comments_stars": "",
            }
        return jsonify(row)
    except Exception:
        logging.exception("GET /public/resumes/%s", candidate_id)
        return jsonify({"error": "Unable to load resume"}), 500

@bp.route('/candidates/<int:candidate_id>/hire_opportunity', methods=['GET'])
def get_hire_opportunity(candidate_id):
    """
    Returns the primary opportunity_id and opp_model for the candidate.
    Prefer the opportunity where this candidate is currently marked as hired
    in opportunity.candidato_contratado. Fallback to the most recent
    hire_opportunity row if no current hired opportunity is set.
    """
    try:
        conn = get_connection()
        cur = conn.cursor()

        cur.execute("""
            SELECT opportunity_id, opp_model, opp_stage,
                   NULLIF(hubspot_deal_id, '') AS hubspot_deal_id
            FROM opportunity
            WHERE candidato_contratado = %s
            ORDER BY opportunity_id DESC
            LIMIT 1;
        """, (candidate_id,))

        row = cur.fetchone()
        if not row:
            cur.execute("""
            SELECT o.opportunity_id, o.opp_model, o.opp_stage,
                   NULLIF(o.hubspot_deal_id, '') AS hubspot_deal_id
            FROM hire_opportunity h
            JOIN opportunity o ON o.opportunity_id = h.opportunity_id
            WHERE h.candidate_id = %s
            ORDER BY h.start_date DESC NULLS LAST, h.hire_opp_id DESC
            LIMIT 1;
        """, (candidate_id,))
            row = cur.fetchone()
        if not row:
            cur.close(); conn.close()
            return jsonify({}), 404

        colnames = [desc[0] for desc in cur.description]
        out = dict(zip(colnames, row))

        # Espejo de lo que HubSpot cargo al cerrar el deal en Closed Win. La solapa
        # Hire lo muestra como sugerencia con un boton "Aplicar"; el sync NUNCA los
        # escribe en hire_opportunity por su cuenta. Ver CLAUDE.md.
        #
        # En su propio try: si la migracion 20260911 todavia no corrio, la solapa Hire
        # (que es una pantalla core) tiene que seguir funcionando igual.
        try:
            cur.execute("""
                SELECT hubspot_setup_fee, hubspot_final_fee, hubspot_final_salary,
                       hubspot_role_hired, hubspot_mkt_collab, hubspot_hire_applied_at
                FROM opportunity
                WHERE opportunity_id = %s
            """, (out.get("opportunity_id"),))
            hs_row = cur.fetchone()
            if hs_row:
                hs_cols = [desc[0] for desc in cur.description]
                out.update(dict(zip(hs_cols, hs_row)))
        except Exception:
            conn.rollback()
            logging.warning(
                "hire_opportunity: no se pudieron leer las columnas espejo de HubSpot "
                "(falta la migracion 20260911?)", exc_info=True
            )

        cur.close()
        conn.close()
        return jsonify(out)

    except Exception as e:
        import traceback
        print("❌ Error en GET /candidates/<candidate_id>/hire_opportunity:")
        print(traceback.format_exc())
        return jsonify({"error": str(e)}), 500

@bp.route('/candidates/<int:candidate_id>/equipments')
def get_candidate_equipments(candidate_id):
    """
    Devuelve los equipos del candidato como array de strings.
    Lee de la tabla 'equipments' la columna 'equipos' que puede venir:
      - como texto "Laptop"
      - como JSON texto '["Laptop","Chair"]'
    Si hay varias filas para el candidato, toma la más reciente (por id/fecha si existiera),
    si no, la primera que encuentre.
    """
    try:
        conn = get_connection()
        cur = conn.cursor()

        # Ajusta el ORDER BY si tienes un campo 'updated_at' o similar
        cur.execute("""
            SELECT equipos
            FROM equipments
            WHERE candidate_id = %s
            ORDER BY equipment_id DESC
            LIMIT 1
        """, (candidate_id,))

        row = cur.fetchone()
        cur.close(); conn.close()

        if not row or row[0] is None:
            return jsonify([])

        raw = row[0]
        items = []

        # Normaliza: si ya es lista, devuélvela; si es string JSON, parsea; si es string plano, envuélvelo.
        try:
            parsed = raw if isinstance(raw, list) else json.loads(raw)
            if isinstance(parsed, list):
                items = [str(x) for x in parsed]
            elif isinstance(parsed, str) and parsed.strip():
                items = [parsed.strip()]
        except Exception:
            # No era JSON válido: tratamos como string plano
            if isinstance(raw, str) and raw.strip():
                items = [raw.strip()]

        return jsonify(items)
    except Exception as e:
        return jsonify({"error": str(e)}), 500

def _patch_identity_conflict(cursor, candidate_id, data):
    """El PATCH de candidate-details tambien frena un email / telefono / LinkedIn que ya
    tiene otro candidato. Solo mira lo que CAMBIA: el blur guarda aunque no se toque nada,
    y un duplicado que ya existe no tiene que trabar cada blur."""
    if not any(data.get(f) and str(data.get(f)).strip() for f in ('email', 'phone', 'linkedin')):
        return None
    cursor.execute(
        "SELECT email, phone, linkedin FROM candidates WHERE candidate_id = %s",
        (candidate_id,),
    )
    row = cursor.fetchone()
    if not row:
        return None
    cur_email, cur_phone, cur_linkedin = row

    email = phone_digits = linkedin_normalized = None
    new_email = str(data.get('email') or '').strip().lower()
    if new_email and new_email != (cur_email or '').strip().lower():
        email = new_email
    new_phone = _normalize_phone_digits(str(data.get('phone') or ''))
    if new_phone and new_phone != _normalize_phone_digits(cur_phone):
        phone_digits = new_phone
    new_linkedin = _normalize_linkedin(_clean_linkedin_for_storage(str(data.get('linkedin') or '')))
    if new_linkedin and new_linkedin != _normalize_linkedin(cur_linkedin):
        linkedin_normalized = new_linkedin

    return find_candidate_conflict(
        cursor, email, phone_digits, linkedin_normalized, exclude_id=candidate_id
    )


@bp.route('/candidates/<int:candidate_id>', methods=['PATCH'])
def update_candidate_fields(candidate_id):
    data = request.get_json()
    print("🟡 PATCH recibido:", data)

    allowed_fields = [
        'name',
        'country',
        'timezone',
        'phone',
        'email',
        'linkedin',
        'candidate_source',
        'candidate_origin',
        'english_level',
        'salary_range',
        'red_flags',
        'comments',
        'process_error',
        'sign_off',
        'linkedin_scrapper',
        'cv_pdf_scrapper',
        'discount_dolar', 
        'discount_daterange',
        'candidate_succes',
        'check_hr_lead',
        # Corta el recordatorio de referencias de Second Interview
        # (utils/second_interview_refs.py). No es check_hr_lead.
        'references_filled',
        # "Contacted via" del alta (Apriora / WhatsApp).
        'contacted_apriora',
        'contacted_whatsapp',
        'address',
        'dni',
        'other_process',
        'vacations',
        'usa_nationality',
        'quickbooks',
        'compu_propia',
        'references_notes',
        'reference_1_name',
        'reference_1_position',
        'reference_1_company',
        'reference_1_phone',
        'reference_1_email',
        'reference_1_linkedin',
        'reference_2_name',
        'reference_2_position',
        'reference_2_company',
        'reference_2_phone',
        'reference_2_email',
        'reference_2_linkedin',
    ]

    updates = []
    values = []

    for field in allowed_fields:
        if field in data:
            val = data[field]
            # 👉 fuerza tipos especiales
            if field in ('check_hr_lead', 'references_filled'):
                val = to_bool(val)
            if field in CONTACT_CHANNEL_FIELDS:
                val = bool(to_bool(val))  # NOT NULL
            if field == 'usa_nationality':
                val = to_bool(val)
            if field == 'quickbooks':
                val = to_bool(val)
            if field == 'compu_propia':
                val = to_bool(val)
            updates.append(f"{field} = %s")
            values.append(val)

    if not updates:
        return jsonify({'error': 'No valid fields provided'}), 400

    values.append(candidate_id)

    try:
        if 'references_filled' in data:
            ensure_second_interview_refs_schema_standalone()
        conn = get_connection()
        cursor = conn.cursor()
        if 'process_error' in data:
            _ensure_process_error_column(cursor)
        if any(f in data for f in CONTACT_CHANNEL_FIELDS):
            ensure_contact_channel_columns(cursor)
        conflict = _patch_identity_conflict(cursor, candidate_id, data)
        if conflict:
            cursor.close()
            conn.close()
            return jsonify(conflict), 409
        cursor.execute(f"""
            UPDATE candidates
            SET {', '.join(updates)}
            WHERE candidate_id = %s
        """, values)
        _sync_candidate_reference_fields_to_hire(cursor, candidate_id, data)
        conn.commit()
        cursor.close()
        conn.close()

        return jsonify({'success': True}), 200

    except Exception as e:
        if 'process_error' in (data or {}):
            _forget_process_error_column()
        return jsonify({'error': str(e)}), 500

@bp.route('/candidates_batches', methods=['POST'])
def link_candidate_to_batch():
    data = request.get_json()
    candidate_id = data.get('candidate_id')
    batch_id = data.get('batch_id')

    if not candidate_id or not batch_id:
        return jsonify({'error': 'Missing candidate_id or batch_id'}), 400

    try:
        conn = get_connection()
        cur = conn.cursor()

        cur.execute("""
            INSERT INTO candidates_batches (candidate_id, batch_id)
            VALUES (%s, %s)
            ON CONFLICT DO NOTHING
        """, (candidate_id, batch_id))

        conn.commit()
        cur.close(); conn.close()
        return jsonify({'success': True}), 200
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@bp.route('/candidates/<int:candidate_id>/opportunities')
def get_opportunities_by_candidate(candidate_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute("""
            SELECT 
                o.opportunity_id,
                o.opp_model,
                o.opp_position_name,
                o.opp_sales_lead,
                o.opp_stage,
                o.opp_hr_lead,
                COALESCE(
                    NULLIF(TRIM(oc.stage_pipeline), ''),
                    'Contactado'
                ) AS candidate_stage,
                a.client_name,
                a.client_name AS account_name,
                -- Para que el picker de "Client Version" pueda marcar cuáles vacantes
                -- salen con la marca vintti.ai antes de abrir el CV.
                COALESCE(a.vintti_ai, FALSE) AS vintti_ai,
                b.batch_id,
                b.batch_number,
                cb.status AS batch_status
            FROM opportunity o
            JOIN opportunity_candidates oc
              ON o.opportunity_id = oc.opportunity_id
            LEFT JOIN account a
              ON o.account_id = a.account_id
            LEFT JOIN candidates_batches cb
              ON cb.candidate_id = oc.candidate_id
            LEFT JOIN batch b
              ON b.batch_id = cb.batch_id
             AND b.opportunity_id = o.opportunity_id
            WHERE oc.candidate_id = %s
        """, (candidate_id,))
        
        rows = cursor.fetchall()
        colnames = [desc[0] for desc in cursor.description]
        data = [dict(zip(colnames, row)) for row in rows]

        return jsonify(data)
    
    except Exception as e:
        return jsonify({"error": str(e)}), 500
    
    finally:
        cursor.close()
        conn.close()

@bp.route('/candidates/<int:candidate_id>/hire', methods=['GET', 'PATCH'])
def handle_candidate_hire_data(candidate_id):
    """
    GET:
      - If ?opportunity_id= is provided, read that hire row.
      - Else try to use the opportunity where this candidate is marcado como contratado,
        prioritizing the most recently closed one.
    PATCH:
      - MUST receive JSON with {"opportunity_id": <clicked id>} from the frontend.
      - Creates/updates hire_opportunity for (candidate_id, opportunity_id) exactly.
    """
    from psycopg2.extras import RealDictCursor
    import re, calendar

    conn = get_connection()
    cur = conn.cursor(cursor_factory=RealDictCursor)
    try:
        cur.execute("""
            SELECT
                references_notes,
                reference_1_name,
                reference_1_company,
                reference_1_phone,
                reference_1_email,
                reference_1_linkedin,
                reference_1_position,
                reference_2_name,
                reference_2_company,
                reference_2_phone,
                reference_2_email,
                reference_2_linkedin,
                reference_2_position
            FROM candidates
            WHERE candidate_id = %s
            LIMIT 1
        """, (candidate_id,))
        candidate_reference_row = cur.fetchone() or {}

        if request.method == 'GET':
            # 1) pick the opportunity
            opp_id_param = request.args.get('opportunity_id', type=int)

            if opp_id_param:
                cur.execute("""
                    SELECT opportunity_id, opp_model, account_id
                    FROM opportunity
                    WHERE opportunity_id = %s
                """, (opp_id_param,))
                opp = cur.fetchone()
            else:
                cur.execute("""
                    SELECT opportunity_id, opp_model, account_id
                    FROM opportunity
                    WHERE candidato_contratado = %s
                    ORDER BY opportunity_id DESC
                    LIMIT 1
                """, (candidate_id,))
                opp = cur.fetchone()

                if not opp:
                    # fallback: the latest hire_opportunity row for this candidate
                    cur.execute("""
                    SELECT
                        o.opportunity_id,
                        o.opp_model,
                        o.account_id
                    FROM hire_opportunity h
                    JOIN opportunity o ON o.opportunity_id = h.opportunity_id
                    WHERE h.candidate_id = %s
                    ORDER BY h.start_date DESC NULLS LAST, h.hire_opp_id DESC
                    LIMIT 1
                """, (candidate_id,))
                    opp = cur.fetchone()

            if not opp:
                return jsonify({'error': 'No hired opportunity found for this candidate'}), 404

            opportunity_id = opp['opportunity_id']
            opp_model     = opp.get('opp_model')
            account_id    = opp.get('account_id')

            # 2) read hire_opportunity
            # La columna del arrangement puede no existir todavia (la migracion se
            # corre a mano): se consulta el catalogo y, si falta, se devuelve None
            # en vez de romper la solapa Hire entera.
            guarantee_col = ("replacement_guarantee_days"
                             if _hire_has_guarantee_column(cur)
                             else "NULL::smallint AS replacement_guarantee_days")
            cur.execute(f"""
                SELECT
                    {guarantee_col},
                    references_notes,
                    reference_1_name,
                    reference_1_company,
                    reference_1_phone,
                    reference_1_email,
                    reference_1_linkedin,
                    reference_1_position,
                    reference_2_name,
                    reference_2_company,
                    reference_2_phone,
                    reference_2_email,
                    reference_2_linkedin,
                    reference_2_position,
                    salary,
                    fee,
                    setup_fee,
                    price_type,
                    computer,
                    extra_perks,
                    working_schedule,
                    pto,
                    discount_dolar,
                    discount_daterange,
                    start_date,
                    end_date,
                    revenue,
                    referral_dolar,
                    referral_daterange,
                    buyout_dolar,
                    buyout_daterange,
                    CASE
                        WHEN EXISTS (
                            SELECT 1
                            FROM buyouts b
                            WHERE b.candidate_id = hire_opportunity.candidate_id
                              AND b.end_date IS NULL
                        ) THEN 'active'
                        WHEN (
                            buyout_dolar IS NOT NULL
                            AND NULLIF(TRIM(CAST(buyout_dolar AS TEXT)), '') IS NOT NULL
                        ) THEN 'active'
                        WHEN (
                            buyout_daterange IS NOT NULL
                            AND NULLIF(TRIM(CAST(buyout_daterange AS TEXT)), '') IS NOT NULL
                        ) THEN 'active'
                        WHEN start_date IS NOT NULL AND end_date IS NULL THEN 'active'
                        ELSE 'unhired'
                    END AS effective_status,
                    carga_active,
                    carga_inactive
                FROM hire_opportunity
                WHERE candidate_id = %s AND opportunity_id = %s
                LIMIT 1
            """, (candidate_id, opportunity_id))
            row = cur.fetchone()
            if not row:
                # return an empty shell so the UI can render cleanly
                return jsonify({
                    'opportunity_id': opportunity_id,
                    'references_notes': candidate_reference_row.get('references_notes'),
                    'reference_1_name': candidate_reference_row.get('reference_1_name'),
                    'reference_1_phone': candidate_reference_row.get('reference_1_phone'),
                    'reference_1_email': candidate_reference_row.get('reference_1_email'),
                    'reference_1_linkedin': candidate_reference_row.get('reference_1_linkedin'),
                    'reference_1_position': candidate_reference_row.get('reference_1_position'),
                    'reference_1_company': candidate_reference_row.get('reference_1_company'),
                    'reference_2_name': candidate_reference_row.get('reference_2_name'),
                    'reference_2_phone': candidate_reference_row.get('reference_2_phone'),
                    'reference_2_email': candidate_reference_row.get('reference_2_email'),
                    'reference_2_linkedin': candidate_reference_row.get('reference_2_linkedin'),
                    'reference_2_position': candidate_reference_row.get('reference_2_position'),
                    'reference_2_company': candidate_reference_row.get('reference_2_company'),
                    'employee_salary': None,
                    'employee_fee': None,
                    'computer': None,
                    'setup_fee': None,
                    'price_type': None,
                    'extraperks': None,
                    'working_schedule': None,
                    'pto': None,
                    'discount_dolar': None,
                    'discount_daterange': None,
                    'start_date': None,
                    'end_date': None,
                    'employee_revenue': None,
                    'employee_revenue_recruiting': None,
                    'referral_dolar': None,
                    'referral_daterange': None,
                    'buyout_dolar': None,
                    'buyout_daterange': None,
                    'status': 'unhired',
                    'carga_inactive': None,
                    'replacement_guarantee_days': None
                })

            return jsonify({
                'opportunity_id': opportunity_id,
                'references_notes': row['references_notes'] or candidate_reference_row.get('references_notes'),
                'reference_1_name': row['reference_1_name'] or candidate_reference_row.get('reference_1_name'),
                'reference_1_phone': row['reference_1_phone'] or candidate_reference_row.get('reference_1_phone'),
                'reference_1_email': row['reference_1_email'] or candidate_reference_row.get('reference_1_email'),
                'reference_1_linkedin': row['reference_1_linkedin'] or candidate_reference_row.get('reference_1_linkedin'),
                'reference_1_position': row['reference_1_position'] or candidate_reference_row.get('reference_1_position'),
                'reference_1_company': row['reference_1_company'] or candidate_reference_row.get('reference_1_company'),
                'reference_2_name': row['reference_2_name'] or candidate_reference_row.get('reference_2_name'),
                'reference_2_phone': row['reference_2_phone'] or candidate_reference_row.get('reference_2_phone'),
                'reference_2_email': row['reference_2_email'] or candidate_reference_row.get('reference_2_email'),
                'reference_2_linkedin': row['reference_2_linkedin'] or candidate_reference_row.get('reference_2_linkedin'),
                'reference_2_position': row['reference_2_position'] or candidate_reference_row.get('reference_2_position'),
                'reference_2_company': row['reference_2_company'] or candidate_reference_row.get('reference_2_company'),
                'employee_salary': row['salary'],
                'employee_fee': row['fee'],
                'computer': row['computer'],
                'setup_fee': row['setup_fee'],
                'price_type': row['price_type'],
                'extraperks': row['extra_perks'],
                'working_schedule': row['working_schedule'],
                'pto': row['pto'],
                'discount_dolar': row['discount_dolar'],
                'discount_daterange': row['discount_daterange'],
                'start_date': row['start_date'],
                'end_date': row['end_date'],
                'employee_revenue': row['revenue'] if (opp_model or '').lower() == 'staffing' else None,
                'employee_revenue_recruiting': row['revenue'] if (opp_model or '').lower() == 'recruiting' else None,
                'referral_dolar': row['referral_dolar'],
                'referral_daterange': row['referral_daterange'],
                'buyout_dolar': row['buyout_dolar'],
                'buyout_daterange': row['buyout_daterange'],
                'status': row['effective_status'],
                'carga_active': row['carga_active'],
                'carga_inactive': row['carga_inactive'],
                # 60 / 90 / None. Solo se carga en Recruiting; el front lo esconde
                # en Staffing, pero la API lo devuelve igual para los dos.
                'replacement_guarantee_days': row['replacement_guarantee_days']
            })

        # ---------- PATCH ----------
        data = request.get_json() or {}
        opportunity_id = data.get('opportunity_id', None)
        # --- helpers date-only ---
        def _clean_date(v):
            # acepta 'YYYY-MM-DD', '' o None
            if v is None: 
                return None
            s = str(v).strip()
            if s == "" or s.lower() == "null":
                return None
            # no rompas si viene un datetime; corta a YYYY-MM-DD si empieza así
            if re.match(r"^\d{4}-\d{2}-\d{2}$", s):
                return s
            if re.match(r"^\d{4}-\d{2}-\d{2}T", s):
                return s[:10]
            # si viene algo raro, mejor error 400 (para que no se guarde basura)
            raise ValueError("Date must be YYYY-MM-DD or null")

        if not opportunity_id:
            return jsonify({'error': 'opportunity_id is required in PATCH body'}), 400

        # El ALTER solo cuando el payload trae el campo: asi el resto de los
        # guardados de la solapa Hire no pagan un ADD COLUMN de mas.
        if 'replacement_guarantee_days' in data:
            _ensure_hire_guarantee_column(cur)

        # 1) fetch account/model for THIS opportunity
        cur.execute("""
            SELECT opp_model, account_id, candidato_contratado
            FROM opportunity
            WHERE opportunity_id = %s
            LIMIT 1
        """, (opportunity_id,))
        opp = cur.fetchone()
        if not opp:
            return jsonify({'error': f'opportunity {opportunity_id} not found'}), 404

        opp_model  = opp.get('opp_model')
        account_id = opp.get('account_id')

        # Estado CRM de la cuenta ANTES de tocar nada. Tiene que salir de acá
        # arriba: el bloque de abajo ya mueve candidato_contratado, limpia hires
        # viejos e inserta la fila, y cualquiera de esas tres cosas cambia el
        # estado derivado. Al final comparamos contra el estado nuevo y, si la
        # cuenta cayó a 'Inactive Client', avisamos por mail.
        account_status_before = derive_account_status(cur, account_id)

        # 2) be robust: ensure this opportunity actually points to this candidate
        if opp.get('candidato_contratado') != candidate_id:
            # if frontend called /opportunities/<id>/fields first, this should already be set,
            # but just in case, align it here:
            cur.execute("""
                UPDATE opportunity
                SET candidato_contratado = %s
                WHERE opportunity_id = %s
            """, (candidate_id, opportunity_id))

        # La opp puede venir de otro contratado (firmó, se cayó, y el puesto se lo
        # lleva este candidato). Sin esto la fila del anterior queda con fechas y
        # sigue contando como contractor activo en todos los datasets.
        clear_stale_hire_for_opportunity(cur, opportunity_id, candidate_id)

        # 3) upsert into hire_opportunity for this exact (candidate_id, opportunity_id)
        cur.execute("""
            INSERT INTO hire_opportunity (candidate_id, opportunity_id, account_id)
            VALUES (%s, %s, %s)
            ON CONFLICT (candidate_id, opportunity_id) DO NOTHING
        """, (candidate_id, opportunity_id, account_id))

        cur.execute("""
            SELECT
                references_notes,
                reference_1_name,
                reference_1_position,
                reference_1_company,
                reference_1_phone,
                reference_1_email,
                reference_1_linkedin,
                reference_2_name,
                reference_2_position,
                reference_2_company,
                reference_2_phone,
                reference_2_email,
                reference_2_linkedin,
                end_date,
                inactive_reason,
                inactive_comments,
                inactive_vinttierror
            FROM hire_opportunity
            WHERE candidate_id = %s AND opportunity_id = %s
            LIMIT 1
        """, (candidate_id, opportunity_id))
        current_hire_reference_row = cur.fetchone() or {}
        previous_end_date = current_hire_reference_row.get('end_date')

        candidate_seed_updates = {
            field: candidate_reference_row.get(field)
            for field in _REFERENCE_CANDIDATE_FIELDS
            if field in candidate_reference_row and field != 'references_notes'
        }
        if candidate_seed_updates:
            seed_cols = [f"{field} = %s" for field in candidate_seed_updates.keys()]
            seed_vals = list(candidate_seed_updates.values()) + [candidate_id, opportunity_id]
            cur.execute(f"""
                UPDATE hire_opportunity
                SET {', '.join(seed_cols)}
                WHERE candidate_id = %s AND opportunity_id = %s
            """, seed_vals)

        merged_reference_state = {
            field: current_hire_reference_row.get(field) or candidate_reference_row.get(field) or ''
            for field in _REFERENCE_CANDIDATE_FIELDS
            if field != 'references_notes'
        }
        reference_fields_in_payload = [
            field for field in _REFERENCE_CANDIDATE_FIELDS
            if field != 'references_notes' and field in data
        ]
        for field in reference_fields_in_payload:
            merged_reference_state[field] = data.get(field) or ''

        if 'references_notes' in data:
            data['references_notes'] = _merge_structured_reference_notes(
                data.get('references_notes') or '',
                merged_reference_state,
            )
        elif reference_fields_in_payload:
            existing_reference_notes = (
                current_hire_reference_row.get('references_notes')
                or candidate_reference_row.get('references_notes')
                or ''
            )
            data['references_notes'] = _merge_structured_reference_notes(
                existing_reference_notes,
                merged_reference_state,
            )

        # mapping of incoming JSON → columns
        mapping = {
            'references_notes': 'references_notes',
            'reference_1_name': 'reference_1_name',
            'reference_1_phone': 'reference_1_phone',
            'reference_1_email': 'reference_1_email',
            'reference_1_linkedin': 'reference_1_linkedin',
            'reference_1_position': 'reference_1_position',
            'reference_1_company': 'reference_1_company',
            'reference_2_name': 'reference_2_name',
            'reference_2_phone': 'reference_2_phone',
            'reference_2_email': 'reference_2_email',
            'reference_2_linkedin': 'reference_2_linkedin',
            'reference_2_position': 'reference_2_position',
            'reference_2_company': 'reference_2_company',
            'employee_salary': 'salary',
            'employee_fee': 'fee',
            'setup_fee': 'setup_fee',
            'price_type': 'price_type',
            'computer': 'computer',
            'extraperks': 'extra_perks',
            'working_schedule': 'working_schedule',
            'pto': 'pto',
            'start_date': 'start_date',
            'end_date': 'end_date',
            'employee_revenue': 'revenue',                 # staffing
            'employee_revenue_recruiting': 'revenue',      # recruiting
            'discount_dolar': 'discount_dolar',
            'discount_daterange': 'discount_daterange',
            'referral_dolar': 'referral_dolar',
            'referral_daterange': 'referral_daterange',
            'buyout_dolar': 'buyout_dolar',
            'buyout_daterange': 'buyout_daterange',
            'inactive_reason': 'inactive_reason',
            'inactive_comments': 'inactive_comments',
            'inactive_vinttierror': 'inactive_vinttierror',
            'replacement_guarantee_days': 'replacement_guarantee_days'
        }
        ignored_fields = sorted(
            key for key in data.keys()
            if key not in mapping and key != 'opportunity_id'
        )

        set_cols, set_vals = [], []

        for k, col in mapping.items():
            if k in data:
                v = data.get(k)

                # normaliza start_date / end_date
                if k in ("start_date", "end_date"):
                    try:
                        v = _clean_date(v)
                    except ValueError as ve:
                        return jsonify({"error": str(ve)}), 400

                # el <select> manda '' cuando lo dejan en blanco, y un SMALLINT
                # no traga el string vacio
                if k == "replacement_guarantee_days":
                    try:
                        v = _clean_guarantee_days(v)
                    except ValueError as ve:
                        return jsonify({"error": str(ve)}), 400

                set_cols.append(f"{col} = %s")
                set_vals.append(v)

        # carga_active is set when the opportunity moves to Signed, not when start_date changes.
        if "end_date" in data:
            # si setean end_date a una fecha real -> marca carga_inactive, si lo limpian -> null
            if _clean_date(data.get("end_date")) is not None:
                set_cols.append("carga_inactive = %s")
                set_vals.append(date.today())
            else:
                set_cols.append("carga_inactive = %s")
                set_vals.append(None)


        created = False
        updated = False

        # if nothing else is being set, we still guaranteed the row exists (via insert above)
        if set_cols:
            set_vals.extend([candidate_id, opportunity_id])
            cur.execute(f"""
                UPDATE hire_opportunity
                SET {", ".join(set_cols)}
                WHERE candidate_id = %s AND opportunity_id = %s
            """, set_vals)
            updated = True

        candidate_reference_updates = {
            field: data[field]
            for field in _REFERENCE_CANDIDATE_FIELDS
            if field in data
        }
        if candidate_reference_updates:
            candidate_set_cols = [f"{field} = %s" for field in candidate_reference_updates.keys()]
            candidate_vals = list(candidate_reference_updates.values()) + [candidate_id]
            cur.execute(f"""
                UPDATE candidates
                SET {', '.join(candidate_set_cols)}
                WHERE candidate_id = %s
            """, candidate_vals)

        # if row didn’t exist before, mark created
        cur.execute("""
            SELECT 1 FROM hire_opportunity
            WHERE candidate_id = %s AND opportunity_id = %s
            LIMIT 1
        """, (candidate_id, opportunity_id))
        if cur.fetchone():
            # row exists; assume created or updated above
            pass
        else:
            # extremely rare (race), ensure it
            cur.execute("""
                INSERT INTO hire_opportunity (candidate_id, opportunity_id, account_id)
                VALUES (%s, %s, %s)
            """, (candidate_id, opportunity_id, account_id))
            created = True

        # status alignment for batches — SOLO los batches de ESTA opportunity.
        # Antes había un fallback sin filtro de opp para cuando rowcount == 0:
        # si el candidato no tenía batch en esta opp (pasa: se lo suma al proceso
        # sin batch), marcaba "Candidate hired" en los batches de CUALQUIER otra
        # opp suya. Así fue como la 692 (Closed Lost) quedó con un contratado.
        cur.execute("""
            UPDATE candidates_batches cb
               SET status = %s
             WHERE cb.candidate_id = %s
               AND EXISTS (
                 SELECT 1
                   FROM batch b
                  WHERE b.batch_id = cb.batch_id
                    AND b.opportunity_id = %s
               )
        """, ('Candidate hired', candidate_id, opportunity_id))

        # derive end_date from buyout if needed (only if caller didn’t set end_date)
        if ('buyout_dolar' in data or 'buyout_daterange' in data) and ('end_date' not in data):
            def _end_date_from_buyout(val):
                if not val:
                    return None
                s = str(val)
                m_full = re.findall(r'\d{4}-\d{2}-\d{2}', s)
                if m_full:
                    y, mo, d = map(int, m_full[-1].split('-'))
                    last = calendar.monthrange(y, mo)[1]
                    return f"{y:04d}-{mo:02d}-{last:02d}"
                m_ym = re.search(r'(\d{4})-(\d{2})', s)
                if m_ym:
                    y = int(m_ym.group(1)); mo = int(m_ym.group(2))
                    last = calendar.monthrange(y, mo)[1]
                    return f"{y:04d}-{mo:02d}-{last:02d}"
                return None

            cur.execute("""
                SELECT buyout_daterange
                  FROM hire_opportunity
                 WHERE candidate_id = %s AND opportunity_id = %s
                 LIMIT 1
            """, (candidate_id, opportunity_id))
            row = cur.fetchone()
            bo_val = data.get('buyout_daterange') or (row and row['buyout_daterange'])
            computed_end = _end_date_from_buyout(bo_val)
            if computed_end:
                cur.execute("""
                    UPDATE hire_opportunity
                       SET end_date = %s
                     WHERE candidate_id = %s AND opportunity_id = %s
                """, (computed_end, candidate_id, opportunity_id))

        # align status based on dates; a row without start_date is not an active hire
        cur.execute("""
            UPDATE hire_opportunity
               SET status = CASE
                     WHEN start_date IS NOT NULL AND end_date IS NULL THEN 'active'
                     WHEN end_date IS NOT NULL THEN 'inactive'
                     ELSE NULL
                   END
             WHERE candidate_id = %s AND opportunity_id = %s
        """, (candidate_id, opportunity_id))

        credit_loop_removed = remove_unused_credits_for_inactive_source_hires(
            cur,
            opportunity_id=opportunity_id,
            candidate_id=candidate_id,
        )
        should_send_churn_email = (
            'end_date' in data
            and previous_end_date in (None, '')
            and _clean_date(data.get('end_date')) is not None
        )

        # Aviso de cliente inactivo: se dispara con la MISMA definición que el CRM
        # (utils/account_status.py), no con un conteo propio de hires. Si el cliente
        # tiene un reemplazo abierto, la cuenta queda 'Lead in Process' y acá NO sale
        # mail; el aviso lo manda accounts_routes cuando ese reemplazo se pierde.
        account_status_after = derive_account_status(cur, account_id)
        client_inactive_payload = (
            build_client_inactive_email(cur, account_id, TRIGGER_LAST_EMPLOYEE_OUT)
            if became_inactive_from_hire_change(account_status_before, account_status_after)
            else None
        )
        # El churn se arma también antes del commit, por el mismo motivo: mandar el
        # POST HTTP con la transacción abierta deja la conexión tomada de más.
        churn_payload = (
            _build_hire_churn_email(cur, candidate_id, opportunity_id)
            if should_send_churn_email
            else None
        )

        conn.commit()
        churn_email_notice = None
        if churn_payload:
            try:
                churn_email_notice = post_transactional_email(
                    CHURN_EMAIL_RECIPIENTS,
                    churn_payload['subject'],
                    churn_payload['body'],
                    'Churn',
                )
            except Exception as email_error:
                logging.exception('Failed to send churn email')
                churn_email_notice = {'sent': False, 'error': str(email_error)}
        client_inactive_email_notice = None
        if client_inactive_payload:
            try:
                client_inactive_email_notice = send_client_inactive_email(client_inactive_payload)
            except Exception as email_error:
                logging.exception('Failed to send client inactive email')
                client_inactive_email_notice = {'sent': False, 'error': str(email_error)}
        return jsonify({
            'success': True,
            'created': created,
            'updated': updated,
            'ignored_fields': ignored_fields,
            'credit_loop_removed': credit_loop_removed,
            'churn_email_notice': churn_email_notice,
            'client_inactive_email_notice': client_inactive_email_notice
        })

    except Exception as e:
        conn.rollback()
        # El rollback se lleva tambien el ADD COLUMN si esta corrida lo hizo.
        _forget_hire_guarantee_column()
        import traceback
        print("❌ Error in /candidates/<id>/hire:")
        print(traceback.format_exc())
        return jsonify({'error': str(e)}), 500
    finally:
        cur.close()
        conn.close()

@bp.route('/candidates/<int:candidate_id>/salary_updates', methods=['GET'])
def get_salary_updates(candidate_id):
    try:
        logging.info(f"📤 GET /candidates/{candidate_id}/salary_updates")

        conn = get_connection()
        logging.info("✅ DB connected")

        cur = conn.cursor()
        cur.execute("""
            SELECT update_id, salary, fee, date
            FROM salary_updates
            WHERE candidate_id = %s
            ORDER BY date DESC
        """, (candidate_id,))
        logging.info("🟢 Query executed")

        updates = cur.fetchall()
        colnames = [desc[0] for desc in cur.description]
        result = [dict(zip(colnames, row)) for row in updates]
        logging.info(f"📦 Data: {result}")

        cur.close()
        conn.close()

        return jsonify(result)

    except Exception as e:
        logging.error("❌ ERROR en GET /salary_updates")
        logging.error(traceback.format_exc())
        return jsonify({'error': str(e)}), 500

@bp.route('/candidates/<int:candidate_id>/salary_updates', methods=['POST'])
def create_salary_update(candidate_id):
    try:
        logging.info(f"📩 POST /candidates/{candidate_id}/salary_updates")

        data = request.get_json()
        logging.info(f"📥 Datos recibidos: {data}")

        salary = data.get('salary')
        fee = data.get('fee')
        date = data.get('date') or datetime.now().strftime('%Y-%m-%d')

        if salary is None or fee is None:
            logging.error("❌ Faltan salary o fee en la solicitud")
            return jsonify({'error': 'Missing salary or fee'}), 400

        conn = get_connection()
        cur = conn.cursor()

        cur.execute("SELECT COALESCE(MAX(update_id), 0) FROM salary_updates")
        new_id = cur.fetchone()[0] + 1

        cur.execute("""
            INSERT INTO salary_updates (update_id, candidate_id, salary, fee, date)
            VALUES (%s, %s, %s, %s, %s)
        """, (new_id, candidate_id, salary, fee, date))

        conn.commit()
        cur.close()
        conn.close()

        logging.info(f"✅ Update creado: ID {new_id}, salary {salary}, fee {fee}, date {date}")
        return jsonify({'success': True, 'update_id': new_id})

    except Exception as e:
        logging.error("❌ ERROR en POST /salary_updates:")
        logging.error(traceback.format_exc())
        return jsonify({'error': str(e)}), 500

@bp.route('/salary_updates/<int:update_id>', methods=['DELETE'])
def delete_salary_update(update_id):
    try:
        conn = get_connection()
        cur = conn.cursor()
        cur.execute("DELETE FROM salary_updates WHERE update_id = %s", (update_id,))
        conn.commit()
        cur.close(); conn.close()
        return jsonify({'success': True})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@bp.route('/candidates/<int:candidate_id>/is_hired')
def is_candidate_hired(candidate_id):
    try:
        conn = get_connection()
        cursor = conn.cursor()
        # La fuente de verdad es opportunity.candidato_contratado. Tener fila en
        # hire_opportunity NO significa estar contratado: el formulario público de
        # referencias crea filas para candidatos que siguen en pipeline, y una opp
        # ganada suele arrastrar filas de todos los candidatos que compitieron por
        # ella (el contratado fue otro).
        #
        # El único caso que el campo no cubre es la opp que se cerró en Close Win
        # sin pasar por "Signed" (que es el paso que escribe candidato_contratado):
        # queda en NULL y el candidato no puede abrir la pestaña Hire para cargar
        # start date/salary, así que se queda en "unhired" sin salida posible.
        # Sólo se infiere cuando NO hay ambigüedad: el campo está vacío y ese
        # candidato es la ÚNICA fila de hire de esa opp.
        cursor.execute("""
            SELECT 1
            WHERE EXISTS (
                SELECT 1 FROM opportunity WHERE candidato_contratado = %s
            ) OR EXISTS (
                SELECT 1
                FROM hire_opportunity h
                JOIN opportunity o ON o.opportunity_id = h.opportunity_id
                WHERE h.candidate_id = %s
                  AND TRIM(o.opp_stage) IN ('Signed', 'Close Win')
                  AND o.candidato_contratado IS NULL
                  AND (
                    SELECT COUNT(*) FROM hire_opportunity h2
                    WHERE h2.opportunity_id = h.opportunity_id
                  ) = 1
            )
            LIMIT 1
        """, (candidate_id, candidate_id))
        result = cursor.fetchone()
        cursor.close()
        conn.close()
        return jsonify({'is_hired': bool(result)})
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@bp.route('/candidates/<int:candidate_id>/batch', methods=['PATCH'])
def assign_candidate_to_batch(candidate_id):
    print(f"🔄 PATCH /candidates/{candidate_id}/batch")

    try:
        data = request.get_json()
        print(f"📥 Received data: {data}")

        batch_id = data.get('batch_id')
        if not batch_id:
            print("❌ Missing batch_id in request")
            return jsonify({'error': 'Missing batch_id'}), 400

        print(f"✅ Assigning candidate {candidate_id} to batch {batch_id}")

        conn = get_connection()
        cursor = conn.cursor()

        cursor.execute("""
            INSERT INTO candidates_batches (candidate_id, batch_id)
            VALUES (%s, %s)
            ON CONFLICT DO NOTHING
        """, (candidate_id, batch_id))

        conn.commit()
        print(f"✅ Insert successful")

        cursor.close()
        conn.close()

        return jsonify({'success': True}), 200

    except Exception as e:
        print(f"❌ Error assigning candidate to batch: {str(e)}")
        return jsonify({'error': str(e)}), 500

@bp.route('/candidates_batches/status', methods=['GET','PATCH'])
def update_candidate_batch_status():
    data = request.get_json()
    candidate_id = data.get('candidate_id')
    batch_id = data.get('batch_id')
    status = data.get('status')

    print("📥 PATCH /candidates_batches/status")
    print("📌 candidate_id:", candidate_id)
    print("📌 batch_id:", batch_id)
    print("📌 status:", status)

    if not all([candidate_id, batch_id, status]):
        print("❌ Missing required fields")
        return jsonify({'error': 'Missing required fields'}), 400

    try:
        conn = get_connection()
        cursor = conn.cursor()
        cursor.execute(
            """
            SELECT status
            FROM candidates_batches
            WHERE candidate_id = %s AND batch_id = %s
            LIMIT 1
            """,
            (candidate_id, batch_id),
        )
        previous_row = cursor.fetchone()
        previous_status = previous_row[0] if previous_row else None
        previous_rejected = _is_rejected_batch_status(previous_status)
        new_rejected = _is_rejected_batch_status(status)

        cursor.execute("""
            UPDATE candidates_batches
            SET status = %s
            WHERE candidate_id = %s AND batch_id = %s
        """, (status, candidate_id, batch_id))

        should_send_alert = False
        alert_context = None
        rejected_total = 0
        if new_rejected and not previous_rejected:
            alert_context = _fetch_rejection_alert_context(cursor, batch_id)
            if alert_context and alert_context.get("opportunity_id") is not None:
                rejected_total = _count_rejected_candidates_in_opportunity(
                    cursor,
                    alert_context["opportunity_id"],
                )
                should_send_alert = rejected_total == _REJECTION_ALERT_THRESHOLD

        conn.commit()
        cursor.close()
        conn.close()

        if should_send_alert:
            _send_rejection_threshold_email(alert_context, rejected_total)

        print("✅ Status updated successfully")
        return jsonify({'success': True}), 200
    except Exception as e:
        print("❌ Exception:", str(e))
        return jsonify({'error': str(e)}), 500

@bp.route('/candidates_batches', methods=['DELETE'])
def delete_candidate_from_batch():
    denied = require_batch_delete_permission()
    if denied:
        return denied
    data = request.get_json(silent=True) or {}
    candidate_id = data.get('candidate_id')
    batch_id = data.get('batch_id')

    if not candidate_id or not batch_id:
        return jsonify({'error': 'Missing candidate_id or batch_id'}), 400

    try:
        conn = get_connection()
        cur = conn.cursor()

        cur.execute("""
            DELETE FROM candidates_batches
            WHERE candidate_id = %s AND batch_id = %s
        """, (candidate_id, batch_id))

        conn.commit()
        cur.close(); conn.close()
        return jsonify({'success': True}), 200
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@bp.route('/candidates/light_fast')
def get_candidates_light_fast():
    """
    Devuelve candidatos + status (unhired/active) y opp_model del hire ACTIVO.
    Regla:
      - Hay hire_opportunity con start_date y sin end_date => status='active' y opp_model viene de opportunity.
      - Hay buyout abierto / marcado            => status='active'.
      - No hay hire/buyout activo               => status='unhired' y opp_model=NULL.
    """
    try:
        conn = get_connection()
        cur  = conn.cursor(cursor_factory=RealDictCursor)
        cur.execute("""
            WITH active_or_latest AS (
              SELECT DISTINCT ON (h.candidate_id)
                     h.candidate_id,
                     h.opportunity_id,
                     h.end_date,
                     h.start_date
              FROM hire_opportunity h
              WHERE h.start_date IS NOT NULL
              ORDER BY h.candidate_id,
                       (h.end_date IS NULL) DESC,
                       h.start_date DESC NULLS LAST
            ),
            buyout_hire AS (
              SELECT DISTINCT ON (h.candidate_id)
                     h.candidate_id,
                     h.opportunity_id
              FROM hire_opportunity h
              WHERE
                (h.buyout_dolar IS NOT NULL AND NULLIF(TRIM(CAST(h.buyout_dolar AS TEXT)), '') IS NOT NULL)
                OR (h.buyout_daterange IS NOT NULL AND NULLIF(TRIM(CAST(h.buyout_daterange AS TEXT)), '') IS NOT NULL)
              ORDER BY h.candidate_id,
                       h.start_date DESC NULLS LAST,
                       h.end_date DESC NULLS LAST
            ),
            active_buyout AS (
              SELECT DISTINCT ON (b.candidate_id)
                     b.candidate_id
              FROM buyouts b
              WHERE b.end_date IS NULL OR NULLIF(TRIM(CAST(b.end_date AS TEXT)), '') IS NULL
              ORDER BY b.candidate_id, b.start_date DESC NULLS LAST, b.buyout_id DESC
            )
            SELECT
              c.candidate_id,
              c.name,
              c.email,
              c.country,
              c.phone,
              c.linkedin,
              (r.candidate_id IS NOT NULL) AS has_resume,
              CASE
                WHEN a.candidate_id IS NOT NULL AND a.end_date IS NULL THEN 'active'
                WHEN ab.candidate_id IS NOT NULL THEN 'active'
                WHEN bh.candidate_id IS NOT NULL THEN 'active'
                WHEN a.candidate_id IS NULL THEN 'unhired'
                ELSE 'unhired'
              END AS status,
              CASE
                WHEN a.candidate_id IS NOT NULL AND a.end_date IS NULL THEN o.opp_model
                WHEN (
                  ab.candidate_id IS NOT NULL
                  OR bh.candidate_id IS NOT NULL
                ) THEN 'Recruiting'
                ELSE NULL
              END AS opp_model,
              -- Sales lead kept for display and legacy workspace fallback.
              COALESCE(o.opp_sales_lead, bo.opp_sales_lead) AS opp_sales_lead,
              EXISTS (
                SELECT 1
                FROM opportunity_candidates oc_ai
                JOIN opportunity o_ai ON o_ai.opportunity_id = oc_ai.opportunity_id
                JOIN account a_ai ON a_ai.account_id = o_ai.account_id
                WHERE oc_ai.candidate_id = c.candidate_id
                  AND COALESCE(a_ai.vintti_ai, FALSE)
              ) OR EXISTS (
                SELECT 1
                FROM hire_opportunity h_ai
                JOIN account a_ai ON a_ai.account_id = h_ai.account_id
                WHERE h_ai.candidate_id = c.candidate_id
                  AND COALESCE(a_ai.vintti_ai, FALSE)
              ) AS vintti_ai,
              EXISTS (
                SELECT 1
                FROM opportunity_candidates oc_in
                JOIN opportunity o_in ON o_in.opportunity_id = oc_in.opportunity_id
                JOIN account a_in ON a_in.account_id = o_in.account_id
                WHERE oc_in.candidate_id = c.candidate_id
                  AND COALESCE(a_in.vintti_internal, FALSE)
              ) OR EXISTS (
                SELECT 1
                FROM hire_opportunity h_in
                JOIN account a_in ON a_in.account_id = h_in.account_id
                WHERE h_in.candidate_id = c.candidate_id
                  AND COALESCE(a_in.vintti_internal, FALSE)
              ) AS vintti_internal,
              COALESCE(bl.is_blacklisted, FALSE) AS is_blacklisted
            FROM candidates c
            LEFT JOIN active_or_latest a ON a.candidate_id = c.candidate_id
            LEFT JOIN opportunity o      ON o.opportunity_id = a.opportunity_id
            LEFT JOIN buyout_hire bh      ON bh.candidate_id = c.candidate_id
            LEFT JOIN opportunity bo      ON bo.opportunity_id = bh.opportunity_id
            LEFT JOIN active_buyout ab    ON ab.candidate_id = c.candidate_id
            LEFT JOIN resume r            ON r.candidate_id = c.candidate_id
                                         AND r.about IS NOT NULL
            LEFT JOIN LATERAL (
              SELECT TRUE AS is_blacklisted
              FROM blacklist b
              WHERE b.candidate_id = c.candidate_id
              LIMIT 1
            ) bl ON TRUE
            ORDER BY c.candidate_id DESC;
        """)

        rows = cur.fetchall()

        updated = _bulk_update_candidate_blacklist(
            cur,
            [row.get('candidate_id') for row in rows if row.get('is_blacklisted')],
            True
        )
        if updated:
            conn.commit()

        cur.close(); conn.close()
        return jsonify(rows)
    except Exception as e:
        import traceback; print(traceback.format_exc())
        return jsonify({"error": str(e)}), 500

@bp.route('/candidates/<int:candidate_id>/resignations', methods=['GET'])
def list_resignations(candidate_id):
    try:
        prefix = f"resignations/resignation-letter_{candidate_id}_"
        items = list_s3_with_prefix(prefix)
        return jsonify(items)
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/candidates/<int:candidate_id>/resignations', methods=['POST'])
def upload_resignation(candidate_id):
    f = request.files.get('file')
    if not f:
        return jsonify({"error": "Missing file"}), 400

    filename_orig = (f.filename or '')
    mime = (f.mimetype or '').lower()

    # --- Robustez Safari: valida por encabezado "%PDF-"
    try:
        head = f.stream.read(5)
        f.stream.seek(0)
    except Exception:
        head = b''

    looks_like_pdf = head.startswith(b'%PDF-')
    has_pdf_ext    = filename_orig.lower().endswith('.pdf')
    is_pdf_mime    = (mime.startswith('application/pdf') or mime == 'application/octet-stream')

    if not (looks_like_pdf or has_pdf_ext or is_pdf_mime):
        return jsonify({"error": "Only PDF is allowed for resignation letters"}), 400

    try:
        s3_key = f"resignations/resignation-letter_{candidate_id}_{uuid.uuid4()}.pdf"
        services.s3_client.upload_fileobj(
            f, services.S3_BUCKET, s3_key,
            ExtraArgs={
                'ContentType': 'application/pdf',
                # 👇 ayuda a que el navegador lo abra inline:
                'ContentDisposition': 'inline; filename="resignation-letter.pdf"'
            }
        )
        prefix = f"resignations/resignation-letter_{candidate_id}_"
        items = list_s3_with_prefix(prefix)  # asegúrate que devuelva name,url,key
        return jsonify({"message": "Resignation letter uploaded", "items": items})
    except Exception as e:
        return jsonify({"error": str(e)}), 500

@bp.route('/candidates/<int:candidate_id>/resignations', methods=['DELETE'])
def delete_resignation(candidate_id):
    data = request.get_json(silent=True) or {}
    key = data.get("key")
    if not key or not key.startswith(f"resignations/resignation-letter_{candidate_id}_"):
        return jsonify({"error": "Missing or invalid key"}), 400
    try:
        services.s3_client.delete_object(Bucket=services.S3_BUCKET, Key=key)
        # devolver lista actualizada
        prefix = f"resignations/resignation-letter_{candidate_id}_"
        items = list_s3_with_prefix(prefix)
        return jsonify({"message": "Resignation letter deleted", "items": items})
    except Exception as e:
        return jsonify({"error": str(e)}), 500

def _normalize_equipos(val):
    if val is None:
        return None
    if isinstance(val, list):
        return json.dumps([str(x).strip() for x in val if str(x).strip()])
    s = str(val).strip()
    if not s:
        return None
    try:
        loaded = json.loads(s)
        if isinstance(loaded, list):
            return json.dumps([str(x).strip() for x in loaded if str(x).strip()])
    except Exception:
        pass
    parts = [p.strip() for p in s.split(',') if p.strip()]
    return json.dumps(parts) if parts else None


@bp.route('/equipments', methods=['GET', 'POST'])
def equipments_route():
    try:
        if request.method == 'GET':
            conn = get_connection()
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cur.execute("""
                SELECT
                    equipment_id,
                    candidate_id,
                    account_id,
                    TO_CHAR(pedido, 'YYYY-MM-DD')          AS pedido,
                    proveedor,
                    TO_CHAR(entrega, 'YYYY-MM-DD')         AS entrega,
                    TO_CHAR(retiro, 'YYYY-MM-DD')          AS retiro,
                    TO_CHAR(almacenamiento, 'YYYY-MM-DD')  AS almacenamiento,
                    estado,
                    pais,
                    costo,
                    equipos
                FROM equipments
                ORDER BY pedido DESC NULLS LAST, entrega DESC NULLS LAST, equipment_id DESC
            """)
            rows = cur.fetchall()
            cur.close(); conn.close()
            return jsonify(rows)

        # POST
        data = request.get_json() or {}

        def _none_if_empty(v):
            if v is None: return None
            if isinstance(v, str) and v.strip() == '': return None
            return v

        candidate_id    = data.get('candidate_id')
        account_id      = data.get('account_id')
        proveedor       = _none_if_empty(data.get('proveedor'))         # 'quipteams' | 'bord'
        estado          = _none_if_empty(data.get('estado'))            # 'nueva' | 'vieja' | 'stockeada'
        pedido          = _none_if_empty(data.get('pedido'))            # 'YYYY-MM-DD' o None
        entrega         = _none_if_empty(data.get('entrega'))
        retiro          = _none_if_empty(data.get('retiro'))
        almacenamiento  = _none_if_empty(data.get('almacenamiento'))
        pais            = _none_if_empty(data.get('pais'))
        costo           = data.get('costo') if data.get('costo') not in ('', None) else None
        equipos         = _normalize_equipos(data.get('equipos'))

        missing = []
        if not candidate_id: missing.append('candidate_id')
        if not account_id:   missing.append('account_id')
        if not proveedor:    missing.append('proveedor')
        if not estado:       missing.append('estado')
        if missing:
            return jsonify({'error': f"Missing required fields: {', '.join(missing)}"}), 400

        conn = get_connection()
        cur = conn.cursor(cursor_factory=RealDictCursor)
        cur.execute("""
            INSERT INTO equipments (
                candidate_id, account_id, pedido, proveedor, entrega, retiro,
                almacenamiento, estado, pais, costo, equipos
            )
            VALUES (%s, %s, %s::date, %s, %s::date, %s::date,
                    %s::date, %s, %s, %s, %s)
            RETURNING
                equipment_id,
                candidate_id,
                account_id,
                TO_CHAR(pedido, 'YYYY-MM-DD')          AS pedido,
                proveedor,
                TO_CHAR(entrega, 'YYYY-MM-DD')         AS entrega,
                TO_CHAR(retiro, 'YYYY-MM-DD')          AS retiro,
                TO_CHAR(almacenamiento, 'YYYY-MM-DD')  AS almacenamiento,
                estado,
                pais,
                costo,
                equipos
        """, (
            int(candidate_id), int(account_id), pedido, proveedor, entrega, retiro,
            almacenamiento, estado, pais, costo, equipos
        ))
        created = cur.fetchone()
        conn.commit()
        cur.close(); conn.close()
        return jsonify(created), 201

    except Exception as e:
        import traceback; print(traceback.format_exc())
        return jsonify({'error': str(e)}), 500

@bp.route('/equipments/<int:equipment_id>', methods=['GET', 'PATCH', 'DELETE'])
def equipment_item(equipment_id):
    try:
        if request.method == 'GET':
            conn = get_connection()
            cur = conn.cursor(cursor_factory=RealDictCursor)
            cur.execute("""
                SELECT
                    equipment_id,
                    candidate_id,
                    account_id,
                    TO_CHAR(pedido, 'YYYY-MM-DD')          AS pedido,
                    proveedor,
                    TO_CHAR(entrega, 'YYYY-MM-DD')         AS entrega,
                    TO_CHAR(retiro, 'YYYY-MM-DD')          AS retiro,
                    TO_CHAR(almacenamiento, 'YYYY-MM-DD')  AS almacenamiento,
                    estado,
                    pais,
                    costo,
                    equipos
                FROM equipments
                WHERE equipment_id = %s
            """, (equipment_id,))
            row = cur.fetchone()
            cur.close(); conn.close()
            if not row:
                return jsonify({"error": "Not found"}), 404
            return jsonify(row)

        if request.method == 'DELETE':
            conn = get_connection()
            cur = conn.cursor()
            cur.execute("DELETE FROM equipments WHERE equipment_id = %s", (equipment_id,))
            deleted = cur.rowcount
            conn.commit()
            cur.close(); conn.close()
            if deleted == 0:
                return jsonify({"error":"Not found"}), 404
            return jsonify({"success": True})

        # PATCH
        data = request.get_json(silent=True) or {}

        mapping = {
            'pedido': 'pedido',
            'entrega': 'entrega',
            'retiro': 'retiro',
            'almacenamiento': 'almacenamiento',
            'estado': 'estado',
            'pais': 'pais',
            'costo': 'costo',
            'equipos': 'equipos'
        }

        set_cols, set_vals = [], []
        for k, col in mapping.items():
            if k in data:
                if k in ('pedido','entrega','retiro','almacenamiento'):
                    set_cols.append(f"{col} = %s::date")
                    set_vals.append(data[k])
                elif k == 'equipos':
                    set_cols.append(f"{col} = %s")
                    set_vals.append(_normalize_equipos(data[k]))
                else:
                    set_cols.append(f"{col} = %s")
                    set_vals.append(data[k])

        if not set_cols:
            return jsonify({"error": "No valid fields provided"}), 400

        conn = get_connection()
        cur = conn.cursor(cursor_factory=RealDictCursor)
        set_vals.append(equipment_id)
        cur.execute(f"""
            UPDATE equipments
            SET {', '.join(set_cols)}
            WHERE equipment_id = %s
        """, set_vals)
        if cur.rowcount == 0:
            cur.close(); conn.close()
            return jsonify({"error":"Not found"}), 404

        # ⬇️  SIN recursión: devolvemos la fila actualizada ya formateada
        cur.execute("""
            SELECT
                equipment_id,
                candidate_id,
                account_id,
                TO_CHAR(pedido, 'YYYY-MM-DD')          AS pedido,
                proveedor,
                TO_CHAR(entrega, 'YYYY-MM-DD')         AS entrega,
                TO_CHAR(retiro, 'YYYY-MM-DD')          AS retiro,
                TO_CHAR(almacenamiento, 'YYYY-MM-DD')  AS almacenamiento,
                estado,
                pais,
                costo,
                equipos
            FROM equipments
            WHERE equipment_id = %s
        """, (equipment_id,))
        updated = cur.fetchone()
        conn.commit()
        cur.close(); conn.close()
        return jsonify(updated)

    except Exception as e:
        import traceback; print(traceback.format_exc())
        return jsonify({'error': str(e)}), 500

@bp.route('/hire_opportunity', methods=['GET'])
def list_hire_opportunity():
    """
    Uso principal: /hire_opportunity?candidate_id=123
    Devuelve todas las filas de hire_opportunity para ese candidato.
    El front elegirá la fila con end_date NULL como 'activa'.
    """
    try:
        candidate_id = request.args.get('candidate_id', type=int)
        conn = get_connection()
        cur = conn.cursor(cursor_factory=RealDictCursor)

        if candidate_id:
            cur.execute("""
                SELECT candidate_id, opportunity_id, account_id, start_date, end_date, status
                FROM hire_opportunity
                WHERE candidate_id = %s
                ORDER BY (end_date IS NULL) DESC,
                         start_date DESC NULLS LAST
            """, (candidate_id,))
        else:
            # opcional: listado acotado si no pasan candidate_id
            cur.execute("""
                SELECT candidate_id, opportunity_id, account_id, start_date, end_date, status
                FROM hire_opportunity
                ORDER BY candidate_id DESC
                LIMIT 200
            """)

        rows = cur.fetchall()
        cur.close(); conn.close()
        return jsonify(rows)
    except Exception as e:
        return jsonify({'error': str(e)}), 500

@bp.route('/search/candidates-in-hire', methods=['GET'])
def search_candidates_in_hire():
    """
    Devuelve: [{candidate_id, name, account_id, account_name}]
    - Solo candidatos presentes en hire_opportunity
    - account_id: la fila activa (end_date NULL) o, si no hay activa, la más reciente por start_date
    """
    try:
        q = (request.args.get('q') or '').strip()
        if len(q) < 2:
            return jsonify([])

        conn = get_connection()
        cur = conn.cursor(cursor_factory=RealDictCursor)
        cur.execute("""
            WITH ranked AS (
              SELECT
                c.candidate_id,
                c.name,
                h.account_id,
                h.start_date,
                h.end_date,
                ROW_NUMBER() OVER (
                  PARTITION BY c.candidate_id
                  ORDER BY (h.end_date IS NULL) DESC,
                           h.start_date DESC NULLS LAST
                ) AS rn
              FROM candidates c
              JOIN hire_opportunity h
                ON h.candidate_id = c.candidate_id
              WHERE c.name ILIKE %s
            )
            SELECT
              r.candidate_id,
              r.name,
              r.account_id,
              a.client_name AS account_name
            FROM ranked r
            LEFT JOIN account a ON a.account_id = r.account_id
            WHERE r.rn = 1
            ORDER BY LOWER(r.name) ASC
            LIMIT 20;
        """, (f"%{q}%",))
        items = cur.fetchall()
        cur.close(); conn.close()
        return jsonify(items)
    except Exception as e:
        import traceback; print(traceback.format_exc())
        return jsonify({'error': str(e)}), 500

@bp.route('/candidates/search')
def candidates_search_alias():
    """
    Alias compatible con el fallback del front:
    /candidates/search?q=ana -> devuelve [{candidate_id, name}]
    """
    try:
        q = (request.args.get('q') or '').strip()
        if len(q) < 2:
            return jsonify([])

        conn = get_connection()
        cur = conn.cursor()
        params = [f"%{q}%", f"%{q}%"]
        linkedin_norm_clause = ""
        linkedin_norm_value = _normalize_linkedin(q)
        if linkedin_norm_value:
            linkedin_norm_clause = f" OR {_linkedin_normalize_sql('linkedin')} = %s"
            params.append(linkedin_norm_value)
        cur.execute(f"""
            SELECT candidate_id, name, email, linkedin, country
            FROM candidates
            WHERE name ILIKE %s OR linkedin ILIKE %s{linkedin_norm_clause}
            ORDER BY LOWER(name) ASC
            LIMIT 15
        """, params)
        rows = cur.fetchall()
        cur.close(); conn.close()
        return jsonify([
            {
                "candidate_id": r[0],
                "name": r[1],
                "email": r[2],
                "linkedin": r[3],
                "country": r[4]
            }
            for r in rows
        ])
    except Exception as e:
        return jsonify([]), 200

@bp.route('/resumes/<int:candidate_id>', methods=['GET', 'PATCH', 'OPTIONS'])
def resumes(candidate_id):
    if request.method == 'OPTIONS':
        return ('', 204)

    if request.method == 'GET':
        try:
            conn = get_connection()
            cursor = conn.cursor()
            cursor.execute("""
                SELECT 
                    about, 
                    work_experience, 
                    education, 
                    tools, 
                    languages,
                    video_link,
                    stars,
                    comments_stars,
                    extract_cv_pdf,
                    cv_pdf_s3
                FROM resume
                WHERE candidate_id = %s
            """, (candidate_id,))
            row = cursor.fetchone()

            if not row:
                return jsonify({
                    "about": "",
                    "work_experience": "[]",
                    "education": "[]",
                    "tools": "[]",
                    "languages": "[]",
                    "video_link": "",
                    "stars": 0,
                    "comments_stars": "",
                    "extract_cv_pdf": "",
                    "cv_pdf_s3": ""
                })

            colnames = [desc[0] for desc in cursor.description]
            resume = dict(zip(colnames, row))
            cursor.close(); conn.close()
            return jsonify(resume)
        except Exception as e:
            return jsonify({"error": str(e)}), 500

    # ---------- PATCH ----------
    try:
        logging.info("📥 PATCH /resumes/%s", candidate_id)
        data = request.get_json(silent=True) or {}
        # El CV público (resume-readonly) deja acá la calificación del cliente, sin login.
        # Eso, y sólo eso, sigue abierto: editar el contenido del CV exige un usuario
        # activo del hub (X-User-Email), o cualquiera con un link podía reescribir el CV
        # de cualquier candidato cambiando el id.
        if not set(data) <= PUBLIC_RATING_FIELDS:
            denied = _require_active_user()
            if denied is not None:
                return denied
        allow_clear = (request.args.get('allow_clear', 'false').lower() == 'true')
        rating_payload = any(field in data for field in ("stars", "comments_stars"))

        def _is_blank(v):
            if v is None: return True
            if isinstance(v, str):
                s = v.strip()
                if s in ("", "[]", "{}"): 
                    return True
                try:
                    j = json.loads(s)
                    return j == [] or j == {}
                except Exception:
                    return False
            if isinstance(v, (list, dict)):
                return len(v) == 0
            return False

        # normaliza 'education' para asegurar 'country'
        if 'education' in data:
            try:
                edu = json.loads(data['education']) if isinstance(data['education'], str) else data['education']
                if isinstance(edu, list):
                    for item in edu:
                        if isinstance(item, dict) and 'country' not in item:
                            item['country'] = ''
                data['education'] = edu
            except Exception:
                pass

        allowed_fields = ['about','work_experience','education','tools','languages','video_link','stars','comments_stars']

        conn = get_connection()
        cursor = conn.cursor()

        cursor.execute("SELECT 1 FROM resume WHERE candidate_id = %s", (candidate_id,))
        if not cursor.fetchone():
            cursor.execute("INSERT INTO resume (candidate_id) VALUES (%s)", (candidate_id,))
            conn.commit()

        previous_stars = 0
        previous_comments = ""
        if rating_payload:
            cursor.execute("SELECT stars, comments_stars FROM resume WHERE candidate_id = %s", (candidate_id,))
            row = cursor.fetchone()
            if row:
                previous_stars = row[0] or 0
                previous_comments = row[1] or ""

        updates, values = [], []
        for field in allowed_fields:
            if field in data:
                val = data[field]
                if not allow_clear and _is_blank(val):
                    continue
                if isinstance(val, (dict, list)):
                    val = json.dumps(val)
                updates.append(f"{field} = %s")
                values.append(val)

        if not updates:
            cursor.close(); conn.close()
            return jsonify({'success': True, 'skipped': True})

        values.append(candidate_id)
        cursor.execute(f"""
            UPDATE resume
            SET {', '.join(updates)}
            WHERE candidate_id = %s
        """, values)
        conn.commit()

        if rating_payload:
            new_stars = previous_stars
            new_comments = previous_comments
            if "stars" in data:
                try:
                    new_stars = int(data.get("stars") or 0)
                except (TypeError, ValueError):
                    new_stars = 0
            if "comments_stars" in data:
                new_comments = data.get("comments_stars") or ""

            changed = (new_stars != previous_stars) or (new_comments.strip() != (previous_comments or "").strip())
            meaningful = (new_stars > 0) or bool((new_comments or "").strip())
            if changed and meaningful:
                ctx = _fetch_rating_email_context(candidate_id, cursor)
                if ctx and ctx.get("sales_lead_email"):
                    subject = f"New candidate rating — {ctx['candidate_name']} ({ctx['client_name']})"
                    html_body = _rating_email_html(
                        ctx["candidate_name"],
                        ctx["client_name"],
                        new_stars,
                        new_comments
                    )
                    _send_rating_email(ctx["sales_lead_email"], subject, html_body)

        cursor.close(); conn.close()
        return jsonify({'success': True}), 200

    except Exception as e:
        logging.exception("❌ Error en PATCH /resumes")
        return jsonify({'error': str(e)}), 500


@bp.route('/api/blacklist/status', methods=['GET'])
def get_blacklist_status():
    candidate_id = request.args.get('candidate_id', type=int)
    if not candidate_id:
        return jsonify({'error': 'candidate_id is required'}), 400

    conn = get_connection()
    cursor = conn.cursor(cursor_factory=RealDictCursor)
    try:
        cursor.execute(
            "SELECT candidate_id, linkedin FROM candidates WHERE candidate_id = %s",
            (candidate_id,)
        )
        candidate = cursor.fetchone()
        if not candidate:
            return jsonify({'error': 'Candidate not found'}), 404

        existing, _ = _find_blacklist_match(
            cursor,
            candidate_id=candidate['candidate_id'],
            linkedin_value=candidate.get('linkedin'),
            fallback_to_candidate_id=True
        )
        payload = {
            'is_blacklisted': bool(existing),
            'blacklist_id': existing['blacklist_id'] if existing else None
        }
        return jsonify(payload)
    except Exception as exc:
        logging.exception("❌ Failed to fetch blacklist status for candidate %s", candidate_id)
        return jsonify({'error': str(exc)}), 500
    finally:
        cursor.close()
        conn.close()


@bp.route('/api/blacklist', methods=['POST'])
def create_blacklist_entry():
    global _BLACKLIST_COLUMN_CACHE
    data = request.get_json(silent=True) or {}
    candidate_id = data.get('candidate_id')
    try:
        candidate_id = int(candidate_id)
    except (TypeError, ValueError):
        return jsonify({'error': 'candidate_id is required'}), 400

    conn = get_connection()
    cursor = conn.cursor(cursor_factory=RealDictCursor)
    try:
        cursor.execute("SELECT * FROM candidates WHERE candidate_id = %s", (candidate_id,))
        candidate = cursor.fetchone()
        if not candidate:
            return jsonify({'error': 'Candidate not found'}), 404

        existing, linkedin_norm = _find_blacklist_match(
            cursor,
            candidate_id=candidate_id,
            linkedin_value=candidate.get('linkedin'),
            fallback_to_candidate_id=True
        )
        if existing:
            return jsonify(existing), 200

        blacklist_columns = _get_blacklist_columns(conn)
        if 'blacklist_id' not in blacklist_columns:
            _BLACKLIST_COLUMN_CACHE = None
            blacklist_columns = _get_blacklist_columns(conn)

        next_blacklist_id = None
        if 'blacklist_id' in blacklist_columns:
            try:
                cursor.execute("SELECT COALESCE(MAX(blacklist_id), 0) + 1 AS next_id FROM blacklist")
                row = cursor.fetchone() or {}
                next_blacklist_id = row.get('next_id') or 1
            except Exception as seq_err:
                logging.warning("⚠️ Unable to compute next blacklist_id: %s", seq_err)
                next_blacklist_id = None
        else:
            logging.warning("⚠️ blacklist table is missing blacklist_id column metadata; skipping manual id assignment.")

        insert_columns, values = _build_blacklist_insert_payload(
            conn,
            candidate,
            linkedin_norm,
            blacklist_id_override=next_blacklist_id,
            columns=blacklist_columns
        )
        if not insert_columns:
            return jsonify({'error': 'Blacklist table has no columns to insert'}), 500

        placeholders = ', '.join(['%s'] * len(insert_columns))
        cursor.execute(
            f"INSERT INTO blacklist ({', '.join(insert_columns)}) VALUES ({placeholders}) RETURNING *",
            values
        )
        created_row = cursor.fetchone()
        _bulk_update_candidate_blacklist(cursor, [candidate_id], True)
        conn.commit()
        return jsonify(created_row), 201
    except Exception as exc:
        conn.rollback()
        logging.exception("❌ Failed to add candidate %s to blacklist", candidate_id)
        return jsonify({'error': str(exc)}), 500
    finally:
        cursor.close()
        conn.close()


@bp.route('/api/blacklist/<int:blacklist_id>', methods=['DELETE'])
def delete_blacklist_entry(blacklist_id):
    editor_email = (request.headers.get('X-User-Email') or '').strip().lower()
    if editor_email not in BLACKLIST_REMOVERS:
        return jsonify({
            'error': 'Only Agostina, Agustin or Lara can remove a candidate from the blacklist.'
        }), 403
    conn = get_connection()
    cursor = conn.cursor(cursor_factory=RealDictCursor)
    try:
        cursor.execute(
            "DELETE FROM blacklist WHERE blacklist_id = %s RETURNING blacklist_id, candidate_id",
            (blacklist_id,)
        )
        deleted = cursor.fetchone()
        if not deleted:
            conn.rollback()
            return jsonify({'error': 'Blacklist entry not found'}), 404

        candidate_id = deleted.get('candidate_id')
        if candidate_id is not None:
            cursor.execute(
                "SELECT 1 FROM blacklist WHERE candidate_id = %s LIMIT 1",
                (candidate_id,)
            )
            still_blacklisted = cursor.fetchone()
            if not still_blacklisted:
                _bulk_update_candidate_blacklist(cursor, [candidate_id], False)

        conn.commit()
        return jsonify({'status': 'deleted', 'blacklist_id': deleted['blacklist_id']})
    except Exception as exc:
        conn.rollback()
        logging.exception("❌ Failed to delete blacklist entry %s", blacklist_id)
        return jsonify({'error': str(exc)}), 500
    finally:
        cursor.close()
        conn.close()


# --- LinkedIn pegado a mano ---------------------------------------------------------
# El LinkedIn que tiene Coresignal es una COPIA que ellos refrescan cuando quieren: la de
# la review 196 era de oct-2025 y tenía un trabajo que el candidato ya había borrado. El
# CV Review lo compara contra el CV, así que una copia vieja acusa omisiones que no son.
# La recruiter pega la sección Experiencia del LinkedIn de hoy y queda fechada: el CV
# Review usa la más nueva de las dos (cv_review_ai.linkedin_input). También la usa el
# generador de CV, que ya prefería linkedin_scrapper sobre coresignal_scrapper.
#
# La fecha va en una columna aparte y NO en el PATCH genérico: el modal de React también
# escribe linkedin_scrapper y ése no es necesariamente el LinkedIn de hoy.
_LINKEDIN_PASTE_COLUMN_READY = False


def ensure_linkedin_paste_column(cursor):
    """Crea candidates.linkedin_scrapper_at si falta. Mira el catálogo primero para no
    pedir un lock sobre candidates en cada request."""
    global _LINKEDIN_PASTE_COLUMN_READY
    if _LINKEDIN_PASTE_COLUMN_READY:
        return
    cursor.execute("""
        SELECT 1 FROM information_schema.columns
         WHERE table_name = 'candidates' AND column_name = 'linkedin_scrapper_at'
    """)
    if not cursor.fetchone():
        # Columna nullable sin default: es sólo metadata, pero el ALTER pide un lock
        # exclusivo. Con lock_timeout no se queda en la cola bloqueando a todos si hay una
        # query larga sobre candidates; falla, y el próximo request reintenta.
        cursor.execute("SET LOCAL lock_timeout = '3s'")
        cursor.execute("ALTER TABLE candidates ADD COLUMN IF NOT EXISTS linkedin_scrapper_at TIMESTAMPTZ")
    _LINKEDIN_PASTE_COLUMN_READY = True


def _linkedin_source_state(cursor, candidate_id):
    from utils.coresignal_profile import load_profile, profile_as_of
    from utils.cv_review_ai import LINKEDIN_STALE_DAYS
    cursor.execute("""
        SELECT COALESCE(linkedin_scrapper, '') AS pasted,
               linkedin_scrapper_at, COALESCE(coresignal_scrapper, '') AS cs
          FROM candidates WHERE candidate_id = %s
    """, (candidate_id,))
    row = cursor.fetchone()
    if not row:
        return None
    profile = load_profile(row["cs"])
    cs_as_of = profile_as_of(profile) if profile else None
    pasted_at = row["linkedin_scrapper_at"]
    return {
        "pasted_text": row["pasted"] if pasted_at else "",
        "pasted_at": pasted_at.isoformat() if pasted_at else None,
        "coresignal_as_of": cs_as_of.isoformat() if cs_as_of else None,
        "stale_days": LINKEDIN_STALE_DAYS,
    }


@bp.route('/candidates/linkedin_status', methods=['GET'])
def candidates_linkedin_status():
    """El mismo estado que GET .../linkedin_paste, para N candidatos en un request. Lo usa
    el envío por batch a Sales Review para pedir el LinkedIn de los que lo tienen viejo.

    ?ids=1,2,3 → {"stale_days": 90, "candidates": {"1": {...}, ...}}. No devuelve el texto
    pegado (sólo si hay y su fecha): con 10 candidatos serían cientos de KB para nada.
    """
    from utils.coresignal_profile import load_profile, profile_as_of
    from utils.cv_review_ai import LINKEDIN_STALE_DAYS
    ids = []
    for raw in (request.args.get('ids') or '').split(','):
        raw = raw.strip()
        if raw.isdigit():
            ids.append(int(raw))
    ids = ids[:100]
    if not ids:
        return jsonify({'stale_days': LINKEDIN_STALE_DAYS, 'candidates': {}})
    conn = get_connection()
    cursor = conn.cursor(cursor_factory=RealDictCursor)
    try:
        cursor.execute("""
            SELECT candidate_id, name, linkedin,
                   to_jsonb(c) ->> 'linkedin_scrapper_at' AS pasted_at,
                   COALESCE(coresignal_scrapper, '') AS cs
              FROM candidates c WHERE candidate_id = ANY(%s)
        """, (ids,))
        out = {}
        for row in cursor.fetchall():
            profile = load_profile(row['cs'])
            cs_as_of = profile_as_of(profile) if profile else None
            out[str(row['candidate_id'])] = {
                'name': row['name'],
                # El link que ya está cargado: el popup lo muestra para no buscarlo a mano.
                'linkedin_url': (row['linkedin'] or '').strip() or None,
                'pasted_at': row['pasted_at'],
                'coresignal_as_of': cs_as_of.isoformat() if cs_as_of else None,
            }
        return jsonify({'stale_days': LINKEDIN_STALE_DAYS, 'candidates': out})
    except Exception as exc:
        logging.exception("linkedin_status failed")
        return jsonify({'error': str(exc)}), 500
    finally:
        cursor.close()
        conn.close()


@bp.route('/candidates/<int:candidate_id>/linkedin_paste', methods=['GET', 'PUT', 'OPTIONS'])
def candidate_linkedin_paste(candidate_id):
    if request.method == 'OPTIONS':
        return ('', 204)
    conn = get_connection()
    cursor = conn.cursor(cursor_factory=RealDictCursor)
    try:
        ensure_linkedin_paste_column(cursor)
        if request.method == 'PUT':
            text = str((request.get_json(silent=True) or {}).get('text') or '').strip()
            # Lo primero que hace todo el mundo es pegar el link (pasó el mismo día que se
            # lanzó). Un link no sirve: no podemos leer LinkedIn, por eso existe este campo.
            if re.fullmatch(r'(https?://)?(www\.)?[\w.-]*linkedin\.com/\S*', text, re.I):
                return jsonify({'error': "That's the link — we need the text. Open the profile, "
                                         "select the whole Experience section with the mouse, "
                                         "copy it and paste it here (LinkedIn doesn't let us "
                                         "read the profile from the link)."}), 400
            if text and len(text) < 200:
                return jsonify({'error': 'Paste the whole Experience section of the profile '
                                         '(it looks too short to be one).'}), 400
            cursor.execute("""
                UPDATE candidates
                   SET linkedin_scrapper = %s,
                       linkedin_scrapper_at = CASE WHEN %s = '' THEN NULL ELSE NOW() END
                 WHERE candidate_id = %s
            """, (text or None, text, candidate_id))
            if cursor.rowcount == 0:
                conn.rollback()
                return jsonify({'error': 'Candidate not found'}), 404
        state = _linkedin_source_state(cursor, candidate_id)
        conn.commit()
        if state is None:
            return jsonify({'error': 'Candidate not found'}), 404
        return jsonify(state)
    except Exception as exc:
        conn.rollback()
        logging.exception("linkedin_paste failed for candidate %s", candidate_id)
        return jsonify({'error': str(exc)}), 500
    finally:
        cursor.close()
        conn.close()


# ── Checklist del CV (pestaña Resume de candidate-details) ───────────────────────
# Lo que todo CV tiene que llevar antes de mandarlo. Lo marca la recruiter a mano; el
# envío a Sales Review (de a uno y por batch) avisa si falta algo pero no frena.
# Tabla aparte y no columnas en candidates: CREATE TABLE no pide lock sobre candidates.
# Si sumás una clave, sumala también en candidate-details.html y opportunity-detail.js.
CV_CHECKLIST_KEYS = ("job_hopping", "linkedin_match", "tools_in_experience", "recorder_link", "dates_ok", "clip_name")
_CV_CHECKLIST_READY = False


def ensure_cv_checklist_table(cursor):
    global _CV_CHECKLIST_READY
    if _CV_CHECKLIST_READY:
        return
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS candidate_cv_checklist (
            candidate_id INTEGER PRIMARY KEY,
            items        JSONB NOT NULL DEFAULT '{}'::jsonb,
            updated_by   TEXT,
            updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    """)
    _CV_CHECKLIST_READY = True


def reset_cv_checklist(candidate_id):
    """Vuelve el checklist a 0/6. La llama decide_cv_review() al pedir cambios: el CV se va a
    corregir y hay que repasarlo entero otra vez.

    Nunca levanta: es un efecto secundario de una decisión que ya se guardó.
    """
    conn = cursor = None
    try:
        conn = get_connection()
        cursor = conn.cursor()
        ensure_cv_checklist_table(cursor)
        cursor.execute(
            "DELETE FROM candidate_cv_checklist WHERE candidate_id = %s", (candidate_id,)
        )
        conn.commit()
    except Exception:
        logging.exception("cv_checklist reset failed for candidate %s", candidate_id)
        if conn is not None:
            try:
                conn.rollback()
            except Exception:
                pass
    finally:
        if cursor is not None:
            cursor.close()
        if conn is not None:
            conn.close()


def _cv_checklist_items(raw):
    raw = raw if isinstance(raw, dict) else {}
    return {k: raw.get(k) is True for k in CV_CHECKLIST_KEYS}


@bp.route('/candidates/cv_checklist', methods=['GET'])
def candidates_cv_checklist_bulk():
    """?ids=1,2,3 → {"keys": [...], "candidates": {"1": {"items": {...}}, ...}}. Lo usa el
    envío por batch; un candidato sin fila vuelve con todo en false."""
    ids = []
    for raw in (request.args.get('ids') or '').split(','):
        raw = raw.strip()
        if raw.isdigit():
            ids.append(int(raw))
    ids = ids[:100]
    conn = get_connection()
    cursor = conn.cursor(cursor_factory=RealDictCursor)
    try:
        ensure_cv_checklist_table(cursor)
        found = {}
        if ids:
            cursor.execute(
                "SELECT candidate_id, items FROM candidate_cv_checklist WHERE candidate_id = ANY(%s)",
                (ids,),
            )
            found = {r['candidate_id']: r['items'] for r in cursor.fetchall()}
        conn.commit()
        out = {str(i): {'items': _cv_checklist_items(found.get(i))} for i in ids}
        return jsonify({'keys': list(CV_CHECKLIST_KEYS), 'candidates': out})
    except Exception as exc:
        conn.rollback()
        logging.exception("cv_checklist bulk failed")
        return jsonify({'error': str(exc)}), 500
    finally:
        cursor.close()
        conn.close()


@bp.route('/candidates/<int:candidate_id>/cv_checklist', methods=['GET', 'PATCH', 'OPTIONS'])
def candidate_cv_checklist(candidate_id):
    if request.method == 'OPTIONS':
        return ('', 204)
    conn = get_connection()
    cursor = conn.cursor(cursor_factory=RealDictCursor)
    try:
        ensure_cv_checklist_table(cursor)
        if request.method == 'PATCH':
            data = request.get_json(silent=True) or {}
            updated_by = str(data.pop('updated_by', '') or '').strip() or None
            changes = {}
            for key, val in data.items():
                if key not in CV_CHECKLIST_KEYS:
                    return jsonify({'error': f'Unknown checklist item: {key}'}), 400
                changes[key] = to_bool(val)
            if not changes:
                return jsonify({'error': 'No checklist items provided'}), 400
            cursor.execute("""
                INSERT INTO candidate_cv_checklist (candidate_id, items, updated_by, updated_at)
                VALUES (%s, %s::jsonb, %s, NOW())
                ON CONFLICT (candidate_id) DO UPDATE
                   SET items = candidate_cv_checklist.items || EXCLUDED.items,
                       updated_by = EXCLUDED.updated_by,
                       updated_at = NOW()
            """, (candidate_id, json.dumps(changes), updated_by))
        cursor.execute(
            "SELECT items, updated_by, updated_at FROM candidate_cv_checklist WHERE candidate_id = %s",
            (candidate_id,),
        )
        row = cursor.fetchone() or {}
        conn.commit()
        updated_at = row.get('updated_at')
        return jsonify({
            'keys': list(CV_CHECKLIST_KEYS),
            'items': _cv_checklist_items(row.get('items')),
            'updated_by': row.get('updated_by'),
            'updated_at': updated_at.isoformat() if updated_at else None,
        })
    except Exception as exc:
        conn.rollback()
        logging.exception("cv_checklist failed for candidate %s", candidate_id)
        return jsonify({'error': str(exc)}), 500
    finally:
        cursor.close()
        conn.close()


__all__ = ['bp']
