"""Negocios Hub → HubSpot, para Marketing (2026-12-02). Mismo molde que
`hubspot_contacts_push.py`.

Ventas mueve los negocios sólo en el Hub, pero los dashboards de marketing/funnel (MQL → SQL,
SQL → Closed Win, Lost Reasons…) leen los negocios de HubSpot. Esto le manda a HubSpot la
etapa, los campos y las asociaciones de cada negocio del Hub.

Reglas:
- **El Hub gana**, pero **un vacío en el Hub no borra nada en HubSpot**.
- `FILL_ONLY`: fechas «de primera vez» (SQL Date, NDA Sent/Signed, First Deep Dive), Close
  Date, Amount y las que calculaban workflows de HubSpot. Sólo rellenan: pisarlas movería
  SQLs/MQLs viejos de mes en los dashboards (misma regla que Date of Meeting Scheduled en
  contactos). Excepción (2026-12-16): la **SQL Date** pisa a HubSpot si las dos fechas son
  desde el corte del 2026-10-05 (`_sql_date_hub_wins`): una corrección hecha en el Hub
  tiene que llegar a los dashboards de Marketing.
- Sólo viaja lo que difiere (se lee el negocio de HubSpot y se compara en el idioma del Hub,
  `hubspot_compare._diffs`).
- **Lo que cambió en HubSpot (campo o etapa) y el sync todavía no trajo no se pisa**
  (`hubspot_moved` contra `hubspot_seen`): `espera al sync` (2026-12-07). Después de
  escribir, la foto pasa a ser lo enviado.
- **Etapa**: sólo hacia adelante. Nunca sale de Closed Won. No reabre un Closed Lost de
  HubSpot (sale en `revisar`; `REOPEN_LOST`). Si cambió de pipeline, tampoco (revisar).
- **Un solo dueño por campo**: un negocio con oportunidad del hub deja los montos, los datos
  del hire y Signed / Closed Won al push de oportunidades (`utils/hubspot_push_values.py`,
  `OPP_OWNED`). Closed Lost sí viaja desde acá (ver `OPP_STAGES`).
- Negocios de prueba internos (algún contacto @vintti.com) no viajan.
- **Crear** (negocio sin `hubspot_deal_id`): sólo con todos sus contactos ya en HubSpot (si
  falta uno, espera a que lo mande el push de contactos) y con al menos un contacto o una
  empresa para asociarlo. Antes de crear:
    * espera `MIN_AGE_HOURS`: HubSpot todavía crea negocios con sus workflows («Meeting
      Scheduled → Deal created») y el sync entrante los adopta (`hubspot_deals.find_adoptable`);
    * busca en HubSpot un negocio del mismo pipeline asociado a alguno de sus contactos,
      creado a ±`ADOPT_WINDOW_DAYS`: si está y no lo tiene otro negocio del Hub, **se ata** en
      vez de crear; si lo tiene otro negocio del Hub, es un duplicado del Hub y sale en
      `revisar` (no se crea un segundo en HubSpot).
- Asociaciones: se agregan los contactos que faltan (y la empresa si el negocio no tiene
  ninguna en HubSpot). Nunca se borra una asociación.
- Al crear o atar un negocio con oportunidad, la oportunidad recibe el mismo
  `hubspot_deal_id` (si no tenía): si no, el sync de oportunidades crearía otra.
- Huella (`hubspot_push_hash`): sólo se mira un negocio cuyo lado del Hub cambió desde el último
  envío. Efecto externo primero, sello después, commit por negocio.
- Apagado por defecto: sin `HUBSPOT_DEAL_PUSH_ENABLED=true` siempre corre en seco.

Lo usan `POST /prospecting/hubspot/deals/push` y `scripts/push_deals_to_hubspot.py`.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
from collections import Counter
from datetime import datetime, timedelta, timezone

from psycopg2.extras import Json

from prospecting import hubspot_deals as hs_deals
from prospecting.deal_fields import CLOSED_LOST, DEAL_FIELDS, STAGE_RANK
from prospecting.deals import _flatten as flatten_deal
from prospecting.hubspot_compare import _diffs, _mapped, _norm, hubspot_moved, is_internal
from prospecting.hubspot_contacts_push import _hs_message, _is_scope_error, _Owners, to_hubspot
from utils.hubspot import HubSpotClient, HubSpotError
from utils.hubspot_opportunities import SQL_DATE_CUTOVER

# Campos que el push de oportunidades ya manda para los negocios con opp (no pisarse).
OPP_OWNED = {
    "amount", "final_salary", "final_fee", "setup_fee", "role_hired", "price_type", "computer",
    "candidate_start_date", "candidate_end_date", "candidate_address", "candidate_dni",
    "candidate_location", "candidate_signed_date", "close_date", "mkt_collab", "closed_win_date",
}
# Signed / Closed Won viajan con los montos del hire en el push de oportunidades. Closed Lost
# NO: ese push sólo sale al mover la etapa y dejó 53 negocios abiertos en HubSpot con la
# oportunidad perdida (2026-12-02); acá se cierran, con motivo y fecha.
OPP_STAGES = {"signed", "closed_won"}
FILL_ONLY = {
    "close_date", "amount", "sql_date", "nda_sent_date", "nda_signed_date", "first_deep_dive_date",
    "last_deep_dive_deal", "last_closed_win_date",
}
PUSH_KEYS = [f["key"] for f in DEAL_FIELDS]
REOPEN_LOST = False
MIN_AGE_HOURS = 24
ADOPT_WINDOW_DAYS = 14
SAMPLE_MAX = 60
# typeIds de asociación HUBSPOT_DEFINED: deal → contact, deal → company (Primary).
DEAL_TO_CONTACT = 3
DEAL_TO_COMPANY_PRIMARY = 5

_SCHEMA_READY = False


def _sql_date_hub_wins(d: dict) -> bool:
    """SQL Date distinta con las dos fechas desde el corte (2026-10-05): gana el Hub.

    Esos SQL los maneja sólo el Hub, y una corrección hecha ahí tiene que llegar a HubSpot
    (los dashboards de Marketing leen HubSpot). Caso C5 Restaurants / The Type Founders,
    dic-2026: se cargó 2-3 dic, se corrigió a 9 dic en el Hub y HubSpot se quedó con la
    primera. Si alguna es anterior al corte, se respeta HubSpot (historia congelada).
    """
    if d.get("campo") != "sql_date":
        return False
    cut = SQL_DATE_CUTOVER.isoformat()
    hub, hs = str(d.get("hub") or "")[:10], str(d.get("hubspot") or "")[:10]
    return len(hub) == 10 and len(hs) == 10 and hub >= cut and hs >= cut


def push_enabled() -> bool:
    return (os.environ.get("HUBSPOT_DEAL_PUSH_ENABLED") or "").strip().lower() in ("1", "true", "yes")


def _ensure_columns(cur) -> None:
    global _SCHEMA_READY
    if _SCHEMA_READY:
        return
    cur.execute(
        "SELECT column_name FROM information_schema.columns WHERE table_name = 'prospect_deals' "
        "AND column_name IN ('hubspot_push_hash', 'hubspot_pushed_at')"
    )
    have = {r["column_name"] for r in cur.fetchall()}
    cur.execute("SET LOCAL lock_timeout = '10s'")
    if "hubspot_push_hash" not in have:
        cur.execute("ALTER TABLE prospect_deals ADD COLUMN IF NOT EXISTS hubspot_push_hash TEXT")
    if "hubspot_pushed_at" not in have:
        cur.execute("ALTER TABLE prospect_deals ADD COLUMN IF NOT EXISTS hubspot_pushed_at TIMESTAMPTZ")
    _SCHEMA_READY = True


def _has_columns(cur) -> bool:
    cur.execute(
        "SELECT COUNT(*) AS n FROM information_schema.columns WHERE table_name = 'prospect_deals' "
        "AND column_name IN ('hubspot_push_hash', 'hubspot_pushed_at')"
    )
    return cur.fetchone()["n"] == 2


def _fingerprint(r: dict, defs: dict) -> str:
    vals = {k: _norm(r.get(k), (defs.get(k) or {}).get("type")) for k in PUSH_KEYS}
    vals["__stage"] = f"{r['pipeline_key']}:{r['stage_key']}"
    vals["__contacts"] = sorted(str(c["hubspot_contact_id"] or f"hub:{c['contact_id']}") for c in r["_contacts"])
    vals["__company"] = r.get("_hs_company")
    vals["__opp"] = r.get("opportunity_id")
    return hashlib.sha1(json.dumps(vals, sort_keys=True, default=str).encode()).hexdigest()


def _writable(meta: dict | None) -> bool:
    m = meta or {}
    if m.get("calculated") or (m.get("modificationMetadata") or {}).get("readOnlyValue"):
        return False
    return True


def _dt(v):
    try:
        return datetime.fromisoformat(str(v).replace("Z", "+00:00")) if v else None
    except ValueError:
        return None


# --------------------------------------------------------------------------- #
# Etapa
# --------------------------------------------------------------------------- #
def decide_stage(r: dict, hs_stage) -> tuple[str | None, str | None]:
    """(stage id de HubSpot a mandar o None, motivo si no se manda / hay que revisar)."""
    target = r.get("_hs_stage")
    if not target:
        return None, "la etapa del Hub no tiene equivalente en HubSpot"
    if hs_stage is None:
        return None, "revisar: HubSpot lo tiene en una etapa/pipeline que el Hub no sigue"
    hs_pipe, hs_key = hs_stage
    hub_key = r["stage_key"]
    if hs_pipe == r["pipeline_key"] and hs_key == hub_key:
        return None, None
    if hs_pipe != r["pipeline_key"]:
        return None, "revisar: está en otro pipeline en HubSpot"
    if r.get("opportunity_id") and hub_key in OPP_STAGES:
        return None, "lo mueve el push de oportunidades"
    if hs_key == "closed_won":
        return None, "HubSpot ya está en Closed Won: no se toca"
    if hs_key == CLOSED_LOST:
        if REOPEN_LOST:
            return target, None
        return None, "revisar: cerrado perdido en HubSpot y abierto en el Hub"
    if hub_key == CLOSED_LOST:
        return target, None
    r_hub, r_hs = STAGE_RANK.get(hub_key), STAGE_RANK.get(hs_key)
    if r_hub is None or r_hs is None:
        return None, "revisar: etapa sin orden conocido"
    if r_hub < r_hs:
        return None, "HubSpot está más adelante: no retrocede"
    return target, None


# --------------------------------------------------------------------------- #
# Carga
# --------------------------------------------------------------------------- #
def _load(cur, deal_id: int | None) -> list[dict]:
    where, args = ["NOT d.is_dummy", "s.hubspot_pipeline_id IS NOT NULL"], []
    if deal_id:
        where.append("d.id = %s")
        args.append(int(deal_id))
    cur.execute(
        f"""SELECT d.*, s.hubspot_pipeline_id AS _hs_pipeline, s.hubspot_stage_id AS _hs_stage,
                   NULLIF(co.hubspot_company_id, '') AS _hs_company
              FROM prospect_deals d
              JOIN prospect_deal_stages s ON s.pipeline_key = d.pipeline_key AND s.stage_key = d.stage_key
              LEFT JOIN prospect_companies co ON co.id = d.company_id
             WHERE {' AND '.join(where)} ORDER BY d.id""",
        args,
    )
    rows = []
    for raw in cur.fetchall():
        push_hash, pushed_at = raw.get("hubspot_push_hash"), raw.get("hubspot_pushed_at")
        seen = raw.get("hubspot_seen")
        r = flatten_deal(raw)
        r["_push_hash"], r["_pushed_at"] = push_hash, pushed_at
        r["_seen"] = seen if isinstance(seen, dict) else None
        rows.append(r)
    cur.execute(
        "SELECT dc.deal_id, ct.id AS contact_id, NULLIF(ct.hubspot_contact_id, '') AS hubspot_contact_id, ct.email "
        "FROM prospect_deal_contacts dc JOIN prospect_contacts ct ON ct.id = dc.contact_id "
        "WHERE dc.deal_id = ANY(%s) AND NOT ct.is_dummy",
        ([r["id"] for r in rows] or [0],),
    )
    by_deal: dict = {}
    for c in cur.fetchall():
        by_deal.setdefault(c["deal_id"], []).append(dict(c))
    for r in rows:
        r["_contacts"] = by_deal.get(r["id"], [])
    return rows


def _find_existing(client, r: dict, bound: dict, stage_index: dict) -> tuple[dict | None, str | None]:
    """Negocio de HubSpot que ya es éste (mismo pipeline, asociado a un contacto suyo, creado
    cerca). -> (registro libre para atar, id de otro negocio del Hub si ya está tomado)."""
    hs_contacts = [c["hubspot_contact_id"] for c in r["_contacts"] if c["hubspot_contact_id"]]
    if not hs_contacts:
        return None, None
    ids = sorted({d for lst in client.batch_associations("contacts", "deals", hs_contacts).values() for d, _ in lst})
    if not ids:
        return None, None
    created = r.get("created_at")
    best, taken = None, None
    for x in client.batch_read("deals", ids, ["pipeline", "dealstage", "createdate", "dealname"]):
        p = x.get("properties") or {}
        st = stage_index.get((str(p.get("pipeline") or ""), str(p.get("dealstage") or "")))
        if not st or st[0] != r["pipeline_key"]:
            continue
        hc = _dt(p.get("createdate"))
        if created and hc and abs((hc - created).total_seconds()) > ADOPT_WINDOW_DAYS * 86400:
            continue
        hid = str(x["id"])
        if hid in bound and bound[hid] != r["id"]:
            taken = taken or str(bound[hid])
            continue
        if best is None or (hc and _dt((best.get("properties") or {}).get("createdate")) and hc < _dt(best["properties"]["createdate"])):
            best = x
    return best, taken


# --------------------------------------------------------------------------- #
# Corrida
# --------------------------------------------------------------------------- #
def push(conn, client: HubSpotClient | None = None, *, dry_run: bool = True, deal_id: int | None = None,
         limit: int = 300, log=None) -> dict:
    """Manda a HubSpot los negocios del Hub que cambiaron. Nunca levanta."""
    from psycopg2.extras import RealDictCursor

    forced_dry = not dry_run and not push_enabled()
    dry_run = dry_run or forced_dry
    client = client or HubSpotClient()
    cur = conn.cursor(cursor_factory=RealDictCursor)
    stats, rejected = Counter(), Counter()
    sample, errors = [], []
    try:
        if not dry_run:
            _ensure_columns(cur)
            conn.commit()
        has_cols = _has_columns(cur)
        mapping = hs_deals.load_mapping(cur, client)
        defs = mapping.defs
        stage_index = hs_deals._stage_index(cur)
        rows = _load(cur, deal_id)
        cur.execute("SELECT id, hubspot_deal_id FROM prospect_deals WHERE NULLIF(hubspot_deal_id, '') IS NOT NULL")
        bound = {str(x["hubspot_deal_id"]): x["id"] for x in cur.fetchall()}
        conn.rollback()  # no dejar la lectura abierta durante las llamadas a HubSpot

        keys = [k for k in PUSH_KEYS if k in mapping.fields and _writable(mapping.meta.get(mapping.fields[k][0]))]
        props = sorted({p for k in keys for p in mapping.fields[k]} | {"pipeline", "dealstage", "dealname"})
        owners = _Owners(client)
        now = datetime.now(timezone.utc)

        todo = []
        for r in rows:
            r["_fp"] = _fingerprint(r, defs)
            if has_cols and not deal_id and r["_push_hash"] == r["_fp"]:
                stats["sin_cambios_en_el_hub"] += 1
                continue
            todo.append(r)
        todo = todo[: int(limit)]
        if log:
            log(f"negocios a revisar: {len(todo)} de {len(rows)}")

        ids = [r["hubspot_deal_id"] for r in todo if r.get("hubspot_deal_id")]
        by_id = {str(x["id"]): x for x in client.batch_read("deals", ids, props)} if ids else {}
        assoc_ct = client.batch_associations("deals", "contacts", list(by_id)) if by_id else {}
        assoc_co = client.batch_associations("deals", "companies", list(by_id)) if by_id else {}

        for r in todo:
            hid = str(r.get("hubspot_deal_id") or "")
            rec = by_id.get(hid) if hid else None
            missing_ct = [c for c in r["_contacts"] if not c["hubspot_contact_id"]]
            line = {"negocio": r["id"], "nombre": r.get("name"), "etapa": r["stage_key"]}
            adopted = False
            if any(is_internal(c.get("email")) for c in r["_contacts"]):
                stats["omitido: interno (contacto @vintti.com)"] += 1
                continue

            if hid and rec is None:
                stats["revisar: id de HubSpot inexistente"] += 1
                _sample(sample, line, accion="revisar", motivo="el id de HubSpot ya no existe (borrado o fusionado)")
                continue

            if rec is None:
                created = r.get("created_at")
                if created and now - created < timedelta(hours=MIN_AGE_HOURS) and not deal_id:
                    stats["espera: recién creado (HubSpot puede crearlo solo)"] += 1
                    continue
                if missing_ct:
                    stats["espera: contacto todavía sin HubSpot"] += 1
                    _sample(sample, line, accion="espera", motivo=f"{len(missing_ct)} contacto(s) sin id de HubSpot")
                    continue
                if not r["_contacts"] and not r.get("_hs_company"):
                    stats["omitido: sin contacto ni empresa en HubSpot"] += 1
                    _sample(sample, line, accion="omitido", motivo="sin contacto ni empresa para asociarlo")
                    continue
                found, taken = _find_existing(client, r, bound, stage_index)
                if found is None and taken:
                    stats["revisar: duplicado de otro negocio del Hub"] += 1
                    _sample(sample, line, accion="revisar", motivo=f"HubSpot ya tiene este negocio atado al negocio {taken} del Hub")
                    continue
                if found is not None:
                    rec = client.batch_read("deals", [found["id"]], props)[0]
                    hid, adopted = str(rec["id"]), True
                    bound[hid] = r["id"]
                    assoc_ct.update(client.batch_associations("deals", "contacts", [hid]))
                    assoc_co.update(client.batch_associations("deals", "companies", [hid]))

            skip_keys = OPP_OWNED if r.get("opportunity_id") else set()
            payload, why_not, respected, waiting = {}, {}, [], []
            # Recién atado: la foto (si hay) es de otro momento; manda lo de siempre.
            seen = r["_seen"] if not adopted else None
            if rec is not None:
                data = _mapped(mapping, rec)
                hs_raw, hs_invalid, _ = mapping.map(rec)
                send = []
                for d in _diffs(r, data, [k for k in keys if k not in skip_keys], defs):
                    if d["tipo"] == "hub_vacio":
                        continue
                    if d["tipo"] == "distinto" and d["campo"] in FILL_ONLY and not _sql_date_hub_wins(d):
                        respected.append(d["campo"])
                        stats[f"se respeta HubSpot: {d['campo']}"] += 1
                        continue
                    k = d["campo"]
                    if k in hs_raw and k not in hs_invalid and hubspot_moved(
                            seen, k, hs_deals._enc(hs_raw[k]), hs_deals._enc(r.get(k))):
                        stats[f"espera al sync (cambió en HubSpot): {k}"] += 1
                        waiting.append(k)
                        continue
                    if d["tipo"] == "distinto" and k == "sql_date":
                        stats["sql_date corregida (Hub gana)"] += 1
                    send.append(k)
                p = rec.get("properties") or {}
                hs_stage = stage_index.get((str(p.get("pipeline") or ""), str(p.get("dealstage") or "")))
                stage_id, why_stage = decide_stage(r, hs_stage)
                if stage_id and hs_stage and hubspot_moved(
                        seen, hs_deals.STAGE_SEEN, f"{hs_stage[0]}:{hs_stage[1]}",
                        f"{r['pipeline_key']}:{r['stage_key']}"):
                    stage_id, why_stage = None, "espera al sync: la etapa cambió en HubSpot"
                    waiting.append("etapa")
            else:
                send = [k for k in keys if k not in skip_keys and r.get(k) not in (None, "", [])]
                stage_id, why_stage = r["_hs_stage"], None
            sent = []
            for k in send:
                prop = mapping.fields[k][0]
                val, why = to_hubspot(mapping.meta.get(prop), (defs.get(k) or {}).get("type"), r.get(k), owners)
                if why:
                    why_not[k] = why
                    rejected[f"{k}: {why}"] += 1
                else:
                    payload[prop] = val
                    sent.append(k)
            if why_stage:
                stats[f"etapa: {why_stage}"] += 1
            if stage_id:
                payload["dealstage"] = stage_id
                # HubSpot estampa closedate = hoy al entrar a una etapa cerrada: un negocio
                # perdido en abril contaría como perdido este mes. Va la fecha real del Hub.
                lost_on = r.get("closed_lost_date") or r.get("close_date")
                if r["stage_key"] == CLOSED_LOST and lost_on:
                    payload["closedate"] = "%sT12:00:00Z" % str(lost_on)[:10]

            # Asociaciones que faltan (nunca se borra ninguna).
            new_ct, new_co = [], None
            if rec is not None:
                have = {t for t, _ in assoc_ct.get(hid, [])}
                new_ct = sorted({c["hubspot_contact_id"] for c in r["_contacts"] if c["hubspot_contact_id"]} - have)
                if r.get("_hs_company") and not assoc_co.get(hid):
                    new_co = r["_hs_company"]
            if missing_ct:
                stats["contactos que todavía no están en HubSpot (se asocian después)"] += 1

            if rec is None:
                action = "crear"
            elif adopted:
                action = "atar"
            else:
                action = "actualizar" if (payload or new_ct or new_co) else "sin_cambios"
            stats[action] += 1
            if action != "sin_cambios":
                _sample(sample, line, accion=action, hubspot_id=hid or None, propiedades=payload,
                        asociar_contactos=new_ct or None, asociar_empresa=new_co,
                        no_se_mandan=why_not or None, se_respeta_hubspot=respected or None,
                        etapa_no_se_mueve=why_stage, espera_al_sync=waiting or None)
            if dry_run:
                continue

            try:
                if rec is None:
                    payload.setdefault("pipeline", r["_hs_pipeline"])
                    payload.setdefault("dealname", r.get("name") or f"Deal {r['id']}")
                    assocs = [{"to": {"id": c["hubspot_contact_id"]},
                               "types": [{"associationCategory": "HUBSPOT_DEFINED", "associationTypeId": DEAL_TO_CONTACT}]}
                              for c in r["_contacts"]]
                    if r.get("_hs_company"):
                        assocs.append({"to": {"id": r["_hs_company"]},
                                       "types": [{"associationCategory": "HUBSPOT_DEFINED",
                                                  "associationTypeId": DEAL_TO_COMPANY_PRIMARY}]})
                    hid = client.create_deal(payload, assocs)
                    bound[hid] = r["id"]
                else:
                    if payload:
                        client.update_deal(hid, payload)
                    if new_ct:
                        client.associate_default("deals", "contacts", [(hid, c) for c in new_ct])
                    if new_co:
                        client.associate_default("deals", "companies", [(hid, new_co)])
            except HubSpotError as exc:
                if _is_scope_error(exc):
                    stats["sin_scope"] += 1
                    errors.append({"negocio": r["id"], "error": "sin_scope: falta crm.objects.deals.write"})
                    break
                stats["error"] += 1
                errors.append({"negocio": r["id"], "nombre": r.get("name"), "error": _hs_message(exc)})
                continue
            except Exception as exc:  # noqa: BLE001
                logging.exception("push de negocio %s", r["id"])
                stats["error"] += 1
                errors.append({"negocio": r["id"], "error": str(exc)[:300]})
                continue

            try:
                if rec is None or adopted:
                    cur.execute("UPDATE prospect_deals SET hubspot_deal_id = %s WHERE id = %s "
                                "AND NULLIF(hubspot_deal_id, '') IS NULL", (hid, r["id"]))
                    hs_deals.D._log(cur, r, "hubspot_push", None, "hubspot_deal_id", None, hid)
                    if r.get("opportunity_id"):
                        cur.execute("UPDATE opportunity SET hubspot_deal_id = %s WHERE opportunity_id = %s "
                                    "AND NULLIF(hubspot_deal_id, '') IS NULL", (hid, r["opportunity_id"]))
                # Un contacto que todavía no estaba en HubSpot deja la huella sin sellar: se
                # reintenta cuando llegue (y entonces se asocia).
                done = None if missing_ct else r["_fp"]
                # Algo frenado por «espera al sync» no sella la huella: si no, el negocio no se
                # vuelve a mirar hasta que cambie en el Hub (el sync puede no cambiar nada si
                # decide no mover la etapa).
                if waiting:
                    done = None
                # La foto pasa a ser lo que se acaba de escribir (ver hubspot_contacts_push).
                sent_seen = {k: hs_deals._enc(r.get(k)) for k in sent}
                if stage_id:
                    sent_seen[hs_deals.STAGE_SEEN] = f"{r['pipeline_key']}:{r['stage_key']}"
                cur.execute("UPDATE prospect_deals SET hubspot_push_hash = %s, hubspot_pushed_at = NOW(), "
                            "hubspot_seen = CASE WHEN %s::jsonb = '{}'::jsonb THEN hubspot_seen "
                            "ELSE COALESCE(hubspot_seen, '{}'::jsonb) || %s::jsonb END "
                            "WHERE id = %s", (done, Json(sent_seen), Json(sent_seen), r["id"]))
                conn.commit()
            except Exception as exc:  # noqa: BLE001
                conn.rollback()
                logging.exception("sello del push de negocio %s", r["id"])
                errors.append({"negocio": r["id"], "hubspot_id": hid, "error": f"escrito en HubSpot pero no sellado: {exc}"[:300]})
    except Exception as exc:  # noqa: BLE001
        conn.rollback()
        logging.exception("push de negocios a HubSpot")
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


def _sample(sample: list, line: dict, **extra) -> None:
    if len(sample) < SAMPLE_MAX:
        sample.append({**line, **{k: v for k, v in extra.items() if v not in (None, {}, [])}})
