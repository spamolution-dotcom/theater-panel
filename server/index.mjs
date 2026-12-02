// Theater panel server: serves the panel UI, a small JSON API over Plex / Seerr / Music
// Assistant, an image cache, and a Server-Sent Events stream of the theater's HA entities.
// No framework and no build step; Node's http module is enough for one wall panel.

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual, createHash } from 'node:crypto';

import { config, watchedEntities } from './config.mjs';
import * as accents from './accents.mjs';
import { HomeAssistant } from './ha.mjs';
import * as plex from './media.mjs';
import * as seerr from './seerr.mjs';
import * as taste from './taste.mjs';
import * as sleep from './sleep.mjs';
import * as albumColours from './albumcolours.mjs';
import * as seasonal from './seasonal.mjs';
import * as wrapped from './wrapped.mjs';
import { initImageCache, serveImage, extImage, tmdbImage } from './images.mjs';
import * as youtube from './youtube.mjs';
import * as tidal from './tidal.mjs';
import { musicHome } from './ma.mjs';
import { runAction, script, onPanelSound, musicLibrary, musicSearch, musicQueue, lastLaunched, castNow, livePosition, lightMembers } from './actions.mjs';
import { gameEntities, gamesState, steamLibrary } from './games.mjs';
import * as admin from './admin.mjs';
import * as icons from './icons.mjs';
import * as vote from './vote.mjs';
import * as tonight from './tonight.mjs';
import * as guest from './guest.mjs';
import * as tmdb from './tmdb.mjs';
import * as nuvio from './nuvio.mjs';
import * as seat from './seat.mjs';
import { netList, clientIp } from './net.mjs';
import { versions } from './version.mjs';
import * as hass from './hass.mjs';
import QRCode from 'qrcode';
import * as xbox from './xbox.mjs';
import * as player from './player.mjs';
import * as startup from './startup.mjs';
import * as camlock from './camlock.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const WEB = join(root, 'web');
const MODULES = join(root, 'node_modules');

// Browser paths for third-party files, so the page loads nothing from the internet.
const VENDOR = {
  '/vendor/preact.mjs': 'preact/dist/preact.module.js',
  '/vendor/preact-hooks.mjs': 'preact/hooks/dist/hooks.module.js',
  '/vendor/htm.mjs': 'htm/dist/htm.module.js',
};
const FONTS = /^\/fonts\/((big-shoulders-display|ibm-plex-sans|ibm-plex-mono)-latin-\d{3}-normal\.woff2)$/;

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.jpg': 'image/jpeg', '.png': 'image/png', '.svg': 'image/svg+xml',
  '.woff2': 'font/woff2', '.json': 'application/json', '.webmanifest': 'application/manifest+json',
  '.mp3': 'audio/mpeg',
};

// ---------- Home Assistant bridge ----------

// Entities streamed to the panel: the theater's own, plus the gaming PC's power and sensors.
// A broken games.json must not keep the server from starting; the Games screen just goes quiet.
const gameEntitiesSafe = () => gameEntities().catch((e) => { console.warn('[games] config unreadable:', e.message); return []; });
let entities = [...new Set([...watchedEntities(), ...xbox.xboxEntities(), ...(await gameEntitiesSafe())])];
const ha = new HomeAssistant({ url: config.ha.url, token: config.ha.token, entities });

// After the admin page saves: reconnect HA if its URL, token or the entity list changed, and tell
// open panels to reload their settings.
let camPinSeen = config.camera.pin;
async function applySettings() {
  if (config.camera.pin !== camPinSeen) { camPinSeen = config.camera.pin; camlock.reset(); }
  isProxy = netList(config.trustedProxies);
  isTrusted = netList(config.trustedNetworks);
  entities = [...new Set([...watchedEntities(), ...xbox.xboxEntities(), ...(await gameEntitiesSafe())])];
  ha.reconfigure({ url: config.ha.url, token: config.ha.token, entities });
  broadcast('settings', {});
  await hass.apply();
}
const clients = new Set();
function broadcast(event, data) {
  const line = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  for (const res of clients) {
    try { res.write(line); } catch { clients.delete(res); }   // a panel that went away mid-write
  }
  hass.observe(event, data);
}
// The baby camera entity carries HA's own picture address and access token (a still frame from
// HA's :8123 with no login), so clients never see its attributes: only that it exists and its
// state. Everything that sends states to a page goes through this.
const camId = () => config.entities.babyCamera;
const redactOne = (st) => (st ? { state: st.state, attributes: {}, last_changed: st.last_changed } : st);
const redact = (states) => {
  const id = camId();
  if (!id || !states || !(id in states)) return states;
  return { ...states, [id]: redactOne(states[id]) };
};
ha.on('states', (changed) => { broadcast('states', redact(changed)); xbox.observe(changed); });
onPanelSound((sound) => broadcast('sound', sound));
ha.on('status', (connected) => broadcast('ha', { connected }));

// Plex sessions: polled only while someone is looking, faster while something is playing.
let sessions = [];
let streams = [];
let pollTimer = null;
// The film that just finished, waiting for a verdict: when the theater's own session disappears
// after most of a film, the panel asks how it was and writes the answer back to Plex. Only for
// films, only when the session belongs to this room (PLEX_PLAYER_NAME), and only if it really
// ran to the end - nobody wants to rate something they gave up on after ten minutes. Everyone
// on the sofa can have a say: the card stays up for a while and Plex gets the average.
let playing = null;
let verdict = null;
const WATCHED_ENOUGH = 0.8;
const ASK_FOR = 20 * 60e3;        // how long the card waits for the room's verdict
async function pollSessions() {
  clearTimeout(pollTimer);
  let next = 30000;
  if (clients.size && config.plex.url && !config.media.on) {
    try {
      // One call to Plex, read two ways: the theater's own session, and everything on the server.
      const { sessions: all, streams: everything } = await plex.activity();
      const mine = config.plexPlayerName ? all.filter((s) => s.player === config.plexPlayerName) : all;
      if (JSON.stringify(mine) !== JSON.stringify(sessions)) { sessions = mine; broadcast('sessions', sessions); }
      tonight.observe(mine).catch((e) => console.warn('[tonight]', e.message));
      if (mine.length) playing = mine[0];
      else if (playing) {
        const done = playing;
        playing = null;
        const pct = done.duration ? done.viewOffset / done.duration : 0;
        if (config.plexPlayerName && done.type === 'movie' && pct >= WATCHED_ENOUGH) {
          verdict = { id: String(done.id), title: done.title, year: done.year, poster: done.poster, at: Date.now(), votes: [] };
          broadcast('rate', verdict);
        }
      }
      // Nobody said anything: take the card away again rather than leaving it up all week.
      if (verdict && Date.now() - verdict.at > ASK_FOR) { verdict = null; broadcast('rate', { id: null }); }
      if (JSON.stringify(everything) !== JSON.stringify(streams)) { streams = everything; broadcast('streams', streams); }
      hass.sessions(sessions, streams);
      if (mine.length) next = 5000;
    } catch (e) { /* Plex unreachable: keep the last known state */ }
    const tv = ha.states[config.entities.appleTv]?.state;
    if (tv === 'playing' || tv === 'paused') next = 5000;
  }
  if (config.media.on) {
    const mine = streamerSessions();
    if (JSON.stringify(mine) !== JSON.stringify(sessions)) { sessions = mine; broadcast('sessions', sessions); hass.sessions(sessions, []); }
    if (mine.length) next = 5000;
  }
  pollTimer = setTimeout(pollSessions, next);
}

// This fork: what is on the Streamer. The Android TV Remote integration says which app is in front;
// Stremio's own player entity (HACS) says what it is, but it syncs from Stremio's cloud and can be
// hours stale, so it counts only when it changed recently. Otherwise the title the panel itself
// last opened stands in. No reliable playing/paused state exists for either app.
const STREMIO_APP = 'com.stremio.one';
const NETFLIX_APP = 'com.netflix.ninja';
const FRESH = 15 * 60e3;
const CHOOSING_MAX = 3 * 60e3;   // how long 'pick a stream' may stay up after a title is opened
// Stremio's artwork for an IMDb id: the usual poster, a large one for the hallway's Now Showing
// board, and the wide background.
function metahubPics(imdb) {
  if (!/^tt\d+$/.test(imdb || '')) return {};
  const m = (kind, size) => extImage(`https://images.metahub.space/${kind}/${size}/${imdb}/img`);
  return { poster: m('poster', 'medium'), posterLarge: m('poster', 'large'), art: m('background', 'medium') };
}

// A title playing in Stremio that the panel did not open (started from the TV itself): Cast gives
// only its name (and, for an episode, the episode's name as the 'artist'). Look the name up once in
// Stremio's catalogs to get its IMDb id, and so its poster and art. Async: the first poll after a
// new title has no poster yet; the next one does.
const castTitles = new Map();
const normTitle = (t) => String(t || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();
function castTitleId(title, series) {
  const key = `${series ? 's' : 'm'}:${normTitle(title)}`;
  if (castTitles.has(key)) return castTitles.get(key);
  castTitles.set(key, null);
  if (castTitles.size > 200) castTitles.delete(castTitles.keys().next().value);
  plex.search(title, 12).then((list) => {
    const same = list.filter((m) => normTitle(m.title) === normTitle(title) && /^tt\d+$/.test(m.id || ''));
    const want = (m) => (series ? m.type !== 'movie' : m.type === 'movie');
    const pick = same.find(want) || same[0] || null;
    castTitles.set(key, pick ? { imdb: pick.id, year: pick.year, duration: pick.duration || null } : false);
    // Its length, for the progress bar where the player doesn't report one (the Shield).
    if (pick && !pick.duration) plex.item(pick.id).then((it) => { const v = castTitles.get(key); if (v && it?.duration) castTitles.set(key, { ...v, duration: it.duration }); }).catch(() => {});
  }).catch(() => castTitles.delete(key));
  return null;
}

// The Shield's own word on what Stremio is playing. Its play-state entity (ADB) has no title and
// its Google Cast entity hears nothing from Stremio, so while Stremio is in front on the Shield
// the panel asks Android's media session over ADB every 10 s: the title, playing or paused, and the
// position. (Without it, a film started on the TV wore the poster of the last one the panel opened.)
const MARK = 'tp-media';   // no '#': the Shield's shell would treat the rest of the line as a comment
let shieldMeta = null;   // { title, artist, pkg, state, pos, at }
let shieldPkg = '';
// External players Stremio can hand a stream to (Settings > Playback): Just Player, MX Player,
// VLC, Kodi, Nova, mpv. Their media session names the file, so Stremio's own session (still there,
// paused, with the proper title) gives the title and theirs gives play/pause and the position.
const EXTERNAL_PLAYERS = /^(com\.brouken\.player|com\.mxtech\.videoplayer|org\.videolan\.vlc|org\.xbmc\.kodi|org\.courville\.nova|is\.xyz\.mpv)/;
// YouTube apps on the Shield whose media session gives the video's title and channel: SmartTube
// (both packages) and TizenTube.
const YOUTUBE_APPS = /^(org\.smarttube|com\.teamsmart\.videomanager|io\.gh\.reisxd\.tizentube)/;
// Apps whose media session gives what's playing: Stremio, Nuvio (used when it isn't on Cast), the
// YouTube apps above by title and channel, and the external players above.
const SESSION_APPS = new RegExp(`^(com\\.stremio\\.one|${nuvio.NUVIO_APP.replace(/\./g, '\\.')})|${YOUTUBE_APPS.source}|${EXTERNAL_PLAYERS.source}`);
function shieldTitlePoll() {
  const e = config.entities;
  const adb = e.shield?.cast;
  const pkg = ha.states[e.appleTv]?.attributes?.app_id || '';
  const onShield = e.player === 'shield' && SESSION_APPS.test(pkg);
  readShieldMeta();   // the answer to the last ask (it arrives as the entity's adb_response)
  // The Shield on at all: TIDAL can be playing in the background, whatever the player choice.
  const shieldUp = adb && !['off', 'unavailable', 'unknown', 'standby', undefined].includes(ha.states[adb]?.state);
  if (!shieldUp) { tidal.update(null); return; }
  if (!clients.size) return;
  shieldPkg = onShield ? pkg : '';
  ha.callService('androidtv', 'adb_command', { command: `echo ${MARK}; cat /proc/uptime; dumpsys media_session | grep -E 'package=|state=PlaybackState|description='` }, { target: { entity_id: adb } })
    .then(() => readShieldMeta()).catch(() => {});
}
const PLAYBACK = /state=PlaybackState \{state=(\d+), position=(-?\d+)[^}]*?speed=([\d.]+), updated=(\d+)/;
// Where a media session is now: its position plus the time since Android recorded it.
const livePos = (m, up) => { const [code, pos, speed, upd] = m.slice(1).map(Number); return { code, pos: Math.max(0, pos + (up && code === 3 ? speed * Math.max(0, up - upd) : 0)) / 1000 }; };
function readShieldMeta() {
  const out = String(ha.states[config.entities.shield?.cast]?.attributes?.adb_response || '');
  if (!out.startsWith(MARK)) return;
  const lines = out.split('\n');
  const up = Number(lines[1]?.split(' ')[0]) * 1000;
  // The lines after Stremio's "package=" line, up to the next app's.
  let inApp = false, inStremio = false, inTidal = false, st = null, title = null, artist = null, stremioTitle = null, tSt = null, tDesc = null;
  for (const line of lines.slice(2)) {
    if (/package=/.test(line)) { inApp = Boolean(shieldPkg) && line.includes(`package=${shieldPkg}`); inStremio = line.includes('package=com.stremio.one'); inTidal = line.includes('package=com.aspiro.tidal'); continue; }
    // TIDAL, whatever is in front (it plays on in the background): "track, artist, album".
    if (inTidal) { tSt = tSt || PLAYBACK.exec(line); tDesc = tDesc || /description=(.*)$/.exec(line)?.[1]; }
    // Stremio's own title, for when an external player is playing its stream.
    if (inStremio && !inApp && !stremioTitle) { const t = /description=([^,]+)/.exec(line)?.[1]?.trim(); if (t && t !== 'null') stremioTitle = t; }
    if (!inApp) continue;
    st = st || PLAYBACK.exec(line);
    const d = /description=(.*)$/.exec(line)?.[1];
    if (d && !title) {
      // "title, subtitle, description": a YouTube title can hold commas too, so the channel is
      // the second-last part.
      const parts = d.split(', ');
      const sub = parts.length >= 3 ? parts[parts.length - 2] : null;
      title = (parts.length >= 3 ? parts.slice(0, -2).join(', ') : parts[0]).trim();
      artist = sub && sub !== 'null' ? sub.trim() : null;
    }
  }
  if (tSt && tDesc) {
    const [track, artistT, ...albumParts] = tDesc.split(', ').map((x) => x.trim());
    const { code, pos } = livePos(tSt, up);
    tidal.update(track && track !== 'null' ? { title: track, artist: artistT !== 'null' ? artistT : null, album: albumParts.join(', ') && albumParts.join(', ') !== 'null' ? albumParts.join(', ') : null, state: code === 3 ? 'playing' : code === 2 ? 'paused' : 'idle', pos, at: Date.now() } : null);
  } else tidal.update(null);
  if (!st || !title || title === 'null') { shieldMeta = null; return; }
  const [code, pos, speed, upd] = st.slice(1).map(Number);
  // Where it is now: the reported position plus the time since Android recorded it.
  const now = pos + (up && code === 3 ? speed * Math.max(0, up - upd) : 0);
  shieldMeta = { title, artist, stremioTitle, pkg: shieldPkg, state: code === 3 ? 'playing' : code === 2 ? 'paused' : 'idle', pos: Math.max(0, now) / 1000, at: Date.now() };
}
setInterval(shieldTitlePoll, 10e3).unref();

// "Top.Gun.Maverick.2022.BDRemux.2160p.HDR" -> "Top Gun Maverick": the words before the year or
// the first quality tag.
function fileTitle(name) {
  const words = String(name || '').replace(/\.[a-z0-9]{2,4}$/i, '').split(/[._\s]+/).filter(Boolean);
  const stop = words.findIndex((w, i) => i > 0 && (/^(19|20)\d{2}$/.test(w) || /^(\d{3,4}p|s\d{2}e\d{2}|bluray|bdremux|remux|web-?dl|webrip|hdr|uhd|x26[45]|h26[45]|hevc)$/i.test(w)));
  return (stop > 0 ? words.slice(0, stop) : words).join(' ');
}

function streamerSessions() {
  const e = config.entities;
  const tv = ha.states[e.appleTv];
  const app = tv?.attributes?.app_id;
  if (!tv || ['off', 'unavailable', 'unknown'].includes(tv.state)) return [];
  // Netflix: something is on, but neither title nor position is known, so no clock.
  if (app === NETFLIX_APP) return [{ id: 'netflix', type: 'movie', title: 'Netflix', app: 'netflix', state: 'playing' }];
  // YouTube in SmartTube or TizenTube on the Shield: the video's title and channel from the media session (no length).
  if (YOUTUBE_APPS.test(app || '')) {
    const m = shieldMeta && shieldMeta.pkg === app && Date.now() - shieldMeta.at < 30e3 ? shieldMeta : null;
    if (!m || m.state === 'idle') return [];
    // The picture: the ADB entity's live screenshot of the TV, so a frame of the video (the Shield
    // doesn't say which video it is, so there's no thumbnail to fetch).
    // With a YouTube API key: the video's own thumbnail and length (server/youtube.mjs).
    const yt = youtube.lookup(m.title, m.artist);
    const adbPic = ha.states[e.shield?.cast]?.attributes?.entity_picture;
    const poster = yt?.thumb || (adbPic ? `/api/ha-image?e=${encodeURIComponent(e.shield.cast)}&v=${encodeURIComponent(adbPic)}` : undefined);
    return [{ id: yt?.id ? `yt:${yt.id}` : 'youtube', type: 'video', app: 'youtube', state: m.state, title: m.title, artist: m.artist || undefined, viewOffset: Math.round(m.pos * 1000), duration: yt?.duration || 0, poster, wide: Boolean(poster) }];
  }
  // A Stremio stream playing in an external player (Just Player...): Stremio's title, the player's
  // play state and position. The file name is the fallback when Stremio's session has gone.
  // TIDAL in front on the Shield: the track (server/tidal.mjs) for Now playing. Marked music, so
  // it fills the card without taking the screens to Showtime / Now Showing.
  if (app === 'com.aspiro.tidal') {
    const t = ha.states[tidal.ID];
    if (!t) return [];
    const a = t.attributes;
    return [{ id: 'tidal', type: 'track', music: true, state: t.state, title: a.media_title, artist: [a.media_artist, a.media_album_name].filter(Boolean).join(' · ') || undefined,
      viewOffset: Math.round((a.media_position || 0) * 1000), duration: a.media_duration ? Math.round(a.media_duration * 1000) : 0, poster: a.entity_picture || undefined }];
  }
  // Nuvio on the Shield: what its Google Cast entity says (server/nuvio.mjs), shown like Stremio.
  if (app === nuvio.NUVIO_APP) return nuvioSessions();
  const external = EXTERNAL_PLAYERS.test(app || '');
  if (app !== STREMIO_APP && !external) return [];
  const l = lastLaunched();
  // Best source: Google Cast's view of the Streamer. Stremio's player publishes its title,
  // position and play/pause there the moment a stream starts (the Current Watching sensor below
  // only catches up when Stremio syncs, which can be much later).
  let cast = external ? null : castNow(ha);
  if (external) {
    const m = shieldMeta && shieldMeta.pkg === app && Date.now() - shieldMeta.at < 30e3 ? shieldMeta : null;
    if (!m || m.state === 'idle') return [];
    cast = { state: m.state, attributes: { media_title: m.stremioTitle || fileTitle(m.title), media_position: m.pos, media_position_updated_at: new Date(m.at).toISOString() } };
  }
  // On the Shield the play-state entity has no title: add the media session's (shieldTitlePoll).
  if (cast && !cast.attributes?.media_title && shieldMeta && shieldMeta.pkg === STREMIO_APP && Date.now() - shieldMeta.at < 30e3) {
    cast = { ...cast, state: shieldMeta.state === 'paused' ? 'paused' : cast.state,
      attributes: { ...cast.attributes, media_title: shieldMeta.title, media_position: shieldMeta.pos, media_position_updated_at: new Date(shieldMeta.at).toISOString() } };
  }
  if (cast) {
    const a = cast.attributes;
    const pos = livePosition(a, cast.state);
    // The panel's last launch counts only if it is what Cast says is playing (a title started on
    // the TV itself would otherwise wear the previous launch's poster).
    const castName = normTitle(a.media_title);
    const same = l && Date.now() - l.at < 6 * 3600e3 && (!castName || [l.showTitle, l.title].some((t) => normTitle(t) === castName));
    // Stremio's own Current Watching sensor knows the exact title, by IMDb id, once it has synced. When
    // its show or film is the one Cast is playing it settles which title this is: a name search alone
    // picked a 2019 film named "The Dropout" (no poster, no cast) over the 2022 series being watched.
    const cwSt = ha.states[e.stremioWatching];
    const cwa = cwSt?.attributes || {};
    const cwEp = cwa.type === 'series' && cwa.season != null;
    const cwShow = cwSt && cwa.imdb_id && !['unknown', 'unavailable', ''].includes(cwSt.state) ? (cwEp ? String(cwSt.state).replace(/\s+S\d+E\d+.*$/, '') : cwSt.state) : '';
    const viaCw = !same && a.media_title && cwShow && normTitle(cwShow) === normTitle(a.media_title) && /^tt\d+$/.test(cwa.imdb_id);
    // The episode counts while it could still be playing (as for the sensor-only case below).
    const cwUpdated = Date.parse(cwSt?.last_changed || 0);
    const cwLeft = Math.max(0, (Number(cwa.duration) || 0) - (Number(cwa.time_offset) || 0));
    const cwEpNow = viaCw && cwEp && Date.now() < cwUpdated + (cwLeft ? cwLeft + 30 * 60e3 : 3 * 3600e3);
    const series = Boolean(a.media_artist);
    const found = !same && !viaCw && a.media_title ? castTitleId(a.media_title, series) : null;
    const imdb = same ? String(l.id).split(':')[0] : viaCw ? cwa.imdb_id : found?.imdb || '';
    const pics = metahubPics(imdb);
    return [{
      id: same ? l.id : cwEpNow ? `${imdb}:${cwa.season}:${cwa.episode}` : imdb || 'stremio', type: same ? l.type : cwEpNow || series ? 'episode' : 'movie', app: 'stremio', state: cast.state === 'paused' ? 'paused' : 'playing',
      title: same && l.title ? l.title : cwEpNow ? cwa.episode_title || `Episode ${cwa.episode}` : series ? a.media_artist : a.media_title || 'Stremio', showTitle: same ? l.showTitle : cwEpNow ? cwShow : series ? a.media_title : undefined,
      season: same ? l.season : cwEpNow ? Number(cwa.season) : undefined, episode: same ? l.episode : cwEpNow ? Number(cwa.episode) : undefined, year: same ? l.year : found?.year,
      viewOffset: pos != null ? Math.round(pos * 1000) : 0,
      // The player's own length, else the catalogue runtime (the Shield reports none; may differ a little).
      duration: a.media_duration ? Math.round(a.media_duration * 1000) : (same ? l.duration : found?.duration) || 0,
      poster: pics.poster || (same ? l.poster : null), posterLarge: pics.posterLarge, art: pics.art,
    }];
  }
  // Stremio's 'Current Watching' sensor updates within seconds of playback starting, with the
  // episode, position and length. It counts once it has changed since the panel last opened a title
  // (until then Stremio is showing the stream list); with no title opened by the panel, a recent one.
  const cw = ha.states[e.stremioWatching];
  const a = cw?.attributes || {};
  const updated = Date.parse(cw?.last_updated || 0);
  // Without Google Cast the sensor is all there is, and it only updates when Stremio syncs (start,
  // stop). A title started on the TV used to count for 15 minutes; now it counts until it would
  // have finished (its length from where it started, plus half an hour for pauses), so the phone
  // keeps Now playing for the whole episode while Stremio is in front. Past the first 15 minutes
  // the position is stale, so the card shows no clock.
  const fresh = Date.now() - updated < FRESH;
  const left = Math.max(0, (Number(a.duration) || 0) - (Number(a.time_offset) || 0));
  const until = updated + (left ? left + 30 * 60e3 : 3 * 3600e3);
  const current = cw && !['unknown', 'unavailable', ''].includes(cw.state) && a.imdb_id
    && (l ? updated > l.at : fresh || Date.now() < until);
  if (current) {
    const imdb = a.imdb_id;
    const isEp = a.type === 'series' && a.season != null;
    // The sensor's state is "Show S06E03 Episode title"; the show's name is the part before SxxEyy.
    const show = isEp ? String(cw.state).replace(/\s+S\d+E\d+.*$/, '') : cw.state;
    return [{
      id: isEp ? `${imdb}:${a.season}:${a.episode}` : imdb, type: isEp ? 'episode' : 'movie', app: 'stremio', state: 'playing',
      title: isEp ? a.episode_title || `Episode ${a.episode}` : show, showTitle: isEp ? show : undefined,
      season: isEp ? Number(a.season) : undefined, episode: isEp ? Number(a.episode) : undefined,
      viewOffset: fresh ? Number(a.time_offset) || 0 : 0, duration: fresh ? Number(a.duration) || 0 : 0,
      ...metahubPics(imdb),
    }];
  }
  // Opened by the panel, stream not picked yet (or Stremio has not synced playback yet): no clock.
  // After a few minutes in Stremio a stream has almost certainly been picked, even if the player
  // entity (synced from Stremio's cloud) has not caught up: say it is on, still without a clock.
  if (l && Date.now() - l.at < 6 * 3600e3) {
    return [{ id: l.id, type: l.type, app: 'stremio', state: Date.now() - l.at > CHOOSING_MAX ? 'playing' : 'choosing', title: l.title || 'Stremio', showTitle: l.showTitle, season: l.season, episode: l.episode, year: l.year, poster: l.poster }];
  }
  return [{ id: 'stremio', type: 'movie', app: 'stremio', title: 'Stremio', state: 'choosing' }];
}

// Nuvio playing on the Shield, as a session shaped like Stremio's. Title, episode, year, length,
// position and poster come from the Shield's Google Cast entity; once TMDB has matched the title
// by its poster (a moment later), the IMDb id brings Stremio's artwork, synopsis and cast too.
// The session is marked app 'nuvio': the screens hide Previous / Next episode for it, as those
// open episodes in Stremio.
function nuvioSessions() {
  const e = config.entities;
  const st = ha.states[e.shield?.alsoCast];
  let m = nuvio.readCast(st);
  let pos = m ? livePosition(st.attributes, st.state) : null;
  // Not on Cast: Android's media session over ADB (title, play state, position; no length or poster).
  if (!m) {
    const s = shieldMeta && shieldMeta.pkg === nuvio.NUVIO_APP && Date.now() - shieldMeta.at < 30e3 ? shieldMeta : null;
    m = nuvio.readAdb(s);
    if (!m) return [];
    pos = s.pos + (m.state === 'playing' ? (Date.now() - s.at) / 1000 : 0);
  }
  const imdb = nuvio.imdbFor(m);
  const ep = m.season != null;
  const pics = metahubPics(imdb);
  const own = m.posterFile ? tmdbImage(m.posterFile, 'w500') : null;
  return [{
    id: imdb ? (ep ? `${imdb}:${m.season}:${m.episode}` : imdb) : 'nuvio',
    type: ep ? 'episode' : 'movie', app: 'nuvio', state: m.state,
    title: ep ? m.episodeTitle || `Episode ${m.episode}` : m.title, showTitle: ep ? m.title : undefined,
    season: ep ? m.season : undefined, episode: ep ? m.episode : undefined, year: m.year || undefined,
    viewOffset: pos != null ? Math.round(pos * 1000) : 0,
    duration: m.duration ? Math.round(m.duration * 1000) : 0,
    // Nuvio's own poster first (it is the one on the TV), Stremio's artwork once matched.
    poster: own || pics.poster, posterLarge: own ? tmdbImage(m.posterFile, 'w780') : pics.posterLarge, art: pics.art,
  }];
}

// ---------- HTTP ----------

function json(res, status, body) {
  const s = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(s);
}

async function readBody(req) {
  let size = 0; const chunks = [];
  for await (const c of req) { size += c.length; if (size > 64 * 1024) throw admin.httpError(413, 'Body too large'); chunks.push(c); }
  if (!chunks.length) return {};
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); }
  catch { throw admin.httpError(400, 'Body is not valid JSON'); }
}

// Every POST must be JSON sent by our own pages (or a rest_command, which sets the type
// too). A cross-site HTML form can post text/plain but never application/json, and browsers
// label anything from another site with Sec-Fetch-Site, so between the two a page elsewhere on
// the LAN cannot drive the theater through someone's trusted-network address.
function checkPost(req) {
  if (req.method !== 'POST') return;
  if (req.headers['sec-fetch-site'] === 'cross-site') throw admin.httpError(403, 'Cross-site requests are not allowed');
  if (!/^application\/json/.test(req.headers['content-type'] || '')) throw admin.httpError(415, 'JSON only');
}

// The app icons are public so Unraid's Docker page and bookmarks can show them.
const PUBLIC = new Set(['/assets/icon.png', '/assets/apple-touch-icon.png', '/assets/preroll.mp3', '/assets/preroll-spooky.mp3', '/assets/intermission.mp3', '/vote', '/vote/', '/api/vote', '/healthz']);

// Trusted networks skip the key entirely (see TRUST_NETWORKS on the settings page).
let isProxy = netList(config.trustedProxies);
let isTrusted = netList(config.trustedNetworks);

// The camera's WebRTC sessions, by our own random id: HA's subscription, the candidates HA has
// sent that the iPad hasn't collected yet, and when the iPad last asked.
const rtc = new Map();
async function rtcOffer(entity, offer) {
  if (!/^v=0/.test(offer) || offer.length > 20000) throw admin.httpError(400, 'Not an SDP offer');
  for (const [k, s] of rtc) if (Date.now() - s.seen > 60e3) rtcClose(k);
  if (rtc.size >= 4) throw admin.httpError(429, 'Too many camera sessions');
  const key = createHash('sha256').update(`${Date.now()}:${Math.random()}`).digest('hex').slice(0, 24);
  const s = { sub: null, ha: null, answer: null, candidates: [], error: null, seen: Date.now() };
  let gotAnswer;
  const answered = new Promise((r) => { gotAnswer = r; });
  s.sub = await ha.subscribe({ type: 'camera/webrtc/offer', entity_id: entity, offer }, (ev) => {
    if (ev?.type === 'session') s.ha = ev.session_id;
    else if (ev?.type === 'answer') { s.answer = ev.answer; gotAnswer(); }
    else if (ev?.type === 'candidate' && ev.candidate) s.candidates.push(ev.candidate);
    else if (ev?.type === 'error') { s.error = ev.message || ev.code || 'Camera error'; gotAnswer(); }
  });
  rtc.set(key, s);
  await Promise.race([answered, new Promise((r) => setTimeout(r, 15000))]);
  if (!s.answer) { const err = s.error || 'The camera did not answer'; rtcClose(key); throw admin.httpError(502, err); }
  await new Promise((r) => setTimeout(r, 300));   // the first candidates usually follow at once
  return { session: key, answer: s.answer, candidates: s.candidates.splice(0) };
}
function rtcTake(key) {
  const s = rtc.get(key);
  if (!s) return { gone: true, candidates: [] };
  s.seen = Date.now();
  return { candidates: s.candidates.splice(0), error: s.error };
}
function rtcClose(key) {
  const s = rtc.get(key);
  if (s) { rtc.delete(key); try { s.sub?.close(); } catch {} }
  return { ok: true };
}
setInterval(() => { for (const [k, s] of rtc) if (Date.now() - s.seen > 60e3) rtcClose(k); }, 15e3).unref();

// Private LAN addresses only (and loopback). Used by the camera, which no key or Tailscale-style
// trusted network can widen.
const isHomeLan = netList(['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '::1']);

const isHttps = (req) => req.headers['x-forwarded-proto'] === 'https' || Boolean(req.socket.encrypted);

function authorized(req, url, res) {
  if (!config.panelKey || PUBLIC.has(url.pathname)) return true;
  // The guest remote: its page and its two calls open with the evening's token, nothing else.
  if ((url.pathname === '/guest' || url.pathname === '/api/guest/state' || url.pathname === '/api/guest/act') && guest.valid(url.searchParams.get('t') || '')) return true;
  if (config.trustedNetworks.length && isTrusted(clientIp(req, isProxy))) return true;
  const cookie = /(?:^|;\s*)tp_key=([^;]+)/.exec(req.headers.cookie || '')?.[1];
  const given = url.searchParams.get('key') || (cookie && decodeURIComponent(cookie)) || '';
  const a = Buffer.from(given); const b = Buffer.from(config.panelKey);
  const ok = a.length === b.length && timingSafeEqual(a, b);
  if (ok && url.searchParams.get('key')) {
    res.setHeader('set-cookie', `tp_key=${encodeURIComponent(config.panelKey)}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict${isHttps(req) ? '; Secure' : ''}`);
  }
  return ok;
}

async function serveFile(res, file, cache = 'no-cache') {
  try {
    const body = await readFile(file);
    res.writeHead(200, { 'content-type': TYPES[extname(file)] || 'application/octet-stream', 'cache-control': cache });
    res.end(body);
  } catch { res.writeHead(404).end(); }
}

const routes = [];
const get = (re, fn) => routes.push(['GET', re, fn]);
const post = (re, fn) => routes.push(['POST', re, fn]);

// Which build is running and whether GHCR has a newer one (Home Assistant shows this as an
// update entity; see ha/theater.yaml).
get(/^\/api\/version$/, () => versions());

// The panel's look, for something outside the admin page to read and set - the Kiosk Satellite
// plugin that shows theme, accent and weather as Home Assistant entities uses this. Same save
// path as the admin page, so open panels follow at once. Behind the panel key like the rest.
const LOOK = {
  theme: { key: 'THEME', options: ['classic', 'sofa'], value: () => config.ui.theme },
  accent: { key: 'ACCENT', options: ['auto', 'none', ...accents.IDS], value: () => config.ui.accent },
  intensity: { key: 'ACCENT_INTENSITY', min: 0, max: 100, value: () => config.ui.accentIntensity },
};
const lookState = () => ({
  theme: LOOK.theme.value(), accent: LOOK.accent.value(), intensity: LOOK.intensity.value(),
  active: accentNow().id,
  options: { theme: LOOK.theme.options, accent: LOOK.accent.options },
});
get(/^\/api\/look$/, () => lookState());
post(/^\/api\/look$/, async (m, q, body) => {
  const values = {};
  for (const [name, spec] of Object.entries(LOOK)) {
    if (body?.[name] === undefined) continue;
    if (spec.options) {
      if (!spec.options.includes(String(body[name]))) throw admin.httpError(400, `${name} must be one of ${spec.options.join(', ')}`);
      values[spec.key] = String(body[name]);
    } else {
      const n = Number(body[name]);
      if (!Number.isFinite(n) || n < spec.min || n > spec.max) throw admin.httpError(400, `${name} must be ${spec.min}-${spec.max}`);
      values[spec.key] = String(Math.round(n));
    }
  }
  if (Object.keys(values).length) { admin.save({ values }); await applySettings(); }
  return lookState();
});

get(/^\/api\/state$/, () => ({
  ha: { connected: ha.connected, configured: ha.configured, states: redact(ha.states) },
  cameraPin: camlock.mode(),
  sessions,
  streams,
  entities: config.entities,
  ui: { ...config.ui, birthdays: undefined, accent: accentNow(), dogName: config.entities.dogName },
  projectorApps: config.projectorApps,
  effectFavourites: config.effectFavourites,
  build: config.build,
  idleMinutes: config.idleMinutes,
  hallway: { dashboardUrl: config.dashboardUrl, returnMinutes: config.hallwayReturnMinutes },
  sleep: sleep.get(),
  albumColours: albumColours.get(),
  preroll: { enabled: Boolean(config.preroll.url) && config.preroll.enabled, seconds: config.preroll.seconds, moviesOnly: config.preroll.moviesOnly },
  intermission: { minutes: config.intermission.minutes, sound: Boolean(config.intermission.url) },
  projectorHotC: config.projectorHotC,
  soundbar: { step: config.soundbarStep, calibrationSeconds: config.soundbarCalibrationSeconds, thx: Boolean(config.thxUrl) },
  services: { plex: config.media.on, stremio: config.media.on, seerr: Boolean(config.seerr.url) },
}));

get(/^\/api\/plex\/libraries$/, () => plex.libraries());
// Lists that the seat phone may show in kids mode also start their ratings lookups (seat.prewarm),
// so by the time it asks, the answers are ready.
const warm = (r) => { seat.prewarm(Array.isArray(r) ? r : r?.items); return r; };
get(/^\/api\/plex\/library\/([a-z0-9-]+)$/, (m, q) => plex.listLibrary(m[1], {
  filters: (q.get('filters') || '').split(',').filter(Boolean), genre: q.get('genre') || undefined,
  brand: q.get('brand') || undefined,
  sort: q.get('sort') || 'added', start: Number(q.get('start') || 0), size: Math.min(Number(q.get('size') || 60), 120),
}).then(warm));
get(/^\/api\/plex\/genres\/([a-z0-9-]+)$/, (m) => plex.genres(m[1]));
get(/^\/api\/plex\/brand\/([a-z]+)$/, (m, q) => plex.brandBrowse(m[1], { filters: (q.get('filters') || '').split(',').filter(Boolean), size: Math.min(Number(q.get('size') || 60), 120) }));
get(/^\/api\/networks$/, () => (config.seerr.url ? seerr.networks() : [])); 
get(/^\/api\/plex\/item\/([\w.%:-]+)$/, (m) => plex.item(decodeURIComponent(m[1])));
get(/^\/api\/plex\/episodes\/([\w.%:-]+)$/, (m) => plex.episodes(decodeURIComponent(m[1])));
// The episodes either side of the playing one (Previous / Next on the phone's Now playing).
get(/^\/api\/plex\/neighbours\/([\w.%:-]+)$/, (m) => (plex.episodeNeighbours ? plex.episodeNeighbours(decodeURIComponent(m[1])) : { prev: null, next: null }));
// Who's in it, with characters and photos (TMDB; an empty list without a key or a match).
get(/^\/api\/credits\/(tt\d{5,10})$/, async (m, q) => ({
  cast: config.tmdb.apiKey ? await tmdb.credits(m[1], q.get('kind') === 'show' ? 'show' : 'movie').catch(() => []) : [],
}));
// The panel's own settings sheet: the harmless knobs, behind the panel's auth like every action.
get(/^\/api\/tweaks$/, () => admin.tweaks());
post(/^\/api\/tweaks$/, async (m, q, body) => { const r = admin.saveTweaks(body?.values); await applySettings(); return r; });

// Continue watching, with who last watched each one (from the server's history), for the
// "last time" line when someone comes back to a film after days away.
get(/^\/api\/plex\/ondeck$/, async (m, q) => {
  const deck = await plex.onDeck(Math.min(Number(q.get('size') || 12), 60));
  const [hist, accounts] = await Promise.all([plex.history({ size: 400 }).catch(() => []), plex.accounts().catch(() => [])]);
  const names = new Map(accounts.map((a) => [a.id, a.name]));
  for (const it of deck) {
    const row = hist.find((r) => r.key === String(it.showKey || it.id));
    if (row) { it.who = names.get(row.account) || null; it.lastViewedAt ??= row.viewedAt; }
  }
  return warm(deck);
});
get(/^\/api\/shelves$/, () => (config.media.on && plex.shelves ? plex.shelves() : []));
get(/^\/api\/plex\/recent$/, (m, q) => plex.recentlyAdded(Math.min(Number(q.get('size') || 16), 60)).then(warm));
const qrSvg = (text) => QRCode.toString(String(text).slice(0, 300), { type: 'svg', margin: 1, color: { dark: '#25170F', light: '#0000' } });

// Movie night. The panel asks for a shortlist, then everyone votes from their phones at
// /vote (a tiny page served below); the panel follows along over its event stream.

// "You'll love this": what the house finished lately, and what goes with it. Anything already
// in Plex comes back with the key that plays it; the rest can be requested from the same card.
get(/^\/api\/taste$/, async () => (config.media.on ? { rows: await taste.rows({ count: 3 }).catch(() => []) } : { rows: [] }));

// The Mystery box: one unwatched film, weighted towards what the house has been watching. The
// panel counts down and then plays it, so this only picks.
// Tonight: the film, the time, the trailers, the break. One plan at a time.
get(/^\/api\/tonight$/, () => tonight.state() || {});
post(/^\/api\/tonight$/, async (m, q, body = {}) => {
  if (body.clear) return tonight.cancel() || {};
  if (body.skip) return tonight.skip();
  if (body.start && !body.ratingKey) return tonight.start();
  if (!/^\d+$/.test(String(body.ratingKey || ''))) throw admin.httpError(400, 'Which film?');
  const at = body.at ? Number(body.at) : null;
  if (at && (!Number.isFinite(at) || at < Date.now() - 60e3 || at > Date.now() + 36 * 3600e3)) throw admin.httpError(400, 'Pick a time later today or tomorrow');
  const s = await tonight.set({ ratingKey: body.ratingKey, at, trailers: body.trailers !== false });
  return body.start ? tonight.start() : s;
});
// The marquee outside the room: the plan with everything a poster board needs, and the times.
get(/^\/api\/marquee$/, async () => {
  const plan = tonight.state();
  const showing = sessions[0] || null;
  return { plan, showing: showing ? { title: showing.title, showTitle: showing.showTitle, year: showing.year, poster: showing.poster, state: showing.state, viewOffset: showing.viewOffset, duration: showing.duration } : null, scene: ha.states['input_select.theater_scene']?.state || '', now: Date.now() };
});

// The film before and after this one in its series, and whether the library has them.
get(/^\/api\/plex\/related\/([\w.%:-]+)$/, async (m) => {
  const it = await plex.item(decodeURIComponent(m[1]));
  if (!it.tmdb || !config.tmdb.apiKey) return { collection: null, prev: null, next: null };
  const n = await tmdb.neighbours(it.tmdb).catch(() => ({ collection: null, prev: null, next: null }));
  const owned = await plex.byTmdb([n.prev?.tmdb, n.next?.tmdb].filter(Boolean)).catch(() => []);
  const own = (x) => x ? { ...x, owned: owned.find((o) => o.tmdb === x.tmdb) || null } : null;
  return { collection: n.collection, prev: own(n.prev), next: own(n.next) };
});

// When the room is used: a year of history by weekday and hour.
get(/^\/api\/habits$/, () => taste.habits());

// The guest remote. Start and end need the panel; state and act need the evening's token.
post(/^\/api\/guest\/start$/, () => guest.start(config.tonight.guestHours));
post(/^\/api\/guest\/end$/, () => { guest.end(); return { ok: true }; });
get(/^\/api\/guest$/, () => guest.state() || {});
get(/^\/api\/guest\/state$/, () => {
  const s = sessions[0];
  const tv = ha.states[config.entities.appleTv];
  return {
    title: s ? (s.showTitle ? `${s.showTitle} · ${s.title}` : s.title) : (tv?.attributes?.media_title || ''),
    state: s ? s.state : (tv?.state || 'off'), viewOffset: s?.viewOffset || 0, duration: s?.duration || 0,
    scene: ha.states['input_select.theater_scene']?.state || '', tonight: tonight.state(), expires: guest.state()?.expires || null,
  };
});
const GUEST_ACTS = {
  play_pause: { action: 'transport', cmd: 'play_pause' }, vol_up: { action: 'transport', cmd: 'vol_up' }, vol_down: { action: 'transport', cmd: 'vol_down' },
  back10: { action: 'transport', cmd: 'seek_rel', seconds: -10 }, fwd30: { action: 'transport', cmd: 'seek_rel', seconds: 30 },
  intermission: { action: 'scene', name: 'intermission' }, movie_time: { action: 'scene', name: 'movie_time' }, lights_up: { action: 'scene', name: 'lights_up' }, aisle_glow: { action: 'aisle_glow' },
};
post(/^\/api\/guest\/act$/, async (m, q, body = {}) => {
  const act = GUEST_ACTS[body.cmd];
  if (!act) throw admin.httpError(400, 'Not something a guest can do');
  await runAction(ha, act);
  return { ok: true };
});

// The settings sheet's audit: ten draws under the saved rules, nothing started.
get(/^\/api\/mystery\/preview$/, (m, q) => taste.preview({ n: Math.min(20, Math.max(1, Number(q.get('n')) || 10)), filters: (q.get('filters') || '').split(',').filter(Boolean) }));
get(/^\/api\/mystery$/, (m, q) => taste.mystery({
  filters: (q.get('filters') || '').split(',').filter(Boolean),
  exclude: (q.get('not') || '').split(',').filter(Boolean).slice(0, 20),
}));

// Year in review: the house's year from Plex's history (the Home screen's chip, and #/year).
get(/^\/api\/year$/, (m, q) => taste.review({ year: Math.min(Math.max(Number(q.get('year')) || new Date().getFullYear(), 2000), 2100) }));

// How was it? The film that just finished, and the popcorn boxes' answer on its way to Plex.
get(/^\/api\/rate$/, () => verdict || { id: null });
post(/^\/api\/rate$/, async (m, q, body) => {
  if (body?.dismiss) { verdict = null; broadcast('rate', { id: null }); return { ok: true }; }
  const id = String(body?.id || verdict?.id || '');
  const stars = Math.max(1, Math.min(5, Number(body?.stars) || 0));
  if (!id || !stars) throw new Error('Which film, and how many?');
  // Everyone in the room can add a star rating; Plex is told the average, so the last word is
  // the room's, not whoever tapped last.
  if (!verdict || verdict.id !== id) verdict = { id, title: body?.title || '', year: body?.year, poster: null, at: Date.now(), votes: [] };
  verdict.votes.push(stars);
  const average = verdict.votes.reduce((a, b) => a + b, 0) / verdict.votes.length;
  const r = await plex.rate(id, Math.round(average * 2 * 10) / 10);   // Plex counts in halves of a star
  broadcast('rate', verdict);
  taste.forget();                                      // the recommendations have something new to go on
  return { ...r, votes: verdict.votes.length, average: Math.round(average * 10) / 10 };
});

// The sleep timer lives on the server so it outlives the panel's own screen.
get(/^\/api\/sleep$/, () => sleep.get() || { mode: null });
post(/^\/api\/sleep$/, (m, q, body) => sleep.set(body || {}) || { mode: null });
// Album colours: the lights follow the music's covers (server/albumcolours.mjs).
get(/^\/api\/album-colours$/, () => albumColours.get());
post(/^\/api\/album-colours$/, (m, q, body) => albumColours.set(Boolean(body && body.on)));

post(/^\/api\/vote\/start$/, (m, q, body) => {
  const items = (body.items || []).slice(0, 6).map((i) => ({
    id: String(i.id), title: String(i.title || '').slice(0, 120), year: i.year || null,
    poster: typeof i.poster === 'string' && /^\/img\//.test(i.poster) ? i.poster : null, plexId: String(i.id),
  }));
  if (items.length < 2) throw admin.httpError(400, 'Pick at least two');
  const st = vote.start(items);
  broadcast('vote', st);
  return st;
});

get(/^\/api\/vote$/, () => vote.state() || { items: [] });


post(/^\/api\/vote$/, (m, q, body) => {
  const st = vote.vote(body.round, body.voter, body.item);
  broadcast('vote', st);
  return st;
});

post(/^\/api\/vote\/end$/, () => { const w = vote.winner(); vote.clear(); broadcast('vote', null); return { winner: w }; });

// Voice, through Home Assistant's own assistant (custom sentences in ha/theater.yaml call this):
// { intent: "play", query: "avatar" } or { intent: "scene", name: "movie_time" }.
post(/^\/api\/voice$/, (m, q, body) => voiceIntent(body));
async function voiceIntent(body = {}) {
  const intent = String(body.intent || '').toLowerCase();
  if (intent === 'scene') {
    const name = String(body.name || '').toLowerCase().replace(/[^a-z_]/g, '');
    await runAction(ha, { action: 'scene', name });
    return { ok: true, spoken: name.replace(/_/g, ' ') };
  }
  if (intent === 'navigate') {
    const route = String(body.route || '').replace(/[^\w#/?=&,.-]/g, '');
    broadcast('navigate', { route });
    return { ok: true, spoken: route.replace(/^#?\//, '') };
  }
  // "Surprise me": the server picks, every open panel opens the Mystery box on that pick, and
  // the voice answer names it. The countdown on the panel still starts it.
  if (intent === 'mystery' || intent === 'surprise') {
    const pick = await taste.mystery({ filters: (body.filters || '').split(',').filter(Boolean) });
    broadcast('mystery', pick);
    broadcast('navigate', { route: '#/lobby' });
    return { ok: true, spoken: `${pick.item.title}. ${pick.why}`, id: pick.item.id };
  }
  if (intent !== 'play') throw admin.httpError(400, 'Unknown voice intent');
  const query = String(body.query || '').trim();
  if (!query) throw admin.httpError(400, 'Nothing to play');
  const hits = await plex.search(query, 10);
  // Best match: an exact title first, then one that starts with what was said, then a movie.
  const said = query.toLowerCase();
  const name = (h) => String(h.showTitle || h.title || '').toLowerCase();
  const score = (h) => (name(h) === said ? 3 : name(h).startsWith(said) ? 2 : h.type === 'movie' ? 1 : 0);
  const best = hits.slice().sort((a, b) => score(b) - score(a))[0];
  if (!best) return { ok: false, spoken: `I could not find ${query} in Plex` };
  // A show plays its next episode, a movie plays itself.
  const target = best.type === 'show' ? (await plex.item(best.id)).next || best : best;
  if (!body.dryRun) await runAction(ha, { action: 'play', ratingKey: target.id, type: target.type, offset: target.viewOffset || 0 });
  return { ok: true, spoken: best.type === 'show' ? `${best.title}, ${target.title || 'next episode'}` : best.title, id: target.id };
}

// Idle screen: Plex's own titles (in progress, just added), with two boards woven in - the
// holiday shelf while its season lasts, and Coming soon from the request queue.
// "?season=halloween" or "christmas" shows a shelf out of season (for a look, or a screenshot).
const seasonParam = (q) => (['halloween', 'christmas', 'hallmark'].includes(q.get('season')) ? q.get('season') : undefined);
get(/^\/api\/showing$/, async (m, q) => {
  const [plexItems, soon, shelves] = await Promise.all([
    config.media.on ? plex.showing(10).catch(() => []) : [],
    config.seerr.url ? seasonal.coming(6).catch(() => []) : [],
    config.media.on ? seasonal.shelves(seasonParam(q)).catch(() => []) : [],
  ]);
  const boards = [];
  for (const shelf of shelves) if (shelf.items.length >= 4) boards.push({ id: `board-${shelf.id}`, kind: 'board', board: 'seasonal', season: shelf.id, title: shelf.title, kicker: shelf.kicker, items: shelf.items.slice(0, 8) });
  if (soon.length >= 2) boards.push({ id: 'board-coming', kind: 'board', board: 'coming', title: 'Coming soon', kicker: 'Asked for, and on its way', items: soon });
  // a board every few titles, so the idle screen alternates between them and the posters
  const out = [];
  plexItems.forEach((it, i) => { out.push(it); if (i % 3 === 2 && boards.length) out.push(boards.shift()); });
  return [...out, ...boards];
});

// The account's Plex watchlist: owned titles play, the rest can be requested.
get(/^\/api\/watchlist$/, async () => ({ items: (await plex.watchlist()) || [], signedIn: Boolean(config.plex.accountToken) }));

// Movie night draws from the season's shelf while one is up (Halloween Scares in October, the
// Christmas shelves in December), the whole unwatched pile otherwise or with season=0.
get(/^\/api\/pick$/, async (m, q) => {
  const filters = ['unwatched', ...(q.get('filters') || '').split(',')].filter(Boolean);
  const n = Math.min(6, Math.max(2, Number(q.get('n')) || 3));
  const want = q.get('season');
  if (want !== '0') {
    // The season's shelves can take a while to build the first time: give them 5 s, then fall back to
    // the unwatched films (the shelves keep building and are ready for the next shuffle).
    const shelves = await Promise.race([
      seasonal.shelves(['halloween', 'christmas'].includes(want) ? want : undefined).catch(() => []),
      new Promise((r) => setTimeout(() => r([]), 5000)),
    ]);
    let pool = shelves.flatMap((s) => s.items.map((it) => ({ ...it, shelf: s.title }))).filter((it) => !it.watched);
    if (filters.includes('short')) pool = pool.filter((it) => !it.duration || it.duration < 7200000);
    if (filters.includes('family')) pool = pool.filter((it) => !it.contentRating || ['G', 'PG', 'TV-Y', 'TV-Y7', 'TV-G', 'TV-PG'].includes(it.contentRating));
    if (filters.includes('4k')) pool = pool.filter((it) => it.is4k);
    if (pool.length >= n) {
      for (let i = pool.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [pool[i], pool[j]] = [pool[j], pool[i]]; }
      return { items: pool.slice(0, n), source: shelves.map((s) => s.title).join(' and ') };
    }
  }
  const { items } = await plex.listLibrary(plex.MERGED, { filters: [...new Set(filters)], sort: 'random', size: 60 });
  return { items: items.slice(0, n) };
});

// The holiday shelves on their own (the For you tab), and Coming soon.
get(/^\/api\/seasonal$/, async (m, q) => ({ shelves: config.media.on ? await seasonal.shelves(seasonParam(q)).catch(() => []) : [] }));
get(/^\/api\/coming$/, async () => ({ items: config.seerr.url ? await seasonal.coming(8) : [] }));

// IMDb ratings for the result badges, as the browse lists get them (catalog search often leaves them out, TV shows especially).
get(/^\/api\/plex\/search$/, (m, q) => plex.search(q.get('q') || '').then((list) => (plex.withRatings ? plex.withRatings(list) : list)).then(warm));

get(/^\/api\/seerr\/search$/, (m, q) => seerr.search(q.get('q') || '', q.get('page') || 1));
get(/^\/api\/seerr\/discover\/(trending|movies|tv)$/, (m, q) => seerr.discover(m[1], q.get('page') || 1));
get(/^\/api\/seerr\/provider\/([a-z]+)$/, (m, q) => seerr.byProvider(m[1], q.get('type') === 'tv' ? 'tv' : 'movie', q.get('page') || 1));
get(/^\/api\/seerr\/(movie|tv)\/(\d+)$/, (m) => seerr.details(m[1], m[2]));
get(/^\/api\/seerr\/requests$/, (m, q) => seerr.requests(Math.min(Number(q.get('take') || 8), 30)));
get(/^\/api\/seerr\/counts$/, () => seerr.counts());
// Where a guest's phone should go to ask for something. Just the address; no key.
get(/^\/api\/seerr\/url$/, () => ({ url: config.seerr.publicUrl ? `${config.seerr.publicUrl}/discover` : '' }));
get(/^\/api\/seerr\/arrivals$/, () => (config.seerr.url ? seerr.arrivals(config.arrivalHours) : []));
post(/^\/api\/seerr\/request$/, (m, q, body) => seerr.request(body));

get(/^\/api\/music\/library$/, (m, q) => musicLibrary(ha, { type: q.get('type') || 'album', order: q.get('order') || 'timestamp_added_desc', limit: Math.min(Number(q.get('limit') || 24), 60) }));
get(/^\/api\/music\/search$/, (m, q) => musicSearch(ha, q.get('q') || ''));
get(/^\/api\/music\/queue$/, (m, q) => musicQueue(ha, q.get('entity_id')));
get(/^\/api\/music\/home$/, (m, q) => musicHome({ fresh: q.get('fresh') === '1' }));

get(/^\/api\/games$/, () => gamesState());
get(/^\/api\/steam\/library$/, () => steamLibrary());
get(/^\/api\/xbox\/library$/, () => xbox.xboxLibrary(ha));

// Move every open panel to a route (#/showtime, #/watch?brand=netflix, #/games...). Kiosk
// Satellite's navigate service now moves the HA page around the panel, so HA automations reach
// the panel's own routes through here or, as a device, esphome.theater_panel_navigate.
post(/^\/api\/navigate$/, (m, q, body) => {
  const route = String(body.route || '');
  if (!/^#?\/?[a-z]+(\?[\w=&%.,-]*)?$/i.test(route)) throw admin.httpError(400, 'Bad route');
  broadcast('navigate', { route });
  return { ok: true, panels: clients.size };
});

// The seat phone's kids mode (server/seat.mjs).
get(/^\/api\/seat$/, () => seat.state());
post(/^\/api\/seat\/unlock$/, (m, q, body) => seat.unlock(body?.pin));
post(/^\/api\/seat\/lock$/, () => seat.lock());
post(/^\/api\/seat\/touch$/, () => seat.touch());
post(/^\/api\/seat\/ask$/, () => seat.ask());
post(/^\/api\/ratings$/, async (m, q, body) => ({ ok: await seat.ratings(body?.items) }));

post(/^\/api\/action$/, async (m, q, body) => {
  await seat.guard(body);
  const r = await runAction(ha, body);
  // A film is on its way (after the pre-roll, and the projector waking): look for its Plex
  // session sooner than the idle 30 s poll would, so Showtime comes up with the film.
  if (body.action === 'play') for (const s of [8, 20, 35, 50]) setTimeout(pollSessions, s * 1000).unref?.();
  return { ok: true, ...(r && typeof r === 'object' && 'preroll' in r ? { preroll: r.preroll } : {}) };
});

// The panel runs inside Home Assistant's Webpage dashboard, so it must be frameable by HA
// (and nothing else): its own origin plus FRAME_ANCESTORS (e.g. https://home-iot.coulson.io).
// The admin page is never frameable.
// The panel's own pages carry a couple of inline scripts (the import map, the voting page). They
// are allowed by hash, so a stray injected script still cannot run.
// The holiday accent in effect right now; re-checked hourly so a panel left on overnight dresses
// up (or down) on the day without anyone touching it.
const accentNow = () => accents.resolve(config.ui.accent, accents.parseBirthdays(config.ui.birthdays));
let lastAccent = accentNow().id;
setInterval(() => { const id = accentNow().id; if (id !== lastAccent) { lastAccent = id; broadcast('settings', {}); } }, 60 * 60e3).unref();

const inlineHashes = await (async () => {
  const files = ['index.html', 'remote.html', 'admin.html', 'vote.html', 'guest.html', 'marquee.html', 'fxgrid.html', 'basement.html', 'basement/dev.html'];
  const out = new Set();
  for (const f of files) {
    const html = await readFile(join(WEB, f), 'utf8').catch(() => '');
    for (const m of html.matchAll(/<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/g)) {
      out.add(`'sha256-${createHash('sha256').update(m[1]).digest('base64')}'`);
    }
  }
  return [...out].join(' ');
})();

// The origins of the configured sounds, for media-src: the panel plays the pre-roll and the
// intermission march itself when the room's speaker is asleep (server/actions.mjs).
function soundOrigins() {
  const out = new Set();
  for (const url of [config.preroll.url, config.preroll.spookyUrl, config.intermission.url, config.thxUrl]) {
    try { const u = new URL(url); if (/^https?:$/.test(u.protocol)) out.add(u.origin); } catch {}
  }
  return [...out].join(' ');
}

const frameAncestors = (path) => (path.startsWith('/admin') || path.startsWith('/api/admin') ? "'none'" : ["'self'", ...config.frameAncestors].join(' '));

// Admin API. Everything but sign-in needs the admin cookie; changes must be JSON (with the
// SameSite=Strict cookie, that keeps other sites from posting here).
async function adminApi(req, res, path) {
  const method = req.method;
  const body = method === 'POST' ? await readBody(req) : undefined;
  if (path === '/api/admin/login' && method === 'POST') return admin.login(res, body, isHttps(req));
  if (path === '/api/admin/logout' && method === 'POST') return admin.logout(res);
  if (path === '/api/admin/session') return { admin: admin.isAdmin(req), configured: Boolean(config.adminPassword) };
  if (!admin.isAdmin(req)) throw admin.httpError(401, 'Sign in first');
  if (path === '/api/admin/settings' && method === 'GET') return admin.view();
  if (path === '/api/admin/settings' && method === 'POST') { const r = admin.save(body); await applySettings(); return r; }
  if (path === '/api/admin/import' && method === 'POST') { const r = await admin.importContainer(body?.rev); await applySettings(); return r; }
  if (path === '/api/admin/entities') return admin.haEntities(ha);
  if (path === '/api/admin/plex-libraries') return admin.plexLibraries();
  if (path === '/api/admin/light-effects') return admin.lightEffects(ha);
  if (path === '/api/admin/icons') return icons.search(ha, new URL(req.url, 'http://panel').searchParams.get('q'));
  if (path === '/api/admin/test' && method === 'POST') {
    // The Wrapped message goes out through HA, so its test lives here rather than in admin.mjs.
    if (body.service === 'wrapped') {
      const targets = String(body.values?.WRAPPED_NOTIFY ?? config.wrapped.notify.join(',')).split(',').map((s) => s.trim()).filter(Boolean);
      try { const r = await wrapped.send(ha, targets, { test: true }); return { ok: true, detail: `Sent to ${r.sent.join(', ')}` }; }
      catch (e) { return { ok: false, detail: e.message }; }
    }
    return admin.test(body.service, body.values);
  }
  if (path === '/api/admin/plex-pin' && method === 'POST') return admin.plexPinStart();
  if (path.startsWith('/api/admin/plex-pin/')) return admin.plexPinCheck(path.split('/').pop());
  if (path === '/api/admin/plex-account') return admin.plexAccount();
  throw admin.httpError(404, 'Not found');
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://panel');
  const path = url.pathname;
  // Tight by default: the panel loads only its own files, and nothing may be sniffed as a type
  // it is not. Images come from our own proxy, so 'self' covers them too. Sounds may also come
  // from wherever the settings page points the pre-roll and the march (Home Assistant's www
  // folder, say): those origins, and only those, join media-src.
  res.setHeader('Content-Security-Policy',
    `default-src 'self'; script-src 'self' ${inlineHashes}; img-src 'self' data:; media-src 'self' ${soundOrigins()}; style-src 'self' 'unsafe-inline'; font-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors ${frameAncestors(path)}`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');
  try {
    if (!authorized(req, url, res)) {
      res.writeHead(401, { 'content-type': 'text/plain' }).end('Open this page once with ?key=<PANEL_KEY>.');
      return;
    }
    checkPost(req);

    if (path === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write(`event: hello\ndata: ${JSON.stringify({ ha: { connected: ha.connected, configured: ha.configured, states: redact(ha.states) }, sessions, streams, seat: seat.state(), startup: startup.current(), build: config.build.version })}\n\n`);
      clients.add(res);
      hass.panelsChanged();
      if (clients.size === 1) pollSessions(); // first viewer: don't wait for the next poll
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      req.on('close', () => { clearInterval(ping); clients.delete(res); hass.panelsChanged(); });
      return;
    }

    // Artwork for a watched HA entity (media player covers), cached like any other image.
    if (path === '/api/ha-image') {
      const id = url.searchParams.get('e');
      if (id && id === camId()) { res.writeHead(404).end(); return; }
      const st = (entities.includes(id) || id === tidal.ID) && ha.states[id];
      const pic = st?.attributes?.entity_picture;
      if (!pic) { res.writeHead(404).end(); return; }
      // An image entity keeps its URL (and token, for up to 5 minutes) when its picture changes;
      // its state is the time the picture last changed, so it goes into the URL, which is what the
      // image cache and the browser key on. Otherwise a new game showed the last game's artwork.
      const full = pic.startsWith('http') ? pic : config.ha.url + pic;
      const target = id.startsWith('image.') && st.state ? `${full}${full.includes('?') ? '&' : '?'}_v=${encodeURIComponent(st.state)}` : full;
      res.writeHead(302, { location: extImage(target), 'cache-control': 'no-store' }).end();
      return;
    }

    // Container health check: no key, no secrets, just "the server is up".
    if (path === '/healthz') {
      res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end(`ok ${config.build.version}`);
      return;
    }

    // The QR the panel shows for movie night: the address people should open.
    if (path === '/api/vote/qr.svg') {
      const svg = await qrSvg(url.searchParams.get('url') || '/vote');
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-store', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" });
      res.end(svg);
      return;
    }

    // The baby monitor, as HLS (Safari plays it natively). Home network only, whatever the panel
    // key or trusted networks say: a request that arrives through a proxy, or from any address
    // outside the private ranges, is refused. It starts only when a panel asks (start), and the
    // panel simply stops fetching to end it. Only the one configured camera, and only HA's own
    // /api/hls/<token>/... paths, so this cannot become a general proxy into HA.
    if (path === '/api/camera/start' || path === '/api/camera/unlock' || path === '/api/camera/lock' || path.startsWith('/api/camera/hls/') || path.startsWith('/api/camera/webrtc/')) {
      const id = config.entities.babyCamera;
      const ip = req.headers['x-forwarded-for'] === undefined ? clientIp(req, () => false) : null;
      if (!id || !isHomeLan(ip)) { res.writeHead(403, { 'content-type': 'text/plain', 'cache-control': 'no-store' }).end('The camera is available on the home network only.'); return; }
      // WebRTC: the iPad's offer goes to HA (its go2rtc), the answer and HA's candidates come
      // back. The picture then flows straight from HA to the iPad on the home network. The session
      // lives while the iPad keeps it (a keep every 20 s); otherwise it is closed after a minute.
      if (path.startsWith('/api/camera/webrtc/')) {
        if (req.method !== 'POST') { res.writeHead(405).end(); return; }
        const body = await readBody(req);
        let out;
        if (path === '/api/camera/webrtc/offer') { camlock.require(body.token); out = await rtcOffer(id, String(body.offer || '')); }
        else if (path === '/api/camera/webrtc/candidates') out = rtcTake(String(body.session || ''));
        else if (path === '/api/camera/webrtc/close') out = rtcClose(String(body.session || ''));
        else { res.writeHead(404).end(); return; }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(out));
        return;
      }
      if (path === '/api/camera/unlock' || path === '/api/camera/lock') {
        if (req.method !== 'POST') { res.writeHead(405).end(); return; }
        const b = await readBody(req);
        const out = path === '/api/camera/unlock' ? camlock.unlock(String(b.pin || '')) : camlock.lock(b.token);
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(out));
        return;
      }
      if (path === '/api/camera/start') {
        if (req.method !== 'POST') { res.writeHead(405).end(); return; }
        camlock.require((await readBody(req)).token);
        const r = await ha.request({ type: 'camera/stream', entity_id: id, format: 'hls' }, 30000);
        const m = /^\/api\/hls\/([A-Za-z0-9_-]+)\/master_playlist\.m3u8$/.exec(String(r?.url || '').split('?')[0]);
        if (!m) throw admin.httpError(502, 'Home Assistant did not return a stream');
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ src: `/api/camera/hls/${m[1]}/master_playlist.m3u8` }));
        return;
      }
      const m = /^\/api\/camera\/hls\/([A-Za-z0-9_-]+)\/([A-Za-z0-9_./-]+)$/.exec(path);
      if (!m || m[2].includes('..') || !config.ha.url || !config.ha.token) { res.writeHead(404).end(); return; }
      const r = await fetch(`${config.ha.url}/api/hls/${m[1]}/${m[2]}`, { headers: { authorization: `Bearer ${config.ha.token}` }, signal: AbortSignal.timeout(20000) });
      if (!r.ok) { res.writeHead(r.status === 404 ? 404 : 502, { 'cache-control': 'no-store' }).end(); return; }
      res.writeHead(200, { 'content-type': r.headers.get('content-type') || 'application/octet-stream', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(Buffer.from(await r.arrayBuffer()));
      return;
    }

    // A snapshot of the dog camera, so the panel never needs an HA token. Only that one entity,
    // and only while it is configured, so this cannot become a general camera proxy.
    if (path === '/api/camera.jpg') {
      const id = config.entities.dogCamera;
      if (!id || !config.ha.url || !config.ha.token) { res.writeHead(404).end(); return; }
      const r = await fetch(`${config.ha.url}/api/camera_proxy/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${config.ha.token}` } });
      if (!r.ok) { res.writeHead(502).end(); return; }
      res.writeHead(200, { 'content-type': r.headers.get('content-type') || 'image/jpeg', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
      res.end(Buffer.from(await r.arrayBuffer()));
      return;
    }

    // One icon as SVG, e.g. /api/icon/mdi/microsoft-xbox.svg. Never framed or scripted.
    const ic = /^\/api\/icon\/([a-z0-9-]+)\/([a-z0-9-]+)\.svg$/.exec(path);
    if (ic) {
      const svg = await icons.iconSvg(ha, ic[1], ic[2]);
      if (!svg) { res.writeHead(404, { 'cache-control': 'max-age=300' }).end(); return; }
      res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=31536000, immutable', 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'", 'x-content-type-options': 'nosniff' });
      res.end(svg);
      return;
    }

    if (path.startsWith('/api/admin/')) {
      try { return json(res, 200, await adminApi(req, res, path)); }
      catch (e) { return json(res, e.status || 502, { error: e.message }); }
    }
    if (path === '/admin' || path === '/admin/') return serveFile(res, join(WEB, 'admin.html'));
    if (path === '/vote' || path === '/vote/') return serveFile(res, join(WEB, 'vote.html'));
    if (path === '/guest' || path === '/guest/') return serveFile(res, join(WEB, 'guest.html'));
    // The phone remote: the panel's controls and Watch at phone width (home network only).
    if (path === '/remote' || path === '/remote/') return serveFile(res, join(WEB, 'remote.html'));
    // The same remote for an old iPad (Safari 12): plain script, always the seat remote.
    if (path === '/lite' || path === '/lite/') return serveFile(res, join(WEB, 'lite.html'));
    if (path === '/marquee' || path === '/marquee/') return serveFile(res, join(WEB, 'marquee.html'));

    if (path.startsWith('/api/')) {
      for (const [method, re, fn] of routes) {
        const m = path.match(re);
        if (!m || method !== req.method) continue;
        const body = method === 'POST' ? await readBody(req) : undefined;
        return json(res, 200, await fn(m, url.searchParams, body));
      }
      return json(res, 404, { error: 'Not found' });
    }

    if (path.startsWith('/img/')) return serveImage(req, res);
    if (VENDOR[path]) return serveFile(res, join(MODULES, VENDOR[path]), 'public, max-age=2592000');
    const f = FONTS.exec(path);
    if (f) return serveFile(res, join(MODULES, '@fontsource', f[2], 'files', f[1]), 'public, max-age=31536000, immutable');

    // Static UI. Every unknown path serves the app so /watch, /music etc. can be bookmarked.
    const rel = normalize(path).replace(/^(\.\.[/\\])+/, '');
    if (rel !== '/' && extname(rel)) return serveFile(res, join(WEB, rel));
    return serveFile(res, join(WEB, 'index.html'));
  } catch (e) {
    // Errors that know their status (bad input, not found) keep it; anything else is an upstream
    // (Plex, Seerr, HA) or unexpected failure.
    console.warn(`[http] ${req.method} ${path}: ${e.message}`);
    if (!res.headersSent) json(res, e.status || 502, { error: e.message });
  }
});

await initImageCache();
sleep.init({ ha, broadcast, run: (body) => runAction(ha, body), script: (name, vars) => script(ha, name, vars) });
albumColours.init({ ha, broadcast });
// A light in the settings that is a group (light.media: the four downlights) brings its bulbs into
// the subscription, so the panels can offer their effects and Album colours can colour each one.
ha.on('states', () => {
  const extra = config.entities.lights.flatMap((id) => lightMembers(ha, id)).filter((id) => !entities.includes(id));
  if (!extra.length) return;
  entities = [...entities, ...extra];
  ha.reconfigure({ url: config.ha.url, token: config.ha.token, entities });
});
hass.init({ ha, broadcast, run: (body) => runAction(ha, body), save: async (body) => admin.save(body), applySettings, panels: () => clients.size, voice: (body) => voiceIntent(body) });
hass.apply();
tonight.init({ ha, broadcast, onChange: (plan) => hass.tonight(plan) });
seat.init({ ha, broadcast });
player.init({ ha, broadcast });
startup.init({ ha, broadcast });
tidal.init({ ha, broadcast });
ha.start();
pollSessions();
if (config.media.on) { plex.warmMovies(); }
wrapped.schedule(ha);
server.listen(config.port, () => {
  console.log(`[panel] theater-panel ${config.build.version}${config.build.time ? ` (${config.build.time})` : ''}`);
  console.log(`[panel] listening on :${config.port}`);
  console.log(`[panel] HA ${config.ha.url || '(not set)'} | Stremio ${config.media.on ? config.stremio.email || 'auth key' : '(not set)'} | Seerr ${config.seerr.url || '(not set)'}`);
});
