#!/usr/bin/env node
'use strict';
/**
 * extract_sdk.js - rebuild BMW's oap-sdk from an app on YOUR OWN head unit.
 *
 * Strictly Node.js 8.7+ compatible so it can run both on a desktop PC (Node 18/20/22)
 * and directly on the BMW MGU head unit (/usr/bin/node 8.x) during deploy/mgu-app-install.sh.
 *
 *   node kit/tools/extract_sdk.js [--minimal] <path/to/app.js> [out_dir=oap-sdk]
 *
 * --minimal writes only index.js and package.json (skips the readable source/ tree),
 * ideal for on-unit installation into source/node_modules/oap-sdk.
 */
const fs = require('fs');
const path = require('path');

const rawArgs = process.argv.slice(2);
let minimal = false;
const posArgs = [];
for (let i = 0; i < rawArgs.length; i++) {
    if (rawArgs[i] === '--minimal') minimal = true;
    else posArgs.push(rawArgs[i]);
}

const src = posArgs[0];
const outDir = posArgs[1] || path.join(__dirname, '..', '..', 'oap-sdk');
if (!src) {
    console.error('usage: extract_sdk.js [--minimal] <app.js> [out_dir]');
    process.exit(2);
}

function mkdirp(dir) {
    const resolved = path.resolve(dir);
    if (fs.existsSync(resolved)) return;
    const parent = path.dirname(resolved);
    if (parent && parent !== resolved) mkdirp(parent);
    try {
        fs.mkdirSync(resolved);
    } catch (e) {
        if (!e || e.code !== 'EEXIST') throw e;
    }
}

function rmrf(target) {
    if (!fs.existsSync(target)) return;
    const stat = fs.lstatSync(target);
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
        fs.readdirSync(target).forEach((entry) => rmrf(path.join(target, entry)));
        fs.rmdirSync(target);
    } else {
        fs.unlinkSync(target);
    }
}

const text = fs.readFileSync(src, 'utf8');

// Public API name -> file inside oap-sdk
const API = {
    OnlineApp: 'src/core/OnlineApp.js',
    NsmProxy: 'src/core/NsmProxy.js',
    config: 'src/config/config.js',
    logging: 'src/logging/logging.js',
    loggingLevel: 'src/logging/loggingLevel.js',
    SDKError: 'src/errors/SDKError.js',
    someipBuilders: 'src/someip/someipBuilders.js',
    RhmiApplication: 'src/rhmi/RhmiApplication.js',
    RhmiResourcesLocator: 'src/rhmi/RhmiResourcesLocator.js',
    telephony: 'src/telephony/telephony.js',
    getVin: 'src/utils/getVin.js',
    runtimeVariant: 'src/utils/runtimeVariant.js',
    appstart: 'src-gen/joynr-includes/telematics/appstart.js',
    guidance: 'src/navigation/guiding/guidance.js',
    map: 'src/navigation/map/map.js',
    MapKmlContentTypeConverters: 'src/navigation/map/MapKmlContentTypeConverters.js',
    poi: 'src/navigation/poi/poi.js',
};

// Browserify bundle: (function(){function r(e,n,t){...}return r})()({modules},{},[entry]);
const prelude = '(function(){function r(e,n,t){';
const tail = /,\{\},\[[\d,]*\]\)\s*;?\s*$/;
if (text.indexOf(prelude) !== 0 || !tail.test(text)) {
    console.error('not a browserify bundle: ' + src);
    process.exit(1);
}
const body = text.replace(tail, ',{},[])'); // drop the entry so nothing app-specific runs

// Module table: id -> [factory, {requireName: id}]
let mods;
// eslint-disable-next-line no-new-func
new Function('__cap', prelude + '__cap(e);' + body.slice(prelude.length))((e) => { mods = e; });

// Give every oap-sdk module its path: start at the "oap-sdk/..." requires, then follow relative ones.
const norm = (p) => path.posix.normalize(p).replace(/\.js$/, '') + '.js';
const name = {};
const queue = [];
Object.keys(mods).forEach((modKey) => {
    const depMap = mods[modKey][1] || {};
    Object.keys(depMap).forEach((k) => {
        const v = depMap[k];
        if (k.indexOf('oap-sdk/') === 0 && typeof v === 'number' && !name[v]) {
            name[v] = norm(k.slice(8));
            queue.push(v);
        }
    });
});
while (queue.length) {
    const id = queue.shift();
    const here = path.posix.dirname(name[id]);
    const depMap = (mods[id] && mods[id][1]) || {};
    Object.keys(depMap).forEach((k) => {
        const v = depMap[k];
        if (k.charAt(0) !== '.' || typeof v !== 'number' || name[v]) return;
        const p = norm(path.posix.join(here, k));
        if (p.indexOf('..') === 0) return; // left the SDK (app or joynr code)
        name[v] = p;
        queue.push(v);
    });
}
const byPath = {};
Object.keys(name).forEach((id) => { byPath[name[id]] = Number(id); });
const ids = {};
Object.keys(API).forEach((api) => {
    if (byPath[API[api]] !== undefined) ids[api] = byPath[API[api]];
});
if (ids.OnlineApp === undefined || ids.someipBuilders === undefined) {
    console.error('this bundle does not contain the oap-sdk core (OnlineApp/someipBuilders) - try another app');
    process.exit(1);
}

// SDK version: the app's package.json (next to javascript/) names the oap-sdk it was built with
const appDir = path.dirname(path.dirname(path.resolve(src)));
let version = '0.0.0-extracted';
try {
    const pkg = JSON.parse(fs.readFileSync(path.join(appDir, 'package.json'), 'utf8'));
    const v = (pkg.dependencies || {})['oap-sdk'];
    if (v) version = v.replace(/^[^\d]*/, '');
} catch (e) { /* no package.json next to the bundle */ }

// Keep only what the public API needs (the SDK plus the lodash/joynr/... it uses), not the app itself.
const keep = new Set();
const todo = Object.keys(name).map(Number);
while (todo.length) {
    const id = todo.pop();
    if (keep.has(id) || !mods[id]) continue;
    keep.add(id);
    const depMap = mods[id][1] || {};
    Object.keys(depMap).forEach((k) => {
        const v = depMap[k];
        if (typeof v === 'number') todo.push(v);
    });
}
const table = Array.from(keep).sort((a, b) => a - b)
    .map((id) => id + ':[' + mods[id][0].toString() + ',' + JSON.stringify(mods[id][1]) + ']')
    .join(',\n');

const out = '/* oap-sdk ' + version + ' - extracted by extract_sdk.js from ' + path.basename(appDir) + ' (' + path.basename(src) + ').\n' +
    '   Generated locally from the user\'s own firmware; not for redistribution. */\n' +
    'var __r = ' + text.slice(0, text.indexOf(')()(') + 4) + '{\n' +
    table + '\n' +
    '},{},[]);\n' +
    'var __ids = ' + JSON.stringify(ids) + ';\n' +
    'Object.keys(__ids).forEach(function (name) {\n' +
    '    Object.defineProperty(module.exports, name, { enumerable: true, configurable: true,\n' +
    '        get: function () { var m = __r(__ids[name]); return (m && m[name]) ? m[name] : m; } });\n' +
    '});\n';

mkdirp(outDir);
fs.writeFileSync(path.join(outDir, 'index.js'), out);
fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify({
    name: 'oap-sdk',
    version: version,
    main: 'index.js',
    description: 'Extracted locally from an OAP app bundle by extract_sdk.js',
}, null, 2) + '\n');

if (!minimal) {
    const srcDir = path.join(outDir, 'source');
    rmrf(srcDir);
    Object.keys(name).forEach((id) => {
        const p = name[id];
        const fn = mods[id][0].toString();
        const code = fn.slice(fn.indexOf('{') + 1, fn.lastIndexOf('}')).replace(/^\n/, '');
        const reqs = Object.keys(mods[id][1] || {});
        const head = '/* oap-sdk/' + p + '\n * requires: ' + (reqs.join(', ') || '-') + ' */\n';
        mkdirp(path.join(srcDir, path.dirname(p)));
        fs.writeFileSync(path.join(srcDir, p), head + code + (code.endsWith('\n') ? '' : '\n'));
    });
    console.log('  readable source: ' + Object.keys(name).length + ' modules in ' + srcDir);
}

console.log('oap-sdk ' + version + ' written to ' + outDir);
console.log('  API (' + Object.keys(ids).length + '): ' + Object.keys(ids).join(', '));
const missing = Object.keys(API).filter((k) => ids[k] === undefined);
if (missing.length) console.log('  not in this bundle (only matters if your app uses them): ' + missing.join(', '));
