/*
 * pdf.js — Hand-written PDF scorecard generator (no libraries).
 *
 * Produces a valid PDF 1.4 document with a correct xref table using
 * only the standard Helvetica / Helvetica-Bold fonts (no embedding),
 * so the app can offer a direct "Download PDF scorecard" that works
 * offline from file:// without the browser print dialog.
 *
 * UMD: browser global `Pdf`, Node `module.exports` (tests/pdf.test.js).
 *
 * Public API:
 *   assembleScorecardModel(opts) -> plain model (see below)
 *   buildScorecardPdf(model)     -> Uint8Array (PDF bytes)
 *   scorecardFilename(model)     -> "scorecard-a-vs-b-2026-12-16.pdf"
 *   sanitize(str)                -> WinAnsi-safe string
 *
 * Model shape:
 * {
 *   tournamentName, matchTitle, teamAName, teamBName, venue, date,
 *   metaLine, statusLine, momLine (nullable),
 *   innings: [{ title, scoreLine, batting: [{name, dismissal, runs,
 *     balls, fours, sixes, sr}], extrasLine, totalLine, didNotBatLine,
 *     fowLine, bowling: [{name, overs, maidens, runs, wickets, econ}] }],
 *   playingXIs: [{teamName, players:[names]}] (optional),
 *   generatedAt (Date | ISO string | display string)
 * }
 *
 * assembleScorecardModel accepts derived data in the shapes produced
 * by scoring.js: innings entries { battingTeamName, summary,
 * battingCard, bowlingCard, didNotBat:[names] } where summary is
 * Scoring.summary() output. It formats every line the PDF prints.
 */
(function (global) {
  'use strict';

  /* ---------- WinAnsi sanitization ---------- */

  // Unicode -> WinAnsi byte (as a latin1 char) for the punctuation the
  // app actually emits. Anything else outside latin1 falls back safely.
  var WINANSI_MAP = {
    '—': '\x97', // em dash
    '–': '\x96', // en dash
    '•': '\x95', // bullet
    '·': '\xB7', // middle dot
    '×': '\xD7', // multiplication sign
    '‘': '\x91', '’': '\x92', // curly single quotes
    '“': '\x93', '”': '\x94', // curly double quotes
    '…': '\x85', // ellipsis
    '৳': 'Tk', // taka sign -> text fallback
    '↩': '<-', '↪': '->', '↑': '^', '↓': 'v',
    '★': '*', '☆': '*'
  };

  function sanitize(str) {
    var s = String(str == null ? '' : str);
    var out = '';
    for (var i = 0; i < s.length; i++) {
      var ch = s[i];
      var code = s.charCodeAt(i);
      if (Object.prototype.hasOwnProperty.call(WINANSI_MAP, ch)) { out += WINANSI_MAP[ch]; continue; }
      if (code < 0x20) { out += (ch === '\n' || ch === '\r' || ch === '\t') ? ' ' : ''; continue; }
      // Idempotency: chars already mapped into the WinAnsi 0x80-0x9F
      // range (ellipsis, curly quotes, bullet, dashes) pass through,
      // so sanitize(sanitize(s)) === sanitize(s).
      if (code === 0x85 || (code >= 0x91 && code <= 0x97)) { out += ch; continue; }
      if (code <= 0x7E) { out += ch; continue; }              // printable ASCII
      if (code >= 0xA0 && code <= 0xFF) { out += ch; continue; } // latin1 == WinAnsi here
      // Surrogate pairs (emoji etc.): skip the pair entirely.
      if (code >= 0xD800 && code <= 0xDBFF) { i++; continue; }
      out += '?';
    }
    return out;
  }

  function escapePdfText(str) {
    return String(str).replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
  }

  /* ---------- Helvetica width estimation (units per 1000 em) ---------- */

  var CHAR_UNITS = {
    ' ': 278, '!': 278, '"': 355, '#': 556, '$': 556, '%': 889, '&': 667,
    "'": 222, '(': 333, ')': 333, '*': 389, '+': 584, ',': 278, '-': 333,
    '.': 278, '/': 278, ':': 278, ';': 278, '<': 584, '=': 584, '>': 584,
    '?': 556, '@': 1015, '[': 278, ']': 278, '_': 556,
    'I': 278, 'M': 833, 'W': 944,
    'f': 278, 'i': 222, 'j': 222, 'l': 222, 'm': 833, 'r': 333, 't': 278, 'w': 722,
    '\x95': 350, '\x96': 556, '\x97': 1000, '\xB7': 278, '\xD7': 584, '\x85': 1000
  };
  function charUnits(ch) {
    if (Object.prototype.hasOwnProperty.call(CHAR_UNITS, ch)) return CHAR_UNITS[ch];
    var c = ch.charCodeAt(0);
    if (c >= 48 && c <= 57) return 556;        // digits
    if (c >= 65 && c <= 90) return 667;        // uppercase (approx)
    if (c >= 97 && c <= 122) return 556;       // lowercase (approx)
    return 556;
  }
  function textWidth(str, size) {
    var s = sanitize(str), units = 0;
    for (var i = 0; i < s.length; i++) units += charUnits(s[i]);
    return units * size / 1000;
  }
  function truncateToWidth(str, maxWidth, size) {
    var s = sanitize(str);
    if (textWidth(s, size) <= maxWidth) return s;
    var suffix = '...';
    while (s.length && textWidth(s + suffix, size) > maxWidth) s = s.slice(0, -1);
    return s + suffix;
  }
  function wrapText(str, maxWidth, size) {
    var words = sanitize(str).split(/\s+/).filter(Boolean);
    var lines = [], cur = '';
    words.forEach(function (w) {
      var trial = cur ? cur + ' ' + w : w;
      if (textWidth(trial, size) <= maxWidth || !cur) cur = trial;
      else { lines.push(cur); cur = w; }
    });
    if (cur) lines.push(cur);
    return lines.length ? lines : [''];
  }

  /* ---------- model assembly ---------- */

  var MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  function formatMatchDate(d) {
    if (!d) return '';
    var m = String(d).match(/^(\d{4})-(\d{2})-(\d{2})/);
    if (!m) return String(d);
    return Number(m[3]) + ' ' + MONTHS[Number(m[2]) - 1] + ' ' + m[1];
  }
  function formatGeneratedAt(g) {
    if (g == null) g = new Date();
    if (typeof g === 'string' && g.indexOf('T') === -1) return g; // display string passthrough
    var d = (g instanceof Date) ? g : new Date(g);
    if (isNaN(d)) return String(g);
    var hh = d.getHours(), mm = d.getMinutes();
    var ampm = hh >= 12 ? 'PM' : 'AM';
    var h12 = hh % 12; if (h12 === 0) h12 = 12;
    return d.getDate() + ' ' + MONTHS[d.getMonth()] + ' ' + d.getFullYear() + ', ' +
      h12 + ':' + (mm < 10 ? '0' : '') + mm + ' ' + ampm;
  }
  function ordinal(n) { return n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : n + 'th'; }
  function num(v, digits) {
    if (v == null || v === '') return '';
    var n = Number(v);
    return isNaN(n) ? String(v) : n.toFixed(digits == null ? 0 : digits);
  }

  function extrasLineOf(ex) {
    if (!ex) return null;
    var parts = 'w ' + (ex.wides ? ex.wides.runs : 0) + ', nb ' + (ex.noballs ? ex.noballs.runs : 0) +
      ', b ' + (ex.byes ? ex.byes.runs : 0) + ', lb ' + (ex.legbyes ? ex.legbyes.runs : 0);
    if (ex.overthrows && ex.overthrows.runs) parts += ', overthrow runs ' + ex.overthrows.runs + ' in batter runs';
    return 'Extras: ' + (ex.total || 0) + ' (' + parts + ')';
  }
  function fowLineOf(fow, playerNames) {
    if (!fow || !fow.length) return null;
    var names = playerNames || {};
    return 'Fall of wickets: ' + fow.map(function (f) {
      var nm = f.playerName || names[f.playerId] || f.playerId || '';
      return f.wicket + '-' + f.score + ' (' + nm + ', ' + f.overs + ' ov)';
    }).join(' · ');
  }
  function scoreOf(s) { return s.runs + '/' + s.wickets + ' (' + s.overs + ' ov)'; }

  function statusLineOf(opts, inningsModels) {
    if (opts.statusLine) return opts.statusLine;
    if (opts.resultText) return opts.resultText;
    if (!inningsModels.length) return 'Match not started';
    var last = inningsModels[inningsModels.length - 1];
    var s = last._summary;
    if (!s) return 'Live';
    if (s.inningsEnded && inningsModels.length === 1) {
      return 'Innings break — ' + last._teamName + ' ' + scoreOf(s);
    }
    var line = 'Live — ' + last._teamName + ' ' + scoreOf(s);
    if (s.runsNeeded != null && s.ballsRemaining != null && !s.inningsEnded) {
      line += ', need ' + s.runsNeeded + ' off ' + s.ballsRemaining + ' balls';
    }
    return line;
  }

  function assembleScorecardModel(opts) {
    opts = opts || {};
    var playerNames = opts.playerNames || {};
    var inningsModels = (opts.innings || []).map(function (inn, i) {
      var s = inn.summary || {};
      var batting = (inn.battingCard || []).map(function (b) {
        return {
          name: String(b.name || '') + (b.isStriker ? ' *' : ''),
          dismissal: b.dismissal ? String(b.dismissal) : (b.out ? 'out' : 'not out'),
          runs: num(b.runs), balls: num(b.balls), fours: num(b.fours), sixes: num(b.sixes),
          sr: num(b.strikeRate != null ? b.strikeRate : b.sr, 1)
        };
      });
      var bowling = (inn.bowlingCard || []).map(function (b) {
        return { name: String(b.name || ''), overs: String(b.overs == null ? '' : b.overs),
          maidens: num(b.maidens), runs: num(b.runs), wickets: num(b.wickets),
          econ: num(b.economy != null ? b.economy : b.econ, 2) };
      });
      var totalLine = 'Total: ' + scoreOf(s);
      if (s.crr != null) totalLine += '  ·  CRR ' + num(s.crr, 2);
      if (s.target != null) totalLine += '  ·  Target ' + s.target;
      return {
        title: (inn.battingTeamName || 'Team') + ' — ' + ordinal(i + 1) + ' innings',
        scoreLine: scoreOf(s),
        batting: batting,
        extrasLine: extrasLineOf(s.extras),
        totalLine: totalLine,
        didNotBatLine: (inn.didNotBat && inn.didNotBat.length) ? 'Did not bat: ' + inn.didNotBat.join(', ') : null,
        fowLine: fowLineOf(s.fallOfWickets, playerNames),
        bowling: bowling,
        _summary: s, _teamName: inn.battingTeamName || 'Team'
      };
    });
    var momLine = null;
    if (opts.momLine) momLine = opts.momLine;
    else if (opts.mom && opts.mom.name) {
      momLine = 'Man of the Match: ' + opts.mom.name +
        (opts.mom.teamName ? ' (' + opts.mom.teamName + ')' : '') +
        (opts.mom.points != null ? ' — ' + opts.mom.points + ' pts' : '') +
        (opts.mom.auto === false ? ' (organizer pick)' : '');
    }
    var metaParts = [];
    var fd = formatMatchDate(opts.date);
    if (fd) metaParts.push(fd);
    if (opts.venue) metaParts.push(String(opts.venue));
    var model = {
      tournamentName: opts.tournamentName || '',
      matchTitle: opts.matchTitle || '',
      teamAName: opts.teamAName || '', teamBName: opts.teamBName || '',
      venue: opts.venue || '', date: opts.date || '',
      metaLine: opts.metaLine || metaParts.join(' · '),
      statusLine: statusLineOf(opts, inningsModels),
      momLine: momLine,
      innings: inningsModels.map(function (m) {
        var copy = {}; Object.keys(m).forEach(function (k) { if (k[0] !== '_') copy[k] = m[k]; }); return copy;
      }),
      playingXIs: opts.playingXIs || null,
      generatedAt: formatGeneratedAt(opts.generatedAt)
    };
    return model;
  }

  function slugPart(s) {
    return sanitize(String(s || '')).toLowerCase()
      .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'team';
  }
  function scorecardFilename(model) {
    model = model || {};
    var a = model.teamAName, b = model.teamBName;
    if ((!a || !b) && model.matchTitle && model.matchTitle.indexOf(' vs ') !== -1) {
      var parts = model.matchTitle.split(' vs '); a = parts[0]; b = parts[1];
    }
    var date = '';
    var dm = String(model.date || '').match(/^(\d{4}-\d{2}-\d{2})/);
    if (dm) date = dm[1];
    else {
      var d = new Date();
      date = d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
    }
    return 'scorecard-' + slugPart(a || 'team-a') + '-vs-' + slugPart(b || 'team-b') + '-' + date + '.pdf';
  }

  /* ---------- PDF layout ---------- */

  var PAGE_W = 595, PAGE_H = 842, MARGIN = 36;
  var LEFT = MARGIN, RIGHT = PAGE_W - MARGIN, CONTENT_W = RIGHT - LEFT;
  var TOP = PAGE_H - MARGIN, BOTTOM = 52;

  function fmt(n) { return String(Math.round(n * 100) / 100); }

  function Builder() { this.pages = [[]]; this.y = TOP; }
  Builder.prototype.ops = function () { return this.pages[this.pages.length - 1]; };
  Builder.prototype.newPage = function () { this.pages.push([]); this.y = TOP; };
  Builder.prototype.ensure = function (h) { if (this.y - h < BOTTOM) this.newPage(); };
  Builder.prototype.text = function (x, y, str, size, bold) {
    this.ops().push('BT /F' + (bold ? '2' : '1') + ' ' + size + ' Tf ' + fmt(x) + ' ' + fmt(y) +
      ' Td (' + escapePdfText(sanitize(str)) + ') Tj ET');
  };
  Builder.prototype.textRight = function (rightX, y, str, size, bold) {
    this.text(rightX - textWidth(str, size), y, str, size, bold);
  };
  Builder.prototype.rule = function (y, width) {
    this.ops().push((width || 0.7) + ' w ' + fmt(LEFT) + ' ' + fmt(y) + ' m ' + fmt(RIGHT) + ' ' + fmt(y) + ' l S');
  };
  Builder.prototype.line = function (str, size, bold, gapAfter) {
    var leading = size * 1.4;
    this.ensure(leading);
    this.text(LEFT, this.y - size, str, size, bold);
    this.y -= leading + (gapAfter || 0);
  };
  Builder.prototype.wrapped = function (str, size, bold, gapAfter) {
    var self = this;
    wrapText(str, CONTENT_W, size).forEach(function (ln) { self.line(ln, size, bold, 0); });
    this.y -= (gapAfter || 0);
  };
  Builder.prototype.spacer = function (h) { this.ensure(h); this.y -= h; };

  // columns: [{title, x, w, align}] x/w relative to LEFT. rows: array of cell strings.
  Builder.prototype.table = function (columns, rows) {
    var self = this, size = 8.5, rowH = 12.5;
    function header() {
      self.ensure(rowH + 4);
      columns.forEach(function (c) {
        if (c.align === 'right') self.textRight(LEFT + c.x + c.w, self.y - size, c.title, size, true);
        else self.text(LEFT + c.x, self.y - size, c.title, size, true);
      });
      self.y -= rowH;
      self.rule(self.y + 3, 0.7);
      self.y -= 2;
    }
    header();
    if (!rows.length) {
      self.line('—', size, false, 2);
      return;
    }
    rows.forEach(function (row) {
      if (self.y - rowH < BOTTOM) { self.newPage(); header(); }
      columns.forEach(function (c, i) {
        var cell = truncateToWidth(row[i] == null ? '' : row[i], c.w - 3, size);
        if (c.align === 'right') self.textRight(LEFT + c.x + c.w, self.y - size, cell, size, false);
        else self.text(LEFT + c.x, self.y - size, cell, size, false);
      });
      self.y -= rowH;
    });
    this.rule(this.y + 3, 0.4);
    this.y -= 4;
  };

  var BATTING_COLS = [
    { title: 'Batter', x: 0, w: 168, align: 'left' },
    { title: 'Dismissal', x: 172, w: 172, align: 'left' },
    { title: 'R', x: 348, w: 32, align: 'right' },
    { title: 'B', x: 384, w: 32, align: 'right' },
    { title: '4s', x: 420, w: 26, align: 'right' },
    { title: '6s', x: 450, w: 26, align: 'right' },
    { title: 'SR', x: 480, w: 43, align: 'right' }
  ];
  var BOWLING_COLS = [
    { title: 'Bowler', x: 0, w: 232, align: 'left' },
    { title: 'O', x: 238, w: 48, align: 'right' },
    { title: 'M', x: 290, w: 36, align: 'right' },
    { title: 'R', x: 330, w: 48, align: 'right' },
    { title: 'W', x: 382, w: 36, align: 'right' },
    { title: 'Econ', x: 422, w: 101, align: 'right' }
  ];

  function layoutScorecard(model) {
    var b = new Builder();
    if (model.tournamentName) b.line(truncateToWidth(model.tournamentName, CONTENT_W, 16), 16, true, 1);
    if (model.matchTitle) b.line(truncateToWidth(model.matchTitle, CONTENT_W, 13), 13, true, 1);
    if (model.metaLine) b.line(model.metaLine, 9.5, false, 2);
    b.rule(b.y + 4, 1.1); b.y -= 6;
    if (model.statusLine) b.wrapped(model.statusLine, 11, true, 2);
    if (model.momLine) b.wrapped(model.momLine, 10.5, true, 4);

    if (!model.innings || !model.innings.length) {
      b.line('This match has not started yet.', 10.5, false, 4);
    }
    (model.innings || []).forEach(function (inn) {
      b.spacer(6);
      b.ensure(20);
      b.text(LEFT, b.y - 12, truncateToWidth(inn.title, CONTENT_W - 150, 12), 12, true);
      b.textRight(RIGHT, b.y - 12, inn.scoreLine || '', 12, true);
      b.y -= 12 * 1.4 + 2;
      b.line('Batting', 10, true, 1);
      b.table(BATTING_COLS, (inn.batting || []).map(function (r) {
        return [r.name, r.dismissal, r.runs, r.balls, r.fours, r.sixes, r.sr];
      }));
      if (inn.extrasLine) b.wrapped(inn.extrasLine, 9.5, false, 1);
      if (inn.totalLine) b.line(inn.totalLine, 10, true, 1);
      if (inn.didNotBatLine) b.wrapped(inn.didNotBatLine, 9, false, 2);
      if (inn.fowLine) b.wrapped(inn.fowLine, 9, false, 2);
      b.line('Bowling', 10, true, 1);
      b.table(BOWLING_COLS, (inn.bowling || []).map(function (r) {
        return [r.name, r.overs, r.maidens, r.runs, r.wickets, r.econ];
      }));
    });

    if (model.playingXIs && model.playingXIs.length) {
      b.spacer(8);
      b.line('Playing XIs', 11, true, 2);
      model.playingXIs.forEach(function (xi) {
        b.line(xi.teamName, 10, true, 0);
        b.wrapped((xi.players || []).join(', ') || 'Not selected', 9, false, 3);
      });
    }

    // Footers (second pass: total page count now known).
    var total = b.pages.length;
    b.pages.forEach(function (ops, i) {
      var left = 'Generated ' + (model.generatedAt || '') + ' · Cricket Tournament Live Scoring';
      ops.push('0.4 w ' + fmt(LEFT) + ' 40 m ' + fmt(RIGHT) + ' 40 l S');
      ops.push('BT /F1 7.5 Tf ' + fmt(LEFT) + ' 28 Td (' + escapePdfText(sanitize(left)) + ') Tj ET');
      var pg = 'Page ' + (i + 1) + ' of ' + total;
      ops.push('BT /F1 7.5 Tf ' + fmt(RIGHT - textWidth(pg, 7.5)) + ' 28 Td (' + escapePdfText(pg) + ') Tj ET');
    });
    return b.pages;
  }

  /* ---------- PDF serialization ---------- */

  function stringToBytes(str) {
    var bytes = new Uint8Array(str.length);
    for (var i = 0; i < str.length; i++) bytes[i] = str.charCodeAt(i) & 0xFF;
    return bytes;
  }
  function concatBytes(parts) {
    var len = 0;
    parts.forEach(function (p) { len += p.length; });
    var out = new Uint8Array(len), off = 0;
    parts.forEach(function (p) { out.set(p, off); off += p.length; });
    return out;
  }

  function buildPdfFromPages(pages) {
    var objects = []; // index 0 unused; objects[n] = latin1 string body
    var pageObjNums = pages.map(function (_, i) { return 5 + i * 2; });
    objects[1] = '<< /Type /Catalog /Pages 2 0 R >>';
    objects[2] = '<< /Type /Pages /Kids [' + pageObjNums.map(function (n) { return n + ' 0 R'; }).join(' ') +
      '] /Count ' + pages.length + ' >>';
    objects[3] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>';
    objects[4] = '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold /Encoding /WinAnsiEncoding >>';
    pages.forEach(function (ops, i) {
      var pageNum = 5 + i * 2, contentNum = 6 + i * 2;
      var stream = ops.join('\n');
      objects[pageNum] = '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ' + PAGE_W + ' ' + PAGE_H +
        '] /Resources << /Font << /F1 3 0 R /F2 4 0 R >> >> /Contents ' + contentNum + ' 0 R >>';
      objects[contentNum] = '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream';
    });
    var maxObj = 4 + pages.length * 2;
    var parts = [], offsets = [0], pos = 0;
    function push(str) { var by = stringToBytes(str); parts.push(by); pos += by.length; }
    push('%PDF-1.4\n%\xE2\xE3\xCF\xD3\n');
    for (var n = 1; n <= maxObj; n++) {
      offsets[n] = pos;
      push(n + ' 0 obj\n' + objects[n] + '\nendobj\n');
    }
    var xrefPos = pos;
    var xref = 'xref\n0 ' + (maxObj + 1) + '\n0000000000 65535 f \n';
    for (var k = 1; k <= maxObj; k++) {
      xref += String(offsets[k]).padStart(10, '0') + ' 00000 n \n';
    }
    push(xref);
    push('trailer\n<< /Size ' + (maxObj + 1) + ' /Root 1 0 R >>\nstartxref\n' + xrefPos + '\n%%EOF\n');
    return concatBytes(parts);
  }

  function buildScorecardPdf(model) {
    return buildPdfFromPages(layoutScorecard(model || {}));
  }

  var api = {
    assembleScorecardModel: assembleScorecardModel,
    buildScorecardPdf: buildScorecardPdf,
    scorecardFilename: scorecardFilename,
    sanitize: sanitize,
    _textWidth: textWidth,
    _truncateToWidth: truncateToWidth
  };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  global.Pdf = api;
})(typeof window !== 'undefined' ? window : globalThis);
