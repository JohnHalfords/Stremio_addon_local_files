/**
 * Stremio "Local" add-on - play your own films and series from a NAS or local disk in Stremio.
 *
 * Author:  John Halfords and Claude (Anthropic)
 * License: MIT (see the LICENSE file)
 *
 * HOW IT WORKS
 *   1. libraries.json lists one or more libraries (a folder on this server, for example a mounted NAS share).
 *   2. At start-up, and again every SCAN_MINUTES, every library is scanned. Each film or series folder is
 *      matched to an IMDb id through Cinemeta, the metadata add-on that is built into Stremio.
 *   3. Stremio asks this add-on for
 *        - catalogs   (one row on the Stremio home screen per library),
 *        - streams    (the URL of your video file, offered next to the streams of other add-ons),
 *        - subtitles  (the .srt files that sit next to the video file).
 *   4. The video and subtitle files themselves are NOT served by this program. A web server in front of it
 *      (Caddy in the examples) serves the library folders as static files at <FILES_URL>/<library name>/...
 *
 * LIBRARY LAYOUT
 *   type "movies": one folder per film, named "Title (Year)", with the video file(s) inside.
 *                  A video file that lies directly in the library folder is played as it is.
 *   type "series": <Series name>/<any sub folders>/<file with SxxExx in its name>
 *
 * CONFIGURATION (environment variables)
 *   FILES_URL     required  Public base URL of the file server, for example https://host/SECRET/files
 *   PORT          optional  Port this add-on listens on (default 8005)
 *   SCAN_MINUTES  optional  Minutes between two library scans (default 30)
 *
 * CONFIGURATION FILES (next to this script, see the *.example.json files)
 *   libraries.json  the libraries: { "name", "type", "dir", "label" (optional) }
 *   overrides.json  optional manual fixes: folder (or file) name -> IMDb id
 *   cache.json      written by this program: remembers matches so Cinemeta is asked only once per folder
 */
const { addonBuilder, serveHTTP } = require('stremio-addon-sdk');
const fs = require('fs');
const path = require('path');

// ---------- settings ----------

const FILES_URL = process.env.FILES_URL;
const PORT = Number(process.env.PORT || 8005);
const SCAN_MINUTES = Number(process.env.SCAN_MINUTES || 30);
const LIBRARY_FILE = path.join(__dirname, 'libraries.json');
const CACHE_FILE = path.join(__dirname, 'cache.json');
const OVERRIDE_FILE = path.join(__dirname, 'overrides.json');
const CINEMETA = 'https://v3-cinemeta.strem.io';

if (!FILES_URL) {
  console.error('FILES_URL is not set. Example: FILES_URL=https://example.duckdns.org/SECRET/files node server.js');
  process.exit(1);
}

// File types that are offered to Stremio as video.
const VIDEO_EXT = ['.mkv', '.mp4', '.m4v', '.avi'];
const isVideo = (name) => VIDEO_EXT.includes(path.extname(name).toLowerCase());

// Subtitle language codes. The key is the language code in the .srt file name ("film.nl.srt"),
// the value is the code Stremio expects (ISO 639-2). Add your own languages here.
const LANG = { nl: 'dut', nld: 'dut', dut: 'dut', en: 'eng', eng: 'eng', de: 'ger', deu: 'ger', ger: 'ger',
               fr: 'fre', fra: 'fre', fre: 'fre', es: 'spa', spa: 'spa' };

// Reads a JSON file. A missing or invalid file gives an empty object instead of an error.
const readJson = (f) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };

// The libraries. If the file is missing or is not a list, we continue with no libraries and say so.
const libraries = (() => { const l = readJson(LIBRARY_FILE); return Array.isArray(l) ? l : []; })();
if (!libraries.length) console.log('WARNING: libraries.json is missing or empty');

// Inside this program a file is referred to as "<library name>/<path inside the library>" (a "ref").
// toUrl turns such a ref into the public URL that Caddy serves, encoding spaces and other special characters.
const toUrl = (ref) => FILES_URL + '/' + ref.split('/').map(encodeURIComponent).join('/');

// Own id for items that are not matched to IMDb: "nas:" + a URL-safe version of "<library>/<name>".
// The encoding avoids problems with slashes and spaces in the add-on URLs.
const nasId = (where) => 'nas:' + Buffer.from(where).toString('base64url');

// ---------- films ----------

// Lists the folders and the loose video files of a film library.
// Every result has: folder (the name), title and year (null when the name is not "Title (Year)"),
// loose (true for a video file that lies directly in the library folder) and files (refs, largest first).
function scanFolders(lib) {
  const found = [];
  for (const e of fs.readdirSync(lib.dir, { withFileTypes: true })) {
    if (/^[@.#]/.test(e.name)) continue;   // NAS system folders (@eaDir, #recycle) and hidden files
    if (e.isFile()) {                      // a video file directly in the library folder: played as it is
      if (isVideo(e.name)) {
        found.push({ folder: e.name, title: null, year: null, loose: true, files: [`${lib.name}/${e.name}`] });
      }
      continue;
    }
    if (!e.isDirectory()) continue;
    // "Title (Year)": the lazy (.+?) takes the title up to the first "(1234)", extra text after it is allowed
    const m = e.name.match(/^(.+?) \((\d{4})\)/);
    const folder = path.join(lib.dir, e.name);
    const files = fs.readdirSync(folder)
      .filter(isVideo)
      .map((f) => ({ ref: `${lib.name}/${e.name}/${f}`, size: fs.statSync(path.join(folder, f)).size }))
      .sort((a, b) => b.size - a.size)   // the largest file (usually the film itself) first
      .map((f) => f.ref);
    found.push({ folder: e.name, title: m ? m[1] : null, year: m ? m[2] : null, files });
  }
  return found;
}

// Asks Cinemeta for a film by title. A result with the same release year wins,
// otherwise one year more or less is accepted (DVD releases often differ by a year).
async function lookup(title, year) {
  const res = await fetch(`${CINEMETA}/catalog/movie/top/search=${encodeURIComponent(title)}.json`);
  if (!res.ok) throw new Error('Cinemeta HTTP ' + res.status);
  const { metas = [] } = await res.json();
  const exact = (m) => String(m.releaseInfo || m.year || '').startsWith(year);
  const near = (m) => Math.abs(parseInt(m.releaseInfo || m.year, 10) - Number(year)) <= 1;
  return metas.find(exact) || metas.find(near) || null;
}

// Fetches the full Cinemeta metadata of one id (description, rating, cast, episode list, ...).
// A search result only holds the basics, so this second request is needed for the details.
async function fetchMeta(id, type = 'movie') {
  const res = await fetch(`${CINEMETA}/meta/${type}/${id}.json`);
  if (!res.ok) throw new Error('Cinemeta HTTP ' + res.status);
  const meta = (await res.json()).meta;
  // Cinemeta can answer "200 OK" with an empty meta for ids it does not know
  if (!meta || !meta.name) throw new Error('no usable metadata for ' + id);
  return meta;
}

// ---------- series ----------

// All video files below a folder of a library, as refs. Looks into every sub folder (Season 1, ...).
function walk(lib, rel = '') {
  let out = [];
  for (const e of fs.readdirSync(path.join(lib.dir, rel), { withFileTypes: true })) {
    const sub = path.join(rel, e.name);
    if (e.isDirectory()) out = out.concat(walk(lib, sub));
    else if (isVideo(e.name)) out.push(`${lib.name}/${sub}`);
  }
  return out;
}

// One folder per series. The season and episode numbers are read from the file names (S01E02).
function scanSeries(lib) {
  const found = [];
  for (const s of fs.readdirSync(lib.dir, { withFileTypes: true })) {
    if (!s.isDirectory() || /^[@.#]/.test(s.name)) continue;
    const episodes = {};   // "season:episode" -> list of refs, for example "1:2" -> [...]
    for (const ref of walk(lib, s.name)) {
      const m = path.basename(ref).match(/(?<![A-Za-z0-9])S(\d{1,2})E(\d{1,3})/i);
      if (!m) { console.log('NO EPISODE NUMBER:', ref); continue; }
      const key = `${Number(m[1])}:${Number(m[2])}`;
      (episodes[key] = episodes[key] || []).push(ref);
    }
    found.push({ folder: s.name, episodes });
  }
  return found;
}

// Searches Cinemeta by folder name. A result with an identical name wins (accents, case and punctuation
// are ignored), otherwise the first result is used. Series folders have no year, so check the matches
// and fix wrong ones in overrides.json.
async function lookupSeries(name) {
  const res = await fetch(`${CINEMETA}/catalog/series/top/search=${encodeURIComponent(name)}.json`);
  if (!res.ok) throw new Error('Cinemeta HTTP ' + res.status);
  const { metas = [] } = await res.json();
  const norm = (s) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, '');
  return metas.find((m) => norm(m.name) === norm(name)) || metas[0] || null;
}

// Builds the series part of the index: IMDb id -> { meta, episodes, libs }.
async function buildSeriesIndex(cache, overrides) {
  const index = {};
  for (const lib of libraries.filter((l) => l.type === 'series')) {
    let list = [];
    try { list = scanSeries(lib); }
    catch (e) { console.log('Library not readable:', lib.name, e.message); continue; }
    for (const s of list) {
      // The cache only remembers the IMDb id of a series. The metadata is fetched fresh on every scan,
      // so new episodes show up without any action.
      const key = 'series:' + s.folder;
      let id = overrides[s.folder] || (cache[key] && cache[key].id);
      if (!id) {
        try {
          const m = await lookupSeries(s.folder);
          if (m) {
            id = m.imdb_id || m.id;
            cache[key] = { id, name: m.name };
            console.log('Series match:', s.folder, '->', m.name, id);
          }
        } catch (e) { console.log('Series lookup failed:', s.folder, e.message); }
      }
      if (!id) {   // unknown series: still listed, with Stremio's own placeholder poster
        console.log('NO MATCH:', s.folder);
        id = nasId(lib.name + '/' + s.folder);
        index[id] = { meta: { id, name: s.folder }, episodes: s.episodes, libs: [lib.name] };
        continue;
      }
      if (index[id]) {   // the same series in more than one library: merge the episodes
        for (const [k, refs] of Object.entries(s.episodes)) {
          index[id].episodes[k] = (index[id].episodes[k] || []).concat(refs);
        }
        if (!index[id].libs.includes(lib.name)) index[id].libs.push(lib.name);
        continue;
      }
      const meta = await fetchMeta(id, 'series').catch((e) => {
        console.log('Series meta failed:', s.folder, id, e.message);
        return { id, name: (cache[key] && cache[key].name) || s.folder };
      });
      index[id] = { meta, episodes: s.episodes, libs: [lib.name] };
    }
  }
  return index;
}

// ---------- subtitles ----------

// For every video file: the .srt files next to it, named "<video name>[.<language>].srt".
// Returns { video ref -> [{ ref of the subtitle, lang }] }. Every folder is read only once.
function collectSubtitles(refs) {
  const dirs = {};   // directory -> list of file names
  const subs = {};
  for (const ref of refs) {
    const parts = ref.split('/');
    const lib = libraries.find((l) => l.name === parts[0]);
    if (!lib) continue;
    const dir = path.join(lib.dir, ...parts.slice(1, -1));
    if (!dirs[dir]) { try { dirs[dir] = fs.readdirSync(dir); } catch { dirs[dir] = []; } }
    const file = parts[parts.length - 1];
    const base = file.slice(0, file.length - path.extname(file).length).toLowerCase();
    for (const name of dirs[dir]) {
      const lower = name.toLowerCase();
      if (!lower.endsWith('.srt') || !lower.startsWith(base + '.')) continue;
      // The language tag is the part between the video name and ".srt": "nl" in "film.nl.srt"
      const tag = lower.slice(base.length + 1, -4).split('.')[0];
      (subs[ref] = subs[ref] || []).push({ ref: [...parts.slice(0, -1), name].join('/'), lang: LANG[tag] || 'und' });
    }
  }
  return subs;
}

// ---------- index ----------

// Scans all libraries and builds the complete index. Returns { movies, series, subs }.
async function buildIndex() {
  const cache = readJson(CACHE_FILE);         // film folder -> full meta, "series:<folder>" -> { id, name }
  const overrides = readJson(OVERRIDE_FILE);  // folder or file name -> IMDb id (manual fixes)
  const movies = {};                          // id -> { meta, files, libs }
  for (const lib of libraries.filter((l) => l.type === 'movies')) {
    let folders = [];
    try { folders = scanFolders(lib); }
    catch (e) { console.log('Library not readable:', lib.name, e.message); continue; }
    for (const f of folders) {
      const where = lib.name + '/' + f.folder;
      let hit = cache[f.folder];
      if (overrides[f.folder]) {
        // A manual fix always wins, also over the cache
        try { hit = await fetchMeta(overrides[f.folder]); }
        catch (e) { hit = { id: overrides[f.folder], name: f.folder }; }
      } else if (!hit && f.title) {
        // Not seen before: ask Cinemeta, then fetch the full metadata and remember it in the cache
        try {
          const m = await lookup(f.title, f.year);
          if (m) { hit = await fetchMeta(m.imdb_id || m.id).catch(() => m); cache[f.folder] = hit; }
        } catch (e) { console.log('Lookup failed:', where, e.message); }
      }
      if (!f.files.length) console.log('NO VIDEO INSIDE:', where);
      if (!hit) {
        // Unknown: still listed (Stremio's own placeholder poster) and playable as it is
        if (!f.loose) console.log(f.title ? 'NO MATCH:' : 'NAME NOT "Title (Year)":', where);
        const key = nasId(where);
        const name = f.loose ? path.basename(f.folder, path.extname(f.folder)) : f.folder;
        movies[key] = { meta: { id: key, name }, files: f.files, libs: [lib.name] };
        continue;
      }
      const id = hit.imdb_id || hit.id;
      if (movies[id]) {
        // The same IMDb id as an earlier folder (for example two versions of a film): the files are merged
        console.log('SAME IMDb ID:', f.folder, id, '->', movies[id].meta.name);
        movies[id].files.push(...f.files);
        if (!movies[id].libs.includes(lib.name)) movies[id].libs.push(lib.name);
      } else {
        movies[id] = { meta: hit, files: [...f.files], libs: [lib.name] };
      }
    }
  }

  let series = {};
  try { series = await buildSeriesIndex(cache, overrides); }
  catch (e) { console.log('Series error:', e.message); }   // the films keep working

  let subs = {};
  try {
    const refs = [
      ...Object.values(movies).flatMap((v) => v.files),
      ...Object.values(series).flatMap((v) => Object.values(v.episodes).flat()),
    ];
    subs = collectSubtitles(refs);
  } catch (e) { console.log('Subtitle scan failed:', e.message); }

  fs.writeFileSync(CACHE_FILE, JSON.stringify(cache, null, 2));
  const nSubs = Object.values(subs).reduce((n, list) => n + list.length, 0);
  console.log('Index ready:', Object.keys(movies).length, 'films,', Object.keys(series).length,
              'series,', nSubs, 'subtitle files');
  return { movies, series, subs };
}

// The index lives in memory. A scan replaces it in one go, so a request never sees a half-built index.
let index = {};         // films:  id -> { meta, files, libs }
let seriesIndex = {};   // series: id -> { meta, episodes, libs }
let subsIndex = {};     // video ref -> subtitle files
const refresh = () => buildIndex()
  .then((i) => { index = i.movies; seriesIndex = i.series; subsIndex = i.subs; })
  .catch((e) => console.log('Index error:', e.message));
refresh();
setInterval(refresh, SCAN_MINUTES * 60 * 1000);

// ---------- the add-on ----------

// One catalog (= one row on the Stremio home screen) per library. Stremio adds the type itself
// to the row title, for example "Films - Movie".
const catalogs = libraries.map((lib) => ({
  type: lib.type === 'series' ? 'series' : 'movie',
  id: lib.name,
  name: lib.label || lib.name,
  extra: [{ name: 'search', isRequired: false }],
}));

// The manifest tells Stremio what this add-on offers. When it changes (a library added or renamed,
// a new label, a new version) the add-on has to be removed and installed again in Stremio.
const builder = new addonBuilder({
  id: 'local.nas.library',
  version: '4.1.0',
  name: 'Local',
  description: 'Plays my own films and series from the NAS',
  resources: [
    'catalog',
    { name: 'meta', types: ['movie'], idPrefixes: ['nas:'] },                    // only our own items
    { name: 'stream', types: ['movie', 'series'], idPrefixes: ['tt', 'nas:'] },
    { name: 'subtitles', types: ['movie', 'series'], idPrefixes: ['tt', 'nas:'] },
  ],
  types: ['movie', 'series'],
  catalogs,
});

// Catalog: the list of items of one library (the catalog id is the library name).
builder.defineCatalogHandler(({ type, id, extra }) => {
  const q = ((extra && extra.search) || '').toLowerCase();
  const source = type === 'series' ? seriesIndex : index;
  const metas = Object.values(source)
    .filter((v) => v.libs.includes(id))   // only the items that live in this library
    .map((v) => ({ ...v.meta, type }))
    .filter((m) => m.name && m.name.toLowerCase().includes(q))
    .sort((a, b) => (Boolean(a.poster) - Boolean(b.poster))   // items without a poster (unknown) first
                    || a.name.localeCompare(b.name));
  return Promise.resolve({ metas });
});

// Metadata is asked from us only for our own "nas:" items. IMDb items get theirs from Cinemeta.
builder.defineMetaHandler(({ id }) => {
  const entry = index[id];
  if (!entry) return Promise.resolve({ meta: {} });
  return Promise.resolve({ meta: {
    ...entry.meta,
    type: 'movie',
    description: 'Not matched to IMDb. File: ' + path.basename(entry.files[0] || ''),
  } });
});

// The files that belong to a Stremio id: "tt123" or "nas:..." for a film, "tt123:1:2" for an episode.
function refsFor(type, id) {
  if (type === 'series') {
    const [imdb, season, episode] = id.split(':');
    const entry = seriesIndex[imdb];
    return (entry && entry.episodes[`${Number(season)}:${Number(episode)}`]) || [];
  }
  return (index[id] && index[id].files) || [];
}

// Streams: one stream per file, pointing at the URL that the web server serves.
builder.defineStreamHandler(({ type, id }) => {
  const streams = refsFor(type, id).map((ref) => ({
    title: 'NAS\n' + ref.split('/').slice(-2).join(' / '),   // "folder / file name"
    url: toUrl(ref),
    behaviorHints: { filename: path.basename(ref) },   // lets Stremio pass the file name on to the subtitles request
  }));
  return Promise.resolve({ streams });
});

// Subtitles: the .srt files next to the video that is playing.
builder.defineSubtitlesHandler(({ type, id, extra }) => {
  let refs = refsFor(type, id);
  if (extra && extra.filename) {   // when Stremio says which file is playing, offer only its subtitles
    const same = refs.filter((r) => path.basename(r) === extra.filename);
    if (same.length) refs = same;
  }
  const subtitles = [];
  for (const ref of refs) {
    for (const s of subsIndex[ref] || []) subtitles.push({ id: s.ref, url: toUrl(s.ref), lang: s.lang });
  }
  return Promise.resolve({ subtitles });
});

// Start the add-on. Stremio reaches it through the web server (Caddy) in front of it.
serveHTTP(builder.getInterface(), { port: PORT });
