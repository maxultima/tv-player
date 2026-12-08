// Pure SWEET.TV API helpers & parsers (unit-testable without Tauri/DOM).

export const SWEET_CLIENT_VERSION = '3.7.1';
export const SWEET_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

const PALETTE = ['#e11d48', '#2563eb', '#059669', '#d97706', '#7c3aed', '#0891b2', '#db2777', '#65a30d', '#ea580c', '#4f46e5'];

function colorFor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) | 0;
  return PALETTE[Math.abs(h) % PALETTE.length];
}

function initialsFor(name) {
  const parts = String(name || '').trim().split(/\s+/).filter(Boolean);
  if (!parts.length) return '?';
  if (parts.length === 1) return parts[0].slice(0, 3).toUpperCase();
  return (parts[0][0] + parts[1][0]).toUpperCase();
}

export function buildSweetDevicePayload(uuid, mac = '02:00:00:00:00:01') {
  return {
    type: 'DT_AndroidTV',
    mac: String(mac || '02:00:00:00:00:01'),
    firmware: { versionCode: 1301, versionString: SWEET_CLIENT_VERSION, modules: [] },
    sub_type: 'DST_Unknown',
    uuid: String(uuid || ''),
    screen_info: { width: 1920, height: 1080, aspectRatio: 'AR_16_9' },
    application: { type: 'AT_SWEET_TV_Player' },
    vendor: 'unknown',
    supported_drm: {
      aes128: false,
      widevineModular: true,
      widevineClassic: false,
      playReady: false,
      fairPlay: false,
    },
    guid: '',
    system: '',
    system_info: {
      network_connection_type: 'NCT_Unknown',
      os_version: '23',
      total_memory: 2,
      hardware: '',
    },
  };
}

export function buildSweetConnectUrl(authCode) {
  return 'https://sweet.tv/addDevice?connectCode=' + encodeURIComponent(String(authCode || '').trim());
}

export function parseSweetStartResponse(body) {
  if (!body || typeof body !== 'object') {
    throw new Error('SWEET.TV: neplatná odpověď Start');
  }
  const result = String(body.result || body.status || '');
  const authCode = body.auth_code ? String(body.auth_code).trim() : '';
  if (result !== 'OK' || !authCode) {
    throw new Error('SWEET.TV: ' + (result || body.message || 'START_ERROR'));
  }
  return { authCode, connectUrl: buildSweetConnectUrl(authCode) };
}

export function parseSweetStatusResponse(body) {
  if (!body || typeof body !== 'object') {
    return { state: 'pending' };
  }
  const result = String(body.result || body.status || '');
  if (result === 'COMPLETED' && body.access_token) {
    const expiresIn = Math.max(60, Number(body.expires_in) || 3600);
    return {
      state: 'completed',
      auth: {
        accessToken: String(body.access_token),
        refreshToken: body.refresh_token ? String(body.refresh_token) : null,
        expiresIn,
      },
    };
  }
  if (result === 'EXPIRED' || result === 'NOT_FOUND' || result === 'ERROR') {
    return { state: 'expired', code: result };
  }
  return { state: 'pending', code: result || 'WAITING' };
}

export function parseSweetAuthResponse(body) {
  if (!body || typeof body !== 'object') {
    throw new Error('SWEET.TV: neplatná odpověď serveru');
  }
  const result = String(body.result || body.status || '');
  const okResult = !result || result === 'OK' || result === 'COMPLETED';
  if (!okResult || !body.access_token) {
    const code = result || body.message || 'AUTH_ERROR';
    throw new Error('SWEET.TV: ' + code);
  }
  const expiresIn = Math.max(60, Number(body.expires_in) || 3600);
  return {
    accessToken: String(body.access_token),
    refreshToken: body.refresh_token ? String(body.refresh_token) : null,
    expiresIn,
  };
}

/**
 * Decodes JWT `exp` claim (in ms) from a SWEET.TV access token, or returns null.
 */
export function decodeSweetJwtExpMs(token) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length < 2) return null;
  try {
    const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    const pad = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
    const jsonStr = typeof atob === 'function'
      ? atob(pad)
      : Buffer.from(pad, 'base64').toString('utf8');
    const payload = JSON.parse(jsonStr);
    const exp = Number(payload && payload.exp);
    if (Number.isFinite(exp) && exp > 1e9) return exp * 1000;
  } catch {}
  return null;
}

/**
 * Computes conservative token expiration timestamp (ms) from both JWT `exp` and `expires_in`.
 */
export function computeSweetExpiresAt(accessToken, expiresIn, nowMs = Date.now()) {
  const jwtExp = decodeSweetJwtExpMs(accessToken);
  const raw = Number(expiresIn);
  let fromField = null;
  if (Number.isFinite(raw) && raw > 0) {
    if (raw > 1e12) fromField = raw;
    else if (raw > 1e9) fromField = raw * 1000;
    else fromField = nowMs + Math.max(60, raw) * 1000;
  }
  if (jwtExp && fromField) return Math.min(jwtExp, fromField);
  if (jwtExp) return jwtExp;
  if (fromField) return fromField;
  return nowMs + 3600 * 1000;
}

/**
 * Detects whether a SWEET.TV HTTP status + JSON body indicates an expired/rejected access token.
 */
export function isSweetAuthError(status, body) {
  if (Number(status) === 401) return true;
  if (!body || typeof body !== 'object') return false;
  if (Number(body.code) === 16) return true; // gRPC UNAUTHENTICATED
  const tag = String(body.result || body.status || '').trim().toLowerCase();
  if (tag === 'noauth' || tag === 'autherror' || tag === 'auth_error' || tag === 'unauthenticated' || tag === 'tokenexpired' || tag === 'token_expired') {
    return true;
  }
  const msg = String(body.message || '').trim().toLowerCase();
  if (msg && (/token.*expir|invalid.*(bearer|token)|auth\s*error|unauth|no\s*auth/.test(msg))) {
    return true;
  }
  return false;
}

function fmtHm(sec) {
  const d = new Date(sec * 1000);
  return String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0');
}

export function parseSweetEpgList(rawEpg, channelCatchup = false) {
  if (!Array.isArray(rawEpg)) return [];
  const rows = [];
  for (const p of rawEpg) {
    if (!p || typeof p !== 'object') continue;
    const sSec = Number(p.time_start);
    const eSec = Number(p.time_stop);
    if (!Number.isFinite(sSec) || !Number.isFinite(eSec) || eSec <= sSec) continue;
    const title = String(p.text || p.title || '').trim();
    if (!title) continue;
    const desc = String(p.description || p.about || '').trim();
    const img = p.preview_url_ext || p.preview_url || p.image_url || null;
    const sMs = sSec * 1000;
    const eMs = eSec * 1000;
    rows.push({
      id: p.id != null ? String(p.id) : null,
      t: fmtHm(sSec),
      e: fmtHm(eSec),
      title,
      desc,
      img: img ? String(img) : null,
      s: sMs,
      e2: eMs,
      day: new Date(sMs).toDateString(),
      canTimeshift: Boolean(channelCatchup && p.available !== false && p.id != null),
    });
  }
  rows.sort((a, b) => a.s - b.s);
  return rows;
}

export function parseSweetChannelsResponse(body) {
  if (!body || typeof body !== 'object') {
    throw new Error('SWEET.TV: neplatná odpověď GetChannels');
  }
  if (body.status && body.status !== 'OK') {
    throw new Error('SWEET.TV: ' + body.status);
  }
  const rawList = Array.isArray(body.list) ? body.list : [];
  const channels = [];
  const epgByChannel = {};
  const seen = new Set();

  for (const ch of rawList) {
    if (!ch || typeof ch !== 'object' || ch.id == null) continue;
    const swId = String(ch.id);
    if (seen.has(swId)) continue;
    seen.add(swId);

    const name = String(ch.name || '').trim();
    if (!name) continue;
    const available = ch.available !== false;
    const catchup = Boolean(ch.catchup && available);
    const catchupDays = Number(ch.catchup_duration) || 0;
    const logo = ch.icon_v2_url || ch.icon_url || null;
    const lcn = Number.isFinite(Number(ch.number)) ? Number(ch.number) : 999999;

    const epgRows = parseSweetEpgList(ch.epg, catchup);
    if (epgRows.length) epgByChannel[swId] = epgRows;

    channels.push({
      swId,
      name,
      ini: initialsFor(name),
      color: colorFor(name),
      logo: logo ? String(logo) : null,
      streamUrl: null,
      locked: !available,
      noAccess: !available,
      timeshift: catchup ? Math.max(1, catchupDays) * 24 : 0,
      lcn,
      now: '',
      pct: null,
    });
  }

  channels.sort((a, b) => (a.lcn - b.lcn) || a.name.localeCompare(b.name, 'cs'));
  return { channels, epgByChannel };
}

export function buildSweetStreamUrl(httpStream) {
  if (!httpStream || typeof httpStream !== 'object') return null;
  const hostObj = httpStream.host || {};
  const address = String(hostObj.address || '').trim();
  const path = String(httpStream.url || '').trim();
  if (!address || !path) return null;
  if (/^https?:\/\//i.test(path)) return path;
  const port = Number(hostObj.port);
  const portPart = Number.isFinite(port) && port > 0 && port !== 443 && port !== 80 ? ':' + port : '';
  const normPath = path.startsWith('/') ? path : '/' + path;
  return 'https://' + address + portPart + normPath;
}

export function parseSweetOpenStreamResponse(body) {
  if (!body || typeof body !== 'object') {
    throw new Error('SWEET.TV: neplatná odpověď OpenStream');
  }
  const result = String(body.result || body.status || '');
  if (result !== 'OK') {
    const code = body.code != null ? ` (code ${body.code})` : '';
    throw new Error('SWEET.TV OpenStream: ' + (result || body.message || 'ERROR') + code);
  }
  const url = buildSweetStreamUrl(body.http_stream);
  if (!url) throw new Error('SWEET.TV: chybí URL streamu');
  const scheme = String(body.scheme || '').toUpperCase();
  const drmType = String(body.drm_type || '').toUpperCase();
  const licenseServer = body.license_server ? String(body.license_server) : null;
  const drm = (drmType === 'DRM_WIDEVINE' && licenseServer) ? { licenceUrl: licenseServer } : null;
  return {
    streamId: body.stream_id != null ? Number(body.stream_id) : null,
    url,
    scheme: scheme || (/\.mpd(\?|$)/i.test(url) ? 'HTTP_DASH' : 'HTTP_HLS'),
    drm,
    thumbnails: body.thumbnails || null,
  };
}

function resolveRelUrl(uri, baseUrl) {
  try { return new URL(uri, baseUrl).href; } catch { return uri; }
}

/**
 * Extracts best #EXT-X-IMAGE-STREAM-INF URI from an HLS master playlist.
 * Prefers width closest to 320px for crisp, fast seek previews.
 */
export function parseHlsImageStreamUrl(masterText, baseUrl) {
  if (!masterText || typeof masterText !== 'string') return null;
  const lines = masterText.split(/\r?\n/);
  const cands = [];
  for (const raw of lines) {
    const line = raw.trim();
    if (!line.startsWith('#EXT-X-IMAGE-STREAM-INF:')) continue;
    const uriM = /URI="([^"]+)"/i.exec(line);
    if (!uriM) continue;
    const resM = /RESOLUTION=(\d+)x(\d+)/i.exec(line);
    const w = resM ? Number(resM[1]) : 320;
    const h = resM ? Number(resM[2]) : 180;
    cands.push({ url: resolveRelUrl(uriM[1], baseUrl), w, h });
  }
  if (!cands.length) return null;
  cands.sort((a, b) => Math.abs(a.w - 320) - Math.abs(b.w - 320));
  return cands[0];
}

export function parseHlsFirstStreamUrl(masterText, baseUrl) {
  if (!masterText || typeof masterText !== 'string') return null;
  const lines = masterText.split(/\r?\n/);
  let expectUri = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-STREAM-INF:')) { expectUri = true; continue; }
    if (expectUri && !line.startsWith('#')) return resolveRelUrl(line, baseUrl);
  }
  return null;
}

export function parseHlsStartPdtMs(mediaText) {
  if (!mediaText || typeof mediaText !== 'string') return null;
  const m = /#EXT-X-PROGRAM-DATE-TIME:([^\r\n]+)/i.exec(mediaText);
  if (!m) return null;
  const ms = Date.parse(m[1].trim());
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Parses an HLS image media playlist (#EXT-X-TILES or single-frame #EXTINF entries).
 */
export function parseHlsThumbPlaylist(playlistText, baseUrl) {
  if (!playlistText || typeof playlistText !== 'string') return [];
  const lines = playlistText.split(/\r?\n/);
  const items = [];
  let curSec = 0;
  let curPdt = null;
  let pendingDur = 0;
  let pendingTile = null;

  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-PROGRAM-DATE-TIME:')) {
      const ms = Date.parse(line.slice(25).trim());
      if (Number.isFinite(ms)) curPdt = ms;
    } else if (line.startsWith('#EXTINF:')) {
      const d = parseFloat(line.slice(8).split(',')[0]);
      if (Number.isFinite(d) && d > 0) pendingDur = d;
    } else if (line.startsWith('#EXT-X-TILES:')) {
      const layM = /LAYOUT=(\d+)x(\d+)/i.exec(line);
      const durM = /DURATION=([\d.]+)/i.exec(line);
      pendingTile = {
        cols: layM ? Math.max(1, Number(layM[1])) : 1,
        rows: layM ? Math.max(1, Number(layM[2])) : 1,
        tileDur: durM ? parseFloat(durM[1]) : 0,
      };
    } else if (!line.startsWith('#')) {
      const dur = pendingDur > 0 ? pendingDur : (pendingTile && pendingTile.tileDur > 0 ? pendingTile.tileDur * pendingTile.cols * pendingTile.rows : 10);
      const cols = pendingTile ? pendingTile.cols : 1;
      const rows = pendingTile ? pendingTile.rows : 1;
      const tileDur = (pendingTile && pendingTile.tileDur > 0) ? pendingTile.tileDur : (dur / Math.max(1, cols * rows));
      items.push({
        url: resolveRelUrl(line, baseUrl),
        startSec: curSec,
        endSec: curSec + dur,
        pdtMs: curPdt,
        cols,
        rows,
        tileDur,
      });
      curSec += dur;
      if (curPdt !== null) curPdt += Math.round(dur * 1000);
      pendingDur = 0;
      pendingTile = null;
    }
  }
  return items;
}

/**
 * Resolves the sprite URL and grid cell for a given target timestamp (ms) or relative offset (sec).
 */
export function resolveSweetThumb(items, targetMs, offsetSec = 0) {
  if (!Array.isArray(items) || !items.length) return null;
  let item = null;
  let localSec = 0;

  // Prefer PROGRAM-DATE-TIME matching when available
  if (Number.isFinite(targetMs) && items[0].pdtMs != null) {
    for (const it of items) {
      if (it.pdtMs == null) continue;
      const endMs = it.pdtMs + (it.endSec - it.startSec) * 1000;
      if (targetMs >= it.pdtMs && targetMs <= endMs) {
        item = it;
        localSec = (targetMs - it.pdtMs) / 1000;
        break;
      }
    }
    if (!item) {
      if (targetMs < items[0].pdtMs) { item = items[0]; localSec = 0; }
      else {
        item = items[items.length - 1];
        localSec = Math.max(0, item.endSec - item.startSec - 0.01);
      }
    }
  } else {
    const sec = Math.max(0, Number(offsetSec) || 0);
    item = items.find((it) => sec >= it.startSec && sec < it.endSec) || items[items.length - 1];
    localSec = Math.max(0, sec - item.startSec);
  }

  const total = Math.max(1, item.cols * item.rows);
  const idx = Math.max(0, Math.min(total - 1, Math.floor(localSec / Math.max(0.1, item.tileDur))));
  const col = idx % item.cols;
  const row = Math.floor(idx / item.cols);
  return {
    url: item.url,
    cols: item.cols,
    rows: item.rows,
    col,
    row,
  };
}
