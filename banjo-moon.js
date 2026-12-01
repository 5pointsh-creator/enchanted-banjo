// The banjo under the real moon. The fairy lights wrapped around the banjo take tonight's
// colour - the same eight as the 3D forest - the moon shows through the mist above the trees,
// and the whole picture is a little brighter under a full moon and a little darker at the new.
// The photo underneath stays as it is (search engines and slow phones see the photo); this paints
// a copy on a canvas laid over it. ?moondate=YYYY-MM-DD shows any other night.
(function () {
  var MW = window.MoonWords, MC = window.MoonCalc;
  var img = document.getElementById('banjoPic'), cv = document.getElementById('moonPic');
  if (!MW || !MC || !img || !cv) return;

  // ---- tonight ----
  var when = new Date();
  var q = (location.search.match(/[?&]moondate=(\d{4})-(\d{2})-(\d{2})/) || []);
  if (q.length) when = new Date(+q[1], +q[2] - 1, +q[3], 22);
  var inf = MC.info(when), L = inf.illumination;
  var full = MW.nearFull(when), fi = full ? MW.fullInfo(full) : null;
  var phase = full ? 'Full Moon' : MW.phaseName(inf);
  var eclipse = MW.eclipseNear(when), isNew = phase === 'New Moon';
  var tint = null;
  if (eclipse === 'Total' || eclipse === 'Partial') tint = 'red';
  else if (fi && (fi.name === 'Harvest' || fi.name === 'Hunter’s')) tint = 'orange';
  else if (fi && (fi.monthlyBlue || fi.seasonalBlue)) tint = 'blue';
  // the same colours as the 3D forest (forest.html)
  var PH = {
    'New Moon':        { h: 0.72, s: 1.00, word: 'deep violet' },
    'Waxing Crescent': { h: 0.62, s: 1.00, word: 'blue' },
    'First Quarter':   { h: 0.48, s: 0.95, word: 'teal' },
    'Waxing Gibbous':  { h: 0.11, s: 0.95, word: 'gold' },
    'Full Moon':       { h: 0.62, s: 0.22, word: 'silver' },
    'Waning Gibbous':  { h: 0.97, s: 0.90, word: 'rose' },
    'Last Quarter':    { h: 0.89, s: 0.95, word: 'magenta' },
    'Waning Crescent': { h: 0.80, s: 1.00, word: 'purple' },
  };
  var pal = PH[phase] || PH['New Moon'];
  if (tint === 'orange') pal = { h: 0.07, s: 0.95, word: 'amber' };
  if (tint === 'blue')   pal = { h: 0.61, s: 0.95, word: 'blue' };
  if (tint === 'red')    pal = { h: 0.01, s: 0.85, word: 'red' };

  function hsv2rgb(h, s, v) {
    var i = Math.floor(h * 6), f = h * 6 - i, p = v * (1 - s), q2 = v * (1 - f * s), t = v * (1 - (1 - f) * s);
    switch (i % 6) { case 0: return [v, t, p]; case 1: return [q2, v, p]; case 2: return [p, v, t];
      case 3: return [p, q2, v]; case 4: return [t, p, v]; default: return [v, p, q2]; }
  }

  // the glowing strings take the colour too
  (function () {
    var stops = document.querySelectorAll('#stringGrad stop');
    if (stops.length < 2) return;
    var a = hsv2rgb(pal.h, pal.s * 0.25, 1), b = hsv2rgb(pal.h, Math.min(1, pal.s * 0.8), 1);
    var css = function (c) { return 'rgb(' + c.map(function (x) { return Math.round(x * 255); }).join(',') + ')'; };
    stops[0].setAttribute('stop-color', css(a)); stops[1].setAttribute('stop-color', css(b));
  })();

  function paint(face) {
    var W = cv.width, H = cv.height, g = cv.getContext('2d');
    g.drawImage(img, 0, 0, W, H);
    var data;
    try { data = g.getImageData(0, 0, W, H); } catch (e) { return; }
    var d = data.data;

    // 1. the fairy lights: the only coloured thing in a grey photo, so anything with colour in
    //    the purple range is a light (or its glow). Give it tonight's hue, keep its brightness.
    var x0 = 290, x1 = 700, y0 = 270, y1 = 990;
    for (var y = y0; y < y1; y++) {
      for (var x = x0; x < x1; x++) {
        var k = (y * W + x) * 4, r = d[k] / 255, gg = d[k + 1] / 255, b = d[k + 2] / 255;
        var mx = Math.max(r, gg, b), mn = Math.min(r, gg, b), s = mx ? (mx - mn) / mx : 0;
        if (s < 0.08) continue;
        var h;
        if (mx === mn) h = 0; else if (mx === r) h = ((gg - b) / (mx - mn) + 6) % 6 / 6;
        else if (mx === gg) h = ((b - r) / (mx - mn) + 2) / 6; else h = ((r - gg) / (mx - mn) + 4) / 6;
        if (h < 0.6 || h > 0.86) continue;
        var w = Math.min(1, (s - 0.08) / 0.22);                      // faint glow blends in gently
        var ns = Math.min(1, s * (pal.s / 0.75)), nv = pal.s < 0.4 ? Math.min(1, mx * 1.12) : mx;
        var c = hsv2rgb(pal.h, Math.min(ns, 1), nv);
        d[k] = (r + (c[0] - r) * w) * 255; d[k + 1] = (gg + (c[1] - gg) * w) * 255; d[k + 2] = (b + (c[2] - b) * w) * 255;
      }
    }

    // 2. the moon in the mist, up between the trees: drawn on its own, then let through only
    //    where the mist is bright, so the dark branches stay in front of it
    var MX = 392, MY = 352, MR = 46;   // the brightest patch of mist, beside the neck
    var mc = document.createElement('canvas'); mc.width = mc.height = MR * 4;
    var m = mc.getContext('2d');
    if (inf.illumination <= 0.02) {                               // new moon: only its ghost
      m.beginPath(); m.arc(MR * 2, MR * 2, MR, 0, 7); m.strokeStyle = 'rgba(220,215,255,0.35)'; m.lineWidth = 2; m.stroke();
      if (face && face.naturalWidth) { m.save(); m.beginPath(); m.arc(MR * 2, MR * 2, MR, 0, 7); m.clip();
        m.globalAlpha = 0.10; m.drawImage(face, MR, MR, MR * 2, MR * 2); m.restore(); }
    } else {
      var glow = m.createRadialGradient(MR * 2, MR * 2, MR * 0.9, MR * 2, MR * 2, MR * 2);
      glow.addColorStop(0, 'rgba(235,235,255,' + (0.10 + 0.30 * L) + ')'); glow.addColorStop(1, 'rgba(235,235,255,0)');
      m.fillStyle = glow; m.fillRect(0, 0, MR * 4, MR * 4);
      MW.drawMoon(m, MR * 2, MR * 2, MR, inf, face);
      if (tint) { m.save(); m.globalCompositeOperation = 'source-atop';
        m.fillStyle = tint === 'red' ? 'rgba(170,40,20,0.5)' : tint === 'orange' ? 'rgba(255,150,60,0.3)' : 'rgba(120,160,255,0.25)';
        m.fillRect(0, 0, MR * 4, MR * 4); m.restore(); }
    }
    var md = m.getImageData(0, 0, MR * 4, MR * 4).data;
    var ox = MX - MR * 2, oy = MY - MR * 2;
    for (var j = 0; j < MR * 4; j++) {
      for (var i = 0; i < MR * 4; i++) {
        var a = md[(j * MR * 4 + i) * 4 + 3] / 255; if (!a) continue;
        var X = ox + i, Y = oy + j; if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
        var kk = (Y * W + X) * 4, lum = (0.3 * d[kk] + 0.59 * d[kk + 1] + 0.11 * d[kk + 2]) / 255;
        var through = Math.max(0, Math.min(1, (lum - 0.22) / 0.25)) * (0.6 + 0.3 * L) * a;   // only where it's misty; hazier on a thin moon
        var mi = (j * MR * 4 + i) * 4;
        d[kk] += (md[mi] - d[kk]) * through; d[kk + 1] += (md[mi + 1] - d[kk + 1]) * through; d[kk + 2] += (md[mi + 2] - d[kk + 2]) * through;
      }
    }
    g.putImageData(data, 0, 0);

    // 3. moonlight on the whole scene: a silver lift when it's bright, darker edges when it's dark
    if (L > 0.5) {
      g.save(); g.globalCompositeOperation = 'screen';
      g.fillStyle = 'rgba(150,160,200,' + (0.10 * (L - 0.5) * 2) + ')'; g.fillRect(0, 0, W, H); g.restore();
    }
    var vg = g.createRadialGradient(W / 2, H * 0.42, H * 0.25, W / 2, H * 0.45, H * 0.78);
    vg.addColorStop(0, 'rgba(5,3,10,0)'); vg.addColorStop(1, 'rgba(5,3,10,' + (0.12 + 0.38 * (1 - L)) + ')');
    g.fillStyle = vg; g.fillRect(0, 0, W, H);
    cv.style.opacity = 1;
  }

  var face = new Image();
  var go = function () { if (img.complete && img.naturalWidth) paint(face); };
  face.onload = go; face.onerror = go; face.src = 'moon-face.jpg';
  if (img.complete) go(); else img.addEventListener('load', go);

  // ---- the line under the banjo ----
  var pct = Math.round(inf.illumination * 100), NAME8 = function (p) { return p === 'Last Quarter' ? 'Third Quarter' : p; };
  var what = full ? 'the full ' + (fi ? fi.name + ' ' : '') + 'Moon' : isNew ? 'the new moon' : NAME8(phase) + ', ' + pct + '% lit';
  var t = document.getElementById('moonLineT'), bl = document.getElementById('moonLineB');
  if (t && bl) {
    t.textContent = 'Tonight the lights follow ' + what + ': ' + pal.word + '.';
    var bc = document.getElementById('moonBadgeB').getContext('2d');
    var f2 = new Image(); var dr = function () { bc.clearRect(0, 0, 44, 44); MW.drawMoon(bc, 22, 22, 20, inf, f2); };
    f2.onload = dr; f2.src = 'moon-face.jpg'; dr();
    bl.style.display = 'flex';
  }
})();
