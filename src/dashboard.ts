// GTM Engine control room — local-only, read-only observability dashboard.
//
// `npm run dash` → a tiny http server bound to 127.0.0.1 (never public) that reads run_metrics via the
// service-role key in .env and serves a single page: KPI cards + token/qualified trend charts. It changes
// nothing; there are no controls.
//
// GET /              → the dashboard page (Chart.js from CDN, fetched by the browser)
// GET /api/metrics   → { data: buildDashboardData(rows) }

import 'dotenv/config';
import { createServer } from 'node:http';
import { getRunMetrics } from './integrations/supabase';
import { buildDashboardData } from './dashboard-data';

const PORT = Number(process.env.GTM_DASH_PORT ?? 4317);
const HOST = '127.0.0.1';

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>GTM Engine control room</title>
<script src="https://cdnjs.cloudflare.com/ajax/libs/Chart.js/4.4.1/chart.umd.js"></script>
<style>
  :root { --bg:#faf9f5; --card:#ffffff; --line:#e7e5dd; --ink:#1a1a18; --muted:#73726c; --accent:#2a78d6; }
  @media (prefers-color-scheme: dark) { :root { --bg:#1a1a19; --card:#242422; --line:#34332f; --ink:#f3f2ee; --muted:#9a988f; --accent:#3987e5; } }
  * { box-sizing: border-box; }
  body { margin:0; background:var(--bg); color:var(--ink); font:15px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif; }
  .wrap { max-width:980px; margin:0 auto; padding:28px 20px 60px; }
  h1 { font-size:20px; font-weight:600; margin:0; }
  .sub { color:var(--muted); font-size:13px; margin-top:2px; }
  .head { display:flex; justify-content:space-between; align-items:flex-start; gap:16px; flex-wrap:wrap; }
  .pill { font-size:12px; color:var(--muted); border:1px solid var(--line); border-radius:8px; padding:4px 10px; }
  .kpis { display:grid; grid-template-columns:repeat(auto-fit,minmax(120px,1fr)); gap:12px; margin:22px 0; }
  .kpi { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:14px 16px; }
  .kpi .l { font-size:12px; color:var(--muted); }
  .kpi .v { font-size:24px; font-weight:600; margin-top:4px; }
  .grid { display:grid; grid-template-columns:1fr 1fr; gap:18px; }
  @media (max-width:720px){ .grid { grid-template-columns:1fr; } }
  .card { background:var(--card); border:1px solid var(--line); border-radius:12px; padding:16px; }
  .card h2 { font-size:14px; font-weight:600; margin:0 0 10px; }
  .chartbox { position:relative; height:200px; }
  .empty { background:var(--card); border:1px dashed var(--line); border-radius:12px; padding:40px 20px; text-align:center; color:var(--muted); }
  .winrow { display:flex; align-items:center; gap:10px; margin:0 0 22px; font-size:13px; color:var(--muted); flex-wrap:wrap; }
  .winrow input { width:130px; padding:6px 8px; border:1px solid var(--line); border-radius:8px; background:var(--bg); color:var(--ink); }
  a.refresh { font-size:13px; color:var(--accent); cursor:pointer; text-decoration:none; }
</style>
</head>
<body>
<div class="wrap">
  <div class="head">
    <div>
      <h1>GTM Engine control room</h1>
      <div class="sub" id="sub">loading…</div>
    </div>
    <div style="display:flex;gap:10px;align-items:center">
      <span class="pill" id="runcount">—</span>
      <a class="refresh" id="refresh">refresh</a>
    </div>
  </div>

  <div class="winrow">
    <label for="win">5-hour window size (tokens, for %):</label>
    <input id="win" type="number" placeholder="e.g. 15000000" />
    <span id="winpct"></span>
  </div>

  <div id="empty" class="empty" style="display:none">
    No runs logged yet. The next pipeline run (nightly or a manual trigger) writes the first row, then this fills in.
  </div>

  <div id="dash" style="display:none">
    <div class="kpis" id="kpis"></div>
    <div class="grid">
      <div class="card"><h2>Tokens per run</h2><div class="chartbox"><canvas id="cTokens"></canvas></div></div>
      <div class="card"><h2>Qualified by tier</h2><div class="chartbox"><canvas id="cQual"></canvas></div></div>
      <div class="card" style="grid-column:1 / -1"><h2>Latest run — tokens by phase</h2><div class="chartbox"><canvas id="cPhase"></canvas></div></div>
    </div>
  </div>
</div>

<script>
  var charts = {};
  function fmt(n){ n = Number(n)||0; if (n >= 1e6) return (n/1e6).toFixed(1)+'M'; if (n >= 1e3) return (n/1e3).toFixed(0)+'k'; return String(n); }
  function dur(s){ s = Number(s)||0; var m = Math.floor(s/60); return m+'m '+(s%60)+'s'; }
  function kpi(label, value){ return '<div class="kpi"><div class="l">'+label+'</div><div class="v">'+value+'</div></div>'; }
  function destroy(){ Object.keys(charts).forEach(function(k){ if (charts[k]) charts[k].destroy(); }); charts = {}; }

  function winPct(latestTotal){
    var cap = Number(localStorage.getItem('gtm_window_tokens')||0);
    if (!cap || !latestTotal) return '—';
    return Math.round(latestTotal/cap*100)+'%';
  }

  function render(d){
    document.getElementById('runcount').textContent = d.runCount + ' run' + (d.runCount===1?'':'s');
    if (!d.latest){
      document.getElementById('empty').style.display = 'block';
      document.getElementById('dash').style.display = 'none';
      document.getElementById('sub').textContent = 'no data yet';
      return;
    }
    document.getElementById('empty').style.display = 'none';
    document.getElementById('dash').style.display = 'block';
    var L = d.latest;
    document.getElementById('sub').textContent = 'latest: ' + L.startedAt.slice(0,16).replace('T',' ') + ' UTC · ' + L.triggerSource + ' · phase ' + L.phase;
    document.getElementById('winpct').textContent = 'latest run = ' + winPct(L.tokensTotal) + ' of window';

    document.getElementById('kpis').innerHTML =
      kpi('tokens (latest)', fmt(L.tokensTotal)) +
      kpi('% of window', winPct(L.tokensTotal)) +
      kpi('agent calls', L.agentCalls) +
      kpi('qualified', L.qualifiedTotal) +
      kpi('apollo credits', L.apolloCredits) +
      kpi('duration', dur(L.durationS)) +
      kpi('gaps', L.gapsCount);

    destroy();
    var s = d.series;
    var axis = { grid:{ color:'rgba(127,127,127,0.15)' }, ticks:{ color:'#999' } };
    charts.t = new Chart(document.getElementById('cTokens'), {
      type:'bar',
      data:{ labels:s.labels, datasets:[{ data:s.tokensTotal, backgroundColor:'#2a78d6', borderRadius:4 }] },
      options:{ responsive:true, maintainAspectRatio:false, plugins:{ legend:{ display:false }, tooltip:{ callbacks:{ label:function(c){ return fmt(c.parsed.y)+' tokens'; } } } },
        scales:{ y:Object.assign({ ticks:{ color:'#999', callback:function(v){ return fmt(v); } } }, { grid:axis.grid }), x:{ grid:{ display:false }, ticks:{ color:'#999' } } } }
    });
    var tierColors = { A:'#2a78d6', B:'#1baf7a', C:'#eda100', D:'#4a3aa7' };
    charts.q = new Chart(document.getElementById('cQual'), {
      type:'bar',
      data:{ labels:s.labels, datasets:['A','B','C','D'].map(function(t){ return { label:'Tier '+t, data:s.qualifiedByTier[t], backgroundColor:tierColors[t], stack:'q' }; }) },
      options:{ responsive:true, maintainAspectRatio:false, plugins:{ legend:{ position:'bottom', labels:{ color:'#999', boxWidth:10 } } },
        scales:{ y:{ stacked:true, grid:axis.grid, ticks:{ color:'#999' } }, x:{ stacked:true, grid:{ display:false }, ticks:{ color:'#999' } } } }
    });
    charts.p = new Chart(document.getElementById('cPhase'), {
      type:'bar',
      data:{ labels:s.latestTokensByPhase.map(function(p){ return p.phase; }), datasets:[{ data:s.latestTokensByPhase.map(function(p){ return p.tokens; }), backgroundColor:'#378add', borderRadius:4 }] },
      options:{ indexAxis:'y', responsive:true, maintainAspectRatio:false, plugins:{ legend:{ display:false }, tooltip:{ callbacks:{ label:function(c){ return fmt(c.parsed.x)+' tokens'; } } } },
        scales:{ x:{ grid:axis.grid, ticks:{ color:'#999', callback:function(v){ return fmt(v); } } }, y:{ grid:{ display:false }, ticks:{ color:'#999' } } } }
    });
  }

  function load(){
    fetch('/api/metrics').then(function(r){ return r.json(); }).then(function(p){
      if (p.error){ document.getElementById('sub').textContent = 'error: ' + p.error; return; }
      render(p.data);
    }).catch(function(e){ document.getElementById('sub').textContent = 'error: ' + e; });
  }

  var winEl = document.getElementById('win');
  winEl.value = localStorage.getItem('gtm_window_tokens') || '';
  winEl.addEventListener('change', function(){ localStorage.setItem('gtm_window_tokens', winEl.value || ''); load(); });
  document.getElementById('refresh').addEventListener('click', load);
  load();
</script>
</body>
</html>`;

const server = createServer(async (req, res) => {
  // Only answer requests addressed to this loopback host, so a web page cannot reach the metrics through a
  // DNS name that points at 127.0.0.1 (DNS rebinding).
  const host = String(req.headers.host ?? '').toLowerCase();
  if (host !== `${HOST}:${PORT}` && host !== `localhost:${PORT}`) {
    res.writeHead(403, { 'content-type': 'text/plain' });
    res.end('forbidden');
    return;
  }
  const url = (req.url ?? '').split('?')[0];
  if (req.method === 'GET' && (url === '/' || url === '/index.html')) {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(PAGE);
    return;
  }
  if (req.method === 'GET' && url === '/api/metrics') {
    try {
      const rows = await getRunMetrics(60);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: buildDashboardData(rows) }));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }));
    }
    return;
  }
  res.writeHead(404, { 'content-type': 'text/plain' });
  res.end('not found');
});

server.listen(PORT, HOST, () => {
  process.stderr.write(
    `\n  GTM Engine control room → http://${HOST}:${PORT}\n` +
      `  local-only · reads run_metrics via the service-role key in .env · Ctrl-C to stop\n\n`,
  );
});
