'use strict';

const assert = require('assert');
const { ClimateState, formatRaw } = require('../climate_state');
const { summarizeCatalog } = require('../catalog_grabber');
const { parseCatalog } = require('../someip_interpreter');

const state = new ClimateState();
assert.deepStrictEqual(state.entries(), []);

state.update('climateSystem', true);
state.update('compressorPower', { power: 125 });
state.update('zoneTemperatureSetpoints', [{ operationZone: 'DRIVER', targetTemperature: 21.5 }]);
const entries = state.entries();

assert.strictEqual(entries.length, 3);
assert.strictEqual(entries[0].label, 'Climate system');
assert.strictEqual(entries[0].value, 'true');
assert.strictEqual(entries[1].value, '{"power":125}');
assert.strictEqual(entries[2].label, 'Zone temperature setpoints (raw)');
assert.strictEqual(entries[2].value, '[{"operationZone":"DRIVER","targetTemperature":21.5}]');

assert.strictEqual(formatRaw(null), '—');
assert.strictEqual(formatRaw(0), '0');
assert.strictEqual(formatRaw(false), 'false');

const catalogSummary = summarizeCatalog('{"serviceA":{},"serviceB":{}}');
assert.strictEqual(catalogSummary.rootEntries, 2);
assert.deepStrictEqual(catalogSummary.rootKeys, ['serviceA', 'serviceB']);
assert.throws(() => summarizeCatalog('[]'), /root must be a JSON object/);
assert.throws(() => summarizeCatalog('{bad json'), SyntaxError);

const interpreted = parseCatalog(JSON.stringify({
    services: [{ serviceName: 'ClimateMaster', serviceId: 4660, instanceId: 1, majorVersion: 1, events: [{ eventId: 12 }] }],
    interfaceName: 'Climate2'
}));
assert.strictEqual(interpreted.schema, 'generic-json-profiler-v1');
assert.ok(interpreted.stats.objects >= 3);
assert.ok(interpreted.identifierCount >= 4);
assert.ok(interpreted.records.some(x => x.label === 'ClimateMaster'));
assert.throws(() => parseCatalog('[]'), /root must be a JSON object/);

console.log('climate state and catalog grabber tests: OK');
