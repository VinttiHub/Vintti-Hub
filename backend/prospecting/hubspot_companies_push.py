"""Empresas Hub → HubSpot (2026-12-02). Mismo molde que `hubspot_contacts_push.py` y
`hubspot_deals_push.py`.

Los BDRs trabajan las empresas sólo en el Hub (status, owner, start date, semana…), y
HubSpot quedaba con la foto vieja (auditoría 2026-12-01: 3.505 Prospecting Status distintos,
2.073 Prospecting Owner vacíos en HubSpot). La owner pidió que también estén alineadas.

Reglas:
- `HUB_WINS` (lo que se trabaja en el Hub: Prospecting y las propiedades editables del
  2026-12-01): el Hub pisa. Todo lo demás (`FILL_ONLY`: datos de la empresa que vienen de Clay
  en el Hub y del enriquecimiento de HubSpot allá) sólo rellena lo que HubSpot tiene vacío.
- **Un vacío en el Hub no borra nada en HubSpot** (igual que contactos/negocios). En particular
  un Prospecting Owner vacío no saca al de HubSpot: sale contado en el resumen.
- Size NO viaja: en HubSpot es un número de empleados y en el Hub un rango (no se inventa).
  Lead Source «HubSpot» tampoco (es una etiqueta interna del Hub).
- Prospecting Owner HubSpot es una propiedad de tipo owner (guarda el owner id): el email del
  Hub se traduce por email del owner o, si no, por el nombre del BDR (como `OwnerResolver`).
- Valores que HubSpot no acepta (opción inexistente, p. ej. Industry de Clay) no se mandan:
  `rechazados`, y el resto de la empresa viaja igual.
- Sólo viaja lo que difiere: se lee la empresa de HubSpot y se compara en el idioma del Hub.
- **Lo que cambió en HubSpot y el sync todavía no trajo no se pisa** (`hubspot_moved` contra
  la foto del sync, `hubspot_seen` o `raw_payload`): `espera al sync` (2026-12-07). Después de
  escribir, la foto pasa a ser lo enviado.
  Actualiza de a 100 (`batch/update`); si el lote falla, una por una.
- Empresa sin id: se busca por dominio en HubSpot; libre → se ata; atada a otra empresa del Hub
  → `revisar`; nada → se crea. Sin dominio no se crea (HubSpot deduplica por dominio).
- Qué empresas mira: `updated_at > hubspot_pushed_at` o nunca enviadas, de a `limit` (primero
  las que cambiaron después de un envío). El sello es el `updated_at` leído, no NOW(): una
  edición durante la corrida no se pierde.
- Apagado por defecto: sin `HUBSPOT_COMPANY_PUSH_ENABLED=true` siempre corre en seco.

Lo usan `POST /prospecting/hubspot/companies/push` y `scripts/push_companies_to_hubspot.py`.
"""
from __future__ import annotations

import json
import logging
import os
from collections import Counter

from prospecting import company_merge
from prospecting import hubspot_companies as hs_companies
from prospecting import store
from prospecting.hubspot_compare import _diffs, hubspot_moved
from prospecting.hubspot_contacts_push import _hs_message, _is_scope_error, to_hubspot
from utils.hubspot import HubSpotClient, HubSpotError

HUB_WINS = {
    "prospecting_status", "prospecting_owner_email", "prospecting_start_date", "week_label",
    "not_icp_reason", "tier",
    "phone", "address", "zip", "annual_revenue", "timezone", "origin", "tipo_de_vacantes_abiertas",
}
FILL_ONLY = {
    "name", "website", "linkedin_url", "description", "industry", "city", "state", "country",
    "founded_year", "keywords", "technologies", "open_jobs", "remote_jobs", "lead_source",
}
NEVER = {"size", "domain", "hubspot_company_id", "job_types"}
# Propiedades de empresa creadas el 2026-12-01 (viven en `props`): campo del Hub -> propiedad.
PROPS = {"phone": "phone", "address": "address", "zip": "zip", "annual_revenue": "annualrevenue",
         "timezone": "timezone", "origin": "origin", "tipo_de_vacantes_abiertas": "tipo_de_vacantes_abiertas"}
TYPES = {"prospecting_start_date": "date", "open_jobs": "number", "annual_revenue": "number"}
INTERNAL_LEAD_SOURCES = {"hubspot"}
SAMPLE_MAX = 60
BATCH = 100

_SCHEMA_READY = False


def push_enabled() -> bool:
    return (os.environ.get("HUBSPOT_COMPANY_PUSH_ENABLED") or "").strip().lower() in ("1", "true", "yes")


def _ensure_columns(cur) -> None:
    global _SCHEMA_READY
    if _SCHEMA_READY:
        return
    cur.execute("SELECT 1 FROM information_schema.columns WHERE table_name = 'prospect_companies' "
                "AND column_name = 'hubspot_pushed_at'")
    if not cur.fetchone():
        # 165 k filas: ADD COLUMN sin default es sólo metadata, pero pide un lock exclusivo.
        cur.execute("SET LOCAL lock_timeout = '10s'")
        cur.execute("ALTER TABLE prospect_companies ADD COLUMN IF NOT EXISTS hubspot_pushed_at TIMESTAMPTZ")
    _SCHEMA_READY = True


def _has_column(cur) -> bool:
    cur.execute("SELECT 1 FROM information_schema.columns WHERE table_name = 'prospect_companies' "
                "AND column_name = 'hubspot_pushed_at'")
    return bool(cur.fetchone())


class _OwnerIds:
    """email de BDR del Hub -> owner id de HubSpot (por email; si no, por nombre)."""

    def __init__(self, owners: dict, bdrs: list[dict]):
        self.by_email = {str(o.get("email") or "").lower(): oid for oid, o in owners.items() if o.get("email")}
        self.by_name: dict = {}
        for oid, o in owners.items():
            k = store._norm_key(o.get("name") or "")
            if k:
                self.by_name[k] = None if k in self.by_name else oid
        self.bdr_name = {str(b.get("email") or "").lower(): b.get("name") for b in bdrs}

    def id_of(self, email: str):
        e = (email or "").strip().lower()
        if e in self.by_email:
            return self.by_email[e]
        return self.by_name.get(store._norm_key(self.bdr_name.get(e) or ""))


class _Ctx:
    def __init__(self, cur, client: HubSpotClient):
        self.mapping, owner_prop, metas = hs_companies.resolve_mapping(client)
        owners = client.list_owners()
        bdrs = store.list_bdrs(cur)
        self.owner = hs_companies.OwnerResolver(owner_prop, owners, bdrs)
        self.owner_prop = owner_prop["name"]
        self.owner_ids = _OwnerIds(owners, bdrs)
        self.meta = {m["name"]: m for m in metas}
        # campo del Hub -> propiedad de HubSpot a la que se escribe (la primera del mapeo)
        self.target = {c: pl[0] for c, pl in self.mapping.items() if c not in NEVER}
        self.target["prospecting_owner_email"] = self.owner_prop
        self.target.update({k: p for k, p in PROPS.items() if p in self.meta})
        self.target = {c: p for c, p in self.target.items() if self._writable(p)}
        self.keys = [c for c in self.target if c in HUB_WINS or c in FILL_ONLY]
        # Los campos que compara el sync entrante (la foto `hubspot_seen` es por éstos).
        self.sync_fields = hs_companies.sync_fields(self.mapping)
        self.props = sorted({p for c in self.keys for p in (self.mapping.get(c) or [self.target[c]])}
                            | {self.owner_prop, "domain", "name"})

    def _writable(self, prop: str) -> bool:
        m = self.meta.get(prop) or {}
        return not (m.get("calculated") or (m.get("modificationMetadata") or {}).get("readOnlyValue"))

    def baseline(self, r: dict) -> dict:
        """La última foto de HubSpot de esta empresa, igual que la arma el sync entrante."""
        return hs_companies._baseline({"hubspot_seen": r.get("_seen"), "raw_payload": r.get("_raw"),
                                       "hubspot_company_id": r.get("hubspot_company_id")},
                                      self.mapping, self.owner, self.sync_fields)

    def moved(self, r: dict, rec: dict) -> list[str]:
        """Campos que cambiaron en HubSpot desde la foto y el sync todavía no trajo. Con el sync
        de empresas apagado nadie los va a traer: no se espera nada, gana el Hub."""
        if not hs_companies.COMPANY_SYNC_ENABLED:
            return []
        base = r.setdefault("_base", self.baseline(r))
        if not base:
            return []
        raw, _ = hs_companies.map_company(rec, self.mapping, self.owner)
        invalid = raw.get("_invalid") or set()
        return [k for k in self.sync_fields if k not in invalid
                and hubspot_moved(base, k, hs_companies._enc(raw.get(k)), hs_companies._enc(r.get(k)))]

    def in_hub_language(self, rec: dict) -> dict:
        data, _ = hs_companies.map_company(rec, self.mapping, self.owner)
        p = rec.get("properties") or {}
        for k in data.get("_invalid") or ():
            raw = str(p.get((self.mapping.get(k) or [self.owner_prop])[0]) or "")
            email = self.owner.describe(raw)[0] if k == "prospecting_owner_email" and raw else None
            data[k] = email.lower() if email and "@" in email else f"(sin traducir) {raw}"
        for k, prop in PROPS.items():
            data[k] = p.get(prop) or None
        return data

    def value(self, key: str, v):
        """(valor para la API, None) o (None, motivo)."""
        if key == "prospecting_owner_email":
            oid = self.owner_ids.id_of(str(v))
            return (oid, None) if oid else (None, f"BDR sin owner activo en HubSpot: {v}")
        if key == "lead_source" and str(v).strip().lower() in INTERNAL_LEAD_SOURCES:
            return None, "etiqueta interna"
        return to_hubspot(self.meta.get(self.target[key]), TYPES.get(key), v, None)


# --------------------------------------------------------------------------- #
# Corrida
# --------------------------------------------------------------------------- #
def _load(cur, company_id: int | None, has_col: bool, limit: int) -> list[dict]:
    cols = ", ".join(["id", "props", "updated_at", "hubspot_seen AS _seen", "raw_payload AS _raw"]
                     + [c for c in hs_companies.COLS])
    where, args = ["NOT is_dummy"], []
    if company_id:
        where.append("id = %s")
        args.append(int(company_id))
        order = ""
    elif has_col:
        where.append("(hubspot_pushed_at IS NULL OR updated_at > hubspot_pushed_at)")
        # Primero lo que cambió después de un envío; después las nunca enviadas.
        order = "ORDER BY (hubspot_pushed_at IS NULL), updated_at DESC"
    else:
        order = "ORDER BY updated_at DESC"
    cur.execute(f"SELECT {cols} FROM prospect_companies WHERE {' AND '.join(where)} {order} LIMIT %s",
                args + [int(limit)])
    out = []
    for x in cur.fetchall():
        x = dict(x)
        seen, raw = x.pop("_seen", None), x.pop("_raw", None)
        r = store.flatten_company(x)
        r["_seen"] = seen if isinstance(seen, dict) else None
        r["_raw"] = raw if isinstance(raw, dict) else None
        out.append(r)
    return out


def push(conn, client: HubSpotClient | None = None, *, dry_run: bool = True, company_id: int | None = None,
         limit: int = 2000, log=None) -> dict:
    """Manda a HubSpot las empresas que cambiaron. Nunca levanta."""
    from psycopg2.extras import RealDictCursor

    forced_dry = not dry_run and not push_enabled()
    dry_run = dry_run or forced_dry
    client = client or HubSpotClient()
    cur = conn.cursor(cursor_factory=RealDictCursor)
    stats, rejected, respected, by_field = Counter(), Counter(), Counter(), Counter()
    sample, errors = [], []
    try:
        if not dry_run:
            _ensure_columns(cur)
            conn.commit()
        has_col = _has_column(cur)
        ctx = _Ctx(cur, client)
        rows = _load(cur, company_id, has_col, limit)
        conn.rollback()  # no dejar la lectura abierta durante las llamadas a HubSpot
        if log:
            log(f"empresas a revisar: {len(rows)}")

        linked = [r for r in rows if r.get("hubspot_company_id")]
        by_id = {}
        ids = [str(r["hubspot_company_id"]) for r in linked]
        for i in range(0, len(ids), 1000):
            by_id.update({str(x["id"]): x for x in client.batch_read("companies", ids[i:i + 1000], ctx.props)})
            if log:
                log(f"  leídas en HubSpot: {len(by_id)}")

        updates, stamps, creates = [], [], []
        for r in rows:
            hid = str(r.get("hubspot_company_id") or "")
            line = {"empresa": r["id"], "nombre": r.get("name"), "dominio": r.get("domain")}
            if not hid:
                if not r.get("domain"):
                    stats["omitida: sin id ni dominio"] += 1
                    continue
                creates.append(r)
                continue
            rec = by_id.get(hid)
            if rec is None:
                stats["revisar: id de HubSpot inexistente"] += 1
                _sample(sample, line, accion="revisar", motivo="el id de HubSpot ya no existe (borrada o fusionada)")
                continue
            payload, why_not = _payload(ctx, r, ctx.in_hub_language(rec), stats, rejected, respected,
                                        ctx.moved(r, rec))
            if payload:
                stats["actualizar"] += 1
                updates.append((r, hid, payload))
                _sample(sample, line, accion="actualizar", hubspot_id=hid, propiedades=payload, no_se_mandan=why_not,
                        espera_al_sync=r["_waiting"])
            else:
                stats["sin_cambios"] += 1
                stamps.append(r)

        if creates:
            _plan_creates(ctx, client, cur, creates, stats, rejected, sample, updates)
            conn.rollback()
        by_field = Counter(k for _, _, p in updates for k in p)

        if not dry_run:
            stamps += _send_updates(client, updates, stats, errors)
            created = _send_creates(client, [u for u in updates if u[1] is None], stats, errors)
            created += [(r, r["_adopt"]) for r, _, _ in updates if r.get("_adopt_ok")]
            for r, hid in created:
                cur.execute("UPDATE prospect_companies SET hubspot_company_id = %s WHERE id = %s "
                            "AND NULLIF(hubspot_company_id, '') IS NULL", (hid, r["id"]))
                store.log_event(cur, r["id"], "hubspot_push", None, "hubspot_company_id", None, hid)
                stamps.append(r)
            if stamps:
                from psycopg2.extras import execute_values
                # Con algo «en espera al sync» no se sella: la vuelta siguiente la vuelve a mirar.
                execute_values(cur, "UPDATE prospect_companies p SET hubspot_pushed_at = v.at FROM (VALUES %s) "
                               "AS v(id, at) WHERE p.id = v.id",
                               [(r["id"], r["updated_at"]) for r in stamps if not r.get("_waiting")],
                               page_size=1000)
                # La foto pasa a ser lo que se acaba de escribir (ver hubspot_contacts_push). Sin
                # foto guardada se parte de la misma base que usaría el sync (raw_payload), para
                # no perder la comparación de los demás campos.
                seen_rows = []
                for r in stamps:
                    sent = [k for k in r.get("_sent") or () if k in ctx.sync_fields]
                    if sent:
                        new_seen = dict(r["_seen"] if r.get("_seen") is not None else r.get("_base") or ctx.baseline(r))
                        new_seen.update({k: hs_companies._enc(r.get(k)) for k in sent})
                        seen_rows.append((r["id"], json.dumps(new_seen)))
                if seen_rows:
                    execute_values(cur, "UPDATE prospect_companies p SET hubspot_seen = v.seen::jsonb FROM (VALUES %s) "
                                   "AS v(id, seen) WHERE p.id = v.id", seen_rows, page_size=1000)
            conn.commit()
    except Exception as exc:  # noqa: BLE001
        conn.rollback()
        logging.exception("push de empresas a HubSpot")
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
        "por_campo": dict(by_field.most_common()),
        "se_respeta_hubspot": dict(respected.most_common()),
        "rechazados": dict(rejected.most_common(30)),
        "errores": errors[:50],
        "muestra": sample,
    }


def _payload(ctx: _Ctx, r: dict, hs: dict | None, stats, rejected, respected,
             moved: list[str] | None = None) -> tuple[dict, dict]:
    defs = {k: {"type": TYPES.get(k)} for k in ctx.keys}
    r["_sent"], r["_waiting"] = [], []
    if hs is None:
        send = [k for k in ctx.keys if r.get(k) not in (None, "", [])]
    else:
        send = []
        for d in _diffs(r, hs, ctx.keys, defs):
            if d["tipo"] == "hub_vacio":
                if d["campo"] == "prospecting_owner_email":
                    stats["owner vacío en el Hub y con owner en HubSpot (no se borra)"] += 1
                continue
            if d["tipo"] == "distinto" and d["campo"] in FILL_ONLY:
                respected[d["campo"]] += 1
                continue
            if d["campo"] in (moved or ()):
                # Cambió en HubSpot y el sync todavía no lo trajo: no se pisa (2026-12-07).
                stats[f"espera al sync (cambió en HubSpot): {d['campo']}"] += 1
                r["_waiting"].append(d["campo"])
                continue
            send.append(d["campo"])
    payload, why_not = {}, {}
    for k in send:
        val, why = ctx.value(k, r.get(k))
        if why == "etiqueta interna":
            continue
        if why:
            why_not[k] = why
            rejected[f"{k}: {why}"[:120]] += 1
        else:
            payload[ctx.target[k]] = val
            r["_sent"].append(k)
    return payload, why_not


def _plan_creates(ctx, client, cur, rows, stats, rejected, sample, updates) -> None:
    """Empresas sin id: atar por dominio o crear."""
    domains = sorted({r["domain"].lower() for r in rows})
    found: dict = {}
    for i in range(0, len(domains), 100):
        chunk = domains[i:i + 100]
        after = None
        while True:
            body = {"filterGroups": [{"filters": [{"propertyName": "domain", "operator": "IN", "values": chunk}]}],
                    "properties": ctx.props, "limit": 100}
            if after:
                body["after"] = after
            res = client._request("POST", "/crm/v3/objects/companies/search", json=body)
            for x in res.get("results", []):
                dom = str((x.get("properties") or {}).get("domain") or "").lower()
                found.setdefault(dom, []).append(x)
            after = ((res.get("paging") or {}).get("next") or {}).get("after")
            if not after:
                break
    ids = [str(x["id"]) for lst in found.values() for x in lst]
    bound = {}
    if ids:
        cur.execute("SELECT id, hubspot_company_id FROM prospect_companies WHERE hubspot_company_id = ANY(%s)", (ids,))
        bound = {**company_merge.merged_ids(cur, ids), **{str(x["hubspot_company_id"]): x["id"] for x in cur.fetchall()}}
    for r in rows:
        line = {"empresa": r["id"], "nombre": r.get("name"), "dominio": r.get("domain")}
        cands = found.get(r["domain"].lower()) or []
        if company_merge.is_shared(r["domain"]):  # linktr.ee: sólo si además se llama igual
            cands = [x for x in cands if company_merge.norm_name((x.get("properties") or {}).get("name"))
                     == company_merge.norm_name(r.get("name"))]
        free = [x for x in cands if str(x["id"]) not in bound]
        if cands and not free:
            stats["revisar: el dominio ya es de otra empresa del Hub"] += 1
            _sample(sample, line, accion="revisar", motivo=f"HubSpot {cands[0]['id']} ya es la empresa {bound[str(cands[0]['id'])]} del Hub")
            continue
        if free:
            rec = sorted(free, key=lambda x: x["id"])[0]
            payload, why_not = _payload(ctx, r, ctx.in_hub_language(rec), stats, rejected, Counter())
            stats["atar"] += 1
            r["_adopt"] = str(rec["id"])
            updates.append((r, str(rec["id"]), payload))
            _sample(sample, line, accion="atar", hubspot_id=str(rec["id"]), propiedades=payload, no_se_mandan=why_not)
            continue
        payload, why_not = _payload(ctx, r, None, stats, rejected, Counter())
        payload["domain"] = r["domain"]
        payload.setdefault("name", r.get("name") or r["domain"])
        stats["crear"] += 1
        updates.append((r, None, payload))
        _sample(sample, line, accion="crear", propiedades=payload, no_se_mandan=why_not)


def _send_updates(client, updates, stats, errors) -> list[dict]:
    """PATCH en lotes de 100 (las atadas por dominio también). Devuelve las filas a sellar."""
    done = []
    todo = [(r, hid, p) for r, hid, p in updates if hid]
    for r, hid, p in todo:
        if r.get("_adopt"):
            r["_adopt_ok"] = False
    for i in range(0, len(todo), BATCH):
        chunk = todo[i:i + BATCH]
        with_props = [(r, hid, p) for r, hid, p in chunk if p]
        try:
            if with_props:
                client.batch_update("companies", [(hid, p) for _, hid, p in with_props])
            ok = chunk
        except HubSpotError as exc:
            if _is_scope_error(exc):
                stats["sin_scope"] += 1
                errors.append({"error": "sin_scope: falta crm.objects.companies.write"})
                return done
            ok = [x for x in chunk if not x[2]]
            for r, hid, p in with_props:  # el lote falló entero: una por una
                try:
                    client.update_company(hid, p)
                    ok.append((r, hid, p))
                except HubSpotError as e1:
                    stats["error"] += 1
                    errors.append({"empresa": r["id"], "hubspot_id": hid, "error": _hs_message(e1)})
        for r, hid, _ in ok:
            if r.get("_adopt"):
                r["_adopt_ok"] = True
            else:
                done.append(r)
    return done


def _send_creates(client, creates, stats, errors) -> list[tuple]:
    out = []
    for r, _, p in creates:
        try:
            out.append((r, client.create_company(p)))
        except HubSpotError as exc:
            if _is_scope_error(exc):
                stats["sin_scope"] += 1
                errors.append({"error": "sin_scope: falta crm.objects.companies.write"})
                break
            stats["error"] += 1
            errors.append({"empresa": r["id"], "dominio": r.get("domain"), "error": _hs_message(exc)})
    return out


def _sample(sample: list, line: dict, **extra) -> None:
    if len(sample) < SAMPLE_MAX:
        sample.append({**line, **{k: v for k, v in extra.items() if v not in (None, {}, [])}})
