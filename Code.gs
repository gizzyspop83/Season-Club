/**
 * Season Club: Google Apps Script API (first draft)
 *
 * Bind this script to a Google Sheet (Extensions > Apps Script) with tabs
 * Members, Shows, Seasons and Logs. Run setup() once, add your members,
 * add your TMDB key (Project Settings > Script Properties > TMDB_KEY),
 * then deploy as a web app (Deploy > New deployment > Web app,
 * "Execute as: Me", "Who has access: Anyone with the link").
 */

const TABS = {
  Members: ['name'],
  Shows:   ['id', 'tmdb_id', 'imdb_id', 'title', 'year', 'poster_path', 'added_by', 'added_at'],
  Seasons: ['show_id', 'season_number', 'episode_count', 'imdb_rating'],
  Logs:    ['id', 'member', 'show_id', 'season_number', 'score', 'review', 'created_at', 'updated_at'],
};

// Run once from the editor to create the tabs and headers.
function setup() {
  const ss = SpreadsheetApp.getActive();
  Object.entries(TABS).forEach(([name, headers]) => {
    const sh = ss.getSheetByName(name) || ss.insertSheet(name);
    if (sh.getLastRow() === 0) {
      sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
    }
    sh.setFrozenRows(1);
  });
}

// ---------- sheet helpers ----------

function table(name) {
  const sh = SpreadsheetApp.getActive().getSheetByName(name);
  const values = sh.getDataRange().getValues();
  const headers = values.shift();
  const rows = values.map((r, i) => ({
    row: i + 2,
    obj: Object.fromEntries(headers.map((h, j) => [h, r[j]])),
  }));
  return {sh, headers, rows};
}

function all(name) {
  return table(name).rows.map(r => r.obj).filter(o => Object.values(o).some(v => v !== ''));
}

function append(name, obj) {
  const {sh, headers} = table(name);
  sh.appendRow(headers.map(h => obj[h] ?? ''));
}

function update(name, row, obj) {
  const {sh, headers} = table(name);
  sh.getRange(row, 1, 1, headers.length).setValues([headers.map(h => obj[h] ?? '')]);
}

function withLock(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);
  try { return fn(); } finally { lock.releaseLock(); }
}

// ---------- helpers ----------

const avg = a => a.length ? a.reduce((x, y) => x + y, 0) / a.length : null;

function apiKey() {
  const key = PropertiesService.getScriptProperties().getProperty('TMDB_KEY');
  if (!key) throw new Error('TMDB_KEY is not set in Script Properties');
  return key;
}

function fetchJson(url) {
  const d = JSON.parse(UrlFetchApp.fetch(url, {muteHttpExceptions: true}).getContentText());
  if (d.success === false) throw new Error(d.status_message || 'TMDB request failed');
  return d;
}

function requireMember(name) {
  if (!all('Members').some(m => m.name === name)) throw new Error('Unknown member: ' + name);
}

// ---------- API ----------

const json = o => ContentService.createTextOutput(JSON.stringify(o))
  .setMimeType(ContentService.MimeType.JSON);

function doGet(e) { return route(e.parameter); }
function doPost(e) { return route(JSON.parse(e.postData.contents)); }

function route(p) {
  try {
    const fn = ACTIONS[p.action];
    if (!fn) return json({error: 'Unknown action: ' + p.action});
    return json({ok: true, data: fn(p)});
  } catch (err) {
    return json({error: String(err.message || err)});
  }
}

const ACTIONS = {
  members:    ()  => all('Members').map(m => m.name),
  shows:      ()  => showStats(),
  league:     ()  => league(),
  best:       ()  => showStats().filter(s => s.logged >= 2).sort((a, b) => b.club - a.club),
  showDetail: p   => showDetail(p.show_id),
  searchTmdb: p   => searchTmdb(p.q),
  addShow:    p   => addShow(p.tmdb_id, p.member),
  logSeason:  p   => logSeason(p),
  importRatings: p => importRatings(p),
};

// ---------- data ----------

function showStats() {
  const logs = all('Logs');
  const seasons = all('Seasons');
  return all('Shows').map(s => {
    const L = logs.filter(l => l.show_id === s.id);
    const imdbVals = seasons
      .filter(x => x.show_id === s.id)
      .map(x => Number(x.imdb_rating))
      .filter(v => v > 0);
    return {
      id: s.id, title: s.title, year: s.year, poster_path: s.poster_path, imdb_id: s.imdb_id,
      logged: L.length,
      club: avg(L.map(l => Number(l.score))),
      imdb: avg(imdbVals),
    };
  });
}

function league() {
  const counts = {};
  all('Members').forEach(m => counts[m.name] = 0);
  all('Logs').forEach(l => counts[l.member] = (counts[l.member] || 0) + 1);
  return Object.entries(counts)
    .map(([member, seasons]) => ({member, seasons}))
    .sort((a, b) => b.seasons - a.seasons);
}

function showDetail(id) {
  const show = all('Shows').find(s => s.id === id);
  if (!show) throw new Error('Show not found');
  const logs = all('Logs').filter(l => l.show_id === id);
  const seasons = all('Seasons')
    .filter(s => s.show_id === id)
    .sort((a, b) => a.season_number - b.season_number)
    .map(se => {
      const L = logs.filter(l => Number(l.season_number) === Number(se.season_number));
      return {
        season: Number(se.season_number),
        club: avg(L.map(l => Number(l.score))),
        reviews: L.length,
        imdb: Number(se.imdb_rating) || null,
      };
    });
  const reviews = logs.slice().sort((a, b) => a.season_number - b.season_number)
    .map(l => ({member: l.member, season_number: l.season_number, score: l.score, review: l.review}));
  return {show, seasons, reviews};
}

function searchTmdb(q) {
  if (!q || String(q).trim().length < 2) return [];
  const key = apiKey();
  const d = fetchJson('https://api.themoviedb.org/3/search/tv?query=' +
    encodeURIComponent(q) + '&api_key=' + key);
  const inClub = new Set(all('Shows').map(s => String(s.tmdb_id)));
  return d.results.slice(0, 8).map(x => ({
    tmdb_id: x.id,
    title: x.name,
    year: (x.first_air_date || '').slice(0, 4),
    poster_path: x.poster_path || '',
    already_in_club: inClub.has(String(x.id)),
  }));
}

function addShow(tmdbId, member) {
  requireMember(member);
  const id = 'tmdb' + tmdbId;
  const existing = all('Shows').find(s => s.id === id);
  if (existing) return existing;

  const d = fetchJson('https://api.themoviedb.org/3/tv/' + tmdbId +
    '?append_to_response=external_ids&api_key=' + apiKey());
  const show = {
    id, tmdb_id: tmdbId,
    imdb_id: (d.external_ids && d.external_ids.imdb_id) || '',
    title: d.name,
    year: (d.first_air_date || '').slice(0, 4),
    poster_path: d.poster_path || '',
    added_by: member,
    added_at: new Date(),
  };
  const seasons = (d.seasons || []).filter(s => s.season_number > 0);

  withLock(() => {
    append('Shows', show);
    seasons.forEach(s => append('Seasons', {
      show_id: id,
      season_number: s.season_number,
      episode_count: s.episode_count,
      imdb_rating: '', // filled by the weekly IMDb import (next step)
    }));
  });
  return show;
}

// Called by the weekly GitHub Actions job. Requires IMPORT_TOKEN in Script Properties.
function importRatings(p) {
  const expected = PropertiesService.getScriptProperties().getProperty('IMPORT_TOKEN');
  if (!expected || p.token !== expected) throw new Error('Not authorised');
  const ratings = Array.isArray(p.ratings) ? p.ratings : [];
  return withLock(() => {
    const {rows} = table('Seasons');
    let updated = 0;
    let added = 0;
    ratings.forEach(r => {
      const hit = rows.find(x => x.obj.show_id === r.show_id &&
        Number(x.obj.season_number) === Number(r.season_number));
      if (hit) {
        update('Seasons', hit.row, {...hit.obj, imdb_rating: r.imdb_rating});
        updated++;
      } else {
        append('Seasons', {show_id: r.show_id, season_number: r.season_number,
          episode_count: '', imdb_rating: r.imdb_rating});
        added++;
      }
    });
    return {updated, added};
  });
}

function logSeason(p) {
  requireMember(p.member);
  const score = Number(p.score);
  const season = Number(p.season_number);
  const review = String(p.review || '').trim();
  if (!(score >= 1 && score <= 10)) throw new Error('Score must be between 1 and 10');
  if (review.length < 10) throw new Error('Review needs at least 10 characters');
  if (!all('Shows').some(s => s.id === p.show_id)) throw new Error('Show not found');

  return withLock(() => {
    const {rows} = table('Logs');
    const now = new Date();
    const hit = rows.find(r => r.obj.member === p.member &&
      r.obj.show_id === p.show_id && Number(r.obj.season_number) === season);
    if (hit) {
      const obj = {...hit.obj, score, review, updated_at: now};
      update('Logs', hit.row, obj);
      return obj;
    }
    const obj = {
      id: Utilities.getUuid(), member: p.member, show_id: p.show_id,
      season_number: season, score, review, created_at: now, updated_at: now,
    };
    append('Logs', obj);
    return obj;
  });
}
