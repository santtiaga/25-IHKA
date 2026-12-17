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

module.exports = { ClimateState, formatRaw };
