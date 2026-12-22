'use strict';

const assert = require('assert');
const path = require('path');
const fs = require('fs');

const Utils = require('../src/core/utils.js');
const Downloader = require('../src/core/hls-downloader.js');
const ServiceWorker = require('../src/background/service-worker.js');

console.log('--- Running Unit Tests: QualityBuffer v2.3.1 Core Suite ---');

// Test 1: resolveSecureUrl preserves CDN authentication tokens
{
  const base = 'https://cdn.example.com/videos/master.m3u8?token=xyz123&hdnea=exp=999';
  const relative = 'subfolder/playlist_1080p.m3u8';
  const resolved = Utils.resolveSecureUrl(relative, base);
  assert.strictEqual(
    resolved,
    'https://cdn.example.com/videos/subfolder/playlist_1080p.m3u8?token=xyz123&hdnea=exp=999',
    'Should preserve base URL query tokens'
  );
  console.log('✓ Test 1: resolveSecureUrl token preservation passed.');
}

// Test 2: resolveSecureUrl respects explicit relative query params
{
  const base = 'https://cdn.example.com/playlist.m3u8?token=base';
  const relative = 'segment.ts?token=override&part=1';
  const resolved = Utils.resolveSecureUrl(relative, base);
  assert.strictEqual(
    resolved,
    'https://cdn.example.com/segment.ts?token=override&part=1',
    'Explicit relative parameter should take precedence'
  );
  console.log('✓ Test 2: resolveSecureUrl parameter override passed.');
}

// Test 3: hexToUint8Array 16-byte AES-128 IV parsing
{
  const hex = '0x1a2b3c4d5e6f7a8b9c0d1e2f3a4b5c6d';
  const arr = Utils.hexToUint8Array(hex);
  assert.strictEqual(arr.length, 16);
  assert.strictEqual(arr[0], 0x1a);
  assert.strictEqual(arr[1], 0x2b);
  assert.strictEqual(arr[15], 0x6d);
  console.log('✓ Test 3: hexToUint8Array 16-byte AES-128 IV passed.');
}

// Test 4: sanitizeFilename
{
  const dirty = 'Aula 01: Introdução ao Curso / Parte 1? *Importante* <V1>';
  const clean = Utils.sanitizeFilename(dirty);
  assert.strictEqual(clean, 'Aula 01 Introdução ao Curso Parte 1 Importante V1');

  const empty = Utils.sanitizeFilename('', 'Padrao');
  assert.ok(empty.startsWith('Padrao_'));
  console.log('✓ Test 4: sanitizeFilename passed.');
}

// Test 5: formatBytes
{
  assert.strictEqual(Utils.formatBytes(500), '500 B');
  assert.strictEqual(Utils.formatBytes(1024), '1 KB');
  assert.strictEqual(Utils.formatBytes(1024 * 1024 * 15.5), '15.5 MB');
  console.log('✓ Test 5: formatBytes passed.');
}

// Test 6: Centralized DEFAULT_CONFIG and CWS dead-code removal
{
  assert.ok(Utils.DEFAULT_CONFIG && Object.isFrozen(Utils.DEFAULT_CONFIG), 'DEFAULT_CONFIG must be frozen');
  assert.strictEqual(Utils.DEFAULT_CONFIG.targetQuality, 'hd2160');
  assert.strictEqual(Utils.DEFAULT_CONFIG.stabilityProfile, 'balanced');
  assert.strictEqual('targetBufferSec' in Utils.DEFAULT_CONFIG, false, 'Legacy targetBufferSec must be removed');
  assert.strictEqual('deepPreBuffer' in Utils.DEFAULT_CONFIG, false, 'Legacy deepPreBuffer must be removed');
  assert.strictEqual('headstartBoost' in Utils.DEFAULT_CONFIG, false, 'Legacy headstartBoost must be removed');
  assert.strictEqual(typeof Utils.classifyYouTubeItag, 'undefined', 'classifyYouTubeItag must be removed for CWS compliance');
  console.log('✓ Test 6: Centralized DEFAULT_CONFIG & CWS dead-code cleanup passed.');
}

// Test 7: Service Worker classifyMedia (WebM preservation + YouTube/segment exclusions)
{
  const webm = ServiceWorker.classifyMedia('https://cdn.example.com/clip.webm?v=1');
  assert.ok(webm && webm.type === 'webm' && webm.ext === 'webm', 'Should preserve WebM type and ext');

  const mp4 = ServiceWorker.classifyMedia('https://cdn.example.com/movie.mp4');
  assert.ok(mp4 && mp4.type === 'mp4' && mp4.ext === 'mp4', 'Should classify MP4 correctly');

  const hls = ServiceWorker.classifyMedia('https://cdn.example.com/live/master.m3u8');
  assert.ok(hls && hls.type === 'hls', 'Should classify M3U8 as HLS');

  assert.strictEqual(ServiceWorker.classifyMedia('https://rr1---sn.googlevideo.com/videoplayback'), null, 'Must block googlevideo.com');
  assert.strictEqual(ServiceWorker.classifyMedia('https://www.youtube.com/watch?v=123'), null, 'Must block youtube.com');
  assert.strictEqual(ServiceWorker.classifyMedia('https://youtu.be/123'), null, 'Must block youtu.be');
  assert.strictEqual(ServiceWorker.classifyMedia('https://cdn.example.com/seg-001.ts'), null, 'Must filter .ts segments');
  assert.strictEqual(ServiceWorker.classifyMedia('https://cdn.example.com/chunk.m4s'), null, 'Must filter .m4s fragments');
  console.log('✓ Test 7: Service Worker classifyMedia & WebM preservation passed.');
}

// Test 8: V12 12-worker default concurrency & Master/Media M3U8 parsing (AES-128, METHOD=NONE, EXT-X-MAP, EXT-X-MEDIA AUDIO)
(async () => {
  const downloader = new Downloader();
  assert.strictEqual(downloader.concurrency, 12, 'Default concurrency must be 12 (V12 Turbo)');

  const mockMasterM3U8 = `#EXTM3U
#EXT-X-MEDIA:TYPE=AUDIO,GROUP-ID="audio-aac",NAME="English",DEFAULT=YES,URI="audio/eng.m3u8"
#EXT-X-STREAM-INF:BANDWIDTH=800000,RESOLUTION=640x360
stream_360p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2500000,RESOLUTION=1280x720
stream_720p.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=5000000,RESOLUTION=1920x1080
stream_1080p.m3u8
`;

  const mockMediaM3U8 = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-MEDIA-SEQUENCE:100
#EXT-X-MAP:URI="init.mp4"
#EXT-X-KEY:METHOD=AES-128,URI="key.php?id=99",IV=0x0102030405060708090a0b0c0d0e0f10
#EXTINF:6.0,
seg_0.ts
#EXT-X-KEY:METHOD=NONE
#EXTINF:6.0,
seg_1.ts
#EXT-X-ENDLIST
`;

  const originalFetch = global.fetch;
  global.fetch = async (url) => {
    if (url.includes('master.m3u8')) {
      return { ok: true, status: 200, text: async () => mockMasterM3U8 };
    }
    if (url.includes('stream_1080p.m3u8')) {
      return { ok: true, status: 200, text: async () => mockMediaM3U8 };
    }
    return { ok: false, status: 404 };
  };

  try {
    const result = await downloader.parseM3U8('https://cdn.example.com/hls/master.m3u8?token=safe');

    assert.ok(
      result.currentPlaylistUrl.includes('stream_1080p.m3u8'),
      'Should select highest bandwidth stream (1080p)'
    );
    assert.ok(
      result.audioPlaylistUrl && result.audioPlaylistUrl.includes('audio/eng.m3u8?token=safe'),
      'Should detect #EXT-X-MEDIA:TYPE=AUDIO playlist and preserve token'
    );
    assert.ok(
      result.initSegmentUrl && result.initSegmentUrl.includes('init.mp4?token=safe'),
      'Should detect #EXT-X-MAP initialization segment'
    );
    assert.strictEqual(result.segments.length, 2, 'Should extract 2 segments');
    assert.strictEqual(result.segments[0].sequence, 100);
    assert.strictEqual(result.segments[1].sequence, 101);
    assert.ok(result.segments[0].url.includes('seg_0.ts?token=safe'), 'Should retain token on segment');
    assert.strictEqual(result.segments[0].ivHex, '0x0102030405060708090a0b0c0d0e0f10');
    assert.ok(
      result.segments[0].keyUrl.includes('key.php?id=99&token=safe'),
      'Should retain token on AES key URL'
    );
    assert.strictEqual(result.segments[1].keyUrl, null, 'Should clear keyUrl after METHOD=NONE');
    assert.strictEqual(result.uniqueKeyUrls.length, 1);

    console.log('✓ Test 8: M3U8 Master/Media parsing (AES-128, METHOD=NONE, EXT-X-MAP, AUDIO) passed.');
  } finally {
    global.fetch = originalFetch;
  }

  // Test 9: cleanStreamUrl removes range and chunking parameters
  {
    const dirtyUrl = 'https://cdn.example.com/videoplayback?expire=123&range=0-1048576&rn=1&rbuf=5000&sq=10';
    const cleaned = Utils.cleanStreamUrl(dirtyUrl);
    assert.ok(!cleaned.includes('range='), 'Should remove range parameter');
    assert.ok(!cleaned.includes('rn='), 'Should remove rn parameter');
    assert.ok(!cleaned.includes('rbuf='), 'Should remove rbuf parameter');
    assert.ok(!cleaned.includes('sq='), 'Should remove sq parameter');
    assert.ok(cleaned.includes('expire=123'), 'Should keep expire token');
    console.log('✓ Test 9: cleanStreamUrl parameter stripping passed.');
  }

  // Test 10: YouTube ToS safety, honest telemetry & CSS scoping invariants
  {
    const pageHookSrc = fs.readFileSync(
      path.join(__dirname, '../src/content/page-hook.js'),
      'utf8'
    );
    const cssSrc = fs.readFileSync(
      path.join(__dirname, '../src/content/player-optimize.css'),
      'utf8'
    );

    assert.ok(
      !pageHookSrc.includes('Object.defineProperty(Object.prototype'),
      'page-hook.js must not pollute Object.prototype'
    );
    assert.ok(
      !pageHookSrc.includes('/api/stats/qoe') && !pageHookSrc.includes('/youtubei/v1/log_event'),
      'page-hook.js must not block YouTube QoE or logging endpoints'
    );
    assert.ok(
      !pageHookSrc.includes('extractYouTubeDownloadableStreams'),
      'page-hook.js must not include YouTube stream scraping routines'
    );
    assert.ok(
      !pageHookSrc.includes('window.MediaSource.isTypeSupported ='),
      'page-hook.js must not override MediaSource.isTypeSupported with destructive false returns'
    );
    assert.ok(
      pageHookSrc.includes("data-mq4k-enabled"),
      'page-hook.js must toggle data-mq4k-enabled attribute on documentElement'
    );
    assert.ok(
      cssSrc.includes('html[data-mq4k-enabled="true"] .html5-video-player video.html5-main-video'),
      'player-optimize.css must scope GPU promotion rule to data-mq4k-enabled="true"'
    );
    console.log('✓ Test 10: YouTube ToS safety, honest telemetry & CSS scoping invariants passed.');
  }

  console.log('\nALL CORE UNIT TESTS PASSED SUCCESSFULLY!\n');
})();
