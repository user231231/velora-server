'use strict';
// Velora-Server: speichert Nutzer, Workouts, Strecken, Favoriten und Fahrten.
// Keine externen Abhängigkeiten, nur Node.js (>= 18). Kein Passwortschutz: nur im Heimnetz betreiben.

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { builtInWorkouts, exampleRoutes, EXAMPLE_FOLDER } = require('./seed');
const { fitToWorkout, FitError } = require('./fit');
const { createUpdater } = require('./appupdate');
const { DURATION_CATS, TYPE_CATS, TYPE_IDS, DURATION_IDS, durationCat, autoType } = require('./classify');

const MAX_BODY = 40 * 1024 * 1024;
const ID_RE = /^[A-Za-z0-9_-]{1,80}$/;
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const newId = (prefix) => `${prefix}_${Date.now().toString(36)}${crypto.randomBytes(3).toString('hex')}`;

function haversine(lat1, lon1, lat2, lon2) {
  const r = 6371000;
  const toRad = (d) => (d * Math.PI) / 180;
  const dp = toRad(lat2 - lat1);
  const dl = toRad(lon2 - lon1);
  const a = Math.sin(dp / 2) ** 2 + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dl / 2) ** 2;
  return 2 * r * Math.asin(Math.min(1, Math.sqrt(a)));
}

function routeStats(lat, lon, ele) {
  let length = 0;
  for (let i = 1; i < lat.length; i++) length += haversine(lat[i - 1], lon[i - 1], lat[i], lon[i]);
  // Höhe leicht glätten, damit Rauschen den Anstieg nicht aufbläht.
  const sm = ele.map((_, i) => {
    let s = 0, c = 0;
    for (let j = Math.max(0, i - 3); j <= Math.min(ele.length - 1, i + 3); j++) { s += ele[j]; c++; }
    return s / c;
  });
  let ascent = 0;
  for (let i = 1; i < sm.length; i++) if (sm[i] > sm[i - 1]) ascent += sm[i] - sm[i - 1];
  return { length: Math.round(length), ascent: Math.round(ascent) };
}

function parseGpx(text) {
  const lat = [], lon = [], ele = [];
  let last = 0;
  for (const m of text.matchAll(/<trkpt\b([^>]*)>([\s\S]*?)<\/trkpt>/g)) {
    const la = /lat="([^"]+)"/.exec(m[1]), lo = /lon="([^"]+)"/.exec(m[1]);
    if (!la || !lo) continue;
    const e = /<ele>([^<]+)<\/ele>/.exec(m[2]);
    if (e && Number.isFinite(Number(e[1]))) last = Number(e[1]);
    lat.push(+Number(la[1]).toFixed(6)); lon.push(+Number(lo[1]).toFixed(6)); ele.push(+last.toFixed(1));
  }
  return { lat, lon, ele };
}

function createApp({ dataDir, webDir, brouterUrl, seedExamples = true, github = {} }) {
  const dirs = {
    routes: path.join(dataDir, 'routes'),
    rides: path.join(dataDir, 'rides'),
  };
  for (const d of [dataDir, dirs.routes, dirs.rides]) fs.mkdirSync(d, { recursive: true });

  const file = (name) => path.join(dataDir, name);
  const readJson = (p, fallback) => {
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      return fallback;
    }
  };
  const writeJson = (p, data) => {
    const tmp = `${p}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data));
    fs.renameSync(tmp, p);
  };

  // ---- Startdaten ----
  if (!fs.existsSync(file('users.json'))) {
    const mk = (n) => ({
      id: newId('u'), name: `Fahrer ${n}`, ftp: 200, riderKg: 75, bikeKg: 9, gradeFactor: 1,
      favorites: { workouts: [], routes: [] },
    });
    writeJson(file('users.json'), [mk(1), mk(2)]);
  }
  if (!fs.existsSync(file('workouts.json'))) writeJson(file('workouts.json'), builtInWorkouts());

  const ICONS = ['bike', 'mountain', 'bolt', 'flame', 'star', 'heart', 'sun', 'leaf', 'rocket', 'paw', 'trophy', 'coffee'];
  const COLORS = ['#2979FF', '#00BFA5', '#FF6D00', '#D500F9', '#FFC400', '#F50057', '#76FF03', '#00B8D4'];
  // Alte Nutzer ohne Icon bekommen einen stabilen Standard nach Position.
  const users = () => readJson(file('users.json'), []).map((u, i) => ({
    ...u, icon: u.icon || ICONS[i % ICONS.length], color: u.color || COLORS[i % COLORS.length],
  }));
  const workouts = () => readJson(file('workouts.json'), []);
  const categories = () => readJson(file('categories.json'), []);
  const plans = () => readJson(file('plans.json'), []);
  const progress = () => readJson(file('planprogress.json'), {});

  const findUser = (id) => {
    const list = users();
    const u = list.find((x) => x.id === id);
    if (!u) throw new HttpError(404, 'Nutzer nicht gefunden');
    return { list, user: u };
  };
  const checkId = (id) => {
    if (!ID_RE.test(id || '')) throw new HttpError(400, 'Ungültige ID');
    return id;
  };

  // ---- Validierung ----
  const num = (v, min, max, name) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new HttpError(400, `${name} muss zwischen ${min} und ${max} liegen`);
    return n;
  };
  const text = (v, name, max = 120) => {
    const s = String(v ?? '').trim();
    if (!s) throw new HttpError(400, `${name} fehlt`);
    return s.slice(0, max);
  };

  function cleanWorkout(body, id, builtIn, source, typeOverride) {
    if (!body || !Array.isArray(body.steps) || body.steps.length === 0 || body.steps.length > 500) {
      throw new HttpError(400, 'Workout braucht 1 bis 500 Abschnitte');
    }
    const w = {
      id,
      name: text(body.name, 'Name'),
      description: String(body.description ?? '').slice(0, 500),
      builtIn,
      steps: body.steps.map((s) => ({
        s: Math.round(num(s.s, 1, 86400, 'Dauer')),
        a: num(s.a, 10, 300, 'Start-%'),
        b: num(s.b ?? s.a, 10, 300, 'Ende-%'),
        l: String(s.l ?? '').slice(0, 60),
      })),
    };
    if (source) w.source = String(source).slice(0, 200);
    if (typeOverride && TYPE_IDS.has(typeOverride)) w.typeOverride = typeOverride;
    return w;
  }
  // Antwortform: Einordnung (type = wirksame Art, autoType = Regel, pinned = manuell festgelegt) und Dauerkategorie.
  const decorate = (w) => {
    const { typeOverride, ...rest } = w;
    const auto = autoType(w.steps);
    const type = typeOverride || auto;
    return { ...rest, type, autoType: auto, pinned: !!typeOverride, durationCat: type === 'other' ? null : durationCat(w.steps) };
  };
  // Inhalt eines Workouts ohne Namen: gleiche Abschnitte = gleiches Training.
  const contentKey = (steps) => JSON.stringify(steps.map((s) => [s.s, Math.round(s.a * 10) / 10, Math.round(s.b * 10) / 10]));

  // Ordner: reine Namen, leer = ohne Ordner
  const folderName = (v) => {
    const s = String(v ?? '').trim();
    if (s.includes('/') || s.length > 60) throw new HttpError(400, 'Ordnername ungültig (max. 60 Zeichen, kein „/“)');
    return s;
  };
  const folderList = () => readJson(file('folders.json'), []);
  const allRoutes = () => fs.readdirSync(dirs.routes).filter((f) => f.endsWith('.json'))
    .map((f) => readJson(path.join(dirs.routes, f), null)).filter(Boolean);
  const allFolders = () => {
    const set = new Set(folderList());
    for (const r of allRoutes()) if (r.folder) set.add(r.folder);
    return [...set].sort((a, b) => a.localeCompare(b, 'de'));
  };
  const addFolder = (name) => {
    const list = folderList();
    if (name && !list.includes(name)) { list.push(name); writeJson(file('folders.json'), list); }
  };

  function cleanRoute(body, id) {
    const { lat, lon, ele } = body || {};
    if (![lat, lon, ele].every(Array.isArray) || lat.length < 2 || lat.length !== lon.length || lat.length !== ele.length) {
      throw new HttpError(400, 'Strecke braucht gleich lange Listen lat, lon, ele mit mindestens 2 Punkten');
    }
    if (lat.length > 200000) throw new HttpError(400, 'Strecke hat zu viele Punkte');
    const L = lat.map(Number), O = lon.map(Number), E = ele.map(Number);
    if ([...L, ...O, ...E].some((v) => !Number.isFinite(v))) throw new HttpError(400, 'Ungültige Koordinaten');
    if (L.some((v) => v < -90 || v > 90) || O.some((v) => v < -180 || v > 180)) throw new HttpError(400, 'Koordinaten außerhalb des Bereichs');
    return { id, name: text(body.name, 'Name'), folder: folderName(body.folder), lat: L, lon: O, ele: E, ...routeStats(L, O, E), createdAt: Date.now() };
  }

  const routeMeta = (r) => ({ id: r.id, name: r.name, folder: r.folder || '', length: r.length, ascent: r.ascent, createdAt: r.createdAt });
  const routeFile = (id) => path.join(dirs.routes, `${checkId(id)}.json`);

  // ---- Handler ----
  const routes = [];
  const route = (method, pattern, handler) => {
    const keys = [];
    const re = new RegExp('^' + pattern.replace(/:(\w+)/g, (_, k) => { keys.push(k); return '([^/]+)'; }) + '$');
    routes.push({ method, re, keys, handler });
  };

  route('GET', '/api/health', () => ({ ok: true }));

  // App-Update aus GitHub-Releases (nur mit GITHUB_TOKEN)
  const updater = createUpdater({
    dataDir,
    token: github.token,
    repo: github.repo || 'user231231/velora-app',
    api: github.api,
    fetchImpl: github.fetch,
  });
  route('GET', '/api/app/latest', async () => {
    if (!updater.configured) return { configured: false };
    try {
      const i = await updater.latest(true);
      return i ? { configured: true, build: i.build, name: i.name, size: i.size, publishedAt: i.publishedAt } : { configured: true, build: null };
    } catch (e) {
      throw new HttpError(502, `GitHub nicht erreichbar: ${e.message}`);
    }
  });
  route('GET', '/api/app/apk', async () => {
    if (!updater.configured) throw new HttpError(404, 'Kein GITHUB_TOKEN am Server gesetzt');
    let a;
    try { a = await updater.apk(); } catch (e) { throw new HttpError(502, e.message); }
    if (!a) throw new HttpError(404, 'Kein Release mit APK gefunden');
    return { file: a.file, size: a.size, type: 'application/vnd.android.package-archive', filename: `velora-${a.build}.apk` };
  });

  // Nutzer
  route('GET', '/api/users', () => users().map(({ favorites, ...u }) => u));
  route('POST', '/api/users', ({ body }) => {
    const list = users();
    if (list.length >= 20) throw new HttpError(400, 'Maximal 20 Nutzer');
    const u = {
      id: newId('u'), name: text(body?.name, 'Name', 40), ftp: 200, riderKg: 75, bikeKg: 9, gradeFactor: 1,
      icon: ICONS[list.length % ICONS.length], color: COLORS[list.length % COLORS.length],
      favorites: { workouts: [], routes: [] },
    };
    list.push(u);
    writeJson(file('users.json'), list);
    return u;
  });
  route('GET', '/api/users/:id', ({ params }) => findUser(checkId(params.id)).user);
  route('PUT', '/api/users/:id', ({ params, body }) => {
    const { list, user } = findUser(checkId(params.id));
    if (body.name !== undefined) user.name = text(body.name, 'Name', 40);
    if (body.ftp !== undefined) user.ftp = Math.round(num(body.ftp, 50, 600, 'FTP'));
    if (body.riderKg !== undefined) user.riderKg = num(body.riderKg, 30, 200, 'Körpergewicht');
    if (body.bikeKg !== undefined) user.bikeKg = num(body.bikeKg, 5, 30, 'Radgewicht');
    if (body.gradeFactor !== undefined) user.gradeFactor = num(body.gradeFactor, 0.1, 1, 'Steigungsfaktor');
    if (body.restingHr !== undefined) {
      if (body.restingHr === null || body.restingHr === '') delete user.restingHr;
      else user.restingHr = Math.round(num(body.restingHr, 30, 120, 'Ruhepuls'));
    }
    if (body.icon !== undefined) {
      if (!ICONS.includes(body.icon)) throw new HttpError(400, 'Unbekanntes Icon');
      user.icon = body.icon;
    }
    if (body.color !== undefined) {
      if (!/^#[0-9A-Fa-f]{6}$/.test(String(body.color))) throw new HttpError(400, 'Farbe muss wie #2979FF aussehen');
      user.color = String(body.color).toUpperCase();
    }
    writeJson(file('users.json'), list);
    return user;
  });
  route('DELETE', '/api/users/:id', ({ params }) => {
    const { list } = findUser(checkId(params.id));
    if (list.length <= 1) throw new HttpError(400, 'Der letzte Nutzer kann nicht gelöscht werden');
    writeJson(file('users.json'), list.filter((u) => u.id !== params.id));
    fs.rmSync(path.join(dirs.rides, params.id), { recursive: true, force: true });
    fs.rmSync(path.join(dataDir, 'achievements', `${params.id}.json`), { force: true });
    const pr = progress();
    if (pr[params.id]) { delete pr[params.id]; writeJson(file('planprogress.json'), pr); }
    return { ok: true };
  });

  // Favoriten
  const favKind = (k) => {
    if (k !== 'workouts' && k !== 'routes') throw new HttpError(400, 'Art muss workouts oder routes sein');
    return k;
  };
  route('PUT', '/api/users/:id/favorites/:kind/:itemId', ({ params }) => {
    const { list, user } = findUser(checkId(params.id));
    const kind = favKind(params.kind);
    const itemId = checkId(params.itemId);
    if (!user.favorites[kind].includes(itemId)) user.favorites[kind].push(itemId);
    writeJson(file('users.json'), list);
    return user.favorites;
  });
  route('DELETE', '/api/users/:id/favorites/:kind/:itemId', ({ params }) => {
    const { list, user } = findUser(checkId(params.id));
    const kind = favKind(params.kind);
    user.favorites[kind] = user.favorites[kind].filter((x) => x !== params.itemId);
    writeJson(file('users.json'), list);
    return user.favorites;
  });

  // Workouts (gemeinsame Bibliothek)
  route('GET', '/api/workout-categories', () => [...DURATION_CATS, ...TYPE_CATS]);
  route('GET', '/api/workouts', () => workouts().map(decorate));
  route('POST', '/api/workouts', ({ body }) => {
    const list = workouts();
    const w = cleanWorkout(body, newId('w'), false, undefined, body && body.type);
    list.push(w);
    writeJson(file('workouts.json'), list);
    return decorate(w);
  });
  // Workout aus einer FIT-Datei (Garmin-Workout). Eine Datei je Aufruf, die Weboberfläche ruft mehrfach auf.
  route('POST', '/api/workouts/import-fit', ({ query, rawBody }) => {
    const ftp = Number(query.get('ftp'));
    let parsed;
    try {
      parsed = fitToWorkout(rawBody || Buffer.alloc(0), {
        ftp: Number.isFinite(ftp) && ftp >= 50 && ftp <= 600 ? ftp : 200,
        fallbackName: (query.get('name') || 'Importiertes Workout').replace(/\.fit$/i, '').slice(0, 80),
      });
    } catch (e) {
      if (e instanceof FitError) throw new HttpError(400, e.message);
      throw e;
    }
    const list = workouts();
    const fileName = (query.get('name') || '').slice(0, 200);
    const w = cleanWorkout({ name: parsed.name.slice(0, 80) || 'Importiertes Workout', description: 'Import aus FIT-Datei', steps: parsed.steps }, newId('w'), false, fileName);
    // Duplikat-Prüfung: gleicher Inhalt = schon vorhanden (auch unter anderem Namen/Dateinamen).
    const key = contentKey(w.steps);
    const dup = list.find((x) => contentKey(x.steps) === key);
    const catId = query.get('category');
    const assign = (wid) => {
      if (!catId || catId === 'all' || catId === 'fav' || DURATION_IDS.has(catId)) return; // dort gibt es nichts zuzuordnen
      if (TYPE_IDS.has(catId)) {
        // Trainingsart fest vorgeben: gilt vor der automatischen Regel
        const l = workouts();
        const t = l.find((x) => x.id === wid);
        if (t) { t.typeOverride = catId; writeJson(file('workouts.json'), l); }
        return;
      }
      const cats = categories();
      const c = cats.find((x) => x.id === catId);
      if (!c) throw new HttpError(404, 'Kategorie nicht gefunden');
      if (!c.workoutIds.includes(wid)) {
        c.workoutIds.push(wid);
        writeJson(file('categories.json'), cats);
      }
    };
    if (dup) {
      assign(dup.id);
      const cur = workouts().find((x) => x.id === dup.id) || dup;
      return { ...decorate(cur), duplicate: true, warnings: parsed.warnings };
    }
    const sameName = fileName && list.some((x) => x.source === fileName);
    list.push(w);
    writeJson(file('workouts.json'), list);
    assign(w.id);
    const cur = workouts().find((x) => x.id === w.id) || w;
    return { ...decorate(cur), duplicate: false, sameFileName: !!sameName, warnings: parsed.warnings };
  });
  route('PUT', '/api/workouts/:id', ({ params, body }) => {
    const list = workouts();
    const i = list.findIndex((w) => w.id === checkId(params.id));
    if (i < 0) throw new HttpError(404, 'Workout nicht gefunden');
    if (list[i].builtIn) throw new HttpError(403, 'Eingebaute Workouts sind schreibgeschützt. Bitte eine Kopie speichern.');
    list[i] = cleanWorkout(body, list[i].id, false, list[i].source, list[i].typeOverride);
    writeJson(file('workouts.json'), list);
    return decorate(list[i]);
  });
  // Trainingsart manuell festlegen (type) oder zurück auf automatisch (null). Gilt auch für eingebaute Workouts.
  route('PUT', '/api/workouts/:id/type', ({ params, body }) => {
    const list = workouts();
    const w = list.find((x) => x.id === checkId(params.id));
    if (!w) throw new HttpError(404, 'Workout nicht gefunden');
    const t = body && body.type;
    if (t === null || t === undefined || t === '') delete w.typeOverride;
    else if (TYPE_IDS.has(t)) w.typeOverride = t;
    else throw new HttpError(400, 'Unbekannte Trainingsart');
    writeJson(file('workouts.json'), list);
    return decorate(w);
  });
  route('POST', '/api/workouts/bulk-delete', ({ body }) => {
    const ids = new Set(Array.isArray(body && body.ids) ? body.ids.filter((x) => typeof x === 'string') : []);
    const list = workouts();
    const del = list.filter((w) => ids.has(w.id) && !w.builtIn);
    const skipped = list.filter((w) => ids.has(w.id) && w.builtIn).length;
    const gone = new Set(del.map((w) => w.id));
    if (gone.size) {
      writeJson(file('workouts.json'), list.filter((w) => !gone.has(w.id)));
      const us = users();
      for (const u of us) u.favorites.workouts = u.favorites.workouts.filter((x) => !gone.has(x));
      writeJson(file('users.json'), us);
      writeJson(file('categories.json'), categories().map((c) => ({ ...c, workoutIds: c.workoutIds.filter((x) => !gone.has(x)) })));
    }
    return { deleted: gone.size, skippedBuiltIn: skipped };
  });
  route('DELETE', '/api/workouts/:id', ({ params }) => {
    const list = workouts();
    const w = list.find((x) => x.id === checkId(params.id));
    if (!w) throw new HttpError(404, 'Workout nicht gefunden');
    if (w.builtIn) throw new HttpError(403, 'Eingebaute Workouts können nicht gelöscht werden');
    writeJson(file('workouts.json'), list.filter((x) => x.id !== params.id));
    const us = users();
    for (const u of us) u.favorites.workouts = u.favorites.workouts.filter((x) => x !== params.id);
    writeJson(file('users.json'), us);
    const cats = categories();
    if (cats.some((c) => c.workoutIds.includes(params.id))) {
      writeJson(file('categories.json'), cats.map((c) => ({ ...c, workoutIds: c.workoutIds.filter((x) => x !== params.id) })));
    }
    return { ok: true };
  });

  // Eigene Workout-Kategorien mit manueller Zuordnung (gemeinsam für alle Nutzer)
  const cleanCategory = (body, id) => {
    const name = String((body && body.name) || '').trim().slice(0, 60);
    if (!name) throw new HttpError(400, 'Name fehlt');
    const known = new Set(workouts().map((w) => w.id));
    const ids = Array.isArray(body.workoutIds) ? body.workoutIds : [];
    const workoutIds = [...new Set(ids.filter((x) => typeof x === 'string' && known.has(x)))];
    return { id, name, workoutIds };
  };
  route('GET', '/api/categories', () => categories());
  route('POST', '/api/categories', ({ body }) => {
    const list = categories();
    const c = cleanCategory(body, newId('c'));
    list.push(c);
    writeJson(file('categories.json'), list);
    return c;
  });
  route('PUT', '/api/categories/:id', ({ params, body }) => {
    const list = categories();
    const i = list.findIndex((c) => c.id === checkId(params.id));
    if (i < 0) throw new HttpError(404, 'Kategorie nicht gefunden');
    list[i] = cleanCategory(body, list[i].id);
    writeJson(file('categories.json'), list);
    return list[i];
  });
  route('POST', '/api/categories/bulk-delete', ({ body }) => {
    const ids = new Set(Array.isArray(body && body.ids) ? body.ids.filter((x) => typeof x === 'string') : []);
    const list = categories();
    const keep = list.filter((c) => !ids.has(c.id));
    writeJson(file('categories.json'), keep);
    return { deleted: list.length - keep.length };
  });
  route('DELETE', '/api/categories/:id', ({ params }) => {
    const list = categories();
    if (!list.some((c) => c.id === checkId(params.id))) throw new HttpError(404, 'Kategorie nicht gefunden');
    writeJson(file('categories.json'), list.filter((c) => c.id !== params.id));
    return { ok: true };
  });

  // Strecken (gemeinsame Bibliothek)
  // ---- Trainingspläne: geordnete Abfolge vorhandener Workouts, für alle sichtbar, Fortschritt je Nutzer ----
  const normName = (t) => String(t || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const stripLead = (t) => normName(t).replace(/^(?:woche|tag|week|day)\s*\d+\s*[:\-–.]\s*/, '').replace(/^\d+\s*[.):\-–]\s*/, '').trim();
  const matchWorkout = (rawName, list) => {
    const n = normName(rawName);
    const stripped = stripLead(rawName);
    let hits = list.filter((w) => normName(w.name) === n);
    if (!hits.length && stripped) hits = list.filter((w) => normName(w.name) === stripped);
    if (hits.length) return { match: hits.length > 1 ? 'ambiguous' : 'exact', hits };
    const key = stripped || n;
    hits = key.length >= 3 ? list.filter((w) => normName(w.name).includes(key) || key.includes(normName(w.name))) : [];
    if (hits.length === 1) return { match: 'fuzzy', hits };
    if (hits.length > 1) return { match: 'ambiguous', hits };
    const tokens = key.split(/[^a-zäöüß0-9]+/).filter((x) => x.length >= 3);
    const cand = list.filter((w) => tokens.some((t) => normName(w.name).includes(t))).slice(0, 5);
    return { match: 'none', hits: cand };
  };
  const PLAN_HEAD_RE = /^(name|plan|untertitel|subtitle|beschreibung|description|tags|stufe|level|wochen|weeks|stunden pro woche|stunden\/woche|stunden|hours per week|hours\/week)\s*:\s*(.*)$/i;
  const cleanTags = (arr) => [...new Set((Array.isArray(arr) ? arr : []).map((t) => String(t).trim().slice(0, 30)).filter(Boolean))].slice(0, 8);
  // Zahl aus "4", "4 Wochen", "1,5 hours" -> Zahl im Bereich, sonst null
  const cleanNum = (v, min, max, int) => {
    const m = /-?\d+(?:[.,]\d+)?/.exec(String(v ?? ''));
    if (!m) return null;
    let n = Number(m[0].replace(',', '.'));
    if (!Number.isFinite(n) || n < min || n > max) return null;
    if (int) n = Math.round(n); else n = Math.round(n * 10) / 10;
    return n;
  };
  // Textliste -> Vorschau. Je Zeile ein Workout-Name, optional " | Notiz". "# Woche 1" setzt einen Abschnitt, Leerzeilen werden ignoriert.
  route('POST', '/api/plans/parse', ({ body }) => {
    const textIn = String((body && body.text) || '');
    if (textIn.length > 200000) throw new HttpError(400, 'Text zu lang');
    const list = workouts();
    const entries = [];
    let section = '';
    const meta = { name: '', subtitle: '', description: '', tags: [], level: '', weeks: null, hoursPerWeek: null };
    for (const raw of textIn.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line) continue;
      // Kopfzeilen vor dem ersten Workout: "Name: …" / "Beschreibung: …"
      const head = !entries.length && PLAN_HEAD_RE.exec(line);
      if (head) {
        const key = head[1].toLowerCase().replace(/\s+/g, ' ');
        const val = head[2].trim();
        if (key === 'beschreibung' || key === 'description') meta.description = val.slice(0, 500);
        else if (key === 'name' || key === 'plan') meta.name = val.slice(0, 80);
        else if (key === 'untertitel' || key === 'subtitle') meta.subtitle = val.slice(0, 120);
        else if (key === 'tags') meta.tags = cleanTags(val.split(/[,;]/));
        else if (key === 'stufe' || key === 'level') meta.level = val.slice(0, 30);
        else if (key === 'wochen' || key === 'weeks') meta.weeks = cleanNum(val, 1, 104, true);
        else meta.hoursPerWeek = cleanNum(val, 0.1, 60, false);
        continue;
      }
      if (line.startsWith('#')) { section = line.replace(/^#+\s*/, '').slice(0, 60); continue; }
      const [namePart, ...rest] = line.split(/\s+\|\s+/);
      const name = namePart.trim();
      const note = rest.join(' | ').trim().slice(0, 200);
      const { match, hits } = matchWorkout(name, list);
      const first = match === 'none' ? null : hits[0];
      entries.push({
        line, name, note, section, match,
        workoutId: first ? first.id : null,
        workoutName: first ? first.name : null,
        candidates: hits.map((w) => ({ id: w.id, name: w.name })),
      });
      if (entries.length > 500) throw new HttpError(400, 'Zu viele Zeilen (höchstens 500)');
    }
    return { ...meta, entries };
  });
  const cleanPlan = (body, id) => {
    const name = text(body && body.name, 'Name', 80);
    const known = new Set(workouts().map((w) => w.id));
    if (!Array.isArray(body.entries) || !body.entries.length) throw new HttpError(400, 'Der Plan braucht mindestens ein Workout');
    if (body.entries.length > 500) throw new HttpError(400, 'Zu viele Einträge (höchstens 500)');
    const entries = body.entries.map((e) => {
      if (!e || !known.has(e.workoutId)) throw new HttpError(400, 'Workout nicht gefunden');
      return {
        id: typeof e.id === 'string' && ID_RE.test(e.id) ? e.id : newId('e'),
        workoutId: e.workoutId,
        note: String(e.note || '').slice(0, 200),
        section: String(e.section || '').slice(0, 60),
      };
    });
    return {
      id,
      name,
      subtitle: String(body.subtitle || '').trim().slice(0, 120),
      description: String(body.description || '').slice(0, 500),
      tags: cleanTags(body.tags),
      level: String(body.level || '').trim().slice(0, 30),
      weeks: cleanNum(body.weeks, 1, 104, true),
      hoursPerWeek: cleanNum(body.hoursPerWeek, 0.1, 60, false),
      entries,
    };
  };
  const planView = (pl) => {
    const byId = new Map(workouts().map((w) => [w.id, w]));
    let seconds = 0;
    const entries = pl.entries.map((e) => {
      const w = byId.get(e.workoutId);
      if (w) seconds += w.steps.reduce((a, x) => a + x.s, 0);
      return { ...e, missing: !w };
    });
    return { ...pl, entries, seconds };
  };
  route('GET', '/api/plans', () => plans().map(planView));
  route('POST', '/api/plans', ({ body }) => {
    const list = plans();
    const pl = cleanPlan(body, newId('p'));
    list.push(pl);
    writeJson(file('plans.json'), list);
    return planView(pl);
  });
  route('PUT', '/api/plans/:id', ({ params, body }) => {
    const list = plans();
    const i = list.findIndex((x) => x.id === checkId(params.id));
    if (i < 0) throw new HttpError(404, 'Plan nicht gefunden');
    list[i] = cleanPlan(body, list[i].id);
    writeJson(file('plans.json'), list);
    return planView(list[i]);
  });
  route('DELETE', '/api/plans/:id', ({ params }) => {
    const list = plans();
    if (!list.some((x) => x.id === checkId(params.id))) throw new HttpError(404, 'Plan nicht gefunden');
    writeJson(file('plans.json'), list.filter((x) => x.id !== params.id));
    const pr = progress();
    for (const u of Object.values(pr)) {
      if (u.active === params.id) u.active = null;
      delete (u.done || {})[params.id];
    }
    writeJson(file('planprogress.json'), pr);
    return { ok: true };
  });
  // Fortschritt je Nutzer: aktiver Plan und erledigte Einträge
  const userProgress = (uid) => {
    const pr = progress();
    const known = new Map(plans().map((x) => [x.id, new Set(x.entries.map((e) => e.id))]));
    const mine = pr[uid] || { active: null, done: {} };
    const done = {};
    for (const [pid, ids] of Object.entries(mine.done || {})) {
      if (known.has(pid)) done[pid] = ids.filter((x) => known.get(pid).has(x));
    }
    return { all: pr, active: known.has(mine.active) ? mine.active : null, done };
  };
  const saveProgress = (uid, active, done) => {
    const pr = progress();
    pr[uid] = { active, done };
    writeJson(file('planprogress.json'), pr);
  };
  route('GET', '/api/users/:id/plan-progress', ({ params }) => {
    findUser(checkId(params.id));
    const { active, done } = userProgress(params.id);
    return { active, done };
  });
  route('PUT', '/api/users/:id/active-plan', ({ params, body }) => {
    findUser(checkId(params.id));
    const pid = body && body.planId ? checkId(body.planId) : null;
    if (pid && !plans().some((x) => x.id === pid)) throw new HttpError(404, 'Plan nicht gefunden');
    const { done } = userProgress(params.id);
    saveProgress(params.id, pid, done);
    return { active: pid, done };
  });
  route('PUT', '/api/users/:id/plan-progress/:planId/:entryId', ({ params, body }) => {
    findUser(checkId(params.id));
    const pl = plans().find((x) => x.id === checkId(params.planId));
    if (!pl) throw new HttpError(404, 'Plan nicht gefunden');
    if (!pl.entries.some((e) => e.id === params.entryId)) throw new HttpError(404, 'Eintrag nicht gefunden');
    const { active, done } = userProgress(params.id);
    const set = new Set(done[pl.id] || []);
    if (body && body.done === false) set.delete(params.entryId); else set.add(params.entryId);
    done[pl.id] = [...set];
    saveProgress(params.id, active, done);
    return { active, done };
  });
  route('DELETE', '/api/users/:id/plan-progress/:planId', ({ params }) => {
    findUser(checkId(params.id));
    const { active, done } = userProgress(params.id);
    delete done[checkId(params.planId)];
    saveProgress(params.id, active, done);
    return { active, done };
  });

  route('GET', '/api/routes', () =>
    fs.readdirSync(dirs.routes)
      .filter((f) => f.endsWith('.json'))
      .map((f) => readJson(path.join(dirs.routes, f), null))
      .filter(Boolean)
      .map(routeMeta)
      .sort((a, b) => b.createdAt - a.createdAt));
  route('POST', '/api/routes', ({ body }) => {
    const r = cleanRoute(body, newId('r'));
    addFolder(r.folder);
    writeJson(routeFile(r.id), r);
    return routeMeta(r);
  });
  route('GET', '/api/routes/:id', ({ params }) => {
    const r = readJson(routeFile(params.id), null);
    if (!r) throw new HttpError(404, 'Strecke nicht gefunden');
    return r;
  });
  route('PUT', '/api/routes/:id', ({ params, body }) => {
    const r = readJson(routeFile(params.id), null);
    if (!r) throw new HttpError(404, 'Strecke nicht gefunden');
    if (body?.name !== undefined) r.name = text(body.name, 'Name');
    if (body?.folder !== undefined) { r.folder = folderName(body.folder); addFolder(r.folder); }
    writeJson(routeFile(params.id), r);
    return routeMeta(r);
  });
  route('DELETE', '/api/routes/:id', ({ params }) => {
    const p = routeFile(params.id);
    if (!fs.existsSync(p)) throw new HttpError(404, 'Strecke nicht gefunden');
    fs.unlinkSync(p);
    const us = users();
    for (const u of us) u.favorites.routes = u.favorites.routes.filter((x) => x !== params.id);
    writeJson(file('users.json'), us);
    return { ok: true };
  });

  // Virtuelle Strecken (Einstellungen, aus denen die App die Strecke erzeugt)
  const TERRAINS = ['flat', 'hills', 'mountains', 'mixed'];
  const worldsFile = () => file('worlds.json');
  const worlds = () => readJson(worldsFile(), []);
  function cleanWorld(body, id) {
    if (!TERRAINS.includes(body?.terrain)) throw new HttpError(400, 'Gelände muss flat, hills, mountains oder mixed sein');
    const kind = body.kind === 'time' ? 'time' : 'length';
    const value = kind === 'time' ? num(body.value, 5, 600, 'Dauer (Minuten)') : num(body.value, 2000, 300000, 'Länge (m)');
    return {
      id, name: text(body.name, 'Name'), terrain: body.terrain, kind, value: Math.round(value),
      seed: Math.round(num(body.seed ?? 1, 0, 2147483646, 'Startwert')), createdAt: Date.now(),
    };
  }
  route('GET', '/api/worlds', () => worlds());
  route('POST', '/api/worlds', ({ body }) => {
    const list = worlds();
    if (list.length >= 200) throw new HttpError(400, 'Maximal 200 virtuelle Strecken');
    const w = cleanWorld(body, newId('w'));
    list.push(w);
    writeJson(worldsFile(), list);
    return w;
  });
  route('PUT', '/api/worlds/:id', ({ params, body }) => {
    const list = worlds();
    const i = list.findIndex((x) => x.id === checkId(params.id));
    if (i < 0) throw new HttpError(404, 'Virtuelle Strecke nicht gefunden');
    list[i] = { ...cleanWorld({ ...list[i], ...body }, list[i].id), createdAt: list[i].createdAt };
    writeJson(worldsFile(), list);
    return list[i];
  });
  route('DELETE', '/api/worlds/:id', ({ params }) => {
    const list = worlds();
    if (!list.some((x) => x.id === checkId(params.id))) throw new HttpError(404, 'Virtuelle Strecke nicht gefunden');
    writeJson(worldsFile(), list.filter((x) => x.id !== params.id));
    return { ok: true };
  });

  // Ordner für Strecken (gemeinsam für alle Nutzer)
  route('GET', '/api/folders', () => allFolders());
  route('POST', '/api/folders', ({ body }) => {
    const name = folderName(text(body?.name, 'Name'));
    addFolder(name);
    return allFolders();
  });
  route('PUT', '/api/folders/:name', ({ params, body }) => {
    const from = params.name, to = folderName(text(body?.name, 'Name'));
    if (!allFolders().includes(from)) throw new HttpError(404, 'Ordner nicht gefunden');
    if (to !== from && allFolders().includes(to)) throw new HttpError(409, 'Ordner gibt es schon');
    writeJson(file('folders.json'), folderList().map((f) => (f === from ? to : f)));
    for (const r of allRoutes()) if (r.folder === from) { r.folder = to; writeJson(routeFile(r.id), r); }
    return allFolders();
  });
  route('DELETE', '/api/folders/:name', ({ params }) => {
    const name = params.name;
    if (!allFolders().includes(name)) throw new HttpError(404, 'Ordner nicht gefunden');
    writeJson(file('folders.json'), folderList().filter((f) => f !== name));
    for (const r of allRoutes()) if (r.folder === name) { r.folder = ''; writeJson(routeFile(r.id), r); }
    return allFolders();
  });

  // Routing-Proxy (BRouter), damit der Browser keine CORS-Probleme hat
  route('GET', '/api/brouter', async ({ query }) => {
    const lonlats = String(query.get('lonlats') || '');
    if (!/^-?[\d.]+,-?[\d.]+(\|-?[\d.]+,-?[\d.]+)+$/.test(lonlats)) throw new HttpError(400, 'Ungültige Wegpunkte');
    const profile = ['fastbike', 'trekking', 'gravel'].includes(query.get('profile')) ? query.get('profile') : 'fastbike';
    const url = `${brouterUrl}?lonlats=${encodeURIComponent(lonlats)}&profile=${profile}&alternativeidx=0&format=gpx`;
    const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
    const body = await res.text();
    if (!res.ok || !body.includes('<trkpt')) throw new HttpError(502, `Routing fehlgeschlagen: ${body.slice(0, 120)}`);
    return { raw: body, type: 'application/gpx+xml; charset=utf-8' };
  });

  // Fahrten
  const rideDir = (uid) => path.join(dirs.rides, checkId(uid));
  route('GET', '/api/users/:id/rides', ({ params }) => {
    findUser(checkId(params.id));
    const dir = rideDir(params.id);
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => f.endsWith('.json'))
      .map((f) => readJson(path.join(dir, f), null))
      .filter(Boolean)
      .sort((a, b) => b.date - a.date);
  });
  route('POST', '/api/users/:id/rides', ({ params, query, rawBody }) => {
    findUser(checkId(params.id));
    if (!rawBody || rawBody.length < 14 || rawBody.subarray(8, 12).toString('latin1') !== '.FIT') {
      throw new HttpError(400, 'Keine gültige FIT-Datei');
    }
    const dir = rideDir(params.id);
    fs.mkdirSync(dir, { recursive: true });
    const id = newId('ride');
    const n = (k) => (query.has(k) && Number.isFinite(Number(query.get(k))) ? Number(query.get(k)) : null);
    const meta = {
      id,
      date: n('date') ?? Date.now(),
      durationS: n('durationS'),
      distanceM: n('distanceM'),
      avgPower: n('avgPower'),
      workout: (query.get('workout') || '').slice(0, 120),
      route: (query.get('route') || '').slice(0, 120),
      bytes: rawBody.length,
    };
    fs.writeFileSync(path.join(dir, `${id}.fit`), rawBody);
    writeJson(path.join(dir, `${id}.json`), meta);
    return meta;
  });
  route('GET', '/api/users/:id/rides/:rid/fit', ({ params }) => {
    const p = path.join(rideDir(params.id), `${checkId(params.rid)}.fit`);
    if (!fs.existsSync(p)) throw new HttpError(404, 'Fahrt nicht gefunden');
    return { raw: fs.readFileSync(p), type: 'application/octet-stream', filename: `${params.rid}.fit` };
  });
  route('DELETE', '/api/users/:id/rides/:rid', ({ params }) => {
    const base = path.join(rideDir(params.id), checkId(params.rid));
    if (!fs.existsSync(`${base}.json`)) throw new HttpError(404, 'Fahrt nicht gefunden');
    fs.rmSync(`${base}.json`, { force: true });
    fs.rmSync(`${base}.fit`, { force: true });
    return { ok: true };
  });

  // Erfolge: Die App wertet lokal aus und gleicht hier ab. Der Server vereinigt nur (Union), er bewertet nicht neu.
  // Zustand je Nutzer: Einheiten-Kennzahlen (nach session_id), Vergaben (nach Schlüssel), angezeigte Meldungen, FTP-Ereignisse.
  const achFile = (uid) => path.join(dataDir, 'achievements', `${checkId(uid)}.json`);
  const emptyAch = () => ({ sessions: {}, awards: {}, shown: [], ftpEvents: [], catalogVersion: 0 });
  const readAch = (uid) => ({ ...emptyAch(), ...readJson(achFile(uid), {}) });
  route('GET', '/api/users/:id/achievements', ({ params }) => {
    findUser(checkId(params.id));
    return readAch(params.id);
  });
  route('POST', '/api/users/:id/achievements', ({ params, body }) => {
    findUser(checkId(params.id));
    const st = readAch(params.id);
    const b = body && typeof body === 'object' ? body : {};
    const obj = (v) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {});
    for (const [id, s] of Object.entries(obj(b.sessions))) {
      if (ID_RE.test(id) && s && typeof s === 'object' && !st.sessions[id]) st.sessions[id] = s; // Einheiten ändern sich nie
    }
    for (const [key, a] of Object.entries(obj(b.awards))) {
      if (typeof key === 'string' && key.length <= 120 && a && typeof a === 'object' && !st.awards[key]) st.awards[key] = a; // Vergaben werden nie entzogen
    }
    const shown = new Set(st.shown);
    for (const k of Array.isArray(b.shown) ? b.shown : []) if (typeof k === 'string' && k.length <= 120) shown.add(k);
    st.shown = [...shown];
    const ev = new Map(st.ftpEvents.map((e) => [`${e.t}|${e.ftp}|${e.source}`, e]));
    for (const e of Array.isArray(b.ftpEvents) ? b.ftpEvents : []) {
      if (e && Number.isFinite(e.t) && Number.isFinite(e.ftp)) ev.set(`${e.t}|${e.ftp}|${e.source}`, { t: e.t, ftp: e.ftp, source: e.source === 'test' ? 'test' : 'manuell' });
    }
    st.ftpEvents = [...ev.values()].sort((x, y) => x.t - y.t);
    if (Number.isFinite(b.catalogVersion)) st.catalogVersion = Math.max(st.catalogVersion, b.catalogVersion);
    fs.mkdirSync(path.dirname(achFile(params.id)), { recursive: true });
    writeJson(achFile(params.id), st);
    return st;
  });

  // ---- HTTP ----
  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          reject(new HttpError(413, 'Anfrage zu groß'));
          req.destroy();
        } else chunks.push(c);
      });
      req.on('end', () => resolve(Buffer.concat(chunks)));
      req.on('error', reject);
    });
  }

  function serveStatic(res, pathname) {
    if (!webDir) throw new HttpError(404, 'Nicht gefunden');
    const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
    const full = path.resolve(webDir, rel);
    if (!full.startsWith(path.resolve(webDir) + path.sep) || !fs.existsSync(full) || !fs.statSync(full).isFile()) {
      throw new HttpError(404, 'Nicht gefunden');
    }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(full)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
    res.end(fs.readFileSync(full));
  }

  // Beispielstrecken einmalig über BRouter berechnen und im Ordner „Beispiele“ ablegen.
  // Schon angelegte (auch verschobene oder gelöschte) werden nie erneut erzeugt.
  async function seedExampleRoutes() {
    const doneFile = file('examples_done.json');
    const done = new Set(readJson(doneFile, []));
    const todo = exampleRoutes().filter((e) => !done.has(e.id));
    if (!todo.length) return;
    addFolder(EXAMPLE_FOLDER);
    for (const e of todo) {
      try {
        const lonlats = e.waypoints.map((w) => `${w.lon},${w.lat}`).join('|');
        const url = `${brouterUrl}?lonlats=${encodeURIComponent(lonlats)}&profile=${e.profile}&alternativeidx=0&format=gpx`;
        const res = await fetch(url, { signal: AbortSignal.timeout(60000) });
        const body = await res.text();
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const g = parseGpx(body);
        const r = cleanRoute({ name: e.name, folder: EXAMPLE_FOLDER, ...g }, newId('r'));
        writeJson(routeFile(r.id), r);
        done.add(e.id);
        writeJson(doneFile, [...done]);
      } catch (err) {
        console.warn(`Beispielstrecke „${e.name}“ übersprungen (wird beim nächsten Start erneut versucht): ${err.message}`);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const send = (status, data, headers = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
      res.end(JSON.stringify(data));
    };
    try {
      const url = new URL(req.url, 'http://localhost');
      if (!url.pathname.startsWith('/api/')) {
        if (req.method !== 'GET') throw new HttpError(405, 'Nicht erlaubt');
        return serveStatic(res, decodeURIComponent(url.pathname));
      }
      const r = routes.find((x) => x.method === req.method && x.re.test(url.pathname));
      if (!r) {
        const known = routes.some((x) => x.re.test(url.pathname));
        throw new HttpError(known ? 405 : 404, known ? 'Methode nicht erlaubt' : 'Nicht gefunden');
      }
      const m = r.re.exec(url.pathname);
      const params = Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])]));
      let body, rawBody;
      if (req.method === 'POST' || req.method === 'PUT') {
        rawBody = await readBody(req);
        if ((req.headers['content-type'] || '').includes('json')) {
          try {
            body = rawBody.length ? JSON.parse(rawBody.toString('utf8')) : {};
          } catch {
            throw new HttpError(400, 'Ungültiges JSON');
          }
        }
      }
      const out = await r.handler({ params, query: url.searchParams, body, rawBody });
      if (out && out.file) {
        res.writeHead(200, { 'Content-Type': out.type, 'Content-Length': out.size, 'Content-Disposition': `attachment; filename="${out.filename}"` });
        return fs.createReadStream(out.file).pipe(res);
      }
      if (out && out.raw !== undefined) {
        const headers = { 'Content-Type': out.type };
        if (out.filename) headers['Content-Disposition'] = `attachment; filename="${out.filename}"`;
        res.writeHead(200, headers);
        return res.end(out.raw);
      }
      send(200, out);
    } catch (e) {
      if (e instanceof HttpError) return send(e.status, { error: e.message });
      console.error(e);
      send(500, { error: 'Interner Fehler' });
    }
  });
  server.seeding = seedExamples ? seedExampleRoutes() : Promise.resolve();
  return server;
}

module.exports = { createApp };

if (require.main === module) {
  const port = Number(process.env.PORT) || 8080;
  const server = createApp({
    dataDir: process.env.DATA_DIR || path.join(__dirname, 'data'),
    webDir: path.join(__dirname, 'web'),
    brouterUrl: process.env.BROUTER_URL || 'https://brouter.de/brouter',
    github: { token: process.env.GITHUB_TOKEN, repo: process.env.GITHUB_REPO },
  });
  server.listen(port, '0.0.0.0', () => console.log(`Velora-Server läuft auf Port ${port}`));
}
