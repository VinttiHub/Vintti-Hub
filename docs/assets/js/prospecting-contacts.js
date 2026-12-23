/* =====================================================================
   Prospecting — contactos: panel del contacto y formulario «Completá el
   contacto». Lo usan prospecting.html y prospecting-company.html.

   Las propiedades salen de GET /prospecting/options → objects.contact
   (backend/prospecting/contact_fields.py): las ~90, en secciones. «Contacto» y
   «Calificación» arrancan abiertas; el resto, cerradas con «n de m completas».

   Al pasar una empresa a Qualified / SQL sin un contacto completo, quien hizo
   el cambio llama a completeFlow(): se elige un contacto existente o se crea
   uno, con los obligatorios marcados (REQUIRED_ON_QUALIFIED del backend).

   Depende de window.Prospecting (prospecting.js o prospecting-core.js).
   ===================================================================== */
(function () {
  "use strict";

  var TZ = "America/Argentina/Buenos_Aires";
  function P() { return window.Prospecting; }
  function esc(v) { return P().esc(v); }
  function schema() { return (P().options().objects || {}).contact || { fields: [], groups: [], required_on_qualified: [] }; }
  // Ocultas desde Configuración → Propiedades: no se muestran en la ficha.
  /* SQL Date = la última de sus negocios; si tuvo más de una, se listan todas debajo. */
  function sqlDatesNote(c) {
    var ds = c.sql_dates || [];
    return ds.length > 1 ? '<span class="pr-note">Todas: ' + ds.map(P().fmtDate).join(" · ") + "</span>" : "";
  }
  function fieldsOf(group) { return schema().fields.filter(function (f) { return f.group === group && !f.hidden; }); }
  // Obligatorias (Configuración → Propiedades): frenan al crear y no se pueden vaciar.
  function alwaysRequired(fields) {
    return (fields || []).filter(function (f) { return f.required && !f.hidden; }).map(function (f) { return f.key; });
  }
  function required() { return schema().required_on_qualified || []; }

  var OPEN_GROUPS = ["Contacto", "Calificación"];

  /* datetime ISO (con zona) <-> valor de <input type="datetime-local"> en hora Argentina. */
  function toLocalInput(iso) {
    if (!iso) return "";
    var d = new Date(iso);
    if (isNaN(d)) return "";
    var parts = {};
    new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(d).forEach(function (p) { parts[p.type] = p.value; });
    return parts.year + "-" + parts.month + "-" + parts.day + "T" + parts.hour + ":" + parts.minute;
  }
  function fmtLocal(iso) {
    if (!iso) return "—";
    var d = new Date(iso);
    if (isNaN(d)) return esc(iso);
    return d.toLocaleString("es-AR", { timeZone: TZ, day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit" }) + " (AR)";
  }

  function choices(f) {
    if (f.type === "owner") return (P().options().bdrs || []).map(function (b) { return { value: b.email, label: b.name || b.email }; });
    if (f.type === "user") return (P().options().users || []).map(function (u) { return { value: u.email, label: u.name || u.email }; });
    return (f.options || []).map(function (o) { return { value: o, label: o }; });
  }
  function optionTags(items, selected) {
    return items.map(function (o) {
      return '<option value="' + esc(o.value) + '"' + (String(o.value) === String(selected == null ? "" : selected) ? " selected" : "") + ">" + esc(o.label) + "</option>";
    }).join("");
  }
  function isEmpty(v) { return v == null || v === "" || (Array.isArray(v) && !v.length); }

  /* ---------- Un campo del formulario ---------- */
  function control(f, v) {
    var k = f.key, attr = ' data-k="' + k + '" data-type="' + f.type + '"';
    switch (f.type) {
      case "longtext":
        return '<textarea class="pr-filter__input pc-area" rows="3"' + attr + ">" + esc(v || "") + "</textarea>";
      case "number":
        return '<input type="number" class="pr-filter__input"' + attr + ' value="' + esc(v == null ? "" : v) + '">';
      case "date":
        return '<input type="date" class="pr-filter__input"' + attr + ' value="' + esc((v || "").slice(0, 10)) + '">';
      case "datetime":
        return '<input type="datetime-local" class="pr-filter__input"' + attr + ' value="' + esc(toLocalInput(v)) + '">';
      case "enum": case "owner": case "user":
        return '<select class="pr-filter__input"' + attr + '><option value="">—</option>' + optionTags(choices(f), v) + "</select>";
      case "bool":
        return '<select class="pr-filter__input"' + attr + ">" +
          optionTags([{ value: "", label: "—" }, { value: "true", label: "Sí" }, { value: "false", label: "No" }],
            v === true ? "true" : v === false ? "false" : "") + "</select>";
      case "multi":
        var sel = Array.isArray(v) ? v : [];
        return '<div class="pr-wf-chips"' + attr + ">" + choices(f).map(function (c) {
          var on = sel.indexOf(c.value) !== -1;
          return '<button type="button" class="pr-wf-chip' + (on ? " is-on" : "") + '" data-chip="' + esc(c.value) + '">' +
            (on ? '<i class="fa-solid fa-check"></i> ' : "") + esc(c.label) + "</button>";
        }).join("") + "</div>";
      default:
        var t = f.type === "email" ? "email" : f.type === "phone" ? "tel" : f.type === "url" ? "url" : "text";
        return '<input type="' + t + '" class="pr-filter__input"' + attr + ' value="' + esc(v || "") + '">';
    }
  }

  /* Casilla de un campo `multi` (control()): la usan la ficha, el alta de empresa y otras fichas. */
  function toggleChip(chip) {
    chip.classList.toggle("is-on");
    var on = chip.classList.contains("is-on");
    chip.innerHTML = (on ? '<i class="fa-solid fa-check"></i> ' : "") + esc(chip.getAttribute("data-chip"));
  }

  function readValue(el) {
    var t = el.getAttribute("data-type");
    if (t === "multi") {
      return Array.prototype.map.call(el.querySelectorAll(".pr-wf-chip.is-on"), function (b) { return b.getAttribute("data-chip"); });
    }
    var v = el.value;
    if (t === "bool") return v === "" ? null : v === "true";
    if (t === "number") return v === "" ? null : Number(v);
    return v === "" ? null : v;
  }

  function sameValue(a, b, type) {
    if (isEmpty(a) && isEmpty(b)) return true;
    if (type === "multi") return JSON.stringify((a || []).slice().sort()) === JSON.stringify((b || []).slice().sort());
    if (type === "datetime") return toLocalInput(a) === (b || "");
    if (type === "date") return String(a || "").slice(0, 10) === String(b || "");
    return String(a) === String(b);
  }

  /* =================================================================
     Panel del contacto
     ================================================================= */
  var panel = null;

  function ensurePanel() {
    if (panel) return panel;
    panel = document.createElement("div");
    panel.className = "pr-drawer pc-drawer";
    panel.setAttribute("aria-hidden", "true");
    panel.innerHTML = '<div class="pr-drawer__backdrop" data-pc-close></div>' +
      '<aside class="pr-drawer__panel pc-panel" role="dialog" aria-modal="true">' +
        '<header class="pr-drawer__head"><span class="pr-drawer__eyebrow" id="pcEyebrow">Contacto</span>' +
          '<h2 class="pr-drawer__title" id="pcTitle">—</h2><p class="pr-drawer__sub" id="pcSub"></p>' +
          '<button type="button" class="pr-drawer__close" data-pc-close aria-label="Cerrar">&times;</button></header>' +
        '<div class="pr-drawer__body" id="pcBody"></div>' +
        '<footer class="pr-drawer__foot"><span class="pr-drawer__status" id="pcStatus"></span>' +
          '<button type="button" class="pr-btn" id="pcMerge" hidden title="Fusionar con un contacto duplicado"><i class="fa-solid fa-code-merge"></i> Fusionar</button>' +
          '<button type="button" class="pr-btn pr-btn--danger" id="pcDelete" hidden><i class="fa-regular fa-trash-can"></i></button>' +
          '<button type="button" class="pr-btn pr-btn--primary" id="pcSave"><i class="fa-regular fa-floppy-disk"></i> Guardar</button></footer>' +
      "</aside>";
    document.body.appendChild(panel);
    panel.addEventListener("click", function (e) {
      if (e.target.closest("[data-pc-close]")) return close();
      // Negocios del contacto (prospecting-deals.js): abren su panel encima de éste.
      var dl = e.target.closest("[data-pc-deal]");
      if (dl && window.ProspectingDeals) return window.ProspectingDeals.open({ dealId: Number(dl.getAttribute("data-pc-deal")) });
      if (e.target.closest("[data-pc-adddeal]") && window.ProspectingDeals && pcCurrent) {
        return window.ProspectingDeals.open({ contactId: pcCurrent.id, contactName: pcCurrent.name,
          companyId: pcCurrent.company_id || null, companyName: pcCurrent.company_name || "" });
      }
      var chip = e.target.closest(".pr-wf-chip");
      if (chip && chip.closest("[data-k]")) {
        toggleChip(chip);
        updateCounts();
      }
    });
    panel.addEventListener("input", updateCounts);
    panel.addEventListener("change", updateCounts);
    document.addEventListener("keydown", function (e) { if (e.key === "Escape" && panel.classList.contains("is-open")) close(); });
    return panel;
  }

  function close() {
    if (!panel) return;
    panel.classList.remove("is-open");
    panel.setAttribute("aria-hidden", "true");
  }

  /* n de m completas en cada sección cerrada, y marca de obligatorios vacíos. */
  function updateCounts() {
    if (!panel) return;
    panel.querySelectorAll(".pc-group").forEach(function (g) {
      var els = g.querySelectorAll("[data-k]");
      var filled = Array.prototype.filter.call(els, function (el) { return !isEmpty(readValue(el)); }).length;
      var c = g.querySelector(".pc-group__count");
      if (c) c.textContent = filled + " de " + els.length;
    });
    panel.querySelectorAll(".pc-field.is-required").forEach(function (row) {
      var el = row.querySelector("[data-k]");
      row.classList.toggle("is-missing", isEmpty(readValue(el)));
    });
  }

  /* opts: {contactId?, companyId?, companyName?, requireQualified?, onSaved?}
     Sin companyId (y sin contactId) = contacto nuevo desde cero, con o sin empresa
     (POST /prospecting/contacts). Desde el 2026-11-04 un contacto puede no tener empresa. */
  var pcCompany = { id: null, name: "" };   // empresa elegida en la ficha
  var pcCompanyOrig = null;                  // la que tenía al abrir
  function open(opts) {
    ensurePanel();
    panel.classList.add("is-open");
    panel.setAttribute("aria-hidden", "false");
    document.getElementById("pcStatus").textContent = "";
    document.getElementById("pcBody").innerHTML = '<p class="pr-note">Cargando…</p>';
    var load = opts.contactId ? P().api("/prospecting/contacts/" + opts.contactId) : Promise.resolve(null);
    load.then(function (c) { render(c, opts); }).catch(function (err) {
      document.getElementById("pcBody").innerHTML = '<p class="pr-note">' + esc(err.message) + "</p>";
    });
  }

  var pcCurrent = null;  // el contacto abierto (para «Agregar negocio»)
  function render(c, opts) {
    var isNew = !c;
    c = c || {};
    pcCurrent = isNew ? null : c;
    var req = (opts.requireQualified ? required() : []).concat(alwaysRequired(schema().fields));
    document.getElementById("pcEyebrow").textContent = isNew ? "Nuevo contacto" : "Contacto";
    document.getElementById("pcTitle").textContent = isNew ? "Agregar contacto" : c.name;
    pcCompany = isNew ? { id: opts.companyId || null, name: opts.companyName || "" }
      : { id: c.company_id || null, name: c.company_name || "" };
    pcCompanyOrig = pcCompany.id;
    document.getElementById("pcSub").textContent = (pcCompany.id ? pcCompany.name : "Sin empresa") +
      (c.is_primary && pcCompany.id ? " · contacto principal" : "");
    // Sin empresa (2026-11-25, pedido de la owner): el buscador va en el campo «Company name» y no
    // arriba. Escribir en esa propiedad no asociaba nada, y además al reabrir se veía vacía: en
    // get_contact `company_name` es la empresa del Hub (JOIN) y pisa la propiedad del contacto.
    var coInField = !pcCompany.id;
    var body = coInField ? "" : companyBox();
    if (opts.requireQualified) {
      body += '<div class="pc-banner"><i class="fa-solid fa-circle-exclamation"></i><div><strong>La empresa pasó a Qualified / SQL.</strong> ' +
        "Completá los campos con <span class=\"pc-req\">*</span> para que deje de figurar como «Contacto incompleto».</div></div>";
    }
    if (!isNew) body += gapBanner(c.metric_gaps);
    // Buscador de propiedades (2026-11-06): filtra entre todas las secciones.
    body += '<div class="pc-propsearch"><i class="fa-solid fa-magnifying-glass"></i>' +
      '<input type="search" class="pr-filter__input" id="pcPropQ" placeholder="Buscar propiedad…" autocomplete="off">' +
      '<button type="button" class="pc-propsearch__clear" id="pcPropClear" hidden aria-label="Limpiar">&times;</button></div>' +
      '<p class="pr-note" id="pcPropNone" hidden>Ninguna propiedad coincide.</p>';
    (schema().groups || []).forEach(function (g, gi) {
      var fs = fieldsOf(g);
      if (!fs.length) return;
      var hasReq = fs.some(function (f) { return req.indexOf(f.key) !== -1; });
      var openIt = OPEN_GROUPS.indexOf(g) !== -1 || hasReq;
      body += '<details class="pc-group"' + (openIt ? " open" : "") + "><summary><span>" + esc(g) + '</span><span class="pc-group__count"></span></summary>' +
        '<div class="pc-grid">' + (gi === 0 && !isNew ? createdField(c, g) : "") + fs.map(function (f) {
          if (f.key === "company_name") return companyNameField(f, g, coInField);
          var isReq = req.indexOf(f.key) !== -1;
          var wide = f.type === "longtext" || f.type === "multi";
          return '<label class="pc-field' + (isReq ? " is-required" : "") + (wide ? " pc-field--wide" : "") + '"' +
            ' data-search="' + esc(propNorm([f.label, f.key, f.description, g].join(" "))) + '"' +
            (f.description ? ' title="' + esc(f.description) + '"' : "") + ">" +
            '<span class="pr-filter__label">' + esc(f.label) + (isReq ? ' <span class="pc-req">*</span>' : "") +
              (!isNew && window.ProspectingHistory ? window.ProspectingHistory.button("contact", c.id, f.key) : "") + "</span>" +
            control(f, c[f.key]) + (f.key === "sql_date" ? sqlDatesNote(c) : "") + "</label>";
        }).join("") + "</div></details>";
    });
    if (!isNew) {
      if (c.company_id) {
        body += '<label class="pr-check pc-primary" data-pc-extra><input type="checkbox" id="pcPrimary"' + (c.is_primary ? " checked" : "") + "> Contacto principal de la empresa</label>";
      }
      if ((c.enrollments || []).length) {
        body += '<section class="pr-section" data-pc-extra><h3 class="pr-section__title">Workflows</h3><ul class="pr-events">' +
          c.enrollments.map(function (e) {
            return '<li><span class="pr-events__src pr-events__src--wf">' + esc(e.workflow_name) + "</span> · " + esc(e.status) +
              (e.last_step ? '<div class="pr-note">' + esc(window.ProspectingHistory.nameWorkflows(e.last_step)) + "</div>" : "") + "</li>";
          }).join("") + "</ul></section>";
      }
      if (window.ProspectingDeals && (P().me() || {}).can_see_deals) {  // los BDRs no (2026-11-09)
        body += '<section class="pr-section" data-pc-extra><h3 class="pr-section__title">Negocios (' + (c.deals || []).length + ")" +
          ' <button type="button" class="pr-btn pd-mini" data-pc-adddeal><i class="fa-solid fa-plus"></i> Agregar</button></h3>' +
          ((c.deals || []).length ? '<ul class="pr-events">' + c.deals.map(function (d) {
            return '<li><button type="button" class="pc-deal" data-pc-deal="' + d.id + '"><strong>' + esc(d.name) + "</strong> · " +
              esc(d.stage_label || d.stage_key) + (d.opportunity_id ? " · Opp #" + d.opportunity_id : "") + "</button></li>";
          }).join("") + "</ul>" : '<p class="pr-note">Sin negocios.</p>') + "</section>";
      }
      body += '<details class="pc-group" data-pc-extra><summary><span>Historial</span><span class="pc-group__count">' + (c.events || []).length + "</span></summary>" +
        historyHtml(c.events || []) + "</details>";
    }
    document.getElementById("pcBody").innerHTML = body;
    bindGapLinks();
    bindCompanyBox();
    bindPropSearch();
    updateCounts();
    var del = document.getElementById("pcDelete");
    // Eliminar: todos menos los BDRs (can_delete de /prospecting/me, 2026-11-09); el server frena igual.
    del.hidden = isNew || !((P().me() || {}).can_delete);
    del.onclick = function () {
      if (!confirm("¿Borrar el contacto «" + c.name + "»?")) return;
      P().api("/prospecting/contacts/" + c.id, { method: "DELETE" }).then(function () {
        P().toast("Contacto borrado.");
        close();
        if (opts.onSaved) opts.onSaved(null);
      }).catch(function (err) { alert(err.message); });
    };
    var mg = document.getElementById("pcMerge");
    // Fusionar: mismo permiso que eliminar (uno de los dos se borra).
    mg.hidden = isNew || !((P().me() || {}).can_delete);
    mg.onclick = function () { mergeStart(c, opts); };
    var sv = document.getElementById("pcSave");
    sv.hidden = false;
    sv.onclick = function () { save(c, isNew, opts); };
  }

  /* =================================================================
     Fusionar contactos (2026-11-27). Paso 1: elegir el duplicado (sugeridos por mismo
     nombre, o buscar). Paso 2: cuál queda (sugerido: mail de empresa > más datos > más
     viejo), lo que se pasa solo (vacío en el que queda) y los conflictos (se elige).
     ================================================================= */
  /* Mientras se fusiona, el pie (Fusionar / Eliminar / Guardar) se esconde; render() lo restaura. */
  function mergeMode() {
    ["pcMerge", "pcDelete", "pcSave"].forEach(function (id) { document.getElementById(id).hidden = true; });
    document.getElementById("pcStatus").textContent = "";
  }
  function mergeBack(c, opts) { render(c, opts); }

  function mergeStart(c, opts) {
    mergeMode();
    var body = document.getElementById("pcBody");
    body.innerHTML = '<div class="pc-merge"><p class="pc-merge__lead"><strong>Fusionar «' + esc(c.name) + '»</strong> con otro contacto. ' +
      "Elegí el duplicado; en el paso siguiente ves qué queda y qué se pasa.</p>" +
      '<input type="search" class="pr-filter__input" id="pcMergeQ" placeholder="Buscar por nombre o mail…" autocomplete="off">' +
      '<div id="pcMergeList" class="pc-merge__list"><p class="pr-note">Buscando duplicados…</p></div>' +
      '<div class="pc-merge__actions"><button type="button" class="pr-btn" id="pcMergeBack"><i class="fa-solid fa-arrow-left"></i> Volver</button></div></div>';
    document.getElementById("pcMergeBack").onclick = function () { mergeBack(c, opts); };
    var t = null;
    function load(q) {
      P().api("/prospecting/contacts/" + c.id + "/merge-candidates" + (q ? "?q=" + encodeURIComponent(q) : "")).then(function (r) {
        var list = document.getElementById("pcMergeList");
        if (!list) return;
        var rows = r.candidates || [];
        list.innerHTML = rows.length ? rows.map(function (x) {
          return '<button type="button" class="pc-merge__cand" data-cand="' + x.id + '">' +
            "<strong>" + esc(x.name) + "</strong>" + (x.same_company ? ' <span class="pc-merge__tag">misma empresa</span>' : "") +
            '<span class="pr-note">' + esc(x.email || "sin mail") + " · " + esc(x.company_name || "sin empresa") +
            " · " + x.deal_count + " negocio" + (x.deal_count === 1 ? "" : "s") + "</span></button>";
        }).join("") : '<p class="pr-note">' + (q ? "Nada coincide." : "No hay otro contacto con el mismo nombre. Buscalo por nombre o mail.") + "</p>";
        list.querySelectorAll("[data-cand]").forEach(function (b) {
          b.onclick = function () { mergePreview(c.id, Number(b.getAttribute("data-cand")), contactFlow(c, opts)); };
        });
      }).catch(function (err) { var l = document.getElementById("pcMergeList"); if (l) l.innerHTML = '<p class="pr-note">' + esc(err.message) + "</p>"; });
    }
    document.getElementById("pcMergeQ").oninput = function (e) {
      clearTimeout(t);
      var q = e.target.value.trim();
      t = setTimeout(function () { load(q); }, 250);
    };
    load("");
  }

  function mergeFmt(type, v) {
    if (isEmpty(v)) return '<span class="pr-note">—</span>';
    if (type === "bool") return v === true || v === "true" ? "Sí" : "No";
    if (Array.isArray(v)) return esc(v.join(", "));
    if (type === "datetime") return fmtLocal(v);
    var sv = String(v);
    return '<span title="' + esc(sv) + '">' + esc(sv.length > 60 ? sv.slice(0, 57) + "…" : sv) + "</span>";
  }

  /* Desde el panel de un contacto: «Volver» elige otro duplicado; al fusionar abre el que quedó. */
  function contactFlow(c, opts) {
    return {
      back: function () { mergeStart(c, opts); }, backLabel: "Elegir otro",
      done: function (res, keep) {
        if (opts.onSaved) opts.onSaved(res);
        open(Object.assign({}, opts, { contactId: keep }));
      },
    };
  }

  /* Vista previa de la fusión de dos contactos (la usan el panel del contacto y la lista de
     Duplicados). flow = {back(), backLabel, done(res, keepId), keep?: id sugerido}. */
  function mergePreview(aId, otherId, flow) {
    var body = document.getElementById("pcBody");
    body.innerHTML = '<p class="pr-note">Comparando…</p>';
    P().api("/prospecting/contacts/" + aId + "/merge-preview?other=" + otherId).then(function (pv) {
      var keep = flow.keep || pv.suggested_keep;
      function draw() {
        var k = keep === pv.a.id ? pv.a : pv.b, o = keep === pv.a.id ? pv.b : pv.a;
        var kSide = keep === pv.a.id ? "a" : "b", oSide = kSide === "a" ? "b" : "a";
        var fills = pv.fields.filter(function (f) { return isEmpty(f[kSide]) && !isEmpty(f[oSide]); });
        var conflicts = pv.fields.filter(function (f) { return !isEmpty(f[kSide]) && !isEmpty(f[oSide]); });
        function card(x) {
          var on = x.id === keep;
          return '<label class="pc-merge__card' + (on ? " is-keep" : "") + '"><input type="radio" name="pcKeep" value="' + x.id + '"' + (on ? " checked" : "") + ">" +
            '<span class="pc-merge__badge">' + (on ? "Queda" : "Se borra") + "</span><strong>" + esc(x.name) + "</strong>" +
            '<span class="pr-note">' + esc(x.email || "sin mail") + "</span>" +
            '<span class="pr-note">' + esc(x.company_name || "sin empresa") + " · " + x.deal_count + " negocio" + (x.deal_count === 1 ? "" : "s") +
            (x.hubspot_contact_id ? " · HubSpot " + esc(x.hubspot_contact_id) : "") + "</span></label>";
        }
        var emailRow = (k.email && o.email && k.email.toLowerCase() !== o.email.toLowerCase()) ?
          '<tr><td>Email principal</td><td>' + esc(k.email) + '</td><td><label class="pc-merge__pick"><input type="radio" name="pcPick_email" value="keep" checked> este</label></td>' +
          '<td>' + esc(o.email) + '</td><td><label class="pc-merge__pick"><input type="radio" name="pcPick_email" value="other"> este</label></td></tr>' : "";
        var html = '<div class="pc-merge"><p class="pc-merge__lead">Elegí cuál <strong>queda</strong>. El otro se borra y todo lo suyo pasa al que queda: ' +
          "negocios, historial, workflows. Su mail queda en «Other emails».</p>" +
          '<div class="pc-merge__cards">' + card(pv.a) + card(pv.b) + "</div>";
        html += '<h4 class="pc-merge__h">Se pasan solos (' + fills.length + ')</h4>' +
          (fills.length ? '<p class="pr-note">El que queda no los tiene; se copian del otro.</p><ul class="pc-merge__fills">' + fills.map(function (f) {
            return "<li><span>" + esc(f.label) + "</span>" + mergeFmt(f.type, f[oSide]) + "</li>";
          }).join("") + "</ul>" : '<p class="pr-note">Nada: el que queda ya tiene todo lo que tiene el otro.</p>');
        html += '<h4 class="pc-merge__h">Conflictos (' + (conflicts.length + (emailRow ? 1 : 0)) + ')</h4>' +
          ((conflicts.length || emailRow) ? '<p class="pr-note">Los dos tienen un valor distinto: elegí cuál gana (por defecto, el del que queda).</p>' +
            '<table class="pc-merge__table"><thead><tr><th>Propiedad</th><th colspan="2">Queda</th><th colspan="2">Se borra</th></tr></thead><tbody>' + emailRow +
            conflicts.map(function (f) {
              return "<tr><td>" + esc(f.label) + "</td><td>" + mergeFmt(f.type, f[kSide]) +
                '</td><td><label class="pc-merge__pick"><input type="radio" name="pcPick_' + esc(f.key) + '" value="keep" checked> este</label></td>' +
                "<td>" + mergeFmt(f.type, f[oSide]) +
                '</td><td><label class="pc-merge__pick"><input type="radio" name="pcPick_' + esc(f.key) + '" value="other"> este</label></td></tr>';
            }).join("") + "</tbody></table>" : '<p class="pr-note">Ninguno.</p>');
        html += '<div class="pc-merge__actions"><button type="button" class="pr-btn" id="pcMergeBack"><i class="fa-solid fa-arrow-left"></i> ' + esc(flow.backLabel || "Volver") + "</button>" +
          '<button type="button" class="pr-btn pr-btn--primary" id="pcMergeGo"><i class="fa-solid fa-code-merge"></i> Fusionar</button></div></div>';
        body.innerHTML = html;
        body.querySelectorAll('input[name="pcKeep"]').forEach(function (r) {
          r.onchange = function () { keep = Number(r.value); draw(); };
        });
        document.getElementById("pcMergeBack").onclick = flow.back;
        document.getElementById("pcMergeGo").onclick = function () {
          var choices = {};
          body.querySelectorAll('input[name^="pcPick_"]:checked').forEach(function (r) {
            if (r.value === "other") choices[r.name.slice(7)] = "other";
          });
          if (!confirm("¿Fusionar? «" + o.name + "» (" + (o.email || "sin mail") + ") se borra y queda «" + k.name + "».")) return;
          var go = document.getElementById("pcMergeGo");
          go.disabled = true;
          P().api("/prospecting/contacts/" + aId + "/merge", { method: "POST",
            body: JSON.stringify({ other_id: otherId, keep_id: keep, choices: choices }) }).then(function (res) {
            P().toast("Contactos fusionados.");
            flow.done(res, keep);
          }).catch(function (err) { go.disabled = false; alert(err.message); });
        };
      }
      draw();
    }).catch(function (err) {
      body.innerHTML = '<p class="pr-note">' + esc(err.message) + '</p><div class="pc-merge__actions"><button type="button" class="pr-btn" id="pcMergeBack">Volver</button></div>';
      document.getElementById("pcMergeBack").onclick = flow.back;
    });
  }

  /* =================================================================
     Duplicados (2026-11-27): la lista general, desde Contactos → «Duplicados». Cada grupo
     (mismo nombre + misma empresa / sin empresa / mismo dominio) con el sugerido para quedar;
     «Revisar fusión» abre la misma vista previa, «No son duplicados» lo saca de la lista.
     opts: {onChanged()} — la tabla de contactos se recarga después de fusionar.
     ================================================================= */
  function openDuplicates(opts) {
    opts = opts || {};
    ensurePanel();
    panel.classList.add("is-open");
    panel.setAttribute("aria-hidden", "false");
    pcCurrent = null;
    document.getElementById("pcEyebrow").textContent = "Contactos";
    document.getElementById("pcTitle").textContent = "Duplicados";
    document.getElementById("pcSub").textContent = "Mismo nombre en la misma empresa, sin empresa o con el mismo dominio de mail.";
    mergeMode();
    var body = document.getElementById("pcBody");
    body.innerHTML = '<p class="pr-note">Buscando duplicados…</p>';
    P().api("/prospecting/contacts/duplicates").then(function (r) {
      var groups = r.groups || [];
      if (!groups.length) {
        body.innerHTML = '<p class="pr-note">No hay duplicados para revisar.</p>';
        return;
      }
      body.innerHTML = '<div class="pc-merge"><input type="search" class="pr-filter__input" id="pcDupQ" placeholder="Filtrar por nombre, mail o empresa…" autocomplete="off">' +
        '<p class="pr-note" id="pcDupCount"></p><div class="pc-dups" id="pcDupList"></div></div>';
      function draw(q) {
        q = (q || "").toLowerCase();
        var shown = groups.filter(function (g) {
          return !q || g.contacts.some(function (x) {
            return [x.name, x.email, x.company_name].join(" ").toLowerCase().indexOf(q) !== -1;
          });
        });
        document.getElementById("pcDupCount").textContent = shown.length + " grupo" + (shown.length === 1 ? "" : "s") +
          " · primero los que tienen negocios";
        document.getElementById("pcDupList").innerHTML = shown.map(function (g) {
          var gi = groups.indexOf(g);
          return '<div class="pc-dup">' + g.contacts.map(function (x) {
            var keep = x.id === g.suggested_keep;
            return '<div class="pc-dup__row' + (keep ? " is-keep" : "") + '">' +
              '<div class="pc-dup__who"><strong>' + esc(x.name) + "</strong>" + (keep ? ' <span class="pc-merge__tag">sugerido para quedar</span>' : "") +
              '<span class="pr-note">' + esc(x.email || "sin mail") + " · " + esc(x.company_name || "sin empresa") + " · " +
              x.deal_count + " negocio" + (x.deal_count === 1 ? "" : "s") + "</span></div>" +
              (keep ? '<button type="button" class="pr-btn pd-mini" data-dup-open="' + x.id + '">Ver</button>'
                : '<button type="button" class="pr-btn pd-mini" data-dup-merge="' + gi + ":" + x.id + '"><i class="fa-solid fa-code-merge"></i> Revisar fusión</button>') +
              "</div>";
          }).join("") +
            '<div class="pc-dup__foot"><button type="button" class="pr-btn pd-mini" data-dup-dismiss="' + gi + '">No son duplicados</button></div></div>';
        }).join("") || '<p class="pr-note">Nada coincide.</p>';
      }
      draw("");
      document.getElementById("pcDupQ").oninput = function (e) { draw(e.target.value.trim()); };
      document.getElementById("pcDupList").onclick = function (e) {
        var m = e.target.closest("[data-dup-merge]"), d = e.target.closest("[data-dup-dismiss]"), o = e.target.closest("[data-dup-open]");
        if (o) return open({ contactId: Number(o.getAttribute("data-dup-open")), onSaved: opts.onChanged });
        if (m) {
          var parts = m.getAttribute("data-dup-merge").split(":"), g = groups[Number(parts[0])];
          return mergePreview(g.suggested_keep, Number(parts[1]), {
            keep: g.suggested_keep, backLabel: "Volver a duplicados",
            back: function () { openDuplicates(opts); },
            done: function () { if (opts.onChanged) opts.onChanged(); openDuplicates(opts); },
          });
        }
        if (d) {
          var grp = groups[Number(d.getAttribute("data-dup-dismiss"))];
          if (!confirm("¿Marcar como que NO son la misma persona? No vuelven a aparecer en esta lista.")) return;
          P().api("/prospecting/contacts/duplicates/dismiss", { method: "POST",
            body: JSON.stringify({ ids: grp.contacts.map(function (x) { return x.id; }) }) }).then(function () {
            groups.splice(groups.indexOf(grp), 1);
            draw(document.getElementById("pcDupQ").value.trim());
          }).catch(function (err) { alert(err.message); });
        }
      };
    }).catch(function (err) { body.innerHTML = '<p class="pr-note">' + esc(err.message) + "</p>"; });
  }

  /* =================================================================
     Empresas duplicadas (2026-12-22), desde Empresas → «Duplicados».
     Tres pestañas: «Para decidir» (dos o más que no están en Recycled: una persona elige),
     «Se limpian solas» (sobran Recycled) y «A revisar» (sólo comparten dominio o LinkedIn;
     se pide al abrirla porque tarda). La regla vive en backend/prospecting/company_merge.py.
     opts: {onChanged()} — la tabla y el contador se recargan después de fusionar.
     ================================================================= */
  var CD_TABS = [
    { key: "decide", label: "Para decidir", note: "Dos o más empresas que no están en Recycled. Elegí cuál queda: conserva su status, owner y semana." },
    { key: "auto", label: "Se limpian solas", note: "Sobran las que están en Recycled. Queda la activa o, si todas están en Recycled, la más completa." },
    { key: "review", label: "A revisar", note: "Comparten dominio o LinkedIn, pero pueden ser empresas distintas. La limpieza no las toca." },
  ];
  var CD_BATCH = 20, CD_PAGE = 60;

  function openCompanyDuplicates(opts) {
    opts = opts || {};
    ensurePanel();
    panel.classList.add("is-open");
    panel.setAttribute("aria-hidden", "false");
    pcCurrent = null;
    document.getElementById("pcEyebrow").textContent = "Empresas";
    document.getElementById("pcTitle").textContent = "Duplicados";
    document.getElementById("pcSub").textContent = "Al fusionar, los contactos, negocios e historial pasan a la que queda. No dispara workflows.";
    mergeMode();
    var body = document.getElementById("pcBody");
    var st = { groups: [], review: null, tab: "decide", q: "", shown: CD_PAGE, busy: false };
    body.innerHTML = '<p class="pr-note">Buscando empresas duplicadas…</p>';
    // Si mientras carga se abrió otra cosa en el panel, no pisarla.
    function alive() { return !!document.getElementById("cdRoot"); }
    function plural(n, one, many) { return n + " " + (n === 1 ? one : many); }
    function list(tab) { return tab === "review" ? (st.review || []) : st.groups.filter(function (g) { return g.kind === tab; }); }
    // Si alguien eligió otra que la sugerida, la limpieza masiva no la pisa: ese se fusiona a mano.
    function cleanable() { return list("auto").filter(function (g) { return g.keep === g.suggested_keep; }); }
    function person(email) {
      if (!email) return "sin owner";
      var b = (P().options().bdrs || []).filter(function (x) { return x.email === email; })[0];
      return b ? b.name || email : email;
    }

    function groupHtml(g) {
      var tag = g.kind === "decide" && g.owners > 1 ? '<span class="cd-warn">' + g.owners + " BDRs distintos</span>" : "";
      return '<div class="pc-dup" data-g="' + g._i + '">' + g.companies.map(function (c) {
        var on = c.id === g.keep;
        var meta = [c.domain || "sin dominio", person(c.prospecting_owner_email), c.week_label, c.lead_source,
          c.prospecting_start_date ? "inicio " + P().fmtDate(c.prospecting_start_date) : "",
          c.contact_count ? plural(c.contact_count, "contacto", "contactos") : "",
          c.deal_count ? plural(c.deal_count, "negocio", "negocios") : ""].filter(Boolean).map(esc).join(" · ");
        return '<label class="pc-dup__row cd-row' + (on ? " is-keep" : "") + '">' +
          '<input type="radio" name="cdKeep' + g._i + '" value="' + c.id + '"' + (on ? " checked" : "") + (st.busy ? " disabled" : "") + ">" +
          '<span class="pc-dup__who"><span><strong>' + esc(c.name) + '</strong> <span class="cd-status">' + esc(c.prospecting_status || "Sin status") + "</span>" +
          (on ? ' <span class="pc-merge__tag">queda</span>' : "") + '</span><span class="pr-note">' + meta + "</span></span>" +
          '<a class="cd-open" href="prospecting-company.html?id=' + c.id + '" target="_blank" rel="noopener" title="Abrir ficha" aria-label="Abrir ficha de ' + esc(c.name) + '"><i class="fa-solid fa-arrow-up-right-from-square"></i></a></label>';
      }).join("") + '<div class="pc-dup__foot cd-foot">' + tag + '<span class="cd-spacer"></span>' +
        '<button type="button" class="pr-btn pd-mini" data-cd-dismiss' + (st.busy ? " disabled" : "") + ">No son duplicadas</button>" +
        '<button type="button" class="pr-btn pr-btn--primary pd-mini" data-cd-merge' + (st.busy ? " disabled" : "") + '><i class="fa-solid fa-code-merge"></i> Fusionar</button></div></div>';
    }

    function draw() {
      if (!alive()) return;
      var auto = cleanable(), gone = auto.reduce(function (n, g) { return n + g.companies.length - 1; }, 0);
      document.getElementById("cdTabs").innerHTML = CD_TABS.map(function (t) {
        var n = t.key === "review" && !st.review ? "" : " (" + list(t.key).length + ")";
        return '<button type="button" role="tab" class="cd-tab" aria-selected="' + (st.tab === t.key) + '" data-cd-tab="' + t.key + '">' + t.label + n + "</button>";
      }).join("");
      document.getElementById("cdNote").textContent = CD_TABS.filter(function (t) { return t.key === st.tab; })[0].note;
      var clean = document.getElementById("cdClean");
      clean.hidden = st.tab !== "auto" || (!auto.length && !st.busy);
      if (!st.busy) {
        clean.innerHTML = "<span>Se van <strong>" + plural(gone, "empresa", "empresas") + "</strong> en Recycled y quedan <strong>" + auto.length + "</strong>.</span>" +
          '<button type="button" class="pr-btn pr-btn--primary" id="cdCleanGo"><i class="fa-solid fa-broom"></i> Limpiar las Recycled repetidas</button>';
      }
      var words = propNorm(st.q).split(/\s+/).filter(Boolean);
      var hits = list(st.tab).filter(function (g) {
        var hay = propNorm(g.companies.map(function (c) {
          return [c.name, c.domain, person(c.prospecting_owner_email), c.prospecting_status, c.week_label].join(" ");
        }).join(" "));
        return words.every(function (w) { return hay.indexOf(w) !== -1; });
      });
      var html = hits.slice(0, st.shown).map(groupHtml).join("");
      if (hits.length > st.shown) html += '<button type="button" class="pr-btn" data-cd-more>Ver más (' + (hits.length - st.shown) + ")</button>";
      if (!hits.length) html = '<p class="pr-note">' + (st.tab === "review" && !st.review ? "Buscando…" : words.length ? "Nada coincide." : "No queda nada acá.") + "</p>";
      document.getElementById("cdList").innerHTML = html;
    }

    function prep(groups) {
      groups.forEach(function (g) { g._i = prep.n = (prep.n || 0) + 1; g.keep = g.suggested_keep; });
      return groups;
    }
    function drop(g) {
      st.groups = st.groups.filter(function (x) { return x !== g; });
      if (st.review) st.review = st.review.filter(function (x) { return x !== g; });
    }
    function changed() { if (opts.onChanged) opts.onChanged(st.groups.length); }

    function loadReview() {
      P().api("/prospecting/companies/duplicates?review=1").then(function (r) {
        st.review = prep(r.groups || []);
        draw();
      }).catch(function (err) {
        if (!alive()) return;
        st.tab = "decide";
        draw();
        alert(err.message);
      });
    }

    /* De a tandas: cada una se guarda sola; si se corta, lo hecho queda hecho. */
    function clean() {
      var todo = cleanable(), total = todo.length;
      var gone = todo.reduce(function (n, g) { return n + g.companies.length - 1; }, 0);
      if (!confirm("Se fusionan " + plural(gone, "empresa", "empresas") + " en Recycled con su repetida. Quedan " + total +
        ".\n\nNo se puede deshacer desde el Hub. ¿Seguimos?")) return;
      var done = 0, dropped = 0, skipped = 0, failed = 0;
      st.busy = true;
      draw();
      function progress() {
        var el = document.getElementById("cdClean");
        if (el) el.innerHTML = '<span role="status"><i class="fa-solid fa-spinner fa-spin"></i> Limpiando… ' + done + " de " + total + "</span>";
      }
      function finish(error) {
        st.busy = false;
        draw();
        changed();
        alert((error ? "Se cortó: " + error + "\n\n" : "") + "Se fusionaron " + plural(dropped, "empresa", "empresas") + "." +
          (skipped ? "\nGrupos sin tocar porque cambiaron mientras tanto: " + skipped + ". Volvé a abrir Duplicados para verlos." : "") +
          (failed ? "\n" + plural(failed, "grupo no se pudo", "grupos no se pudieron") + " fusionar." : ""));
      }
      function next() {
        var batch = todo.splice(0, CD_BATCH);
        if (!batch.length) return finish();
        progress();
        P().api("/prospecting/companies/duplicates/clean", { method: "POST",
          body: JSON.stringify({ groups: batch.map(function (g) { return g.ids; }) }) }).then(function (r) {
          done += batch.length;
          dropped += r.dropped;
          skipped += r.skipped;
          failed += (r.errors || []).length;
          batch.forEach(drop);
          // Panel cerrado o en otra cosa: se termina la tanda y no se sigue a ciegas.
          if (!alive() || !panel.classList.contains("is-open")) return finish("cerraste el panel; lo que falta sigue en la lista.");
          next();
        }).catch(function (err) { finish(err.message); });
      }
      next();
    }

    function onClick(e) {
      var t = e.target.closest("[data-cd-tab]");
      if (t) {
        st.tab = t.getAttribute("data-cd-tab");
        st.shown = CD_PAGE;
        draw();
        if (st.tab === "review" && !st.review) loadReview();
        return;
      }
      if (st.busy) return;
      if (e.target.closest("#cdCleanGo")) return clean();
      if (e.target.closest("[data-cd-more]")) { st.shown += CD_PAGE; return draw(); }
      var box = e.target.closest("[data-g]"), m = e.target.closest("[data-cd-merge]"), d = e.target.closest("[data-cd-dismiss]");
      if (!box || (!m && !d)) return;
      var g = list(st.tab).filter(function (x) { return x._i === Number(box.getAttribute("data-g")); })[0];
      if (!g) return;
      var btn = m || d, req;
      if (d) {
        if (!confirm("¿Marcar como que NO son la misma empresa? No vuelven a aparecer juntas en esta lista.")) return;
        req = P().api("/prospecting/companies/duplicates/dismiss", { method: "POST", body: JSON.stringify({ ids: g.ids }) });
      } else {
        var keep = g.companies.filter(function (c) { return c.id === g.keep; })[0];
        var others = g.companies.filter(function (c) { return c.id !== g.keep; });
        if (!confirm("Queda «" + keep.name + "» (" + (keep.prospecting_status || "sin status") + ", " + person(keep.prospecting_owner_email) + ").\n\nSe fusiona" +
          (others.length === 1 ? "" : "n") + ":\n" + others.map(function (c) {
            return "• " + c.name + " (" + (c.prospecting_status || "sin status") + ", " + person(c.prospecting_owner_email) + ")";
          }).join("\n") + "\n\nNo se puede deshacer desde el Hub. ¿Seguimos?")) return;
        req = P().api("/prospecting/companies/duplicates/merge", { method: "POST",
          body: JSON.stringify({ keep_id: g.keep, drop_ids: others.map(function (c) { return c.id; }) }) });
      }
      btn.disabled = true;
      req.then(function () {
        drop(g);
        draw();
        changed();
      }).catch(function (err) { btn.disabled = false; alert(err.message); });
    }

    P().api("/prospecting/companies/duplicates").then(function (r) {
      if (document.getElementById("pcTitle").textContent !== "Duplicados" || !panel.classList.contains("is-open")) return;
      st.groups = prep(r.groups || []);
      if (!list("decide").length && list("auto").length) st.tab = "auto";
      body.innerHTML = '<div class="pc-merge" id="cdRoot"><div class="cd-tabs" role="tablist" id="cdTabs"></div>' +
        '<p class="pr-note" id="cdNote"></p><div class="cd-clean" id="cdClean" hidden></div>' +
        '<input type="search" class="pr-filter__input" id="cdQ" placeholder="Filtrar por empresa, dominio, BDR o semana…" autocomplete="off">' +
        '<div class="pc-dups" id="cdList"></div></div>';
      var root = document.getElementById("cdRoot");
      root.addEventListener("click", onClick);
      root.addEventListener("change", function (e) {
        var box = e.target.closest("[data-g]");
        if (!box || e.target.type !== "radio") return;
        list(st.tab).forEach(function (g) { if (g._i === Number(box.getAttribute("data-g"))) g.keep = Number(e.target.value); });
        draw();
      });
      document.getElementById("cdQ").oninput = function (e) { st.q = e.target.value; st.shown = CD_PAGE; draw(); };
      draw();
    }).catch(function (err) { body.innerHTML = '<p class="pr-note">' + esc(err.message) + "</p>"; });
  }

  /* Buscador de propiedades: sin acentos, por palabras (todas tienen que estar). */
  function propNorm(s) {
    return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
  }
  function filterProps(text) {
    var words = propNorm(text).split(/\s+/).filter(Boolean);
    var on = words.length > 0, any = false;
    panel.querySelectorAll(".pc-group:not([data-pc-extra])").forEach(function (g) {
      var hits = 0;
      g.querySelectorAll(".pc-field").forEach(function (f) {
        var hay = f.getAttribute("data-search") || "";
        var ok = !on || words.every(function (w) { return hay.indexOf(w) !== -1; });
        f.hidden = !ok;
        if (ok) hits++;
      });
      if (on) {
        if (!g.hasAttribute("data-was-open")) g.setAttribute("data-was-open", g.open ? "1" : "0");
        g.hidden = !hits;
        if (hits) g.open = true;
      } else {
        g.hidden = false;
        if (g.hasAttribute("data-was-open")) { g.open = g.getAttribute("data-was-open") === "1"; g.removeAttribute("data-was-open"); }
      }
      if (hits) any = true;
    });
    panel.querySelectorAll("[data-pc-extra]").forEach(function (el) { el.hidden = on; });
    document.getElementById("pcPropNone").hidden = !on || any;
    document.getElementById("pcPropClear").hidden = !on;
  }
  function bindPropSearch() {
    var q = document.getElementById("pcPropQ");
    q.addEventListener("input", function () { filterProps(q.value); });
    q.addEventListener("keydown", function (e) {
      if (e.key === "Escape" && q.value) { e.stopPropagation(); e.preventDefault(); q.value = ""; filterProps(""); }
      else if (e.key === "Enter") {
        e.preventDefault();
        var first = Array.prototype.find.call(panel.querySelectorAll(".pc-group:not([data-pc-extra]) .pc-field"),
          function (f) { return !f.hidden; });
        var ctl = first && first.querySelector("input, select, textarea, button");
        if (ctl) ctl.focus();
      }
    });
    document.getElementById("pcPropClear").addEventListener("click", function () { q.value = ""; filterProps(""); q.focus(); });
  }

  /* Empresa del contacto: buscar y elegir, cambiar o quitar. Se guarda con «Guardar».
     Va arriba si el contacto tiene empresa; sin empresa, en el lugar de «Company name». */
  function companyBox() {
    return '<section class="pc-company"><span class="pr-filter__label">Empresa</span>' + companyPicker("Sin empresa — buscá una para asociarla…") + "</section>";
  }
  function companyPicker(placeholder) {
    return '<div class="pc-company__row"><div class="pr-inbox__pick">' +
      '<input type="text" class="pr-filter__input" id="pcCoQ" placeholder="' + esc(placeholder) + '" autocomplete="off" value="' + esc(pcCompany.name || "") + '">' +
      '<div class="pr-inbox__results" id="pcCoResults" hidden></div></div>' +
      '<a class="pr-btn" id="pcCoOpen" target="_blank" rel="noopener"' + (pcCompany.id ? ' href="prospecting-company.html?id=' + pcCompany.id + '"' : " hidden") + '><i class="fa-solid fa-arrow-up-right-from-square"></i></a>' +
      '<button type="button" class="pr-btn" id="pcCoClear"' + (pcCompany.id ? "" : " hidden") + ">Quitar</button></div>" +
      '<p class="pr-note pc-company__hint" id="pcCoHint"></p>';
  }
  /* «Fecha de creación» (2026-12-10): sólo lectura, sin data-k (save() y el «n de m» la ignoran).
     Es prospect_contacts.created_at: la del alta en el Hub, o la de HubSpot si es más vieja. */
  function createdField(c, g) {
    var search = ' data-search="' + esc(propNorm(["Fecha de creación", "created_at", "create date createdate creado", g].join(" "))) + '"';
    return '<div class="pc-field"' + search + '><span class="pr-filter__label">Fecha de creación</span>' +
      '<input type="text" class="pr-filter__input" value="' + esc(c.created_at ? fmtLocal(c.created_at) : "—") + '" disabled></div>';
  }
  /* «Company name» en el panel: sin empresa es el buscador (asociar o crear); con empresa, sólo
     lectura con la del Hub (se cambia arriba). Ninguno lleva data-k: save() no lo manda como propiedad. */
  function companyNameField(f, g, asPicker) {
    var search = ' data-search="' + esc(propNorm([f.label, f.key, f.description, g, "empresa"].join(" "))) + '"';
    if (asPicker) {
      return '<div class="pc-field pc-field--wide pc-company"' + search + '><span class="pr-filter__label">' + esc(f.label) + "</span>" +
        companyPicker("Buscá o creá la empresa…") + "</div>";
    }
    return '<div class="pc-field"' + search + '><span class="pr-filter__label">' + esc(f.label) + "</span>" +
      '<input type="text" class="pr-filter__input" value="' + esc(pcCompany.name || "") + '" disabled>' +
      '<span class="pr-note">Se cambia arriba, en Empresa.</span></div>';
  }
  function setCompany(id, name) {
    pcCompany = { id: id, name: name || "" };
    document.getElementById("pcCoQ").value = pcCompany.name;
    var open = document.getElementById("pcCoOpen");
    open.hidden = !id;
    if (id) open.href = "prospecting-company.html?id=" + id;
    document.getElementById("pcCoClear").hidden = !id;
    document.getElementById("pcCoHint").textContent = id === pcCompanyOrig ? "" :
      (id ? "Se asocia a esta empresa al guardar." : "Queda sin empresa al guardar.");
  }
  function bindCompanyBox() {
    var q = document.getElementById("pcCoQ"), box = document.getElementById("pcCoResults"), t = null;
    q.addEventListener("input", function () {
      clearTimeout(t);
      var text = q.value.trim();
      if (!text) { box.hidden = true; return; }
      t = setTimeout(function () {
        P().api("/prospecting/companies?q=" + encodeURIComponent(text) + "&page_size=10").then(function (r) {
          box.innerHTML = (r.rows.length ? r.rows.map(function (co) {
            return '<button type="button" data-co="' + co.id + '" data-name="' + esc(co.name) + '"><strong>' + esc(co.name) + "</strong>" +
              (co.domain ? ' <span class="pr-note">' + esc(co.domain) + "</span>" : "") + "</button>";
          }).join("") : '<span class="pr-note">Ninguna empresa coincide.</span>') +
            // Alta manual (2026-11-06): si no está, se crea acá y queda asociada al guardar.
            '<button type="button" data-co-new="1"><i class="fa-solid fa-plus"></i> Crear empresa <strong>«' + esc(text) + "»</strong></button>";
          box.hidden = false;
        }).catch(function (err) { box.innerHTML = '<span class="pr-note">' + esc(err.message) + "</span>"; box.hidden = false; });
      }, 250);
    });
    q.addEventListener("blur", function () {
      setTimeout(function () { box.hidden = true; if (q.value.trim() !== (pcCompany.name || "")) q.value = pcCompany.name || ""; }, 200);
    });
    box.addEventListener("mousedown", function (e) {
      var nb = e.target.closest("[data-co-new]");
      if (nb) {
        e.preventDefault();
        box.hidden = true;
        var emailEl = document.querySelector('#pcBody [data-k="email"]');
        newCompanyModal({ name: q.value.trim(), website: websiteFromEmail(emailEl ? emailEl.value : "") }, function (co) {
          setCompany(co.id, co.name);
        });
        return;
      }
      var b = e.target.closest("[data-co]");
      if (!b) return;
      e.preventDefault();
      setCompany(Number(b.getAttribute("data-co")), b.getAttribute("data-name"));
      box.hidden = true;
    });
    document.getElementById("pcCoClear").addEventListener("click", function () { setCompany(null, ""); });
  }

  function label(key) {
    if (key === "company") return "Empresa";
    var f = schema().fields.filter(function (x) { return x.key === key; })[0];
    return f ? f.label : key;
  }

  function fmtEv(key, v) {
    if (v == null || v === "") return "—";
    var f = schema().fields.filter(function (x) { return x.key === key; })[0];
    if (!f) return v;
    if (f.type === "datetime") return fmtLocal(v);
    if (f.type === "bool") return v === "true" ? "Sí" : v === "false" ? "No" : v;
    if (f.type === "owner" || f.type === "user") return P().ownerName(v) || v;
    return v;
  }

  function bulkTag(src) {
    var m = /^bulk:(\d+)$/.exec(String(src || ""));
    return m ? ' <span class="pr-bulk-tag" title="Cambio hecho con Editar en masa"><i class="fa-solid fa-layer-group"></i> Edición masiva · ' + m[1] + "</span>" : "";
  }

  function historyHtml(events) {
    if (!events.length) return '<p class="pr-note">Sin cambios todavía.</p>';
    return '<ul class="pr-events">' + events.map(function (ev) {
      var sy = /^sync:(contact|deal|company):(\d+)$/.exec(String(ev.source || ""));
      var who = String(ev.source || "").indexOf("workflow:") === 0 ? window.ProspectingHistory.workflowOf(ev.source)
        : sy ? "Copiado " + ({ contact: "del contacto", deal: "del negocio", company: "de la empresa" })[sy[1]] + " #" + sy[2]
        : ev.source === "seed" ? "Datos de prueba" : (P().ownerName(ev.actor) || ev.actor || ev.source);
      var what = ev.field === "__note__" ? "Nota: " + esc(ev.new_value)
        : ev.field ? esc(label(ev.field)) + ": " + esc(fmtEv(ev.field, ev.old_value)) + " → " + esc(fmtEv(ev.field, ev.new_value))
        : esc(ev.new_value === "contact_created" ? "creó el contacto" : ev.new_value || "");
      return '<li><span class="pr-events__when">' + P().fmtDateTime(ev.at) + '</span><span class="pr-events__src">' + esc(who) + "</span>" + bulkTag(ev.source) + " · " + what + "</li>";
    }).join("") + "</ul>";
  }

  /* «Faltan datos» (2026-12-03): qué le falta al contacto para contar en Paneles
     (`metric_gaps` del backend, panels.contact_gaps). Cada campo lleva a su control. */
  function gapBanner(gaps) {
    if (!gaps || !gaps.length) return "";
    return gaps.map(function (g) {
      return '<div class="pc-banner pc-banner--gap"><i class="fa-solid fa-chart-column"></i><div>' +
        "Para que cuente como <strong>" + esc(g.metric_label) + "</strong> en Paneles falta: " +
        g.missing.map(function (m) {
          return '<button type="button" class="pc-gap-link" data-pc-gap="' + esc(m.key) + '">' + esc(m.label) + "</button>";
        }).join(" · ") + "</div></div>";
    }).join("");
  }
  function bindGapLinks() {
    panel.querySelectorAll("[data-pc-gap]").forEach(function (b) {
      b.onclick = function () {
        var el = panel.querySelector('#pcBody [data-k="' + b.getAttribute("data-pc-gap") + '"]');
        if (!el) return;
        var grp = el.closest("details");
        if (grp) grp.open = true;
        var field = el.closest(".pc-field") || el;
        field.scrollIntoView({ block: "center", behavior: "smooth" });
        field.classList.add("is-flash");
        setTimeout(function () { field.classList.remove("is-flash"); }, 1600);
        var ctl = el.matches("input, select, textarea, button") ? el : el.querySelector("input, select, textarea, button");
        if (ctl) ctl.focus({ preventScroll: true });
      };
    });
  }
  /* Después de guardar: lo que ya cuenta y lo que todavía no. */
  function gapToast(before, after) {
    var now = {};
    after.forEach(function (g) { now[g.metric] = g; });
    var parts = [];
    before.forEach(function (g) { if (!now[g.metric]) parts.push("Ahora cuenta como <strong>" + esc(g.metric_label) + "</strong>."); });
    after.forEach(function (g) {
      parts.push('<span class="pr-toast__warn">Todavía no cuenta como ' + esc(g.metric_label) + ": falta " +
        g.missing.map(function (m) { return esc(m.label); }).join(", ") + ".</span>");
    });
    return parts.length ? " " + parts.join(" ") : "";
  }

  function save(c, isNew, opts) {
    var status = document.getElementById("pcStatus");
    var patch = {};
    panel.querySelectorAll("#pcBody [data-k]").forEach(function (el) {
      var k = el.getAttribute("data-k"), t = el.getAttribute("data-type");
      var v = readValue(el);
      if (isNew ? !isEmpty(v) : !sameValue(c[k], v, t)) patch[k] = v;
    });
    var prim = document.getElementById("pcPrimary");
    if (prim && prim.checked !== !!c.is_primary) patch.is_primary = prim.checked;
    var companyChanged = !isNew && (pcCompany.id || null) !== (pcCompanyOrig || null);
    if (!Object.keys(patch).length && !companyChanged && !isNew) { status.textContent = "Sin cambios."; return; }
    if (isNew && !Object.keys(patch).length) { status.textContent = "Completá al menos un campo."; return; }
    status.textContent = "Guardando…";
    var req;
    if (isNew) {
      req = P().api("/prospecting/contacts", { method: "POST",
        body: JSON.stringify(Object.assign({}, patch, { company_id: pcCompany.id || null })) });
    } else {
      req = (Object.keys(patch).length
        ? P().api("/prospecting/contacts/" + c.id, { method: "PATCH", body: JSON.stringify(patch) })
        : Promise.resolve(null)
      ).then(function (saved) {
        if (!companyChanged) return saved;
        return P().api("/prospecting/contacts/" + c.id + "/company", { method: "PATCH",
          body: JSON.stringify({ company_id: pcCompany.id || null }) }).then(function (s2) {
          if (saved) s2.workflows_applied = (saved.workflows_applied || []).concat(s2.workflows_applied || []);
          return s2;
        });
      });
    }
    req.then(function (saved) {
      var applied = (saved.workflows_applied || []).map(function (a) { return "<strong>" + esc(a.name) + "</strong>"; });
      var msg = '<i class="fa-regular fa-user"></i> ' + (isNew ? "Contacto creado." : "Contacto guardado.");
      if (opts.requireQualified && !saved.company_contact_incomplete) msg += " La empresa ya tiene su contacto completo.";
      if (applied.length) msg += " Workflow: " + applied.join(", ") + ".";
      msg += gapToast(isNew ? [] : (c.metric_gaps || []), saved.metric_gaps || []);
      P().toast(msg);
      // La bandeja «Faltan datos» de Paneles se recarga con esto.
      document.dispatchEvent(new CustomEvent("prospecting:gaps-changed"));
      if (opts.requireQualified && saved.missing_required && saved.missing_required.length) {
        status.textContent = "Guardado. Faltan: " + saved.missing_required.map(label).join(", ");
        render(saved, Object.assign({}, opts, { contactId: saved.id }));
        if (opts.onSaved) opts.onSaved(saved);
        return;
      }
      close();
      if (opts.onSaved) opts.onSaved(saved);
    }).catch(function (err) { status.textContent = "Error: " + err.message; });
  }

  /* =================================================================
     «Completá el contacto» (al pasar a Qualified / SQL)
     ================================================================= */
  function completeFlow(company, contacts, onDone) {
    var box = document.createElement("div");
    box.className = "pr-modal";
    var rows = (contacts || []).map(function (c) {
      var miss = c.missing_required || [];
      return '<button type="button" class="pc-pick" data-pick="' + c.id + '"><strong>' + esc(c.name) + "</strong>" +
        '<span class="pr-note">' + esc(c.email || "sin email") + "</span>" +
        (miss.length ? '<span class="pc-miss">Faltan ' + miss.length + "</span>" : '<span class="pc-ok">Completo</span>') + "</button>";
    }).join("");
    box.innerHTML = '<div class="pr-modal__card" role="dialog" aria-modal="true">' +
      "<h3>Completá el contacto</h3>" +
      "<p><strong>" + esc(company.name) + "</strong> pasó a <strong>" + esc(company.prospecting_status) + "</strong>. " +
      "Necesita un contacto con " + required().map(label).join(", ") + ".</p>" +
      (rows ? '<div class="pc-picklist">' + rows + "</div>" : "") +
      '<div class="pr-modal__foot"><button type="button" class="pr-btn" data-x="later">Más tarde</button>' +
      '<button type="button" class="pr-btn pr-btn--primary" data-x="new"><i class="fa-solid fa-plus"></i> Nuevo contacto</button></div></div>';
    document.body.appendChild(box);
    box.addEventListener("click", function (e) {
      var pick = e.target.closest("[data-pick]");
      var x = e.target.closest("[data-x]");
      if (!pick && !x && e.target !== box) return;
      box.remove();
      if (x && x.getAttribute("data-x") === "later") {
        P().toast('<i class="fa-solid fa-circle-exclamation"></i> <strong>' + esc(company.name) + "</strong> queda marcada «Contacto incompleto».");
        if (onDone) onDone(null);
        return;
      }
      if (!pick && !x) { if (onDone) onDone(null); return; }
      open({
        contactId: pick ? Number(pick.getAttribute("data-pick")) : null,
        companyId: company.id, companyName: company.name, requireQualified: true, onSaved: onDone,
      });
    });
  }

  // fieldControl / readFieldValue: el mismo input por tipo, para la edición masiva de prospecting.js.
  /* ---------- Alta manual de una empresa (2026-11-06) ----------
     Lo usan «Nueva empresa» (sección Empresas) y «Crear empresa» del buscador del panel
     del contacto. POST /prospecting/companies: un dominio que ya existe vuelve 409 con la
     empresa, y se ofrece usarla en vez de duplicarla. onCreated(row) recibe {id, name, …}. */
  var FREE_MAIL = ["gmail.com", "googlemail.com", "hotmail.com", "outlook.com", "live.com", "yahoo.com",
                   "icloud.com", "me.com", "aol.com", "proton.me", "protonmail.com"];
  function websiteFromEmail(email) {
    var m = /@([^@\s]+)$/.exec(String(email || "").trim().toLowerCase());
    return m && FREE_MAIL.indexOf(m[1]) === -1 ? m[1] : "";
  }
  /* Propiedades de empresa que el alta manual tiene que pedir además de las fijas: las nuevas
     (Configuración → Propiedades) y las obligatorias editables que el modal no tiene. */
  var NC_FIXED = ["name", "website", "linkedin_url", "industry", "size", "country", "city", "prospecting_owner_email"];
  function extraCompanyFields() {
    var fs = (((P().options() || {}).objects || {}).company || {}).fields || [];
    var extra = fs.filter(function (f) {
      if (f.hidden || NC_FIXED.indexOf(f.key) !== -1) return false;
      return (f.custom && f.editable) || (f.required && f.editable);
    });
    if (!extra.length) return "";
    return '<div data-nc-extra>' + extra.map(function (f) {
      return '<label class="pr-filter' + (f.required ? " is-required" : "") + '"><span class="pr-filter__label">' + esc(f.label) +
        (f.required ? " *" : "") + "</span>" + control(f, null) + "</label>";
    }).join("") + "</div>";
  }

  /* «Propiedades» editables de una empresa en la vista rápida y en la ficha (2026-11-25):
     Lead Source y las creadas en Configuración → Propiedades, con el control de su tipo.
     Las 5 de «Business Dev» van aparte (tienen su propio bloque). */
  var CO_BD_FIXED = ["prospecting_status", "not_icp_reason", "prospecting_owner_email", "prospecting_start_date", "week_label"];
  function companyPropFields() {
    var fs = (((P().options() || {}).objects || {}).company || {}).fields || [];
    return fs.filter(function (f) { return f.editable && !f.hidden && CO_BD_FIXED.indexOf(f.key) === -1; });
  }
  function companyPropsHtml(c, histBtn) {
    var fs = companyPropFields();
    if (!fs.length) return "";
    return '<div class="pr-grid" data-co-props>' + fs.map(function (f) {
      var v = c[f.key];
      if (f.type === "date" && v) v = String(v).slice(0, 10);
      return '<label class="pr-filter' + (f.type === "longtext" || f.type === "multi" ? " pr-filter--full" : "") + '"' +
        (f.description ? ' title="' + esc(f.description) + '"' : "") + '><span class="pr-filter__label">' + esc(f.label) +
        (f.required ? ' <span class="pc-req">*</span>' : "") + (histBtn ? histBtn(c.id, f.key) : "") + "</span>" + control(f, v) + "</label>";
    }).join("") + "</div>";
  }
  /* Lo que cambió en el bloque, como patch para PATCH /prospecting/companies/<id>. */
  function companyPropsPatch(root, c) {
    var patch = {}, miss = [];
    var byKey = {};
    companyPropFields().forEach(function (f) { byKey[f.key] = f; });
    (root.querySelectorAll("[data-co-props] [data-k]") || []).forEach(function (el) {
      var k = el.getAttribute("data-k"), t = el.getAttribute("data-type"), v = readValue(el);
      var before = c[k];
      if (t === "date" && before) before = String(before).slice(0, 10);
      if (!sameValue(before, v, t)) {
        patch[k] = v;
        if (byKey[k] && byKey[k].required && isEmpty(v)) miss.push(byKey[k].label);
      }
    });
    return { patch: patch, missing: miss };
  }
  function bindCompanyProps(root) {
    root.addEventListener("click", function (e) {
      var chip = e.target.closest("[data-co-props] .pr-wf-chip");
      if (chip) toggleChip(chip);
    });
  }

  function newCompanyModal(prefill, onCreated) {
    prefill = prefill || {};
    var O = P().options() || {}, me = P().me() || {};
    var bdrs = O.bdrs || [];
    var mine = bdrs.some(function (b) { return b.email === me.email; }) ? me.email : "";
    // Sólo OWNER_MANAGERS eligen owner (2026-11-24); un BDR la crea a su nombre, con candado (2026-12-16).
    var canOwner = !!me.can_manage_owner;
    var mineName = mine ? (bdrs.filter(function (b) { return b.email === mine; })[0] || {}).name || mine : "";
    var inp = function (id, label, val, ph) {
      return '<label class="pr-filter"><span class="pr-filter__label">' + label + '</span><input type="text" class="pr-filter__input" id="' + id +
        '" value="' + esc(val || "") + '" placeholder="' + esc(ph || "") + '" autocomplete="off"></label>';
    };
    var box = document.createElement("div");
    box.className = "pr-modal";
    box.innerHTML = '<div class="pr-modal__card pr-bulkedit" role="dialog" aria-modal="true">' +
      "<h3>Nueva empresa</h3>" +
      inp("ncName", "Nombre de la empresa *", prefill.name) +
      inp("ncWeb", "Sitio web * (o LinkedIn)", prefill.website, "empresa.com") +
      inp("ncLi", "Página de LinkedIn * (o sitio web)", "", "https://www.linkedin.com/company/…") +
      inp("ncInd", "Industria", "") +
      '<label class="pr-filter"><span class="pr-filter__label">Size</span><select class="pr-filter__input" id="ncSize"><option value="">—</option>' +
        (O.sizes || []).map(function (x) { return '<option value="' + esc(x) + '">' + esc(x) + "</option>"; }).join("") + "</select></label>" +
      inp("ncCountry", "País", "") + inp("ncCity", "Ciudad", "") +
      (canOwner ? '<label class="pr-filter"><span class="pr-filter__label">Prospecting Owner</span><select class="pr-filter__input" id="ncOwner"><option value="">Sin owner</option>' +
        bdrs.map(function (b) { return '<option value="' + esc(b.email) + '"' + (b.email === mine ? " selected" : "") + ">" + esc(b.name || b.email) + "</option>"; }).join("") +
        "</select></label>" : mine ? '<label class="pr-filter"><span class="pr-filter__label">Prospecting Owner</span>' +
        '<div class="pr-filter__input pr-owner-locked" title="La empresa queda a tu nombre"><i class="fa-solid fa-lock"></i> ' + esc(mineName) + "</div></label>" : "") +
      extraCompanyFields() +
      '<p class="pr-note">Entra con Lead Source «Manual» si no se elige otro. Si tiene owner, los workflows le ponen status y start date como a las de Clay.</p>' +
      '<div class="pr-bulkedit__err" id="ncErr" hidden></div>' +
      '<div class="pr-modal__foot"><button type="button" class="pr-btn" data-nc="cancel">Cancelar</button>' +
        '<button type="button" class="pr-btn pr-btn--primary" data-nc="go"><i class="fa-solid fa-plus"></i> Crear empresa</button></div></div>';
    document.body.appendChild(box);
    var q = function (id) { return box.querySelector("#" + id); };
    var running = false;
    var close = function () { if (running) return; box.remove(); document.removeEventListener("keydown", onKey); };
    var onKey = function (e) { if (e.key === "Escape") close(); };
    document.addEventListener("keydown", onKey);
    var err = function (html) { var el = q("ncErr"); el.innerHTML = html; el.hidden = !html; };
    var done = function (row) { close(); if (onCreated) onCreated(row); };
    setTimeout(function () { q(prefill.name ? "ncWeb" : "ncName").focus(); }, 0);
    box.addEventListener("click", function (e) {
      if (e.target === box) return close();
      var chip = e.target.closest("[data-nc-extra] .pr-wf-chip");
      if (chip) { toggleChip(chip); return; }
      var use = e.target.closest("[data-nc-use]");
      if (use) { done({ id: Number(use.getAttribute("data-nc-use")), name: use.getAttribute("data-name") }); return; }
      var b = e.target.closest("[data-nc]");
      if (!b || running) return;
      if (b.getAttribute("data-nc") === "cancel") return close();
      var body = { name: q("ncName").value.trim(), website: q("ncWeb").value.trim(), linkedin_url: q("ncLi").value.trim(),
        industry: q("ncInd").value.trim(), size: q("ncSize").value, country: q("ncCountry").value.trim(),
        city: q("ncCity").value.trim(), prospecting_owner_email: q("ncOwner") ? q("ncOwner").value : mine };
      var miss = [];
      box.querySelectorAll("[data-nc-extra] [data-k]").forEach(function (el) {
        var v = readValue(el), k = el.getAttribute("data-k");
        if (!isEmpty(v)) body[k] = v;
        else if (el.closest(".is-required")) miss.push(el.closest("label").querySelector(".pr-filter__label").textContent.replace(" *", ""));
      });
      if (!body.name) return err("Poné el nombre de la empresa.");
      if (!body.website && !body.linkedin_url) return err("Poné el sitio web o la página de LinkedIn: sin uno de los dos no se puede saber si la empresa ya existe.");
      if (miss.length) return err("Obligatorio: " + esc(miss.join(", ")) + ".");
      running = true;
      b.disabled = true;
      b.innerHTML = '<i class="fa-solid fa-spinner fa-spin"></i> Creando…';
      err("");
      P().api("/prospecting/companies", { method: "POST", body: JSON.stringify(body) }).then(function (row) {
        running = false;
        var wfs = row.workflows_applied || [];
        P().toast('<i class="fa-solid fa-building"></i> Empresa <strong>' + esc(row.name) + "</strong> creada" +
          (wfs.length ? " · corrieron " + wfs.map(function (w) { return "<strong>" + esc(w) + "</strong>"; }).join(", ") : "") + ".");
        done(row);
      }).catch(function (e2) {
        running = false;
        b.disabled = false;
        b.innerHTML = '<i class="fa-solid fa-plus"></i> Crear empresa';
        var ex = e2.existing || (e2.data && e2.data.existing);
        if (ex) {
          err("Ya existe <strong>" + esc(ex.name) + "</strong>" + (ex.domain ? " (" + esc(ex.domain) + ")" : "") +
            (ex.why ? ": tiene " + esc(ex.why) : "") + ". " +
            '<button type="button" class="pr-wf-link" data-nc-use="' + ex.id + '" data-name="' + esc(ex.name) + '">Usar esta</button> · ' +
            '<a href="prospecting-company.html?id=' + ex.id + '" target="_blank" rel="noopener">Abrir</a>');
        } else {
          err(esc(e2.message));
        }
      });
    });
  }

  window.ProspectingContacts = { open: open, completeFlow: completeFlow, close: close, fmtLocal: fmtLocal,
    openDuplicates: openDuplicates, openCompanyDuplicates: openCompanyDuplicates,
    fieldControl: control, readFieldValue: readValue, toggleChip: toggleChip, sameValue: sameValue,
    companyPropsHtml: companyPropsHtml, companyPropsPatch: companyPropsPatch, bindCompanyProps: bindCompanyProps,
    newCompanyModal: newCompanyModal };
})();
