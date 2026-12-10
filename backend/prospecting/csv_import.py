"""Importar empresas desde un CSV (Empresas → «Importar CSV»).

Un BDR sube las empresas que prospectó por su cuenta. Como en HubSpot, cada columna del
archivo se mapea a una propiedad del Hub: el backend sugiere el mapeo (alias, label de la
propiedad o palabra clave) y la persona lo corrige o marca «No importar».

Reglas por fila (decisión de la owner, 2026-11-25):

Match por dominio y, si no hay (o no matchea), por la página de LinkedIn de la empresa
(store.normalize_linkedin_company). Decisión de la owner, 2026-12-07: ideal los dos, pero
con uno u otro la fila se detecta.

- sin website y sin LinkedIn → error (sin ninguno no se sabe si ya existe);
- sin nombre (y no existe) → error;
- dominio o LinkedIn repetido en el mismo archivo → se usa la primera fila;
- en «Registros eliminados» (sólo por dominio: esa tabla no guarda LinkedIn) → salteada;
- no existe → se crea con lo del CSV y el owner;
- existe sin owner, con un owner inactivo o en Recycled → se le asigna el owner (y la
  semana si viene); el resto sólo rellena vacíos;
- existe con owner (otro status) → salteada, el reporte dice de quién es.

Owner: quien sube si es BDR. Quien maneja owners elige un BDR en el desplegable y además
puede mapear una columna «Prospecting Owner» (ID del Hub o email de BDR) para el owner por
fila; la fila sin owner usa el del desplegable.
"""
from __future__ import annotations

import csv
import difflib
import io
import re
import unicodedata

from prospecting import store
from prospecting.constants import FIELDS, STATUS_RECYCLED

MAX_ROWS = 2000
OWNER_KEY = "prospecting_owner"

# Encabezados típicos (Apollo, LinkedIn, Sheets) que no están en store._ALIASES.
_EXTRA_ALIASES = {
    "website_url": "website", "company_website": "website", "web": "website", "sitio_web": "website",
    "dominio": "website", "domain_name": "website", "company_url": "website",
    "empresa": "name", "nombre": "name", "company_name_for_emails": "name", "organization": "name",
    "company_linkedin": "linkedin_url", "linkedin_company_url": "linkedin_url",
    "employees": "size", "employee_count": "size", "empleados": "size", "tamano": "size",
    "industria_de_la_empresa": "industry",
}

# Palabra clave dentro del encabezado → campo (último recurso de la sugerencia).
_KEYWORDS = (
    ("linkedin", "linkedin_url"),
    ("domain", "website"), ("dominio", "website"), ("website", "website"), ("web", "website"), ("url", "website"),
    ("industr", "industry"),
    ("employee", "size"), ("empleado", "size"),
    ("semana", "week_label"), ("week", "week_label"),
    ("lead_source", "lead_source"), ("source", "lead_source"),
    ("country", "country"), ("pais", "country"),
    ("city", "city"), ("ciudad", "city"),
    ("state", "state"), ("provinc", "state"),
    ("descrip", "description"),
    ("company", "name"), ("empresa", "name"),
)
_OWNER_WORDS = ("owner", "codigo", "bdr", "user_id", "hub_id")

# Lo que se carga además de nombre / website / owner / semana / lead source.
EXTRA_FIELDS = ("linkedin_url", "description", "industry", "keywords", "technologies", "job_types",
                "open_jobs", "founded_year", "size", "city", "state", "country", "tier", "remote_jobs")
_BASE_KEYS = ("name", "website") + EXTRA_FIELDS + ("lead_source", "week_label")


def importable_fields(can_owner: bool) -> list[dict]:
    """Propiedades a las que se puede mapear una columna (el desplegable del modal)."""
    by_key = {f["key"]: f for f in FIELDS}
    out = [{"key": k, "label": by_key.get(k, {}).get("label", k)} for k in _BASE_KEYS]
    # Propiedades nuevas de empresa (Configuración → Propiedades).
    out += [{"key": f["key"], "label": f["label"]} for f in FIELDS if f.get("storage") == "props"]
    if can_owner:
        out.append({"key": OWNER_KEY, "label": "Prospecting Owner (ID del Hub o email del BDR)"})
    return out


def read_csv(text: str) -> tuple[list[str], list[dict]]:
    """(encabezados, filas crudas {encabezado: texto}). Tolera BOM y separador `;` o tab."""
    text = (text or "").lstrip("﻿")
    if not text.strip():
        raise ValueError("El archivo está vacío.")
    # Del Sniffer sólo se usa el separador, mirando la fila de encabezados. Con una muestra
    # que corta un texto de varias líneas (Description de Google Sheets) adivinaba
    # doublequote=False: las comillas dobles `""` de adentro del texto partían la celda y
    # cada línea quedaba como una empresa nueva («• Agile Methodology…» sin website).
    first_line = text.split("\n", 1)[0]
    try:
        delimiter = csv.Sniffer().sniff(first_line, delimiters=",;\t").delimiter
    except csv.Error:
        delimiter = ","
    reader = csv.DictReader(io.StringIO(text), dialect=csv.excel, delimiter=delimiter)
    headers = [h for h in (reader.fieldnames or []) if h is not None]
    if not headers:
        raise ValueError("El archivo no tiene encabezados.")
    rows = []
    for raw in reader:
        if not any(isinstance(v, str) and v.strip() for v in raw.values()):
            continue  # fila vacía
        if len(rows) >= MAX_ROWS:
            raise ValueError(f"Máximo {MAX_ROWS} empresas por archivo.")
        rows.append({h: (raw.get(h) or "") for h in headers})
    if not rows:
        raise ValueError("El archivo no tiene filas.")
    return headers, rows


def suggest_mapping(headers: list[str], can_owner: bool, rows: list | None = None,
                    bdrs: list | None = None) -> dict:
    """{encabezado: campo o None}. Cada campo va a una sola columna (la primera que lo pide).
    Owner: entre las columnas candidatas (nombre, código…) gana la que más valores reconoce."""
    all_headers = list(headers)
    allowed = {f["key"] for f in importable_fields(can_owner)}
    by_label = {store._norm_key(f["label"]): f["key"] for f in FIELDS if f["key"] in allowed}
    taken, out = set(), {}

    def pick(h):
        nk = store._norm_key(h)
        if can_owner and (nk in ("prospecting_owner_id", "owner_id", "bdr_id", "hub_owner_id",
                                 "prospecting_owner", "prospecting_owner_email", "owner_email")):
            return OWNER_KEY
        alias = _EXTRA_ALIASES.get(nk) or store._ALIAS_TO_COL.get(nk) or by_label.get(nk)
        if alias in allowed:
            return alias
        if can_owner and any(w in nk for w in _OWNER_WORDS):
            return OWNER_KEY
        for word, key in _KEYWORDS:
            if word in nk and key in allowed:
                return key
        return None

    if can_owner and rows and bdrs:
        cands = [h for h in headers if pick(h) == OWNER_KEY]
        if len(cands) > 1:
            def score(h):
                # Más valores reconocidos; en empate, la de IDs (un nombre puede ser ambiguo).
                ok = sum(1 for r in rows if resolve_row_owner(r.get(h), bdrs)[0])
                ids = sum(1 for r in rows if str(r.get(h) or "").strip().replace(".0", "").isdigit())
                return (ok, ids)
            best = max(cands, key=score)
            for h in cands:
                if h != best:
                    out[h] = None  # queda «No importar»
            headers = [h for h in headers if h == best or h not in cands]

    # Primero los exactos, después las palabras clave: «Company Domain» no le gana a «Domain».
    for exact_pass in (True, False):
        for h in headers:
            if h in out:
                continue
            k = pick(h)
            if k is None:
                continue
            nk = store._norm_key(h)
            exact = (k == OWNER_KEY and nk in ("prospecting_owner_id", "owner_id", "bdr_id", "hub_owner_id",
                                               "prospecting_owner", "prospecting_owner_email", "owner_email")) or \
                (_EXTRA_ALIASES.get(nk) or store._ALIAS_TO_COL.get(nk) or by_label.get(nk)) == k
            if exact_pass and not exact:
                continue
            if k in taken:
                continue
            out[h] = k
            taken.add(k)
    return {h: out.get(h) for h in all_headers}


def clean_mapping(mapping: dict, headers: list[str], can_owner: bool) -> dict:
    """El mapeo que manda la página, sólo con encabezados del archivo y campos permitidos."""
    allowed = {f["key"] for f in importable_fields(can_owner)}
    out, taken = {}, set()
    for h in headers:
        k = (mapping or {}).get(h)
        if k in allowed and k not in taken:
            out[h] = k
            taken.add(k)
        else:
            out[h] = None
    return out


# --------------------------------------------------------------------------- #
# Valores de lista (Lead Source, Size, Origin…) escritos distinto (2026-12-10)
# --------------------------------------------------------------------------- #
# Antes: Lead Source «clay» frenaba la fila al crear, y Size / Origin mal escritos se guardaban
# tal cual. Ahora la revisión sugiere la opción del Hub, la persona la ve y la puede cambiar en
# el modal (`value_map`), y ninguna fila falla por esto: va la opción elegida o queda vacío.
def _norm(s) -> str:
    s = unicodedata.normalize("NFD", str(s or "")).encode("ascii", "ignore").decode().lower()
    return " ".join(re.findall(r"[a-z0-9]+", s))


def _option_field(key):
    f = next((x for x in FIELDS if x["key"] == key), None)
    return f if f and f.get("options") and f["type"] in ("enum", "multi") else None


def _parts(f: dict, v) -> list[str]:
    """Los valores de una celda: uno, o varios separados por coma / ; en una multi."""
    if v is None or not str(v).strip():
        return []
    if f["type"] == "multi":
        return [x.strip() for x in re.split(r"[;,]", str(v)) if x.strip()]
    return [str(v).strip()]


_RANGE = re.compile(r"^\s*(\d+)\s*(?:-\s*(\d+)|\+)\s*$")


def _range_option(opts: list[str], raw) -> str | None:
    """Listas de rangos (Size: 1-10 … 5000+): el rango que contiene el primer número del valor
    («51-200 employees» → 51-200, «5,001-10,000» → 5000+). None si la lista no es de rangos."""
    ranges = []
    for o in opts:
        m = _RANGE.match(o)
        if not m:
            return None
        lo = int(m.group(1))
        ranges.append((lo, int(m.group(2)) if m.group(2) else None, o))
    nums = re.findall(r"\d+", str(raw).replace(",", "").replace(".", ""))
    if not nums:
        return None
    n = int(nums[0])
    for lo, hi, o in ranges:
        if (hi is None and n >= lo) or (hi is not None and lo <= n <= hi):
            return o
    return None


def suggest_option(f: dict, raw) -> str | None:
    """La opción del Hub que más probablemente quiso decir, o None. Orden: igual sin mayúsculas,
    acentos ni símbolos → casi igual (difflib ≥ 0.85) → todas las palabras de UNA opción están en
    el valor (la más específica) → la más parecida (difflib ≥ 0.6)."""
    opts = f.get("options") or []
    if raw in opts:
        return raw
    n = _norm(raw)
    if not n:
        return None
    by_norm = {_norm(o): o for o in opts}
    if n in by_norm:
        return by_norm[n]
    rng = _range_option(opts, raw)
    if rng:
        return rng
    # Un error de tipeo («recycled clay», «apolo») antes que la regla de palabras.
    close = difflib.get_close_matches(n, list(by_norm), n=1, cutoff=0.85)
    if close:
        return by_norm[close[0]]
    words = set(n.split())
    inside = [o for o in opts if _norm(o) and set(_norm(o).split()) <= words]
    if inside:
        # La más específica (más palabras) si una contiene a la otra: «Recycle Clay» antes que «Clay».
        inside.sort(key=lambda o: -len(_norm(o).split()))
        if len(inside) == 1 or len(_norm(inside[0]).split()) > len(_norm(inside[1]).split()):
            return inside[0]
    # Al revés: el valor es parte de UNA sola opción («linkedin», «sales nav» → Sales Navigator/LinkedIn).
    part = [o for o in opts if all(any(w.startswith(x) for w in _norm(o).split()) for x in words)]
    if len(part) == 1:
        return part[0]
    close = difflib.get_close_matches(n, list(by_norm), n=1, cutoff=0.6)
    return by_norm[close[0]] if close else None


def clean_value_map(raw, mapping: dict) -> dict:
    """{campo: {valor del CSV: opción o ""}} de la página, sólo con opciones válidas."""
    out = {}
    if not isinstance(raw, dict):
        return out
    for key, m in raw.items():
        f = _option_field(key) if key in (mapping or {}).values() else None
        if not f or not isinstance(m, dict):
            continue
        out[key] = {str(v): c for v, c in m.items() if isinstance(c, str) and (c == "" or c in f["options"])}
    return out


def _fix(f: dict, v, value_map: dict):
    parts = []
    for p in _parts(f, v):
        chosen = p if p in f["options"] else value_map.get(f["key"], {}).get(p)
        if chosen is None:
            chosen = suggest_option(f, p)
        if chosen and chosen not in parts:
            parts.append(chosen)
    if f["type"] == "multi":
        return parts or None
    return parts[0] if parts else None


def value_fixes(raw_rows: list[dict], mapping: dict) -> list[dict]:
    """Valores de columnas con lista que no son una opción del Hub, con su sugerencia
    (la sección «Valores que no coinciden con el Hub» del modal)."""
    out = []
    for h, key in mapping.items():
        f = _option_field(key) if key else None
        if not f:
            continue
        counts = {}
        for r in raw_rows:
            for p in _parts(f, r.get(h)):
                if p not in f["options"]:
                    counts[p] = counts.get(p, 0) + 1
        for v, n in sorted(counts.items(), key=lambda x: (-x[1], x[0].lower())):
            out.append({"field": key, "label": f["label"], "header": h, "value": v, "count": n,
                        "suggestion": suggest_option(f, v), "options": f["options"]})
    return out


def apply_mapping(rows: list[dict], mapping: dict, value_map: dict | None = None) -> list[dict]:
    value_map = value_map or {}
    opt_fields = {k: _option_field(k) for k in mapping.values() if k}
    out = []
    for raw in rows:
        data = {}
        for h, k in mapping.items():
            if not k:
                continue
            v = raw.get(h)
            if k == OWNER_KEY:
                data[OWNER_KEY] = (v or "").strip() or None
            elif opt_fields.get(k):
                data[k] = _fix(opt_fields[k], v, value_map)
            else:
                data[k] = store.clean_value(k, v)
        out.append(data)
    return out


def sample(headers: list[str], rows: list[dict]) -> dict:
    """Primer valor no vacío de cada columna (el «ejemplo» del paso Columnas)."""
    out = {}
    for h in headers:
        out[h] = next((r[h].strip() for r in rows if (r.get(h) or "").strip()), "")[:80]
    return out


def _plain(s) -> str:
    return " ".join(store._norm_key(s or "").split("_"))


def resolve_row_owner(raw, bdrs: list[dict]):
    """(email, error). Acepta el ID del Hub (users.user_id), el email de un BDR o su nombre
    (completo, o sólo el nombre de pila si no hay dos BDRs que lo compartan)."""
    if raw is None or not str(raw).strip():
        return None, None
    key = str(raw).strip().lower()
    if key.endswith(".0") and key[:-2].isdigit():  # Excel: 27 → «27.0»
        key = key[:-2]
    for b in bdrs:
        if key == str(b["id"]) or key == (b["email"] or "").lower():
            return b["email"], None
    name = _plain(key)
    full = [b for b in bdrs if _plain(b.get("name")) == name]
    if len(full) == 1:
        return full[0]["email"], None
    first = [b for b in bdrs if _plain(b.get("name")).split(" ")[:1] == name.split(" ")[:1]] if " " not in name else []
    if len(first) == 1:
        return first[0]["email"], None
    if len(first) > 1 or len(full) > 1:
        return None, f"Owner «{raw}» coincide con más de un BDR: usá el ID de BDR IDs o el email."
    return None, f"Owner «{raw}» no es un BDR del Hub (usá el ID de BDR IDs, el email o el nombre)."


def classify(cur, rows: list[dict], default_owner: str | None, bdrs: list[dict],
             active_emails: set | None = None) -> list[dict]:
    """Qué pasaría con cada fila, sin escribir nada. Cada item lleva su `owner`.
    `active_emails`: usuarios activos del Hub (store.list_users). Una empresa cuyo owner ya no
    está activo (dejó de trabajar) cuenta como libre y se asigna, como una sin owner."""
    domains = list({d for d in (store.normalize_domain(r.get("website")) for r in rows) if d})
    existing, deleted = {}, set()
    if domains:
        cur.execute(
            "SELECT id, name, domain, prospecting_owner_email, prospecting_status FROM prospect_companies "
            "WHERE domain = ANY(%s) AND NOT is_dummy ORDER BY id",
            (domains,),
        )
        for r in cur.fetchall():
            existing.setdefault(r["domain"], dict(r))  # la más vieja, como create_company
        cur.execute("SELECT domain FROM prospect_deleted_records WHERE object = 'company' AND domain = ANY(%s)",
                    (domains,))
        deleted = {r["domain"] for r in cur.fetchall()}
    li_keys = list({k for k in (store.normalize_linkedin_company(r.get("linkedin_url")) for r in rows) if k})
    existing_li = {}
    if li_keys:
        cur.execute(
            "SELECT id, name, domain, linkedin_url, prospecting_owner_email, prospecting_status FROM ("
            "  SELECT *, lower(substring(linkedin_url from '/((?:company|school|showcase)/[^/?#]+)')) AS li_key"
            "  FROM prospect_companies WHERE NOT is_dummy AND linkedin_url IS NOT NULL"
            ") c WHERE li_key = ANY(%s) ORDER BY id",
            (li_keys,),
        )
        for r in cur.fetchall():
            k = store.normalize_linkedin_company(r["linkedin_url"])
            if k:
                existing_li.setdefault(k, dict(r))  # la más vieja

    seen, out = set(), []
    for i, data in enumerate(rows, start=2):  # fila 1 = encabezados, como en Excel
        name = data.get("name")
        domain = store.normalize_domain(data.get("website"))
        li = store.normalize_linkedin_company(data.get("linkedin_url"))
        owner, owner_err = resolve_row_owner(data.get(OWNER_KEY), bdrs)
        owner = owner or default_owner
        item = {"row": i, "name": name or "", "domain": domain or "", "linkedin": li or "",
                "owner": owner or "", "data": data, "action": None, "reason": "", "company_id": None}
        hit = (existing.get(domain) if domain else None) or (existing_li.get(li) if li else None)
        if not domain and not li:
            item.update(action="error", reason="Falta el website y el LinkedIn: sin uno de los dos no se puede saber si ya existe.")
        elif domain and domain in seen:
            item.update(action="skip", reason="Dominio repetido en el archivo: se usa la primera fila.")
        elif li and li in seen:
            item.update(action="skip", reason="LinkedIn repetido en el archivo: se usa la primera fila.")
        elif owner_err:
            item.update(action="error", reason=owner_err)
        elif not owner:
            item.update(action="error", reason="Sin Prospecting Owner: elegí un BDR para las filas sin owner.")
        elif hit is None and domain in deleted:
            item.update(action="skip", reason="Se eliminó en el Hub (Registros eliminados).")
        elif hit is None and not name:
            item.update(action="error", reason="Falta el nombre de la empresa.")
        elif hit is None:
            item.update(action="create", reason="Nueva.")
        else:
            item["company_id"] = hit["id"]
            item["name"] = item["name"] or hit["name"]
            cur_owner = (hit.get("prospecting_owner_email") or "").strip().lower()
            status = hit.get("prospecting_status") or ""
            if cur_owner == owner:
                item.update(action="skip", reason="Ya es de este owner.")
            elif not cur_owner:
                item.update(action="assign", reason="Ya existe sin owner: se asigna.")
            elif active_emails is not None and cur_owner not in active_emails:
                item.update(action="assign", reason=f"Ya existe, pero su owner ({cur_owner}) está inactivo: se reasigna.")
            elif status == STATUS_RECYCLED:
                item.update(action="assign", reason=f"Ya existe en Recycled (era de {cur_owner}): se reasigna.")
            else:
                item.update(action="skip", reason=f"Ya existe y es de {cur_owner} ({status or 'sin status'}).")
        seen.update(x for x in (domain, li) if x)
        out.append(item)
    return out


def apply_row(cur, item: dict, week_label: str | None, actor: str) -> tuple:
    """Crea o asigna una fila ya clasificada. Devuelve (company_id, kind, changes) para los workflows."""
    data = {k: v for k, v in item["data"].items() if k != OWNER_KEY}
    owner = item["owner"]
    week = week_label or data.get("week_label")
    props_keys = {f["key"] for f in FIELDS if f.get("storage") == "props"}
    if item["action"] == "create":
        base = {"name": data["name"], "website": data.get("website"),
                "prospecting_owner_email": owner,
                "lead_source": data.get("lead_source") or "Manual"}
        row = store.create_company(cur, base, actor)
        changes = list(row.pop("_changes"))
        extra = {k: v for k, v in data.items()
                 if k in EXTRA_FIELDS + tuple(props_keys) and v not in (None, "")}
        if week:
            extra["week_label"] = week
        if extra:
            # Sin validar (como Clay): un Size escrito distinto no frena la fila.
            upd = store.update_company(cur, row["id"], extra, actor)
            changes += upd["_changes"]
        return row["id"], "created", changes

    # assign: owner + semana siempre; lo demás sólo donde está vacío.
    cur.execute("SELECT * FROM prospect_companies WHERE id = %s FOR UPDATE", (item["company_id"],))
    current = store.flatten_company(cur.fetchone())
    patch = {"prospecting_owner_email": owner}
    if week:
        patch["week_label"] = week
    for k, v in data.items():
        if k in EXTRA_FIELDS + ("lead_source",) + tuple(props_keys) and v not in (None, "") \
                and current.get(k) in (None, ""):
            patch[k] = v
    upd = store.update_company(cur, item["company_id"], patch, actor, current=current)
    return item["company_id"], "updated", upd["_changes"]


def summary(items: list[dict]) -> dict:
    s = {"create": 0, "assign": 0, "skip": 0, "error": 0}
    for it in items:
        s[it["action"]] = s.get(it["action"], 0) + 1
    return s


def public(items: list[dict]) -> list[dict]:
    return [{k: v for k, v in it.items() if k != "data"} for it in items]
