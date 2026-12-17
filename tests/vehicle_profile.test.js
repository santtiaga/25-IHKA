'use strict';

const assert = require('assert');
const {
    IHKA_G05_SGBD_INDEX,
    normalizeSgbdIndex,
    resolveSgbdName,
    parseVinReply,
    addressNumber,
    createInitialProfile,
    identifyVehicle
} = require('../vehicle_profile');

const vin = 'WBA31BN080CF89845';
const vinReply = [0x62, 0xF1, 0x90].concat(Array.from(vin).map((c) => c.charCodeAt(0)));
assert.strictEqual(parseVinReply(vinReply), vin);
assert.strictEqual(parseVinReply([0x7F, 0x22, 0x31]), null);
assert.strictEqual(parseVinReply([0x62, 0xF1, 0x90, 0x49]), null);
assert.strictEqual(parseVinReply(vinReply.slice(0, 19)), null);
assert.strictEqual(parseVinReply([0x62, 0xF1, 0x90].concat(Array.from('WBA0000000I123456').map((c) => c.charCodeAt(0)))), null);
assert.strictEqual(addressNumber(0x12), 0x12);
assert.strictEqual(addressNumber('12'), 0x12);
assert.strictEqual(addressNumber('not-hex'), null);
assert.strictEqual(IHKA_G05_SGBD_INDEX, '0F2830');
assert.strictEqual(normalizeSgbdIndex('0f 28 30'), '0F2830');
assert.strictEqual(normalizeSgbdIndex('IHKA_G05'), '');
assert.strictEqual(resolveSgbdName(0x78, '0F2830'), 'IHKA_G05');
assert.strictEqual(resolveSgbdName(0x78, '0F21B0'), 'IHKA_G11');
assert.strictEqual(resolveSgbdName(0x40, '0F2680'), 'BDC_G05');
assert.strictEqual(resolveSgbdName(0x63, '0F25B0'), 'HU_MGU');
assert.strictEqual(resolveSgbdName(0x78, 'IHKA_G05'), 'IHKA_G05');
assert.deepStrictEqual(createInitialProfile(), {
    status: 'waiting', vin: null, vinEcu: null, units: [], error: null, updatedAt: null
});

(async () => {
    const updates = [];
    const signals = {
        proxy: async () => ({}),
        call: async () => 'NO_ERROR',
        on: async () => {},
        onAvailable: async (proxy, callback) => callback(true)
    };
    class MockReadOnlyDiag {
        constructor() { this.ready = false; this.available = false; this.error = null; }
        async init() { this.ready = true; this.available = true; }
        async discover() { return new Map([[0x12, '0F26E8'], [0x40, '0F2680'], [0x63, '0F25B0'], [0x78, '0F2830']]); }
        async read(address, did) {
            assert.strictEqual(did, 0xF190);
            if (address === 0x12) return vinReply;
            return null;
        }
    }
    const result = await identifyVehicle(MockReadOnlyDiag, signals, { warn() {} }, (p) => updates.push(p));
    assert.strictEqual(result.status, 'identified');
    assert.strictEqual(result.vin, vin);
    assert.strictEqual(result.vinEcu, 0x12);
    assert.deepStrictEqual(result.units.map((x) => x.address), [0x12, 0x40, 0x63, 0x78]);
    const ihka = result.units.find((u) => u.address === 0x78);
    assert.strictEqual(ihka.sgbd, 'IHKA_G05');
    assert.strictEqual(ihka.sgbdIndex, '0F2830');
    const bdc = result.units.find((u) => u.address === 0x40);
    assert.strictEqual(bdc.sgbd, 'BDC_G05');
    assert.ok(updates.length >= 3);

    const unavailable = await identifyVehicle(MockReadOnlyDiag, {}, null);
    assert.strictEqual(unavailable.status, 'unavailable');
    console.log('vehicle profile tests: OK');
})().catch((error) => { console.error(error); process.exitCode = 1; });
