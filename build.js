#!/usr/bin/env node
'use strict';

/*
 * True Ratings: a Stremio add-on that shows IMDb and Rotten Tomatoes scores.
 * Static build for GitHub Pages. Zero dependencies. Node 18+.
 *
 *   IMDb   : IMDb's own official daily datasets (datasets.imdbws.com), so the
 *            numbers match imdb.com. Movies and individual TV episodes.
 *   RT     : Critics (Tomatometer) and Audience (Popcornmeter) read straight from
 *            each title's rottentomatoes.com page. IMDb ids are matched to RT pages
 *            through Wikidata, with an RT search fallback for anything Wikidata lacks.
 *            Scores are re-checked on a schedule: new titles daily, recent ones weekly,
 *            older ones every ~6 weeks. Results are kept in ./cache between runs.
 *
 * Output: ./site, one small JSON file per title / episode that Stremio asks for.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const { Readable } = require('stream');

// ---------- config ----------
const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const IMDB_BASE = env('IMDB_BASE', 'https://datasets.imdbws.com');
const WIKIDATA_URL = env('WIKIDATA_URL', 'https://query.wikidata.org/sparql');
const RT_BASE = env('RT_BASE', 'https://www.rottentomatoes.com');
const OUT_DIR = env('OUT_DIR', path.join(__dirname, 'site'));
const CACHE_DIR = env('CACHE_DIR', path.join(__dirname, 'cache'));
const TITLE_MIN_VOTES = Number(env('TITLE_MIN_VOTES', 100));      // movies get a file if they have this many IMDb votes
const SERIES_MIN_VOTES = Number(env('SERIES_MIN_VOTES', 1000));   // shows need this many votes for episode files
const MAX_EPISODE_FILES = Number(env('MAX_EPISODE_FILES', 300000)); // keeps the site under GitHub Pages' size limit
const RT_MINUTES = Number(env('RT_MINUTES', 45));                  // time budget per run for Rotten Tomatoes checks
const RT_CONCURRENCY = Number(env('RT_CONCURRENCY', 3));
const RT_SEARCH_MIN_VOTES = Number(env('RT_SEARCH_MIN_VOTES', 1500));
const WIKIDATA_EVERY_DAYS = 3;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const DAY = 86400e3;
const NOW = Date.now();
const THIS_YEAR = new Date().getUTCFullYear();

const MOVIE_TYPES = new Set(['movie', 'tvMovie', 'tvSpecial', 'video']);
const SERIES_TYPES = new Set(['tvSeries', 'tvMiniSeries']);
const SKIP_SERIES_GENRES = /Talk-Show|News|Game-Show/; // thousands of near-identical daily episodes

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/&amp;|&/g, ' and ').replace(/^(the|a|an) /, '').replace(/[^a-z0-9]+/g, ' ').trim();
const decodeHtml = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'")
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').trim();

// ---------- IMDb datasets ----------
async function eachTsvRow(file, onRow) {
  const url = `${IMDB_BASE}/${file}`;
  log('downloading', url);
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
  const rl = readline.createInterface({ input: Readable.fromWeb(res.body).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  let header = true, n = 0;
  for await (const line of rl) {
    if (header) { header = false; continue; }
    onRow(line.split('\t'));
    n++;
  }
  log(`${file}: ${n.toLocaleString()} rows`);
}

async function loadImdb() {
  const ratings = new Map(); // tconst -> [rating, votes]
  await eachTsvRow('title.ratings.tsv.gz', (c) => ratings.set(c[0], [c[1], Number(c[2])]));

  const episodes = new Map(); // parent -> [[tconst, season, episode]]
  await eachTsvRow('title.episode.tsv.gz', (c) => {
    if (c[2] === '\\N' || c[3] === '\\N' || !ratings.has(c[0])) return;
    if (!episodes.has(c[1])) episodes.set(c[1], []);
    episodes.get(c[1]).push([c[0], Number(c[2]), Number(c[3])]);
  });

  const titles = new Map(); // tconst -> {type, name, year, genres}
  await eachTsvRow('title.basics.tsv.gz', (c) => {
    const type = c[1];
    if (!MOVIE_TYPES.has(type) && !SERIES_TYPES.has(type)) return;
    const r = ratings.get(c[0]);
    if (!r) return;
    if (MOVIE_TYPES.has(type) && r[1] < TITLE_MIN_VOTES) return;
    if (SERIES_TYPES.has(type) && r[1] < SERIES_MIN_VOTES) return;
    titles.set(c[0], { type, name: c[2], year: c[5] === '\\N' ? null : Number(c[5]), genres: c[8] });
  });
  return { ratings, episodes, titles };
}

// ---------- Wikidata: IMDb id -> Rotten Tomatoes page ----------
async function loadRtMap(cache) {
  if (cache.wikidataAt && NOW - cache.wikidataAt < WIKIDATA_EVERY_DAYS * DAY && Object.keys(cache.map).length) {
    log('wikidata mapping is fresh, skipping');
    return;
  }
  const q = 'SELECT ?imdb ?rt WHERE { ?item wdt:P345 ?imdb ; wdt:P1258 ?rt . }';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${WIKIDATA_URL}?format=json&query=${encodeURIComponent(q)}`, {
        headers: { accept: 'application/sparql-results+json', 'user-agent': 'TrueRatingsStremioAddon/1.0 (github pages build)' }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      const fresh = {};
      for (const b of j.results.bindings) {
        const imdb = b.imdb.value, rt = b.rt.value.replace(/^\/+|\/+$/g, '');
        if (!/^tt\d+$/.test(imdb) || !/^(m|tv)\/[^/]+$/.test(rt)) continue; // skip season-level pages
        if (!fresh[imdb] || rt.length < fresh[imdb].length) fresh[imdb] = rt;
      }
      // keep links we found ourselves through RT search, Wikidata wins where it has one
      for (const [k, v] of Object.entries(cache.map)) if (v.src === 'search' && !fresh[k]) fresh[k] = v;
      for (const k of Object.keys(fresh)) if (typeof fresh[k] === 'string') fresh[k] = { rt: fresh[k], src: 'wd' };
      cache.map = fresh;
      cache.wikidataAt = NOW;
      log(`wikidata: ${Object.keys(fresh).length.toLocaleString()} IMDb to RT links`);
      return;
    } catch (e) {
      log('wikidata attempt', attempt, 'failed:', e.message);
      await sleep(5000 * attempt);
    }
  }
  log('wikidata unavailable, using the saved mapping');
}

// ---------- Rotten Tomatoes ----------
let rtFailStreak = 0;
let rtBlocked = false;

async function rtGet(p) {
  const res = await fetch(RT_BASE + p, { headers: { 'user-agent': UA, accept: 'text/html', 'accept-language': 'en-US,en;q=0.9' }, redirect: 'follow' });
  if (res.status === 404 || res.status === 410) { rtFailStreak = 0; return { status: 404 }; }
  if (!res.ok) {
    rtFailStreak++;
    if (rtFailStreak >= 25) rtBlocked = true;
    return { status: res.status };
  }
  rtFailStreak = 0;
  return { status: 200, html: await res.text(), url: res.url };
}

function parseScores(html) {
  const m = html.match(/<script[^>]*id="media-scorecard-json"[^>]*>([\s\S]*?)<\/script>/);
  let critics = null, audience = null, cCert = false, aCert = false, reviews = null, aCount = null;
  if (m) {
    try {
      const j = JSON.parse(m[1]);
      const pct = (s) => (s && /^\d+%$/.test(String(s.scorePercent || '').trim()) ? Number(String(s.scorePercent).replace('%', '')) : null);
      critics = pct(j.criticsScore);
      audience = pct(j.audienceScore);
      cCert = !!(j.criticsScore && j.criticsScore.certified);
      aCert = !!(j.audienceScore && j.audienceScore.certified);
      reviews = j.criticsScore && (j.criticsScore.reviewCount || j.criticsScore.ratingCount) || null;
      aCount = j.audienceScore && j.audienceScore.bandedRatingCount || null;
    } catch { /* fall through to the page markup */ }
  }
  if (critics === null && audience === null) {
    const slot = (name) => { const x = html.match(new RegExp(`<rt-text[^>]*slot="${name}"[^>]*>\\s*(\\d+)%\\s*<`)); return x ? Number(x[1]) : null; };
    critics = slot('critics-score');
    audience = slot('audience-score');
  }
  if (critics === null && audience === null && !m) return null; // not a normal title page
  return { c: critics, a: audience, cc: cCert, ac: aCert, n: reviews, an: aCount };
}

async function rtSearch(t) {
  const r = await rtGet(`/search?search=${encodeURIComponent(t.name)}`);
  if (r.status !== 200) return r.status === 404 ? null : undefined;
  const want = norm(t.name);
  const wantTv = SERIES_TYPES.has(t.type);
  for (const row of r.html.matchAll(/<search-page-media-row([^>]*)>([\s\S]*?)<\/search-page-media-row>/g)) {
    const attrs = row[1];
    const a = row[2].match(/<a[^>]*href="([^"]+)"[^>]*slot="title"[^>]*>([\s\S]*?)<\/a>/) || row[2].match(/<a[^>]*slot="title"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const href = a[1].replace(/^https?:\/\/[^/]+/, '').replace(/^\/+|\/+$/g, '');
    if (!/^(m|tv)\/[^/]+$/.test(href) || href.startsWith('tv/') !== wantTv) continue;
    if (norm(decodeHtml(a[2])) !== want) continue;
    const y = Number((attrs.match(/(?:release-year|start-year)="(\d{4})"/) || [])[1]);
    if (t.year && y && Math.abs(y - t.year) <= 1) return href;
  }
  return null;
}

const isRecent = (t) => !!t.year && t.year >= THIS_YEAR - 1;

function refreshAfter(t, entry) {
  if (!entry || entry.miss) return isRecent(t) ? 2 * DAY : 30 * DAY;
  // brand new on RT (first seen in the last 3 weeks): re-check on every run, scores move fast
  if (isRecent(t) && entry.f && NOW - entry.f < 21 * DAY) return 4 * 3600e3;
  const y = t.year || 0;
  if (y >= THIS_YEAR - 1) return 1 * DAY;
  if (y >= THIS_YEAR - 4) return 7 * DAY;
  return 45 * DAY;
}

async function updateRt(cache, titles, ratings) {
  const deadline = Date.now() + RT_MINUTES * 60e3;
  const jobs = [];
  for (const [id, t] of titles) {
    const link = cache.map[id];
    const sc = cache.scores[id];
    if (link) {
      if (!sc || sc.rt !== link.rt || NOW - sc.t > refreshAfter(t, sc)) jobs.push({ id, t, kind: 'score' });
    } else {
      const votes = ratings.get(id)[1];
      const recent = isRecent(t);
      if (votes < RT_SEARCH_MIN_VOTES && !(recent && votes >= TITLE_MIN_VOTES)) continue;
      const s = cache.search[id];
      if (!s || NOW - s > (recent ? 2 : 30) * DAY) jobs.push({ id, t, kind: 'search' });
    }
  }
  // biggest titles first; scores we've never had before beat re-checks
  jobs.sort((x, y) => (!!cache.scores[x.id] - !!cache.scores[y.id]) || ratings.get(y.id)[1] - ratings.get(x.id)[1]);
  log(`rotten tomatoes: ${jobs.length.toLocaleString()} titles due, ${RT_MINUTES} minute budget`);

  let done = 0, found = 0, i = 0;
  const worker = async () => {
    while (i < jobs.length && Date.now() < deadline && !rtBlocked) {
      const job = jobs[i++];
      try {
        if (job.kind === 'search') {
          const href = await rtSearch(job.t);
          if (href === undefined) continue; // RT error, try again next run
          cache.search[job.id] = NOW;
          if (!href) continue;
          cache.map[job.id] = { rt: href, src: 'search' };
        }
        const rt = cache.map[job.id].rt;
        const r = await rtGet('/' + rt);
        if (r.status === 404) { cache.scores[job.id] = { rt, miss: true, t: NOW }; continue; }
        if (r.status !== 200) continue;
        const s = parseScores(r.html);
        if (!s) { cache.scores[job.id] = { rt, miss: true, t: NOW }; continue; }
        const prev = cache.scores[job.id];
        cache.scores[job.id] = { rt, ...s, t: NOW, f: prev && prev.rt === rt && !prev.miss ? (prev.f || 0) : NOW };
        found++;
      } catch (e) {
        rtFailStreak++;
        if (rtFailStreak >= 25) rtBlocked = true;
      } finally {
        done++;
        if (done % 500 === 0) log(`  ${done.toLocaleString()} checked, ${found.toLocaleString()} scores saved`);
        await sleep(120);
      }
    }
  };
  await Promise.all(Array.from({ length: RT_CONCURRENCY }, worker));
  if (rtBlocked) log('rotten tomatoes stopped answering, will continue next run');
  log(`rotten tomatoes: checked ${done.toLocaleString()}, saved ${found.toLocaleString()}, ${Math.max(0, jobs.length - i).toLocaleString()} left for later runs`);
}

// ---------- Stremio output ----------
const fmtVotes = (v) => v >= 1e6 ? (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : v >= 1e3 ? (v / 1e3).toFixed(v >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'K' : String(v);
const fmtDate = (ms) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Los_Angeles' });

function rtStream(sc) {
  if (!sc || sc.miss || (sc.c === null && sc.a === null)) return null;
  const crit = sc.c === null ? 'Critics: not enough reviews yet' : `Critics (Tomatometer): ${sc.c}%${sc.cc ? ', Certified Fresh' : ''}${sc.n ? ` from ${sc.n} reviews` : ''}`;
  const aud = sc.a === null ? 'Audience: not enough ratings yet' : `Audience (Popcornmeter): ${sc.a}%${sc.ac ? ', Verified Hot' : ''}${sc.an ? ` from ${sc.an.replace(/ Ratings?$/i, '').toLowerCase()} ratings` : ''}`;
  const short = `🍅 ${sc.c === null ? '--' : sc.c + '%'}   🍿 ${sc.a === null ? '--' : sc.a + '%'}`;
  const desc = `${short}\n${crit}\n${aud}\nChecked ${fmtDate(sc.t)}`;
  return { name: 'Rotten\nTomatoes', title: desc, description: desc, externalUrl: `${RT_BASE}/${sc.rt}` };
}

function imdbStream(lines, url) {
  const desc = lines.join('\n');
  return { name: 'IMDb', title: desc, description: desc, externalUrl: url };
}

function writeJson(rel, obj) {
  const f = path.join(OUT_DIR, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj));
}

const manifest = {
  id: 'community.trueratings',
  version: '1.0.0',
  name: 'True Ratings (IMDb + Rotten Tomatoes)',
  description: 'IMDb rating plus Rotten Tomatoes critics and audience scores, shown at the top of the stream list. IMDb comes from IMDb\'s official daily data. RT scores are read from rottentomatoes.com and re-checked daily for new releases.',
  logo: 'https://upload.wikimedia.org/wikipedia/commons/thumb/6/69/IMDB_Logo_2016.svg/320px-IMDB_Logo_2016.svg.png',
  resources: [{ name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt'] }],
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  catalogs: [],
  behaviorHints: { configurable: false }
};

function writeSite(imdb, cache) {
  const { ratings, episodes, titles } = imdb;
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  writeJson('manifest.json', manifest);
  let movies = 0, eps = 0, withRt = 0;

  for (const [id, t] of titles) {
    if (!MOVIE_TYPES.has(t.type)) continue;
    const [r, v] = ratings.get(id);
    const streams = [imdbStream([`⭐ ${r} / 10`, `${fmtVotes(v)} votes on IMDb`], `https://www.imdb.com/title/${id}/`)];
    const rt = rtStream(cache.scores[id]);
    if (rt) { streams.push(rt); withRt++; }
    writeJson(`stream/movie/${id}.json`, { streams });
    movies++;
  }

  const shows = [...titles].filter(([id, t]) => SERIES_TYPES.has(t.type) && !SKIP_SERIES_GENRES.test(t.genres || '') && episodes.has(id))
    .sort((a, b) => ratings.get(b[0])[1] - ratings.get(a[0])[1]);
  let showsDone = 0;
  for (const [id] of shows) {
    const list = episodes.get(id);
    if (eps + list.length > MAX_EPISODE_FILES) break;
    const [sr, sv] = ratings.get(id);
    const rt = rtStream(cache.scores[id]);
    if (rt) withRt++;
    for (const [eid, s, e] of list) {
      const [r, v] = ratings.get(eid);
      const streams = [imdbStream([`⭐ ${r} / 10 this episode (${fmtVotes(v)} votes)`, `Show overall: ${sr} / 10 (${fmtVotes(sv)} votes)`], `https://www.imdb.com/title/${eid}/`)];
      if (rt) streams.push(rt);
      writeJson(`stream/series/${id}:${s}:${e}.json`, { streams });
      eps++;
    }
    showsDone++;
  }

  fs.writeFileSync(path.join(OUT_DIR, '.nojekyll'), '');
  fs.writeFileSync(path.join(OUT_DIR, '404.json'), '{"streams":[]}');
  fs.writeFileSync(path.join(OUT_DIR, 'index.html'),
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${manifest.name}</title>` +
    `<body style="font-family:system-ui;max-width:40em;margin:3em auto;padding:0 1em;line-height:1.5"><h1>${manifest.name}</h1><p>${manifest.description}</p>` +
    `<p>To install, copy this link and paste it into the search bar on Stremio's Add-ons page:</p><p><code id="u" style="word-break:break-all"></code></p>` +
    `<p><a id="s">Or tap here to open it in Stremio</a></p>` +
    `<p>Last updated ${new Date().toUTCString()}.<br>${movies.toLocaleString()} movies, ${showsDone.toLocaleString()} shows (${eps.toLocaleString()} episodes). Rotten Tomatoes scores on ${withRt.toLocaleString()} titles so far.</p>` +
    `<script>const u=location.href.replace(/[^/]*$/,'')+'manifest.json';document.getElementById('u').textContent=u;document.getElementById('s').href=u.replace(/^https?:/,'stremio:');</script>`);
  log(`site: ${movies.toLocaleString()} movies, ${showsDone.toLocaleString()} shows, ${eps.toLocaleString()} episode files, RT on ${withRt.toLocaleString()} titles`);
}

// ---------- main ----------
async function main() {
  const cacheFile = path.join(CACHE_DIR, 'rt.json');
  const cache = Object.assign({ map: {}, scores: {}, search: {}, wikidataAt: 0 }, readJson(cacheFile, {}));
  const save = () => { fs.mkdirSync(CACHE_DIR, { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify(cache)); };

  const imdb = await loadImdb();
  log(`kept ${imdb.titles.size.toLocaleString()} movies and shows`);
  await loadRtMap(cache);
  save();
  await updateRt(cache, imdb.titles, imdb.ratings);
  save();
  writeSite(imdb, cache);
}

main().catch((e) => { console.error(e); process.exit(1); });
#!/usr/bin/env node
'use strict';

/*
 * True Ratings: a Stremio add-on that shows IMDb and Rotten Tomatoes scores.
 * Static build for GitHub Pages. Zero dependencies. Node 18+.
 *
 *   IMDb   : IMDb's own official daily datasets (datasets.imdbws.com), so the
 *            numbers match imdb.com. Movies and individual TV episodes.
 *   RT     : Critics (Tomatometer) and Audience (Popcornmeter) read straight from
 *            each title's rottentomatoes.com page. IMDb ids are matched to RT pages
 *            through Wikidata, with an RT search fallback for anything Wikidata lacks.
 *            Scores are re-checked on a schedule: new titles daily, recent ones weekly,
 *            older ones every ~6 weeks. Results are kept in ./cache between runs.
 *
 * Output: ./site, one small JSON file per title / episode that Stremio asks for.
 */

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const readline = require('readline');
const { Readable } = require('stream');

// ---------- config ----------
const env = (k, d) => (process.env[k] !== undefined && process.env[k] !== '' ? process.env[k] : d);
const IMDB_BASE = env('IMDB_BASE', 'https://datasets.imdbws.com');
const WIKIDATA_URL = env('WIKIDATA_URL', 'https://query.wikidata.org/sparql');
const RT_BASE = env('RT_BASE', 'https://www.rottentomatoes.com');
const OUT_DIR = env('OUT_DIR', path.join(__dirname, 'site'));
const CACHE_DIR = env('CACHE_DIR', path.join(__dirname, 'cache'));
const TITLE_MIN_VOTES = Number(env('TITLE_MIN_VOTES', 100));      // movies get a file if they have this many IMDb votes
const SERIES_MIN_VOTES = Number(env('SERIES_MIN_VOTES', 1000));   // shows need this many votes for episode files
const MAX_EPISODE_FILES = Number(env('MAX_EPISODE_FILES', 300000)); // keeps the site under GitHub Pages' size limit
const RT_MINUTES = Number(env('RT_MINUTES', 45));                  // time budget per run for Rotten Tomatoes checks
const RT_CONCURRENCY = Number(env('RT_CONCURRENCY', 3));
const RT_SEARCH_MIN_VOTES = Number(env('RT_SEARCH_MIN_VOTES', 1500));
const WIKIDATA_EVERY_DAYS = 3;
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36';
const DAY = 86400e3;
const NOW = Date.now();
const THIS_YEAR = new Date().getUTCFullYear();

const MOVIE_TYPES = new Set(['movie', 'tvMovie', 'tvSpecial', 'video']);
const SERIES_TYPES = new Set(['tvSeries', 'tvMiniSeries']);
const SKIP_SERIES_GENRES = /Talk-Show|News|Game-Show/; // thousands of near-identical daily episodes

const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const readJson = (f, d) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return d; } };
const norm = (s) => String(s || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
  .replace(/&amp;|&/g, ' and ').replace(/^(the|a|an) /, '').replace(/[^a-z0-9]+/g, ' ').trim();
const decodeHtml = (s) => String(s || '').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').replace(/&#39;|&apos;/g, "'")
  .replace(/&quot;/g, '"').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').trim();

// ---------- IMDb datasets ----------
async function eachTsvRow(file, onRow) {
  const url = `${IMDB_BASE}/${file}`;
  log('downloading', url);
  const res = await fetch(url, { headers: { 'user-agent': UA } });
  if (!res.ok) throw new Error(`${file}: HTTP ${res.status}`);
  const rl = readline.createInterface({ input: Readable.fromWeb(res.body).pipe(zlib.createGunzip()), crlfDelay: Infinity });
  let header = true, n = 0;
  for await (const line of rl) {
    if (header) { header = false; continue; }
    onRow(line.split('\t'));
    n++;
  }
  log(`${file}: ${n.toLocaleString()} rows`);
}

async function loadImdb() {
  const ratings = new Map(); // tconst -> [rating, votes]
  await eachTsvRow('title.ratings.tsv.gz', (c) => ratings.set(c[0], [c[1], Number(c[2])]));

  const episodes = new Map(); // parent -> [[tconst, season, episode]]
  await eachTsvRow('title.episode.tsv.gz', (c) => {
    if (c[2] === '\\N' || c[3] === '\\N' || !ratings.has(c[0])) return;
    if (!episodes.has(c[1])) episodes.set(c[1], []);
    episodes.get(c[1]).push([c[0], Number(c[2]), Number(c[3])]);
  });

  const titles = new Map(); // tconst -> {type, name, year, genres}
  await eachTsvRow('title.basics.tsv.gz', (c) => {
    const type = c[1];
    if (!MOVIE_TYPES.has(type) && !SERIES_TYPES.has(type)) return;
    const r = ratings.get(c[0]);
    if (!r) return;
    if (MOVIE_TYPES.has(type) && r[1] < TITLE_MIN_VOTES) return;
    if (SERIES_TYPES.has(type) && r[1] < SERIES_MIN_VOTES) return;
    titles.set(c[0], { type, name: c[2], year: c[5] === '\\N' ? null : Number(c[5]), genres: c[8] });
  });
  return { ratings, episodes, titles };
}

// ---------- Wikidata: IMDb id -> Rotten Tomatoes page ----------
async function loadRtMap(cache) {
  if (cache.wikidataAt && NOW - cache.wikidataAt < WIKIDATA_EVERY_DAYS * DAY && Object.keys(cache.map).length) {
    log('wikidata mapping is fresh, skipping');
    return;
  }
  const q = 'SELECT ?imdb ?rt WHERE { ?item wdt:P345 ?imdb ; wdt:P1258 ?rt . }';
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${WIKIDATA_URL}?format=json&query=${encodeURIComponent(q)}`, {
        headers: { accept: 'application/sparql-results+json', 'user-agent': 'TrueRatingsStremioAddon/1.0 (github pages build)' }
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const j = await res.json();
      const fresh = {};
      for (const b of j.results.bindings) {
        const imdb = b.imdb.value, rt = b.rt.value.replace(/^\/+|\/+$/g, '');
        if (!/^tt\d+$/.test(imdb) || !/^(m|tv)\/[^/]+$/.test(rt)) continue; // skip season-level pages
        if (!fresh[imdb] || rt.length < fresh[imdb].length) fresh[imdb] = rt;
      }
      // keep links we found ourselves through RT search, Wikidata wins where it has one
      for (const [k, v] of Object.entries(cache.map)) if (v.src === 'search' && !fresh[k]) fresh[k] = v;
      for (const k of Object.keys(fresh)) if (typeof fresh[k] === 'string') fresh[k] = { rt: fresh[k], src: 'wd' };
      cache.map = fresh;
      cache.wikidataAt = NOW;
      log(`wikidata: ${Object.keys(fresh).length.toLocaleString()} IMDb to RT links`);
      return;
    } catch (e) {
      log('wikidata attempt', attempt, 'failed:', e.message);
      await sleep(5000 * attempt);
    }
  }
  log('wikidata unavailable, using the saved mapping');
}

// ---------- Rotten Tomatoes ----------
let rtFailStreak = 0;
let rtBlocked = false;

async function rtGet(p) {
  const res = await fetch(RT_BASE + p, { headers: { 'user-agent': UA, accept: 'text/html', 'accept-language': 'en-US,en;q=0.9' }, redirect: 'follow' });
  if (res.status === 404 || res.status === 410) { rtFailStreak = 0; return { status: 404 }; }
  if (!res.ok) {
    rtFailStreak++;
    if (rtFailStreak >= 25) rtBlocked = true;
    return { status: res.status };
  }
  rtFailStreak = 0;
  return { status: 200, html: await res.text(), url: res.url };
}

function parseScores(html) {
  const m = html.match(/<script[^>]*id="media-scorecard-json"[^>]*>([\s\S]*?)<\/script>/);
  let critics = null, audience = null, cCert = false, aCert = false, reviews = null, aCount = null;
  if (m) {
    try {
      const j = JSON.parse(m[1]);
      const pct = (s) => (s && /^\d+%$/.test(String(s.scorePercent || '').trim()) ? Number(String(s.scorePercent).replace('%', '')) : null);
      critics = pct(j.criticsScore);
      audience = pct(j.audienceScore);
      cCert = !!(j.criticsScore && j.criticsScore.certified);
      aCert = !!(j.audienceScore && j.audienceScore.certified);
      reviews = j.criticsScore && (j.criticsScore.reviewCount || j.criticsScore.ratingCount) || null;
      aCount = j.audienceScore && j.audienceScore.bandedRatingCount || null;
    } catch { /* fall through to the page markup */ }
  }
  if (critics === null && audience === null) {
    const slot = (name) => { const x = html.match(new RegExp(`<rt-text[^>]*slot="${name}"[^>]*>\\s*(\\d+)%\\s*<`)); return x ? Number(x[1]) : null; };
    critics = slot('critics-score');
    audience = slot('audience-score');
  }
  if (critics === null && audience === null && !m) return null; // not a normal title page
  return { c: critics, a: audience, cc: cCert, ac: aCert, n: reviews, an: aCount };
}

async function rtSearch(t) {
  const r = await rtGet(`/search?search=${encodeURIComponent(t.name)}`);
  if (r.status !== 200) return r.status === 404 ? null : undefined;
  const want = norm(t.name);
  const wantTv = SERIES_TYPES.has(t.type);
  for (const row of r.html.matchAll(/<search-page-media-row([^>]*)>([\s\S]*?)<\/search-page-media-row>/g)) {
    const attrs = row[1];
    const a = row[2].match(/<a[^>]*href="([^"]+)"[^>]*slot="title"[^>]*>([\s\S]*?)<\/a>/) || row[2].match(/<a[^>]*slot="title"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/);
    if (!a) continue;
    const href = a[1].replace(/^https?:\/\/[^/]+/, '').replace(/^\/+|\/+$/g, '');
    if (!/^(m|tv)\/[^/]+$/.test(href) || href.startsWith('tv/') !== wantTv) continue;
    if (norm(decodeHtml(a[2])) !== want) continue;
    const y = Number((attrs.match(/(?:release-year|start-year)="(\d{4})"/) || [])[1]);
    if (t.year && y && Math.abs(y - t.year) <= 1) return href;
  }
  return null;
}

function refreshAfter(t, entry) {
  if (!entry || entry.miss) return 30 * DAY;
  const y = t.year || 0;
  if (y >= THIS_YEAR - 1) return 1 * DAY;
  if (y >= THIS_YEAR - 4) return 7 * DAY;
  return 45 * DAY;
}

async function updateRt(cache, titles, ratings) {
  const deadline = Date.now() + RT_MINUTES * 60e3;
  const jobs = [];
  for (const [id, t] of titles) {
    const link = cache.map[id];
    const sc = cache.scores[id];
    if (link) {
      if (!sc || sc.rt !== link.rt || NOW - sc.t > refreshAfter(t, sc)) jobs.push({ id, t, kind: 'score' });
    } else {
      const votes = ratings.get(id)[1];
      const recent = t.year && t.year >= THIS_YEAR - 1;
      if (votes < RT_SEARCH_MIN_VOTES && !(recent && votes >= 200)) continue;
      const s = cache.search[id];
      if (!s || NOW - s > 30 * DAY) jobs.push({ id, t, kind: 'search' });
    }
  }
  // biggest titles first; scores we've never had before beat re-checks
  jobs.sort((x, y) => (!!cache.scores[x.id] - !!cache.scores[y.id]) || ratings.get(y.id)[1] - ratings.get(x.id)[1]);
  log(`rotten tomatoes: ${jobs.length.toLocaleString()} titles due, ${RT_MINUTES} minute budget`);

  let done = 0, found = 0, i = 0;
  const worker = async () => {
    while (i < jobs.length && Date.now() < deadline && !rtBlocked) {
      const job = jobs[i++];
      try {
        if (job.kind === 'search') {
          const href = await rtSearch(job.t);
          if (href === undefined) continue; // RT error, try again next run
          cache.search[job.id] = NOW;
          if (!href) continue;
          cache.map[job.id] = { rt: href, src: 'search' };
        }
        const rt = cache.map[job.id].rt;
        const r = await rtGet('/' + rt);
        if (r.status === 404) { cache.scores[job.id] = { rt, miss: true, t: NOW }; continue; }
        if (r.status !== 200) continue;
        const s = parseScores(r.html);
        if (!s) { cache.scores[job.id] = { rt, miss: true, t: NOW }; continue; }
        cache.scores[job.id] = { rt, ...s, t: NOW };
        found++;
      } catch (e) {
        rtFailStreak++;
        if (rtFailStreak >= 25) rtBlocked = true;
      } finally {
        done++;
        if (done % 500 === 0) log(`  ${done.toLocaleString()} checked, ${found.toLocaleString()} scores saved`);
        await sleep(120);
      }
    }
  };
  await Promise.all(Array.from({ length: RT_CONCURRENCY }, worker));
  if (rtBlocked) log('rotten tomatoes stopped answering, will continue next run');
  log(`rotten tomatoes: checked ${done.toLocaleString()}, saved ${found.toLocaleString()}, ${Math.max(0, jobs.length - i).toLocaleString()} left for later runs`);
}

// ---------- Stremio output ----------
const fmtVotes = (v) => v >= 1e6 ? (v / 1e6).toFixed(1).replace(/\.0$/, '') + 'M' : v >= 1e3 ? (v / 1e3).toFixed(v >= 1e4 ? 0 : 1).replace(/\.0$/, '') + 'K' : String(v);
const fmtDate = (ms) => new Date(ms).toLocaleDateString('en-US', { month: 'short', day: 'numeric', timeZone: 'America/Los_Angeles' });

function rtStream(sc) {
  if (!sc || sc.miss || (sc.c === null && sc.a === null)) return null;
  const crit = sc.c === null ? 'Critics: not enough reviews yet' : `Critics (Tomatometer): ${sc.c}%${sc.cc ? ', Certified Fresh' : ''}${sc.n ? ` from ${sc.n} reviews` : ''}`;
  const aud = sc.a === null ? 'Audience: not enough ratings yet' : `Audience (Popcornmeter): ${sc.a}%${sc.ac ? ', Verified Hot' : ''}${sc.an ? ` from ${sc.an.replace(/ Ratings?$/i, '').toLowerCase()} ratings` : ''}`;
  const short = `🍅 ${sc.c === null ? '--' : sc.c + '%'}   🍿 ${sc.a === null ? '--' : sc.a + '%'}`;
  const desc = `${short}\n${crit}\n${aud}\nChecked ${fmtDate(sc.t)}`;
  return { name: 'Rotten\nTomatoes', title: desc, description: desc, externalUrl: `${RT_BASE}/${sc.rt}` };
}

function imdbStream(lines, url) {
  const desc = lines.join('\n');
  return { name: 'IMDb', title: desc, description: desc, externalUrl: url };
}

function writeJson(rel, obj) {
  const f = path.join(OUT_DIR, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, JSON.stringify(obj));
}

const manifest = {
  id: 'community.trueratings',
  version: '1.0.0',
  name: 'True Ratings (IMDb + Rotten Tomatoes)',
  description: 'IMDb rating plus Rotten Tomatoes critics and audience scores, shown at the top of the stream list. IMDb comes from IMDb\'s official daily data. RT scores are read from rottentomatoes.com and re-checked daily for new releases.',
  logo: 'https://upload.wikimedia.org/wikipedia/commons/thumb/6/69/IMDB_Logo_2016.svg/320px-IMDB_Logo_2016.svg.png',
  resources: [{ name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt'] }],
  types: ['movie', 'series'],
  idPrefixes: ['tt'],
  catalogs: [],
  behaviorHints: { configurable: false }
};

function writeSite(imdb, cache) {
  const { ratings, episodes, titles } = imdb;
  fs.rmSync(OUT_DIR, { recursive: true, force: true });
  writeJson('manifest.json', manifest);
  let movies = 0, eps = 0, withRt = 0;

  for (const [id, t] of titles) {
    if (!MOVIE_TYPES.has(t.type)) continue;
    const [r, v] = ratings.get(id);
    const streams = [imdbStream([`⭐ ${r} / 10`, `${fmtVotes(v)} votes on IMDb`], `https://www.imdb.com/title/${id}/`)];
    const rt = rtStream(cache.scores[id]);
    if (rt) { streams.push(rt); withRt++; }
    writeJson(`stream/movie/${id}.json`, { streams });
    movies++;
  }

  const shows = [...titles].filter(([id, t]) => SERIES_TYPES.has(t.type) && !SKIP_SERIES_GENRES.test(t.genres || '') && episodes.has(id))
    .sort((a, b) => ratings.get(b[0])[1] - ratings.get(a[0])[1]);
  let showsDone = 0;
  for (const [id] of shows) {
    const list = episodes.get(id);
    if (eps + list.length > MAX_EPISODE_FILES) break;
    const [sr, sv] = ratings.get(id);
    const rt = rtStream(cache.scores[id]);
    if (rt) withRt++;
    for (const [eid, s, e] of list) {
      const [r, v] = ratings.get(eid);
      const streams = [imdbStream([`⭐ ${r} / 10 this episode (${fmtVotes(v)} votes)`, `Show overall: ${sr} / 10 (${fmtVotes(sv)} votes)`], `https://www.imdb.com/title/${eid}/`)];
      if (rt) streams.push(rt);
      writeJson(`stream/series/${id}:${s}:${e}.json`, { streams });
      eps++;
    }
    showsDone++;
  }

  fs.writeFileSync(path.join(OUT_DIR, '.nojekyll'), '');
  fs.writeFileSync(path.join(OUT_DIR, '404.json'), '{"streams":[]}');
  fs.writeFileSync(path.join(OUT_DIR, 'index.html'),
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>${manifest.name}</title>` +
    `<body style="font-family:system-ui;max-width:40em;margin:3em auto;padding:0 1em;line-height:1.5"><h1>${manifest.name}</h1><p>${manifest.description}</p>` +
    `<p>To install, copy this link and paste it into the search bar on Stremio's Add-ons page:</p><p><code id="u" style="word-break:break-all"></code></p>` +
    `<p><a id="s">Or tap here to open it in Stremio</a></p>` +
    `<p>Last updated ${new Date().toUTCString()}.<br>${movies.toLocaleString()} movies, ${showsDone.toLocaleString()} shows (${eps.toLocaleString()} episodes). Rotten Tomatoes scores on ${withRt.toLocaleString()} titles so far.</p>` +
    `<script>const u=location.href.replace(/[^/]*$/,'')+'manifest.json';document.getElementById('u').textContent=u;document.getElementById('s').href=u.replace(/^https?:/,'stremio:');</script>`);
  log(`site: ${movies.toLocaleString()} movies, ${showsDone.toLocaleString()} shows, ${eps.toLocaleString()} episode files, RT on ${withRt.toLocaleString()} titles`);
}

// ---------- main ----------
async function main() {
  const cacheFile = path.join(CACHE_DIR, 'rt.json');
  const cache = Object.assign({ map: {}, scores: {}, search: {}, wikidataAt: 0 }, readJson(cacheFile, {}));
  const save = () => { fs.mkdirSync(CACHE_DIR, { recursive: true }); fs.writeFileSync(cacheFile, JSON.stringify(cache)); };

  const imdb = await loadImdb();
  log(`kept ${imdb.titles.size.toLocaleString()} movies and shows`);
  await loadRtMap(cache);
  save();
  await updateRt(cache, imdb.titles, imdb.ratings);
  save();
  writeSite(imdb, cache);
}

main().catch((e) => { console.error(e); process.exit(1); });
