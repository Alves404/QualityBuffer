/**
 * QualityBuffer v2.3.1 - V12 HLS (M3U8 / AES-128 / TS) Turbo Downloader Engine
 *
 * Conceived and architected by Joao Vitor Magalhaes Alves (@Alves404).
 * AI tools assisted with development and code review under human direction.
 *
 * Implements the V12 Async Warm-up & Max Agility architecture:
 * - Automatic highest-bandwidth (#EXT-X-STREAM-INF) stream selection and audio track detection
 * - Session-aware fetch with CORS wildcard fallback (same-origin -> omit)
 * - Non-blocking background AES-128 key fetch + WebCrypto CPU import warm-up
 * - 12-connection concurrent worker pool with automatic retry backoff
 * - Periodic main-thread yielding (yieldThread) to prevent frame drops on active videos
 *
 * License: GPL-3.0
 */

'use strict';

class HLSDownloader {
  constructor(options = {}) {
    this.concurrency = options.concurrency || 12;
    this.maxRetries = options.maxRetries || 3;
    this.keyCache = new Map();
    this.cryptoKeyCache = new Map();
    this.abortController = null;
    this.isDownloading = false;
  }

  /**
   * Cancels the active download operation.
   */
  abort() {
    if (this.abortController) {
      this.abortController.abort();
    }
    this.isDownloading = false;
  }

  /**
   * Fetches a resource using same-origin credentials first so authenticated sessions
   * succeed, falling back to credentials: 'omit' on network/CORS TypeError (e.g. wildcard CDN).
   * @param {string} url
   * @param {AbortSignal} [signal]
   * @returns {Promise<Response>}
   */
  async fetchWithSessionFallback(url, signal) {
    try {
      return await fetch(url, { credentials: 'same-origin', signal });
    } catch (err) {
      if ((err && err.name === 'AbortError') || (signal && signal.aborted)) {
        throw err;
      }
      return await fetch(url, { credentials: 'omit', signal });
    }
  }

  /**
   * Decrypts an AES-128-CBC encrypted TS segment using WebCrypto hardware acceleration.
   * @param {ArrayBuffer} buffer
   * @param {CryptoKey} cryptoKey
   * @param {number} sequenceNum
   * @param {string | null} explicitIVHex
   * @returns {Promise<Uint8Array>}
   */
  async decryptSegment(buffer, cryptoKey, sequenceNum, explicitIVHex) {
    let iv;
    if (explicitIVHex) {
      iv = DownloaderUtils.hexToUint8Array(explicitIVHex);
    } else {
      iv = new Uint8Array(16);
      new DataView(iv.buffer).setUint32(12, sequenceNum);
    }
    const decrypted = await crypto.subtle.decrypt(
      { name: 'AES-CBC', iv: iv },
      cryptoKey,
      buffer
    );
    return new Uint8Array(decrypted);
  }

  /**
   * Fetches and imports an AES-128 key into WebCrypto with full Promise + CPU caching (V12 pattern).
   * @param {string} keyUrl
   * @param {AbortSignal} [signal]
   * @returns {Promise<CryptoKey>}
   */
  async getImportedCryptoKey(keyUrl, signal) {
    if (this.cryptoKeyCache.has(keyUrl)) {
      return this.cryptoKeyCache.get(keyUrl);
    }

    if (!this.keyCache.has(keyUrl)) {
      const keyPromise = (async () => {
        try {
          const res = await this.fetchWithSessionFallback(keyUrl, signal);
          if (!res.ok) {
            throw new Error(`AES key fetch failed (HTTP ${res.status})`);
          }
          const keyBuffer = await res.arrayBuffer();
          return await crypto.subtle.importKey(
            'raw',
            keyBuffer,
            { name: 'AES-CBC' },
            false,
            ['decrypt']
          );
        } catch (err) {
          this.keyCache.delete(keyUrl);
          throw err;
        }
      })();
      this.keyCache.set(keyUrl, keyPromise);
    }

    const cryptoKey = await this.keyCache.get(keyUrl);
    this.cryptoKeyCache.set(keyUrl, cryptoKey);
    return cryptoKey;
  }

  /**
   * V12 Async Key Warm-up: fires background fetch + WebCrypto importKey for all unique keys
   * without blocking segment workers.
   * @param {string[]} keyUrls
   * @param {AbortSignal} [signal]
   */
  preloadKeys(keyUrls, signal) {
    keyUrls.forEach((url) => {
      if (url) {
        this.getImportedCryptoKey(url, signal).catch(() => {
          // Handled on demand by segment worker if retry is needed
        });
      }
    });
  }

  /**
   * Parses an M3U8 playlist, automatically resolving Master Playlists (#EXT-X-STREAM-INF)
   * to the highest-bandwidth (highest resolution) variant and detecting #EXT-X-MEDIA audio tracks.
   * @param {string} m3u8Url
   * @param {AbortSignal} [signal]
   */
  async parseM3U8(m3u8Url, signal) {
    let currentUrl = m3u8Url;
    const res = await this.fetchWithSessionFallback(currentUrl, signal);
    if (!res.ok) {
      throw new Error(`Failed to fetch M3U8 (HTTP ${res.status})`);
    }
    let text = await res.text();
    let audioPlaylistUrl = null;

    await DownloaderUtils.yieldThread();

    if (text.includes('#EXT-X-STREAM-INF')) {
      const masterUrl = currentUrl;
      const lines = text.split('\n');
      let bestBandwidth = -1;
      let bestPath = '';
      let firstPath = '';
      let defaultAudioPath = '';
      let firstAudioPath = '';

      for (let i = 0; i < lines.length; i += 1) {
        const line = lines[i].trim();
        if (line.startsWith('#EXT-X-MEDIA:') && /TYPE=AUDIO\b/i.test(line)) {
          const uriMatch = line.match(/URI="([^"]+)"/);
          if (uriMatch && uriMatch[1]) {
            if (!firstAudioPath) {
              firstAudioPath = uriMatch[1];
            }
            if (/DEFAULT=YES\b/i.test(line) && !defaultAudioPath) {
              defaultAudioPath = uriMatch[1];
            }
          }
        } else if (line.includes('#EXT-X-STREAM-INF')) {
          const match = line.match(/BANDWIDTH=(\d+)/);
          const bandwidth = match ? parseInt(match[1], 10) : 0;
          let j = i + 1;
          while (j < lines.length && (lines[j].trim().startsWith('#') || lines[j].trim() === '')) {
            j += 1;
          }
          if (j < lines.length) {
            const candidatePath = lines[j].trim();
            if (candidatePath && !firstPath) {
              firstPath = candidatePath;
            }
            if (candidatePath && bandwidth > bestBandwidth) {
              bestBandwidth = bandwidth;
              bestPath = candidatePath;
            }
          }
        }
      }

      const selectedAudioPath = defaultAudioPath || firstAudioPath;
      if (selectedAudioPath) {
        audioPlaylistUrl = DownloaderUtils.resolveSecureUrl(selectedAudioPath, masterUrl);
      }

      const chosenPath = bestPath || firstPath;
      if (chosenPath) {
        currentUrl = DownloaderUtils.resolveSecureUrl(chosenPath, masterUrl);
        const subRes = await this.fetchWithSessionFallback(currentUrl, signal);
        if (!subRes.ok) {
          throw new Error(`Failed to fetch media playlist (HTTP ${subRes.status})`);
        }
        text = await subRes.text();
      }
    }

    await DownloaderUtils.yieldThread();

    const lines = text.split('\n');
    const segments = [];
    let initSegmentUrl = null;
    let currentKeyUrl = null;
    let currentIVHex = null;
    let mediaSequence = 0;
    const uniqueKeyUrls = new Set();

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();

      if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
        mediaSequence = parseInt(line.split(':')[1], 10) || 0;
      } else if (line.startsWith('#EXT-X-KEY:') && line.includes('METHOD=AES-128')) {
        const uriMatch = line.match(/URI="([^"]+)"/);
        const ivMatch = line.match(/IV=([^,\n]+)/);
        if (uriMatch) {
          currentKeyUrl = DownloaderUtils.resolveSecureUrl(uriMatch[1], currentUrl);
          uniqueKeyUrls.add(currentKeyUrl);
        }
        currentIVHex = ivMatch ? ivMatch[1] : null;
      } else if (line.startsWith('#EXT-X-KEY:') && line.includes('METHOD=NONE')) {
        currentKeyUrl = null;
        currentIVHex = null;
      } else if (line.startsWith('#EXT-X-MAP:')) {
        const uriMatch = line.match(/URI="([^"]+)"/);
        if (uriMatch) {
          initSegmentUrl = DownloaderUtils.resolveSecureUrl(uriMatch[1], currentUrl);
        }
      } else if (line.startsWith('#EXTINF:')) {
        let j = i + 1;
        while (j < lines.length && (lines[j].trim().startsWith('#') || lines[j].trim() === '')) {
          j += 1;
        }
        if (j < lines.length) {
          segments.push({
            url: DownloaderUtils.resolveSecureUrl(lines[j].trim(), currentUrl),
            keyUrl: currentKeyUrl,
            ivHex: currentIVHex,
            sequence: mediaSequence++
          });
        }
      }
    }

    return {
      currentPlaylistUrl: currentUrl,
      audioPlaylistUrl,
      initSegmentUrl,
      segments,
      uniqueKeyUrls: Array.from(uniqueKeyUrls)
    };
  }

  /**
   * Downloads, decrypts, and assembles an HLS stream into a local media file.
   * @param {string} m3u8Url
   * @param {string} [title="video"]
   * @param {(progress: object) => void} [onProgress]
   * @param {string} [format="mp4"]
   */
  async download(m3u8Url, title = 'video', onProgress = function () {}, format = 'mp4') {
    this.isDownloading = true;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    try {
      onProgress({ stage: 'parsing', percent: 1, text: 'Mapping HLS stream...' });
      await DownloaderUtils.yieldThread();

      let parsed = await this.parseM3U8(m3u8Url, signal);
      let usingAudioTrack = false;

      if (format === 'mp3' && parsed.audioPlaylistUrl) {
        onProgress({ stage: 'parsing', percent: 2, text: 'Mapping HLS audio track...' });
        const audioParsed = await this.parseM3U8(parsed.audioPlaylistUrl, signal);
        if (audioParsed && audioParsed.segments && audioParsed.segments.length > 0) {
          parsed = audioParsed;
          usingAudioTrack = true;
        }
      }

      const { initSegmentUrl, segments, uniqueKeyUrls } = parsed;

      if (segments.length === 0) {
        throw new Error('No media segments found in M3U8 playlist.');
      }

      // V12 Non-Blocking Async Key Warm-up
      if (uniqueKeyUrls.length > 0) {
        this.preloadKeys(uniqueKeyUrls, signal);
      }

      const finalBuffers = [];

      if (initSegmentUrl) {
        onProgress({ stage: 'init', percent: 2, text: 'Fetching initialization header...' });
        const initRes = await this.fetchWithSessionFallback(initSegmentUrl, signal);
        if (!initRes.ok) {
          throw new Error(`Initialization segment failed (HTTP ${initRes.status})`);
        }
        finalBuffers.push(await initRes.arrayBuffer());
      }

      onProgress({ stage: 'downloading', percent: 3, text: `0/${segments.length} segments...` });

      const total = segments.length;
      const segmentBuffers = new Array(total);
      let nextIndex = 0;
      let downloadedCount = 0;
      let totalBytes = 0;

      const downloadWorker = async () => {
        while (nextIndex < total && !signal.aborted) {
          const i = nextIndex++;
          const seg = segments[i];

          let buffer = null;
          let lastError = null;

          for (let attempt = 1; attempt <= this.maxRetries; attempt += 1) {
            if (signal.aborted) {
              throw new Error('Download cancelled by user.');
            }
            try {
              const res = await this.fetchWithSessionFallback(seg.url, signal);
              if (!res.ok) {
                throw new Error(`HTTP ${res.status}`);
              }
              buffer = await res.arrayBuffer();
              break;
            } catch (err) {
              lastError = err;
              if (signal.aborted || (err && err.name === 'AbortError')) {
                throw new Error('Download cancelled by user.');
              }
              if (attempt < this.maxRetries) {
                await new Promise((r) => setTimeout(r, 500 * attempt));
              }
            }
          }

          if (!buffer) {
            throw new Error(
              `Segment ${i + 1}/${total} failed: ${lastError ? lastError.message : 'Network error'}`
            );
          }

          if (seg.keyUrl) {
            const cryptoKey = await this.getImportedCryptoKey(seg.keyUrl, signal);
            buffer = await this.decryptSegment(buffer, cryptoKey, seg.sequence, seg.ivHex);
          }

          segmentBuffers[i] = buffer;
          downloadedCount += 1;
          totalBytes += buffer.byteLength;

          if (downloadedCount % 8 === 0) {
            await DownloaderUtils.yieldThread();
          }

          const percent = Math.min(99, Math.round((downloadedCount / total) * 98) + 1);
          onProgress({
            stage: 'downloading',
            percent,
            downloaded: downloadedCount,
            total,
            totalBytes,
            text: `${downloadedCount}/${total} (${DownloaderUtils.formatBytes(totalBytes)})`
          });
        }
      };

      const workers = [];
      const workerCount = Math.min(this.concurrency, total);
      for (let w = 0; w < workerCount; w += 1) {
        workers.push(downloadWorker());
      }

      await Promise.all(workers);

      if (signal.aborted) {
        throw new Error('Download cancelled.');
      }

      let mimeType = 'video/mp4';
      let fileExt = '.mp4';
      let assembleLabel = 'Assembling MP4 container...';

      if (format === 'mp3' && usingAudioTrack) {
        const firstSegUrl = segments[0] && segments[0].url ? segments[0].url.toLowerCase() : '';
        if (firstSegUrl.includes('.mp3')) {
          mimeType = 'audio/mpeg';
          fileExt = '.mp3';
          assembleLabel = 'Assembling MP3 audio...';
        } else {
          mimeType = 'audio/mp4';
          fileExt = '.m4a';
          assembleLabel = 'Assembling M4A audio...';
        }
      }

      onProgress({
        stage: 'assembling',
        percent: 99,
        text: assembleLabel
      });
      await DownloaderUtils.yieldThread();

      for (let i = 0; i < segmentBuffers.length; i += 1) {
        if (segmentBuffers[i]) {
          finalBuffers.push(segmentBuffers[i]);
        }
      }

      const blob = new Blob(finalBuffers, { type: mimeType });
      const safeName =
        DownloaderUtils.sanitizeFilename(title, usingAudioTrack ? 'Audio' : 'Video') + fileExt;
      const downloadUrl = URL.createObjectURL(blob);

      const link = document.createElement('a');
      link.href = downloadUrl;
      link.download = safeName;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);

      setTimeout(() => {
        URL.revokeObjectURL(downloadUrl);
      }, 30000);

      onProgress({ stage: 'completed', percent: 100, text: 'Download complete!' });

      return {
        success: true,
        filename: safeName,
        size: blob.size
      };
    } catch (error) {
      onProgress({ stage: 'error', percent: 0, text: `Error: ${error.message}` });
      throw error;
    } finally {
      this.isDownloading = false;
      this.abortController = null;
    }
  }
}

if (typeof window !== 'undefined') {
  window.HLSDownloader = HLSDownloader;
}
if (typeof self !== 'undefined') {
  self.HLSDownloader = HLSDownloader;
}
if (typeof global !== 'undefined') {
  global.HLSDownloader = HLSDownloader;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = HLSDownloader;
}
