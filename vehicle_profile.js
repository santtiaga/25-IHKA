'use strict';

// Read-only vehicle identification over BMW TASU / UDS.
// The transport is injected so this module can be tested without an MGU runtime.
const VIN_ECU_PRIORITY = [0x12, 0x10, 0x60, 0x63, 0x78, 0x13];

// Verified BMW 22 F1 50 SGBD index -> diagnostic family mapping (sourced from
// BMW EDIABAS / ISTA sgbd_index tables, covering G30/G31/G05/G20/G11 platforms).
// ReadOnlyDiag.discover() returns the raw 6-hex-digit SGBD index (e.g. '0F2830'
// for IHKA4 / IHKA_G05 at 0x78); resolving it lets eligibility gates match both
// real-car 22 F1 50 responses and symbolic SGBD names.
const IHKA_G05_SGBD_INDEX = '0F2830';
const SGBD_INDEX_MAP = Object.freeze({
    '12 0F25E0': 'DME84T1',
    '12 0F26E8': 'DME8FF_R',
    '18 0F25F0': 'GSB231',
    '29 0F2500': 'IB_G05',
    '29 0F2510': 'DSC_G20',
    '29 0F2850': 'DSC_G30N',
    '30 0F2580': 'EPS_G05',
    '37 0F2590': 'RAM01',
    '39 0F2520': 'VIP_G05',
    '39 0F2860': 'VIP_G30N',
    '40 0F2050': 'BDC_G11',
    '40 0F2680': 'BDC_G05',
    '54 0F2720': 'PCU48',
    '56 0F2090': 'FZD_G11',
    '5D 0F24F0': 'KAFAS04',
    '5E 0F26A0': 'GWS_G05',
    '60 0F2710': 'KOMBSP18',
    '60 0F2800': 'KOMBSP18',
    '61 0F2760': 'ATM02',
    '63 0F25B0': 'HU_MGU',
    '67 0F2690': 'ZBE7',
    '76 0F1F50': 'VDP_G11',
    '78 0F1D70': 'IHKA_F15',
    '78 0F1D78': 'IHKA_F15',
    '78 0F21B0': 'IHKA_G11',
    '78 0F2830': 'IHKA_G05',
    '78 0F2838': 'IHKA_G09',
    '79 0F1D40': 'FKA_F15',
    '7B 0F21C0': 'HKA_G12',
    '7B 0F27C0': 'HKA_G07'
});

function hexByte(n) {
    return (n < 16 ? '0' : '') + (n & 0xFF).toString(16).toUpperCase();
}

function normalizeSgbdIndex(raw) {
    const cleaned = String(raw || '').replace(/\s+/g, '').toUpperCase();
    return /^[0-9A-F]{6}$/.test(cleaned) ? cleaned : '';
}

function resolveSgbdName(address, rawSgbd) {
    const raw = String(rawSgbd || '').trim();
    if (!raw) return '';
    const addr = addressNumber(address);
    const idx = normalizeSgbdIndex(raw);
    if (addr !== null && idx) {
        const key = hexByte(addr) + ' ' + idx;
        if (SGBD_INDEX_MAP[key]) return SGBD_INDEX_MAP[key];
    }
    return raw;
}

function bytesOf(value) {
    if (!value) return [];
    if (Buffer.isBuffer(value) || value instanceof Uint8Array) return Array.prototype.slice.call(value);
    if (Array.isArray(value)) return value.slice();
    if (value.data !== undefined) return bytesOf(value.data);
    if (typeof value === 'object' && typeof value.length === 'number') return Array.prototype.slice.call(value);
    return [];
}

function parseVinReply(reply) {
    const bytes = bytesOf(reply);
    if (bytes.length < 20 || bytes[0] !== 0x62 || bytes[1] !== 0xF1 || bytes[2] !== 0x90) return null;
    const vin = bytes.slice(3, 20).map((b) => String.fromCharCode(b)).join('').toUpperCase();
    return /^[A-HJ-NPR-Z0-9]{17}$/.test(vin) ? vin : null;
}

function addressNumber(value) {
    const n = typeof value === 'string' ? parseInt(value, 16) : Number(value);
    return Number.isInteger(n) && n >= 0 && n <= 0xFF ? n : null;
}

function wait(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForAvailability(link, timeoutMs) {
    const deadline = Date.now() + timeoutMs;
    while (!link.available && Date.now() < deadline) await wait(100);
    return !!link.available;
}

function createInitialProfile() {
    return { status: 'waiting', vin: null, vinEcu: null, units: [], error: null, updatedAt: null };
}

/**
 * Discover ECU addresses with the read-only 22 F1 50 functional request,
 * then try VIN DID F190 on a small, prioritised set of discovered ECUs.
 * No diagnostic writes, sessions, routines or coding requests are possible
 * through the injected ReadOnlyDiag implementation.
 */
async function identifyVehicle(ReadOnlyDiag, signals, log, onUpdate, options) {
    const opts = options || {};
    const profile = createInitialProfile();
    const publish = () => {
        profile.updatedAt = Date.now();
        if (typeof onUpdate === 'function') onUpdate(Object.assign({}, profile, {
            units: profile.units.map((unit) => Object.assign({}, unit))
        }));
    };
    const unavailable = (message) => {
        profile.status = 'unavailable';
        profile.error = message || 'Read-only diagnostic transport is unavailable';
        publish();
        return profile;
    };

    if (typeof ReadOnlyDiag !== 'function' || !signals ||
        typeof signals.proxy !== 'function' || typeof signals.call !== 'function' ||
        typeof signals.on !== 'function' || typeof signals.onAvailable !== 'function') {
        return unavailable('TASU / SOME-IP diagnostic API is unavailable');
    }

    let link;
    try {
        link = new ReadOnlyDiag(signals, log, { gapMs: 50, silentAfter: 2 });
        await link.init();
        if (!link.ready) return unavailable(link.error || 'TASU proxy could not be initialized');
        if (!await waitForAvailability(link, opts.availabilityTimeoutMs || 3000)) {
            return unavailable('TASU service is not currently available');
        }

        profile.status = 'scanning';
        publish();
        const discovered = await link.discover({
            idleMs: opts.idleMs || 1800,
            maxMs: opts.maxMs || 9000
        });
        profile.units = Array.from(discovered.entries()).map((entry) => {
            const addr = addressNumber(entry[0]);
            const raw = String(entry[1] || '').trim();
            const sgbdIndex = normalizeSgbdIndex(raw);
            return {
                address: addr,
                sgbd: resolveSgbdName(addr, raw),
                sgbdIndex: sgbdIndex || null
            };
        }).filter((unit) => unit.address !== null)
            .sort((a, b) => a.address - b.address);
        publish();

        const byAddress = new Map(profile.units.map((unit) => [unit.address, unit]));
        const ordered = VIN_ECU_PRIORITY.filter((address) => byAddress.has(address))
            .concat(profile.units.map((unit) => unit.address)
                .filter((address) => VIN_ECU_PRIORITY.indexOf(address) < 0))
            .slice(0, opts.maxVinEcus || 5);

        profile.status = 'reading-vin';
        publish();
        for (const address of ordered) {
            const reply = await link.read(address, 0xF190, opts.vinTimeoutMs || 1200);
            const vin = parseVinReply(reply);
            if (vin) {
                profile.vin = vin;
                profile.vinEcu = address;
                break;
            }
        }
        profile.status = profile.vin ? 'identified' : 'discovered';
        publish();
        return profile;
    } catch (error) {
        profile.status = profile.units.length ? 'discovered' : 'error';
        profile.error = String(error && error.message || error);
        if (log && typeof log.warn === 'function') log.warn('vehicle identification: ' + profile.error);
        publish();
        return profile;
    }
}

module.exports = {
    VIN_ECU_PRIORITY,
    IHKA_G05_SGBD_INDEX,
    SGBD_INDEX_MAP,
    normalizeSgbdIndex,
    resolveSgbdName,
    bytesOf,
    parseVinReply,
    addressNumber,
    waitForAvailability,
    createInitialProfile,
    identifyVehicle
};
