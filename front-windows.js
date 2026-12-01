// The "front windows": plain, readable pages beside the 3D places, so a search engine (and
// anybody on an old phone) can read what is inside them.
//   /lantern-board  - every lantern in Paper Valley, newest first, plus the ones found.
//   /book-of-names  - every tree in the forest and every star in the sky.
// Lanterns are living people, so only those whose owner ticked "let search engines find this
// lantern" are written into the page. The rest are added by the browser from /api/, which
// robots.txt keeps search engines out of - visitors see them, Google does not.
// Trees and stars are memorials that are already public in the 3D, so all of them are listed.

// Until it is switched on, both pages tell search engines to stay away (preview).
const LIVE = false;

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

const year = (d) => { try { return new Date(d).getFullYear(); } catch (e) { return ''; } };

function shell({ title, desc, canonical, theme, body, script }) {
  const t = theme;
  return `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>${esc(title)}</title>
<meta name="description" content="${esc(desc)}">
<link rel="canonical" href="https://www.banjospirits.com${canonical}">
${LIVE ? '' : '<meta name="robots" content="noindex">'}
<meta property="og:type" content="website">
<meta property="og:site_name" content="Banjo Spirits">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc)}">
<meta property="og:image" content="https://www.banjospirits.com/tour-poster.jpg">
<style>
  *{box-sizing:border-box;margin:0;padding:0}
  body{background:${t.bg};color:${t.ink};font-family:Georgia,"Times New Roman",serif;line-height:1.6;min-height:100vh}
  a{color:${t.accent}}
  .wrap{max-width:760px;margin:0 auto;padding:28px 16px 60px}
  .top{display:flex;gap:10px;flex-wrap:wrap;font-family:"Segoe UI",system-ui,sans-serif;font-size:14px;margin-bottom:22px}
  .top a{text-decoration:none;border:1px solid ${t.line};border-radius:999px;padding:6px 13px;color:${t.ink}}
  h1{font-size:clamp(28px,6vw,40px);color:${t.accent};font-weight:normal;letter-spacing:.5px}
  .lede{margin:10px 0 18px;font-size:17px;opacity:.88}
  .search{width:100%;font:inherit;font-size:16px;padding:12px 14px;border-radius:12px;border:1px solid ${t.line};
          background:${t.card};color:${t.ink};margin:6px 0 4px}
  h2.sec{font-size:15px;letter-spacing:2px;text-transform:uppercase;color:${t.accent};margin:30px 0 10px;
         font-family:"Segoe UI",system-ui,sans-serif;font-weight:600}
  .entry{background:${t.card};border:1px solid ${t.line};border-radius:14px;padding:16px 18px;margin:10px 0}
  .entry h3{font-size:22px;font-weight:normal;color:${t.name}}
  .meta{font-family:"Segoe UI",system-ui,sans-serif;font-size:14px;opacity:.8;margin-top:2px}
  .words{margin-top:8px;font-size:16.5px;font-style:italic;opacity:.92}
  .go{display:inline-block;margin-top:10px;font-family:"Segoe UI",system-ui,sans-serif;font-size:14px;text-decoration:none;
      background:${t.btn};color:${t.btnInk};border-radius:10px;padding:8px 14px}
  .found h3{color:${t.found}}
  .empty{opacity:.75;font-style:italic;margin:8px 0}
  .note{font-family:"Segoe UI",system-ui,sans-serif;font-size:13.5px;opacity:.75;margin-top:34px;border-top:1px solid ${t.line};padding-top:16px}
  .hidden{display:none}
  .print{font:inherit;font-family:"Segoe UI",system-ui,sans-serif;font-size:14px;cursor:pointer;background:none;color:${t.ink};
         border:1px solid ${t.line};border-radius:999px;padding:6px 13px}
  @media print{
    body{background:#fff;color:#000} .top,.search,.go,.print,.note-screen{display:none!important}
    .entry{border:0;border-bottom:1px solid #999;border-radius:0;background:none;page-break-inside:avoid}
    .entry h3,h1,h2.sec{color:#000}
  }
</style></head><body><div class="wrap">${body}</div>
<script>
// the search box: hide every entry that does not match, as you type
(function(){
  var box = document.querySelector('.search'); if (!box) return;
  box.addEventListener('input', function(){
    var q = box.value.trim().toLowerCase();
    Array.prototype.forEach.call(document.querySelectorAll('.entry'), function(e){
      e.classList.toggle('hidden', !!q && e.textContent.toLowerCase().indexOf(q) < 0);
    });
  });
})();
${script || ''}
</script></body></html>`;
}

function lanternCard(l, found) {
  const bits = [l.relation, l.age_now && `about ${l.age_now} now`].filter(Boolean).join(', ');
  const where = [l.last_area && `Last known around ${l.last_area}`, l.lost_year && `lost touch in ${l.lost_year}`]
    .filter(Boolean).join(' · ');
  return `<div class="entry${found ? ' found' : ''}">
  <h3>${found ? 'Found: ' : ''}${esc(l.name)}</h3>
  ${bits ? `<div class="meta">${esc(bits)}</div>` : ''}
  ${where ? `<div class="meta">${esc(where)}</div>` : ''}
  ${found ? (l.found_note ? `<div class="words">&ldquo;${esc(l.found_note)}&rdquo;</div>` : '')
          : (l.note ? `<div class="words">${esc(l.note)}</div>` : '')}
  ${found ? '' : `<a class="go" href="/paper-valley.html?l=${l.id}">🏮 Walk to this lantern</a>`}
</div>`;
}

module.exports = function frontWindows(app, pool, isReady) {
  app.get('/lantern-board', async (req, res) => {
    let looking = [], found = [], hiddenCount = 0;
    if (isReady()) {
      try {
        const { rows } = await pool.query(
          `SELECT id,name,relation,age_now,last_area,lost_year,note,status,found_note,findable
             FROM lanterns ORDER BY created_at DESC`);
        looking = rows.filter((r) => r.status !== 'found' && r.findable);
        found = rows.filter((r) => r.status === 'found' && r.findable);
        hiddenCount = rows.filter((r) => !r.findable).length;
      } catch (e) { console.error(e); }
    }
    const body = `
<div class="top"><a href="/paper-valley.html">🏮 Walk Paper Valley</a><a href="/">🪕 Banjo Spirits</a></div>
<h1>The Lantern Board</h1>
<p class="lede">Every lantern hanging in Paper Valley, written out plainly. Each one is someone a person
is still hoping to find again: a brother, a birth mother, an old friend, someone from the unit.
If you recognise a name, walk to the lantern and say what you know.</p>
<input class="search" type="search" placeholder="Search a name, a town, a year…" aria-label="Search the lanterns">

<h2 class="sec">Still looking</h2>
<div id="looking">
${looking.map((l) => lanternCard(l, false)).join('\n') ||
  (hiddenCount ? '' : '<p class="empty" id="emptyLooking">The trail is empty just now. The first lantern could be yours.</p>')}
</div>
<a class="go" href="/paper-valley.html">🏮 Hang a lantern for someone</a>

${found.length ? `<h2 class="sec">Found</h2>\n${found.map((l) => lanternCard(l, true)).join('\n')}` : ''}

<p class="note">Paper Valley is for people who lost touch, not for open cases. If someone is missing and may be
in danger, contact the police, and see <a href="https://namus.nij.ojp.gov/" rel="nofollow noopener">NamUs</a>,
the national missing persons system. Nobody here will ever ask you for money. Only a town or area is ever shown,
never an address.</p>`;
    // lanterns that did not ask to be found by search engines: added in the browser only
    const script = `
fetch('/api/lanterns').then(function(r){ return r.json(); }).then(function(d){
  var more = (d.lanterns || []).filter(function(l){ return !l.findable && l.status !== 'found'; });
  if (!more.length) return;
  var esc = function(s){ return String(s == null ? '' : s).replace(/[&<>"']/g, function(c){
    return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]; }); };
  var box = document.getElementById('looking'), em = document.getElementById('emptyLooking'); if (em) em.remove();
  box.insertAdjacentHTML('beforeend', more.map(function(l){
    var bits = [l.relation, l.age_now && ('about ' + l.age_now + ' now')].filter(Boolean).join(', ');
    var where = [l.last_area && ('Last known around ' + l.last_area), l.lost_year && ('lost touch in ' + l.lost_year)].filter(Boolean).join(' · ');
    return '<div class="entry"><h3>' + esc(l.name) + '</h3>' + (bits ? '<div class="meta">' + esc(bits) + '</div>' : '') +
      (where ? '<div class="meta">' + esc(where) + '</div>' : '') + (l.note ? '<div class="words">' + esc(l.note) + '</div>' : '') +
      '<a class="go" href="/paper-valley.html?l=' + l.id + '">🏮 Walk to this lantern</a></div>';
  }).join(''));
}).catch(function(){});`;
    res.set('Content-Type', 'text/html; charset=utf-8').send(shell({
      title: 'The Lantern Board — Paper Valley · Banjo Spirits',
      desc: 'Every lantern in Paper Valley, written out plainly: people someone is hoping to find again. Search a name or a town.',
      canonical: '/lantern-board',
      theme: { bg: '#0b0d14', ink: '#efe6d6', accent: '#f2b766', name: '#ffe2b0', found: '#9fe0b0', card: '#151a26',
               line: '#3a3424', btn: 'linear-gradient(180deg,#e0a23c,#a8641a)', btnInk: '#fff' },
      body, script,
    }));
  });

  // /tree/:id and /star/:id - the link somebody sends. Server-rendered so the name and the words
  // show in the message preview, then straight onto that tree or star.
  const oneLink = (kind) => async (req, res) => {
    let row = null;
    if (isReady()) {
      try {
        const { rows } = await pool.query(`SELECT id,name,message FROM ${kind === 'tree' ? 'trees' : 'stars'} WHERE id=$1`,
          [parseInt(req.params.id, 10) || 0]);
        row = rows[0] || null;
      } catch (e) { console.error(e); }
    }
    const target = kind === 'tree' ? `/plant.html?tree=${row ? row.id : ''}` : `/sky.html?star=${row ? row.id : ''}`;
    const title = row ? `${kind === 'tree' ? 'A tree' : 'A star'} for ${row.name || 'someone'} — Banjo Spirits`
                      : (kind === 'tree' ? 'The forest — Banjo Spirits' : 'The sky — Banjo Spirits');
    const desc = row && row.message ? row.message : (kind === 'tree'
      ? 'A tree planted in memory in the Banjo Spirits forest.' : 'A star dedicated in memory in the Banjo Spirits sky.');
    res.set('Content-Type', 'text/html; charset=utf-8').send(`<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8">
<title>${esc(title)}</title>
<meta name="robots" content="noindex">
<meta name="description" content="${esc(desc).slice(0, 300)}">
<meta property="og:type" content="article">
<meta property="og:site_name" content="Banjo Spirits">
<meta property="og:title" content="${esc(title)}">
<meta property="og:description" content="${esc(desc).slice(0, 300)}">
<meta property="og:image" content="https://www.banjospirits.com/tour-poster.jpg">
<meta name="twitter:card" content="summary_large_image">
<meta http-equiv="refresh" content="0;url=${esc(target)}">
</head><body><p>Taking you there… <a href="${esc(target)}">continue</a></p>
<script>location.replace(${JSON.stringify(target)});</script></body></html>`);
  };
  app.get('/tree/:id', oneLink('tree'));
  app.get('/star/:id', oneLink('star'));

  app.get('/book-of-names', async (req, res) => {
    let trees = [], stars = [];
    if (isReady()) {
      try {
        trees = (await pool.query(
          `SELECT id,name,message,created_at FROM trees WHERE coalesce(name,'') <> '' ORDER BY created_at`)).rows;
        stars = (await pool.query(
          `SELECT id,name,message,created_at FROM stars WHERE coalesce(name,'') <> '' ORDER BY created_at`)).rows;
      } catch (e) { console.error(e); }
    }
    const card = (r, kind) => `<div class="entry">
  <h3>${esc(r.name)}</h3>
  ${r.message ? `<div class="words">&ldquo;${esc(r.message)}&rdquo;</div>` : ''}
  <div class="meta">${kind === 'tree' ? 'A tree in the forest' : 'A star in the sky'}${r.created_at ? ', since ' + year(r.created_at) : ''}</div>
  <a class="go" href="/${kind === 'tree' ? 'plant.html?tree=' : 'sky.html?star='}${r.id}">${kind === 'tree' ? '🌲 Visit the tree' : '✨ See the star'}</a>
</div>`;
    const body = `
<div class="top"><a href="/plant.html">🌲 The forest</a><a href="/sky.html">✨ The sky</a><a href="/">🪕 Banjo Spirits</a>
<button class="print" onclick="window.print()">🖨 Print the book</button></div>
<h1>The Book of Names</h1>
<p class="lede">Everyone remembered in the Banjo Spirits forest and sky, written out plainly, so they can
always be found. Each name is a tree someone planted or a star someone dedicated, with the words they left.</p>
<input class="search" type="search" placeholder="Search a name…" aria-label="Search the Book of Names">

<h2 class="sec">Trees in the forest</h2>
${trees.map((r) => card(r, 'tree')).join('\n') || '<p class="empty">No trees planted yet.</p>'}
<a class="go" href="/plant.html">🌱 Plant a tree for someone</a>

<h2 class="sec">Stars in the sky</h2>
${stars.map((r) => card(r, 'star')).join('\n') || '<p class="empty">No stars dedicated yet.</p>'}
<a class="go" href="/sky.html">✨ Dedicate a star</a>

<p class="note note-screen">Whoever planted a tree or dedicated a star can change or remove it at any time
from their own account, and it leaves this book with it.</p>`;
    res.set('Content-Type', 'text/html; charset=utf-8').send(shell({
      title: 'The Book of Names — Banjo Spirits',
      desc: 'Everyone remembered in the Banjo Spirits forest and sky: the trees planted and the stars dedicated in their memory, with the words left for them.',
      canonical: '/book-of-names',
      theme: { bg: '#0c0812', ink: '#efe6ff', accent: '#c9a6ff', name: '#f1e6ff', found: '#c9a6ff', card: '#171024',
               line: '#3d2c58', btn: 'linear-gradient(180deg,#7a3cff,#5322b0)', btnInk: '#fff' },
      body,
    }));
  });
};
module.exports.LIVE = LIVE;
