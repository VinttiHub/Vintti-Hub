/* Management Dashboard · sub-pestaña «SQLs» (SQLs by Area).
   Todos los SQLs (AM + Sales + MKT + Otros) con el formato del panel «SQLs by BDR» de
   Prospecting → Paneles (prospecting-panels.js · CountByBdr), sólo el formato visual: 4 KPIs, barras por período,
   mapa de calor por área y detalle al click.
   El backend (GET /dashboards/sqls-by-area, backend/dashboards/sqls_by_area.py) devuelve FILAS
   a nivel registro con `date` + `area`; acá se agrupan. Barra, celda y detalle salen de las
   mismas filas, así que no pueden no cuadrar. */
(function () {
  'use strict';

  // Mismo API_BASE que control-dashboard.js (local → Flask del mismo host; si no, App Runner).
  var _isLocal = ['localhost', '127.0.0.1', '0.0.0.0'].indexOf(location.hostname) !== -1;
  var _defaultApi = _isLocal ? 'http://' + location.hostname + ':5000' : 'https://7m6mw95m8y.us-east-2.awsapprunner.com';
  function apiBase() { return (window.API_BASE || _defaultApi).replace(/\/$/, ''); }

  var AREAS = ['AM', 'Sales', 'MKT', 'Otros'];
  // Paleta de marca: AM violet · Sales blue · MKT magenta · Otros cyan.
  var AREA_COLOR = { AM: '#6c38ff', Sales: '#003bff', MKT: '#ff1fdb', Otros: '#4ba9ff' };
  // Dimensión que reparte Sales / MKT / Otros. AM no depende de ella (sale de las opps).
  var DIMS = [['channel', 'Conversion Channel'], ['origin', 'Origin']];
  var DIM_NAME = { channel: 'Conversion Channel', origin: 'Origin' };
  function areaHint(a, dim) {
    if (a === 'AM') return 'New opportunities by AM (misma regla que la card de Management)';
    if (a === 'Sales') return DIM_NAME[dim] + ' «Outbound…»';
    if (a === 'MKT') return DIM_NAME[dim] + ' de marketing (Website Organic, Social Media, AI, Webinar, Paid Media, Event, Email Marketing, Newsletter, Press Action)';
    return 'Referral, Connected Inbox, Import, NA, Other o sin ' + DIM_NAME[dim];
  }
  var MONTHS = ['ene', 'feb', 'mar', 'abr', 'may', 'jun', 'jul', 'ago', 'sep', 'oct', 'nov', 'dic'];
  var FREQS = [['month', 'Mensual'], ['week', 'Semanal'], ['day', 'Últimos 30 días']];
  var FREQ_WORD = { month: 'mes', week: 'semana', day: 'día' };
  var FREQ_PLURAL = { month: 'meses', week: 'semanas', day: 'días' };
  var FREQ_AVG = { month: 'promedio mensual', week: 'promedio semanal', day: 'promedio diario' };
  var PREF = 'sqa_freq_v1';

  function esc(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function iso(d) {
    return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
  }
  function parse(s) { var p = String(s).slice(0, 10).split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
  function todayIso() { return iso(new Date()); }
  function addDays(s, n) { var d = parse(s); d.setDate(d.getDate() + n); return iso(d); }
  function fmtDate(s) { var d = parse(s); return d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear(); }
  function fmt1(n) { return (Math.round(n * 10) / 10).toString().replace('.', ','); }
  function capital(s) { return s.charAt(0).toUpperCase() + s.slice(1); }

  /* Clave ordenable del período. Semana = lunes de esa semana. */
  function periodKey(s, freq) {
    if (freq === 'day') return String(s).slice(0, 10);
    if (freq === 'week') { var d = parse(s); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return iso(d); }
    return String(s).slice(0, 7);
  }
  function periodLabel(k, freq, short) {
    if (freq === 'day' || freq === 'week') {
      var d = parse(k);
      return d.getDate() + ' ' + MONTHS[d.getMonth()] + (short ? '' : ' ' + d.getFullYear());
    }
    return MONTHS[+k.slice(5, 7) - 1] + ' ' + (short ? '’' + k.slice(2, 4) : k.slice(0, 4));
  }
  /* Todos los períodos entre from y to, también los vacíos (una barra en 0 también es un dato). */
  function periodsBetween(from, to, freq) {
    var out = [], d = parse(from), end = parse(to);
    if (freq === 'week') d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
    else if (freq === 'month') d = new Date(d.getFullYear(), d.getMonth(), 1);
    while (d <= end && out.length < 600) {
      out.push(periodKey(iso(d), freq));
      if (freq === 'day') d.setDate(d.getDate() + 1);
      else if (freq === 'week') d.setDate(d.getDate() + 7);
      else d = new Date(d.getFullYear(), d.getMonth() + 1, 1);
    }
    return out;
  }

  function mount(el) {
    var today = todayIso();
    var DEF = { freq: 'month', from: today.slice(0, 4) + '-01-01', to: today };
    var st = { dim: 'channel', hasOrigin: true, freq: DEF.freq, from: DEF.from, to: DEF.to, ytd: { from: DEF.from, to: DEF.to },
      areas: null, rows: [], loading: true, error: '', reqId: 0 };
    try { var saved = localStorage.getItem(PREF); if (saved && FREQS.some(function (f) { return f[0] === saved; })) st.freq = saved; } catch (e) {}
    if (st.freq === 'day') { st.from = addDays(today, -29); st.to = today; }

    el.innerHTML =
      '<section class="sqa-card">' +
        '<header class="sqa-head">' +
          '<div class="sqa-title"><h2>SQLs by Area</h2></div>' +
          '<div class="sqa-controls">' +
            '<div class="sqa-seg" role="group" aria-label="Clasificar áreas por">' + DIMS.map(function (d) {
              return '<button type="button" data-dim="' + d[0] + '" title="Repartir Sales / MKT / Otros según el ' + d[1] + '">' + d[1] + '</button>';
            }).join('') + '</div>' +
            '<div class="sqa-seg" role="group" aria-label="Frecuencia">' + FREQS.map(function (f) {
              return '<button type="button" data-freq="' + f[0] + '">' + f[1] + '</button>';
            }).join('') + '</div>' +
            '<label class="sqa-date"><span>Desde</span><input type="date" data-from></label>' +
            '<label class="sqa-date"><span>Hasta</span><input type="date" data-to></label>' +
            '<button type="button" class="sqa-btn" data-reset hidden title="Volver a los filtros de inicio">↺ Restablecer</button>' +
          '</div>' +
        '</header>' +
        '<div class="sqa-areas" role="group" aria-label="Áreas" data-areas></div>' +
        '<div class="sqa-kpis" data-kpis></div>' +
        '<div class="sqa-chart" data-chart></div>' +
        '<div class="sqa-rank" data-rank></div>' +
      '</section>' +
      '<div class="sqa-drawer" data-drawer aria-hidden="true">' +
        '<div class="sqa-drawer__backdrop" data-close></div>' +
        '<aside class="sqa-drawer__panel" role="dialog" aria-modal="true">' +
          '<header class="sqa-drawer__head"><div><h3 data-d-title></h3><p data-d-sub></p></div>' +
            '<div class="sqa-drawer__actions"><button type="button" class="sqa-btn" data-csv>Descargar CSV</button>' +
            '<button type="button" class="sqa-drawer__close" data-close aria-label="Cerrar">×</button></div></header>' +
          '<div class="sqa-drawer__body" data-d-body></div>' +
        '</aside>' +
      '</div>';

    var q = function (sel) { return el.querySelector(sel); };
    q('[data-from]').value = st.from;
    q('[data-to]').value = st.to;

    var drawerRows = [], drawerName = '';

    function load() {
      var id = ++st.reqId;
      st.loading = true; st.error = '';
      render();
      var email = (localStorage.getItem('user_email') || sessionStorage.getItem('user_email') || '').trim();
      var headers = { 'Accept': 'application/json' };
      if (email) headers['X-User-Email'] = email;
      var url = apiBase() + '/dashboards/sqls-by-area?from=' + encodeURIComponent(st.from) + '&to=' + encodeURIComponent(st.to);
      fetch(url, { headers: headers, credentials: 'omit' })
        .then(function (res) {
          if (!res.ok) throw new Error('No se pudieron cargar los SQLs (HTTP ' + res.status + ').');
          return res.json();
        })
        .then(function (data) {
          if (id !== st.reqId) return;
          st.rows = (data.rows || []).filter(function (r) { return r.date; });
          // Backend sin `area_origin` (todavía sin deployar): no se ofrece Origin.
          st.hasOrigin = st.rows.every(function (r) { return !!r.area_origin; });
          if (!st.hasOrigin) st.dim = 'channel';
          st.loading = false;
          render();
        })
        .catch(function (err) {
          if (id !== st.reqId) return;
          st.loading = false; st.error = err.message || String(err);
          render();
        });
    }

    function areaOf(r) { return st.dim === 'origin' ? r.area_origin : r.area; }
    function areasOn() { return st.areas || AREAS; }
    function rowsOn() {
      var on = areasOn();
      return st.rows.filter(function (r) { return on.indexOf(areaOf(r)) !== -1 && r.date >= st.from && r.date <= st.to; });
    }
    function isDefault() { return st.dim === 'channel' && st.freq === DEF.freq && st.from === DEF.from && st.to === DEF.to && !st.areas; }

    function renderAreas() {
      var all = !st.areas;
      q('[data-areas]').innerHTML =
        '<button type="button" class="sqa-chip' + (all ? ' is-on' : '') + '" data-area-all>Todas las áreas</button>' +
        AREAS.map(function (a) {
          var on = !all && st.areas.indexOf(a) !== -1;
          return '<button type="button" class="sqa-chip' + (on ? ' is-on' : '') + '" data-area="' + a + '" style="--c:' + AREA_COLOR[a] + '" title="' + esc(areaHint(a, st.dim)) + '">' +
            '<span class="sqa-dot"></span>' + a + '</button>';
        }).join('');
    }

    function kpi(label, value, sub, accent) {
      return '<div class="sqa-kpi' + (accent ? ' sqa-kpi--accent' : '') + '"><span class="sqa-kpi__label">' + esc(label) + '</span>' +
        '<strong class="sqa-kpi__value">' + value + '</strong><span class="sqa-kpi__sub">' + (sub || '') + '</span></div>';
    }

    function render() {
      q('[data-reset]').hidden = isDefault();
      el.querySelectorAll('[data-freq]').forEach(function (b) { b.classList.toggle('is-on', b.getAttribute('data-freq') === st.freq); });
      el.querySelectorAll('[data-dim]').forEach(function (b) {
        var d = b.getAttribute('data-dim');
        b.classList.toggle('is-on', d === st.dim);
        b.setAttribute('aria-pressed', d === st.dim ? 'true' : 'false');
        b.disabled = d === 'origin' && !st.hasOrigin;
      });
      renderAreas();
      if (st.loading || st.error) {
        q('[data-kpis]').innerHTML = '';
        q('[data-chart]').innerHTML = '<p class="sqa-note">' + (st.error ? esc(st.error) : 'Cargando…') + '</p>';
        q('[data-rank]').innerHTML = '';
        return;
      }
      var rows = rowsOn();
      var periods = periodsBetween(st.from, st.to, st.freq);
      var tot = {}, by = {};
      periods.forEach(function (k) { tot[k] = 0; });
      areasOn().forEach(function (a) { by[a] = {}; });
      rows.forEach(function (r) {
        var k = periodKey(r.date, st.freq);
        if (!(k in tot)) return;
        tot[k]++;
        var a = areaOf(r);
        by[a][k] = (by[a][k] || 0) + 1;
      });
      var total = periods.reduce(function (s, k) { return s + tot[k]; }, 0);
      var ranking = areasOn().map(function (a) {
        var t = 0; Object.keys(by[a]).forEach(function (k) { t += by[a][k]; });
        return { area: a, total: t };
      });
      var top = ranking.slice().sort(function (a, b) { return b.total - a.total; })[0];

      // KPIs
      var word = FREQ_WORD[st.freq];
      var last = periods[periods.length - 1], prev = periods[periods.length - 2];
      var best = periods.reduce(function (b, k) { return tot[k] > (b ? tot[b] : -1) ? k : b; }, null);
      var delta = prev != null ? tot[last] - tot[prev] : null;
      // Promedio sin el período en curso (incompleto: bajaría el promedio cada principio de mes).
      var curK = periodKey(todayIso(), st.freq);
      var full = periods.filter(function (k) { return k !== curK; });
      if (!full.length) full = periods;
      var avg = full.length ? full.reduce(function (s, k) { return s + tot[k]; }, 0) / full.length : 0;
      var curLabel = st.freq === 'day' ? 'Hoy' : capital(word) + ' actual';
      q('[data-kpis]').innerHTML =
        kpi('SQLs en el rango', total, periods.length + ' ' + FREQ_PLURAL[st.freq] + ' · ' + FREQ_AVG[st.freq] + ' ' + fmt1(avg) +
          (full.length < periods.length ? ' · sin ' + esc(periodLabel(curK, st.freq, true)) + ' (en curso)' : '')) +
        kpi(curLabel + ' · ' + (last ? periodLabel(last, st.freq) : '—'), last ? tot[last] : 0,
          delta == null ? '' : '<span class="sqa-delta ' + (delta > 0 ? 'is-up' : delta < 0 ? 'is-down' : '') + '">' +
            (delta > 0 ? '▲ +' : delta < 0 ? '▼ ' : '= ') + delta + '</span> vs ' + esc(periodLabel(prev, st.freq)), true) +
        kpi('Mejor ' + word, best && tot[best] ? tot[best] : 0, best && tot[best] ? esc(periodLabel(best, st.freq)) : '—') +
        kpi('Área con más SQLs', top && top.total ? top.total : 0, top && top.total ? esc(top.area) : '—', true);

      // Barras del total
      var max = Math.max.apply(null, periods.map(function (k) { return tot[k]; }).concat([1]));
      var step = Math.ceil(periods.length / 18);
      q('[data-chart]').innerHTML = '<div class="sqa-bars">' + periods.map(function (k, i) {
        var h = tot[k] ? Math.max(4, Math.round(tot[k] / max * 100)) : 0;
        return '<button type="button" class="sqa-bar' + (k === last ? ' is-current' : '') + '" data-period="' + k + '" title="' +
            esc(periodLabel(k, st.freq) + ': ' + tot[k] + ' SQL' + (tot[k] === 1 ? '' : 's')) + '">' +
          '<span class="sqa-bar__track"><span class="sqa-bar__fill" style="height:' + h + '%">' +
            (tot[k] ? '<span class="sqa-bar__val">' + tot[k] + '</span>' : '') + '</span></span>' +
          '<span class="sqa-bar__x">' + (i % step === 0 ? esc(periodLabel(k, st.freq, true)) : '&nbsp;') + '</span></button>';
      }).join('') + '</div>';

      // Mapa de calor: filas = áreas (orden fijo), columnas = períodos
      var cmax = 1;
      ranking.forEach(function (p) { periods.forEach(function (k) { cmax = Math.max(cmax, by[p.area][k] || 0); }); });
      q('[data-rank]').innerHTML = '<div class="sqa-rank__wrap"><table class="sqa-heat"><thead><tr><th class="sqa-heat__name">Área</th>' +
        periods.map(function (k) { return '<th><button type="button" data-period="' + k + '">' + esc(periodLabel(k, st.freq, true)) + '</button></th>'; }).join('') +
        '<th class="sqa-heat__tot">Total</th></tr></thead><tbody>' +
        ranking.map(function (p) {
          var c = AREA_COLOR[p.area];
          return '<tr><th class="sqa-heat__name"><button type="button" data-area-row="' + p.area + '" title="' + esc(areaHint(p.area, st.dim)) + '">' +
              '<span class="sqa-badge" style="--c:' + c + '"></span>' + esc(p.area) + '</button></th>' +
            periods.map(function (k) {
              var v = by[p.area][k] || 0;
              var pct = v ? Math.round(14 + v / cmax * 76) : 0;
              return '<td>' + (v ? '<button type="button" class="sqa-cell" data-area-row="' + p.area + '" data-period="' + k + '" style="--pct:' + pct + '%;--c:' + c + '"' +
                (pct > 55 ? ' data-dark="1"' : '') + ' title="' + esc(p.area + ' · ' + periodLabel(k, st.freq) + ': ' + v) + '">' + v + '</button>'
                : '<span class="sqa-empty">·</span>') + '</td>';
            }).join('') +
            '<td class="sqa-heat__tot"><button type="button" data-area-row="' + p.area + '">' + p.total + '</button></td></tr>';
        }).join('') +
        '</tbody><tfoot><tr><th class="sqa-heat__name">Total</th>' +
        periods.map(function (k) { return '<td><button type="button" data-period="' + k + '">' + (tot[k] || '<span class="sqa-empty">·</span>') + '</button></td>'; }).join('') +
        '<td class="sqa-heat__tot"><button type="button" data-all>' + total + '</button></td></tr></tfoot></table></div>';
    }

    /* ---------- Detalle ---------- */
    function detail(period, area) {
      var rows = rowsOn().filter(function (r) {
        return (!period || periodKey(r.date, st.freq) === period) && (!area || areaOf(r) === area);
      });
      var who = area || (st.areas ? st.areas.join(' + ') : 'Todas las áreas');
      var when = period ? periodLabel(period, st.freq) : fmtDate(st.from) + ' – ' + fmtDate(st.to);
      drawerRows = rows;
      drawerName = 'sqls_' + (area || 'todas') + '_' + (period || st.from + '_' + st.to) + '_por_' + st.dim;
      q('[data-d-title]').textContent = 'SQLs · ' + who + ' · ' + when;
      q('[data-d-sub]').textContent = rows.length + ' SQL' + (rows.length === 1 ? '' : 's') + ' · áreas por ' + DIM_NAME[st.dim];
      q('[data-d-body]').innerHTML = rows.length ? '<div class="sqa-dtable-wrap"><table class="sqa-dtable"><thead><tr>' +
          '<th>Fecha</th><th>Área</th><th>Origin</th><th>Conversion Channel</th><th>Cliente</th><th>Contacto / Posición</th><th>Estado</th><th>Owner / AM</th>' +
        '</tr></thead><tbody>' + rows.map(function (r) {
          var what = esc(r.what || '—');
          if (r.opportunity_id && r.area === 'AM') {
            what = '<a href="opportunity-detail.html?id=' + encodeURIComponent(r.opportunity_id) + '" target="_blank" rel="noopener">' + what + '</a>';
          }
          var who = esc(r.who || '—');
          if (r.account_id) {
            who = '<a href="account-details.html?id=' + encodeURIComponent(r.account_id) + '" target="_blank" rel="noopener">' + who + '</a>';
          }
          return '<tr><td>' + esc(fmtDate(r.date)) + '</td>' +
            '<td><span class="sqa-badge" style="--c:' + AREA_COLOR[areaOf(r)] + '"></span>' + esc(areaOf(r)) + '</td>' +
            '<td>' + esc(r.origin || (r.area === 'AM' || !st.hasOrigin ? '—' : '(sin origin)')) + '</td>' +
            '<td>' + esc(r.channel || (r.area === 'AM' ? '—' : '(sin canal)')) + '</td>' +
            '<td>' + who + '</td><td>' + what + (r.model ? ' <span class="sqa-muted">· ' + esc(r.model) + '</span>' : '') + '</td>' +
            '<td>' + esc(r.stage || '—') + '</td><td>' + esc(r.owner || '—') + '</td></tr>';
        }).join('') + '</tbody></table></div>' : '<p class="sqa-note">Sin SQLs.</p>';
      var d = q('[data-drawer]');
      d.classList.add('is-open');
      d.setAttribute('aria-hidden', 'false');
    }
    function closeDrawer() {
      var d = q('[data-drawer]');
      d.classList.remove('is-open');
      d.setAttribute('aria-hidden', 'true');
    }
    function downloadCsv() {
      var cols = [['date', 'Fecha'], ['area', 'Área'], ['origin', 'Origin'], ['channel', 'Conversion Channel'], ['who', 'Cliente'],
        ['what', 'Contacto / Posición'], ['model', 'Modelo'], ['stage', 'Estado'], ['owner', 'Owner / AM'],
        ['opportunity_id', 'Opportunity ID'], ['account_id', 'Account ID']];
      var cell = function (v) { v = v == null ? '' : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
      var csv = [cols.map(function (c) { return cell(c[1]); }).join(',')].concat(drawerRows.map(function (r) {
        return cols.map(function (c) { return cell(c[0] === 'area' ? areaOf(r) : r[c[0]]); }).join(',');
      })).join('\n');
      var a = document.createElement('a');
      a.href = URL.createObjectURL(new Blob(['﻿' + csv], { type: 'text/csv;charset=utf-8' }));
      a.download = drawerName.replace(/[^\w.-]+/g, '_') + '.csv';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { URL.revokeObjectURL(a.href); }, 1000);
    }

    /* ---------- Eventos ---------- */
    function setRange(from, to) {
      st.from = from; st.to = to;
      q('[data-from]').value = from; q('[data-to]').value = to;
    }
    function reset() {
      var reload = st.from !== DEF.from || st.to !== DEF.to;
      st.dim = 'channel'; st.freq = DEF.freq; st.areas = null; st.ytd = { from: DEF.from, to: DEF.to };
      setRange(DEF.from, DEF.to);
      try { localStorage.setItem(PREF, st.freq); } catch (e) {}
      if (reload) load(); else render();
    }
    el.addEventListener('click', function (e) {
      if (e.target.closest('[data-close]')) return closeDrawer();
      if (e.target.closest('[data-csv]')) return downloadCsv();
      if (e.target.closest('[data-drawer]')) return;
      if (e.target.closest('[data-reset]')) return reset();
      var dm = e.target.closest('[data-dim]');
      if (dm) { st.dim = dm.getAttribute('data-dim'); render(); return; }
      var f = e.target.closest('[data-freq]');
      if (f) {
        var nf = f.getAttribute('data-freq');
        if (nf === st.freq) return;
        var wasDay = st.freq === 'day';
        st.freq = nf;
        try { localStorage.setItem(PREF, nf); } catch (err) {}
        if (nf === 'day') {
          // «Últimos 30 días» fija el rango; al volver a Mensual/Semanal se recupera el anterior.
          st.ytd = { from: st.from, to: st.to };
          setRange(addDays(todayIso(), -29), todayIso());
          load();
        } else if (wasDay) {
          setRange(st.ytd.from, st.ytd.to);
          load();
        } else {
          render();
        }
        return;
      }
      if (e.target.closest('[data-area-all]')) { st.areas = null; render(); return; }
      var chip = e.target.closest('[data-area]');
      if (chip) {
        var a = chip.getAttribute('data-area');
        var on = st.areas ? st.areas.slice() : [];
        var i = on.indexOf(a);
        if (i === -1) on.push(a); else on.splice(i, 1);
        on = AREAS.filter(function (x) { return on.indexOf(x) !== -1; });
        st.areas = (!on.length || on.length === AREAS.length) ? null : on;
        render();
        return;
      }
      if (e.target.closest('[data-all]')) return detail(null, null);
      var b = e.target.closest('[data-period], [data-area-row]');
      if (b) detail(b.getAttribute('data-period'), b.getAttribute('data-area-row'));
    });
    el.addEventListener('change', function (e) {
      if (!e.target.matches('[data-from], [data-to]')) return;
      var from = q('[data-from]').value, to = q('[data-to]').value;
      if (!from || !to || from > to) return;
      st.from = from; st.to = to;
      if (st.freq !== 'day') st.ytd = { from: from, to: to };
      load();
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') closeDrawer(); });

    load();
  }

  /* Se arma la primera vez que se abre la sub-pestaña SQLs. */
  function init() {
    var el = document.getElementById('sqlsByAreaMount');
    var radio = document.getElementById('gsub-sqls');
    if (!el || !radio) return;
    var done = false;
    function go() { if (!done && radio.checked) { done = true; mount(el); } }
    radio.addEventListener('change', go);
    go();
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
