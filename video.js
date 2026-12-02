// "Make my video": a short phone-shaped clip of a light or a birthday candle settling on the
// real moon, or a candle being lit on the shelf - made on the visitor's own phone (canvas +
// MediaRecorder, with a few banjo notes from the same plucked-string sound as the banjo), then
// handed to the phone's own share menu for TikTok, Instagram, Facebook or a text. Nothing is
// uploaded and nothing is stored anywhere.
(function () {
  var on = false;
  try {
    if (/[?&]video=preview\b/.test(location.search)) sessionStorage.setItem('bsVideo', '1');
    on = sessionStorage.getItem('bsVideo') === '1';
  } catch (e) { on = /[?&]video=preview\b/.test(location.search); }

  var W = 720, H = 1280, FPS = 30, DUR = 10;
  var supported = typeof MediaRecorder !== 'undefined' && !!document.createElement('canvas').captureStream;

  function pickMime() {
    // AAC sound first: Instagram and TikTok take it everywhere (iPhones and Chrome on Android/PC record it)
    var list = ['video/mp4;codecs=avc1.42E01E,mp4a.40.2', 'video/mp4;codecs=avc1,mp4a.40.2', 'video/mp4;codecs=avc3,mp4a.40.2', 'video/mp4;codecs=avc1', 'video/mp4',
                'video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm'];
    for (var i = 0; i < list.length; i++) if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(list[i])) return list[i];
    return '';
  }

  // ---- the banjo: the same plucked-string sound as banjo.html ----
  function pluck(ac, out, freq, when, vol) {
    var sr = ac.sampleRate, N = Math.max(2, Math.round(sr / freq)), len = Math.floor(sr * 2.4);
    var buf = ac.createBuffer(1, len, sr), d = buf.getChannelData(0);
    for (var i = 0; i < N; i++) d[i] = Math.random() * 2 - 1;
    for (var j = N; j < len; j++) d[j] = 0.996 * 0.5 * (d[j - N] + d[j - N + 1]);
    var src = ac.createBufferSource(); src.buffer = buf;
    var g = ac.createGain(); g.gain.setValueAtTime(vol, when); g.gain.exponentialRampToValueAtTime(0.0001, when + 2.2);
    var lp = ac.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 3400;
    src.connect(lp).connect(g).connect(out); src.start(when);
  }
  var G = 196, B = 246.94, D = 293.66, G4 = 392, C4 = 261.63, E4 = 329.63;
  function score(ac, out, t0) {
    [[1.0, G], [1.6, B], [2.2, D], [2.8, G4]].forEach(function (n) { pluck(ac, out, n[1], t0 + n[0], 0.55); });
    [G, B, D, G4].forEach(function (f, i) { pluck(ac, out, f, t0 + 4.0 + i * 0.05, 0.42); });
    [C4, E4, G4].forEach(function (f, i) { pluck(ac, out, f, t0 + 6.6 + i * 0.07, 0.32); });
    [G, D, G4, B * 2].forEach(function (f, i) { pluck(ac, out, f, t0 + 8.2 + i * 0.09, 0.3); });
  }

  // ---- drawing helpers ----
  var ease = function (t) { t = Math.max(0, Math.min(1, t)); return 1 - Math.pow(1 - t, 3); };
  var fade = function (t, a, b) { return Math.max(0, Math.min(1, (t - a) / (b - a))); };
  function wrap(g, text, x, y, maxW, lh, maxLines) {
    var words = String(text || '').split(/\s+/), line = '', lines = [];
    for (var i = 0; i < words.length; i++) {
      var test = line ? line + ' ' + words[i] : words[i];
      if (g.measureText(test).width > maxW && line) { lines.push(line); line = words[i]; } else line = test;
    }
    if (line) lines.push(line);
    if (maxLines && lines.length > maxLines) { lines = lines.slice(0, maxLines); lines[maxLines - 1] += '…'; }
    lines.forEach(function (l, k) { g.fillText(l, x, y + k * lh); });
    return lines.length;
  }
  var stars = [];
  (function () { var s = 7; var r = function () { s = (s * 16807) % 2147483647; return s / 2147483647; };
    for (var i = 0; i < 220; i++) stars.push([r() * W, r() * H, r() * 1.6 + 0.4, r() * 6.28]); })();
  function sky(g, t, top, bottom) {
    var gr = g.createLinearGradient(0, 0, 0, H); gr.addColorStop(0, top); gr.addColorStop(1, bottom);
    g.fillStyle = gr; g.fillRect(0, 0, W, H);
    stars.forEach(function (s) { g.globalAlpha = 0.35 + 0.45 * Math.abs(Math.sin(t * 1.3 + s[3]));
      g.fillStyle = '#fff'; g.beginPath(); g.arc(s[0], s[1], s[2], 0, 7); g.fill(); });
    g.globalAlpha = 1;
  }
  function glowDot(g, x, y, col, r, a) {
    var gr = g.createRadialGradient(x, y, 0, x, y, r * 4);
    gr.addColorStop(0, col); gr.addColorStop(0.25, col); gr.addColorStop(1, 'rgba(0,0,0,0)');
    g.globalAlpha = a; g.fillStyle = gr; g.beginPath(); g.arc(x, y, r * 4, 0, 7); g.fill();
    g.fillStyle = '#fff'; g.beginPath(); g.arc(x, y, r * 0.55, 0, 7); g.fill(); g.globalAlpha = 1;
  }
  function flame(g, x, y, s, t, a) {
    var fl = 1 + Math.sin(t * 13) * 0.05 + Math.sin(t * 7.3) * 0.04;
    var gr = g.createRadialGradient(x, y, 0, x, y, 60 * s);
    gr.addColorStop(0, 'rgba(255,207,138,' + 0.55 * a + ')'); gr.addColorStop(1, 'rgba(255,207,138,0)');
    g.fillStyle = gr; g.beginPath(); g.arc(x, y, 60 * s, 0, 7); g.fill();
    g.save(); g.translate(x, y); g.scale(s * fl, s * fl * 1.05);
    var f = g.createRadialGradient(0, 4, 1, 0, 0, 22);
    f.addColorStop(0, 'rgba(255,248,220,' + a + ')'); f.addColorStop(0.45, 'rgba(255,207,107,' + a + ')'); f.addColorStop(1, 'rgba(255,154,46,0)');
    g.fillStyle = f; g.beginPath(); g.moveTo(0, -26); g.quadraticCurveTo(14, -2, 0, 14); g.quadraticCurveTo(-14, -2, 0, -26); g.fill();
    g.restore();
  }
  function endCard(g, t, line1) {
    var a = fade(t, 6.2, 6.9);
    if (!a) return;
    g.globalAlpha = a; g.textAlign = 'center';
    g.fillStyle = 'rgba(8,6,16,0.72)'; g.fillRect(0, 845, W, 175);
    g.fillStyle = '#f3e9ff'; g.font = '36px Georgia, serif'; g.fillText(line1, W / 2, 915);
    g.fillStyle = '#e7c26a'; g.font = '600 50px system-ui, -apple-system, Segoe UI, sans-serif'; g.fillText('banjospirits.com', W / 2, 985);
    g.globalAlpha = 1;
  }

  // The hook: on TikTok and Reels people decide in about a second, so the line that says what this
  // is sits at the top from the very first frame and stays there.
  function hook(g, text) {
    g.textAlign = 'center'; g.fillStyle = 'rgba(8,6,16,0.45)'; g.fillRect(0, 120, W, 140);
    g.fillStyle = '#ffffff'; g.font = '600 44px system-ui, -apple-system, Segoe UI, sans-serif';
    wrap(g, text, W / 2, 178, 660, 54, 2);
  }

  // ---- the three scenes ----
  function moonScene(o) {
    var M = window.BSMoon, MC = window.MoonCalc, inf = MC.info(new Date());
    var cx = W / 2, cy = 560, R = 240;
    var tx = cx + (o.x || 0) * R * 0.96, ty = cy + (o.y || 0) * R * 0.96;
    // tonight's moon is drawn once, then faded in as a picture (drawing it fresh at low opacity loses its shadow)
    var pic = null;
    function moonPic() {
      if (pic && pic.done) return pic;
      var S = Math.ceil(R * 2.6), c = document.createElement('canvas'); c.width = c.height = S;
      var m = c.getContext('2d'), mx = S / 2;
      var halo = m.createRadialGradient(mx, mx, R * 0.9, mx, mx, R * 1.25);
      halo.addColorStop(0, 'rgba(225,230,255,0.22)'); halo.addColorStop(1, 'rgba(225,230,255,0)');
      m.fillStyle = halo; m.beginPath(); m.arc(mx, mx, R * 1.25, 0, 7); m.fill();
      M.drawMoon(m, mx, mx, R, inf, true);
      // earthshine, so a light left on the dark side still sits on the moon
      if (M.face.complete && M.face.naturalWidth) { m.save(); m.beginPath(); m.arc(mx, mx, R, 0, 7); m.clip();
        m.globalAlpha = 0.16; m.drawImage(M.face, mx - R, mx - R, R * 2, R * 2); m.restore(); }
      c.done = !!(M.face.complete && M.face.naturalWidth);
      return (pic = c);
    }
    return function (g, t) {
      sky(g, t, '#05060f', '#141026');
      var a = 0.8 + 0.2 * fade(t, 0, 0.6);
      g.globalAlpha = a;
      g.drawImage(moonPic(), cx - R * 1.3, cy - R * 1.3);
      g.globalAlpha = 1;
      // the light falls from the sky and settles on the moon
      var p = ease(fade(t, 0.2, 3.2)), sx = W * 0.5 + (tx - W * 0.5) * 0.2, sy = -40;
      var x = sx + (tx - sx) * p, y = sy + (ty - sy) * p - Math.sin(p * Math.PI) * 30;
      if (t > 0.1) {
        if (o.kind === 'birthday') {
          var k = 1.25;
          g.fillStyle = '#f6efe0'; g.fillRect(x - 7 * k, y - 4 * k, 14 * k, 26 * k);
          g.fillStyle = '#e45a5a'; for (var s = 0; s < 3; s++) g.fillRect(x - 7 * k, y + (2 + s * 8) * k, 14 * k, 3 * k);
          flame(g, x, y - 12 * k, 0.75, t, 1);
        } else glowDot(g, x, y, o.colour, 17, 1);
        if (t > 3.2 && t < 4.4) { var r = (t - 3.2) * 120; g.globalAlpha = 1 - (t - 3.2) / 1.2;
          g.strokeStyle = o.colour; g.lineWidth = 3; g.beginPath(); g.arc(tx, ty, r, 0, 7); g.stroke(); g.globalAlpha = 1; }
      }
      // the words
      var w = fade(t, 3.4, 4.2) * (1 - fade(t, 5.8, 6.3));
      if (w) {
        g.globalAlpha = w; g.textAlign = 'center';
        if (o.kind === 'birthday') {
          g.fillStyle = '#ffe2b0'; g.font = 'italic 54px Georgia, serif';
          wrap(g, 'Happy birthday, ' + (o.name || 'you') + '.', W / 2, 880, 640, 58, 1);
          if (o.words) { g.fillStyle = '#efe6ff'; g.font = '36px Georgia, serif'; wrap(g, '“' + o.words + '”', W / 2, 960, 620, 46, 2); }
        } else {
          g.fillStyle = '#ffffff'; g.font = 'italic 50px Georgia, serif';
          var n = wrap(g, '“' + (o.words || '') + '”', W / 2, 880, 640, 58, 2);
          if (o.meaning) { g.fillStyle = o.colour; g.font = '32px Georgia, serif'; g.fillText(o.meaning, W / 2, 880 + n * 58 + 16); }
        }
        g.globalAlpha = 1;
      }
      hook(g, o.kind === 'birthday' ? 'A birthday candle on the moon for ' + (o.name || 'you') : 'I left a light on the moon tonight');
      endCard(g, t, o.kind === 'birthday' ? 'Put one on the moon for someone you love' : 'Leave a light for someone you love');
    };
  }

  function candleScene(o) {
    var jx = W / 2, base = 820, jw = 230, jh = 330;
    return function (g, t) {
      var gr = g.createLinearGradient(0, 0, 0, H); gr.addColorStop(0, '#0d0716'); gr.addColorStop(1, '#1d1030');
      g.fillStyle = gr; g.fillRect(0, 0, W, H);
      var lit = ease(fade(t, 0.5, 1.8)), glowA = ease(fade(t, 0.6, 3.0));
      // the room warms up as the flame takes
      var room = g.createRadialGradient(jx, base - jh * 0.55, 10, jx, base - jh * 0.55, 620);
      room.addColorStop(0, 'rgba(255,190,110,' + 0.32 * glowA + ')'); room.addColorStop(1, 'rgba(255,190,110,0)');
      g.fillStyle = room; g.fillRect(0, 0, W, H);
      // the shelf
      g.fillStyle = 'rgba(60,36,22,0.9)'; g.fillRect(40, base, W - 80, 22);
      g.fillStyle = 'rgba(255,200,140,' + 0.12 * glowA + ')'; g.fillRect(40, base, W - 80, 4);
      // the flame, inside the glass
      var fy = base - jh + 70;
      if (t > 0.05 && t < 0.6) { var sp = (t - 0.05) / 0.55; glowDot(g, jx + 30 - sp * 30, fy - 30 + sp * 30, '#ffd27a', 5, 1 - sp * 0.3); }
      if (lit > 0) flame(g, jx, fy, 2.3 * lit, t, lit);
      // the glass in its colour
      g.fillStyle = o.glass || 'rgba(240,236,255,.3)'; g.strokeStyle = o.edge || 'rgba(255,255,255,.34)'; g.lineWidth = 3;
      var x0 = jx - jw / 2, y0 = base - jh;
      g.beginPath(); g.moveTo(x0 + 16, y0); g.lineTo(x0 + jw - 16, y0); g.quadraticCurveTo(x0 + jw, y0, x0 + jw, y0 + 16);
      g.lineTo(x0 + jw, base - 16); g.quadraticCurveTo(x0 + jw, base, x0 + jw - 16, base); g.lineTo(x0 + 16, base);
      g.quadraticCurveTo(x0, base, x0, base - 16); g.lineTo(x0, y0 + 16); g.quadraticCurveTo(x0, y0, x0 + 16, y0); g.closePath();
      g.fill(); g.stroke();
      g.beginPath(); g.ellipse(jx, y0, jw / 2, 16, 0, 0, 7); g.stroke();
      // light through the glass
      if (glowA) { var gl = g.createRadialGradient(jx, fy + 40, 10, jx, fy + 40, jw * 0.7);
        gl.addColorStop(0, 'rgba(255,214,150,' + 0.35 * glowA + ')'); gl.addColorStop(1, 'rgba(255,214,150,0)');
        g.fillStyle = gl; g.fillRect(x0, y0, jw, jh); }
      // the words
      var w = fade(t, 2.4, 3.2) * (1 - fade(t, 5.8, 6.3));
      if (w) {
        g.globalAlpha = w; g.textAlign = 'center';
        if (o.meaning) { g.fillStyle = '#c9b2f0'; g.font = 'italic 32px Georgia, serif'; g.fillText(o.meaning, W / 2, 320); }
        if (o.words) { g.fillStyle = '#e6dcff'; g.font = 'italic 36px Georgia, serif'; wrap(g, '“' + o.words + '”', W / 2, 900, 620, 46, 3); }
        g.globalAlpha = 1;
      }
      hook(g, 'I lit a candle for ' + (o.name || 'someone') + ' tonight');
      endCard(g, t, 'Light one for someone you miss');
    };
  }

  // ---- the sheet: making it, then sharing it ----
  var css = '.bsv-wrap{position:fixed;inset:0;z-index:120;display:flex;align-items:center;justify-content:center;background:rgba(5,3,10,.82);' +
    'font-family:"Segoe UI",system-ui,sans-serif}.bsv{width:min(92vw,380px);max-height:94vh;overflow:auto;background:#170f24;border:1px solid #4a2f6e;' +
    'border-radius:18px;padding:16px;color:#efe6ff;text-align:center}.bsv h3{margin:0 0 8px;font-size:18px}.bsv canvas,.bsv video{width:100%;max-height:58vh;object-fit:contain;' +
    'border-radius:12px;background:#000;display:block}.bsv .bar{height:6px;background:#2a1d40;border-radius:9px;margin:10px 0 4px;overflow:hidden}' +
    '.bsv .bar i{display:block;height:100%;width:0;background:linear-gradient(90deg,#e7c26a,#c79a3b)}.bsv .sub{font-size:13px;color:#b9a8e0;margin:6px 0}' +
    '.bsv button,.bsv a.btn{display:block;width:100%;margin-top:9px;padding:12px;border-radius:12px;border:0;font:inherit;font-size:15px;font-weight:600;cursor:pointer;text-decoration:none}' +
    '.bsv .go{background:linear-gradient(180deg,#e7c26a,#c79a3b);color:#2a1a05}.bsv .alt{background:#2a1d40;color:#e6dcff}.bsv .x{background:none;color:#9d8fc4;text-decoration:underline;font-weight:400}';

  function make(o) {
    if (!supported) { alert('This phone or browser cannot make videos yet. Try the newest Chrome or Safari.'); return; }
    if (!document.getElementById('bsv-css')) { var st = document.createElement('style'); st.id = 'bsv-css'; st.textContent = css; document.head.appendChild(st); }
    var wrapEl = document.createElement('div'); wrapEl.className = 'bsv-wrap';
    wrapEl.innerHTML = '<div class="bsv"><h3>Making your video…</h3><canvas width="' + W + '" height="' + H + '"></canvas>' +
      '<div class="bar"><i></i></div><p class="sub">Keep this screen open for about 10 seconds.</p></div>';
    document.body.appendChild(wrapEl);
    var cv = wrapEl.querySelector('canvas'), g = cv.getContext('2d'), bar = wrapEl.querySelector('.bar i');
    var draw = o.kind === 'candle' ? candleScene(o) : moonScene(o);

    var AC = window.AudioContext || window.webkitAudioContext, ac = new AC(), dest = ac.createMediaStreamDestination();
    var stream = cv.captureStream(FPS), tracks = stream.getVideoTracks().concat(dest.stream.getAudioTracks());
    var mime = pickMime(), chunks = [], rec;
    try { rec = new MediaRecorder(new MediaStream(tracks), mime ? { mimeType: mime, videoBitsPerSecond: 4000000 } : undefined); }
    catch (e) { rec = new MediaRecorder(new MediaStream(tracks)); mime = rec.mimeType || ''; }
    rec.ondataavailable = function (e) { if (e.data && e.data.size) chunks.push(e.data); };
    rec.onstop = function () { ac.close().catch(function () {}); done(new Blob(chunks, { type: (mime || rec.mimeType || 'video/webm').split(';')[0] })); };

    draw(g, 0);
    var start = null;
    ac.resume().then(function () {
      score(ac, dest, ac.currentTime + 0.05);
      rec.start(200);
      start = performance.now();
      requestAnimationFrame(tick);
    });
    function tick(now) {
      var t = (now - start) / 1000;
      draw(g, Math.min(t, DUR));
      bar.style.width = Math.min(100, t / DUR * 100) + '%';
      if (t < DUR) requestAnimationFrame(tick); else rec.stop();
    }

    function done(blob) {
      var ext = blob.type.indexOf('mp4') >= 0 ? 'mp4' : 'webm';
      var file = new File([blob], 'banjo-spirits-' + (o.kind === 'candle' ? 'candle' : o.kind === 'birthday' ? 'birthday-moon' : 'moon-light') + '.' + ext, { type: blob.type });
      var url = URL.createObjectURL(blob);
      var canShare = navigator.canShare && navigator.canShare({ files: [file] });
      var box = wrapEl.querySelector('.bsv');
      box.innerHTML = '<h3>Your video is ready</h3><video src="' + url + '" controls playsinline loop></video>' +
        (canShare ? '<button class="go" id="bsvShare">📤 Share to TikTok, Instagram…</button>' : '') +
        '<a class="btn ' + (canShare ? 'alt' : 'go') + '" href="' + url + '" download="' + file.name + '">💾 Save the video</a>' +
        '<p class="sub">' + (canShare ? 'Share opens your phone’s own menu. ' : '') + 'Saved videos go to your phone, ready to post anywhere.</p>' +
        '<button class="x" id="bsvClose">Close</button>';
      var v = box.querySelector('video'); v.play().catch(function () {});
      if (canShare) box.querySelector('#bsvShare').onclick = function () {
        navigator.share({ files: [file], title: 'Banjo Spirits', text: (o.shareText || '') + (o.link ? ' ' + o.link : '') }).catch(function () {});
      };
      box.querySelector('#bsvClose').onclick = function () { URL.revokeObjectURL(url); wrapEl.remove(); };
    }
  }

  window.BSVideo = { on: on, supported: supported, make: make };
})();
