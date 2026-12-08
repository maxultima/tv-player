import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { liveState } from '../src/lib/epg.js';
import {
  buildSweetDevicePayload,
  buildSweetConnectUrl,
  parseSweetAuthResponse,
  decodeSweetJwtExpMs,
  computeSweetExpiresAt,
  isSweetAuthError,
  parseSweetStartResponse,
  parseSweetStatusResponse,
  parseSweetChannelsResponse,
  parseSweetEpgList,
  buildSweetStreamUrl,
  parseSweetOpenStreamResponse,
  parseHlsImageStreamUrl,
  parseHlsFirstStreamUrl,
  parseHlsStartPdtMs,
  parseHlsThumbPlaylist,
  resolveSweetThumb,
} from '../src/lib/sweettv.js';

describe('SWEET.TV parsers', () => {
  it('buildSweetDevicePayload sets persistent uuid, mac, and Widevine modular flag', () => {
    const dev = buildSweetDevicePayload('1234-5678', 'aa:bb:cc:dd:ee:ff');
    assert.equal(dev.uuid, '1234-5678');
    assert.equal(dev.mac, 'aa:bb:cc:dd:ee:ff');
    assert.equal(dev.type, 'DT_AndroidTV');
    assert.equal(dev.supported_drm.widevineModular, true);
  });

  it('parseSweetStartResponse and parseSweetStatusResponse handle device-code pairing', () => {
    const started = parseSweetStartResponse({ result: 'OK', auth_code: 'AKUJWE' });
    assert.equal(started.authCode, 'AKUJWE');
    assert.equal(started.connectUrl, buildSweetConnectUrl('AKUJWE'));
    assert.equal(started.connectUrl, 'https://sweet.tv/addDevice?connectCode=AKUJWE');

    assert.equal(parseSweetStatusResponse({ result: 'WAITING' }).state, 'pending');
    assert.equal(parseSweetStatusResponse({ result: 'EXPIRED' }).state, 'expired');
    const done = parseSweetStatusResponse({
      result: 'COMPLETED',
      access_token: 'tok-a',
      refresh_token: 'tok-r',
      expires_in: 7200,
    });
    assert.equal(done.state, 'completed');
    assert.deepEqual(done.auth, { accessToken: 'tok-a', refreshToken: 'tok-r', expiresIn: 7200 });
  });

  it('parseSweetAuthResponse extracts tokens and enforces minimum ttl', () => {
    const ok = parseSweetAuthResponse({
      result: 'OK',
      access_token: 'acc-123',
      refresh_token: 'ref-456',
      expires_in: 3600,
    });
    assert.deepEqual(ok, { accessToken: 'acc-123', refreshToken: 'ref-456', expiresIn: 3600 });
    const bare = parseSweetAuthResponse({ access_token: 'acc-789', expires_in: 1800 });
    assert.deepEqual(bare, { accessToken: 'acc-789', refreshToken: null, expiresIn: 1800 });
    assert.throws(() => parseSweetAuthResponse({ result: 'INCORRECT_PASSWORD' }), /INCORRECT_PASSWORD/);
  });

  it('decodeSweetJwtExpMs, computeSweetExpiresAt, and isSweetAuthError detect expired tokens', () => {
    const expSec = 1800000000;
    const payloadB64 = Buffer.from(JSON.stringify({ exp: expSec })).toString('base64url');
    const jwt = `eyJhbGciOiJIUzI1NiJ9.${payloadB64}.sig`;
    assert.equal(decodeSweetJwtExpMs(jwt), expSec * 1000);
    assert.equal(decodeSweetJwtExpMs('not-a-jwt'), null);

    const nowMs = (expSec - 600) * 1000;
    // JWT exp is earlier than expires_in (3600s), so computeSweetExpiresAt picks the earlier one.
    assert.equal(computeSweetExpiresAt(jwt, 3600, nowMs), expSec * 1000);
    // Relative expires_in earlier than JWT exp.
    assert.equal(computeSweetExpiresAt(jwt, 120, nowMs), nowMs + 120 * 1000);
    // Unix-seconds expires_in works without multiplying to year 2080+.
    assert.equal(computeSweetExpiresAt('opaque', expSec, nowMs), expSec * 1000);

    assert.equal(isSweetAuthError(401, { code: 16, message: 'token is expired' }), true);
    assert.equal(isSweetAuthError(200, { code: 16, message: 'invalid bearer token' }), true);
    assert.equal(isSweetAuthError(200, { result: 'AuthError' }), true);
    assert.equal(isSweetAuthError(200, { status: 'NoAuth' }), true);
    assert.equal(isSweetAuthError(200, { result: 'OK' }), false);
    assert.equal(isSweetAuthError(400, { code: 3, message: 'invalid data' }), false);
  });

  it('parseSweetEpgList sorts programs, includes e2/day/end-time, and works with liveState', () => {
    const rows = parseSweetEpgList([
      { id: 2, text: 'Later', time_start: 1700003600, time_stop: 1700007200, available: true, preview_url_ext: 'https://img/2.jpg' },
      { id: 1, text: 'Earlier', time_start: 1700000000, time_stop: 1700003600, available: false },
    ], true);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].title, 'Earlier');
    assert.equal(rows[0].canTimeshift, false);
    assert.equal(rows[0].s, 1700000000 * 1000);
    assert.equal(rows[0].e2, 1700003600 * 1000);
    assert.match(rows[0].t, /^\d{2}:\d{2}$/);
    assert.match(rows[0].e, /^\d{2}:\d{2}$/);
    assert.ok(rows[0].day);
    assert.equal(rows[1].title, 'Later');
    assert.equal(rows[1].canTimeshift, true);
    assert.equal(rows[1].img, 'https://img/2.jpg');

    const live = liveState(rows, 1700001800 * 1000);
    assert.ok(live);
    assert.equal(live.now, 'Earlier');
    assert.equal(live.pct, 50);
  });

  it('parseSweetChannelsResponse sorts by number, marks locked, and extracts per-channel EPG', () => {
    const parsed = parseSweetChannelsResponse({
      status: 'OK',
      list: [
        {
          id: 20, name: 'Locked TV', number: 5, available: false, catchup: true, catchup_duration: 7,
          icon_url: 'https://img/locked.png',
        },
        {
          id: 10, name: 'CT1 HD', number: 1, available: true, catchup: true, catchup_duration: 7,
          icon_v2_url: 'https://img/ct1.png',
          epg: [{ id: 99, text: 'Udalosti', time_start: 1700000000, time_stop: 1700003600, available: true }],
        },
      ],
    });
    assert.equal(parsed.channels.length, 2);
    assert.equal(parsed.channels[0].swId, '10');
    assert.equal(parsed.channels[0].locked, false);
    assert.equal(parsed.channels[0].timeshift, 168);
    assert.equal(parsed.channels[0].logo, 'https://img/ct1.png');
    assert.equal(parsed.channels[1].swId, '20');
    assert.equal(parsed.channels[1].locked, true);
    assert.equal(parsed.channels[1].timeshift, 0);
    assert.equal(parsed.epgByChannel['10'].length, 1);
    assert.equal(parsed.epgByChannel['10'][0].title, 'Udalosti');
  });

  it('buildSweetStreamUrl and parseSweetOpenStreamResponse handle HLS and Widevine DASH', () => {
    assert.equal(
      buildSweetStreamUrl({ host: { address: 'cdn.sweet.tv', port: 443 }, url: '/live/10/index.m3u8' }),
      'https://cdn.sweet.tv/live/10/index.m3u8',
    );
    const hls = parseSweetOpenStreamResponse({
      result: 'OK',
      stream_id: 555,
      scheme: 'HTTP_HLS',
      drm_type: 'DRM_NONE',
      http_stream: { host: { address: 'cdn.sweet.tv', port: 443 }, url: '/live/10/index.m3u8' },
    });
    assert.equal(hls.streamId, 555);
    assert.equal(hls.scheme, 'HTTP_HLS');
    assert.equal(hls.drm, null);

    const dash = parseSweetOpenStreamResponse({
      result: 'OK',
      stream_id: 777,
      scheme: 'HTTP_DASH',
      drm_type: 'DRM_WIDEVINE',
      license_server: 'https://drm.sweet.tv/widevine',
      http_stream: { host: { address: 'cdn.sweet.tv', port: 8443 }, url: '/live/20/manifest.mpd' },
    });
    assert.equal(dash.url, 'https://cdn.sweet.tv:8443/live/20/manifest.mpd');
    assert.equal(dash.scheme, 'HTTP_DASH');
    assert.deepEqual(dash.drm, { licenceUrl: 'https://drm.sweet.tv/widevine' });
  });

  it('parseHlsImageStreamUrl, parseHlsThumbPlaylist, and resolveSweetThumb handle 2D tiles', () => {
    const master = [
      '#EXTM3U',
      '#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=12000,RESOLUTION=160x90,CODECS="jpeg",URI="thumbs_160.m3u8"',
      '#EXT-X-IMAGE-STREAM-INF:BANDWIDTH=24000,RESOLUTION=320x180,CODECS="jpeg",URI="thumbs_320.m3u8"',
    ].join('\n');
    const picked = parseHlsImageStreamUrl(master, 'https://cdn.sweet.tv/live/10/master.m3u8');
    assert.equal(picked.url, 'https://cdn.sweet.tv/live/10/thumbs_320.m3u8');
    assert.equal(picked.w, 320);

    const media = [
      '#EXTM3U',
      '#EXT-X-PROGRAM-DATE-TIME:2026-12-04T09:00:00.000Z',
      '#EXTINF:40.0,',
      '#EXT-X-TILES:RESOLUTION=320x180,LAYOUT=2x2,DURATION=10.0',
      'sprite_0.jpg',
      '#EXTINF:40.0,',
      '#EXT-X-TILES:RESOLUTION=320x180,LAYOUT=2x2,DURATION=10.0',
      'sprite_1.jpg',
    ].join('\n');
    const items = parseHlsThumbPlaylist(media, picked.url);
    assert.equal(items.length, 2);
    assert.equal(items[0].url, 'https://cdn.sweet.tv/live/10/sprite_0.jpg');
    assert.equal(items[0].cols, 2);
    assert.equal(items[0].rows, 2);

    const t0 = Date.parse('2026-12-04T09:00:25.000Z'); // 25s -> tile index 2 -> col=0, row=1
    const r0 = resolveSweetThumb(items, t0, 25);
    assert.equal(r0.url, 'https://cdn.sweet.tv/live/10/sprite_0.jpg');
    assert.equal(r0.col, 0);
    assert.equal(r0.row, 1);

    const t1 = Date.parse('2026-12-04T09:00:55.000Z'); // 55s -> sprite_1, 15s -> tile index 1 -> col=1, row=0
    const r1 = resolveSweetThumb(items, t1, 55);
    assert.equal(r1.url, 'https://cdn.sweet.tv/live/10/sprite_1.jpg');
    assert.equal(r1.col, 1);
    assert.equal(r1.row, 0);

    const masterWithVideo = '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1200000\nvideo_360.m3u8\n';
    assert.equal(
      parseHlsFirstStreamUrl(masterWithVideo, 'https://cdn.sweet.tv/live/10/master.m3u8'),
      'https://cdn.sweet.tv/live/10/video_360.m3u8',
    );
    assert.equal(
      parseHlsStartPdtMs('#EXTM3U\n#EXT-X-PROGRAM-DATE-TIME:2026-12-04T09:00:00.000Z\n#EXTINF:5.0,\nseg0.ts\n'),
      Date.parse('2026-12-04T09:00:00.000Z'),
    );
  });
});
