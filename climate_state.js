'use strict';

/**
 * Stores the latest SOME/IP values without guessing their units or encoding.
 * Raw values are deliberately retained until the target vehicle's payloads
 * have been captured and decoded.
 */
class ClimateState {
    constructor() {
        this.values = Object.create(null);
        this.labels = {
            climateSystem: 'Climate system',
            airConditioning: 'A/C state',
            seatHeatingDriver: 'Driver seat heating',
            seatHeatingDriverRear: 'Rear driver seat heating',
            seatHeatingPassenger: 'Passenger seat heating',
            seatHeatingPassengerRear: 'Rear passenger seat heating',
            acFront: 'Front A/C status',
            blower: 'Blower status',
            compressorPower: 'A/C compressor power',
            cabinTemperature: 'Cabin temperature (raw)',
            acFrontFunctions: 'Front A/C functions (raw)',
            maxAirConditioning: 'MAX A/C state (raw)',
            zoneTemperatureSetpoints: 'Zone temperature setpoints (raw)'
        };
    }

    update(key, value) {
        this.values[key] = { value, at: Date.now() };
    }

    rawValue(key) {
        return this.values[key] ? this.values[key].value : undefined;
    }

    entries() {
        return Object.keys(this.values).map((key) => ({
            key,
            label: this.labels[key] || key,
            value: formatRaw(this.values[key].value)
        }));
    }
}

function formatRaw(value) {
    if (value === null || value === undefined) return '—';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    try { return JSON.stringify(value); } catch (e) { return '[unserializable]'; }
}

function isReasonableCabinC(n) {
    return typeof n === 'number' && isFinite(n) && n >= -40 && n <= 85;
}

/**
 * Extract numeric cabin temperature in °C from raw Climate2.statusTemperatureInside
 * payloads (number, formatted string such as "21.4 °C" / "21,4", or SOME/IP struct).
 * Returns null if missing, invalid/SNA, or outside plausible cabin range [-40, 85] °C.
 */
function parseCabinTemperatureC(value, depth) {
    const d = depth || 0;
    if (d > 3 || value === null || value === undefined || typeof value === 'boolean') return null;
    if (typeof value === 'number') {
        return isReasonableCabinC(value) ? value : null;
    }
    if (typeof value === 'string') {
        const s = value.trim();
        if (!s || /(INVALID|SNA|UNAVAIL|ERROR|NONE|N\/A)/i.test(s)) return null;
        const normalized = s.replace(/,/g, '.');
        const m = normalized.match(/(-?\d+(?:\.\d+)?)/);
        if (!m) return null;
        let num = parseFloat(m[1]);
        if (!isFinite(num)) return null;
        if (/°\s*F\b|\bFAHRENHEIT\b/i.test(normalized)) {
            num = (num - 32) * 5 / 9;
        }
        return isReasonableCabinC(num) ? num : null;
    }
    if (typeof value === 'object') {
        const preferred = [
            'temperature', 'temperatureInside', 'insideTemperature',
            'statusTemperatureInside', 'temperatureValue', 'celsius',
            'temp', 'value', 'val'
        ];
        const unitStr = typeof value.unit === 'string' ? value.unit : '';
        const isF = /F|FAHRENHEIT/i.test(unitStr) && !/C|CELSIUS/i.test(unitStr);
        for (let i = 0; i < preferred.length; i++) {
            if (Object.prototype.hasOwnProperty.call(value, preferred[i])) {
                let parsed = parseCabinTemperatureC(value[preferred[i]], d + 1);
                if (parsed !== null) {
                    if (isF && typeof value[preferred[i]] === 'number') parsed = (parsed - 32) * 5 / 9;
                    return isReasonableCabinC(parsed) ? parsed : null;
                }
            }
        }
        const keys = Object.keys(value);
        for (let i = 0; i < keys.length; i++) {
            const parsed = parseCabinTemperatureC(value[keys[i]], d + 1);
            if (parsed !== null) return parsed;
        }
    }
    return null;
}

module.exports = { ClimateState, formatRaw, parseCabinTemperatureC };
