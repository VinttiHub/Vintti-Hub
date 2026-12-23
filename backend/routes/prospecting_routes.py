"""Prospecting — el CRM de los BDRs. Ver backend/prospecting/__init__.py.

Tres tipos de caller:
  * La página `docs/prospecting.html` — gate por `X-User-Email`: rol BDR en
    `users.role` o la owner (ADMIN_EMAILS). El panel de pruebas es sólo admin.
  * Clay — `POST /prospecting/clay/webhook` con `X-Clay-Token` (= env
    CLAY_WEBHOOK_TOKEN). Token propio a propósito: es un tercero, y rotarlo no
    tiene que romper los crons que usan DASHBOARD_AUDIT_TOKEN.
  * Zapier (Calendly) — `POST /prospecting/zapier/calendly` con `X-Zapier-Token`
    (= env ZAPIER_WEBHOOK_TOKEN). Ver backend/prospecting/inbound.py.
  * El cron diario de workflows — `X-Audit-Token` (= DASHBOARD_AUDIT_TOKEN), igual
    que el resto de los crons del repo.
"""
from __future__ import annotations

import json
import os
from datetime import date, datetime, timedelta, timezone

from flask import Blueprint, jsonify, request
from psycopg2.extras import RealDictCursor

from db import get_connection
from prospecting import store
from prospecting import engine
from prospecting import company_merge
from prospecting import inbound
from prospecting import folders as wf_folders
from prospecting import workflows as wf_store
from prospecting import views as views_store
from prospecting import properties as props_store
from prospecting.rules import validate_conditions
from prospecting.constants import (ADMIN_EMAILS, EDITABLE_FIELDS, EXTRA_ACCESS_EMAILS, OWNER_MANAGERS,
                                   PROPERTY_EDITORS, WORKFLOW_EDITORS)
from prospecting.rules import InvalidWorkflow

bp = Blueprint("prospecting", __name__, url_prefix="/prospecting")


def _current_email() -> str:
    return (request.headers.get("X-User-Email") or "").strip().lower()


def _is_admin(email: str) -> bool:
    return email in ADMIN_EMAILS


def _is_wf_editor(email: str) -> bool:
    return email in WORKFLOW_EDITORS


def _can_configure(email: str) -> bool:
    # Sección «Configuración» de la página (BDR IDs de Clay + Test panel):
    # la owner y las editoras de workflows (mia, manuela), 2026-11-03.
    return _is_admin(email) or _is_wf_editor(email)


def _is_staff(email: str) -> bool:
    # Negocios y Workflows: la owner, las editoras de workflows y EXTRA_ACCESS_EMAILS
    # (mariano, justo, ana, agustin). Los BDRs no (2026-11-09, pedido de la owner).
    return _is_admin(email) or _is_wf_editor(email) or email in EXTRA_ACCESS_EMAILS


def _can_edit_properties(email: str) -> bool:
    # Configuración → Propiedades (2026-11-25): los mismos que manejan el owner.
    return _is_admin(email) or email in PROPERTY_EDITORS


def _sees_dummies(email: str) -> bool:
    # Quien arma workflows necesita ver las dummies para probarlos.
    return _is_admin(email) or _is_wf_editor(email)


def _token_ok(env_name: str, header: str) -> bool:
    expected = os.environ.get(env_name)
    if not expected:
        return False
    given = request.headers.get(header) or request.args.get("token")
    return bool(given) and given == expected


def _json_safe(obj):
    if isinstance(obj, dict):
        return {k: _json_safe(v) for k, v in obj.items()}
    if isinstance(obj, list):
        return [_json_safe(v) for v in obj]
    if hasattr(obj, "isoformat"):
        return obj.isoformat()
    return obj


class _Db:
    """Conexión + cursor con el esquema asegurado; commit al salir sin error."""

    def __enter__(self):
        self.conn = get_connection()
        self.cur = self.conn.cursor(cursor_factory=RealDictCursor)
        store.ensure_schema(self.cur)
        # Propiedades editadas desde la página: reconstruye los catálogos sólo si cambiaron.
        props_store.refresh(self.cur)
        return self.cur

    def __exit__(self, exc_type, exc, tb):
        try:
            if exc_type is None:
                self.conn.commit()
            else:
                self.conn.rollback()
        finally:
            self.conn.close()
        return False


def _gate(cur, admin_only: bool = False, settings: bool = False, staff: bool = False,
          properties: bool = False):
    email = _current_email()
    if properties:
        ok = _can_edit_properties(email)
    elif staff:
        ok = _is_staff(email)
    elif settings:
        ok = _can_configure(email)
    elif admin_only:
        ok = _is_admin(email)
    else:
        ok = store.has_access(cur, email)
    if not ok:
        return jsonify({"error": "You do not have access to Business Dev."}), 403
    return None


# --------------------------------------------------------------------------- #
# Página
# --------------------------------------------------------------------------- #
@bp.get("/me")
def me():
    email = _current_email()
    with _Db() as cur:
        return jsonify({
            "email": email,
            "has_access": store.has_access(cur, email),
            "is_admin": _is_admin(email),
            "can_edit_workflows": _is_wf_editor(email),
            "can_configure": _can_configure(email),
            "sees_dummies": _sees_dummies(email),
            "can_see_deals": _is_staff(email),
            "can_see_workflows": _is_staff(email),
            "can_delete": _is_staff(email),
            # Cambia el Prospecting Owner en cualquier status (el resto, sólo en Recycled).
            "can_manage_owner": _is_admin(email) or email in OWNER_MANAGERS,
            # Configuración → Propiedades (crear / editar / ocultar / borrar propiedades).
            "can_edit_properties": _can_edit_properties(email),
        })


@bp.get("/options")
def options():
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        data = store.options(cur)
        # Para que los historiales digan el nombre y no sólo «Workflow #14». Los BDRs no ven
        # Workflows: a ellos les sigue llegando el número.
        data["workflow_names"] = {}
        if _is_staff(_current_email()):
            cur.execute("SELECT id, name FROM prospect_workflows")
            data["workflow_names"] = {str(r["id"]): r["name"] for r in cur.fetchall()}
    return jsonify(data)


# --------------------------------------------------------------------------- #
# Configuración → Propiedades (prospecting/properties.py, 2026-11-25)
# --------------------------------------------------------------------------- #
def _props_write(fn):
    try:
        with _Db() as cur:
            denied = _gate(cur, properties=True)
            if denied:
                return denied
            out = fn(cur)
            if isinstance(out, tuple):
                return out
            out["catalog"] = props_store.editor_list(cur)
    except LookupError:
        return jsonify({"error": "not_found"}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify(_json_safe(out))


@bp.get("/properties")
def properties_list():
    with _Db() as cur:
        denied = _gate(cur, properties=True)
        if denied:
            return denied
        out = props_store.editor_list(cur)
    return jsonify(_json_safe(out))


@bp.post("/properties")
def properties_create():
    body = request.get_json(silent=True) or {}
    return _props_write(lambda cur: props_store.create(cur, body.get("object"), body, _current_email()))


@bp.patch("/properties/<obj>/<key>")
def properties_update(obj: str, key: str):
    body = request.get_json(silent=True) or {}
    if obj not in props_store.OBJECTS:
        return jsonify({"error": "not_found"}), 404

    def go(cur):
        out = props_store.update(cur, obj, key, body, _current_email())
        if "options" in body or body.get("renames"):
            out["usages"] = props_store.usages(cur, obj, key)  # para avisar: revisar sus filtros
        return out
    return _props_write(go)


@bp.delete("/properties/<obj>/<key>")
def properties_delete(obj: str, key: str):
    if obj not in props_store.OBJECTS:
        return jsonify({"error": "not_found"}), 404
    purge = request.args.get("purge") in ("1", "true")

    def go(cur):
        out = props_store.delete(cur, obj, key, _current_email(), purge=purge)
        if not out["deleted"]:
            return jsonify({"error": "in_use", "usages": out["usages"],
                            "message": "La usan workflows o vistas: sacala de ahí antes de borrarla."}), 409
        return out
    return _props_write(go)


@bp.get("/properties/<obj>/<key>/values")
def properties_values(obj: str, key: str):
    if obj not in props_store.OBJECTS:
        return jsonify({"error": "not_found"}), 404
    try:
        with _Db() as cur:
            denied = _gate(cur, properties=True)
            if denied:
                return denied
            vals = props_store.value_counts(cur, obj, key)
            used = props_store.usages(cur, obj, key)
    except LookupError:
        return jsonify({"error": "not_found"}), 404
    return jsonify(_json_safe({"values": vals, "usages": used}))


@bp.put("/properties/<obj>/order")
def properties_order(obj: str):
    if obj not in props_store.OBJECTS:
        return jsonify({"error": "not_found"}), 404
    keys = (request.get_json(silent=True) or {}).get("keys") or []

    def go(cur):
        props_store.reorder(cur, obj, keys, _current_email())
        return {"ok": True}
    return _props_write(go)


@bp.get("/companies")
def companies():
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        filters, err = _company_filters(cur, request.args.to_dict())
        if err:
            return err
        data = store.list_companies(cur, filters)
    return jsonify(_json_safe(data))


def _company_filters(cur, raw: dict):
    """Filtros de la tabla de empresas, listos para store: freno de dummies + avanzados
    validados. Los usan la lista y la edición masiva «todas las del filtro».
    Devuelve (filtros, None) o (None, respuesta de error)."""
    filters = {k: v for k, v in (raw or {}).items() if v is not None}
    filters.pop("ids", None)
    if filters.get("dummy") in ("include", "only") and not _sees_dummies(_current_email()):
        filters["dummy"] = "exclude"
    # Vista segmento: sólo los registros que se guardaron al crearla.
    if filters.get("segment"):
        filters["ids"] = views_store.segment_ids_of(cur, _current_email(), filters["segment"], "company")
    # Filtros avanzados (vistas guardadas): JSON con la forma de las condiciones
    # de un workflow. Se validan con la misma lista blanca antes de llegar al SQL.
    raw_adv = filters.pop("advanced", None)
    if raw_adv:
        try:
            adv = json.loads(raw_adv) if isinstance(raw_adv, str) else raw_adv
        except ValueError:
            return None, (jsonify({"error": "Filtros avanzados inválidos."}), 400)
        errors = validate_conditions(adv, "Filtros avanzados", wf_store._ctx(cur), required=False, obj="company")
        if errors:
            return None, (jsonify({"error": "Los filtros avanzados tienen errores.", "errors": errors}), 400)
        filters["advanced"] = adv
    return filters, None


def _contact_filters(cur, raw: dict):
    """Filtros de la pestaña Contacts, listos para store. Devuelve (filtros, None) o
    (None, respuesta de error), como _company_filters()."""
    filters = {k: v for k, v in (raw or {}).items() if v is not None}
    filters.pop("ids", None)
    if filters.get("dummy") in ("include", "only") and not _sees_dummies(_current_email()):
        filters["dummy"] = "exclude"
    if filters.get("segment"):
        filters["ids"] = views_store.segment_ids_of(cur, _current_email(), filters["segment"], "contact")
    # Filtros avanzados (2026-11-06): condiciones de workflow de CONTACTO, validadas con la
    # misma lista blanca antes de llegar al SQL.
    raw_adv = filters.pop("advanced", None)
    if raw_adv:
        try:
            adv = json.loads(raw_adv) if isinstance(raw_adv, str) else raw_adv
        except ValueError:
            return None, (jsonify({"error": "Filtros avanzados inválidos."}), 400)
        errors = validate_conditions(adv, "Filtros avanzados", wf_store._ctx(cur, obj="contact"), required=False,
                                     obj="contact")
        if errors:
            return None, (jsonify({"error": "Los filtros avanzados tienen errores.", "errors": errors}), 400)
        filters["advanced"] = adv
    return filters, None


# --------------------------------------------------------------------------- #
# Vistas guardadas (por persona; ver prospecting/views.py)
# --------------------------------------------------------------------------- #
@bp.get("/views")
def views_list():
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        data = views_store.list_for(cur, _current_email())
    return jsonify(_json_safe(data))


@bp.post("/views")
def view_create():
    body = request.get_json(silent=True) or {}
    try:
        with _Db() as cur:
            denied = _gate(cur)
            if denied:
                return denied
            view = views_store.create(cur, _current_email(), body, wf_store._ctx(cur))
    except InvalidWorkflow as exc:
        return jsonify({"error": exc.errors[0], "errors": exc.errors}), 400
    return jsonify(_json_safe(view)), 201


@bp.post("/views/segment")
def view_segment():
    """Acciones → «Por segmento»: vista nueva con SÓLO los registros elegidos (los tildados o
    todos los del filtro en este momento: la lista queda fija, como un segmento estático)."""
    body = request.get_json(silent=True) or {}
    obj = body.get("object") or "company"
    if obj not in views_store.OBJECTS:
        return jsonify({"error": "Objeto inválido."}), 400
    try:
        with _Db() as cur:
            denied = _gate(cur)
            if denied:
                return denied
            ids, err = _bulk_target_ids(cur, body, obj, limit=views_store.SEGMENT_MAX)
            if err:
                return err
            table = "prospect_companies" if obj == "company" else "prospect_contacts"
            cur.execute(f"SELECT COUNT(*) FILTER (WHERE is_dummy) AS d FROM {table} WHERE id = ANY(%s)", (ids,))
            # Con dummies adentro, el freno de dummies de la tabla los escondería: la vista sale vacía.
            filters = {"dummy": "include"} if cur.fetchone()["d"] else {}
            view = views_store.create(cur, _current_email(), {
                "name": body.get("name"), "object": obj, "shared": body.get("shared"),
                "config": {"filters": filters, "columns": body.get("columns") or [], "segment_ids": ids,
                           "page_size": body.get("page_size")},
            }, wf_store._ctx(cur))
    except InvalidWorkflow as exc:
        return jsonify({"error": exc.errors[0], "errors": exc.errors}), 400
    return jsonify(_json_safe(view)), 201


@bp.patch("/views/<int:view_id>")
def view_update(view_id: int):
    body = request.get_json(silent=True) or {}
    try:
        with _Db() as cur:
            denied = _gate(cur)
            if denied:
                return denied
            email = _current_email()
            existing = views_store.get_view(cur, view_id)
            if existing is None:
                return jsonify({"error": "La vista no existe."}), 404
            if existing["owner_email"] != email:
                return jsonify({"error": "Sólo quien creó la vista la puede editar. Duplicala para tener la tuya."}), 403
            view = views_store.update(cur, email, view_id, body, wf_store._ctx(cur), existing)
    except InvalidWorkflow as exc:
        return jsonify({"error": exc.errors[0], "errors": exc.errors}), 400
    return jsonify(_json_safe(view))


@bp.delete("/views/<int:view_id>")
def view_delete(view_id: int):
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        email = _current_email()
        existing = views_store.get_view(cur, view_id)
        if existing is None:
            return jsonify({"error": "La vista no existe."}), 404
        if existing["owner_email"] != email:
            return jsonify({"error": "Sólo quien creó la vista la puede eliminar."}), 403
        views_store.delete(cur, email, view_id)
    return jsonify({"ok": True})


@bp.put("/views/tabs")
def view_tabs():
    body = request.get_json(silent=True) or {}
    try:
        with _Db() as cur:
            denied = _gate(cur)
            if denied:
                return denied
            if body.get("object") == "contact":
                return jsonify({"contact_tabs": views_store.set_contact_tabs(cur, _current_email(), body.get("tabs"))})
            tabs = views_store.set_tabs(cur, _current_email(), body.get("tabs"))
    except InvalidWorkflow as exc:
        return jsonify({"error": exc.errors[0], "errors": exc.errors}), 400
    return jsonify({"tabs": tabs})


@bp.get("/companies/<int:company_id>")
def company(company_id: int):
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        row = store.get_company(cur, company_id)
        if row is not None:
            row["enrollments"] = wf_store.company_enrollments(cur, company_id)
    if row is None:
        return jsonify({"error": "not_found"}), 404
    if not _is_staff(_current_email()):
        row["deals"] = []
        row["enrollments"] = []
    if not _is_admin(_current_email()):
        row.pop("raw_payload", None)
        row.pop("hubspot_seen", None)
    return jsonify(_json_safe(row))


def _history(obj: str, record_id: int):
    """Historial de una propiedad: GET /prospecting/<companies|contacts>/<id>/history?field=."""
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        try:
            data = store.property_history(cur, obj, record_id, request.args.get("field") or "")
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400
    if data is None:
        return jsonify({"error": "not_found"}), 404
    return jsonify(_json_safe(data))


@bp.get("/companies/<int:company_id>/history")
def company_history(company_id: int):
    return _history("company", company_id)


@bp.get("/contacts/<int:contact_id>/history")
def contact_history(contact_id: int):
    return _history("contact", contact_id)


@bp.post("/companies")
def company_create():
    """Alta manual de una empresa (Empresas → «Nueva empresa», o «Crear empresa» desde el
    panel del contacto). Cualquiera con acceso, como crear un contacto. Dominio repetido →
    409 con la existente, para que la página ofrezca usarla."""
    body = request.get_json(silent=True) or {}
    actor = _current_email()
    try:
        with _Db() as cur:
            denied = _gate(cur)
            if denied:
                return denied
            owner_dropped = False
            can_owner, _ = store.can_change_owner(cur, actor, {})
            is_bdr = False
            if not can_owner:
                # Un BDR no elige owner (2026-12-16): la empresa que crea queda a su nombre, como
                # en «Importar CSV». Quien no es BDR ni OWNER_MANAGER la crea sin owner.
                is_bdr = (actor or "").strip().lower() in {b["email"] for b in store.list_bdrs(cur)}
                own = (actor or "").strip().lower() if is_bdr else None
                asked = (body.get("prospecting_owner_email") or "").strip().lower()
                owner_dropped = bool(asked) and asked != own
                body = {**body, "prospecting_owner_email": own}
            # Obligatorias (Configuración → Propiedades). Lead Source nace «Manual» si no viene;
            # el owner no se le exige a quien no puede tenerlo.
            props_store.check_create("company", {"lead_source": "Manual", **body},
                                     skip=() if (can_owner or is_bdr) else ("prospecting_owner_email",))
            row = store.create_company(cur, body, actor)
            applied = _run_instant(cur, row["id"], "created", row.pop("_changes"), actor)
            row = engine.load_company(cur, row["id"])
            if owner_dropped:
                row["owner_warning"] = (
                    "Only Bahía, Justo, Ana, Manuela, Mía, Lara or Priscilla can choose the Prospecting Owner of a new company: "
                    + ("it was created under your name." if is_bdr else "it was created without one."))
    except store.CompanyExists as exc:
        return jsonify({"error": "exists", "existing": _json_safe(exc.existing)}), 409
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    row.pop("raw_payload", None)
    row.pop("hubspot_seen", None)
    row["workflows_applied"] = [a["name"] for a in applied]
    return jsonify(_json_safe(row)), 201


@bp.post("/companies/import")
def company_import():
    """Importar empresas desde un CSV (Empresas → «Importar CSV»). Body: {csv, mapping?,
    owner_email?, week_label?, dry}. Como en HubSpot, cada columna se mapea a una propiedad:
    sin `mapping` se usa el sugerido. `dry: true` sólo clasifica (preview) y devuelve el mapeo;
    sin dry crea / asigna y corre los workflows al instante de cada empresa. Reglas por fila:
    `prospecting/csv_import.py`. Owner: un BDR importa a su nombre; quien maneja owners elige el
    BDR y puede mapear una columna de owner (ID del Hub o email) para el owner por fila."""
    from prospecting import csv_import

    body = request.get_json(silent=True) or {}
    actor = _current_email()
    dry = bool(body.get("dry"))
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        bdrs = store.list_bdrs(cur)
        bdr_emails = {b["email"] for b in bdrs}
        can_owner, _ = store.can_change_owner(cur, actor, {})
        default_owner = (body.get("owner_email") or "").strip().lower() if can_owner else actor
        if default_owner and default_owner not in bdr_emails:
            return jsonify({"error": f"{default_owner} no es un BDR activo: no puede ser Prospecting Owner."}), 400
        week = store.clean_value("week_label", body.get("week_label"))
        try:
            headers, raw_rows = csv_import.read_csv(body.get("csv") or "")
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400
        if isinstance(body.get("mapping"), dict):
            mapping = csv_import.clean_mapping(body["mapping"], headers, can_owner)
        else:
            mapping = csv_import.suggest_mapping(headers, can_owner, raw_rows, bdrs)
        mapped = set(v for v in mapping.values() if v)
        missing = []
        if "website" not in mapped and "linkedin_url" not in mapped:
            missing.append("website / dominio o LinkedIn")
        if "name" not in mapped:
            missing.append("nombre de la empresa")
        resp = {"dry": dry, "headers": headers, "mapping": mapping,
                "fields": csv_import.importable_fields(can_owner),
                "sample": csv_import.sample(headers, raw_rows), "can_owner": can_owner,
                "missing": missing}
        if "website" not in mapped and "linkedin_url" not in mapped:
            # Sin dominio ni LinkedIn no se puede clasificar nada: se muestra el paso Columnas y nada más.
            resp.update(summary=None, rows=[])
            return jsonify(resp)
        # Valores de lista mal escritos: sugerencia + lo que eligió la persona en el modal.
        resp["fixes"] = csv_import.value_fixes(raw_rows, mapping)
        value_map = csv_import.clean_value_map(body.get("value_map"), mapping)
        rows = csv_import.apply_mapping(raw_rows, mapping, value_map)
        active = {u["email"] for u in store.list_users(cur)}
        items = csv_import.classify(cur, rows, default_owner or None, bdrs, active)
        # Import por tandas (`rows: [desde, hasta]`, números de fila de Excel): se clasifica el CSV
        # entero (así «dominio repetido» da igual que en la revisión) pero se aplican y devuelven
        # sólo las filas del rango. Un import de ~900 filas en un solo request pasa los 120 s del
        # balanceador de App Runner: el navegador ve «Could not reach» y se pierde el detalle.
        rng = body.get("rows")
        if not dry and isinstance(rng, list) and len(rng) == 2:
            try:
                lo, hi = int(rng[0]), int(rng[1])
            except (TypeError, ValueError):
                return jsonify({"error": "rows tiene que ser [desde, hasta]."}), 400
            items = [it for it in items if lo <= it["row"] <= hi]
            resp["rows_range"] = [lo, hi]
        if not dry:
            # Todas juntas y en orden: dos importaciones a la vez no se tranquen entre sí.
            company_merge.lock_keys(cur, [company_merge._keys_of(it["data"]) for it in items
                                          if it["action"] == "create"])
            for it in items:
                if it["action"] not in ("create", "assign"):
                    continue
                try:
                    cur.execute("SAVEPOINT csv_row")
                    cid, kind, changes = csv_import.apply_row(cur, it, week, actor)
                    _run_instant(cur, cid, kind, changes, actor)
                    it["company_id"] = cid
                    cur.execute("RELEASE SAVEPOINT csv_row")
                except store.CompanyExists as exc:
                    cur.execute("ROLLBACK TO SAVEPOINT csv_row")
                    it.update(action="skip", reason=f"Ya existe ({exc.existing.get('name')}): tiene {exc.existing.get('why')}.")
                except ValueError as exc:
                    cur.execute("ROLLBACK TO SAVEPOINT csv_row")
                    it.update(action="error", reason=str(exc))
        resp.update(summary=csv_import.summary(items), rows=csv_import.public(items))
    return jsonify(resp)


@bp.patch("/companies/<int:company_id>")
def patch_company(company_id: int):
    body = request.get_json(silent=True) or {}
    patch = dict(body)
    try:
        return _patch_company(company_id, patch)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400


def _patch_company(company_id: int, patch: dict):
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        patch = {k: v for k, v in patch.items() if k in EDITABLE_FIELDS}  # + las nuevas (refresh)
        if not patch:
            return jsonify({"error": "Nada para actualizar."}), 400
        props_store.check_patch("company", patch)
        if "prospecting_owner_email" in patch:
            cur.execute("SELECT prospecting_owner_email, prospecting_status FROM prospect_companies WHERE id = %s",
                        (company_id,))
            current = cur.fetchone()
            new_owner = store.clean_value("prospecting_owner_email", patch["prospecting_owner_email"])
            if current is not None and new_owner != (current["prospecting_owner_email"] or None):
                ok, why = store.can_change_owner(cur, _current_email(), current)
                if not ok:
                    return jsonify({"error": "owner_locked", "message": why}), 403
        row = store.update_company(cur, company_id, patch, actor=_current_email(), validate=True)
        applied = []
        if row is not None:
            applied = _run_instant(cur, company_id, "updated", row.pop("_changes"), _current_email())
            row = engine.load_company(cur, company_id)
            # Pasó a Qualified / SQL sin un contacto completo: la página abre el formulario.
            if "prospecting_status" in patch and row.get("contact_incomplete"):
                contacts = store.company_contacts(cur, company_id)
                row["needs_contact"] = True
                row["contacts"] = [{**c, "missing_required": store.contact_missing(c)} for c in contacts]
    if row is None:
        return jsonify({"error": "not_found"}), 404
    row.pop("raw_payload", None)
    row.pop("hubspot_seen", None)
    row["workflows_applied"] = applied
    return jsonify(_json_safe(row))


def _run_instant(cur, company_id: int | None, kind: str, changes: list, actor: str | None,
                 obj: str = "company", record_id: int | None = None) -> list[dict]:
    """"Al instante": disparadores por evento del registro + tick acotado a su empresa
    (los workflows de empresa miran la empresa; los de contacto, sus contactos).
    Un contacto SIN empresa se alcanza por su id (sin empresa, un tick con company_id
    None sería la corrida global). Devuelve qué workflows le hicieron algo."""
    cur.execute("SELECT COALESCE(MAX(id), 0) AS m FROM prospect_wf_step_log")
    mark = cur.fetchone()["m"]
    now = engine.utcnow()
    engine.emit_event(cur, obj, record_id or company_id, kind, changes, now, actor)
    contact_ids = [record_id] if obj == "contact" and record_id else None
    if company_id is None and contact_ids is None:
        return []
    engine.tick(cur, now, automatic=True, company_id=company_id, actor=actor, contact_ids=contact_ids)
    cur.execute(
        """
        SELECT DISTINCT w.id, w.name FROM prospect_wf_step_log l
          JOIN prospect_wf_enrollments e ON e.id = l.enrollment_id
          JOIN prospect_workflows w ON w.id = e.workflow_id
         WHERE l.id > %s AND l.kind = 'action'
           AND (e.company_id = %s OR e.contact_id = %s)
        """,
        (mark, company_id, record_id if obj == "contact" else None),
    )
    return [dict(r) for r in cur.fetchall()]


# --------------------------------------------------------------------------- #
# Contactos (los carga el BDR desde la ficha de la empresa)
# --------------------------------------------------------------------------- #
def _contact_response(cur, contact_id: int, applied: list) -> dict:
    out = store.get_contact(cur, contact_id) or {}
    out["workflows_applied"] = applied
    if out:
        _with_gaps(cur, out, "contact", contact_id)
    comp = engine.load_company(cur, out["company_id"]) if out and out.get("company_id") else None
    out["company_contact_incomplete"] = bool(comp and comp.get("contact_incomplete"))
    return out


@bp.get("/contacts")
def contacts_list():
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        filters, err = _contact_filters(cur, request.args.to_dict())
        if err:
            return err
        data = store.list_contacts(cur, filters)
    return jsonify(_json_safe(data))


@bp.get("/contacts/<int:contact_id>")
def contact_get(contact_id: int):
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        row = store.get_contact(cur, contact_id)
        if row is not None:
            cur.execute(
                """
                SELECT e.id, w.name AS workflow_name, e.status, e.wake_at, e.enrolled_at,
                       (SELECT summary FROM prospect_wf_step_log l WHERE l.enrollment_id = e.id
                         ORDER BY l.id DESC LIMIT 1) AS last_step
                  FROM prospect_wf_enrollments e JOIN prospect_workflows w ON w.id = e.workflow_id
                 WHERE e.contact_id = %s ORDER BY e.enrolled_at DESC LIMIT 50
                """,
                (contact_id,),
            )
            row["enrollments"] = [dict(r) for r in cur.fetchall()]
            _with_gaps(cur, row, "contact", contact_id)
    if row is None:
        return jsonify({"error": "not_found"}), 404
    if not _is_staff(_current_email()):
        row["deals"] = []
        row["enrollments"] = []
    return jsonify(_json_safe(row))


@bp.post("/contacts")
def contact_create_standalone():
    """Contacto desde cero (pestaña Contacts), con o sin empresa (`company_id` opcional)."""
    body = request.get_json(silent=True) or {}
    company_id = store._to_int(body.pop("company_id", None))
    return contact_create(company_id, body)


@bp.patch("/contacts/<int:contact_id>/company")
def contact_set_company(contact_id: int):
    """Asignar, cambiar o quitar (`company_id: null`) la empresa de un contacto."""
    body = request.get_json(silent=True) or {}
    company_id = store._to_int(body.get("company_id"))
    try:
        with _Db() as cur:
            denied = _gate(cur)
            if denied:
                return denied
            res = store.set_contact_company(cur, contact_id, company_id, _current_email())
            if res is None:
                return jsonify({"error": "not_found"}), 404
            applied = []
            if res["changed"]:
                applied = _run_instant(cur, company_id, "updated",
                                       [{"field": "company", "old": res["old"], "new": res["new"]}],
                                       _current_email(), obj="contact", record_id=contact_id)
            out = _contact_response(cur, contact_id, applied)
    except LookupError:
        return jsonify({"error": "not_found"}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify(_json_safe(out))


@bp.post("/companies/<int:company_id>/contacts")
def contact_create(company_id: int | None, body: dict | None = None):
    body = body if body is not None else (request.get_json(silent=True) or {})
    try:
        with _Db() as cur:
            denied = _gate(cur)
            if denied:
                return denied
            props_store.check_create("contact", body)
            row = store.create_contact(cur, company_id, body, _current_email())
            applied = _run_instant(cur, company_id, "created", row.pop("_changes"), _current_email(),
                                   obj="contact", record_id=row["id"])
            out = _contact_response(cur, row["id"], applied)
    except LookupError:
        return jsonify({"error": "not_found"}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify(_json_safe(out)), 201


@bp.patch("/contacts/<int:contact_id>")
def contact_patch(contact_id: int):
    body = request.get_json(silent=True) or {}
    try:
        with _Db() as cur:
            denied = _gate(cur)
            if denied:
                return denied
            props_store.check_patch("contact", body)
            row = store.update_contact(cur, contact_id, body, _current_email())
            if row is None:
                return jsonify({"error": "not_found"}), 404
            applied = _run_instant(cur, row["company_id"], "updated", row.pop("_changes"), _current_email(),
                                   obj="contact", record_id=contact_id)
            out = _contact_response(cur, contact_id, applied)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify(_json_safe(out))


@bp.delete("/contacts/<int:contact_id>")
def contact_delete(contact_id: int):
    # Eliminar: todos los que no son BDR (_is_staff), nunca un BDR (2026-11-09), igual que en masa.
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        ok = store.delete_contact(cur, contact_id, _current_email())
    return (jsonify({"deleted": True}), 200) if ok else (jsonify({"error": "not_found"}), 404)


# --------------------------------------------------------------------------- #
# Fusionar contactos (2026-11-27): mismo permiso que eliminar (uno de los dos se borra).
# --------------------------------------------------------------------------- #
@bp.get("/contacts/duplicates")
def contacts_duplicates():
    """La lista general (Contactos → Duplicados): todos los grupos de posibles duplicados."""
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        groups = store.duplicate_groups(cur)
    return jsonify(_json_safe({"groups": groups}))


@bp.post("/contacts/duplicates/dismiss")
def contacts_duplicates_dismiss():
    """«No son duplicados»: `{ids: [...]}` (los del grupo) no vuelven a aparecer juntos."""
    body = request.get_json(silent=True) or {}
    ids = [store._to_int(x) for x in (body.get("ids") or []) if store._to_int(x)]
    if len(ids) < 2:
        return jsonify({"error": "Faltan los contactos."}), 400
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        n = store.dismiss_duplicates(cur, ids, _current_email())
    return jsonify({"dismissed": n})


@bp.get("/contacts/<int:contact_id>/merge-candidates")
def contact_merge_candidates(contact_id: int):
    try:
        with _Db() as cur:
            denied = _gate(cur, staff=True)
            if denied:
                return denied
            rows = store.merge_candidates(cur, contact_id, request.args.get("q") or "")
    except LookupError:
        return jsonify({"error": "not_found"}), 404
    return jsonify(_json_safe({"candidates": rows}))


@bp.get("/contacts/<int:contact_id>/merge-preview")
def contact_merge_preview(contact_id: int):
    other = store._to_int(request.args.get("other"))
    if not other:
        return jsonify({"error": "Falta el otro contacto."}), 400
    try:
        with _Db() as cur:
            denied = _gate(cur, staff=True)
            if denied:
                return denied
            out = store.merge_preview(cur, contact_id, other)
    except LookupError:
        return jsonify({"error": "not_found"}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify(_json_safe(out))


@bp.post("/contacts/<int:contact_id>/merge")
def contact_merge(contact_id: int):
    """`{other_id, keep_id, choices}`: `keep_id` es uno de los dos; `choices` = {propiedad: "other"}
    en los conflictos donde gana el valor del que se va."""
    body = request.get_json(silent=True) or {}
    other = store._to_int(body.get("other_id"))
    keep = store._to_int(body.get("keep_id")) or contact_id
    if not other or keep not in (contact_id, other):
        return jsonify({"error": "Elegí los dos contactos."}), 400
    drop = other if keep == contact_id else contact_id
    try:
        with _Db() as cur:
            denied = _gate(cur, staff=True)
            if denied:
                return denied
            # La fusión no dispara workflows (store.merge_contacts): sin _run_instant.
            res = store.merge_contacts(cur, keep, drop, body.get("choices") or {}, _current_email())
            out = _contact_response(cur, keep, [])
            out["merge"] = {k: v for k, v in res.items() if k != "_changes"}
    except LookupError:
        return jsonify({"error": "not_found"}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify(_json_safe(out))


# --------------------------------------------------------------------------- #
# Eliminar en masa (Acciones → Eliminar): tildados o todos los del filtro.
# Sólo admin + editoras (_can_configure). Lo borrado queda en «Registros eliminados»
# y Clay / HubSpot no lo recrean (store.is_deleted).
# --------------------------------------------------------------------------- #
def _bulk_delete(obj: str):
    body = request.get_json(silent=True) or {}
    actor = _current_email()
    with _Db() as cur:
        denied = _gate(cur, staff=True)  # Eliminar: no-BDR, 2026-11-09
        if denied:
            return denied
        ids, err = _bulk_target_ids(cur, body, obj)
        if err:
            return err
        out = store.delete_companies(cur, ids, actor) if obj == "company" else store.delete_contacts(cur, ids, actor)
    return jsonify({"total": len(ids), **out})


# --------------------------------------------------------------------------- #
# Empresas duplicadas (2026-12-22): lista, fusión a mano y limpieza de las Recycled repetidas.
# Mismo permiso que Eliminar. Reglas en prospecting/company_merge.py; no dispara workflows.
# --------------------------------------------------------------------------- #
@bp.get("/companies/duplicates")
def companies_duplicates():
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        if request.args.get("count") == "1":  # el número del botón
            return jsonify({"summary": company_merge.count(cur)})
        # `review=1`: sólo las dudosas (la pestaña «A revisar»); leen toda la tabla, van aparte.
        review = request.args.get("review") == "1"
        groups = [g for g in company_merge.duplicate_groups(cur, review=review) if (g["kind"] == "review") == review]
    return jsonify(_json_safe({"summary": company_merge.summary(groups), "groups": groups}))


@bp.post("/companies/duplicates/merge")
def companies_duplicates_merge():
    """`{keep_id, drop_ids: [...]}`"""
    body = request.get_json(silent=True) or {}
    keep = store._to_int(body.get("keep_id"))
    drops = [store._to_int(x) for x in (body.get("drop_ids") or []) if store._to_int(x)]
    if not keep or not drops:
        return jsonify({"error": "Elegí cuál queda y cuáles se fusionan."}), 400
    try:
        with _Db() as cur:
            denied = _gate(cur, staff=True)
            if denied:
                return denied
            res = company_merge.merge_companies(cur, keep, drops, _current_email())
    except LookupError:
        return jsonify({"error": "Alguna de esas empresas ya no existe. Volvé a abrir Duplicados."}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    company_merge.forget_count()
    return jsonify(_json_safe(res))


@bp.post("/companies/duplicates/clean")
def companies_duplicates_clean():
    """Una tanda de la limpieza masiva: `{groups: [[ids], ...]}`, hasta 25 grupos de los que la
    página mostró. Cada uno se revalida antes de fusionar."""
    body = request.get_json(silent=True) or {}
    groups = [[store._to_int(x) for x in g if store._to_int(x)] for g in (body.get("groups") or [])
              if isinstance(g, list)]
    if not groups or len(groups) > 25:
        return jsonify({"error": "Entre 1 y 25 grupos por tanda."}), 400
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        res = company_merge.merge_auto(cur, groups, _current_email())
    company_merge.forget_count()
    return jsonify(_json_safe(res))


@bp.post("/companies/duplicates/auto")
def companies_duplicates_auto():
    """Cron, después de los workflows: la repetida que pasó a Recycled se fusiona con la otra.
    X-Audit-Token o admin; `?dry=1` = qué haría, sin escribir. Ver company_merge.merge_recycled."""
    if not _token_ok("DASHBOARD_AUDIT_TOKEN", "X-Audit-Token") and not _is_admin(_current_email()):
        return jsonify({"error": "forbidden"}), 403
    with _Db() as cur:
        res = company_merge.merge_recycled(cur, dry=request.args.get("dry") in ("1", "true"))
    if res.get("merged"):
        company_merge.forget_count()
    return jsonify(_json_safe(res)), 409 if res["status"] == "busy" else 200


@bp.post("/companies/duplicates/dismiss")
def companies_duplicates_dismiss():
    body = request.get_json(silent=True) or {}
    ids = [store._to_int(x) for x in (body.get("ids") or []) if store._to_int(x)]
    if len(ids) < 2:
        return jsonify({"error": "Faltan las empresas."}), 400
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        n = company_merge.dismiss(cur, ids, _current_email())
    company_merge.forget_count()
    return jsonify({"dismissed": n})


@bp.post("/companies/delete")
def companies_delete():
    return _bulk_delete("company")


@bp.post("/contacts/delete")
def contacts_delete():
    return _bulk_delete("contact")


@bp.get("/deleted")
def deleted_list():
    with _Db() as cur:
        denied = _gate(cur, settings=True)
        if denied:
            return denied
        return jsonify(_json_safe({"records": store.list_deleted(cur)}))


@bp.get("/bdr-teams")
def bdr_teams_list():
    """Configuración → «Equipos de BDRs» (2026-12-17): cada BDR activo con su líder y equipo."""
    with _Db() as cur:
        denied = _gate(cur, settings=True)
        if denied:
            return denied
        return jsonify(_json_safe(store.bdr_team_list(cur)))


@bp.patch("/bdr-teams")
def bdr_teams_save():
    """Body: email, team (clave de TEAM_LEADS). Escribe `users.lider` = el líder del equipo."""
    body = request.get_json(silent=True) or {}
    with _Db() as cur:
        denied = _gate(cur, settings=True)
        if denied:
            return denied
        try:
            out = store.set_bdr_team(cur, body.get("email"), body.get("team"))
        except ValueError as e:
            return jsonify({"error": str(e)}), 400
        return jsonify(out)


@bp.delete("/deleted/<int:deleted_id>")
def deleted_allow_back(deleted_id: int):
    with _Db() as cur:
        denied = _gate(cur, settings=True)
        if denied:
            return denied
        ok = store.allow_back(cur, deleted_id)
    return (jsonify({"ok": True}), 200) if ok else (jsonify({"error": "not_found"}), 404)


# --------------------------------------------------------------------------- #
# Paneles (métricas de BDRs, 2026-11-06): filas a nivel registro, el front agrupa.
# --------------------------------------------------------------------------- #
@bp.get("/panels/gaps")
def panel_gaps():
    """Bandeja «Faltan datos» (2026-12-03): registros que no cuentan en un panel por un campo
    vacío. Una BDR ve sólo lo atribuido a ella y nada de negocios; staff, todo (o `?bdr=`)."""
    from prospecting import panels

    email = _current_email()
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        staff = _is_staff(email)
        who = ((request.args.get("bdr") or "").strip().lower() or None) if staff else email
        out = panels.metric_gaps(cur, who, with_deals=staff)
    out["staff"] = staff
    return jsonify(_json_safe(out))


def _with_gaps(cur, out: dict, obj: str, rid: int) -> None:
    """`metric_gaps` en la ficha: qué le falta para contar en Paneles. Leer la ficha nunca
    puede fallar por esto (SAVEPOINT: un error no aborta la transacción del request)."""
    from prospecting import panels

    cur.execute("SAVEPOINT metric_gaps")
    try:
        out["metric_gaps"] = panels.contact_gaps(cur, rid) if obj == "contact" else panels.deal_gaps(cur, rid)
        cur.execute("RELEASE SAVEPOINT metric_gaps")
    except Exception:  # noqa: BLE001
        cur.execute("ROLLBACK TO SAVEPOINT metric_gaps")
        out["metric_gaps"] = []


@bp.get("/panels/<key>")
def panel_data(key: str):
    from datetime import date as _date
    from prospecting import panels

    fn = panels.PANELS.get(key)
    if not fn:
        return jsonify({"error": "not_found"}), 404

    def _d(name):
        v = (request.args.get(name) or "").strip()
        try:
            return _date.fromisoformat(v) if v else None
        except ValueError:
            return None

    with _Db() as cur:
        # Outbound Performance Review (2026-11-30): sólo staff, los BDRs no lo ven.
        denied = _gate(cur, staff=key in panels.STAFF_PANELS)
        if denied:
            return denied
        out = fn(cur, _d("from"), _d("to"))
        out["tenure"] = panels.tenure(cur)  # inicio / fin de cada BDR (línea del mapa de calor)
        return jsonify(_json_safe(out))


@bp.put("/panels/tenure")
def panel_tenure_save():
    """Altas y bajas de BDRs (Paneles): sólo staff. Body: email, start, end, reason."""
    from datetime import date as _date
    from prospecting import panels

    body = request.get_json(silent=True) or {}

    def _d(v):
        v = (v or "").strip() if isinstance(v, str) else v
        return _date.fromisoformat(v) if v else None

    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        try:
            data = panels.save_tenure(cur, body.get("email"), _d(body.get("start")), _d(body.get("end")),
                                      body.get("reason"), _current_email())
        except ValueError as e:
            return jsonify({"error": str(e)}), 400
        return jsonify({"tenure": data})


# --------------------------------------------------------------------------- #
# Edición masiva (botón «Editar» con varias filas tildadas)
# --------------------------------------------------------------------------- #
BULK_MAX = 1000
# Contactos: todo el catálogo menos el email (es único: no puede ser igual en varios).
_BULK_CONTACT_SKIP = {"email", "is_primary"}


def _bulk_target_ids(cur, body: dict, obj: str, limit: int = BULK_MAX):
    """Ids a editar: los tildados (`ids`) o todos los que cumplen los filtros de la tabla
    (`filters`, los mismos params del GET). Devuelve (ids, None) o (None, error)."""
    if isinstance(body.get("ids"), list):
        ids = sorted({int(x) for x in body["ids"] if str(x).isdigit()})
    elif isinstance(body.get("filters"), dict):
        # «Las primeras N» = las de arriba de la tabla, en el orden que tenía al elegirlas
        # (`limit_sort`; "" = el orden por defecto de la tabla). Sin `limit`, por id.
        sort = None
        if body.get("limit") is not None:
            sort = body.get("limit_sort")
            sort = sort if isinstance(sort, str) else ""
        if obj == "company":
            filters, err = _company_filters(cur, body["filters"])
            if err:
                return None, err
            ids = store.company_ids(cur, filters, sort)
        else:
            filters, err = _contact_filters(cur, body["filters"])
            if err:
                return None, err
            ids = store.contact_ids(cur, filters, sort)
        # «Seleccionar las primeras N»: para exportar una cantidad justa o avanzar de a tandas
        # cuando el filtro supera el máximo por vez.
        first = body.get("limit")
        if first is not None:
            try:
                first = int(first)
            except (TypeError, ValueError):
                return None, (jsonify({"error": "`limit` tiene que ser un número."}), 400)
            if first < 1:
                return None, (jsonify({"error": "`limit` tiene que ser mayor a 0."}), 400)
            if first > limit:
                # Antes recortaba en silencio: 8.000 seleccionadas + «Editar» tocaba sólo 1.000.
                return None, (jsonify({"error": f"Pediste {first}: el máximo por vez para esta acción es {limit}."}), 400)
            ids = ids[:first]
    else:
        return None, (jsonify({"error": "Mandá `ids` o `filters`."}), 400)
    if not ids:
        return None, (jsonify({"error": "No hay registros seleccionados."}), 400)
    if len(ids) > limit:
        return None, (jsonify({"error": f"Son {len(ids)} registros: el máximo por vez es {limit}. Achicá la selección."}), 400)
    return ids, None


def _bulk_update(obj: str):
    from prospecting.contact_fields import CONTACT_FIELDS_BY_KEY

    body = request.get_json(silent=True) or {}
    field = body.get("field")
    value = body.get("value")
    actor = _current_email()
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        # Después de abrir _Db: el catálogo ya incluye las propiedades nuevas (props_store.refresh).
        allowed = set(EDITABLE_FIELDS) if obj == "company" else set(CONTACT_FIELDS_BY_KEY) - _BULK_CONTACT_SKIP
        if field not in allowed:
            return jsonify({"error": "Esa propiedad no se puede editar en masa."}), 400
        try:
            props_store.check_patch(obj, {field: value})
        except ValueError as exc:
            return jsonify({"error": str(exc)}), 400
        ids, err = _bulk_target_ids(cur, body, obj)
        if err:
            return err
        # Escrituras en lote (engine.BatchCursor): mismas sentencias, menos viajes a la base.
        cur = engine.batched(cur)
        cur.execute("SELECT COALESCE(MAX(id), 0) AS m FROM prospect_wf_step_log")
        mark = cur.fetchone()["m"]
        now = engine.utcnow()
        updated, unchanged, failed, needs_contact, companies = 0, 0, [], 0, set()
        orphans = set()  # contactos sin empresa: el tick los alcanza por id
        # En el historial se distingue de una edición de a uno: `bulk:<cuántos registros>`.
        source = f"bulk:{len(ids)}"
        owner_check = obj == "company" and field == "prospecting_owner_email"
        led = None
        new_owner = store.clean_value(field, value) if owner_check else None
        for rid in ids:
            # Un SAVEPOINT por registro: un valor que falla en uno no puede abortar la
            # transacción entera (y con ella todo lo ya editado del lote).
            cur.execute("SAVEPOINT bulk_row")
            try:
                if owner_check:
                    cur.execute("SELECT prospecting_owner_email, prospecting_status FROM prospect_companies WHERE id = %s",
                                (rid,))
                    current = cur.fetchone()
                    if current is not None and new_owner != (current["prospecting_owner_email"] or None):
                        ok, why = store.can_change_owner(cur, actor, current, led=led)
                        if not ok:
                            cur.execute("ROLLBACK TO SAVEPOINT bulk_row")
                            failed.append({"id": rid, "error": why})
                            continue
                if obj == "company":
                    row = store.update_company(cur, rid, {field: value}, actor=actor, source=source, validate=True)
                    cid = rid
                else:
                    row = store.update_contact(cur, rid, {field: value}, actor, source=source)
                    cid = row["company_id"] if row else None
                if row is None:
                    cur.execute("ROLLBACK TO SAVEPOINT bulk_row")
                    failed.append({"id": rid, "error": "No existe."})
                    continue
                changes = row.pop("_changes")
                if changes:
                    engine.emit_event(cur, obj, rid, "updated", changes, now, actor, row=row)
                    if cid is None:
                        orphans.add(rid)
                    else:
                        companies.add(cid)
                    updated += 1
                else:
                    unchanged += 1
                if obj == "company" and field == "prospecting_status" and row.get("contact_incomplete"):
                    needs_contact += 1
                cur.execute("RELEASE SAVEPOINT bulk_row")
            except (ValueError, LookupError) as exc:
                cur.execute("ROLLBACK TO SAVEPOINT bulk_row")
                failed.append({"id": rid, "error": str(exc)})
        # Lo mismo que _run_instant() de a uno, pero UN tick para todas las empresas tocadas
        # (engine._company_match: company_id acepta una lista).
        if companies or orphans:
            engine.tick(cur, now, automatic=True, company_id=sorted(companies) or None, actor=actor,
                        contact_ids=sorted(orphans) or None)
        applied = []
        if companies or orphans:
            cur.execute(
                """
                SELECT DISTINCT w.name FROM prospect_wf_step_log l
                  JOIN prospect_wf_enrollments e ON e.id = l.enrollment_id
                  JOIN prospect_workflows w ON w.id = e.workflow_id
                 WHERE l.id > %s AND l.kind = 'action'
                   AND (e.company_id = ANY(%s) OR e.contact_id = ANY(%s))
                """,
                (mark, sorted(companies), sorted(orphans)),
            )
            applied = [r["name"] for r in cur.fetchall()]
        if failed:
            if obj == "company":
                cur.execute("SELECT id, name FROM prospect_companies WHERE id = ANY(%s)", ([f["id"] for f in failed],))
            else:
                cur.execute(
                    "SELECT id, COALESCE(NULLIF(CONCAT_WS(' ', first_name, last_name), ''), email) AS name "
                    "FROM prospect_contacts WHERE id = ANY(%s)", ([f["id"] for f in failed],))
            names = {r["id"]: r["name"] for r in cur.fetchall()}
            for f in failed:
                f["name"] = names.get(f["id"]) or f"#{f['id']}"
        cur.flush()  # antes del commit de _Db
    return jsonify(_json_safe({
        "total": len(ids), "updated": updated, "unchanged": unchanged, "failed": failed,
        "needs_contact": needs_contact, "workflows_applied": applied,
    }))


@bp.post("/companies/bulk")
def companies_bulk():
    return _bulk_update("company")


@bp.post("/contacts/bulk")
def contacts_bulk():
    return _bulk_update("contact")


# --------------------------------------------------------------------------- #
# Exportar a CSV (Acciones → «Exportar a CSV»): los tildados o todos los del filtro,
# con las columnas que elige la persona. Leer no toca nada, por eso el tope es más alto.
# --------------------------------------------------------------------------- #
EXPORT_MAX = 20000


def _csv_cell(field: dict, v) -> str:
    if v is None:
        return ""
    if isinstance(v, bool):
        return "Sí" if v else "No"
    if isinstance(v, (list, tuple)):
        return "; ".join(str(x) for x in v)
    if isinstance(v, datetime):
        if v.tzinfo:  # hora Argentina (UTC−3, sin horario de verano); zoneinfo no está en el 3.8 de App Runner
            v = v.astimezone(timezone(timedelta(hours=-3)))
        return v.strftime("%Y-%m-%d %H:%M")
    if isinstance(v, date):
        return v.isoformat()
    return str(v)


def _export(obj: str):
    import csv
    import io
    from flask import Response

    body = request.get_json(silent=True) or {}
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        catalog = store.export_fields(obj)
        by_key = {f["key"]: f for f in catalog}
        cols = [k for k in (body.get("columns") or []) if k in by_key]
        if not cols:
            return jsonify({"error": "Elegí al menos una columna."}), 400
        ids, err = _bulk_target_ids(cur, body, obj, limit=EXPORT_MAX)
        if err:
            return err
        sort = body.get("sort") or (body.get("filters") or {}).get("sort")
        rows = store.export_rows(cur, obj, ids, sort)
    buf = io.StringIO()
    buf.write("\ufeff")  # BOM: sin él Excel abre los acentos rotos
    w = csv.writer(buf)
    w.writerow([by_key[k]["label"] for k in cols])
    for r in rows:
        w.writerow([_csv_cell(by_key[k], r.get(k)) for k in cols])
    name = f"prospecting-{'empresas' if obj == 'company' else 'contactos'}-{date.today().isoformat()}.csv"
    return Response(buf.getvalue(), mimetype="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


@bp.post("/companies/export")
def companies_export():
    return _export("company")


@bp.post("/contacts/export")
def contacts_export():
    return _export("contact")


# --------------------------------------------------------------------------- #
# HubSpot -> Hub (empresas): cron cada 30 min, sólo en esa dirección
# --------------------------------------------------------------------------- #
@bp.post("/hubspot/sync")
def hubspot_companies_sync():
    """Trae a Prospecting lo que cambió en las empresas de HubSpot desde la última corrida.

    Cron (X-Audit-Token) o la owner. `?dry=1` = reporte sin escribir. HubSpot gana sólo
    cuando su valor cambió (foto en `hubspot_seen`); los cambios disparan workflows.
    Ver prospecting/hubspot_companies.py."""
    from prospecting import hubspot_companies as hs_companies

    by_cron = _token_ok("DASHBOARD_AUDIT_TOKEN", "X-Audit-Token")
    if not by_cron and not _is_admin(_current_email()):
        return jsonify({"error": "forbidden"}), 403
    dry = request.args.get("dry") in ("1", "true")
    try:
        limit = max(1, min(5000, int(request.args.get("limit") or 2000)))
    except ValueError:
        limit = 2000
    conn = get_connection()
    try:
        report = hs_companies.sync(conn, dry_run=dry, max_companies=limit)
    finally:
        conn.close()
    if report.get("status") == "busy":
        return jsonify(report), 409
    return jsonify(_json_safe(report))


@bp.post("/hubspot/sync-contacts")
def hubspot_contacts_sync():
    """Lo mismo que /hubspot/sync, para los contactos (prospecting/hubspot_contacts.py).
    El cron lo llama después del de empresas: un contacto nuevo encuentra su empresa."""
    from prospecting import hubspot_contacts as hs_contacts

    by_cron = _token_ok("DASHBOARD_AUDIT_TOKEN", "X-Audit-Token")
    if not by_cron and not _is_admin(_current_email()):
        return jsonify({"error": "forbidden"}), 403
    dry = request.args.get("dry") in ("1", "true")
    try:
        limit = max(1, min(5000, int(request.args.get("limit") or 2000)))
    except ValueError:
        limit = 2000
    conn = get_connection()
    try:
        report = hs_contacts.sync(conn, dry_run=dry, max_contacts=limit)
    finally:
        conn.close()
    if report.get("status") == "busy":
        return jsonify(report), 409
    return jsonify(_json_safe(report))


@bp.get("/hubspot/sync-contacts/last")
def hubspot_contacts_sync_last():
    from prospecting import hubspot_companies as hs_companies
    from prospecting import hubspot_contacts as hs_contacts

    if not _token_ok("DASHBOARD_AUDIT_TOKEN", "X-Audit-Token") and not _is_admin(_current_email()):
        return jsonify({"error": "forbidden"}), 403
    with _Db() as cur:
        row = hs_companies.last_report(cur, hs_contacts.SYNC_KEY)
    return jsonify(_json_safe(dict(row) if row else {}))


@bp.get("/hubspot/sync/last")
def hubspot_companies_sync_last():
    from prospecting import hubspot_companies as hs_companies

    if not _token_ok("DASHBOARD_AUDIT_TOKEN", "X-Audit-Token") and not _is_admin(_current_email()):
        return jsonify({"error": "forbidden"}), 403
    with _Db() as cur:
        row = hs_companies.last_report(cur)
    return jsonify(_json_safe(dict(row) if row else {}))


# --------------------------------------------------------------------------- #
# Clay
# --------------------------------------------------------------------------- #
@bp.post("/clay/webhook")
def clay_webhook():
    """Una empresa por request (columna "HTTP API" de Clay, una fila = un POST).

    También acepta `{"companies": [...]}` para cargas en lote desde un script.
    `"is_dummy": true` en una empresa la crea como prueba: los BDRs no la ven y se
    borra con "Borrar dummies". Sirve para probar la columna de Clay contra prod.
    `"recycle": true` (o `"recycled"`): si la empresa ya existe le pisa owner y semana;
    si no, la crea como siempre.
    """
    if not _token_ok("CLAY_WEBHOOK_TOKEN", "X-Clay-Token"):
        return jsonify({"error": "unauthorized"}), 401
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": "El body tiene que ser un objeto JSON."}), 400
    batch = isinstance(body.get("companies"), list)
    items = body["companies"] if batch else [body]
    results = []
    with _Db() as cur:
        if batch:
            company_merge.lock_keys(cur, [company_merge._keys_of(store.map_clay_payload(x)) for x in items
                                          if isinstance(x, dict)])
        for item in items:
            try:
                cur.execute("SAVEPOINT clay_item")
                is_dummy = str(item.get("is_dummy", "")).strip().lower() in ("true", "1", "yes", "si", "sí")
                recycle = str(item.get("recycle", item.get("recycled", ""))).strip().lower() in ("true", "1", "yes", "si", "sí")
                result = store.upsert_from_clay(cur, item, is_dummy=is_dummy, recycle=recycle)
                result["is_dummy"] = is_dummy
                kind = "created" if result["action"] == "created" else "updated"
                result["workflows_applied"] = [
                    a["name"] for a in _run_instant(cur, result["id"], kind,
                                                    result.pop("changes_detail", []), "clay")
                ]
                attached = inbound.attach_pending_for_company(cur, result["id"])
                for a in attached:
                    _run_instant(cur, a["company_id"], a["action"], a.pop("changes"), "calendly",
                                 obj="contact", record_id=a["contact_id"])
                if attached:
                    result["calendly_contacts_attached"] = [a["contact_id"] for a in attached]
                # Contactos SIN empresa con el dominio de esta empresa: se le asocian solos.
                orphan_ids = store.attach_contacts_for_company(cur, result["id"], "clay", source="clay")
                if orphan_ids:
                    now_ = engine.utcnow()
                    for oid in orphan_ids:
                        engine.emit_event(cur, "contact", oid, "updated",
                                          [{"field": "company", "old": None, "new": result["id"]}], now_, "clay")
                    engine.tick(cur, now_, automatic=True, company_id=result["id"], actor="clay")
                    result["contacts_attached"] = orphan_ids
                results.append(result)
                cur.execute("RELEASE SAVEPOINT clay_item")
            except ValueError as exc:
                cur.execute("ROLLBACK TO SAVEPOINT clay_item")
                results.append({"action": "error", "error": str(exc)})
    status = 200 if all(r.get("action") != "error" for r in results) else 207
    return jsonify({"results": results} if batch else results[0]), status


# --------------------------------------------------------------------------- #
# Zapier (Calendly) → contactos
# --------------------------------------------------------------------------- #
@bp.post("/zapier/calendly")
def zapier_calendly():
    """Un invitado de Calendly por request (Zap "Invitee Created" → Webhooks POST).

    Si el contacto ya existe se actualiza; si el dominio es de una sola empresa se
    crea ahí; si no, queda como contacto sin empresa. `"is_dummy": true` lo crea
    como prueba, igual que el webhook de Clay.
    """
    if not _token_ok("ZAPIER_WEBHOOK_TOKEN", "X-Zapier-Token"):
        return jsonify({"error": "unauthorized"}), 401
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        return jsonify({"error": "El body tiene que ser un objeto JSON."}), 400
    is_dummy = str(body.pop("is_dummy", "")).strip().lower() in ("true", "1", "yes", "si", "sí")
    try:
        with _Db() as cur:
            result = inbound.ingest(cur, body, is_dummy=is_dummy)
            changes = result.pop("changes", None)
            if result.get("contact_id"):
                result["workflows_applied"] = [
                    a["name"] for a in _run_instant(cur, result["company_id"], result["action"], changes or [],
                                                    "calendly", obj="contact", record_id=result["contact_id"])
                ]
    except ValueError as exc:
        return jsonify({"action": "error", "error": str(exc)}), 400
    result["is_dummy"] = is_dummy
    if result.get("contact_id") and not is_dummy:
        _push_contact_to_hubspot_async(result["contact_id"])
    return jsonify(_json_safe(result))


def _push_contact_to_hubspot_async(contact_id: int) -> None:
    """Calendly / Google Calendar (2026-12-18, pedido de la owner): el contacto entra al Hub y,
    ya commiteado, viaja a HubSpot al instante en vez de esperar al cron de :15/:45. Así los Zaps
    no necesitan su paso «HubSpot · Create or Update Contact». Mismo envío que el cron (busca por
    email, nunca dummies; sin HUBSPOT_CONTACT_PUSH_ENABLED corre en seco). En un hilo y nunca
    levanta: si falla, lo manda el cron. Con `contact_id` el envío no filtra @vintti.com: acá sí."""
    import threading

    def _run():
        try:
            from prospecting import hubspot_contacts_push as hs_push
            conn = get_connection()
            try:
                with conn.cursor(cursor_factory=RealDictCursor) as cur:
                    cur.execute("SELECT LOWER(COALESCE(email, '')) AS email FROM prospect_contacts WHERE id = %s",
                                (contact_id,))
                    row = cur.fetchone()
                email = (row or {}).get("email") or ""
                if not email or email.endswith("@vintti.com") or email.endswith(".vintti.com"):
                    return
                hs_push.push(conn, dry_run=False, contact_id=contact_id, limit=1)
            finally:
                conn.close()
        except Exception as exc:  # noqa: BLE001 — efecto secundario: nunca rompe la llegada
            print(f"[zapier→hubspot] contacto {contact_id}: {exc}")

    threading.Thread(target=_run, daemon=True).start()


@bp.get("/inbound")
def inbound_list():
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        dummy = request.args.get("dummy") or "exclude"
        if dummy in ("include", "only") and not _sees_dummies(_current_email()):
            dummy = "exclude"
        status = request.args.get("status") or "pending"
        if status not in ("pending", "linked", "discarded"):
            return jsonify({"error": "status inválido"}), 400
        source = request.args.get("source") or None
        data = inbound.list_inbound(cur, status=status, dummy=dummy, source=source,
                                    q=request.args.get("q") or None)
    return jsonify(_json_safe(data))


@bp.post("/inbound/<int:inbound_id>/link")
def inbound_link(inbound_id: int):
    body = request.get_json(silent=True) or {}
    company_id = store._to_int(body.get("company_id"))
    if not company_id:
        return jsonify({"error": "Falta company_id."}), 400
    try:
        with _Db() as cur:
            denied = _gate(cur)
            if denied:
                return denied
            result = inbound.link(cur, inbound_id, company_id, _current_email())
            result["workflows_applied"] = _run_instant(
                cur, result["company_id"], result["action"], result.pop("changes"), _current_email(),
                obj="contact", record_id=result["contact_id"])
    except LookupError:
        return jsonify({"error": "not_found"}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify(_json_safe(result))


@bp.post("/inbound/<int:inbound_id>/discard")
def inbound_discard(inbound_id: int):
    with _Db() as cur:
        denied = _gate(cur)
        if denied:
            return denied
        ok = inbound.discard(cur, inbound_id, _current_email())
    return (jsonify({"discarded": True}), 200) if ok else (jsonify({"error": "not_found"}), 404)


# --------------------------------------------------------------------------- #
# Workflows
# --------------------------------------------------------------------------- #
def _parse_now(body: dict):
    """Hora simulada ("Avanzar el reloj" / pruebas). Acepta YYYY-MM-DD o YYYY-MM-DDTHH:MM
    (hora Argentina)."""
    raw = (body.get("now") or body.get("as_of") or "").strip()
    if not raw:
        return engine.utcnow()
    try:
        dt = datetime.fromisoformat(raw if "T" in raw else raw + "T12:00")
    except ValueError:
        raise ValueError("La fecha tiene que ser YYYY-MM-DD o YYYY-MM-DDTHH:MM.")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=engine.TZ)
    return dt.astimezone(engine.utcnow().tzinfo)


def _invalid(exc: InvalidWorkflow):
    return jsonify({"error": "El workflow tiene errores.", "errors": exc.errors}), 400


def _editor_only():
    if not _is_wf_editor(_current_email()):
        return jsonify({"error": "Sólo pgonzales, manuela y mia pueden editar workflows."}), 403
    return None


@bp.post("/slack/test-channel")
def slack_test_channel():
    """Botón «Probar canal» del paso Slack: postea un mensaje corto y dice si llegó, con el
    motivo en criollo si no (casi siempre falta /invite de la app en un canal privado)."""
    denied = _editor_only()
    if denied:
        return denied
    from prospecting.rules import _SLACK_CHANNEL_RE, slack_channel_id
    from utils import slack

    channel = slack_channel_id((request.get_json(silent=True) or {}).get("channel"))
    if not channel:
        channel = None
    elif not _SLACK_CHANNEL_RE.match(channel):
        return jsonify({"sent": False, "channel": channel,
                        "message": "El canal tiene que ser un id de Slack (C0…) o el link del canal."}), 400
    text = "Prueba del Hub: este canal recibe los avisos de los workflows de Business Dev."
    res = slack.post_blocks([{"type": "section", "text": {"type": "mrkdwn", "text": slack.esc(text)}}],
                            text, channel_override=channel)
    return jsonify({
        "sent": bool(res.get("sent")),
        "channel": res.get("channel") or channel,
        "error": res.get("error"),
        "message": "Llegó: revisá el canal." if res.get("sent") else engine.slack_error_text(res.get("error"), channel),
    })


@bp.get("/workflows")
def workflows_list():
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        rows = wf_store.list_workflows(cur)
        folders = wf_folders.list_folders(cur)
    return jsonify(_json_safe({"workflows": rows, "folders": folders, "can_edit": _is_wf_editor(_current_email())}))


@bp.get("/workflows/<int:wf_id>")
def workflow_get(wf_id: int):
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        row = wf_store.get_workflow(cur, wf_id)
    if row is None:
        return jsonify({"error": "not_found"}), 404
    return jsonify(_json_safe(row))


@bp.post("/workflows")
def workflow_create():
    denied = _editor_only()
    if denied:
        return denied
    body = request.get_json(silent=True) or {}
    try:
        with _Db() as cur:
            row = wf_store.create_workflow(cur, body, _current_email())
    except InvalidWorkflow as exc:
        return _invalid(exc)
    except wf_folders.FolderError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify(_json_safe(row)), 201


# --------------------------------------------------------------------------- #
# Carpetas de workflows (prospecting/folders.py)
# --------------------------------------------------------------------------- #
def _folder_call(fn, status: int = 200):
    denied = _editor_only()
    if denied:
        return denied
    try:
        with _Db() as cur:
            out = fn(cur)
    except wf_folders.FolderError as exc:
        return jsonify({"error": str(exc)}), 400
    if out is None:
        return jsonify({"error": "not_found"}), 404
    return jsonify(_json_safe(out)), status


@bp.post("/workflow-folders")
def workflow_folder_create():
    body = request.get_json(silent=True) or {}
    return _folder_call(lambda cur: wf_folders.create_folder(cur, body.get("name"), body.get("parent_id"),
                                                             _current_email()), 201)


@bp.patch("/workflow-folders/<int:folder_id>")
def workflow_folder_update(folder_id: int):
    body = request.get_json(silent=True) or {}
    return _folder_call(lambda cur: wf_folders.update_folder(cur, folder_id, body))


@bp.delete("/workflow-folders/<int:folder_id>")
def workflow_folder_delete(folder_id: int):
    return _folder_call(lambda cur: wf_folders.delete_folder(cur, folder_id))


@bp.post("/workflows/move")
def workflows_move():
    body = request.get_json(silent=True) or {}
    return _folder_call(lambda cur: {"moved": wf_folders.move_workflows(cur, body.get("ids"), body.get("folder_id"))})


@bp.put("/workflows/<int:wf_id>")
def workflow_update(wf_id: int):
    denied = _editor_only()
    if denied:
        return denied
    body = request.get_json(silent=True) or {}
    try:
        with _Db() as cur:
            row = wf_store.update_workflow(cur, wf_id, body, _current_email())
    except InvalidWorkflow as exc:
        return _invalid(exc)
    if row is None:
        return jsonify({"error": "not_found"}), 404
    return jsonify(_json_safe(row))


@bp.post("/workflows/<int:wf_id>/toggle")
def workflow_toggle(wf_id: int):
    """Body: {enabled, include_existing}. `include_existing` = al activar un workflow de
    filtro, inscribir también las que ya cumplen hoy (como pregunta HubSpot)."""
    denied = _editor_only()
    if denied:
        return denied
    body = request.get_json(silent=True) or {}
    try:
        with _Db() as cur:
            row = wf_store.set_enabled(cur, wf_id, bool(body.get("enabled")), _current_email(),
                                       include_existing=bool(body.get("include_existing")))
    except InvalidWorkflow as exc:
        return _invalid(exc)
    if row is None:
        return jsonify({"error": "not_found"}), 404
    return jsonify(_json_safe(row))


@bp.delete("/workflows/<int:wf_id>")
def workflow_delete(wf_id: int):
    denied = _editor_only()
    if denied:
        return denied
    with _Db() as cur:
        ok = wf_store.delete_workflow(cur, wf_id)
    return (jsonify({"deleted": True}), 200) if ok else (jsonify({"error": "not_found"}), 404)


@bp.post("/workflows/preview")
def workflow_preview():
    """Qué empresas cumplen HOY el disparador de lo que está en el editor (guardado o no).
    No escribe nada."""
    denied = _editor_only()
    if denied:
        return denied
    body = request.get_json(silent=True) or {}
    try:
        now = _parse_now(body)
        with _Db() as cur:
            d = wf_store.clean_definition(cur, body, self_id=body.get("id"), require_name=False)
            conds = d["trigger"].get("conditions")
            if d["trigger"]["type"] == "manual" or not (conds and conds.get("groups")):
                return jsonify({"affected": None, "items": [],
                                "note": "Este disparador no depende de condiciones: usá «Probar con una empresa»."})
            ids = engine.matching_ids(cur, conds, now, bool(body.get("only_dummy")), None, d["object"])
            items = []
            if ids and d["object"] == "contact":
                cur.execute(
                    """
                    SELECT ct.id, COALESCE(NULLIF(TRIM(CONCAT_WS(' ', ct.first_name, ct.last_name)), ''), ct.email)
                           || COALESCE(' · ' || c.name, ' · sin empresa') AS name, ct.is_dummy, ct.lead_life AS prospecting_status,
                           EXISTS (SELECT 1 FROM prospect_wf_enrollments e WHERE e.contact_id = ct.id
                                    AND e.workflow_id = %s AND e.status IN ('active','waiting')) AS already_in
                      FROM prospect_contacts ct LEFT JOIN prospect_companies c ON c.id = ct.company_id
                     WHERE ct.id = ANY(%s) ORDER BY 2 LIMIT 200
                    """,
                    (body.get("id") or 0, ids),
                )
                items = [dict(r) for r in cur.fetchall()]
            elif ids:
                cur.execute(
                    """
                    SELECT c.id, c.name, c.is_dummy, c.prospecting_status, c.prospecting_owner_email,
                           EXISTS (SELECT 1 FROM prospect_wf_enrollments e WHERE e.company_id = c.id
                                    AND e.workflow_id = %s AND e.status IN ('active','waiting')) AS already_in
                      FROM prospect_companies c WHERE c.id = ANY(%s) ORDER BY c.name LIMIT 200
                    """,
                    (body.get("id") or 0, ids),
                )
                items = [dict(r) for r in cur.fetchall()]
    except InvalidWorkflow as exc:
        return _invalid(exc)
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify(_json_safe({"as_of": engine.as_of_of(now), "affected": len(ids), "items": items}))


@bp.post("/workflows/test")
def workflow_test():
    """«Probar con una empresa»: el recorrido entero, sin escribir nada."""
    denied = _editor_only()
    if denied:
        return denied
    body = request.get_json(silent=True) or {}
    try:
        now = _parse_now(body)
        with _Db() as cur:
            d = wf_store.clean_definition(cur, body, self_id=body.get("id"), require_name=False)
            d["id"], d["name"] = body.get("id"), body.get("name") or "(sin guardar)"
            # simulate() corre todo en seco (Ctx dry=True): no escribe nada.
            rid = int(body.get("record_id") or body.get("company_id") or 0)
            result = engine.simulate(cur, d, rid, now)
    except InvalidWorkflow as exc:
        return _invalid(exc)
    except LookupError:
        return jsonify({"error": "Ese registro no existe."}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    return jsonify(_json_safe(result))


@bp.post("/workflows/<int:wf_id>/enroll")
def workflow_enroll(wf_id: int):
    """Inscripción manual (empresas elegidas) o «Aplicar ahora» (todas las que cumplen).
    Body: {company_ids?: [...], only_dummy?: bool}. Corre en el momento aunque el
    workflow esté apagado: lo pide una persona."""
    denied = _editor_only()
    if denied:
        return denied
    body = request.get_json(silent=True) or {}
    ids = body.get("record_ids", body.get("company_ids"))
    with _Db() as cur:
        wf = wf_store.get_workflow(cur, wf_id)
        if wf is None:
            return jsonify({"error": "not_found"}), 404
        result = engine.enroll_now(cur, wf, engine.utcnow(), _current_email(),
                                   bool(body.get("only_dummy")),
                                   record_ids=[int(x) for x in ids] if isinstance(ids, list) else None)
    return jsonify(_json_safe(result))


@bp.post("/workflows/<int:wf_id>/unenroll")
def workflow_unenroll(wf_id: int):
    denied = _editor_only()
    if denied:
        return denied
    """Saca del workflow. Body, una de tres formas:
    - {record_ids|company_ids: [...]}  → por registro (el botón del detalle).
    - {enrollment_ids: [...]}          → las tildadas en el Historial.
    - {all: true, status?: "active"|"waiting", limit?: N} → todas las vivas del filtro, o
      las primeras N en el orden de la lista; se resuelve acá, no con las 300 que carga la página."""
    body = request.get_json(silent=True) or {}
    why = f"Sacado a mano por {_current_email()}"
    with _Db() as cur:
        wf = wf_store.get_workflow(cur, wf_id)
        if wf is None:
            return jsonify({"error": "not_found"}), 404
        now = engine.utcnow()
        if body.get("all") or isinstance(body.get("enrollment_ids"), list):
            if body.get("all"):
                try:
                    limit = int(body.get("limit") or 0) or None
                except (TypeError, ValueError):
                    return jsonify({"error": "limit inválido"}), 400
                if limit is not None and limit < 1:
                    return jsonify({"error": "limit inválido"}), 400
                ids = engine.live_enrollment_ids(cur, wf, body.get("status") or None, limit)
            else:
                try:
                    ids = [int(x) for x in body["enrollment_ids"] if x is not None]
                except (TypeError, ValueError):
                    return jsonify({"error": "enrollment_ids inválidos"}), 400
            n = engine.unenroll_enrollments(cur, wf, ids, now, why)
        else:
            n = sum(
                engine.unenroll_record(cur, wf, int(c), now, why)
                for c in (body.get("record_ids") or body.get("company_ids") or []) if c is not None
            )
    return jsonify({"unenrolled": n})


@bp.get("/workflows/<int:wf_id>/enrollments")
def workflow_enrollments(wf_id: int):
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        rows = wf_store.list_enrollments(cur, wf_id, request.args.get("status") or None)
    return jsonify(_json_safe({"enrollments": rows}))


@bp.get("/workflows/enrollments/<int:enrollment_id>")
def workflow_enrollment(enrollment_id: int):
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        row = wf_store.enrollment_detail(cur, enrollment_id)
    if row is None:
        return jsonify({"error": "not_found"}), 404
    return jsonify(_json_safe(row))


@bp.post("/workflows/tick")
def workflows_tick():
    """Procesa los workflows activos: inscribe, cierra, avanza esperas.

    * Cron (X-Audit-Token): automático; con AUTOMATION_REAL_DATA apagado, sólo dummies.
    * Editora desde el Test panel («Avanzar el reloj»): siempre sólo dummies, con la
      hora que mande en `now` (para probar esperas sin aguardar días).
    """
    by_cron = _token_ok("DASHBOARD_AUDIT_TOKEN", "X-Audit-Token")
    email = _current_email()
    if not by_cron and not _is_wf_editor(email):
        return jsonify({"error": "forbidden"}), 403
    body = request.get_json(silent=True) or {}
    try:
        now = _parse_now(body) if not by_cron else engine.utcnow()
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    with _Db() as cur:
        result = engine.tick(cur, now, automatic=True, dummy_only=not by_cron,
                             actor=email or "cron")
    return jsonify(_json_safe(result))


# --------------------------------------------------------------------------- #
# Datos de prueba (sección Configuración: owner + editoras de workflows)
# --------------------------------------------------------------------------- #
@bp.post("/dummy/seed")
def dummy_seed():
    body = request.get_json(silent=True) or {}
    n = max(1, min(300, int(body.get("n") or 60)))
    with _Db() as cur:
        denied = _gate(cur, settings=True)
        if denied:
            return denied
        owners = [b["email"] for b in store.list_bdrs(cur)]
        ids = store.seed_dummies(cur, n, owners, date.today())
        n_contacts = store.seed_dummy_contacts(cur, ids, owners, date.today())
        # Disparadores "se crea": las dummies (y sus contactos) cuentan como recién llegados.
        now = engine.utcnow()
        for cid in ids:
            for c in store.company_contacts(cur, cid):
                engine.emit_event(cur, "contact", c["id"], "created",
                                  [{"field": k, "old": None, "new": v} for k, v in c.items() if v not in (None, "", [])],
                                  now, _current_email())
            _run_instant(cur, cid, "created", [], _current_email())
    return jsonify({"created": len(ids), "contacts": n_contacts})


@bp.delete("/dummy")
def dummy_delete():
    with _Db() as cur:
        denied = _gate(cur, settings=True)
        if denied:
            return denied
        deleted = store.delete_dummies(cur)
    return jsonify({"deleted": deleted})


# --------------------------------------------------------------------------- #
# Negocios (deals, 2026-11-04): el pipeline de HubSpot dentro del Hub.
# Ver prospecting/deals.py (tablas) y prospecting/deal_to_hub.py (cuenta / oportunidad).
# --------------------------------------------------------------------------- #
def _deal_filters(raw: dict) -> dict:
    f = {k: v for k, v in (raw or {}).items() if v not in (None, "")}
    f.pop("ids", None)
    if f.get("dummy") in ("include", "only") and not _sees_dummies(_current_email()):
        f["dummy"] = "exclude"
    return f


def _deal_out(cur, deal_id: int, hub: dict | None = None) -> dict:
    from prospecting import deal_to_hub, deals as deals_store

    # Lo que pasó en su oportunidad (etapa + valores de Signed / Close Win / Closed Lost).
    cur.execute("SAVEPOINT deal_reflect")
    try:
        deals_store.reflect(cur, [deal_id], values=True)
        cur.execute("RELEASE SAVEPOINT deal_reflect")
    except Exception:  # noqa: BLE001 — leer el negocio no puede fallar por esto
        cur.execute("ROLLBACK TO SAVEPOINT deal_reflect")
    out = deals_store.get_deal(cur, deal_id) or {}
    if out:
        out["candidates"] = deal_to_hub.waiting_candidates(cur, out)
        ok, why = deal_to_hub.applies(out)
        out["hub_rule"] = None if ok else why
        _with_gaps(cur, out, "deal", deal_id)
    if hub:
        out["hub"] = {k: v for k, v in hub.items() if k != "after_commit"}
    return out


def _tick_deal_records(cur, deal_id: int, ticked: set) -> None:
    """Workflows al instante para la empresa y los contactos del negocio, SIEMPRE (ver
    `deals.tick_deal_records`, que también usa `reflect()` cuando la etapa la mueve la opp)."""
    from prospecting import deals as deals_store

    deals_store.tick_deal_records(cur, [deal_id], _current_email(), ticked)


def _deal_write(fn):
    """Corre `fn(cur)` -> (deal_id, status) y después el puente con el hub; el Slack de
    Sourcing sale después del commit. Errores de validación -> 400 / 409."""
    from prospecting import deal_to_hub, deals as deals_store

    hub: dict = {}
    try:
        with _Db() as cur:
            denied = _gate(cur, staff=True)
            if denied:
                return denied
            res = fn(cur)
            deal_id, status = res[0], res[1]
            fill = res[2] if len(res) > 2 else None
            if deal_id is None:
                return jsonify({"error": "not_found"}), 404
            # Lo cargado en el popup rellena los vacíos de la empresa / contacto (y eso son
            # cambios de verdad: disparan sus workflows como cualquier edición).
            ticked: set = set()
            if fill:
                for obj, rid, cid, changes in deals_store.fill_related(cur, deal_id, fill, _current_email()):
                    _run_instant(cur, cid, "updated", changes, _current_email(), obj=obj, record_id=rid)
                    ticked.add(("company", cid) if cid is not None else ("contact", rid))
            _tick_deal_records(cur, deal_id, ticked)
            cur.execute("SAVEPOINT deal_hub")
            try:
                hub = deal_to_hub.run(cur, deal_id, _current_email())
                cur.execute("RELEASE SAVEPOINT deal_hub")
            except Exception as exc:  # noqa: BLE001 — el negocio se guarda igual
                cur.execute("ROLLBACK TO SAVEPOINT deal_hub")
                hub = {"error": f"No se pudo crear/actualizar la cuenta u oportunidad del hub: {str(exc)[:200]}"}
            out = _deal_out(cur, deal_id, hub)
    except deals_store.MissingFields as exc:
        return jsonify({"error": str(exc), "needs_fields": exc.missing, "stage_key": exc.stage_key}), 409
    except LookupError:
        return jsonify({"error": "not_found"}), 404
    except ValueError as exc:
        return jsonify({"error": str(exc)}), 400
    deal_to_hub.after_commit(hub)
    return jsonify(_json_safe(out)), status


@bp.get("/deals/board")
def deals_board():
    from prospecting import deals as deals_store

    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        f = _deal_filters(request.args.to_dict())
        # Lo que pasó en las oportunidades del hub se ve al abrir el tablero (no espera al cron).
        if not f.get("offset"):
            deals_store.reflect(cur, pipeline=f.get("pipeline"))
        data = deals_store.board(cur, f)
    return jsonify(_json_safe(data))


@bp.get("/deals")
def deals_list():
    from prospecting import deals as deals_store

    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        data = deals_store.list_deals(cur, _deal_filters(request.args.to_dict()))
        data["pipelines"] = deals_store.pipelines(cur)
    return jsonify(_json_safe(data))


@bp.get("/deals/pipelines")
def deals_pipelines():
    from prospecting import deals as deals_store

    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        data = deals_store.pipelines(cur)
    return jsonify(_json_safe({"pipelines": data}))


@bp.get("/deals/<int:deal_id>/stage-form")
def deal_stage_form(deal_id: int):
    """«Propiedades dependientes» de la etapa `?stage=`: campos con su valor o el prellenado."""
    from prospecting import deals as deals_store

    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        deal = deals_store.get_deal(cur, deal_id)
        if deal is None:
            return jsonify({"error": "not_found"}), 404
        data = deals_store.stage_form(cur, request.args.get("stage") or "", deal=deal)
    return jsonify(_json_safe(data))


@bp.post("/deals/stage-form")
def deal_stage_form_draft():
    """Lo mismo para un negocio que todavía no existe: {stage_key, company_id, contact_ids, values}."""
    from prospecting import deals as deals_store

    body = request.get_json(silent=True) or {}
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        data = deals_store.stage_form(cur, str(body.get("stage_key") or ""), deal=body.get("values") or {},
                                      company_id=store._to_int(body.get("company_id")),
                                      contact_ids=[store._to_int(x) for x in body.get("contact_ids") or []])
    return jsonify(_json_safe(data))


@bp.get("/deals/<int:deal_id>")
def deal_get(deal_id: int):
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        out = _deal_out(cur, deal_id)
    if not out:
        return jsonify({"error": "not_found"}), 404
    return jsonify(_json_safe(out))


@bp.post("/deals")
def deal_create():
    from prospecting import deals as deals_store

    body = request.get_json(silent=True) or {}
    is_dummy = bool(body.pop("is_dummy", False)) and _sees_dummies(_current_email())

    def go(cur):
        props_store.check_create("deal", body, skip=("name",))  # el nombre sale de la empresa
        row = deals_store.create_deal(cur, dict(body), _current_email(), is_dummy=is_dummy)
        return row["id"], 201, body
    return _deal_write(go)


@bp.patch("/deals/<int:deal_id>")
def deal_patch(deal_id: int):
    from prospecting import deals as deals_store

    body = request.get_json(silent=True) or {}

    def go(cur):
        props_store.check_patch("deal", body)
        deals_store.update_deal(cur, deal_id, body, _current_email())
        return deal_id, 200
    return _deal_write(go)


@bp.patch("/deals/<int:deal_id>/stage")
def deal_move(deal_id: int):
    """{stage_key, pipeline_key?, fields?}: `fields` son los del popup de obligatorios.
    409 + `needs_fields` si falta alguno (la página abre el popup)."""
    from prospecting import deals as deals_store

    body = request.get_json(silent=True) or {}

    def go(cur):
        deals_store.move_stage(cur, deal_id, str(body.get("stage_key") or ""), _current_email(),
                               patch=body.get("fields") or None, pipeline_key=body.get("pipeline_key") or None)
        return deal_id, 200, body.get("fields")
    return _deal_write(go)


@bp.patch("/deals/<int:deal_id>/company")
def deal_set_company(deal_id: int):
    from prospecting import deals as deals_store

    body = request.get_json(silent=True) or {}

    def go(cur):
        deals_store.set_company(cur, deal_id, store._to_int(body.get("company_id")), _current_email())
        return deal_id, 200
    return _deal_write(go)


@bp.put("/deals/<int:deal_id>/contacts")
def deal_set_contacts(deal_id: int):
    from prospecting import deals as deals_store

    body = request.get_json(silent=True) or {}

    def go(cur):
        ids = [store._to_int(x) for x in (body.get("contact_ids") or [])]
        deals_store.set_contacts(cur, deal_id, [x for x in ids if x], _current_email())
        return deal_id, 200
    return _deal_write(go)


@bp.post("/deals/<int:deal_id>/link-opportunity")
def deal_link_opportunity(deal_id: int):
    from prospecting import deal_to_hub

    body = request.get_json(silent=True) or {}
    opp_id = store._to_int(body.get("opportunity_id"))
    if not opp_id:
        return jsonify({"error": "Falta opportunity_id."}), 400

    def go(cur):
        deal_to_hub.link_opportunity(cur, deal_id, opp_id, _current_email())
        return deal_id, 200
    return _deal_write(go)


@bp.delete("/deals/<int:deal_id>/link-opportunity")
def deal_unlink_opportunity(deal_id: int):
    from prospecting import deal_to_hub

    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        try:
            deal_to_hub.unlink_opportunity(cur, deal_id, _current_email())
        except LookupError:
            return jsonify({"error": "not_found"}), 404
        out = _deal_out(cur, deal_id)
    return jsonify(_json_safe(out))


@bp.post("/deals/<int:deal_id>/mark-new")
def deal_mark_new(deal_id: int):
    """«Es nueva, creala»: el negocio no es ninguna de las oportunidades de la cuenta."""
    def go(cur):
        cur.execute("UPDATE prospect_deals SET hub_mark_new = TRUE, hub_status = NULL, hub_note = NULL "
                    "WHERE id = %s RETURNING id", (deal_id,))
        r = cur.fetchone()
        return (r["id"] if r else None), 200
    return _deal_write(go)


@bp.delete("/deals/<int:deal_id>")
def deal_delete(deal_id: int):
    from prospecting import deals as deals_store

    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        ok = deals_store.delete_deal(cur, deal_id, _current_email())
    return (jsonify({"deleted": True}), 200) if ok else (jsonify({"error": "not_found"}), 404)


@bp.get("/deals/<int:deal_id>/history")
def deal_history(deal_id: int):
    from prospecting import deals as deals_store

    field = request.args.get("field") or ""
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        deal = deals_store.get_deal(cur, deal_id)
        if deal is None:
            return jsonify({"error": "not_found"}), 404
        cur.execute(
            "SELECT actor, source, old_value, new_value, at FROM prospect_company_events "
            "WHERE deal_id = %s AND field = %s ORDER BY at DESC, id DESC LIMIT 500",
            (deal_id, field),
        )
        changes = [dict(r) for r in cur.fetchall()]
    created = {"actor": deal.get("created_by"), "source": None, "at": deal.get("created_at"),
               "value": changes[-1]["old_value"] if changes else store._fmt(deal.get(field))}
    return jsonify(_json_safe({"field": field, "current": store._fmt(deal.get(field)), "changes": changes,
                               "created": created}))


@bp.post("/deals/export")
def deals_export():
    import csv
    import io
    from flask import Response
    from prospecting import deals as deals_store

    body = request.get_json(silent=True) or {}
    catalog = deals_store.export_fields()
    by_key = {f["key"]: f for f in catalog}
    cols = [k for k in (body.get("columns") or [f["key"] for f in catalog]) if k in by_key]
    with _Db() as cur:
        denied = _gate(cur, staff=True)
        if denied:
            return denied
        if isinstance(body.get("ids"), list):
            ids = [int(x) for x in body["ids"] if str(x).isdigit()]
        else:
            ids = deals_store.deal_ids(cur, _deal_filters(body.get("filters") or {}))
        ids = ids[:EXPORT_MAX]
        rows = deals_store.export_rows(cur, ids, body.get("sort") or (body.get("filters") or {}).get("sort"))
    buf = io.StringIO()
    buf.write("﻿")
    w = csv.writer(buf)
    w.writerow([by_key[k]["label"] for k in cols])
    for r in rows:
        w.writerow([_csv_cell(by_key[k], r.get(k)) for k in cols])
    name = f"prospecting-negocios-{date.today().isoformat()}.csv"
    return Response(buf.getvalue(), mimetype="text/csv; charset=utf-8",
                    headers={"Content-Disposition": f'attachment; filename="{name}"'})


@bp.post("/hubspot/sync-deals")
def hubspot_deals_sync():
    """Negocios de HubSpot -> Hub (prospecting/hubspot_deals.py). Tercer paso del cron, después
    de empresas y contactos: un negocio nuevo encuentra su empresa y sus contactos."""
    from prospecting import hubspot_deals as hs_deals

    by_cron = _token_ok("DASHBOARD_AUDIT_TOKEN", "X-Audit-Token")
    if not by_cron and not _is_admin(_current_email()):
        return jsonify({"error": "forbidden"}), 403
    dry = request.args.get("dry") in ("1", "true")
    try:
        limit = max(1, min(5000, int(request.args.get("limit") or 2000)))
    except ValueError:
        limit = 2000
    conn = get_connection()
    try:
        report = hs_deals.sync(conn, dry_run=dry, max_deals=limit)
    finally:
        conn.close()
    if report.get("status") == "busy":
        return jsonify(report), 409
    return jsonify(_json_safe(report))


@bp.post("/hubspot/contacts/push")
def hubspot_contacts_push():
    """Contactos Hub -> HubSpot, para Marketing (prospecting/hubspot_contacts_push.py, 2026-12-01).

    Cron (X-Audit-Token) o la owner. `?dry=1` = qué mandaría, sin escribir. Aun sin `dry`, sin
    HUBSPOT_CONTACT_PUSH_ENABLED=true corre en seco (`forzado_en_seco`). `?contact_id=` = uno solo."""
    from prospecting import hubspot_contacts_push as hs_push

    by_cron = _token_ok("DASHBOARD_AUDIT_TOKEN", "X-Audit-Token")
    if not by_cron and not _is_admin(_current_email()):
        return jsonify({"error": "forbidden"}), 403
    dry = request.args.get("dry") in ("1", "true")
    try:
        limit = max(1, min(2000, int(request.args.get("limit") or 500)))
        contact_id = int(request.args["contact_id"]) if request.args.get("contact_id") else None
    except ValueError:
        return jsonify({"error": "limit / contact_id inválidos"}), 400
    conn = get_connection()
    try:
        report = hs_push.push(conn, dry_run=dry, contact_id=contact_id, limit=limit)
    finally:
        conn.close()
    return jsonify(_json_safe(report))


@bp.post("/hubspot/deals/push")
def hubspot_deals_push():
    """Negocios Hub -> HubSpot, para Marketing (prospecting/hubspot_deals_push.py, 2026-12-02).

    Cron (X-Audit-Token) o la owner. `?dry=1` = qué mandaría, sin escribir. Aun sin `dry`, sin
    HUBSPOT_DEAL_PUSH_ENABLED=true corre en seco (`forzado_en_seco`). `?deal_id=` = uno solo."""
    from prospecting import hubspot_deals_push as hs_push

    by_cron = _token_ok("DASHBOARD_AUDIT_TOKEN", "X-Audit-Token")
    if not by_cron and not _is_admin(_current_email()):
        return jsonify({"error": "forbidden"}), 403
    dry = request.args.get("dry") in ("1", "true")
    try:
        limit = max(1, min(2000, int(request.args.get("limit") or 300)))
        deal_id = int(request.args["deal_id"]) if request.args.get("deal_id") else None
    except ValueError:
        return jsonify({"error": "limit / deal_id inválidos"}), 400
    conn = get_connection()
    try:
        report = hs_push.push(conn, dry_run=dry, deal_id=deal_id, limit=limit)
    finally:
        conn.close()
    return jsonify(_json_safe(report))


@bp.post("/hubspot/companies/push")
def hubspot_companies_push():
    """Empresas Hub -> HubSpot (prospecting/hubspot_companies_push.py, 2026-12-02).

    Cron (X-Audit-Token) o la owner. `?dry=1` = qué mandaría, sin escribir. Aun sin `dry`, sin
    HUBSPOT_COMPANY_PUSH_ENABLED=true corre en seco (`forzado_en_seco`). `?company_id=` = una sola.
    `?limit=` (default 2000): las 165 k se van alineando de a tandas."""
    from prospecting import hubspot_companies_push as hs_push

    by_cron = _token_ok("DASHBOARD_AUDIT_TOKEN", "X-Audit-Token")
    if not by_cron and not _is_admin(_current_email()):
        return jsonify({"error": "forbidden"}), 403
    dry = request.args.get("dry") in ("1", "true")
    try:
        limit = max(1, min(5000, int(request.args.get("limit") or 2000)))
        company_id = int(request.args["company_id"]) if request.args.get("company_id") else None
    except ValueError:
        return jsonify({"error": "limit / company_id inválidos"}), 400
    conn = get_connection()
    try:
        report = hs_push.push(conn, dry_run=dry, company_id=company_id, limit=limit)
    finally:
        conn.close()
    report["muestra"] = report.get("muestra", [])[:20]
    return jsonify(_json_safe(report))


@bp.get("/hubspot/sync-deals/last")
def hubspot_deals_sync_last():
    from prospecting import hubspot_companies as hs_companies
    from prospecting import hubspot_deals as hs_deals

    if not _token_ok("DASHBOARD_AUDIT_TOKEN", "X-Audit-Token") and not _is_admin(_current_email()):
        return jsonify({"error": "forbidden"}), 403
    with _Db() as cur:
        row = hs_companies.last_report(cur, hs_deals.SYNC_KEY)
    return jsonify(_json_safe(dict(row) if row else {}))
