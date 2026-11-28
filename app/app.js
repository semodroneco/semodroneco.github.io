/*
 * SEMO Drone Invoices: computer version.
 * Talks to the owner's Google Apps Script (the same one the phone uses) and keeps clients, services,
 * estimates, invoices and settings in sync with the phone.
 */
(function () {
  'use strict';
  var Core = window.Core;
  var Pdf = window.SemoPdf;

  // ---------- Small helpers ----------
  function $(sel, el) { return (el || document).querySelector(sel); }
  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }
  function load(k) { try { return JSON.parse(localStorage.getItem(k)); } catch (e) { return null; } }
  function store(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch (e) { /* storage full or blocked */ } }
  function drop(k) { try { localStorage.removeItem(k); } catch (e) { /* ignore */ } }
  function copy(obj) { return JSON.parse(JSON.stringify(obj)); }
  function strip(rec) { var o = Object.assign({}, rec); delete o.uid; delete o.updatedAt; return o; }

  var toastTimer = null;
  function toast(msg, isError) {
    var el = $('#toast');
    el.textContent = msg;
    el.className = 'toast show' + (isError ? ' error' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.className = 'toast'; }, isError ? 6000 : 3500);
  }

  function copyText(text) {
    function fallback() {
      var ta = document.createElement('textarea');
      ta.value = text;
      ta.setAttribute('readonly', '');
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = false;
      try { ok = document.execCommand('copy'); } catch (e) { ok = false; }
      document.body.removeChild(ta);
      if (ok) toast('Copied');
      else toast('Couldn\u2019t copy automatically. Select the text and press Ctrl+C.', true);
    }
    if (navigator.clipboard && window.isSecureContext) {
      return navigator.clipboard.writeText(text).then(function () { toast('Copied'); }, fallback);
    }
    fallback();
    return Promise.resolve();
  }

  // ---------- Connection & API ----------
  var CONN = 'semo.conn', CACHE = 'semo.cache', PENDING = 'semo.pending';
  var conn = load(CONN);

  function api(action, body, c) {
    c = c || conn;
    var payload = JSON.stringify(Object.assign({ action: action, key: c.key }, body || {}));
    return fetch(c.url, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, body: payload })
      .catch(function () { throw new Error('Can’t reach your Google script. Check your internet connection.'); })
      .then(function (res) { return res.text(); })
      .then(function (text) {
        var j;
        try { j = JSON.parse(text); } catch (e) {
          throw new Error('Your Google script sent back a web page instead of data. Check that it’s deployed with “Who has access: Anyone”.');
        }
        if (!j.ok) {
          if (j.error === 'wrong_key') throw new Error('That connection key doesn’t match your Google script.');
          if (j.error === 'Unknown action') throw new Error('Your Google script needs updating for the computer version. See Settings → Connection.');
          throw new Error(j.error || 'The request failed.');
        }
        return j;
      });
  }

  // ---------- State & sync ----------
  var KIND = { client: 'clients', service: 'services', document: 'documents' };
  var S;
  function resetState() {
    S = { rev: 0, settings: null, settingsUpdatedAt: 0, clients: {}, services: {}, documents: {}, pending: {},
      loaded: false, sync: { state: 'idle', at: 0, error: '' }, ownerEmail: '', scriptVersion: 0, sigs: {} };
  }
  resetState();

  function restoreCache() {
    var c = load(CACHE);
    if (c && c.url === (conn && conn.url)) {
      S.rev = c.rev || 0;
      S.settings = c.settings || null;
      S.settingsUpdatedAt = c.settingsUpdatedAt || 0;
      S.clients = c.clients || {};
      S.services = c.services || {};
      S.documents = c.documents || {};
      S.loaded = true;
    }
    S.pending = load(PENDING) || {};
    Object.keys(S.pending).forEach(function (k) { applyChange(S.pending[k]); });
  }
  function saveCache() {
    store(CACHE, { url: conn.url, rev: S.rev, settings: S.settings, settingsUpdatedAt: S.settingsUpdatedAt,
      clients: S.clients, services: S.services, documents: S.documents });
  }
  function savePending() { store(PENDING, S.pending); }

  function applyChange(c) {
    if (c.kind === 'settings') {
      if (!c.deleted && c.data) { S.settings = c.data; S.settingsUpdatedAt = c.updatedAt; }
      return;
    }
    var bucket = S[KIND[c.kind]];
    if (!bucket) return;
    if (c.deleted) delete bucket[c.uid];
    else bucket[c.uid] = Object.assign({}, c.data, { uid: c.uid, updatedAt: c.updatedAt });
  }

  /** Records a local edit: shown right away, saved to Google in the background. */
  function stage(kind, uid, data, deleted) {
    var prev = kind === 'settings' ? S.settingsUpdatedAt : ((S[KIND[kind]][uid] || {}).updatedAt || 0);
    var change = { kind: kind, uid: uid, updatedAt: Math.max(Date.now(), prev + 1), deleted: !!deleted, data: deleted ? null : data };
    applyChange(change);
    S.pending[kind + ':' + uid] = change;
    savePending();
    saveCache();
    scheduleSync(300);
  }

  var syncing = false, syncAgain = false, syncTimer = null;
  function scheduleSync(ms) {
    clearTimeout(syncTimer);
    syncTimer = setTimeout(syncNow, ms);
    setSync(S.sync.state === 'error' ? 'error' : 'saving');
  }

  function syncNow() {
    if (!conn) return Promise.resolve();
    if (syncing) { syncAgain = true; return Promise.resolve(); }
    syncing = true;
    clearTimeout(syncTimer);
    if (S.sync.state !== 'error') setSync(Object.keys(S.pending).length ? 'saving' : 'syncing');
    var sent = Object.assign({}, S.pending);
    var changes = Object.keys(sent).map(function (k) { return sent[k]; });
    return api('sync', { since: S.rev, changes: changes }).then(function (r) {
      Object.keys(sent).forEach(function (k) { if (S.pending[k] === sent[k]) delete S.pending[k]; });
      savePending();
      var changed = false;
      r.changes.forEach(function (c) {
        var k = c.kind + ':' + c.uid;
        var p = S.pending[k];
        if (p && p.updatedAt >= c.updatedAt) return; // a newer local edit is still on its way
        var cur = c.kind === 'settings' ? (S.settings ? { updatedAt: S.settingsUpdatedAt } : null) : (S[KIND[c.kind]] || {})[c.uid];
        if (!c.deleted && cur && cur.updatedAt === c.updatedAt) return;
        if (c.deleted && !cur) return;
        applyChange(c);
        changed = true;
      });
      var first = !S.loaded;
      S.rev = r.rev;
      S.loaded = true;
      saveCache();
      setSync('ok');
      if (changed || first) refresh();
    }).catch(function (e) {
      setSync('error', e.message);
      if (!S.loaded) render();
    }).then(function () {
      syncing = false;
      var more = Object.keys(S.pending).length > 0;
      if (syncAgain || more) {
        syncAgain = false;
        if (more) scheduleSync(S.sync.state === 'error' ? 15000 : 400);
      }
    });
  }

  function setSync(state, error) {
    S.sync.state = state;
    if (state === 'ok') { S.sync.at = Date.now(); S.sync.error = ''; }
    if (state === 'error') S.sync.error = error || 'Sync failed';
    var el = $('#sync');
    if (!el) return;
    var label = { idle: '', syncing: 'Syncing…', saving: 'Saving…', ok: 'Synced', error: 'Not synced' }[state] || '';
    el.className = 'sync ' + state;
    el.textContent = label;
    el.title = state === 'error' ? S.sync.error + ' (click to retry)' : state === 'ok' ? 'Synced with your phone at ' + new Date().toLocaleTimeString() : '';
  }

  // ---------- Data helpers ----------
  function settings() { return Object.assign(Core.defaultSettings(), S.settings || {}); }
  function clientOf(d) { return d && d.clientUid ? S.clients[d.clientUid] || null : null; }
  function clientLabel(c) { return c ? (c.name || c.company || 'Unnamed client') : 'No client'; }
  function byName(a, b) { return clientLabel(a).toLowerCase().localeCompare(clientLabel(b).toLowerCase()); }
  function clientsSorted() { return Object.keys(S.clients).map(function (k) { return S.clients[k]; }).sort(byName); }
  function servicesSorted() {
    return Object.keys(S.services).map(function (k) { return S.services[k]; })
      .sort(function (a, b) { return String(a.name).toLowerCase().localeCompare(String(b.name).toLowerCase()); });
  }
  function docsOf(type) {
    return Object.keys(S.documents).map(function (k) { return S.documents[k]; })
      .filter(function (d) { return d.type === type; })
      .sort(function (a, b) { return (b.issueDate - a.issueDate) || ((b.createdAt || 0) - (a.createdAt || 0)) || String(b.number).localeCompare(String(a.number)); });
  }
  function typeLabel(type) { return type === 'INVOICE' ? 'Invoice' : 'Estimate'; }
  function badgeHtml(d) {
    var k = Core.badge(d);
    return '<span class="badge b-' + k.toLowerCase() + '">' + esc(Core.BADGES[k] || k) + '</span>';
  }

  function putDoc(d) { stage('document', d.uid, strip(d)); }
  function putClient(c) { stage('client', c.uid, strip(c)); }
  function putService(s) { stage('service', s.uid, strip(s)); }
  function putSettings(st) { stage('settings', 'settings', st); }

  /** Estimates and invoices share one count, so invoice numbers never fall behind. */
  function assignNumber(type) {
    var st = settings();
    var all = Object.keys(S.documents).map(function (k) { return S.documents[k].number; });
    var n = Core.nextShared(Math.max(Number(st.nextEstimateNumber) || 1, Number(st.nextInvoiceNumber) || 1), all);
    st.nextEstimateNumber = n + 1;
    st.nextInvoiceNumber = n + 1;
    putSettings(st);
    return Core.formatNumber(type === 'INVOICE' ? st.invoicePrefix : st.estimatePrefix, n);
  }

  function newDocData(type) {
    var st = settings();
    var today = Core.today();
    var isInv = type === 'INVOICE';
    return {
      uid: Core.newUid(), type: type, number: '', clientUid: null, issueDate: today,
      dueDate: today + (Number(isInv ? st.invoiceDueDays : st.estimateValidDays) || 0), status: 'DRAFT',
      jobLocation: '', jobDate: null, taxPercent: Number(st.defaultTaxPercent) || 0, discountCents: 0, paidCents: 0,
      notes: '', terms: isInv ? st.invoiceTerms : st.estimateTerms, sourceEstimateUid: null, sentAt: null,
      shareToken: null, viewedAt: null, signerName: null, signedDate: null, signedAt: null, createdAt: Date.now(), items: [],
    };
  }

  // Logo as a small PNG data URL for client pages (the phone does the same).
  var builtInLogo = null;
  function logoForLink() {
    var st = settings();
    if (st.logo) return Promise.resolve(st.logo);
    if (builtInLogo) return Promise.resolve(builtInLogo);
    return Pdf.loadImage('../logo.png').then(function (img) {
      if (!img) return '';
      var scale = Math.min(1, 480 / img.naturalWidth);
      var c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * scale);
      c.height = Math.round(img.naturalHeight * scale);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      builtInLogo = c.toDataURL('image/png');
      return builtInLogo;
    });
  }
  function logoUrl() { return settings().logo || '../logo.png'; }

  function linkFor(token) {
    var base = settings().linkBase || new URL('../', location.href).href;
    return base + '?d=' + token;
  }

  /** Uploads the document for its client link and returns the link. */
  function ensureLink(uid) {
    var d = S.documents[uid];
    var token = d.shareToken || Core.newToken();
    return logoForLink().then(function (logo) {
      return api('publish', { token: token, doc: Core.linkPayload(d, clientOf(d), settings(), logo) });
    }).then(function () {
      var cur = S.documents[uid];
      if (cur && !cur.shareToken) putDoc(Object.assign({}, cur, { shareToken: token }));
      return linkFor(token);
    });
  }

  function signatureFor(token) {
    if (S.sigs[token]) return Promise.resolve(S.sigs[token]);
    return api('status', { tokens: [token] }).then(function (r) {
      var st = r.results && r.results[token];
      if (st && st.signature) S.sigs[token] = st.signature;
      return S.sigs[token] || null;
    }).catch(function () { return null; });
  }

  function buildPdf(uid) {
    var d = S.documents[uid];
    var sig = d.signedAt && d.shareToken ? signatureFor(d.shareToken) : Promise.resolve(null);
    return sig.then(function (signatureUrl) {
      return Pdf.build({ doc: d, client: clientOf(d), settings: settings(), logoUrl: logoUrl(), signatureUrl: signatureUrl });
    });
  }

  function markSent(uid) {
    var d = S.documents[uid];
    if (!d) return;
    putDoc(Object.assign({}, d, { status: d.status === 'DRAFT' ? 'SENT' : d.status, sentAt: Date.now() }));
  }

  // ---------- Routing & rendering ----------
  var UI = { filter: {}, search: {}, clientSearch: '', editor: null, modal: null };

  function route() {
    var parts = location.hash.replace(/^#\/?/, '').split('/');
    return { view: parts[0] || 'estimates', a: parts[1] ? decodeURIComponent(parts[1]) : '', b: parts[2] || '' };
  }
  function go(path) { location.hash = '#/' + path; }

  function refresh() {
    var r = route();
    if ((r.view === 'edit' || r.view === 'new' || r.view === 'client' || r.view === 'settings') && UI.formDirty) {
      var n = $('#remote-note');
      if (n) n.hidden = false;
      return;
    }
    render();
  }

  function render() {
    var root = $('#app');
    if (!conn) { root.innerHTML = viewConnect(); return; }
    if (!S.loaded) {
      root.innerHTML = S.sync.state === 'error'
        ? '<div class="center-card card"><img src="../logo.png" alt="" class="hero-logo"><h2>Couldn’t load your data</h2><p class="err">' + esc(S.sync.error) +
          '</p><div class="row"><button class="btn primary" data-act="retry">Try again</button><button class="btn" data-act="signout">Sign out</button></div></div>'
        : '<div class="center-card card"><img src="../logo.png" alt="" class="hero-logo"><p class="muted">Loading your estimates and invoices…</p><div class="spinner"></div></div>';
      return;
    }
    var r = route();
    if (!$('#shell')) {
      root.innerHTML = '<div id="shell"><header class="top"><a href="#/estimates" class="brand"><img id="brand-logo" alt="SEMO Drone Co"></a>' +
        '<nav id="nav"></nav><button id="sync" class="sync" data-act="sync-now"></button></header>' +
        '<div id="banner"></div><main id="view"></main></div>';
    }
    $('#brand-logo').src = logoUrl();
    var tabs = [['estimates', 'Estimates'], ['invoices', 'Invoices'], ['clients', 'Clients'], ['services', 'Services'], ['settings', 'Settings']];
    var active = { doc: docTab(r.a), edit: docTab(r.a), new: r.a === 'INVOICE' ? 'invoices' : 'estimates', client: 'clients' }[r.view] || r.view;
    $('#nav').innerHTML = tabs.map(function (t) {
      return '<a href="#/' + t[0] + '" class="' + (active === t[0] ? 'active' : '') + '">' + t[1] + '</a>';
    }).join('');
    $('#banner').innerHTML = S.scriptVersion && S.scriptVersion < 2
      ? '<div class="banner">Your Google script is an older version. Update it to sync with the computer: see Settings → Connection.</div>' : '';
    setSync(S.sync.state, S.sync.error);
    UI.formDirty = false;
    var html;
    switch (r.view) {
      case 'invoices': html = viewList('INVOICE'); break;
      case 'doc': html = viewDoc(r.a); break;
      case 'edit': html = viewEditor(r.a, null); break;
      case 'new': html = viewEditor(null, r.a === 'INVOICE' ? 'INVOICE' : 'ESTIMATE'); break;
      case 'clients': html = viewClients(); break;
      case 'client': html = viewClient(r.a); break;
      case 'services': html = viewServices(); break;
      case 'settings': html = viewSettings(); break;
      default: html = viewList('ESTIMATE');
    }
    $('#view').innerHTML = html;
    window.scrollTo(0, UI.keepScroll ? window.scrollY : 0);
    UI.keepScroll = false;
    afterRender(r);
  }
  function docTab(uid) { var d = S.documents[uid]; return d && d.type === 'INVOICE' ? 'invoices' : 'estimates'; }

  function afterRender(r) {
    if (r.view === 'doc') {
      var d = S.documents[r.a];
      if (d && d.signedAt && d.shareToken && !S.sigs[d.shareToken]) {
        signatureFor(d.shareToken).then(function (url) { var img = $('#sig-img'); if (img && url) { img.src = url; img.hidden = false; } });
      }
    }
  }

  // ---------- Views ----------
  function viewConnect() {
    var url = (window.SEMO_CONFIG && window.SEMO_CONFIG.linkServer) || '';
    return '<div class="center-card card connect"><img src="../logo.png" alt="SEMO Drone Co" class="hero-logo">' +
      '<h1>Estimates &amp; invoices</h1>' +
      '<p class="muted">Sign in with your connection key to use SEMO Drone Invoices on this computer. Your data syncs with your phone.</p>' +
      '<label>Connection key<input id="c-key" autocomplete="off" spellcheck="false" placeholder="Paste the key from your phone"></label>' +
      '<p class="hint">On your phone: Settings → Client links &amp; e-signatures → Computer access → Share key.</p>' +
      '<details' + (url ? '' : ' open') + '><summary>Google script address</summary>' +
      '<label>Web app URL<input id="c-url" value="' + esc(url) + '" spellcheck="false" placeholder="https://script.google.com/macros/s/…/exec"></label></details>' +
      '<div class="err" id="c-err"></div><button class="btn primary wide" data-act="connect">Sign in</button></div>';
  }

  function viewList(type) {
    var isInv = type === 'INVOICE';
    var docs = docsOf(type);
    var stats;
    if (isInv) {
      var year = new Date().getFullYear();
      stats = [
        ['Outstanding', docs.filter(function (d) { return Core.badge(d) !== 'PAID'; }).reduce(function (s, d) { return s + Core.totals(d).balance; }, 0)],
        ['Overdue', docs.filter(function (d) { return Core.isOverdue(d); }).reduce(function (s, d) { return s + Core.totals(d).balance; }, 0)],
        ['Paid ' + year, docs.filter(function (d) { return new Date(d.issueDate * 86400000).getUTCFullYear() === year; }).reduce(function (s, d) { return s + Core.totals(d).paid; }, 0)],
      ];
    } else {
      stats = [
        ['Open', docs.filter(function (d) { return ['DRAFT', 'SENT', 'VIEWED'].indexOf(Core.badge(d)) >= 0; }).reduce(function (s, d) { return s + Core.totals(d).total; }, 0)],
        ['Accepted', docs.filter(function (d) { return Core.badge(d) === 'ACCEPTED'; }).reduce(function (s, d) { return s + Core.totals(d).total; }, 0)],
      ];
    }
    var chips = ['ALL'].concat(isInv ? ['DRAFT', 'SENT', 'VIEWED', 'OVERDUE', 'PARTIAL', 'PAID'] : ['DRAFT', 'SENT', 'VIEWED', 'ACCEPTED', 'DECLINED']);
    var f = UI.filter[type] || 'ALL';
    return '<div class="page-head"><h1>' + (isInv ? 'Invoices' : 'Estimates') + '</h1>' +
      '<a class="btn primary" href="#/new/' + type + '">+ New ' + (isInv ? 'invoice' : 'estimate') + '</a></div>' +
      '<div class="stats">' + stats.map(function (s) { return '<div class="stat"><span>' + esc(s[0]) + '</span><strong>' + Core.money(s[1]) + '</strong></div>'; }).join('') + '</div>' +
      '<div class="toolbar"><input type="search" class="search" data-search="' + type + '" placeholder="Search client, number or service" value="' + esc(UI.search[type] || '') + '">' +
      '<div class="chips">' + chips.map(function (c) {
        return '<button class="chip' + (f === c ? ' on' : '') + '" data-act="filter" data-type="' + type + '" data-value="' + c + '">' + (c === 'ALL' ? 'All' : Core.BADGES[c]) + '</button>';
      }).join('') + '</div></div>' +
      '<div class="card table-card"><table class="list"><thead><tr><th>Number</th><th>Client</th><th class="hide-sm">Date</th><th class="hide-sm">' + (isInv ? 'Due' : 'Valid until') +
      '</th><th>Status</th><th class="num">' + (isInv ? 'Balance' : 'Total') + '</th></tr></thead><tbody id="rows">' + listRows(type) + '</tbody></table></div>';
  }

  function listRows(type) {
    var isInv = type === 'INVOICE';
    var f = UI.filter[type] || 'ALL';
    var q = (UI.search[type] || '').trim().toLowerCase();
    var all = docsOf(type);
    var rows = all.filter(function (d) {
      if (f !== 'ALL' && Core.badge(d) !== f) return false;
      if (!q) return true;
      var c = clientOf(d);
      var hay = [d.number, c && c.name, c && c.company, d.jobLocation].concat((d.items || []).map(function (i) { return i.description; })).join(' ').toLowerCase();
      return hay.indexOf(q) >= 0;
    });
    if (!rows.length) {
      return '<tr class="empty"><td colspan="6">' + (all.length ? 'Nothing matches.' :
        'No ' + typeLabel(type).toLowerCase() + 's yet. Click “+ New ' + typeLabel(type).toLowerCase() + '” to create one.') + '</td></tr>';
    }
    return rows.map(function (d) {
      var t = Core.totals(d);
      var first = (d.items || [])[0];
      return '<tr data-href="#/doc/' + esc(d.uid) + '"><td><strong>' + esc(d.number) + '</strong></td><td>' + esc(clientLabel(clientOf(d))) +
        (first ? '<div class="sub">' + esc(first.description) + (d.items.length > 1 ? ' +' + (d.items.length - 1) + ' more' : '') + '</div>' : '') +
        '</td><td class="hide-sm">' + esc(Core.date(d.issueDate)) + '</td><td class="hide-sm">' + esc(Core.date(d.dueDate)) + '</td><td>' + badgeHtml(d) + '</td><td class="num">' +
        Core.money(isInv ? t.balance : t.total) + '</td></tr>';
    }).join('');
  }

  function viewDoc(uid) {
    var d = S.documents[uid];
    if (!d) return '<div class="card pad"><h2>Not found</h2><p>This document was deleted.</p><a class="btn" href="#/estimates">Back</a></div>';
    var c = clientOf(d);
    var t = Core.totals(d);
    var isInv = d.type === 'INVOICE';
    var linked = !isInv ? Object.keys(S.documents).map(function (k) { return S.documents[k]; }).filter(function (x) { return x.sourceEstimateUid === uid; })[0] : null;
    var source = d.sourceEstimateUid ? S.documents[d.sourceEstimateUid] : null;
    var actions = [
      '<button class="btn primary" data-act="email" data-uid="' + uid + '">Email</button>',
      '<button class="btn primary" data-act="textlink" data-uid="' + uid + '">Text link</button>',
      '<button class="btn" data-act="pdf-view" data-uid="' + uid + '">View PDF</button>',
      '<button class="btn" data-act="pdf-download" data-uid="' + uid + '">Download PDF</button>',
      '<a class="btn" href="#/edit/' + esc(uid) + '">Edit</a>',
    ];
    var more = [];
    if (isInv && d.status !== 'PAID') more.push('<button class="btn" data-act="payment" data-uid="' + uid + '">Record payment</button>');
    if (isInv && d.status === 'PAID') more.push('<button class="btn" data-act="unpaid" data-uid="' + uid + '">Undo paid</button>');
    if (!isInv && d.status !== 'ACCEPTED') more.push('<button class="btn" data-act="status" data-status="ACCEPTED" data-uid="' + uid + '">Client accepted</button>');
    if (!isInv && !linked) more.push('<button class="btn" data-act="convert" data-uid="' + uid + '">Convert to invoice</button>');
    if (!isInv && d.status !== 'DECLINED' && !d.signedAt) more.push('<button class="btn" data-act="status" data-status="DECLINED" data-uid="' + uid + '">Mark declined</button>');
    if (d.status === 'DRAFT') more.push('<button class="btn" data-act="mark-sent" data-uid="' + uid + '">Mark as sent</button>');
    if (!isInv && d.status !== 'DRAFT' && !d.signedAt) more.push('<button class="btn" data-act="status" data-status="DRAFT" data-uid="' + uid + '">Mark as draft</button>');
    more.push('<button class="btn" data-act="duplicate" data-uid="' + uid + '">Duplicate</button>');
    more.push('<button class="btn danger" data-act="delete-doc" data-uid="' + uid + '">Delete</button>');

    var link = '';
    if (d.signedAt) {
      link = '<div class="card pad signed"><h3>✔ Signed &amp; accepted by client</h3>' +
        '<img id="sig-img" class="sig" alt="Client signature"' + (S.sigs[d.shareToken] ? ' src="' + esc(S.sigs[d.shareToken]) + '"' : ' hidden') + '>' +
        '<p>Name: ' + esc(d.signerName) + '<br>Date: ' + esc(Core.date(d.signedDate)) + '<br><span class="muted">Signed online ' + esc(Core.stamp(d.signedAt)) + '</span></p></div>';
    } else if (d.shareToken) {
      link = '<div class="card pad"><h3>Online link</h3><p>' + (d.viewedAt ? 'Client opened the link ' + esc(Core.stamp(d.viewedAt)) + '.' : 'Sent. The client hasn’t opened the link yet.') +
        (!isInv ? '<br><span class="muted">Waiting for the client to sign. This updates automatically.</span>' : '') + '</p>' +
        '<button class="btn small" data-act="copy-link" data-uid="' + uid + '">Copy link</button></div>';
    }

    return '<div class="page-head"><div><a href="#/' + (isInv ? 'invoices' : 'estimates') + '" class="back">← ' + (isInv ? 'Invoices' : 'Estimates') + '</a>' +
      '<h1>' + esc(d.number) + ' ' + badgeHtml(d) + '</h1>' +
      '<p class="muted">' + esc(clientLabel(c)) + (d.sentAt ? ' • Sent ' + esc(Core.stamp(d.sentAt)) : '') + '</p></div>' +
      '<div class="amount"><strong>' + Core.money(isInv ? t.balance : t.total) + '</strong><span>' + (isInv ? (t.balance === 0 && t.total > 0 ? 'Paid in full' : 'Balance due') : 'Estimate total') + '</span></div></div>' +
      '<div class="actions">' + actions.join('') + '</div><div class="actions secondary">' + more.join('') + '</div>' +
      (linked ? '<p><a href="#/doc/' + esc(linked.uid) + '">Invoiced as ' + esc(linked.number) + ' →</a></p>' : '') +
      (source ? '<p><a href="#/doc/' + esc(source.uid) + '">From estimate ' + esc(source.number) + ' →</a></p>' : '') +
      '<div class="grid2"><div>' + link +
      '<div class="card pad"><h3>Details</h3><dl>' +
      dl('Date', Core.date(d.issueDate)) + dl(isInv ? 'Due' : 'Valid until', Core.date(d.dueDate)) + dl('Location', d.jobLocation) +
      dl('Flight date', Core.date(d.jobDate)) + dl('Client', c ? [c.name, c.company].filter(Boolean).join(' — ') : '') +
      dl('Email', c && c.email) + dl('Phone', c && Core.phone(c.phone)) + dl('Address', c && c.address) + '</dl>' +
      (d.notes ? '<h3>Notes</h3><p class="pre">' + esc(d.notes) + '</p>' : '') +
      (d.terms ? '<h3>Terms</h3><p class="pre muted">' + esc(d.terms) + '</p>' : '') + '</div></div>' +
      '<div class="card pad"><h3>Items</h3>' + (d.items || []).map(function (i) {
        return '<div class="item"><div><strong>' + esc(i.description) + '</strong><div class="sub">' + esc(Core.num(i.quantity) + (i.unit ? ' ' + i.unit : '') +
          ' × ' + Core.money(i.unitPriceCents)) + '</div>' + (i.details ? '<div class="sub pre">' + esc(i.details) + '</div>' : '') +
          '</div><strong>' + Core.money(Core.lineAmount(i.quantity, i.unitPriceCents)) + '</strong></div>';
      }).join('') + totalsHtml(d, t) + '</div></div>';
  }
  function dl(k, v) { return v ? '<dt>' + esc(k) + '</dt><dd class="pre">' + esc(v) + '</dd>' : ''; }
  function totalsHtml(d, t) {
    var isInv = d.type === 'INVOICE';
    var rows = [['Subtotal', Core.money(t.subtotal)]];
    if (t.discount > 0) rows.push(['Discount', '−' + Core.money(t.discount)]);
    if (Number(d.taxPercent) > 0) rows.push(['Tax (' + Core.num(d.taxPercent) + '%)', Core.money(t.tax)]);
    rows.push(['Total', Core.money(t.total), 1]);
    if (isInv && t.paid > 0) { rows.push(['Paid', '−' + Core.money(t.paid)]); rows.push(['Balance due', Core.money(t.balance), 1]); }
    return '<div class="totals">' + rows.map(function (r) { return '<div class="' + (r[2] ? 'strong' : '') + '"><span>' + r[0] + '</span><span>' + r[1] + '</span></div>'; }).join('') + '</div>';
  }

  // ---------- Editor ----------
  function viewEditor(uid, newType) {
    var src = uid ? S.documents[uid] : null;
    if (uid && !src) return '<div class="card pad"><h2>Not found</h2></div>';
    if (!UI.editor || UI.editor.key !== (uid || 'new:' + newType)) {
      var data = src ? copy(src) : newDocData(newType);
      UI.editor = {
        key: uid || 'new:' + newType, isNew: !src, data: data,
        items: (data.items || []).map(function (i) {
          return { k: Core.newUid(), description: i.description || '', details: i.details || '', qty: Core.num(i.quantity), unit: i.unit || '', rate: Core.moneyInput(i.unitPriceCents) };
        }),
        discount: data.discountCents > 0 ? Core.moneyInput(data.discountCents) : '',
        tax: Number(data.taxPercent) > 0 ? Core.num(data.taxPercent) : '',
        paid: data.paidCents > 0 ? Core.moneyInput(data.paidCents) : '',
      };
      if (!UI.editor.items.length) UI.editor.items.push(blankItem());
    }
    var E = UI.editor, d = E.data, isInv = d.type === 'INVOICE';
    var clientOpts = '<option value="">Choose a client…</option>' + clientsSorted().map(function (c) {
      return '<option value="' + esc(c.uid) + '"' + (c.uid === d.clientUid ? ' selected' : '') + '>' + esc(clientLabel(c) + (c.name && c.company ? ' — ' + c.company : '')) + '</option>';
    }).join('') + '<option value="__new">+ Add new client…</option>';
    return '<div class="page-head"><div><a href="' + (E.isNew ? '#/' + (isInv ? 'invoices' : 'estimates') : '#/doc/' + esc(d.uid)) + '" class="back">← Cancel</a>' +
      '<h1>' + (E.isNew ? 'New ' + typeLabel(d.type).toLowerCase() : 'Edit ' + esc(d.number)) + '</h1></div>' +
      '<button class="btn primary" data-act="ed-save">Save</button></div>' +
      '<div id="remote-note" class="banner" hidden>Changes arrived from your phone. They’ll show after you save or cancel.</div>' +
      (d.signedAt ? '<div class="banner warn">' + esc(d.signerName || 'The client') + ' already signed this estimate online. Changes here update your copy and PDF, but not the version they signed.</div>' : '') +
      '<div class="grid2 editor"><div>' +
      '<div class="card pad"><h3>Client</h3><select data-ed="clientUid">' + clientOpts + '</select>' +
      '<div id="ed-client-note" class="hint">' + clientNote(d) + '</div></div>' +
      '<div class="card pad"><h3>Details</h3><div class="row2">' +
      '<label>Date<input type="date" data-ed="issueDate" value="' + Core.dayToIso(d.issueDate) + '"></label>' +
      '<label>' + (isInv ? 'Due date' : 'Valid until') + '<input type="date" data-ed="dueDate" value="' + Core.dayToIso(d.dueDate) + '"></label></div>' +
      '<label>Job / flight location<input data-ed="jobLocation" value="' + esc(d.jobLocation) + '" placeholder="Address or site"></label>' +
      '<label>Flight date (optional)<input type="date" data-ed="jobDate" value="' + Core.dayToIso(d.jobDate) + '"></label></div>' +
      '<div class="card pad"><h3>Notes &amp; terms</h3><label>Notes to client<textarea rows="3" data-ed="notes">' + esc(d.notes) + '</textarea></label>' +
      '<label>Terms<textarea rows="4" data-ed="terms">' + esc(d.terms) + '</textarea></label></div>' +
      '</div><div><div class="card pad"><h3>Line items</h3><div id="ed-items">' + itemsHtml() + '</div>' +
      '<div class="row"><button class="btn" data-act="ed-add">+ Blank item</button><button class="btn" data-act="ed-from-services">+ From services</button></div></div>' +
      '<div class="card pad"><h3>Totals</h3><div class="row3">' +
      '<label>Discount ($)<input inputmode="decimal" data-ed-num="discount" value="' + esc(E.discount) + '"></label>' +
      '<label>Sales tax (%)<input inputmode="decimal" data-ed-num="tax" value="' + esc(E.tax) + '"></label>' +
      (isInv ? '<label>Already paid ($)<input inputmode="decimal" data-ed-num="paid" value="' + esc(E.paid) + '"></label>' : '') +
      '</div><div id="ed-totals">' + totalsHtml(editorDoc(), Core.totals(editorDoc())) + '</div></div>' +
      '<div class="err" id="ed-err"></div><button class="btn primary wide" data-act="ed-save">' + (E.isNew ? 'Save ' + typeLabel(d.type).toLowerCase() : 'Save changes') + '</button></div></div>';
  }
  function blankItem() { return { k: Core.newUid(), description: '', details: '', qty: '1', unit: '', rate: '' }; }
  function clientNote(d) {
    var c = clientOf(d);
    return c && !c.email ? 'This client has no email address yet. Add one on the Clients page to email them.' : '';
  }
  function itemsHtml() {
    var E = UI.editor;
    return E.items.map(function (it, i) {
      return '<div class="ed-item" data-k="' + it.k + '"><div class="ed-item-head"><span>Item ' + (i + 1) + '</span><span>' +
        '<button class="icon" title="Move up" data-act="ed-up" data-i="' + i + '"' + (i === 0 ? ' disabled' : '') + '>↑</button>' +
        '<button class="icon" title="Move down" data-act="ed-down" data-i="' + i + '"' + (i === E.items.length - 1 ? ' disabled' : '') + '>↓</button>' +
        '<button class="icon" title="Remove" data-act="ed-del" data-i="' + i + '">✕</button></span></div>' +
        '<input data-item="' + i + '" data-f="description" placeholder="Service / description" value="' + esc(it.description) + '">' +
        '<textarea rows="1" data-item="' + i + '" data-f="details" placeholder="Details (optional)">' + esc(it.details) + '</textarea>' +
        '<div class="row4"><label>Qty<input inputmode="decimal" data-item="' + i + '" data-f="qty" value="' + esc(it.qty) + '"></label>' +
        '<label>Unit<input data-item="' + i + '" data-f="unit" value="' + esc(it.unit) + '" placeholder="hour, acre…"></label>' +
        '<label>Rate ($)<input inputmode="decimal" data-item="' + i + '" data-f="rate" value="' + esc(it.rate) + '"></label>' +
        '<div class="amt"><span>Amount</span><strong id="amt-' + it.k + '">' + Core.money(Core.lineAmount(Core.parseNumber(it.qty), Core.parseMoney(it.rate))) + '</strong></div></div></div>';
    }).join('');
  }
  function editorItems() {
    return UI.editor.items.filter(function (it) { return it.description.trim() || (Core.parseMoney(it.rate) || 0) !== 0; }).map(function (it) {
      return { description: it.description.trim(), details: it.details.trim(), quantity: Core.parseNumber(it.qty) || 0, unit: it.unit.trim(), unitPriceCents: Core.parseMoney(it.rate) || 0 };
    });
  }
  function editorDoc() {
    var E = UI.editor;
    return Object.assign({}, E.data, {
      items: E.items.map(function (it) { return { quantity: Core.parseNumber(it.qty) || 0, unitPriceCents: Core.parseMoney(it.rate) || 0 }; }),
      discountCents: Core.parseMoney(E.discount) || 0,
      taxPercent: Core.parseNumber(E.tax) || 0,
      paidCents: E.data.type === 'INVOICE' ? (Core.parseMoney(E.paid) || 0) : 0,
    });
  }
  function updateEditorTotals() {
    var el = $('#ed-totals');
    if (el) { var d = editorDoc(); el.innerHTML = totalsHtml(d, Core.totals(d)); }
  }
  function rerenderItems() { $('#ed-items').innerHTML = itemsHtml(); updateEditorTotals(); }

  function saveEditor() {
    var E = UI.editor, d = E.data;
    var items = editorItems();
    var err = $('#ed-err');
    if (!d.clientUid) { err.textContent = 'Choose a client first.'; return; }
    if (!items.length) { err.textContent = 'Add at least one line item.'; return; }
    var out = Object.assign({}, d, {
      items: items,
      discountCents: Math.max(Core.parseMoney(E.discount) || 0, 0),
      taxPercent: Math.max(Core.parseNumber(E.tax) || 0, 0),
      paidCents: d.type === 'INVOICE' ? Math.max(Core.parseMoney(E.paid) || 0, 0) : 0,
    });
    if (!out.number) out.number = assignNumber(out.type);
    if (E.isNew) out.createdAt = Date.now();
    // Keep anything the server set meanwhile (e.g. the client signed while this was open).
    var cur = S.documents[out.uid];
    if (cur) ['shareToken', 'viewedAt', 'signerName', 'signedDate', 'signedAt'].forEach(function (f) { if (cur[f] && !out[f]) out[f] = cur[f]; });
    if (cur && cur.signedAt && (out.status === 'DRAFT' || out.status === 'SENT')) out.status = 'ACCEPTED';
    putDoc(out);
    UI.editor = null;
    UI.formDirty = false;
    toast(typeLabel(out.type) + ' ' + out.number + ' saved');
    go('doc/' + out.uid);
  }

  // ---------- Clients ----------
  function viewClients() {
    return '<div class="page-head"><h1>Clients</h1><a class="btn primary" href="#/client/new">+ New client</a></div>' +
      '<div class="toolbar"><input type="search" class="search" data-client-search placeholder="Search by name, email or phone" value="' + esc(UI.clientSearch) + '"></div>' +
      '<div class="card table-card"><table class="list"><thead><tr><th>Name</th><th class="hide-sm">Company</th><th class="hide-sm">Email</th><th>Phone</th><th class="num">Owes</th></tr></thead><tbody id="client-rows">' +
      clientRows() + '</tbody></table></div>';
  }
  function owedBy(uid) {
    return Object.keys(S.documents).map(function (k) { return S.documents[k]; })
      .filter(function (d) { return d.clientUid === uid && d.type === 'INVOICE' && Core.badge(d) !== 'PAID'; })
      .reduce(function (s, d) { return s + Core.totals(d).balance; }, 0);
  }
  function clientRows() {
    var q = UI.clientSearch.trim().toLowerCase();
    var qd = q.replace(/\D/g, '');
    var list = clientsSorted().filter(function (c) {
      if (!q) return true;
      return [c.name, c.company, c.email, c.phone].join(' ').toLowerCase().indexOf(q) >= 0 ||
        (qd.length >= 3 && String(c.phone || '').replace(/\D/g, '').indexOf(qd) >= 0);
    });
    if (!list.length) return '<tr class="empty"><td colspan="5">' + (Object.keys(S.clients).length ? 'Nothing matches.' : 'No clients yet.') + '</td></tr>';
    return list.map(function (c) {
      var owed = owedBy(c.uid);
      return '<tr data-href="#/client/' + esc(c.uid) + '"><td><strong>' + esc(c.name || '—') + '</strong></td><td class="hide-sm">' + esc(c.company) + '</td><td class="hide-sm">' + esc(c.email) +
        '</td><td>' + esc(Core.phone(c.phone)) + '</td><td class="num' + (owed ? ' owe' : '') + '">' + (owed ? Core.money(owed) : '') + '</td></tr>';
    }).join('');
  }
  function viewClient(uid) {
    var isNew = uid === 'new';
    var c = isNew ? { uid: Core.newUid(), name: '', company: '', email: '', phone: '', address: '', notes: '' } : S.clients[uid];
    if (!c) return '<div class="card pad"><h2>Not found</h2><a class="btn" href="#/clients">Back</a></div>';
    var docs = isNew ? [] : Object.keys(S.documents).map(function (k) { return S.documents[k]; }).filter(function (d) { return d.clientUid === uid; })
      .sort(function (a, b) { return b.issueDate - a.issueDate; });
    return '<div class="page-head"><div><a href="#/clients" class="back">← Clients</a><h1>' + (isNew ? 'New client' : esc(clientLabel(c))) + '</h1></div></div>' +
      '<div id="remote-note" class="banner" hidden>Changes arrived from your phone. They’ll show after you save.</div>' +
      '<div class="grid2"><div class="card pad" id="client-form" data-uid="' + esc(c.uid) + '" data-new="' + (isNew ? 1 : 0) + '">' +
      field('Name', 'name', c.name) + field('Company (optional)', 'company', c.company) + field('Email', 'email', c.email, 'email') +
      '<label>Phone<input data-cf="phone" data-phone inputmode="tel" placeholder="(573)555-0100" value="' + esc(Core.phone(c.phone)) + '"></label>' +
      '<label>Address<textarea rows="2" data-cf="address">' + esc(c.address) + '</textarea></label>' +
      '<label>Private notes (not shown to client)<textarea rows="2" data-cf="notes">' + esc(c.notes) + '</textarea></label>' +
      '<div class="err" id="cf-err"></div><div class="row"><button class="btn primary" data-act="client-save">Save client</button>' +
      (isNew ? '' : '<button class="btn danger" data-act="client-delete" data-uid="' + esc(c.uid) + '">Delete</button>') + '</div></div>' +
      (isNew ? '' : '<div class="card pad"><h3>Estimates &amp; invoices</h3>' + (docs.length ? docs.map(function (d) {
        return '<a class="doc-line" href="#/doc/' + esc(d.uid) + '"><span><strong>' + esc(d.number) + '</strong> ' + badgeHtml(d) + '<br><span class="sub">' +
          esc(Core.date(d.issueDate)) + '</span></span><strong>' + Core.money(Core.totals(d).total) + '</strong></a>';
      }).join('') : '<p class="muted">None yet.</p>') +
      '<div class="row"><a class="btn" href="#/new/ESTIMATE" data-act="new-for-client" data-uid="' + esc(c.uid) + '" data-type="ESTIMATE">+ Estimate</a>' +
      '<a class="btn" href="#/new/INVOICE" data-act="new-for-client" data-uid="' + esc(c.uid) + '" data-type="INVOICE">+ Invoice</a></div></div>') + '</div>';
  }
  function field(label, key, value, type) {
    return '<label>' + esc(label) + '<input data-cf="' + key + '"' + (type ? ' type="' + type + '"' : '') + ' value="' + esc(value) + '"></label>';
  }
  function readClientForm(root) {
    var o = {};
    root.querySelectorAll('[data-cf]').forEach(function (el) { o[el.getAttribute('data-cf')] = el.value.trim(); });
    o.phone = Core.phone(o.phone);
    return o;
  }

  // ---------- Services ----------
  function viewServices() {
    var list = servicesSorted();
    return '<div class="page-head"><h1>Services &amp; rates</h1><button class="btn primary" data-act="service-edit" data-uid="">+ New service</button></div>' +
      '<p class="muted">Saved services can be added to estimates and invoices in one click.</p>' +
      '<div class="card table-card"><table class="list"><thead><tr><th>Service</th><th class="hide-sm">Description</th><th class="num">Rate</th></tr></thead><tbody>' +
      (list.length ? list.map(function (s) {
        return '<tr data-act="service-edit" data-uid="' + esc(s.uid) + '"><td><strong>' + esc(s.name) + '</strong></td><td class="hide-sm">' + esc(s.description) + '</td><td class="num">' +
          Core.money(s.unitPriceCents) + (s.unit ? ' / ' + esc(s.unit) : '') + '</td></tr>';
      }).join('') : '<tr class="empty"><td colspan="3">No services yet.</td></tr>') + '</tbody></table></div>';
  }

  // ---------- Settings ----------
  function viewSettings() {
    var st = settings();
    function f(label, key, opts) {
      opts = opts || {};
      var v = st[key];
      if (opts.area) return '<label>' + esc(label) + '<textarea rows="' + (opts.rows || 3) + '" data-sf="' + key + '">' + esc(v) + '</textarea></label>';
      return '<label>' + esc(label) + '<input data-sf="' + key + '"' + (opts.type ? ' type="' + opts.type + '"' : '') + (opts.phone ? ' data-phone inputmode="tel"' : '') +
        (opts.mode ? ' inputmode="' + opts.mode + '"' : '') + ' value="' + esc(opts.phone ? Core.phone(v) : v) + '"></label>';
    }
    return '<div class="page-head"><h1>Settings</h1><button class="btn primary" data-act="settings-save">Save</button></div>' +
      '<div id="remote-note" class="banner" hidden>Settings changed on your phone. Reload this page to see them (unsaved changes here would be lost).</div>' +
      '<div class="grid2"><div>' +
      '<div class="card pad"><h3>Logo</h3><div class="logo-row"><img src="' + esc(logoUrl()) + '" alt="Logo" class="logo-preview" id="logo-preview">' +
      '<div><label class="btn">Use a different logo<input type="file" accept="image/*" id="logo-file" hidden></label>' +
      (st.logo ? '<button class="btn link" data-act="logo-reset">Back to SEMO Drone Co logo</button>' : '') + '</div></div>' +
      '<p class="hint">Printed at the top of every estimate and invoice.</p></div>' +
      '<div class="card pad"><h3>Business info (printed on documents)</h3>' + f('Business name', 'name') + f('Your name', 'ownerName') +
      f('Business email', 'email', { type: 'email' }) + f('Phone', 'phone', { phone: true }) + f('Address', 'address', { area: true, rows: 2 }) +
      f('Website', 'website') + f('FAA Part 107 certificate # (optional)', 'part107') + '</div>' +
      '<div class="card pad"><h3>Numbering</h3><div class="row2">' + f('Estimate prefix', 'estimatePrefix') + f('Invoice prefix', 'invoicePrefix') + '</div>' +
      '<label>Next number<input data-sf="nextNumber" inputmode="numeric" value="' +
        Math.max(Number(st.nextEstimateNumber) || 1, Number(st.nextInvoiceNumber) || 1) + '"></label>' +
      '<p class="hint">Estimates and invoices share one count. An invoice made from an estimate keeps its number (EST-0007 \u2192 INV-0007).</p></div>' +
      '</div><div>' +
      '<div class="card pad"><h3>Appearance</h3><div class="theme-choice">' +
      [['system', 'Match this computer'], ['light', 'Light'], ['dark', 'Dark']].map(function (o) {
        return '<button class="chip' + (currentTheme() === o[0] ? ' on' : '') + '" data-act="theme" data-value="' + o[0] + '">' + o[1] + '</button>';
      }).join('') + '</div><p class="hint">Saved on this computer only. The phone app follows the phone\u2019s own setting.</p></div>' +
      '<div class="card pad"><h3>Defaults</h3>' + f('Default sales tax (%)', 'defaultTaxPercent', { mode: 'decimal' }) +
      '<div class="row2">' + f('Invoice due in (days)', 'invoiceDueDays', { mode: 'numeric' }) + f('Estimate valid for (days)', 'estimateValidDays', { mode: 'numeric' }) + '</div>' +
      f('Payment instructions (invoices)', 'paymentInstructions', { area: true }) + f('Default invoice terms', 'invoiceTerms', { area: true }) +
      f('Default estimate terms', 'estimateTerms', { area: true }) + '</div>' +
      '<div class="card pad"><h3>Email templates</h3><p class="hint">Placeholders: {client}, {number}, {total}, {balance}, {date}, {due_date}, {business}</p>' +
      f('Estimate subject', 'estimateSubject') + f('Estimate message', 'estimateBody', { area: true, rows: 6 }) +
      f('Invoice subject', 'invoiceSubject') + f('Invoice message', 'invoiceBody', { area: true, rows: 6 }) + '</div>' +
      '<div class="card pad"><h3>Connection</h3><p>Emails from this computer are sent from <strong>' + esc(S.ownerEmail || 'your Google account') + '</strong>.</p>' +
      '<p class="hint">Client links: ' + esc(st.linkBase || new URL('../', location.href).href) + '</p>' +
      '<p class="hint">Google script: ' + esc(conn.url) + (S.scriptVersion ? ' (version ' + S.scriptVersion + ')' : '') + '</p>' +
      '<div class="row"><button class="btn" data-act="sync-now">Sync now</button><button class="btn danger" data-act="signout">Sign out of this computer</button></div></div>' +
      '</div></div>';
  }

  function readSettingsForm() {
    var st = settings();
    document.querySelectorAll('[data-sf]').forEach(function (el) {
      var k = el.getAttribute('data-sf');
      var v = el.value;
      if (k === 'nextNumber') {
        var n = Math.max(parseInt(v, 10) || Math.max(Number(st.nextEstimateNumber) || 1, Number(st.nextInvoiceNumber) || 1), 1);
        st.nextEstimateNumber = n;
        st.nextInvoiceNumber = n;
      }
      else if (k === 'invoiceDueDays' || k === 'estimateValidDays') st[k] = parseInt(v, 10) >= 0 ? parseInt(v, 10) : st[k];
      else if (k === 'defaultTaxPercent') st[k] = Math.max(Core.parseNumber(v) || 0, 0);
      else if (k === 'phone') st[k] = Core.phone(v);
      else st[k] = v;
    });
    if (UI.pendingLogo !== undefined) { st.logo = UI.pendingLogo; st.logoUpdatedAt = Date.now(); }
    return st;
  }

  // ---------- Appearance (saved on this computer only) ----------
  var THEME = 'semo.theme';
  function currentTheme() {
    var t = null;
    try { t = localStorage.getItem(THEME); } catch (e) { /* blocked */ }
    return t === 'light' || t === 'dark' ? t : 'system';
  }
  function applyTheme(t) {
    if (t === 'light' || t === 'dark') document.documentElement.setAttribute('data-theme', t);
    else document.documentElement.removeAttribute('data-theme');
  }

  // ---------- Modals ----------
  function openModal(html) {
    var root = $('#modal');
    root.innerHTML = '<div class="modal-back" data-act="modal-close"></div><div class="modal" role="dialog" aria-modal="true">' + html + '</div>';
    root.hidden = false;
    var f = root.querySelector('.modal input:not([type=checkbox]), .modal textarea');
    if (f) f.focus();
  }
  function closeModal() { var root = $('#modal'); root.hidden = true; root.innerHTML = ''; UI.modal = null; }
  function modalBusy(on, label) {
    var b = $('#modal [data-primary]');
    if (b) { b.disabled = on; if (label) b.textContent = label; }
  }

  function confirmBox(title, text, label, fn) {
    UI.modal = { kind: 'confirm', fn: fn };
    openModal('<h2>' + esc(title) + '</h2><p>' + esc(text) + '</p><div class="modal-actions"><button class="btn" data-act="modal-close">Cancel</button>' +
      '<button class="btn danger" data-act="confirm-yes" data-primary>' + esc(label) + '</button></div>');
  }

  function openEmail(uid) {
    var d = S.documents[uid], c = clientOf(d), st = settings(), isEst = d.type === 'ESTIMATE';
    var vals = Core.templateValues(d, c, st);
    UI.modal = { kind: 'email', uid: uid };
    openModal('<h2>Email ' + (isEst ? 'estimate' : 'invoice') + ' ' + esc(d.number) + '</h2>' +
      '<p class="hint">Sends from ' + esc(S.ownerEmail || 'your Google account') + ' with the PDF attached. A copy appears in that account’s Sent folder.</p>' +
      '<label>To<input id="m-to" type="email" multiple value="' + esc(c && c.email || '') + '"></label>' +
      '<label>CC (optional)<input id="m-cc" type="email" multiple></label>' +
      '<label>Subject<input id="m-subject" value="' + esc(Core.fill(isEst ? st.estimateSubject : st.invoiceSubject, vals)) + '"></label>' +
      '<label>Message<textarea id="m-body" rows="9">' + esc(Core.fill(isEst ? st.estimateBody : st.invoiceBody, vals)) + '</textarea></label>' +
      '<label class="check"><input type="checkbox" id="m-link" checked> Include a “' + (isEst ? 'Review &amp; sign estimate' : 'View invoice') + '” button</label>' +
      '<div class="err" id="m-err"></div><div class="modal-actions"><button class="btn" data-act="modal-close">Cancel</button>' +
      '<button class="btn primary" data-act="email-send" data-primary>Send</button></div>');
  }

  function sendEmail() {
    var uid = UI.modal.uid, d = S.documents[uid], isEst = d.type === 'ESTIMATE';
    var to = $('#m-to').value.trim(), cc = $('#m-cc').value.trim(), subject = $('#m-subject').value, body = $('#m-body').value;
    var withLink = $('#m-link').checked;
    if (!to) { $('#m-err').textContent = 'Enter the client’s email address.'; return; }
    modalBusy(true, 'Sending…');
    var label = isEst ? 'Review & sign estimate' : 'View invoice';
    var linkP = withLink ? ensureLink(uid) : Promise.resolve(null);
    Promise.all([linkP, buildPdf(uid)]).then(function (res) {
      var link = res[0], pdf = res[1];
      var base64 = pdf.output('datauristring').split(',')[1];
      return api('sendEmail', {
        to: to, cc: cc, subject: subject, fromName: settings().name,
        text: Core.plainText(body, label, link),
        html: link ? Core.emailHtml(body, label, link, settings().name) : '',
        attachment: { name: Pdf.fileName(d.number), base64: base64, type: 'application/pdf' },
      });
    }).then(function () {
      markSent(uid);
      closeModal();
      toast('Sent to ' + to);
      render();
    }).catch(function (e) {
      modalBusy(false, 'Send');
      $('#m-err').textContent = e.message;
    });
  }

  function openTextLink(uid) {
    var d = S.documents[uid], c = clientOf(d);
    UI.modal = { kind: 'text', uid: uid };
    openModal('<h2>Text link to client</h2><div id="tl-body"><p class="muted">Creating secure link…</p><div class="spinner"></div></div>' +
      '<div class="modal-actions"><button class="btn" data-act="modal-close">Close</button></div>');
    ensureLink(uid).then(function (link) {
      if (!UI.modal || UI.modal.uid !== uid) return;
      UI.modal.link = link;
      var msg = Core.textMessage(S.documents[uid], c, settings(), link);
      $('#tl-body').innerHTML =
        '<p class="hint">Google Messages for web can’t be filled in by other websites, so it takes three quick steps:</p>' +
        '<ol class="steps">' +
        '<li><label>Client mobile number<span class="inline"><input id="tl-phone" data-phone inputmode="tel" placeholder="(573)555-0100" value="' +
          esc(c ? Core.phone(c.phone) : '') + '"><button class="btn" data-act="tl-copy-phone">Copy number</button></span></label></li>' +
        '<li><a class="btn" href="https://messages.google.com/web/conversations/new" target="_blank" rel="noopener">Open Google Messages ↗</a> ' +
          '<span class="hint">Paste the number into the “To” box and choose it.</span></li>' +
        '<li><label>Message<textarea id="tl-msg" rows="5">' + esc(msg) + '</textarea></label>' +
          '<button class="btn primary" data-act="tl-copy-msg">Copy message</button> <span class="hint">Paste it into the message box and send.</span></li></ol>' +
        '<p class="hint or">Or, if this computer has a texting app connected to your phone (Phone Link on Windows, Messages on a Mac with iPhone), ' +
          'open it with the number and message already filled in:</p>' +
        '<div class="row"><button class="btn" data-act="tl-sms">Open texting app</button><button class="btn link" data-act="tl-copy-link">Copy link only</button></div>';
    }).catch(function (e) {
      $('#tl-body').innerHTML = '<p class="err">' + esc(e.message) + '</p>';
    });
  }

  function openPayment(uid) {
    var d = S.documents[uid], t = Core.totals(d);
    UI.modal = { kind: 'payment', uid: uid };
    openModal('<h2>Record payment</h2><p>Balance due: <strong>' + Core.money(t.balance) + '</strong>. Paying the full balance marks the invoice paid.</p>' +
      '<label>Amount received ($)<input id="p-amt" inputmode="decimal" value="' + Core.moneyInput(t.balance) + '"></label><div class="err" id="p-err"></div>' +
      '<div class="modal-actions"><button class="btn" data-act="modal-close">Cancel</button><button class="btn primary" data-act="payment-save" data-primary>Record</button></div>');
  }

  function recordPayment(uid, cents) {
    var d = S.documents[uid], t = Core.totals(d);
    var paid = Math.max((Number(d.paidCents) || 0) + cents, 0);
    var status = paid >= t.total && t.total > 0 ? 'PAID' : (d.status === 'PAID' ? 'SENT' : d.status);
    putDoc(Object.assign({}, d, { paidCents: paid, status: status }));
  }

  function openServicePicker() {
    UI.modal = { kind: 'pick-service' };
    var list = servicesSorted();
    openModal('<h2>Add a service</h2><div class="pick-list">' + (list.length ? list.map(function (s) {
      return '<button class="pick" data-act="pick-service" data-uid="' + esc(s.uid) + '"><span><strong>' + esc(s.name) + '</strong><br><span class="sub">' + esc(s.description) +
        '</span></span><span>' + Core.money(s.unitPriceCents) + (s.unit ? '/' + esc(s.unit) : '') + '</span></button>';
    }).join('') : '<p class="muted">No saved services. Add them on the Services page.</p>') + '</div>' +
      '<div class="modal-actions"><button class="btn" data-act="modal-close">Close</button></div>');
  }

  function openNewClient() {
    UI.modal = { kind: 'new-client' };
    openModal('<h2>New client</h2><div id="nc-form">' + field('Name', 'name', '') + field('Company (optional)', 'company', '') + field('Email', 'email', '', 'email') +
      '<label>Phone<input data-cf="phone" data-phone inputmode="tel" placeholder="(573)555-0100"></label>' +
      '<label>Address<textarea rows="2" data-cf="address"></textarea></label></div><div class="err" id="nc-err"></div>' +
      '<div class="modal-actions"><button class="btn" data-act="modal-close">Cancel</button><button class="btn primary" data-act="new-client-save" data-primary>Add client</button></div>');
  }

  function openServiceEdit(uid) {
    var s = uid ? S.services[uid] : { uid: Core.newUid(), name: '', description: '', unit: '', unitPriceCents: 0 };
    UI.modal = { kind: 'service', uid: s.uid, isNew: !uid };
    openModal('<h2>' + (uid ? 'Edit service' : 'New service') + '</h2>' +
      '<label>Name<input id="s-name" value="' + esc(s.name) + '"></label>' +
      '<label>Description<textarea id="s-desc" rows="2">' + esc(s.description) + '</textarea></label>' +
      '<div class="row2"><label>Rate ($)<input id="s-rate" inputmode="decimal" value="' + (uid ? Core.moneyInput(s.unitPriceCents) : '') + '"></label>' +
      '<label>Per (unit)<input id="s-unit" value="' + esc(s.unit) + '" placeholder="hour, acre, package…"></label></div><div class="err" id="s-err"></div>' +
      '<div class="modal-actions">' + (uid ? '<button class="btn danger left" data-act="service-delete">Delete</button>' : '') +
      '<button class="btn" data-act="modal-close">Cancel</button><button class="btn primary" data-act="service-save" data-primary>Save</button></div>');
  }

  // ---------- Actions ----------
  var actions = {
    'modal-close': closeModal,
    retry: function () { render(); syncNow(); },
    'sync-now': function () { syncNow().then(function () { if (S.sync.state === 'ok') toast('Synced'); else toast(S.sync.error, true); }); },
    signout: function () {
      confirmBox('Sign out of this computer?', 'Your data stays in your Google account and on your phone. You’ll need the connection key to sign in again.', 'Sign out', function () {
        drop(CONN); drop(CACHE); drop(PENDING);
        conn = null;
        resetState();
        location.hash = '';
        render();
      });
    },
    connect: function () {
      var key = ($('#c-key').value || '').replace(/\s+/g, '');
      var url = ($('#c-url').value || '').trim().split('?')[0].replace(/\/u\/\d+\//, '/');
      var err = $('#c-err');
      if (!/^https:\/\/script\.google\.com\/.+\/exec$/.test(url)) { err.textContent = 'Enter your Google script’s Web app URL (it ends in /exec).'; return; }
      if (!key) { err.textContent = 'Paste your connection key.'; return; }
      err.textContent = '';
      var btn = $('[data-act=connect]');
      btn.disabled = true; btn.textContent = 'Signing in…';
      var candidate = { url: url, key: key };
      api('ping', {}, candidate).then(function (r) {
        conn = candidate;
        store(CONN, conn);
        resetState();
        S.ownerEmail = r.email || '';
        S.scriptVersion = r.version || 1;
        restoreCache();
        render();
        return syncNow();
      }).catch(function (e) {
        btn.disabled = false; btn.textContent = 'Sign in';
        err.textContent = e.message;
      });
    },
    filter: function (el) { UI.filter[el.dataset.type] = el.dataset.value; UI.keepScroll = true; render(); },
    email: function (el) { openEmail(el.dataset.uid); },
    'email-send': sendEmail,
    textlink: function (el) { openTextLink(el.dataset.uid); },
    'tl-copy-msg': function () { copyText($('#tl-msg').value); markSent(UI.modal.uid); },
    'tl-copy-link': function () { copyText(UI.modal.link); markSent(UI.modal.uid); },
    'tl-copy-phone': function () {
      var v = $('#tl-phone').value.trim();
      if (!v) { toast('Enter the client’s mobile number first.', true); return; }
      copyText(v);
    },
    'tl-sms': function () {
      var digits = Core.phoneDigits($('#tl-phone').value);
      if (digits.length !== 10) { toast('Enter the client’s 10-digit mobile number first.', true); return; }
      markSent(UI.modal.uid);
      window.location.href = 'sms:+1' + digits + '?body=' + encodeURIComponent($('#tl-msg').value);
    },
    'copy-link': function (el) { var d = S.documents[el.dataset.uid]; if (d && d.shareToken) copyText(linkFor(d.shareToken)); },
    'pdf-view': function (el) {
      var w = window.open('', '_blank');
      buildPdf(el.dataset.uid).then(function (pdf) {
        var url = pdf.output('bloburl');
        if (w) w.location = url; else window.open(url, '_blank');
      }).catch(function (e) { if (w) w.close(); toast('Couldn’t make the PDF: ' + e.message, true); });
    },
    'pdf-download': function (el) {
      var d = S.documents[el.dataset.uid];
      buildPdf(d.uid).then(function (pdf) { pdf.save(Pdf.fileName(d.number)); }).catch(function (e) { toast('Couldn’t make the PDF: ' + e.message, true); });
    },
    payment: function (el) { openPayment(el.dataset.uid); },
    'payment-save': function () {
      var cents = Core.parseMoney($('#p-amt').value);
      if (!cents || cents <= 0) { $('#p-err').textContent = 'Enter the amount received.'; return; }
      recordPayment(UI.modal.uid, cents);
      closeModal();
      toast('Payment recorded');
      render();
    },
    unpaid: function (el) { var d = S.documents[el.dataset.uid]; recordPayment(d.uid, -(Number(d.paidCents) || 0)); render(); },
    status: function (el) {
      var d = S.documents[el.dataset.uid];
      putDoc(Object.assign({}, d, { status: el.dataset.status }));
      render();
    },
    'mark-sent': function (el) { markSent(el.dataset.uid); render(); },
    convert: function (el) {
      var est = S.documents[el.dataset.uid];
      var inv = newDocData('INVOICE');
      Object.assign(inv, {
        clientUid: est.clientUid, jobLocation: est.jobLocation, jobDate: est.jobDate, taxPercent: est.taxPercent,
        discountCents: est.discountCents, notes: est.notes, sourceEstimateUid: est.uid, items: copy(est.items || []),
      });
      // Keep the estimate's number (EST-0007 -> INV-0007) unless that invoice number is already taken.
      var st = settings();
      var matching = Core.matchingInvoiceNumber(est.number, st.estimatePrefix, st.invoicePrefix);
      var taken = docsOf('INVOICE').some(function (d) { return d.number === matching; });
      inv.number = matching && !taken ? matching : assignNumber('INVOICE');
      putDoc(inv);
      if (est.status !== 'ACCEPTED') putDoc(Object.assign({}, est, { status: 'ACCEPTED' }));
      toast('Invoice ' + inv.number + ' created');
      go('doc/' + inv.uid);
    },
    duplicate: function (el) {
      var src = S.documents[el.dataset.uid];
      var fresh = newDocData(src.type);
      var dup = Object.assign(copy(src), {
        uid: fresh.uid, number: assignNumber(src.type), status: 'DRAFT', paidCents: 0, sentAt: null, issueDate: fresh.issueDate, dueDate: fresh.dueDate,
        sourceEstimateUid: null, shareToken: null, viewedAt: null, signerName: null, signedDate: null, signedAt: null, createdAt: Date.now(),
      });
      putDoc(dup);
      toast('Copied as ' + dup.number);
      go('doc/' + dup.uid);
    },
    'delete-doc': function (el) {
      var d = S.documents[el.dataset.uid];
      confirmBox('Delete ' + d.number + '?', 'This deletes it on your phone too. It can’t be undone.', 'Delete', function () {
        stage('document', d.uid, null, true);
        go(d.type === 'INVOICE' ? 'invoices' : 'estimates');
      });
    },
    'confirm-yes': function () { var fn = UI.modal.fn; closeModal(); fn(); },
    // Editor
    'ed-save': saveEditor,
    'ed-add': function () { UI.editor.items.push(blankItem()); UI.formDirty = true; rerenderItems(); },
    'ed-del': function (el) { UI.editor.items.splice(+el.dataset.i, 1); if (!UI.editor.items.length) UI.editor.items.push(blankItem()); UI.formDirty = true; rerenderItems(); },
    'ed-up': function (el) { var i = +el.dataset.i, a = UI.editor.items; if (i > 0) { a.splice(i - 1, 0, a.splice(i, 1)[0]); rerenderItems(); } },
    'ed-down': function (el) { var i = +el.dataset.i, a = UI.editor.items; if (i < a.length - 1) { a.splice(i + 1, 0, a.splice(i, 1)[0]); rerenderItems(); } },
    'ed-from-services': openServicePicker,
    'pick-service': function (el) {
      var s = S.services[el.dataset.uid];
      var items = UI.editor.items;
      var last = items[items.length - 1];
      if (last && !last.description.trim() && !Core.parseMoney(last.rate)) items.pop();
      items.push({ k: Core.newUid(), description: s.name, details: s.description || '', qty: '1', unit: s.unit || '', rate: Core.moneyInput(s.unitPriceCents) });
      UI.formDirty = true;
      closeModal();
      rerenderItems();
    },
    'new-client-save': function () {
      var o = readClientForm($('#nc-form'));
      if (!o.name && !o.company) { $('#nc-err').textContent = 'Enter a name or company.'; return; }
      var c = Object.assign({ uid: Core.newUid(), notes: '' }, o);
      putClient(c);
      closeModal();
      if (UI.editor) {
        UI.editor.data.clientUid = c.uid;
        UI.formDirty = true;
        var sel = $('select[data-ed=clientUid]');
        if (sel) {
          var opt = document.createElement('option');
          opt.value = c.uid; opt.textContent = clientLabel(c);
          sel.insertBefore(opt, sel.lastElementChild);
          sel.value = c.uid;
        }
        $('#ed-client-note').textContent = clientNote(UI.editor.data);
      }
    },
    // Clients
    'client-save': function () {
      var root = $('#client-form');
      var o = readClientForm(root);
      if (!o.name && !o.company) { $('#cf-err').textContent = 'Enter a name or company.'; return; }
      var uid = root.dataset.uid;
      putClient(Object.assign({}, S.clients[uid] || {}, o, { uid: uid }));
      UI.formDirty = false;
      toast('Client saved');
      go('clients');
    },
    'client-delete': function (el) {
      var uid = el.dataset.uid;
      var used = Object.keys(S.documents).some(function (k) { return S.documents[k].clientUid === uid; });
      if (used) { toast('This client has estimates or invoices, so it can’t be deleted.', true); return; }
      confirmBox('Delete client?', 'This deletes the client on your phone too.', 'Delete', function () { stage('client', uid, null, true); go('clients'); });
    },
    'new-for-client': function (el, e) {
      e.preventDefault();
      var type = el.dataset.type;
      UI.editor = null;
      var html = viewEditor(null, type); // creates the draft
      UI.editor.data.clientUid = el.dataset.uid;
      void html;
      go('new/' + type);
    },
    // Services
    'service-edit': function (el) { openServiceEdit(el.dataset.uid || ''); },
    'service-save': function () {
      var name = $('#s-name').value.trim();
      if (!name) { $('#s-err').textContent = 'Enter a name.'; return; }
      var m = UI.modal;
      putService(Object.assign({}, S.services[m.uid] || {}, {
        uid: m.uid, name: name, description: $('#s-desc').value.trim(), unit: $('#s-unit').value.trim(), unitPriceCents: Core.parseMoney($('#s-rate').value) || 0,
      }));
      closeModal();
      render();
    },
    'service-delete': function () {
      var uid = UI.modal.uid;
      closeModal();
      confirmBox('Delete service?', 'This removes it from your saved services (existing estimates and invoices don’t change).', 'Delete', function () {
        stage('service', uid, null, true);
        render();
      });
    },
    // Settings
    theme: function (el) {
      var t = el.dataset.value;
      try { if (t === 'system') localStorage.removeItem(THEME); else localStorage.setItem(THEME, t); } catch (e) { /* blocked */ }
      applyTheme(t);
      document.querySelectorAll('[data-act=theme]').forEach(function (b) { b.classList.toggle('on', b.dataset.value === t); });
    },
    'settings-save': function () {
      putSettings(readSettingsForm());
      UI.pendingLogo = undefined;
      UI.formDirty = false;
      toast('Settings saved');
      render();
    },
    'logo-reset': function () {
      UI.pendingLogo = '';
      UI.formDirty = true;
      $('#logo-preview').src = '../logo.png';
      toast('Click Save to use the SEMO Drone Co logo');
    },
  };

  document.addEventListener('click', function (e) {
    var el = e.target.closest('[data-act]');
    if (el && actions[el.dataset.act]) {
      if (el.tagName === 'A' && el.dataset.act !== 'new-for-client') e.preventDefault();
      actions[el.dataset.act](el, e);
      return;
    }
    var row = e.target.closest('tr[data-href]');
    if (row) location.hash = row.dataset.href;
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && UI.modal) closeModal();
  });

  document.addEventListener('input', function (e) {
    var el = e.target;
    if (el.hasAttribute('data-phone')) formatPhoneInput(el);
    if (el.dataset.search) { UI.search[el.dataset.search] = el.value; $('#rows').innerHTML = listRows(el.dataset.search); return; }
    if (el.hasAttribute('data-client-search')) { UI.clientSearch = el.value; $('#client-rows').innerHTML = clientRows(); return; }
    if (el.dataset.cf || el.dataset.sf) { UI.formDirty = true; return; }
    if (!UI.editor) return;
    if (el.dataset.ed) {
      UI.formDirty = true;
      var k = el.dataset.ed, d = UI.editor.data;
      if (k === 'issueDate') d.issueDate = Core.isoToDay(el.value) === null ? d.issueDate : Core.isoToDay(el.value);
      else if (k === 'dueDate' || k === 'jobDate') d[k] = Core.isoToDay(el.value);
      else if (k !== 'clientUid') d[k] = el.value;
    } else if (el.dataset.edNum) {
      UI.formDirty = true;
      UI.editor[el.dataset.edNum] = el.value;
      updateEditorTotals();
    } else if (el.dataset.item !== undefined) {
      UI.formDirty = true;
      var it = UI.editor.items[+el.dataset.item];
      it[el.dataset.f] = el.value;
      var amt = $('#amt-' + it.k);
      if (amt) amt.textContent = Core.money(Core.lineAmount(Core.parseNumber(it.qty), Core.parseMoney(it.rate)));
      updateEditorTotals();
    }
  });

  document.addEventListener('change', function (e) {
    var el = e.target;
    if (el.dataset.ed === 'clientUid' && UI.editor) {
      if (el.value === '__new') { el.value = UI.editor.data.clientUid || ''; openNewClient(); return; }
      UI.editor.data.clientUid = el.value || null;
      UI.formDirty = true;
      $('#ed-client-note').textContent = clientNote(UI.editor.data);
    }
    if (el.id === 'logo-file' && el.files && el.files[0]) {
      var reader = new FileReader();
      reader.onload = function () {
        Pdf.loadImage(reader.result).then(function (img) {
          if (!img) { toast('Couldn’t read that image.', true); return; }
          var scale = Math.min(1, 600 / Math.max(img.naturalWidth, img.naturalHeight));
          var c = document.createElement('canvas');
          c.width = Math.round(img.naturalWidth * scale);
          c.height = Math.round(img.naturalHeight * scale);
          c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
          UI.pendingLogo = c.toDataURL('image/png');
          UI.formDirty = true;
          $('#logo-preview').src = UI.pendingLogo;
          toast('Click Save to use this logo');
        });
      };
      reader.readAsDataURL(el.files[0]);
    }
  });

  /** (XXX)XXX-XXXX as you type, keeping the cursor after the same digit. */
  function formatPhoneInput(el) {
    var pos = el.selectionEnd == null ? el.value.length : el.selectionEnd;
    var before = el.value.slice(0, pos).replace(/\D/g, '').length;
    var digits = Core.phoneDigits(el.value);
    var out = Core.phonePartial(digits);
    var target = Math.min(before, digits.length), cursor = target === 0 ? Math.min(1, out.length) : out.length, seen = 0;
    for (var i = 0; i < out.length && target > 0; i++) {
      if (/\d/.test(out[i]) && ++seen === target) { cursor = i + 1; break; }
    }
    el.value = out;
    try { el.setSelectionRange(cursor, cursor); } catch (err) { /* not focused */ }
  }

  window.addEventListener('hashchange', function () {
    var r = route();
    if (r.view !== 'edit' && r.view !== 'new') UI.editor = null;
    if (r.view !== 'settings') UI.pendingLogo = undefined;
    closeModal();
    render();
  });

  window.addEventListener('beforeunload', function (e) {
    if (Object.keys(S.pending).length || UI.formDirty) { e.preventDefault(); e.returnValue = ''; }
  });

  document.addEventListener('visibilitychange', function () { if (!document.hidden && conn) syncNow(); });
  setInterval(function () { if (!document.hidden && conn) syncNow(); }, 20000);

  // ---------- Start ----------
  if (conn) {
    restoreCache();
    api('ping').then(function (r) {
      S.ownerEmail = r.email || '';
      S.scriptVersion = r.version || 1;
      if (route().view === 'settings' && !UI.formDirty) render(); else setSync(S.sync.state, S.sync.error);
      if (S.scriptVersion < 2) render();
    }).catch(function () { /* shown by sync */ });
    syncNow();
  }
  render();

  window.SemoApp = { state: function () { return S; }, syncNow: syncNow };
})();
