// Nuvio on the Shield. Nuvio publishes what it plays to the Shield's Google Cast entity
// (media_player.shield_3, ENTITY_SHIELD_GCAST): the title, for a show "S1:E6 – Episode title"
// in the artist field and for a film its year, the length, the position, and TMDB's poster.
// It sends no IMDb id, so the panel finds one on TMDB by name, confirmed by that poster
// (tmdb.imdbByPoster), which brings Stremio's artwork, synopsis and cast to Now playing.

import { imdbByPoster } from './tmdb.mjs';

export const NUVIO_APP = 'com.nuvio.app';

// "S1:E6 – Closing Arguments" (any dash, the title optional).
const EPISODE = /^S(\d+)\s*:\s*E(\d+)(?:\s*[–—-]\s*(.*))?$/i;

// Nuvio's Cast state as plain facts, or null when Cast isn't showing Nuvio playing or paused.
export function readCast(st) {
  const a = st?.attributes || {};
  if (!st || !['playing', 'paused', 'buffering'].includes(st.state)) return null;
  if (!/nuvio/i.test(a.app_name || '')) return null;
  const title = String(a.media_title || '').trim();
  if (!title) return null;
  const artist = String(a.media_artist || '').trim();
  const ep = EPISODE.exec(artist);
  const year = !ep && /^(19|20)\d{2}$/.test(artist) ? Number(artist) : null;
  // TMDB's poster file, from "https://image.tmdb.org/t/p/w500/abc.jpg".
  const posterFile = /^https:\/\/image\.tmdb\.org\/t\/p\/[a-z0-9]+(\/[\w-]+\.(?:jpg|png))$/i.exec(a.entity_picture || '')?.[1] || null;
  return {
    state: st.state === 'paused' ? 'paused' : 'playing',
    title,
    year,
    season: ep ? Number(ep[1]) : null,
    episode: ep ? Number(ep[2]) : null,
    episodeTitle: ep && ep[3] ? ep[3].trim() : null,
    duration: Number(a.media_duration) > 0 ? Number(a.media_duration) : null,
    posterFile,
  };
}

// The IMDb id for what Nuvio is playing: '' while it is being looked up or when TMDB has no
// match (the screens then show what Cast gives, without artwork, synopsis or cast).
const ids = new Map();
export function imdbFor(m) {
  if (!m?.posterFile) return '';
  const key = `${m.season != null ? 's' : 'm'}:${m.title}:${m.year || ''}:${m.posterFile}`;
  if (ids.has(key)) return ids.get(key) || '';
  ids.set(key, null);
  if (ids.size > 200) ids.delete(ids.keys().next().value);
  imdbByPoster({ series: m.season != null, title: m.title, year: m.year, posterFile: m.posterFile })
    .then((id) => ids.set(key, id || ''))
    // A failed lookup (no key, TMDB down) is tried again after ten minutes.
    .catch((err) => { ids.set(key, ''); setTimeout(() => ids.delete(key), 10 * 60e3).unref?.(); console.warn('[nuvio] TMDB match failed:', err.message); });
  return '';
}
