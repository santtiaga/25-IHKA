'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { parseCatalog } = require('./someip_interpreter');

const DEFAULT_SOURCE = '/etc/oap/someip/someip-interfaces.json';
const OUTPUT_NAME = 'someip-interfaces.json';
const META_NAME = 'someip-interfaces.grab.json';
const MAX_BYTES = 32 * 1024 * 1024;

function summarizeCatalog(raw) {
    const text = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('Catalog root must be a JSON object');
    }
    return {
        rootEntries: Object.keys(parsed).length,
        rootKeys: Object.keys(parsed).slice(0, 24),
        bytes: Buffer.byteLength(text, 'utf8')
    };
}

/**
 * Copies the head unit's master SOME/IP catalog without modifying it.
 * The copy is written into the app's writable dataDir for later retrieval.
 */
function grabCatalog(options) {
    const sourcePath = (options && options.sourcePath) || DEFAULT_SOURCE;
    const destDir = options && options.destDir;
    if (!destDir) throw new Error('Application data directory is unavailable');

    const stat = fs.statSync(sourcePath);
    if (!stat.isFile()) throw new Error('SOME/IP catalog path is not a regular file');
    if (stat.size <= 0) throw new Error('SOME/IP catalog is empty');
    if (stat.size > MAX_BYTES) throw new Error('SOME/IP catalog exceeds 32 MiB safety limit');

    const raw = fs.readFileSync(sourcePath);
    const summary = summarizeCatalog(raw);
    const interpretation = parseCatalog(raw);
    const sha256 = crypto.createHash('sha256').update(raw).digest('hex');
    const outputPath = path.join(destDir, OUTPUT_NAME);
    const metadataPath = path.join(destDir, META_NAME);
    const stamp = new Date().toISOString();

    // Atomic replacement: never leave a partially written catalog behind.
    const tmpPath = outputPath + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmpPath, raw, { mode: 0o644 });
    try { fs.chmodSync(tmpPath, 0o644); } catch (e) { /* retain platform default */ }
    fs.renameSync(tmpPath, outputPath);

    const metadata = {
        source: sourcePath,
        capturedAt: stamp,
        bytes: raw.length,
        sha256,
        rootEntries: summary.rootEntries,
        rootKeys: summary.rootKeys,
        interpretedRecords: interpretation.recordCount,
        identifierCount: interpretation.identifierCount
    };
    const metaTmp = metadataPath + '.' + process.pid + '.tmp';
    fs.writeFileSync(metaTmp, JSON.stringify(metadata, null, 2) + '\n', { mode: 0o644 });
    try { fs.chmodSync(metaTmp, 0o644); } catch (e) { /* retain platform default */ }
    fs.renameSync(metaTmp, metadataPath);

    return Object.assign({ outputPath, metadataPath, interpretation }, metadata);
}

module.exports = { DEFAULT_SOURCE, MAX_BYTES, summarizeCatalog, grabCatalog };
