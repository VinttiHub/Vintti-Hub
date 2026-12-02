"""Auditoría COMPLETA Hub ↔ HubSpot, en los dos sentidos. SÓLO LECTURA (2026-12-01).

Pedido de la owner: «absolutamente TODO tiene que estar alineado». `hubspot_compare.py` mira
los ~15 campos que leen los dashboards; esto mira todo:

1. Registros que están de un lado y no del otro (contactos, empresas, negocios de los dos
   pipelines). Lo eliminado a propósito en el Hub (`prospect_deleted_records`) no cuenta.
2. TODOS los campos mapeados (los que el sync entrante sabe traducir): hub vacío / HubSpot
   vacío / distinto, campo por campo.
3. Propiedades EDITABLES de HubSpot con datos que **no tienen campo en el Hub** (ciudad, país,
   lifecycle stage…): cuántos registros las tienen. Ése es el dato que hoy se pierde.
4. Asociaciones: empresa primaria del contacto; contactos y empresa de cada negocio.

Recorre HubSpot entero (ids con el GET de lista, propiedades con `batch_read` en POST: la lista
de propiedades no entra en una URL). Empresas son ~165 k: tarda. Lo usa
`scripts/audit_hubspot_coverage.py`.
"""
from __future__ import annotations

from collections import Counter, defaultdict

from prospecting import hubspot_companies as hs_companies
from prospecting import hubspot_contacts as hs_contacts
from prospecting import hubspot_deals as hs_deals
from prospecting import store
from prospecting.contact_fields import CONTACT_FIELDS_BY_KEY
from prospecting.deals import _flatten as flatten_deal
from prospecting.hubspot_compare import _columns, _mapped, _norm, _same_key

LINES_PER_FIELD = 300  # tope de líneas de detalle por campo (los conteos son completos)


def _editable(meta: dict) -> bool:
    mm = meta.get("modificationMetadata") or {}
    return not mm.get("readOnlyValue") and not meta.get("calculated") and not meta.get("hidden")


def _iter_ids(client, obj: str, log=None):
    """Todos los ids de un objeto, de a páginas de 100."""
    after, n = None, 0
    while True:
        if obj == "companies":
            recs, after = client.list_companies_page(["hs_object_id"], after=after)
        elif obj == "contacts":
            recs, after = client.list_contacts_page(["hs_object_id"], after=after, associations=None)
        else:
            recs, after = client.list_deals_page(["hs_object_id"], after=after, associations=None)
        ids = [str(r["id"]) for r in recs]
        n += len(ids)
        if log and n % 10000 < 100:
            log(f"  {obj}: {n} ids")
        yield ids
        if not after:
            break


class _Report:
    def __init__(self, obj: str):
        self.obj = obj
        self.counts = Counter()
        self.field = defaultdict(Counter)       # campo -> {hub_vacio, hubspot_vacio, distinto}
        self.unmapped = Counter()               # propiedad sin campo en el Hub -> registros con valor
        self.lines: list[dict] = []
        self._per_field = Counter()
        self.only_hs: list[dict] = []
        self.only_hub: list[dict] = []

    def diff(self, rid, hs_id, name, campo, a, b):
        kind = "hubspot_vacio" if b is None else "hub_vacio" if a is None else "distinto"
        self.field[campo][kind] += 1
        if self._per_field[(campo, kind)] < LINES_PER_FIELD:
            self._per_field[(campo, kind)] += 1
            self.lines.append({"objeto": self.obj, "hub_id": rid, "hubspot_id": hs_id, "nombre": name,
                               "campo": campo, "tipo": kind, "hub": a, "hubspot": b})

    def out(self, labels: dict) -> dict:
        return {
            "conteos": dict(self.counts),
            "campos_mapeados": {k: dict(v) for k, v in sorted(self.field.items(), key=lambda x: -sum(x[1].values()))},
            "propiedades_hubspot_sin_campo_en_el_hub": [
                {"propiedad": p, "label": labels.get(p), "registros_con_valor": n}
                for p, n in self.unmapped.most_common()],
            "en_hubspot_no_en_el_hub": self.only_hs[:500],
            "en_el_hub_no_en_hubspot": self.only_hub[:500],
            "lineas": self.lines,
        }


def _compare_fields(rep: _Report, hub: dict, hs: dict, keys, types: dict, rid, hs_id, name):
    for k in keys:
        t = types.get(k)
        a, b = _norm(hub.get(k), t), _norm(hs.get(k), t)
        if _same_key(a) != _same_key(b):
            rep.diff(rid, hs_id, name, k, a, b)


# Owner de HubSpot que ya no está en el Hub: queda en «… anterior (HubSpot)» (2026-12-01).
# Owner vacío en el Hub + ese campo con la misma persona = alineado (el vacío no borra HubSpot).
CONTACT_LEGACY = {"owner_email": "owner_anterior"}
COMPANY_LEGACY = {"prospecting_owner_email": "prospecting_owner_anterior"}


def _apply_legacy(rep: _Report, hub: dict, hs: dict, legacy: dict) -> None:
    for k, lk in legacy.items():
        val, saved = hs.get(k), (hub.get(lk) or "").casefold()
        if hub.get(k) in (None, "") and val and saved:
            v = str(val).casefold().replace("(sin traducir) ", "")
            if v and v in saved:
                hs[k] = None
                rep.counts[f"{k}: owner anterior guardado (alineado)"] += 1


def _unmapped_count(rep: _Report, rec: dict, mapped: set, editable: set):
    for p, v in (rec.get("properties") or {}).items():
        if v not in (None, "") and p in editable and p not in mapped:
            rep.unmapped[p] += 1


# --------------------------------------------------------------------------- #
def audit_contacts(cur, client, log=None) -> dict:
    rep = _Report("contacto")
    mapping = hs_contacts.load_mapping(cur, client)
    metas = client.get_properties("contacts")
    labels = {m["name"]: m.get("label") for m in metas}
    editable = {m["name"] for m in metas if _editable(m)}
    mapped = {p for pl in mapping.fields.values() for p in pl}
    keys = list(mapping.fields)
    types = {k: (CONTACT_FIELDS_BY_KEY.get(k) or {}).get("type") for k in keys}
    props = sorted(editable | mapped | {"email", "associatedcompanyid"})

    cur.execute(f"SELECT {_columns(cur, 'prospect_contacts')} FROM prospect_contacts "
                f"WHERE NOT is_dummy")
    hub_rows = [store._flatten_contact(r) for r in cur.fetchall()]
    by_id = {str(r["hubspot_contact_id"]): r for r in hub_rows if r.get("hubspot_contact_id")}
    by_email = {}
    for r in hub_rows:
        if r.get("email"):
            by_email.setdefault(r["email"].strip().lower(), r)
    cur.execute("SELECT id, hubspot_company_id FROM prospect_companies WHERE NOT is_dummy "
                "AND hubspot_company_id IS NOT NULL")
    co_hs = {r["id"]: str(r["hubspot_company_id"]) for r in cur.fetchall()}
    deleted = set()
    cur.execute("SELECT hubspot_id, email FROM prospect_deleted_records WHERE object = 'contact'")
    for d in cur.fetchall():
        deleted.add(str(d["hubspot_id"] or ""))
        deleted.add((d["email"] or "").lower())
    cur.execute("SELECT hubspot_contact_id FROM prospect_contacts WHERE is_dummy AND hubspot_contact_id IS NOT NULL")
    dummy_ids = {str(r["hubspot_contact_id"]) for r in cur.fetchall()}
    cur.connection.rollback()

    seen_hub = set()
    for ids in _iter_ids(client, "contacts", log):
        for rec in client.batch_read("contacts", ids, props):
            rep.counts["hubspot_total"] += 1
            hs_id = str(rec["id"])
            p = rec.get("properties") or {}
            email = (p.get("email") or "").strip().lower()
            row = by_id.get(hs_id) or (by_email.get(email) if email else None)
            _unmapped_count(rep, rec, mapped, editable)
            if row is None:
                if hs_id in dummy_ids:
                    rep.counts["prueba (dummy en el Hub)"] += 1
                elif hs_id in deleted or (email and email in deleted):
                    rep.counts["eliminado a propósito en el Hub"] += 1
                else:
                    rep.counts["en HubSpot, no en el Hub"] += 1
                    rep.only_hs.append({"hubspot_id": hs_id, "email": email,
                                        "nombre": f"{p.get('firstname') or ''} {p.get('lastname') or ''}".strip(),
                                        "creado": p.get("createdate"), "lead_life": p.get("lead_life")})
                continue
            seen_hub.add(row["id"])
            if str(row.get("hubspot_contact_id") or "") != hs_id:
                rep.counts["atado por email, no por id"] += 1
            data = _mapped(mapping, rec)
            _apply_legacy(rep, row, data, CONTACT_LEGACY)
            _compare_fields(rep, row, data, keys, types, row["id"], hs_id, row.get("name"))
            hub_co = co_hs.get(row.get("company_id"))
            hs_co = str(p.get("associatedcompanyid") or "") or None
            if (hub_co or None) != hs_co:
                rep.diff(row["id"], hs_id, row.get("name"), "empresa asociada", hub_co, hs_co)
    for r in hub_rows:
        if r["id"] not in seen_hub:
            email = (r.get("email") or "").lower()
            if email.endswith("@vintti.com"):
                continue
            rep.counts["en el Hub, no en HubSpot"] += 1
            rep.only_hub.append({"hub_id": r["id"], "email": r.get("email"), "nombre": r.get("name"),
                                 "hubspot_id_guardado": r.get("hubspot_contact_id"),
                                 "lead_life": r.get("lead_life")})
    rep.counts["hub_total"] = len(hub_rows)
    return rep.out(labels)


# --------------------------------------------------------------------------- #
def audit_deals(cur, client, log=None) -> dict:
    rep = _Report("negocio")
    mapping = hs_deals.load_mapping(cur, client)
    metas = client.get_properties("deals")
    labels = {m["name"]: m.get("label") for m in metas}
    editable = {m["name"] for m in metas if _editable(m)}
    mapped = {p for pl in mapping.fields.values() for p in pl} | {"pipeline", "dealstage"}
    keys = list(mapping.fields)
    types = {k: (mapping.defs.get(k) or {}).get("type") for k in keys}
    props = sorted(editable | mapped)
    stage_index = hs_deals._stage_index(cur)
    pipelines = {pid for pid, _ in stage_index}

    cur.execute("SELECT * FROM prospect_deals WHERE NOT is_dummy")
    hub_rows = [flatten_deal(r) for r in cur.fetchall()]
    by_id = {str(r["hubspot_deal_id"]): r for r in hub_rows if r.get("hubspot_deal_id")}
    cur.execute("SELECT dc.deal_id, ct.hubspot_contact_id FROM prospect_deal_contacts dc "
                "JOIN prospect_contacts ct ON ct.id = dc.contact_id WHERE ct.hubspot_contact_id IS NOT NULL")
    hub_ct = defaultdict(set)
    for r in cur.fetchall():
        hub_ct[r["deal_id"]].add(str(r["hubspot_contact_id"]))
    cur.execute("SELECT id, hubspot_company_id FROM prospect_companies WHERE hubspot_company_id IS NOT NULL")
    co_hs = {r["id"]: str(r["hubspot_company_id"]) for r in cur.fetchall()}
    cur.execute("SELECT hubspot_id FROM prospect_deleted_records WHERE object = 'deal'")
    deleted = {str(r["hubspot_id"]) for r in cur.fetchall() if r["hubspot_id"]}
    cur.execute("SELECT hubspot_deal_id FROM prospect_deals WHERE is_dummy AND hubspot_deal_id IS NOT NULL")
    dummy_ids = {str(r["hubspot_deal_id"]) for r in cur.fetchall()}
    cur.connection.rollback()

    seen = set()
    all_recs = []
    for ids in _iter_ids(client, "deals", log):
        all_recs.extend(client.batch_read("deals", ids, props))
    assoc_ct = client.batch_associations("deals", "contacts", [r["id"] for r in all_recs])
    assoc_co = client.batch_associations("deals", "companies", [r["id"] for r in all_recs])
    for rec in all_recs:
        p = rec.get("properties") or {}
        if str(p.get("pipeline") or "") not in pipelines:
            rep.counts["otro pipeline (no se sigue)"] += 1
            continue
        rep.counts["hubspot_total (2 pipelines)"] += 1
        hs_id = str(rec["id"])
        _unmapped_count(rep, rec, mapped, editable)
        row = by_id.get(hs_id)
        if row is None:
            if hs_id in dummy_ids:
                rep.counts["prueba (dummy en el Hub)"] += 1
            elif hs_id in deleted:
                rep.counts["eliminado a propósito en el Hub"] += 1
            else:
                rep.counts["en HubSpot, no en el Hub"] += 1
                st = stage_index.get((str(p.get("pipeline")), str(p.get("dealstage"))))
                rep.only_hs.append({"hubspot_id": hs_id, "nombre": p.get("dealname"),
                                    "etapa": f"{st[0]}:{st[1]}" if st else p.get("dealstage"),
                                    "creado": p.get("createdate")})
            continue
        seen.add(row["id"])
        data = _mapped(mapping, rec)
        _compare_fields(rep, row, data, keys, types, row["id"], hs_id, row.get("name"))
        st = stage_index.get((str(p.get("pipeline")), str(p.get("dealstage"))))
        hs_stage = f"{st[0]}:{st[1]}" if st else f"(otro) {p.get('dealstage')}"
        hub_stage = f"{row['pipeline_key']}:{row['stage_key']}"
        if hs_stage != hub_stage:
            rep.diff(row["id"], hs_id, row.get("name"), "etapa", hub_stage, hs_stage)
        hs_ct = {t for t, _ in assoc_ct.get(hs_id, [])}
        if hub_ct.get(row["id"], set()) != hs_ct:
            rep.diff(row["id"], hs_id, row.get("name"), "contactos asociados",
                     ", ".join(sorted(hub_ct.get(row["id"], set()))) or None, ", ".join(sorted(hs_ct)) or None)
        hs_co = {t for t, _ in assoc_co.get(hs_id, [])}
        hub_co = co_hs.get(row.get("company_id"))
        if (hub_co is None and hs_co) or (hub_co is not None and hub_co not in hs_co):
            rep.diff(row["id"], hs_id, row.get("name"), "empresa asociada", hub_co, ", ".join(sorted(hs_co)) or None)
    for r in hub_rows:
        if r["id"] not in seen:
            rep.counts["en el Hub, no en HubSpot"] += 1
            rep.only_hub.append({"hub_id": r["id"], "nombre": r.get("name"), "etapa": r.get("stage_key"),
                                 "hubspot_id_guardado": r.get("hubspot_deal_id")})
    rep.counts["hub_total"] = len(hub_rows)
    return rep.out(labels)


# --------------------------------------------------------------------------- #
def audit_companies(cur, client, log=None) -> dict:
    rep = _Report("empresa")
    mapping, owner_prop, metas = hs_companies.resolve_mapping(client)
    owner = hs_companies.OwnerResolver(owner_prop, client.list_owners(), store.list_bdrs(cur))
    labels = {m["name"]: m.get("label") for m in metas}
    editable = {m["name"] for m in metas if _editable(m)}
    # + las propiedades de empresa creadas el 2026-12-01 (props; scripts/backfill_empty_from_hubspot.py).
    mapped = {p for pl in mapping.values() for p in pl} | {owner_prop["name"]} | {
        "phone", "address", "zip", "annualrevenue", "timezone", "origin", "tipo_de_vacantes_abiertas"}
    keys = [c for c in hs_companies.sync_fields(mapping) if c != "prospecting_owner_email"] + ["prospecting_owner_email"]
    types = {"prospecting_start_date": "date", "founded_year": "number", "open_jobs": "number", "remote_jobs": "number"}
    props = sorted(editable | mapped)

    cols = ", ".join(["id", "props", "is_dummy"] + hs_companies.COLS)
    cur.execute(f"SELECT {cols} FROM prospect_companies WHERE hubspot_company_id IS NOT NULL")
    by_id, dummy_ids = {}, set()
    for r in cur.fetchall():
        if r["is_dummy"]:
            dummy_ids.add(str(r["hubspot_company_id"]))
        else:
            by_id[str(r["hubspot_company_id"])] = store.flatten_company(r)
    cur.execute("SELECT COUNT(*) AS n FROM prospect_companies WHERE NOT is_dummy AND hubspot_company_id IS NULL")
    rep.counts["en el Hub sin id de HubSpot (Clay / a mano)"] = cur.fetchone()["n"]
    cur.execute("SELECT hubspot_id FROM prospect_deleted_records WHERE object = 'company'")
    deleted = {str(r["hubspot_id"]) for r in cur.fetchall() if r["hubspot_id"]}
    cur.connection.rollback()
    if log:
        log(f"empresas del Hub con id de HubSpot: {len(by_id)}")

    seen = set()
    for ids in _iter_ids(client, "companies", log):
        for rec in client.batch_read("companies", ids, props):
            rep.counts["hubspot_total"] += 1
            hs_id = str(rec["id"])
            _unmapped_count(rep, rec, mapped, editable)
            row = by_id.get(hs_id)
            if row is None:
                if hs_id in dummy_ids:
                    rep.counts["prueba (dummy en el Hub)"] += 1
                elif hs_id in deleted:
                    rep.counts["eliminado a propósito en el Hub"] += 1
                else:
                    p = rec.get("properties") or {}
                    rep.counts["en HubSpot, no en el Hub"] += 1
                    if len(rep.only_hs) < 500:
                        rep.only_hs.append({"hubspot_id": hs_id, "nombre": p.get("name"), "dominio": p.get("domain"),
                                            "creado": p.get("createdate")})
                continue
            seen.add(hs_id)
            data, _ = hs_companies.map_company(rec, mapping, owner)
            rp = rec.get("properties") or {}
            for k in data.get("_invalid") or ():
                raw = str(rp.get((mapping.get(k) or [owner_prop["name"]])[0]) or "")
                email = owner.describe(raw)[0] if k == "prospecting_owner_email" and raw else None
                data[k] = email.lower() if email and "@" in email else f"(sin traducir) {raw}"
            _apply_legacy(rep, row, data, COMPANY_LEGACY)
            _compare_fields(rep, row, data, keys, types, row["id"], hs_id, row.get("name"))
    missing = [h for h in by_id if h not in seen]
    rep.counts["en el Hub, no en HubSpot (id inexistente)"] = len(missing)
    rep.only_hub = [{"hub_id": by_id[h]["id"], "nombre": by_id[h].get("name"), "hubspot_id_guardado": h}
                    for h in missing[:500]]
    rep.counts["hub_total_con_id"] = len(by_id)
    return rep.out(labels)
