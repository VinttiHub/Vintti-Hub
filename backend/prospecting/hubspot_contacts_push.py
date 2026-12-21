"""Contactos Hub → HubSpot, para Marketing (2026-12-01).

Ventas trabaja sólo en el Hub; Marketing y los dashboards de marketing/funnel siguen leyendo
HubSpot. Esto manda a HubSpot los contactos del Hub con los campos que esos dashboards leen
(Lead Life, Date of Meeting Scheduled, MQL Source, Origin…: `hubspot_compare.CONTACT_COMPARE`).

Reglas (decisiones de la owner, 2026-12-01):
- **El Hub gana**, pero **un vacío en el Hub no borra nada en HubSpot** (si no, se perdían
  ~1.186 Contact Owners de BDRs que ya no están en el Hub).
- `CONTACT_FILL_ONLY` (Date of Meeting Scheduled, Meeting Date & Time, Company name, Scheduled By) sólo
  rellena: si HubSpot ya tiene valor, se respeta (ver `hubspot_compare.py`).
- **Lo que cambió en HubSpot y el sync todavía no trajo no se pisa** (`hubspot_moved`, contra
  la foto `hubspot_seen`): sale en `espera al sync` y lo trae la vuelta siguiente del sync
  (2026-12-07, caso Joan). Después de escribir, la foto pasa a ser lo enviado.
- Mismo dato escrito distinto (mayúsculas, http/https, barra final) no es diferencia.
- Contacto atado a un id que HubSpot ya no tiene y cuyo email tampoco está: **no se recrea**,
  sale como `revisar`.
- Sólo viaja lo que difiere: se lee el contacto de HubSpot, se compara en el idioma del Hub
  (`hubspot_compare._diffs`) y se PATCHean esas propiedades. Mandar todo dispararía
  «propiedad cambió» en HubSpot sin que nada cambie.
- **Nunca** `marketing_contact_status` (los marketing contacts se pagan), ni dummies, ni
  @vintti.com, ni contactos sin email (no hay cómo deduplicar).
- Un valor que HubSpot no acepta (opción inexistente, owner inactivo) no se manda: sale en
  `rechazados` y el resto del contacto viaja igual.
- Contacto sin id: se busca por email; si está, se ata; si no, se crea. `create_contact`
  adopta el id del 409 si el email ya existe.
- Apagado por defecto: sin `HUBSPOT_CONTACT_PUSH_ENABLED=true` siempre corre en seco.
- Qué contactos mira: los que cambiaron desde su último envío (`updated_at > hubspot_pushed_at`)
  o nunca se mandaron. Columnas propias en `_ensure_contact_push_columns()`.
- Efecto externo primero, sello después, con commit por contacto: si HubSpot falla, el
  contacto se reintenta en la próxima corrida.

Lo usan `POST /prospecting/hubspot/contacts/push` y `scripts/push_contacts_to_hubspot.py`.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
from collections import Counter
from datetime import date, datetime, timezone

from psycopg2.extras import Json

from prospecting import hubspot_contacts as hs_contacts
from prospecting import store
from prospecting.contact_fields import CONTACT_FIELDS_BY_KEY
from prospecting.hubspot_compare import (
    CONTACT_COMPARE,
    CONTACT_FILL_ONLY,
    INTERNAL_DOMAIN,
    INTERNAL_SUBDOMAIN,
    is_internal,
    _accepts,
    _columns,
    _diffs,
    _mapped,
    _norm,
    hubspot_moved,
)
from prospecting.rules import parse_datetime
from utils.hubspot import HubSpotClient, HubSpotError

PUSH_KEYS = [k for k in CONTACT_COMPARE if k != "marketing_contact_status"]
NEVER = {"marketing_contact_status"}
SAMPLE_MAX = 60

_SCHEMA_READY = False


def push_enabled() -> bool:
    return (os.environ.get("HUBSPOT_CONTACT_PUSH_ENABLED") or "").strip().lower() in ("1", "true", "yes")


def _ensure_contact_push_columns(cur) -> None:
    """Columnas propias del envío (con su flag por proceso). Sólo en corridas reales: una
    corrida en seco desde una máquina local no debe tomar locks de DDL en prod."""
    global _SCHEMA_READY
    if _SCHEMA_READY:
        return
    cur.execute(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'prospect_contacts' "
        "AND column_name IN ('hubspot_push_hash', 'hubspot_pushed_at')"
    )
    have = {r["column_name"] for r in cur.fetchall()}
    if "hubspot_push_hash" not in have:
        cur.execute("ALTER TABLE prospect_contacts ADD COLUMN IF NOT EXISTS hubspot_push_hash TEXT")
    if "hubspot_pushed_at" not in have:
        cur.execute("ALTER TABLE prospect_contacts ADD COLUMN IF NOT EXISTS hubspot_pushed_at TIMESTAMPTZ")
    _SCHEMA_READY = True


def _has_push_columns(cur) -> bool:
    cur.execute(
        "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_name = 'prospect_contacts' "
        "AND column_name IN ('hubspot_push_hash', 'hubspot_pushed_at')"
    )
    return cur.fetchone()["n"] == 2


# --------------------------------------------------------------------------- #
# Valor del Hub -> valor de HubSpot
# --------------------------------------------------------------------------- #
class _Owners:
    """email -> owner id de HubSpot (sólo activos: no se asigna un contacto a alguien que se fue)."""

    def __init__(self, client: HubSpotClient):
        self.client, self.cache = client, {}

    def id_of(self, email: str):
        e = (email or "").strip().lower()
        if e not in self.cache:
            try:
                self.cache[e] = self.client.get_owner_id_by_email(e)
            except HubSpotError:
                self.cache[e] = None
        return self.cache[e]


def to_hubspot(meta: dict | None, ftype: str | None, value, owners: _Owners):
    """(valor para la API, None) o (None, motivo de rechazo)."""
    meta = meta or {}
    if value is None or value == "" or value == []:
        return None, "vacío"
    if ftype == "user":
        oid = owners.id_of(str(value))
        return (oid, None) if oid else (None, f"owner sin usuario activo en HubSpot: {value}")
    if meta.get("fieldType") == "booleancheckbox" or ftype == "bool":
        if isinstance(value, bool):
            return ("true" if value else "false"), None
        return ("true" if str(value).strip().lower() in ("true", "1", "yes", "si", "sí") else "false"), None
    if meta.get("type") == "enumeration" and meta.get("options"):
        parts = value if isinstance(value, (list, tuple)) else [p for p in str(value).split(";")]
        out = []
        for p in (str(x).strip() for x in parts):
            if not p:
                continue
            hit = next((o["value"] for o in meta["options"]
                        if str(o.get("value") or "").strip().lower() == p.lower()
                        or str(o.get("label") or "").strip().lower() == p.lower()), None)
            if hit is None:
                return None, f"opción que HubSpot no tiene: {p}"
            out.append(str(hit))
        return (";".join(out) or None), None
    if meta.get("type") == "date" or ftype == "date":
        if isinstance(value, datetime):
            return value.date().isoformat(), None
        if isinstance(value, date):
            return value.isoformat(), None
        return str(value)[:10], None
    if meta.get("type") == "datetime" or ftype == "datetime":
        dt = value if isinstance(value, datetime) else parse_datetime(str(value))
        if dt is None:
            return None, f"fecha-hora ilegible: {value}"
        if dt.tzinfo is None:
            from prospecting.hubspot_compare import _AR
            dt = dt.replace(tzinfo=_AR)
        return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.000Z"), None
    if isinstance(value, (list, tuple)):
        return ";".join(str(x) for x in value), None
    if ftype == "url":
        # HubSpot rechaza el registro entero (INVALID_URL) si falta el protocolo, y el Hub
        # guarda «getlawbox.com» tal cual se tipeó (2026-12-02).
        text = str(value).strip()
        if text and "://" not in text:
            text = "https://" + text
        return text, None
    return str(value), None


def _fingerprint(row: dict) -> str:
    vals = {k: _norm(row.get(k), (CONTACT_FIELDS_BY_KEY.get(k) or {}).get("type")) for k in PUSH_KEYS}
    return hashlib.sha1(json.dumps(vals, sort_keys=True).encode()).hexdigest()


def _is_scope_error(exc) -> bool:
    s = str(exc)
    return " 403 " in s or "MISSING_SCOPES" in s


def _hs_message(exc) -> str:
    s = str(exc)
    i = s.find("{")
    if i >= 0:
        try:
            return (json.loads(s[i:]).get("message") or s)[:300]
        except ValueError:
            pass
    return s[:300]


# --------------------------------------------------------------------------- #
# Corrida
# --------------------------------------------------------------------------- #
def push(conn, client: HubSpotClient | None = None, *, dry_run: bool = True, contact_id: int | None = None,
         limit: int = 500, log=None) -> dict:
    """Manda a HubSpot los contactos que cambiaron. En seco: no escribe en ningún lado y devuelve
    lo que mandaría. Nunca levanta: un error de un contacto queda en `errores`."""
    from psycopg2.extras import RealDictCursor

    forced_dry = not dry_run and not push_enabled()
    dry_run = dry_run or forced_dry
    client = client or HubSpotClient()
    cur = conn.cursor(cursor_factory=RealDictCursor)
    stats, rejected = Counter(), Counter()
    sample, errors = [], []
    try:
        if not dry_run:
            _ensure_contact_push_columns(cur)
            conn.commit()
        has_cols = _has_push_columns(cur)
        mapping = hs_contacts.load_mapping(cur, client)
        keys = [k for k in PUSH_KEYS if k in mapping.fields and k not in NEVER]
        props = sorted({p for k in keys for p in mapping.fields[k]} | {"email"})
        owners = _Owners(client)

        cols = _columns(cur, "prospect_contacts")
        where, args = ["NOT is_dummy"], []
        if contact_id:
            where.append("id = %s")
            args.append(int(contact_id))
        else:
            where.append("NULLIF(BTRIM(email), '') IS NOT NULL")
            where.append("LOWER(email) NOT LIKE %s AND LOWER(email) NOT LIKE %s")
            args += ["%" + INTERNAL_DOMAIN, "%" + INTERNAL_SUBDOMAIN]
            if has_cols:
                where.append("(hubspot_pushed_at IS NULL OR updated_at > hubspot_pushed_at)")
        cur.execute(f"SELECT {cols}, hubspot_seen AS _seen FROM prospect_contacts WHERE {' AND '.join(where)} "
                    f"ORDER BY updated_at DESC LIMIT %s", args + [int(limit)])
        rows = []
        for x in cur.fetchall():
            x = dict(x)
            seen = x.pop("_seen", None)
            fr = store._flatten_contact(x)
            fr["_seen"] = seen if isinstance(seen, dict) else None
            rows.append(fr)
        conn.rollback()  # no dejar la lectura abierta durante las llamadas a HubSpot
        if log:
            log(f"contactos a revisar: {len(rows)}")

        by_id = {str(x["id"]): x for x in client.batch_read(
            "contacts", [r["hubspot_contact_id"] for r in rows if r.get("hubspot_contact_id")], props)}
        emails = [r["email"].strip().lower() for r in rows
                  if r.get("email") and str(r.get("hubspot_contact_id") or "") not in by_id]
        by_email = {}
        for x in client.batch_read("contacts", emails, props, id_property="email"):
            e = ((x.get("properties") or {}).get("email") or "").strip().lower()
            if e:
                by_email[e] = x

        for r in rows:
            email = (r.get("email") or "").strip().lower()
            if is_internal(email):
                stats["omitido: interno"] += 1
                continue
            hid = str(r.get("hubspot_contact_id") or "")
            rec = by_id.get(hid) or (by_email.get(email) if email else None)
            if rec is None and not email:
                stats["omitido: sin email"] += 1
                continue
            if rec is None and hid:
                # Atado a un id que HubSpot ya no tiene (borrado o fusionado allá) y su email
                # tampoco está: alguien lo sacó de HubSpot a propósito. No se recrea; va a la
                # lista para revisar (decisión de la owner, 2026-12-01).
                stats["revisar: id de HubSpot inexistente"] += 1
                if len(sample) < SAMPLE_MAX:
                    sample.append({"contacto": r["id"], "email": r.get("email"), "accion": "revisar",
                                   "hubspot_id": hid, "motivo": "el id ya no existe en HubSpot y el email tampoco"})
                continue
            relink = rec is not None and str(rec["id"]) != hid

            waiting = []
            if rec is not None:
                data = _mapped(mapping, rec)
                hs_raw, hs_invalid, _ = mapping.map(rec)
                send_keys = []
                for d in _diffs(r, data, keys, CONTACT_FIELDS_BY_KEY):
                    if d["tipo"] == "hub_vacio":
                        continue  # un vacío del Hub no borra nada en HubSpot
                    if d["tipo"] == "distinto" and d["campo"] in CONTACT_FILL_ONLY:
                        stats[f"se respeta HubSpot: {d['campo']}"] += 1
                        continue
                    k = d["campo"]
                    if k in hs_raw and k not in hs_invalid and hubspot_moved(
                            r["_seen"], k, hs_contacts._enc_any(hs_raw[k]), hs_contacts._enc_any(r.get(k))):
                        stats[f"espera al sync (cambió en HubSpot): {k}"] += 1
                        waiting.append(k)
                        continue
                    send_keys.append(k)
            else:
                send_keys = [k for k in keys if r.get(k) not in (None, "", [])]
            payload, why_not, sent = {}, {}, []
            for k in send_keys:
                prop = mapping.fields[k][0]
                val, why = to_hubspot(mapping.meta.get(prop), (CONTACT_FIELDS_BY_KEY.get(k) or {}).get("type"),
                                      r.get(k), owners)
                if why:
                    why_not[k] = why
                    rejected[f"{k}: {why}"] += 1
                else:
                    payload[prop] = val
                    sent.append(k)

            action = "crear" if rec is None else ("actualizar" if payload else "sin_cambios")
            if relink:
                action += " + atar"
            stats[action] += 1
            if len(sample) < SAMPLE_MAX and action != "sin_cambios":
                sample.append({"contacto": r["id"], "email": r.get("email"), "accion": action,
                               "hubspot_id": rec["id"] if rec else None, "propiedades": payload,
                               "no_se_mandan": why_not or None, "espera_al_sync": waiting or None})
            if dry_run:
                continue

            sent_seen = {k: hs_contacts._enc_any(r.get(k)) for k in sent}
            try:
                new_id = str(rec["id"]) if rec else None
                if rec is None:
                    new_id, created = client.create_contact(payload)
                    if not created:
                        stats["crear → ya existía (409, adoptado)"] += 1
                        client.update_contact(new_id, payload)
                elif payload:
                    client.update_contact(new_id, payload)
            except HubSpotError as exc:
                if _is_scope_error(exc):
                    stats["sin_scope"] += 1
                    errors.append({"contacto": r["id"], "error": "sin_scope: falta crm.objects.contacts.write"})
                    break  # todos los demás fallarían igual
                stats["error"] += 1
                errors.append({"contacto": r["id"], "email": r.get("email"), "error": _hs_message(exc)})
                continue
            except Exception as exc:  # noqa: BLE001
                logging.exception("push de contacto %s", r["id"])
                stats["error"] += 1
                errors.append({"contacto": r["id"], "error": str(exc)[:300]})
                continue
            # La foto pasa a ser lo que se acaba de escribir: si no, la vuelta siguiente vería
            # su propio envío como «cambió en HubSpot» y frenaría (o el sync lo revertiría si
            # el Hub volvió a cambiar en el medio).
            cur.execute(
                "UPDATE prospect_contacts SET hubspot_contact_id = %s, hubspot_push_hash = %s, "
                # Con algo «en espera al sync» no se sella: la vuelta siguiente lo vuelve a mirar.
                "hubspot_pushed_at = CASE WHEN %s THEN hubspot_pushed_at ELSE NOW() END, "
                "hubspot_seen = CASE WHEN %s::jsonb = '{}'::jsonb THEN hubspot_seen "
                "ELSE COALESCE(hubspot_seen, '{}'::jsonb) || %s::jsonb END WHERE id = %s",
                (new_id, _fingerprint(r), bool(waiting), Json(sent_seen), Json(sent_seen), r["id"]),
            )
            conn.commit()
    except Exception as exc:  # noqa: BLE001
        conn.rollback()
        logging.exception("push de contactos a HubSpot")
        errors.append({"error": str(exc)[:300]})
    finally:
        try:
            conn.rollback()
        except Exception:  # noqa: BLE001
            pass
        cur.close()

    return {
        "dry_run": dry_run,
        "forzado_en_seco": forced_dry or None,
        "habilitado": push_enabled(),
        "resumen": dict(stats),
        "rechazados": dict(rejected.most_common(30)),
        "errores": errors[:50],
        "muestra": sample,
    }
