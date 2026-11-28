/*
 * SEMO Drone Invoices (computer version): shared rules for money, dates, totals, phone numbers,
 * numbering, email and client-link content. These mirror the phone app so both produce the same
 * numbers and documents.
 */
(function (global) {
  'use strict';
  var Core = {};

  // ---------- Money (whole cents) ----------
  Core.money = function (cents) {
    cents = Math.round(Number(cents) || 0);
    var neg = cents < 0;
    var v = Math.abs(cents);
    var dollars = String(Math.floor(v / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
    var s = '$' + dollars + '.' + String(v % 100).padStart(2, '0');
    return neg ? '-' + s : s;
  };

  /** "$1,234.5" -> 123450 cents; null if not a number. Rounds half up like the phone. */
  Core.parseMoney = function (text) {
    var s = String(text == null ? '' : text).trim().replace(/[$,\s]/g, '');
    if (!s) return null;
    var m = /^(-?)(\d*)(?:\.(\d*))?$/.exec(s);
    if (!m || (m[2] === '' && (m[3] === undefined || m[3] === ''))) return null;
    var whole = parseInt(m[2] || '0', 10);
    var frac = (m[3] || '').padEnd(3, '0');
    var cents = whole * 100 + parseInt(frac.slice(0, 2), 10) + (parseInt(frac[2], 10) >= 5 ? 1 : 0);
    return m[1] ? -cents : cents;
  };

  Core.moneyInput = function (cents) {
    return ((Number(cents) || 0) / 100).toFixed(2);
  };

  Core.parseNumber = function (text) {
    var s = String(text == null ? '' : text).trim().replace(/,/g, '');
    if (!s || !/^-?\d*\.?\d*$/.test(s) || s === '.' || s === '-') return null;
    return parseFloat(s);
  };

  /** 2 -> "2", 1.5 -> "1.5" */
  Core.num = function (x) {
    return String(Number((Number(x) || 0).toFixed(6)));
  };

  // ---------- Dates (epoch days, like LocalDate.toEpochDay) ----------
  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

  Core.today = function () {
    var n = new Date();
    return Math.floor(Date.UTC(n.getFullYear(), n.getMonth(), n.getDate()) / 86400000);
  };

  Core.date = function (day) {
    if (day === null || day === undefined || day === '') return '';
    var d = new Date(Number(day) * 86400000);
    return MONTHS[d.getUTCMonth()] + ' ' + d.getUTCDate() + ', ' + d.getUTCFullYear();
  };

  Core.dayToIso = function (day) {
    if (day === null || day === undefined || day === '') return '';
    return new Date(Number(day) * 86400000).toISOString().slice(0, 10);
  };

  Core.isoToDay = function (iso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ''));
    return m ? Math.floor(Date.UTC(+m[1], +m[2] - 1, +m[3]) / 86400000) : null;
  };

  Core.stamp = function (ms) {
    if (!ms) return '';
    var d = new Date(Number(ms));
    var h = d.getHours();
    var ap = h >= 12 ? 'PM' : 'AM';
    h = h % 12 || 12;
    return MONTHS[d.getMonth()] + ' ' + d.getDate() + ', ' + d.getFullYear() + ' at ' + h + ':' +
      String(d.getMinutes()).padStart(2, '0') + ' ' + ap;
  };

  // ---------- Totals ----------
  Core.lineAmount = function (qty, priceCents) {
    return Math.round((Number(qty) || 0) * (Number(priceCents) || 0));
  };

  Core.totals = function (doc) {
    var items = doc.items || [];
    var subtotal = items.reduce(function (s, it) { return s + Core.lineAmount(it.quantity, it.unitPriceCents); }, 0);
    var discount = Math.min(Math.max(Number(doc.discountCents) || 0, 0), Math.max(subtotal, 0));
    var taxable = subtotal - discount;
    var tax = Math.round(taxable * Math.max(Number(doc.taxPercent) || 0, 0) / 100);
    var total = taxable + tax;
    var paid = Math.max(Number(doc.paidCents) || 0, 0);
    return { subtotal: subtotal, discount: discount, tax: tax, total: total, paid: paid, balance: Math.max(total - paid, 0) };
  };

  Core.isOverdue = function (doc, today) {
    if (doc.type !== 'INVOICE' || doc.status === 'PAID') return false;
    if (doc.dueDate === null || doc.dueDate === undefined || doc.dueDate === '') return false;
    return Number(doc.dueDate) < (today === undefined ? Core.today() : today) && Core.totals(doc).balance > 0;
  };

  Core.BADGES = { DRAFT: 'Draft', SENT: 'Sent', VIEWED: 'Viewed', ACCEPTED: 'Accepted', DECLINED: 'Declined', PAID: 'Paid', PARTIAL: 'Partly paid', OVERDUE: 'Overdue' };

  Core.badge = function (doc) {
    if (Core.isOverdue(doc)) return 'OVERDUE';
    if (doc.status === 'PAID') return 'PAID';
    if ((Number(doc.paidCents) || 0) > 0) return 'PARTIAL';
    if (doc.viewedAt && (doc.status === 'DRAFT' || doc.status === 'SENT')) return 'VIEWED';
    return doc.status || 'DRAFT';
  };

  // ---------- Numbering ----------
  Core.formatNumber = function (prefix, n) {
    return String(prefix || '') + String(n).padStart(4, '0');
  };

  /**
   * Estimates and invoices share one count: the settings counter, but never a number already used by
   * any estimate or invoice (the phone and the computer can both create them).
   */
  Core.nextShared = function (counter, allNumbers) {
    var max = 0;
    (allNumbers || []).forEach(function (num) {
      var m = /(\d+)$/.exec(String(num || '').trim());
      if (m) max = Math.max(max, parseInt(m[1], 10));
    });
    return Math.max(Number(counter) || 1, max + 1);
  };

  /** EST-0007 -> INV-0007, so an invoice keeps its estimate's number. Null for other formats. */
  Core.matchingInvoiceNumber = function (estimateNumber, estimatePrefix, invoicePrefix) {
    var n = String(estimateNumber || ''), p = String(estimatePrefix || '');
    if (n.indexOf(p) !== 0) return null;
    var digits = n.slice(p.length);
    return /^\d+$/.test(digits) ? String(invoicePrefix || '') + digits : null;
  };

  // ---------- Phone numbers: (XXX)XXX-XXXX ----------
  Core.phoneDigits = function (input) {
    var d = String(input || '').replace(/\D/g, '');
    return (d.length > 10 && d[0] === '1' ? d.slice(1) : d).slice(0, 10);
  };

  Core.phonePartial = function (d) {
    if (!d) return '';
    if (d.length <= 3) return '(' + d;
    if (d.length <= 6) return '(' + d.slice(0, 3) + ')' + d.slice(3);
    return '(' + d.slice(0, 3) + ')' + d.slice(3, 6) + '-' + d.slice(6);
  };

  Core.phone = function (input) {
    var raw = String(input || '').replace(/\D/g, '');
    var d = raw.length === 11 && raw[0] === '1' ? raw.slice(1) : raw;
    return d.length === 10 ? Core.phonePartial(d) : String(input || '').trim();
  };

  // ---------- Ids ----------
  function randomBytes(n) {
    var a = new Uint8Array(n);
    (global.crypto || global.msCrypto).getRandomValues(a);
    return a;
  }

  Core.newUid = function () {
    return Array.prototype.map.call(randomBytes(16), function (b) { return b.toString(16).padStart(2, '0'); }).join('');
  };

  /** 144 random bits, URL-safe (same format as the phone's link codes). */
  Core.newToken = function () {
    var bin = String.fromCharCode.apply(null, randomBytes(18));
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  };

  // ---------- Text ----------
  Core.fill = function (template, values) {
    return String(template || '').replace(/\{([a-z_]+)\}/g, function (m, k) {
      return Object.prototype.hasOwnProperty.call(values, k) ? values[k] : m;
    });
  };

  Core.firstName = function (name) {
    var s = String(name || '').trim().split(/\s+/)[0];
    return s || null;
  };

  Core.escapeHtml = function (s) {
    return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  };

  Core.plainText = function (body, label, url) {
    if (!url) return body;
    return String(body).replace(/\s+$/, '') + '\n\n' + (label || 'View online') + ':\n' + url;
  };

  /** Same HTML email as the phone: the message, then a teal button for the online link. */
  Core.emailHtml = function (body, label, url, business) {
    var e = Core.escapeHtml;
    var paragraphs = String(body).trim().split(/\n\s*\n/).filter(function (p) { return p.trim(); })
      .map(function (p) { return '<p style="margin:0 0 14px">' + e(p.trim()).replace(/\n/g, '<br>') + '</p>'; }).join('');
    var font = 'font-family:Arial,Helvetica,sans-serif';
    return '<!doctype html><html><body style="margin:0;padding:0;background:#f3f7f8">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f7f8"><tr><td align="center" style="padding:24px 12px">' +
      '<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:560px;background:#ffffff;border-radius:12px;border-top:6px solid #0B7A93">' +
      '<tr><td style="padding:24px 24px 6px;' + font + ';font-size:15px;line-height:1.5;color:#1d2327">' + paragraphs + '</td></tr>' +
      (url ? '<tr><td align="center" style="padding:4px 24px 26px"><a href="' + e(url) + '" style="display:inline-block;background:#0B7A93;color:#ffffff;' +
        'text-decoration:none;' + font + ';font-weight:bold;font-size:16px;padding:14px 28px;border-radius:999px">' + e(label) + '</a></td></tr>' : '') +
      '</table><p style="' + font + ';font-size:12px;color:#6b7780;margin:14px 0 0">' + e(business) + '</p>' +
      '</td></tr></table></body></html>';
  };

  Core.templateValues = function (doc, client, settings) {
    var t = Core.totals(doc);
    return {
      client: Core.firstName(client && client.name) || (client && client.company) || 'there',
      number: doc.number,
      total: Core.money(t.total),
      balance: Core.money(t.balance),
      date: Core.date(doc.issueDate),
      due_date: Core.date(doc.dueDate),
      business: (settings && settings.name) || 'SEMO Drone Co',
    };
  };

  Core.textMessage = function (doc, client, settings, link) {
    var first = Core.firstName(client && client.name) || (client && client.company) || 'there';
    var business = (settings && settings.name) || 'SEMO Drone Co';
    var t = Core.totals(doc);
    return doc.type === 'ESTIMATE'
      ? 'Hi ' + first + ', this is ' + business + '. Here’s your estimate ' + doc.number + ' for ' + Core.money(t.total) +
        '. You can review and sign it here:\n' + link
      : 'Hi ' + first + ', this is ' + business + '. Here’s your invoice ' + doc.number + '. Balance due: ' + Core.money(t.balance) +
        '. You can view it here:\n' + link;
  };

  /** What the client page shows (same fields the phone sends). */
  Core.linkPayload = function (doc, client, settings, logoDataUrl) {
    var t = Core.totals(doc);
    var b = settings || {};
    var isInvoice = doc.type === 'INVOICE';
    client = client || {};
    return {
      type: doc.type,
      typeLabel: isInvoice ? 'Invoice' : 'Estimate',
      number: doc.number,
      issueDate: Core.date(doc.issueDate),
      dueLabel: isInvoice ? 'Due date' : 'Valid until',
      dueDate: Core.date(doc.dueDate),
      client: { name: client.name || '', company: client.company || '', address: client.address || '', email: client.email || '', phone: Core.phone(client.phone) },
      jobLocation: doc.jobLocation || '',
      jobDate: Core.date(doc.jobDate),
      items: (doc.items || []).map(function (it) {
        return {
          description: it.description || '',
          details: it.details || '',
          qtyLine: Core.num(it.quantity) + (it.unit ? ' ' + it.unit : '') + ' × ' + Core.money(it.unitPriceCents),
          amount: Core.money(Core.lineAmount(it.quantity, it.unitPriceCents)),
        };
      }),
      subtotal: Core.money(t.subtotal),
      discount: t.discount > 0 ? '−' + Core.money(t.discount) : '',
      taxLabel: 'Tax (' + Core.num(doc.taxPercent) + '%)',
      tax: Number(doc.taxPercent) > 0 ? Core.money(t.tax) : '',
      total: Core.money(t.total),
      paid: isInvoice && t.paid > 0 ? '−' + Core.money(t.paid) : '',
      balance: Core.money(t.balance),
      balanceDue: isInvoice ? Core.money(t.balance) : '',
      notes: doc.notes || '',
      terms: doc.terms || '',
      paymentInstructions: isInvoice ? (b.paymentInstructions || '') : '',
      business: {
        name: b.name || '', owner: b.ownerName || '', email: b.email || '', phone: Core.phone(b.phone),
        address: b.address || '', website: b.website || '', part107: b.part107 || '', logo: logoDataUrl || '',
      },
    };
  };

  /** Defaults match the phone app's first-run settings. */
  Core.defaultSettings = function () {
    return {
      name: 'SEMO Drone Co', ownerName: '', email: '', phone: '', address: '', website: '', part107: '',
      estimatePrefix: 'EST-', invoicePrefix: 'INV-', nextEstimateNumber: 1, nextInvoiceNumber: 1,
      defaultTaxPercent: 0, invoiceDueDays: 14, estimateValidDays: 30,
      paymentInstructions: 'Payment accepted by cash, check (payable to SEMO Drone Co), or card.',
      invoiceTerms: 'Payment is due by the due date shown. Thank you for your business!',
      estimateTerms: 'This estimate is valid until the date shown. Flights depend on weather and FAA airspace authorization; dates may be rescheduled for safety at no charge.',
      estimateSubject: 'Estimate {number} from {business}',
      estimateBody: 'Hi {client},\n\nThank you for considering {business}! Attached is estimate {number} for {total}. It\'s valid until {due_date}.\n\nJust reply to this email if you have any questions or would like to schedule the flight.\n\nThanks,\n{business}',
      invoiceSubject: 'Invoice {number} from {business}',
      invoiceBody: 'Hi {client},\n\nThank you for your business! Attached is invoice {number}. The balance due is {balance}, payable by {due_date}.\n\nPlease reply to this email with any questions.\n\nThanks,\n{business}',
      logo: '', logoUpdatedAt: 0, linkBase: '',
    };
  };

  global.Core = Core;
  if (typeof module !== 'undefined') module.exports = Core;
})(typeof window !== 'undefined' ? window : globalThis);
