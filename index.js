// PC Part Price Tracker v3 - Cloudflare Worker (free tier): website + API + scheduled price checks.
// Sources: Best Buy API, eBay Browse API, Serper.dev Google Shopping API (gives Amazon, Newegg, Micro Center, B&H, Walmart...).
// Needs: D1 binding "DB"; secrets ADMIN_KEY + any of BESTBUY_KEY, EBAY_ID/EBAY_SECRET, SERPER_KEY (sources without keys are skipped).
// Cron triggers: "0 */6 * * *" (Best Buy), "20 */6 * * *" (eBay), "40 4 * * *" (Google Shopping, once a day).

const CATS = { GPU: 'graphics card', CPU: 'processor', Motherboard: 'motherboard', RAM: 'desktop memory', SSD: 'internal ssd', HDD: 'internal hard drive', PSU: 'power supply', Case: 'pc case', Cooler: 'cpu cooler', Monitor: 'gaming monitor' };
const SHOP_Q = { GPU: 'rtx radeon graphics card', CPU: 'ryzen intel core desktop processor', Motherboard: 'am5 lga1700 atx motherboard', RAM: 'ddr5 desktop memory kit', SSD: 'nvme internal ssd', HDD: 'internal hard drive 3.5 inch', PSU: 'atx power supply 80 plus', Case: 'atx pc computer case', Cooler: 'cpu air cooler aio', Monitor: 'gaming monitor 27 inch' };
const MIN = { GPU: 60, CPU: 40, Motherboard: 50, RAM: 20, SSD: 15, HDD: 25, PSU: 25, Case: 25, Cooler: 10, Monitor: 60 };
const JUNK = /\b(bracket|cable|adapter|sticker|backplate|riser|holder|thermal paste|screws?|dust|for parts|broken|refurb\w*|renewed|used|open box|laptop|notebook|prebuilt|gaming pc|desktop computer|lot of|poster|keychain|toy|phone|iphone|galaxy)\b/i;
const STORES = [['Amazon', /amazon/i], ['Newegg', /newegg/i], ['Micro Center', /micro ?center/i], ['B&H', /b&h|b&amp;h/i], ['Walmart', /walmart/i], ['Best Buy', /best ?buy/i], ['Target', /target/i], ['Costco', /costco/i], ['Adorama', /adorama/i], ['Staples', /staples/i], ['Office Depot', /office ?depot/i], ['Antonline', /antonline/i], ['eBay', /ebay/i]];

let ready = false;
async function init(env) {
  if (ready) return;
  await env.DB.batch([
    env.DB.prepare('CREATE TABLE IF NOT EXISTS items(id TEXT PRIMARY KEY,store TEXT,cat TEXT,name TEXT,price REAL,reg REAL,url TEXT,img TEXT,ts INTEGER)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS hist(id TEXT,price REAL,ts INTEGER)'),
    env.DB.prepare('CREATE INDEX IF NOT EXISTS hist_id ON hist(id,ts)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS meta(k TEXT PRIMARY KEY,v TEXT)'),
    env.DB.prepare('CREATE TABLE IF NOT EXISTS snap(day TEXT,cat TEXT,store TEXT,mean REAL,n INTEGER,PRIMARY KEY(day,cat,store))')
  ]);
  ready = true;
}

// Remove junk listings, too-cheap listings, and statistical outliers (per source and category).
function keep(rows, cat) {
  let a = rows.filter(r => r.price >= (MIN[cat] || 5) && !JUNK.test(r.name));
  if (a.length >= 8) {
    const p = a.map(r => r.price).sort((x, y) => x - y);
    const q1 = p[p.length >> 2], q3 = p[(p.length * 3) >> 2], i = q3 - q1;
    a = a.filter(r => r.price >= q1 - 1.5 * i && r.price <= q3 + 3 * i);
  }
  return a;
}

async function bad(r) { return new Error('HTTP ' + r.status + ' ' + (await r.text()).slice(0, 150)); }

async function save(env, rows, cat) {
  rows = keep(rows, cat);
  const now = Date.now(), st = [];
  for (const x of rows) {
    st.push(env.DB.prepare('INSERT INTO items(id,store,cat,name,price,reg,url,img,ts) VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET price=excluded.price,reg=excluded.reg,name=excluded.name,url=excluded.url,img=excluded.img,ts=excluded.ts')
      .bind(x.id, x.store, cat, x.name, x.price, x.reg || x.price, x.url, x.img || '', now));
    st.push(env.DB.prepare('INSERT INTO hist(id,price,ts) VALUES(?,?,?)').bind(x.id, x.price, now));
  }
  for (let i = 0; i < st.length; i += 100) await env.DB.batch(st.slice(i, i + 100));
  return rows.length;
}

async function bestbuy(env, term) {
  const f = '(' + term.split(' ').map(w => 'search=' + w).join('&') + ')';
  const r = await fetch('https://api.bestbuy.com/v1/products' + f + '?apiKey=' + env.BESTBUY_KEY + '&format=json&show=sku,name,salePrice,regularPrice,url,image&pageSize=60&sort=bestSellingRank.asc');
  if (!r.ok) throw await bad(r);
  return ((await r.json()).products || []).filter(x => x.salePrice != null).map(x => ({ id: 'bb:' + x.sku, store: 'Best Buy', name: x.name, price: x.salePrice, reg: x.regularPrice, url: x.url, img: x.image }));
}

async function ebayToken(env) {
  const r = await fetch('https://api.ebay.com/identity/v1/oauth2/token', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Basic ' + btoa(env.EBAY_ID + ':' + env.EBAY_SECRET) }, body: 'grant_type=client_credentials&scope=' + encodeURIComponent('https://api.ebay.com/oauth/api_scope') });
  if (!r.ok) throw await bad(r);
  return (await r.json()).access_token;
}
async function ebay(token, term) {
  const r = await fetch('https://api.ebay.com/buy/browse/v1/item_summary/search?q=' + encodeURIComponent(term) + '&category_ids=175673&limit=50&filter=' + encodeURIComponent('conditionIds:{1000},buyingOptions:{FIXED_PRICE}'), { headers: { Authorization: 'Bearer ' + token, 'X-EBAY-C-MARKETPLACE-ID': 'EBAY_US' } });
  if (!r.ok) throw await bad(r);
  return ((await r.json()).itemSummaries || []).filter(x => x.price && x.price.currency === 'USD').map(x => ({ id: 'eb:' + x.itemId, store: 'eBay', name: x.title, price: parseFloat(x.price.value), url: x.itemWebUrl, img: x.image && x.image.imageUrl }));
}

async function shopping(env, term) {
  const r = await fetch('https://google.serper.dev/shopping', { method: 'POST', headers: { 'X-API-KEY': env.SERPER_KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ q: term, gl: 'us', num: 40 }) });
  if (!r.ok) throw await bad(r);
  const out = [];
  for (const x of (await r.json()).shopping || []) {
    const s = STORES.find(s => s[1].test(x.source || ''));
    const price = parseFloat(String(x.price || '').replace(/[^0-9.]/g, ''));
    if (!s || !price || !x.title) continue;
    out.push({ id: 'sp:' + s[0] + ':' + x.title.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 80), store: s[0], name: x.title, price, url: x.link, img: x.imageUrl });
  }
  return out;
}

async function snapshot(env) {
  const day = new Date().toISOString().slice(0, 10), since = Date.now() - 3 * 864e5;
  await env.DB.batch([
    env.DB.prepare('INSERT OR REPLACE INTO snap(day,cat,store,mean,n) SELECT ?,cat,store,AVG(price),COUNT(*) FROM items WHERE ts>? GROUP BY cat,store').bind(day, since),
    env.DB.prepare("INSERT OR REPLACE INTO snap(day,cat,store,mean,n) SELECT ?,cat,'ALL',AVG(price),COUNT(*) FROM items WHERE ts>? GROUP BY cat").bind(day, since)
  ]);
}

async function run(env, src) {
  await init(env);
  const all = !src, log = [];
  await env.DB.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('started',?)").bind(String(Date.now())).run();
  const go = async (tag, c, fn) => {
    try { const rows = await fn(); const n = await save(env, rows, c); log.push(tag + ' ' + c + ': ' + rows.length + ' found, ' + n + ' kept'); }
    catch (e) { log.push(tag + ' ' + c + ': ERROR ' + e.message); }
  };
  if (all || src === 'bb') {
    if (!env.BESTBUY_KEY) log.push('bb: BESTBUY_KEY secret is missing');
    else for (const [c, t] of Object.entries(CATS)) await go('bb', c, () => bestbuy(env, t));
  }
  if (all || src === 'eb') {
    if (!env.EBAY_ID || !env.EBAY_SECRET) log.push('eb: EBAY_ID or EBAY_SECRET secret is missing');
    else {
      let tk = null;
      try { tk = await ebayToken(env); } catch (e) { log.push('eb: token ERROR ' + e.message); }
      if (tk) for (const [c, t] of Object.entries(CATS)) await go('eb', c, () => ebay(tk, t));
    }
  }
  if (all || src === 'sp') {
    if (!env.SERPER_KEY) log.push('sp: SERPER_KEY secret is missing');
    else for (const [c, t] of Object.entries(SHOP_Q)) await go('sp', c, () => shopping(env, t));
  }
  try { await snapshot(env); } catch (e) { log.push('snapshot ERROR ' + e.message); }
  await env.DB.prepare("INSERT OR REPLACE INTO meta(k,v) VALUES('last',?)").bind(JSON.stringify({ t: Date.now(), log: log.map(x => x.replace(/\s+/g, ' ').slice(0, 200)) })).run();
  return log;
}

async function bootstrap(env) {
  const r = await env.DB.prepare("SELECT v FROM meta WHERE k='started'").first();
  if (r && Date.now() - Number(r.v) < 10 * 60 * 1000) return;
  await run(env, null);
}

const json = (o) => new Response(JSON.stringify(o), { headers: { 'content-type': 'application/json', 'cache-control': 'public,max-age=60' } });
const RECENT = () => Date.now() - 3 * 864e5;

export default {
  async fetch(req, env, ctx) {
    const u = new URL(req.url), sp = u.searchParams;
    await init(env);
    if (u.pathname === '/api/items') {
      const w = ['ts>?'], b = [RECENT()];
      if (sp.get('cat') && sp.get('cat') !== 'All') { w.push('cat=?'); b.push(sp.get('cat')); }
      if (sp.get('store') && sp.get('store') !== 'All') { w.push('store=?'); b.push(sp.get('store')); }
      if (sp.get('q')) { w.push('name LIKE ?'); b.push('%' + sp.get('q') + '%'); }
      const order = { low: 'price ASC', high: 'price DESC', drop: '(CASE WHEN prev>0 THEN price/prev ELSE 1 END) ASC' }[sp.get('sort')] || 'price ASC';
      const r = await env.DB.prepare('SELECT * FROM (SELECT p.*,(SELECT price FROM hist h WHERE h.id=p.id AND h.price<>p.price ORDER BY ts DESC LIMIT 1) AS prev FROM items p WHERE ' + w.join(' AND ') + ') ORDER BY ' + order + ' LIMIT 120').bind(...b).all();
      return json(r.results);
    }
    if (u.pathname === '/api/stats') {
      const [a, s] = await env.DB.batch([
        env.DB.prepare('SELECT cat,AVG(price) mean,COUNT(*) n FROM items WHERE ts>? GROUP BY cat').bind(RECENT()),
        env.DB.prepare('SELECT cat,store,AVG(price) mean,COUNT(*) n FROM items WHERE ts>? GROUP BY cat,store').bind(RECENT())
      ]);
      const o = {};
      a.results.forEach(x => o[x.cat] = { mean: x.mean, n: x.n, stores: {}, storeAvg: 0 });
      s.results.forEach(x => { if (o[x.cat]) o[x.cat].stores[x.store] = { mean: x.mean, n: x.n }; });
      if (!Object.keys(o).length) ctx.waitUntil(bootstrap(env));
      for (const c in o) { const v = Object.values(o[c].stores); o[c].storeAvg = v.reduce((t, y) => t + y.mean, 0) / (v.length || 1); }
      return json(o);
    }
    if (u.pathname === '/api/status') {
      const l = await env.DB.prepare("SELECT v FROM meta WHERE k='last'").first();
      return new Response(JSON.stringify({ keys: { bb: !!env.BESTBUY_KEY, eb: !!(env.EBAY_ID && env.EBAY_SECRET), sp: !!env.SERPER_KEY }, last: l ? JSON.parse(l.v) : null }), { headers: { 'content-type': 'application/json' } });
    }
    if (u.pathname === '/api/trend') return json((await env.DB.prepare("SELECT day,mean FROM snap WHERE cat=? AND store='ALL' ORDER BY day DESC LIMIT 90").bind(sp.get('cat') || '').all()).results.reverse());
    if (u.pathname === '/api/history') return json((await env.DB.prepare('SELECT price,ts FROM hist WHERE id=? ORDER BY ts').bind(sp.get('id') || '').all()).results);
    if (u.pathname === '/api/refresh') {
      if (!env.ADMIN_KEY) return new Response('ADMIN_KEY secret is not set on this Worker', { status: 403 });
      if ((sp.get('k') || '').trim() !== String(env.ADMIN_KEY).trim()) return new Response('key does not match ADMIN_KEY', { status: 403 });
      if (sp.get('wait')) return new Response((await run(env, sp.get('src'))).join('\n'), { headers: { 'content-type': 'text/plain' } });
      ctx.waitUntil(run(env, sp.get('src')));
      return new Response('refresh started: ' + (sp.get('src') || 'all'));
    }
    return new Response(PAGE, { headers: { 'content-type': 'text/html;charset=utf-8' } });
  },
  async scheduled(e, env, ctx) {
    const src = { '0 */6 * * *': 'bb', '20 */6 * * *': 'eb', '40 4 * * *': 'sp' }[e.cron];
    ctx.waitUntil(run(env, src));
  }
};

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>PC Part Market Tracker</title>
<style>
:root{color-scheme:dark;--bg:#0b0e13;--c:#151a22;--c2:#1c2230;--t:#e8ecf2;--m:#8b95a5;--g:#3ddc84;--r:#ff6b6b;--a:#7c5cff}
*{box-sizing:border-box}body{margin:0;font:15px system-ui,sans-serif;background:var(--bg);color:var(--t);padding:14px;max-width:1150px;margin-inline:auto}
h1{font-size:22px;margin:4px 0}.sub{color:var(--m);font-size:13px;margin-bottom:10px}
.tabs{display:flex;gap:6px;overflow-x:auto;padding-bottom:6px}
.tabs button,select,input{background:var(--c);color:var(--t);border:1px solid #2a3140;border-radius:8px;padding:8px 12px;font:inherit}
.tabs button{white-space:nowrap;cursor:pointer}.tabs button.on{background:var(--a);border-color:var(--a)}
.bar{display:flex;gap:8px;margin:10px 0;flex-wrap:wrap}.bar input{flex:1;min-width:140px}
.grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:10px}
.ovc{background:var(--c);border-radius:12px;padding:12px;cursor:pointer}
.panel{background:var(--c);border-radius:12px;padding:12px;margin-bottom:12px}
table{width:100%;border-collapse:collapse;margin-top:8px}td{padding:6px 4px;border-top:1px solid #232b3a}
.card{background:var(--c);border-radius:12px;padding:10px;cursor:pointer;display:flex;flex-direction:column;gap:6px}
.card img{width:100%;height:120px;object-fit:contain;background:#fff1;border-radius:8px}
.n{font-size:13px;color:var(--m);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.st{font-size:11px;color:var(--a);font-weight:700;text-transform:uppercase}.m{color:var(--m);font-size:13px}
.p{font-size:20px;font-weight:700}.reg{color:var(--m);text-decoration:line-through;font-size:13px;margin-left:6px}
.dn{color:var(--g);font-size:13px}.up{color:var(--r);font-size:13px}
#md{position:fixed;inset:0;background:#000b;display:none;align-items:center;justify-content:center;padding:14px}
#md>div{background:var(--c2);border-radius:14px;padding:14px;max-width:520px;width:100%}
svg{width:100%;height:120px}a{color:var(--a)}.f{color:var(--m);font-size:12px;margin:16px 0}
</style></head><body>
<h1>PC Part Market Tracker</h1>
<div class="sub">Live averages and prices across stores. Junk listings and extreme outliers are filtered out.</div>
<div class="tabs" id="tabs"></div>
<div id="ov"></div>
<div class="bar"><input id="q" placeholder="Search parts..."><select id="stsel"></select><select id="s"><option value="drop">Biggest drops</option><option value="low">Price: low</option><option value="high">Price: high</option></select></div>
<div class="grid" id="g"></div>
<div id="md"><div id="mb"></div></div>
<p class="f">Sources: Best Buy, eBay and Google Shopping listings from Amazon, Newegg, Micro Center, B&amp;H, Walmart and more. Averages cover the last 3 days of cleaned US listings, so they are item-weighted market averages, not exact same-product comparisons.</p>
<script>
var cats=['All','GPU','CPU','Motherboard','RAM','SSD','HDD','PSU','Case','Cooler','Monitor'],stores=['All','Amazon','Newegg','Micro Center','B&H','Walmart','Best Buy','Target','Costco','Adorama','Staples','Office Depot','Antonline','eBay'];
var cat='All',stats={},t,tabs=document.getElementById('tabs'),g=document.getElementById('g'),q=document.getElementById('q'),s=document.getElementById('s'),sel=document.getElementById('stsel'),ov=document.getElementById('ov'),md=document.getElementById('md'),mb=document.getElementById('mb');
function esc(x){var d=document.createElement('div');d.textContent=x==null?'':x;return d.innerHTML.replace(/"/g,'&quot;')}
function safe(u){return /^https?:\\/\\//.test(u||'')?esc(u):'#'}
function money(x){return '$'+Number(x).toFixed(2)}
function spark(a){if(a.length<2)return '<p class="m">The trend appears after a couple of days of data.</p>';var lo=Math.min.apply(0,a),hi=Math.max.apply(0,a),r=hi-lo||1;return '<svg viewBox="0 0 300 130" preserveAspectRatio="none"><polyline fill="none" stroke="#7c5cff" stroke-width="2" points="'+a.map(function(v,i){return (i/(a.length-1)*300)+','+(120-(v-lo)/r*100)}).join(' ')+'"/></svg><p class="m">Low '+money(lo)+' &middot; High '+money(hi)+'</p>'}
stores.forEach(function(x){var o=document.createElement('option');o.textContent=x;sel.appendChild(o)});
function drawTabs(){tabs.innerHTML='';cats.forEach(function(c){var b=document.createElement('button');b.textContent=c;if(c===cat)b.className='on';b.onclick=function(){cat=c;drawTabs();drawOv();load()};tabs.appendChild(b)})}
function drawOv(){ov.innerHTML='';
 if(cat==='All'){var h='<div class="grid" style="margin-bottom:12px">';cats.slice(1).forEach(function(c){var d=stats[c];if(d)h+='<div class="ovc" data-c="'+c+'"><div class="st">'+c+'</div><div class="p">'+money(d.mean)+'</div><div class="m">average &middot; '+d.n+' listings</div></div>'});ov.innerHTML=h+'</div>';
  Array.prototype.forEach.call(ov.querySelectorAll('.ovc'),function(e){e.onclick=function(){cat=e.getAttribute('data-c');drawTabs();drawOv();load()}});return}
 var d=stats[cat];if(!d){ov.innerHTML='<div class="panel m">No data for '+cat+' yet.</div>';return}
 var ks=Object.keys(d.stores).sort(function(a,b){return d.stores[a].mean-d.stores[b].mean});
 var h='<div class="panel"><b>'+cat+' market average: '+money(d.mean)+'</b> <span class="m">(average of store averages: '+money(d.storeAvg)+')</span><table>';
 ks.forEach(function(k){var v=d.stores[k],df=(v.mean-d.mean)/d.mean*100;h+='<tr><td>'+esc(k)+'</td><td>'+money(v.mean)+'</td><td class="m">'+v.n+' items</td><td class="'+(df<0?'dn':'up')+'">'+(df<0?'&#9660;':'&#9650;')+' '+Math.abs(df).toFixed(1)+'% vs market</td></tr>'});
 ov.innerHTML=h+'</table><div id="tr"></div></div>';
 fetch('/api/trend?cat='+cat).then(function(r){return r.json()}).then(function(a){document.getElementById('tr').innerHTML=spark(a.map(function(x){return x.mean}))})}
function status(){fetch('/api/status').then(function(r){return r.json()}).then(function(d){var k=d.keys,h='<div class="panel" style="grid-column:1/-1"><b>No prices yet.</b> A first price check starts by itself when this page is empty.<table>';[['Best Buy','bb'],['eBay','eb'],['Google Shopping (Amazon, Newegg, Micro Center...)','sp']].forEach(function(x){h+='<tr><td>'+x[0]+'</td><td class="'+(k[x[1]]?'dn':'up')+'">'+(k[x[1]]?'key found':'key missing')+'</td></tr>'});h+='</table>';if(d.last){h+='<p class="m">Last check: '+esc(new Date(d.last.t).toLocaleString())+'</p><pre style="white-space:pre-wrap;font-size:12px;color:#8b95a5">'+esc(d.last.log.slice(0,10).join('\\n'))+'</pre>'}else h+='<p class="m">The first check is starting. Reload in a minute.</p>';g.innerHTML=h+'</div>'}).catch(function(){})}
function load(){fetch('/api/items?cat='+cat+'&store='+encodeURIComponent(sel.value)+'&sort='+s.value+'&q='+encodeURIComponent(q.value)).then(function(r){return r.json()}).then(function(a){
 g.innerHTML='';if(!a.length)status();
 a.forEach(function(p){var c=document.createElement('div');c.className='card';var d='';
  if(p.prev&&p.prev!==p.price){var pc=Math.abs((p.price-p.prev)/p.prev*100).toFixed(1);d=p.price<p.prev?'<span class="dn">&#9660; '+pc+'%</span>':'<span class="up">&#9650; '+pc+'%</span>'}
  c.innerHTML='<img loading="lazy" src="'+safe(p.img)+'" alt=""><div class="st">'+esc(p.store)+' &middot; '+esc(p.cat)+'</div><div class="n">'+esc(p.name)+'</div><div><span class="p">'+money(p.price)+'</span>'+(p.reg>p.price?'<span class="reg">'+money(p.reg)+'</span>':'')+' '+d+'</div>';
  c.onclick=function(){show(p)};g.appendChild(c)})})}
function show(p){md.style.display='flex';mb.innerHTML='<b>'+esc(p.name)+'</b><p class="m">Loading...</p>';
 fetch('/api/history?id='+encodeURIComponent(p.id)).then(function(r){return r.json()}).then(function(h){mb.innerHTML='<b>'+esc(p.name)+'</b><p class="m">'+esc(p.store)+' &middot; now '+money(p.price)+'</p>'+spark(h.map(function(x){return x.price}))+'<a href="'+safe(p.url)+'" target="_blank" rel="noopener">View at '+esc(p.store)+'</a>'})}
md.onclick=function(e){if(e.target===md)md.style.display='none'};
q.oninput=function(){clearTimeout(t);t=setTimeout(load,300)};s.onchange=load;sel.onchange=load;
drawTabs();fetch('/api/stats').then(function(r){return r.json()}).then(function(d){stats=d;drawOv()});load();
</script></body></html>`;
