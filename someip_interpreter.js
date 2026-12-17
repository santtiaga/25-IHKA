'use strict';

// Schema-tolerant, read-only profiler for the head unit's SOME/IP JSON catalog.
// It deliberately preserves source paths and raw values instead of assigning
// protocol meaning to undocumented keys.
const MAX_NODES = 200000;
const MAX_DEPTH = 40;
const MAX_ITEMS = 5000;

function keyNorm(value) {
    return String(value).replace(/[^a-z0-9]/gi, '').toLowerCase();
}
function scalar(value) {
    return value === null || ['string','number','boolean'].includes(typeof value);
}
function display(value) {
    if (value === null) return 'null';
    if (typeof value === 'string') return value.length > 100 ? value.slice(0, 97) + '…' : value;
    return String(value);
}
function parseCatalog(raw) {
    const source = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    const root = JSON.parse(source);
    if (!root || typeof root !== 'object' || Array.isArray(root)) {
        throw new Error('Catalog root must be a JSON object');
    }

    const stats = { nodes: 0, objects: 0, arrays: 0, scalarValues: 0, maxDepth: 0 };
    const keyCounts = Object.create(null);
    const records = [];
    const identifiers = [];
    const stack = [{ value: root, path: '$', depth: 0, parentKey: '' }];
    const idKeys = new Set([
        'serviceid','instanceid','eventgroupid','methodid','eventid',
        'majorversion','minorversion','interfaceversion','interfaceid',
        'clientid','sessionid','protocolid'
    ]);
    const nameKeys = new Set(['name','servicename','interfacename','typename','fullname']);
    const kindKeys = new Set(['methods','events','fields','eventgroups','notifications','properties']);

    while (stack.length) {
        const item = stack.pop();
        stats.nodes++;
        if (stats.nodes > MAX_NODES) throw new Error('Catalog structure exceeds 200,000-node safety limit');
        if (item.depth > MAX_DEPTH) continue;
        if (item.depth > stats.maxDepth) stats.maxDepth = item.depth;

        const value = item.value;
        if (Array.isArray(value)) {
            stats.arrays++;
            for (let i = value.length - 1; i >= 0; i--) {
                stack.push({ value: value[i], path: item.path + '[' + i + ']', depth: item.depth + 1, parentKey: item.parentKey });
            }
            continue;
        }
        if (!value || typeof value !== 'object') {
            stats.scalarValues++;
            returnScalar(item);
            continue;
        }

        stats.objects++;
        const keys = Object.keys(value);
        const normalized = keys.map(keyNorm);
        const ids = [];
        const names = [];
        const collections = [];
        keys.forEach((key, index) => {
            const nk = normalized[index];
            keyCounts[nk] = (keyCounts[nk] || 0) + 1;
            const v = value[key];
            if (idKeys.has(nk) && scalar(v)) ids.push({ key, value: display(v) });
            if (nameKeys.has(nk) && scalar(v)) names.push({ key, value: display(v) });
            if (kindKeys.has(nk) && (Array.isArray(v) || (v && typeof v === 'object'))) {
                collections.push({ key, count: Array.isArray(v) ? v.length : Object.keys(v).length });
            }
        });

        const pathHint = /service|interface|method|event|field|eventgroup/i.test(item.path);
        const idHint = ids.some(x => /service|instance|interface/i.test(keyNorm(x.key)));
        if ((ids.length || names.length || collections.length) && (pathHint || idHint || collections.length || names.length)) {
            records.push({
                path: item.path,
                label: names[0] ? names[0].value : item.path.split(/[.[]/).filter(Boolean).slice(-1)[0],
                identifiers: ids,
                collections
            });
        }
        ids.forEach(x => identifiers.push({ path: item.path, key: x.key, value: x.value }));
        keys.forEach((key) => {
            const child = value[key];
            if (child && typeof child === 'object') {
                stack.push({ value: child, path: item.path + '.' + key, depth: item.depth + 1, parentKey: key });
            } else {
                stats.scalarValues++;
                keyCounts[keyNorm(key)] = (keyCounts[keyNorm(key)] || 0) + 1;
            }
        });
    }

    function returnScalar() { /* scalar values are counted by the parent traversal */ }
    const commonKeys = Object.keys(keyCounts).sort((a,b) => keyCounts[b] - keyCounts[a]).slice(0, 30);
    return {
        schema: 'generic-json-profiler-v1',
        bytes: Buffer.byteLength(source, 'utf8'),
        stats,
        recordCount: records.length,
        records: records.slice(0, MAX_ITEMS),
        identifierCount: identifiers.length,
        identifiers: identifiers.slice(0, MAX_ITEMS),
        commonKeys: commonKeys.map(key => ({ key, count: keyCounts[key] }))
    };
}

module.exports = { MAX_NODES, MAX_DEPTH, parseCatalog };
