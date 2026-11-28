/*
 * Builds the estimate / invoice PDF in the browser with jsPDF, matching the phone app's layout
 * (US Letter, 612 x 792 points).
 */
(function (global) {
  'use strict';
  var Core = global.Core;

  var W = 612, H = 792, M = 40, BOTTOM = H - 56;
  var ACCENT = [14, 138, 166], ORANGE = [232, 128, 12], DARK = [33, 33, 33], GRAY = [110, 110, 110];
  var LIGHT = [234, 246, 249], LINE = [220, 220, 220], GREEN = [46, 125, 50], WHITE = [255, 255, 255];
  var COL_QTY_R = 390, COL_RATE_R = 480, COL_AMT_R = W - M - 6, DESC_W = 300;

  function loadImage(src) {
    return new Promise(function (resolve) {
      if (!src) return resolve(null);
      var img = new Image();
      img.onload = function () { resolve(img); };
      img.onerror = function () { resolve(null); };
      img.src = src;
    });
  }

  /** PNG data URL of an image (used for client-page logos). */
  function toDataUrl(img) {
    if (/^data:image\/png/.test(img.src)) return img.src;
    var c = document.createElement('canvas');
    c.width = img.naturalWidth;
    c.height = img.naturalHeight;
    c.getContext('2d').drawImage(img, 0, 0);
    return c.toDataURL('image/png');
  }

  /** Compact JPEG on white for the PDF (keeps email attachments small). maxW is in pixels. */
  function toJpeg(img, maxW) {
    var scale = Math.min(1, maxW / img.naturalWidth);
    var c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(img.naturalWidth * scale));
    c.height = Math.max(1, Math.round(img.naturalHeight * scale));
    var g = c.getContext('2d');
    g.fillStyle = '#ffffff';
    g.fillRect(0, 0, c.width, c.height);
    g.drawImage(img, 0, 0, c.width, c.height);
    return c.toDataURL('image/jpeg', 0.9);
  }

  // jsPDF's built-in fonts only cover basic Latin; swap the few symbols we use.
  function safe(s) {
    return String(s == null ? '' : s).replace(/−/g, '-').replace(/[‘’]/g, "'").replace(/[“”]/g, '"');
  }

  /**
   * opts: { doc, client, settings, logoUrl, signatureUrl }
   * Resolves to a jsPDF document.
   */
  function build(opts) {
    var doc = opts.doc, client = opts.client, b = opts.settings || Core.defaultSettings();
    return Promise.all([loadImage(opts.logoUrl), loadImage(opts.signatureUrl)]).then(function (imgs) {
      var logo = imgs[0], signature = imgs[1];
      var pdf = new global.jspdf.jsPDF({ unit: 'pt', format: 'letter' });
      var t = Core.totals(doc);
      var isInvoice = doc.type === 'INVOICE';
      var y = M;

      function font(size, color, bold) {
        pdf.setFont('helvetica', bold ? 'bold' : 'normal');
        pdf.setFontSize(size);
        pdf.setTextColor(color[0], color[1], color[2]);
      }
      function text(s, x, yy, size, color, bold, align) {
        font(size, color, bold);
        pdf.text(safe(s), x, yy, align ? { align: align } : undefined);
      }
      /** Wrapped text with its top at yy; returns the height used. */
      function para(s, x, yy, width, size, color, bold) {
        font(size, color, bold);
        var lines = pdf.splitTextToSize(safe(s), width);
        var lh = size * 1.17;
        lines.forEach(function (line, i) { pdf.text(line, x, yy + size * 0.8 + i * lh); });
        return lines.length * lh;
      }
      function paraHeight(s, width, size, bold) {
        font(size, DARK, bold);
        return pdf.splitTextToSize(safe(s), width).length * size * 1.17;
      }
      function fill(color, x, yy, w, h) {
        pdf.setFillColor(color[0], color[1], color[2]);
        pdf.rect(x, yy, w, h, 'F');
      }
      function line(color, width, x1, y1, x2, y2) {
        pdf.setDrawColor(color[0], color[1], color[2]);
        pdf.setLineWidth(width);
        pdf.line(x1, y1, x2, y2);
      }
      function pageTop() {
        fill(ACCENT, 0, 0, W, 6);
        fill(ORANGE, W * 0.72, 0, W * 0.28, 6);
        return M;
      }
      function newPage() {
        pdf.addPage('letter');
        return pageTop();
      }

      y = pageTop();

      // ---- Header: logo + contact details on the left, title on the right ----
      var ly = y;
      if (logo) {
        var s1 = Math.min(200 / logo.naturalWidth, 90 / logo.naturalHeight);
        var lw = logo.naturalWidth * s1, lh = logo.naturalHeight * s1;
        pdf.addImage(toJpeg(logo, 800), 'JPEG', M, ly, lw, lh);
        ly += lh + 6;
      }
      if (!logo || b.logo) {
        ly += 14;
        text(b.name, M, ly, 16, DARK, true);
        ly += 5;
      }
      var contact = [b.ownerName, b.address, Core.phone(b.phone), b.email, b.website,
        b.part107 ? 'FAA Part 107 Certified  #' + b.part107 : ''].filter(Boolean).join('\n');
      if (contact) ly += para(contact, M, ly, 260, 9, GRAY);

      var right = W - M;
      var ry = y + 24;
      text((isInvoice ? 'Invoice' : 'Estimate').toUpperCase(), right, ry, 26, ACCENT, true, 'right');
      ry += 20;
      var meta = [[(isInvoice ? 'Invoice' : 'Estimate') + ' #', doc.number], ['Date', Core.date(doc.issueDate)]];
      if (doc.dueDate !== null && doc.dueDate !== undefined && doc.dueDate !== '') meta.push([isInvoice ? 'Due date' : 'Valid until', Core.date(doc.dueDate)]);
      if (isInvoice) meta.push(['Balance due', Core.money(t.balance)]);
      meta.forEach(function (m) {
        text(m[1], right, ry, 9.5, DARK, true, 'right');
        text(m[0], right - 110, ry, 9.5, GRAY, false, 'right');
        ry += 14;
      });
      if (isInvoice && doc.status === 'PAID') {
        text('PAID', right, ry + 20, 20, GREEN, true, 'right');
        ry += 26;
      } else if (!isInvoice && doc.status === 'ACCEPTED') {
        text('ACCEPTED', right, ry + 20, 16, GREEN, true, 'right');
        ry += 26;
      }
      y = Math.max(ly, ry) + 18;

      // ---- Bill to / job ----
      var hasJob = doc.jobLocation || (doc.jobDate !== null && doc.jobDate !== undefined && doc.jobDate !== '');
      text(isInvoice ? 'BILL TO' : 'PREPARED FOR', M, y, 8.5, ACCENT, true);
      if (hasJob) text('JOB / FLIGHT', 330, y, 8.5, ACCENT, true);
      y += 6;
      var billTo = client ? [client.name, client.company, client.address, client.email, Core.phone(client.phone)]
        .filter(function (v, i, a) { return v && a.indexOf(v) === i; }).join('\n') : '-';
      var billH = para(billTo || '-', M, y, 270, 10, DARK);
      var jobH = 0;
      if (hasJob) {
        var job = [doc.jobLocation, doc.jobDate !== null && doc.jobDate !== undefined && doc.jobDate !== '' ? 'Date: ' + Core.date(doc.jobDate) : '']
          .filter(Boolean).join('\n');
        jobH = para(job, 330, y, W - M - 330, 10, DARK);
      }
      y += Math.max(billH, jobH) + 20;

      // ---- Line items ----
      function tableHeader() {
        fill(ACCENT, M, y, W - 2 * M, 22);
        text('DESCRIPTION', M + 8, y + 15, 9, WHITE, true);
        text('QTY', COL_QTY_R, y + 15, 9, WHITE, true, 'right');
        text('RATE', COL_RATE_R, y + 15, 9, WHITE, true, 'right');
        text('AMOUNT', COL_AMT_R, y + 15, 9, WHITE, true, 'right');
        y += 22;
      }
      tableHeader();
      (doc.items || []).forEach(function (item, i) {
        var desc = item.description || 'Item';
        var dH = paraHeight(desc, DESC_W, 10, true);
        var detH = item.details ? paraHeight(item.details, DESC_W, 8.5) + 2 : 0;
        var rowH = 8 + dH + detH + 8;
        if (y + rowH > BOTTOM) {
          y = newPage();
          tableHeader();
        }
        if (i % 2 === 1) fill(LIGHT, M, y, W - 2 * M, rowH);
        para(desc, M + 8, y + 8, DESC_W, 10, DARK, true);
        if (item.details) para(item.details, M + 8, y + 8 + dH + 2, DESC_W, 8.5, GRAY);
        var base = y + 8 + 9;
        text(Core.num(item.quantity) + (item.unit ? ' ' + item.unit : ''), COL_QTY_R, base, 10, DARK, false, 'right');
        text(Core.money(item.unitPriceCents), COL_RATE_R, base, 10, DARK, false, 'right');
        text(Core.money(Core.lineAmount(item.quantity, item.unitPriceCents)), COL_AMT_R, base, 10, DARK, false, 'right');
        y += rowH;
        line(LINE, 0.7, M, y, W - M, y);
      });

      // ---- Totals ----
      var rows = [['Subtotal', Core.money(t.subtotal), false]];
      if (t.discount > 0) rows.push(['Discount', '-' + Core.money(t.discount), false]);
      if (Number(doc.taxPercent) > 0) rows.push(['Tax (' + Core.num(doc.taxPercent) + '%)', Core.money(t.tax), false]);
      rows.push(['Total', Core.money(t.total), true]);
      if (isInvoice && t.paid > 0) {
        rows.push(['Paid', '-' + Core.money(t.paid), false]);
        rows.push(['Balance due', Core.money(t.balance), true]);
      }
      if (y + rows.length * 20 + 20 > BOTTOM) y = newPage();
      y += 14;
      rows.forEach(function (r) {
        if (r[2]) {
          fill(LIGHT, 360, y - 4, W - M - 360, 20);
          text(r[0], COL_RATE_R, y + 10, 11, ACCENT, true, 'right');
          text(r[1], COL_AMT_R, y + 10, 11, DARK, true, 'right');
        } else {
          text(r[0], COL_RATE_R, y + 10, 10, GRAY, false, 'right');
          text(r[1], COL_AMT_R, y + 10, 10, DARK, false, 'right');
        }
        y += 20;
      });
      y += 14;

      // ---- Notes, payment, terms ----
      [['NOTES', doc.notes], ['PAYMENT', isInvoice ? b.paymentInstructions : ''], ['TERMS', doc.terms]].forEach(function (blk) {
        if (!blk[1]) return;
        var h = paraHeight(blk[1], W - 2 * M, 9.5);
        if (y + 16 + h > BOTTOM) y = newPage();
        text(blk[0], M, y + 8, 8.5, ACCENT, true);
        para(blk[1], M, y + 14, W - 2 * M, 9.5, DARK);
        y += 14 + h + 14;
      });

      // ---- Acceptance (estimates) ----
      if (!isInvoice) {
        var signed = !!doc.signedAt;
        if (y + (signed ? 110 : 60) > BOTTOM) y = newPage();
        if (signed) {
          text('ACCEPTED BY CLIENT', M, y + 8, 8.5, ACCENT, true);
          y += 14;
          if (signature) {
            var s2 = Math.min(230 / signature.naturalWidth, 60 / signature.naturalHeight);
            var sw = signature.naturalWidth * s2, sh = signature.naturalHeight * s2;
            pdf.addImage(toJpeg(signature, 700), 'JPEG', M, y + 60 - sh, sw, sh);
          }
          text(Core.date(doc.signedDate), M + 290, y + 54, 11, DARK);
          y += 62;
          line(GRAY, 0.8, M, y, M + 230, y);
          line(GRAY, 0.8, M + 290, y, M + 430, y);
          text('Signed by ' + (doc.signerName || ''), M, y + 12, 8.5, GRAY);
          text('Date', M + 290, y + 12, 8.5, GRAY);
          text('Signed electronically via online link on ' + Core.stamp(doc.signedAt).replace(' at ', ' '), M, y + 26, 8, GRAY);
        } else {
          y += 24;
          line(GRAY, 0.8, M, y, M + 230, y);
          line(GRAY, 0.8, M + 290, y, M + 430, y);
          text('Client approval signature', M, y + 12, 8.5, GRAY);
          text('Date', M + 290, y + 12, 8.5, GRAY);
        }
      }

      // ---- Footer on every page ----
      var pages = pdf.getNumberOfPages();
      for (var p = 1; p <= pages; p++) {
        pdf.setPage(p);
        text((b.name || '') + '  •  ' + doc.number + '  •  Page ' + p + ' of ' + pages, W / 2, H - 28, 8.5, GRAY, false, 'center');
      }
      return pdf;
    });
  }

  function fileName(number) {
    return String(number || 'document').replace(/[^A-Za-z0-9_-]/g, '_') + '.pdf';
  }

  global.SemoPdf = { build: build, fileName: fileName, toDataUrl: toDataUrl, loadImage: loadImage };
})(window);
