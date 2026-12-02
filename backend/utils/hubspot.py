import os
import re
import time
from datetime import datetime, timezone
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

import requests


HUBSPOT_API_BASE = "https://api.hubapi.com"
DEFAULT_MARIANO_EMAIL = "mariano@vintti.com"


class HubSpotError(RuntimeError):
    pass


class HubSpotClient:
    def __init__(self, token=None):
        self.token = token or os.environ.get("HUBSPOT_PRIVATE_APP_TOKEN")
        if not self.token:
            raise HubSpotError("Missing HUBSPOT_PRIVATE_APP_TOKEN")

    def _request(self, method, path, **kwargs):
        headers = kwargs.pop("headers", {})
        headers.update({
            "Authorization": f"Bearer {self.token}",
            "Content-Type": "application/json",
        })
        url = f"{HUBSPOT_API_BASE}{path}"
        # Reintenta ante rate-limit (429) y errores transitorios (502/503/504), con
        # backoff exponencial. El dashboard de Marketing dispara muchos charts que
        # pegan a HubSpot en vivo a la vez → ráfaga que sin retry termina en 500.
        last_status = None
        for attempt in range(5):
            response = requests.request(method, url, headers=headers, timeout=30, **kwargs)
            if response.status_code in (429, 502, 503, 504) and attempt < 4:
                retry_after = response.headers.get("Retry-After")
                try:
                    delay = float(retry_after)
                except (TypeError, ValueError):
                    delay = 0.5 * (2 ** attempt)
                time.sleep(min(delay, 8))
                last_status = response.status_code
                continue
            if not response.ok:
                raise HubSpotError(f"HubSpot {method} {path} failed: {response.status_code} {response.text}")
            if response.status_code == 204:
                return {}
            return response.json()
        raise HubSpotError(f"HubSpot {method} {path} rate-limited after retries (last={last_status})")

    def get_owner_id_by_email(self, email):
        target = (email or DEFAULT_MARIANO_EMAIL).strip().lower()
        payload = self._request("GET", "/crm/v3/owners/", params={"email": target, "archived": "false"})
        for owner in payload.get("results", []):
            if (owner.get("email") or "").strip().lower() == target:
                return str(owner.get("id"))

        payload = self._request("GET", "/crm/v3/owners/", params={"limit": 500, "archived": "false"})
        for owner in payload.get("results", []):
            if (owner.get("email") or "").strip().lower() == target:
                return str(owner.get("id"))
        raise HubSpotError(f"No HubSpot owner found for {target}")

    def get_properties(self, object_type):
        payload = self._request("GET", f"/crm/v3/properties/{object_type}")
        return payload.get("results", [])

    def update_deal(self, deal_id, properties):
        """PATCH de propiedades de un deal. Junto con update_contact/update_company, los
        unicos WRITE del repo hacia HubSpot.

        Todo lo demas que habla con HubSpot lee (GET o POST /search). Este metodo
        escribe, asi que:

        - Necesita el scope `crm.objects.deals.write` en la app privada. Con el
          token de solo lectura HubSpot devuelve 403 y `_request` levanta
          HubSpotError; no falla en silencio.
        - `_request` ya trae auth, timeout de 30s y el reintento de 429/502/503/504.
          Ojo que ese reintento aplica tambien aca: el PATCH tiene que ser
          idempotente (lo es, manda valores absolutos, no incrementos).
        - Un dict vacio no se manda: seria un PATCH sin efecto que igual cuenta
          contra el rate limit y ensucia el historial del deal.
        """
        if not deal_id:
            raise HubSpotError("update_deal necesita un deal_id")
        props = {k: v for k, v in (properties or {}).items() if v is not None}
        if not props:
            return {}
        return self._request(
            "PATCH", f"/crm/v3/objects/deals/{deal_id}", json={"properties": props}
        )

    def update_contact(self, contact_id, properties):
        """PATCH de propiedades de un contacto. Mismo contrato que update_deal.

        Lo usa la edicion de campos de Account Details (utils/account_hubspot_push.py).
        Necesita el scope `crm.objects.contacts.write`; sin el, 403 -> HubSpotError.
        A diferencia de update_deal, un "" SI se manda: es como se vacia una propiedad.
        """
        return self._update_object("contacts", contact_id, properties)

    def update_company(self, company_id, properties):
        """PATCH de propiedades de una empresa. Scope `crm.objects.companies.write`."""
        return self._update_object("companies", company_id, properties)

    def create_contact(self, properties):
        """Crea un contacto. Scope `crm.objects.contacts.write`. Devuelve (id, creado).

        HubSpot no deja dos contactos con el mismo email: si ya existe contesta 409 con
        «Existing ID: <id>» y se devuelve ese id con creado=False. Eso hace seguro el
        reintento de `_request` ante un 5xx: el segundo POST cae en el 409 y adopta el
        primero en vez de duplicar. El que llama tiene que haber buscado por email antes."""
        props = {k: v for k, v in (properties or {}).items() if v is not None}
        try:
            payload = self._request("POST", "/crm/v3/objects/contacts", json={"properties": props})
        except HubSpotError as exc:
            m = re.search(r"Existing ID:\s*(\d+)", str(exc))
            if " 409 " in str(exc) and m:
                return m.group(1), False
            raise
        return str(payload.get("id")), True

    def create_deal(self, properties, associations=None):
        """Crea un negocio con sus asociaciones en el mismo POST. Scope `crm.objects.deals.write`.
        Devuelve el id. Lo usa prospecting/hubspot_deals_push.py, que antes busca uno
        existente asociado a los mismos contactos (HubSpot no deduplica negocios)."""
        props = {k: v for k, v in (properties or {}).items() if v is not None}
        body = {"properties": props}
        if associations:
            body["associations"] = associations
        payload = self._request("POST", "/crm/v3/objects/deals", json=body)
        return str(payload.get("id"))

    def create_company(self, properties):
        """Crea una empresa. Scope `crm.objects.companies.write`. Devuelve el id. HubSpot no
        deduplica empresas por API: quien llama busca antes por dominio
        (prospecting/hubspot_companies_push.py)."""
        props = {k: v for k, v in (properties or {}).items() if v is not None}
        payload = self._request("POST", "/crm/v3/objects/companies", json={"properties": props})
        return str(payload.get("id"))

    def batch_update(self, object_type, items):
        """PATCH en lote (hasta 100 por llamada). `items` = [(id, {propiedades})]. Si un registro
        es inválido HubSpot rechaza el lote entero (HubSpotError): quien llama reintenta de a uno."""
        items = [(str(i), {k: v for k, v in (p or {}).items() if v is not None}) for i, p in items]
        items = [(i, p) for i, p in items if i and p]
        for n in range(0, len(items), 100):
            chunk = items[n:n + 100]
            self._request("POST", f"/crm/v3/objects/{object_type}/batch/update",
                          json={"inputs": [{"id": i, "properties": p} for i, p in chunk]})

    def associate_default(self, from_type, to_type, pairs):
        """Asociación por defecto (sin label) en lote vía la API v4. `pairs` = [(from_id, to_id)].
        Idempotente: asociar dos veces lo mismo no duplica."""
        pairs = [(str(a), str(b)) for a, b in pairs if a and b]
        for i in range(0, len(pairs), 100):
            chunk = pairs[i:i + 100]
            self._request(
                "POST", f"/crm/v4/associations/{from_type}/{to_type}/batch/associate/default",
                json={"inputs": [{"from": {"id": a}, "to": {"id": b}} for a, b in chunk]},
            )

    def _update_object(self, object_type, object_id, properties):
        if not object_id:
            raise HubSpotError(f"update de {object_type} necesita un id")
        props = {k: v for k, v in (properties or {}).items() if v is not None}
        if not props:
            return {}
        return self._request(
            "PATCH", f"/crm/v3/objects/{object_type}/{object_id}", json={"properties": props}
        )

    def get_deal_pipelines(self):
        """Catalogo de pipelines de deals con sus stages (id + label + displayOrder).

        Es lo que permite dejar de hardcodear stage ids opacos como
        hs_v2_date_entered_1226596717: los dos pipelines de Vintti tienen ids
        DISTINTOS para el mismo label, asi que hay que resolverlos por pipeline.
        """
        payload = self._request("GET", "/crm/v3/pipelines/deals")
        return payload.get("results", [])

    def search_closed_deals(self, owner_id, stage_ids=None, pipeline_id=None, modified_after_ms=None, extra_properties=None):
        filters = [
            {"propertyName": "hubspot_owner_id", "operator": "EQ", "value": str(owner_id)},
        ]
        if stage_ids is None:
            stage_ids = ["closedwon"]
        stages = [stage.strip() for stage in stage_ids if stage and stage.strip()]
        if len(stages) == 1:
            filters.append({"propertyName": "dealstage", "operator": "EQ", "value": stages[0]})
        elif len(stages) > 1:
            filters.append({"propertyName": "dealstage", "operator": "IN", "values": stages})
        if pipeline_id:
            filters.append({"propertyName": "pipeline", "operator": "EQ", "value": str(pipeline_id)})
        if modified_after_ms:
            filters.append({
                "propertyName": "hs_lastmodifieddate",
                "operator": "GTE",
                "value": str(modified_after_ms),
            })
        return self.search_deals(filters, extra_properties=extra_properties)

    def search_deals(self, filters, extra_properties=None, max_results=None):
        """Busca deals. `max_results` corta la paginacion.

        Sin `max_results` esto pagina hasta agotar el resultado, que es lo que
        necesita el sync. Un buscador por nombre no: un token generico como
        "Media" trae decenas de deals y no tiene sentido traerlos todos para
        despues mostrar 8.
        """
        properties = [
            "dealname",
            "dealstage",
            "pipeline",
            "hubspot_owner_id",
            "closedate",
            "createdate",
            "hs_lastmodifieddate",
            "amount",
        ]
        for prop in extra_properties or []:
            if prop and prop not in properties:
                properties.append(prop)
        results = []
        after = None
        while True:
            body = {
                "filterGroups": [{"filters": filters}],
                "properties": properties,
                "limit": 100,
                "sorts": [{"propertyName": "hs_lastmodifieddate", "direction": "DESCENDING"}],
            }
            if after:
                body["after"] = after
            payload = self._request("POST", "/crm/v3/objects/deals/search", json=body)
            results.extend(payload.get("results", []))
            if max_results and len(results) >= max_results:
                return results[:max_results]
            after = payload.get("paging", {}).get("next", {}).get("after")
            if not after:
                break
        return results

    def search_contacts(self, filters, extra_properties=None):
        properties = [
            "firstname",
            "lastname",
            "email",
            "jobtitle",
            "hubspot_owner_id",
            "createdate",
            "lastmodifieddate",
        ]
        for prop in extra_properties or []:
            if prop and prop not in properties:
                properties.append(prop)
        results = []
        after = None
        while True:
            body = {
                "filterGroups": [{"filters": filters}],
                "properties": properties,
                "limit": 100,
                "sorts": [{"propertyName": "lastmodifieddate", "direction": "DESCENDING"}],
            }
            if after:
                body["after"] = after
            payload = self._request("POST", "/crm/v3/objects/contacts/search", json=body)
            results.extend(payload.get("results", []))
            after = payload.get("paging", {}).get("next", {}).get("after")
            if not after:
                break
        return results

    def get_deal_with_associations(self, deal_id, extra_properties=None):
        properties = [
            "dealname",
            "dealstage",
            "pipeline",
            "hubspot_owner_id",
            "closedate",
            "createdate",
            "hs_lastmodifieddate",
            "amount",
        ]
        for prop in extra_properties or []:
            if prop and prop not in properties:
                properties.append(prop)
        return self._request(
            "GET",
            f"/crm/v3/objects/deals/{deal_id}",
            params={
                "properties": ",".join(properties),
                "associations": "companies,contacts",
                "archived": "false",
            },
        )

    def get_company(self, company_id, extra_properties=None):
        properties = [
            "name",
            "domain",
            "website",
            "industry",
            "state",
            "city",
            "country",
            "numberofemployees",
            "description",
        ]
        for prop in extra_properties or []:
            if prop and prop not in properties:
                properties.append(prop)
        return self._request(
            "GET",
            f"/crm/v3/objects/companies/{company_id}",
            params={
                "properties": ",".join(properties),
                "archived": "false",
            },
        )

    def list_companies_page(self, properties, after=None, limit=100):
        """Una página de `GET /crm/v3/objects/companies` (máx. 100). Devuelve
        (results, next_after); next_after None = no hay más. Lo usa la importación
        masiva a Prospecting (scripts/import_hubspot_companies.py)."""
        params = {"limit": min(int(limit), 100), "archived": "false",
                  "properties": ",".join(properties)}
        if after:
            params["after"] = after
        payload = self._request("GET", "/crm/v3/objects/companies", params=params)
        nxt = ((payload.get("paging") or {}).get("next") or {}).get("after")
        return payload.get("results", []), nxt

    def list_contacts_page(self, properties, after=None, limit=100, associations=("companies",)):
        """Una página de `GET /crm/v3/objects/contacts` (máx. 100), con las empresas
        asociadas. Devuelve (results, next_after). Importación a Prospecting."""
        params = {"limit": min(int(limit), 100), "archived": "false",
                  "properties": ",".join(properties)}
        if associations:
            params["associations"] = ",".join(associations)
        if after:
            params["after"] = after
        payload = self._request("GET", "/crm/v3/objects/contacts", params=params)
        nxt = ((payload.get("paging") or {}).get("next") or {}).get("after")
        return payload.get("results", []), nxt

    def list_deals_page(self, properties, after=None, limit=100, associations=("companies", "contacts")):
        """Una página de `GET /crm/v3/objects/deals` (máx. 100), con empresas y contactos
        asociados. Devuelve (results, next_after). Importación de negocios a Prospecting."""
        params = {"limit": min(int(limit), 100), "archived": "false",
                  "properties": ",".join(properties)}
        if associations:
            params["associations"] = ",".join(associations)
        if after:
            params["after"] = after
        payload = self._request("GET", "/crm/v3/objects/deals", params=params)
        nxt = ((payload.get("paging") or {}).get("next") or {}).get("after")
        return payload.get("results", []), nxt

    def batch_read(self, object_type, ids, properties, id_property=None):
        """Lista de registros vía `POST /crm/v3/objects/<type>/batch/read` (100 por llamada).
        Es un POST pero SÓLO LEE. Con `id_property="email"` los `ids` son mails (contactos).
        Los que no existen (borrados, fusionados) no vuelven: HubSpot contesta 207 con
        `errors` y `results` sólo con los encontrados. Lo usa `prospecting/hubspot_compare.py`."""
        out = []
        ids = [str(i) for i in ids if i not in (None, "")]
        for i in range(0, len(ids), 100):
            body = {"inputs": [{"id": c} for c in ids[i:i + 100]], "properties": list(properties)}
            if id_property:
                body["idProperty"] = id_property
            try:
                payload = self._request("POST", f"/crm/v3/objects/{object_type}/batch/read", json=body)
            except HubSpotError as exc:
                if " 404 " in str(exc):  # ninguno del lote existe
                    continue
                raise
            out.extend(payload.get("results", []))
        return out

    def batch_associations(self, from_type, to_type, ids):
        """{id: [(to_id, es_primaria)]} vía la API v4 en lote (100 por llamada). El search no
        trae asociaciones: lo usan los syncs incrementales de Prospecting."""
        out = {}
        ids = [str(i) for i in ids]
        for i in range(0, len(ids), 100):
            chunk = ids[i:i + 100]
            payload = self._request(
                "POST", f"/crm/v4/associations/{from_type}/{to_type}/batch/read",
                json={"inputs": [{"id": c} for c in chunk]},
            )
            for r in payload.get("results", []):
                fid = str((r.get("from") or {}).get("id"))
                out[fid] = [
                    (str(t.get("toObjectId")),
                     any((a.get("label") or "").lower() == "primary" for a in t.get("associationTypes") or []))
                    for t in r.get("to") or []
                ]
        return out

    def contact_company_associations(self, contact_ids):
        """{contact_id: [(company_id, es_primaria)]} vía la API v4 en lote (100 por llamada).
        El search no trae asociaciones: lo usa el sync incremental de contactos."""
        out = {}
        ids = [str(i) for i in contact_ids]
        for i in range(0, len(ids), 100):
            chunk = ids[i:i + 100]
            payload = self._request(
                "POST", "/crm/v4/associations/contacts/companies/batch/read",
                json={"inputs": [{"id": c} for c in chunk]},
            )
            for r in payload.get("results", []):
                cid = str((r.get("from") or {}).get("id"))
                out[cid] = [
                    (str(t.get("toObjectId")),
                     any((a.get("label") or "").lower() == "primary" for a in t.get("associationTypes") or []))
                    for t in r.get("to") or []
                ]
        return out

    def count_objects(self, object_type):
        """Total de registros (search con limit 1)."""
        payload = self._request("POST", f"/crm/v3/objects/{object_type}/search",
                                json={"limit": 1, "properties": ["hs_object_id"]})
        return payload.get("total")

    def list_owners(self):
        """Todos los owners (activos y archivados) como {id: {"email", "name"}}.
        Indexa por owner id y por userId: una propiedad de tipo "usuario" guarda uno u otro."""
        out = {}
        for archived in ("false", "true"):
            after = None
            while True:
                params = {"limit": 500, "archived": archived}
                if after:
                    params["after"] = after
                payload = self._request("GET", "/crm/v3/owners/", params=params)
                for o in payload.get("results", []):
                    info = {
                        "email": (o.get("email") or "").strip().lower() or None,
                        "name": " ".join(x for x in (o.get("firstName"), o.get("lastName")) if x).strip() or None,
                    }
                    if o.get("id"):
                        out.setdefault(str(o["id"]), info)
                    if o.get("userId"):
                        out.setdefault(str(o["userId"]), info)
                after = ((payload.get("paging") or {}).get("next") or {}).get("after")
                if not after:
                    break
        return out

    def get_contact(self, contact_id, extra_properties=None, associations=None):
        properties = [
            "firstname",
            "lastname",
            "email",
            "jobtitle",
            "state",
            "city",
            "country",
            "hubspot_owner_id",
            "createdate",
            "lastmodifieddate",
        ]
        for prop in extra_properties or []:
            if prop and prop not in properties:
                properties.append(prop)
        params = {
            "properties": ",".join(properties),
            "archived": "false",
        }
        if associations:
            params["associations"] = ",".join(associations)
        return self._request(
            "GET",
            f"/crm/v3/objects/contacts/{contact_id}",
            params=params,
        )


def comma_env(name, default):
    raw = os.environ.get(name, default)
    return [part.strip() for part in raw.split(",") if part.strip()]


def association_ids(record, association_name):
    associations = record.get("associations") or {}
    assoc = associations.get(association_name) or {}
    return [str(item.get("id")) for item in assoc.get("results", []) if item.get("id")]


def employee_size_bucket(value):
    try:
        count = int(str(value or "").replace(",", "").strip())
    except ValueError:
        return ""
    if count <= 10:
        return "1-10"
    if count <= 50:
        return "11-50"
    if count <= 200:
        return "51-200"
    if count <= 500:
        return "201-500"
    return "+500"


# Prefijos de parametros de tracking (Google Ads, UTM, Facebook, Bing, HubSpot).
TRACKING_QUERY_PREFIXES = (
    "gad_", "gclid", "gbraid", "wbraid", "utm_", "fbclid", "msclkid", "hsa_", "_hs",
)


def strip_tracking_params(url):
    """Saca la cola de tracking de una URL y deja la direccion util.

    HubSpot guarda el website tal como lo tipeo el lead, y a veces eso es la URL de
    una campana: 213 caracteres de ?gad_source=...&gclid=... . `account.website` es
    varchar(128), asi que ese valor hace fallar el INSERT/UPDATE. Recortar a lo bruto
    dejaria un gclid cortado al medio (una URL que no abre); lo que sirve es sacar los
    parametros de tracking.
    """
    raw = str(url or "").strip()
    if not raw or "?" not in raw:
        return raw
    try:
        parts = urlsplit(raw)
    except ValueError:
        return raw
    kept = [
        (key, value)
        for key, value in parse_qsl(parts.query, keep_blank_values=True)
        if not key.lower().startswith(TRACKING_QUERY_PREFIXES)
    ]
    return urlunsplit((parts.scheme, parts.netloc, parts.path, urlencode(kept), parts.fragment))


def clip(value, limit):
    """Recorta `value` a `limit` caracteres.

    Varias columnas de `account` son varchar angostos (website=128, client_name=50...).
    Un valor mas largo tira StringDataRightTruncation y aborta la transaccion. Ver
    ACCOUNT_COLUMN_LIMITS en routes/hubspot_routes.py.
    """
    if value is None or limit is None:
        return value
    text = str(value)
    return text[:limit] if len(text) > limit else value


def normalize_website(company_props):
    website = (company_props.get("website") or company_props.get("domain") or "").strip()
    return strip_tracking_params(website)


def normalize_account_name_from_deal(value):
    raw = str(value or "").strip()
    if not raw:
        return ""
    for separator in (" - ", " – ", " — "):
        if separator in raw:
            before = raw.split(separator, 1)[0].strip()
            if before:
                return before
    return raw


def build_account_payload(deal, company=None, contact=None, owner_email=DEFAULT_MARIANO_EMAIL):
    deal = deal or {}
    deal_props = deal.get("properties") or {}
    company_props = (company or {}).get("properties") or {}
    contact_props = (contact or {}).get("properties") or {}
    contact_name = " ".join(
        part for part in [
            contact_props.get("firstname") or "",
            contact_props.get("lastname") or "",
        ]
        if part
    ).strip()

    deal_company_name = normalize_account_name_from_deal(deal_props.get("dealname"))
    company_name = (
        company_props.get("name")
        or deal_company_name
        or contact_props.get("email")
        or contact_name
        or f"HubSpot deal {deal.get('id')}"
    )
    closedate = deal_props.get("closedate") or ""
    amount = deal_props.get("amount") or ""
    description = company_props.get("description") or ""
    notes = [
        "Imported from HubSpot.",
        f"Deal: {deal_props.get('dealname') or deal.get('id')}",
    ]
    if closedate:
        notes.append(f"Close date: {closedate}")
    if amount:
        notes.append(f"Amount: {amount}")
    if description:
        notes.append(description)

    return {
        "name": company_name,
        "size": employee_size_bucket(company_props.get("numberofemployees")),
        "timezone": "",
        "state": company_props.get("state") or contact_props.get("state") or "",
        "website": normalize_website(company_props),
        "linkedin": "",
        "about": "\n".join(notes),
        "mail": contact_props.get("email") or "",
        "where_come_from": "HubSpot",
        "lead_source_detail": "",
        "conversion_channel": "",
        "referal_source": None,
        "industry": company_props.get("industry") or "",
        "outsource": None,
        "pain_points": "",
        "position": contact_props.get("jobtitle") or "",
        "type": "NA",
        "contact_name": contact_props.get("firstname") or "",
        "contact_surname": contact_props.get("lastname") or "",
        "account_manager": owner_email,
        "hubspot_deal_id": str(deal.get("id") or ""),
        "hubspot_company_id": str((company or {}).get("id") or ""),
        "hubspot_contact_id": str((contact or {}).get("id") or ""),
        "_hubspot_company_name": company_props.get("name") or "",
    }


def hubspot_datetime_to_ms(value):
    if not value:
        return None
    text = str(value).strip()
    if text.isdigit():
        return int(text)
    try:
        if text.endswith("Z"):
            text = text[:-1] + "+00:00"
        dt = datetime.fromisoformat(text)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return int(dt.timestamp() * 1000)
    except ValueError:
        return None
