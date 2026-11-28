// What the Google TV Streamer is showing, for the labels on the wall panel and the phone: the app
// in front (from the Android TV Remote entity, which only knows package names) and, when the app
// reports to Google Cast (YouTube, Spotify, Netflix, Stremio, Music Assistant), its title, artist,
// play state and position from the Cast entity.
const APPS = [
  [/^com\.netflix\./, 'netflix', 'Netflix'],
  [/^com\.stremio\./, 'stremio', 'Stremio'],
  [/^com\.google\.android\.youtube/, 'youtube', 'YouTube'],
  [/^com\.teamsmart\.videomanager/, 'youtube', 'YouTube'],          // SmartTube
  [/^org\.smarttube/, 'youtube', 'YouTube'],
  [/^io\.gh\.reisxd\.tizentube/, 'youtube', 'YouTube'],       // TizenTube
  // External players Stremio hands streams to: shown as Stremio.
  [/^(com\.brouken\.player|com\.mxtech\.videoplayer|org\.videolan\.vlc|org\.courville\.nova|is\.xyz\.mpv)/, 'stremio', 'Stremio'],                        // SmartTube (current package)
  [/^com\.amazon\.amazonvideo/, 'prime', 'Prime Video'],
  [/^com\.spotify\./, null, 'Spotify'],
  [/^com\.disney\./, null, 'Disney+'],
  [/^com\.plexapp\./, null, 'Plex'],
  [/^com\.aspiro\.tidal/, null, 'TIDAL'],
  [/^com\.nuvio\./, null, 'Nuvio'],
  [/launcher|projengmenu/, null, 'Home screen'],                  // projengmenu: Projectivy on the Shield
  [/mediashell/, null, 'Casting'],
];
// The apps worth naming on Now playing. Anything else (Play Store, Settings...) gets no name.
const MEDIA_NAMES = ['Netflix', 'Stremio', 'YouTube', 'Prime Video', 'Spotify', 'Disney+', 'Plex', 'TIDAL', 'Nuvio'];
const CAST_KEYS = { Netflix: 'netflix', YouTube: 'youtube', Stremio: 'stremio', 'Prime Video': 'prime' };

// The Shield's ADB entity says "playing" for the whole box, not for the app in front. Its play
// state is only worth believing for the named media apps and Cast (mediashell).
export function adbTrusted(cast) {
  const a = cast?.attributes || {};
  if (typeof a.adb_response !== 'string') return true;
  const pkg = a.app_id || '';
  const hit = APPS.find(([re]) => re.test(pkg));
  return /mediashell/.test(pkg) || Boolean(hit && MEDIA_NAMES.includes(hit[2]));
}

const isUp = (st) => Boolean(st) && !['off', 'unavailable', 'unknown', 'standby'].includes(st.state);

export function streamerNow(tv, cast) {
  if (!isUp(tv)) return { on: false, name: 'Off', label: '', key: null };
  const pkg = tv.attributes?.app_id || '';
  const hit = APPS.find(([re]) => re.test(pkg));
  const c = cast && ['playing', 'paused', 'buffering', 'idle'].includes(cast.state) ? cast : null;
  const ca = c?.attributes || {};
  // The Cast app's own name when the package is unknown or a stand-in (Casting).
  const name = hit && !/mediashell/.test(pkg) ? hit[2] : ca.app_name || (hit ? hit[2] : 'An app');
  const key = (hit && hit[1]) || CAST_KEYS[ca.app_name] || null;
  // Cast details only when they are about the same app (a stale Cast session can outlive it).
  // (On the Shield this is the ADB entity, which names the app by its package, like the TV entity.)
  const same = c && (!hit || hit[2] === ca.app_name || ca.app_name === pkg || /mediashell|launcher|projengmenu/.test(pkg) || ca.app_name === 'Music Assistant');
  // A reader-friendly app name for Now playing, or '' for apps not worth naming.
  const label = same && ca.app_name === 'Music Assistant' ? 'Music' : MEDIA_NAMES.includes(name) ? name : '';
  // On the Shield the play-state entity is ADB, which says "playing" for the whole box (Play Store,
  // the Projectivy launcher), not for the app. Trust it only for the named media apps and Cast.
  const trust = !(c && typeof ca.adb_response === 'string') || Boolean(label) || /mediashell/.test(pkg);
  const live = same && trust;
  return {
    on: true,
    name,
    label,
    key,
    home: name === 'Home screen' && !live,
    title: live ? ca.media_title || '' : '',
    artist: live ? ca.media_artist || ca.media_series_title || '' : '',
    state: live ? c.state : null,
    cast: live ? c : null,
  };
}
