'use strict';

/**
 * BMW IHKA4 (IHKA_G05 / 0x78) Rear Stratification Damper Service Programme.
 *
 * Operating architecture (BMW G30/G31 3/2-zone / "2.5-zone", SA 534, no SA 4NB):
 *   B58 rear thumbwheel potentiometer -> BDC_BODY3 (0x40, DTCs 804365/804366)
 *   -> IK_CAN via BDC_GW3 (0x10) -> IHKA4 (0x78, HWEL 000051C7, SGBD IHKA_G05 / 0F2830,
 *      PN 64115B3ED63 -> ... -> 64115B79352) -> LIN daisy-chain stepper motor #15
 *      ("Stepper motor for ventilation, rear passenger compartment", DTCs 80111B-D / 80112D).
 *
 * Service programme control path (kept strictly separate from ReadOnlyDiag):
 *   - UDS 0x31 RoutineControl, RID 0xA122 (KLAPPENMOTOREN_POSITIONEN),
 *     selector 0x17 (TEMPERATUR_LUFTVERTEILUNG_HINTEN):
 *       0x01 StartRoutine         : 31 01 A1 22 17 <XX>  (0x00..0x46 = 0..70%; 0x64 = gated SYNC)
 *       0x02 StopRoutine          : 31 02 A1 22 17       (hand control back to IHKA4 / B58 wheel)
 *       0x03 RequestRoutineResults: 31 03 A1 22 17       (read raw routine status / telemetry record)
 *   - UDS 0x10 DiagnosticSessionControl:
 *       10 03 ExtendedDiagnosticSession (ONLY when IHKA4 explicitly replies NRC 0x7E / 0x7F)
 *       10 01 DefaultSession            (restored on StopRoutine / Release if extended was opened)
 *   - UDS 0x3E TesterPresent (3E 00 -> 7E 00): optional 2 s keep-alive while override is held.
 *
 * Strict Node.js 8 syntax. Startup discovery remains read-only; no writes occur
 * until explicitly armed and requested by the user.
 */
const ECU_IHKA = 0x78;
const IHKA_G05_SGBD = 'IHKA_G05';
const IHKA_G05_SGBD_INDEX = '0F2830';
const IHKA4_HARDWARE = Object.freeze({
    baseVariant: 'IHKA4',
    address: ECU_IHKA,
    bus: 'IK_CAN',
    sgbd: IHKA_G05_SGBD,
    sgbdIndex: IHKA_G05_SGBD_INDEX,
    hwel: '000051C7_001_000_000',
    swfl: '000051C4_001_057_001',
    cafd: '000051C9_004_028_002',
    partNumbers: Object.freeze(['64115B3ED63', '64115B79352'])
});

const ROUTINE_ID = Object.freeze([0xA1, 0x22]);
const SELECTOR = 0x17;
const SUBFUNCTION = Object.freeze({
    START: 0x01,
    STOP: 0x02,
    RESULT: 0x03
});
const SESSION = Object.freeze({
    DEFAULT: 0x01,
    EXTENDED: 0x03
});
const TEMP_MIN_C = 16;
const TEMP_MAX_C = 28;
const TEMP_STEP_C = 0.5;
const POSITIONS = Object.freeze({
    0: 0x00,
    35: 0x23,
    70: 0x46,
    SYNC: 0x64
});
const SYNC_REFERENCE_POSITIONS = Object.freeze([0, 35, 70]);
const SESSION_REQUIRED_NRCS = Object.freeze([0x7E, 0x7F]);
const KEEP_ALIVE_INTERVAL_MS = 2000;
const MAX_AUDIT_ENTRIES = 24;

const NRC_LABELS = Object.freeze({
    0x10: 'generalReject',
    0x11: 'serviceNotSupported',
    0x12: 'subFunctionNotSupported',
    0x13: 'incorrectMessageLength',
    0x21: 'busyRepeatRequest',
    0x22: 'conditionsNotCorrect',
    0x24: 'requestSequenceError',
    0x26: 'failurePreventsExecution',
    0x31: 'requestOutOfRange',
    0x33: 'securityAccessDenied',
    0x72: 'generalProgrammingFailure',
    0x78: 'responsePending',
    0x7E: 'subFunctionNotSupportedInActiveSession',
    0x7F: 'serviceNotSupportedInActiveSession'
});

function hexByte(n) {
    return (n < 16 ? '0' : '') + (n & 0xFF).toString(16).toUpperCase();
}

function formatHexBytes(bytes) {
    if (!bytes || !bytes.length) return '';
    return Array.prototype.slice.call(bytes).map(hexByte).join(' ');
}

function nrcLabel(nrc) {
    if (typeof nrc !== 'number') return 'unknown';
    return NRC_LABELS[nrc] || ('NRC_0x' + hexByte(nrc));
}

function isSyncReferencePosition(position) {
    return typeof position === 'number' && Number.isInteger(position) &&
        SYNC_REFERENCE_POSITIONS.indexOf(position) >= 0;
}

function temperatureToPositionPercent(temperatureC) {
    const t = Number(temperatureC);
    if (!Number.isFinite(t) || t < TEMP_MIN_C || t > TEMP_MAX_C) {
        throw new RangeError('temperature must be between 16 and 28 °C');
    }
    const halfSteps = (t - TEMP_MIN_C) / TEMP_STEP_C;
    if (Math.abs(halfSteps - Math.round(halfSteps)) > 1e-8) {
        throw new RangeError('temperature must use 0.5 °C increments');
    }
    return Math.round((t - TEMP_MIN_C) * 70 / (TEMP_MAX_C - TEMP_MIN_C));
}

function temperatureToPosition(temperatureC) {
    const percent = temperatureToPositionPercent(temperatureC);
    return { temperatureC: Number(temperatureC), percent: percent, byte: percent };
}

function positionToTemperatureC(percent) {
    const p = Number(percent);
    if (!Number.isFinite(p) || p < 0 || p > 70) {
        throw new RangeError('position percent must be between 0 and 70');
    }
    const raw = TEMP_MIN_C + (p / 70) * (TEMP_MAX_C - TEMP_MIN_C);
    const snapped = Math.round(raw / TEMP_STEP_C) * TEMP_STEP_C;
    return Math.max(TEMP_MIN_C, Math.min(TEMP_MAX_C, snapped));
}

function positionByte(position) {
    if (position === 'SYNC') return POSITIONS.SYNC;
    const value = Number(position);
    if (!Number.isInteger(value) || value < 0 || value > 70) {
        throw new RangeError('position must be an integer from 0 to 70, or SYNC');
    }
    return value;
}

function buildRoutineData(position) {
    return [SUBFUNCTION.START, ROUTINE_ID[0], ROUTINE_ID[1], SELECTOR, positionByte(position)];
}

function buildStopRoutineData(includeSelector) {
    return includeSelector === false
        ? [SUBFUNCTION.STOP, ROUTINE_ID[0], ROUTINE_ID[1]]
        : [SUBFUNCTION.STOP, ROUTINE_ID[0], ROUTINE_ID[1], SELECTOR];
}

function buildResultRoutineData(includeSelector) {
    return includeSelector === false
        ? [SUBFUNCTION.RESULT, ROUTINE_ID[0], ROUTINE_ID[1]]
        : [SUBFUNCTION.RESULT, ROUTINE_ID[0], ROUTINE_ID[1], SELECTOR];
}

/**
 * Backward-compatible parser for StartRoutine (31 01 A1 22 17 XX) positive replies.
 * Preserves exact object shape expected by existing unit tests.
 */
function parseRoutineReply(reply) {
    if (!Array.isArray(reply) && !(reply instanceof Uint8Array)) {
        return { status: 'timeout', bytes: [] };
    }
    const bytes = Array.from(reply);
    if (bytes[0] === 0x7F && bytes[1] === 0x31) {
        return { status: 'rejected', nrc: bytes[2], bytes: bytes };
    }
    if (bytes[0] === 0x71 && bytes[1] === SUBFUNCTION.START &&
        bytes[2] === ROUTINE_ID[0] && bytes[3] === ROUTINE_ID[1] &&
        bytes[4] === SELECTOR) {
        return { status: 'accepted', bytes: bytes };
    }
    return { status: 'unexpected', bytes: bytes };
}

/**
 * Full ISO 14229 / BMW IHKA_G05 RoutineControl reply parser for Start (0x01),
 * Stop (0x02), and RequestRoutineResults (0x03).
 * Raw routineStatusRecord bytes are preserved without fabricating unverified scaling.
 */
function parseServiceRoutineReply(reply, subFunction, options) {
    const opts = options || {};
    if (!Array.isArray(reply) && !(reply instanceof Uint8Array)) {
        return { status: 'timeout', bytes: [], routineStatusRecord: [], selectorEchoed: false };
    }
    const bytes = Array.from(reply);
    if (!bytes.length) {
        return { status: 'timeout', bytes: [], routineStatusRecord: [], selectorEchoed: false };
    }
    if (bytes[0] === 0x7F && bytes[1] === 0x31) {
        const nrc = bytes[2];
        return {
            status: 'rejected',
            nrc: nrc,
            nrcName: nrcLabel(nrc),
            sessionRequired: SESSION_REQUIRED_NRCS.indexOf(nrc) >= 0,
            bytes: bytes,
            routineStatusRecord: [],
            selectorEchoed: false
        };
    }
    if (bytes[0] === 0x71 && bytes[1] === subFunction &&
        bytes[2] === ROUTINE_ID[0] && bytes[3] === ROUTINE_ID[1]) {
        const requireSelector = opts.requireSelector !== undefined
            ? !!opts.requireSelector
            : (subFunction === SUBFUNCTION.START);
        const selectorEchoed = bytes.length >= 5 && bytes[4] === SELECTOR;
        if (requireSelector && !selectorEchoed) {
            return { status: 'unexpected', bytes: bytes, routineStatusRecord: [], selectorEchoed: false };
        }
        // Reject if an unexpected non-selector byte occupies slot 4 on StartRoutine
        const recordStart = selectorEchoed ? 5 : 4;
        return {
            status: 'accepted',
            bytes: bytes,
            selectorEchoed: selectorEchoed,
            routineStatusRecord: bytes.slice(recordStart)
        };
    }
    return { status: 'unexpected', bytes: bytes, routineStatusRecord: [], selectorEchoed: false };
}

function isEligibleIhka(profile) {
    if (!profile || ['identified', 'discovered'].indexOf(profile.status) < 0) return false;
    return Array.isArray(profile.units) && profile.units.some((unit) => {
        if (Number(unit.address) !== ECU_IHKA) return false;
        const sgbd = String(unit.sgbd || '').trim().toUpperCase();
        const idx = String(unit.sgbdIndex || '').replace(/\s+/g, '').toUpperCase();
        return sgbd === IHKA_G05_SGBD || sgbd === IHKA_G05_SGBD_INDEX || idx === IHKA_G05_SGBD_INDEX;
    });
}

class IhkaActuator {
    constructor(signals, log, DiagClass) {
        if (typeof DiagClass !== 'function') throw new TypeError('Diag transport class required');
        this.diag = new DiagClass(signals, log);
        this.log = log || { info: function () {}, warn: function () {} };
        this.ready = false;
        this.sessionMode = 'default';
        this.overrideActive = false;
        this.lastRequestedPosition = null;
        this.lastResultRecord = null;
        this.keepAliveEnabled = false;
        this.keepAliveCount = 0;
        this.keepAliveLastOk = null;
        this.auditLog = [];
        this._inFlight = false;
        this._keepAliveTimer = null;
        this._keepAliveProfile = null;
        this._keepAliveCallback = null;
    }

    async init() {
        await this.diag.init();
        if (!this.diag.p) throw new Error(this.diag.error || 'TASU diagnostic transport unavailable');
        this.ready = true;
        return this;
    }

    _recordAudit(entry) {
        this.auditLog.unshift(entry);
        if (this.auditLog.length > MAX_AUDIT_ENTRIES) this.auditLog.length = MAX_AUDIT_ENTRIES;
    }

    _ensureEligibleAndReady(profile) {
        if (!isEligibleIhka(profile)) {
            throw new Error('IHKA at 0x78 (IHKA_G05 / 0F2830) was not positively discovered; command blocked');
        }
        if (!this.ready) throw new Error('TASU diagnostic transport is not ready');
        if (!this.diag.available) throw new Error('TASU service is not available');
    }

    async _sendSessionControl(sessionSubFn) {
        const data = [sessionSubFn];
        const txHex = formatHexBytes([0x10].concat(data));
        const t0 = Date.now();
        const reply = await this.diag.physical(
            ECU_IHKA, 0x10, data, 3000,
            (uds) => (uds[0] === 0x50 && uds[1] === sessionSubFn) || (uds[0] === 0x7F && uds[1] === 0x10),
            { maxRetries: 0, callTimeoutMs: 5000, hardTimeoutMs: 7000 }
        );
        const bytes = Array.isArray(reply) || (reply instanceof Uint8Array) ? Array.from(reply) : [];
        const ok = bytes[0] === 0x50 && bytes[1] === sessionSubFn;
        const nrc = bytes[0] === 0x7F && bytes[1] === 0x10 ? bytes[2] : null;
        if (ok) this.sessionMode = sessionSubFn === SESSION.EXTENDED ? 'extended' : 'default';
        this._recordAudit({
            at: Date.now(),
            op: sessionSubFn === SESSION.EXTENDED ? 'SESSION_EXT' : 'SESSION_DEF',
            txHex: txHex,
            rxHex: formatHexBytes(bytes) || 'TIMEOUT',
            status: ok ? 'accepted' : nrc !== null ? 'rejected' : 'timeout',
            nrc: nrc,
            nrcName: nrc !== null ? nrcLabel(nrc) : null,
            elapsedMs: Date.now() - t0
        });
        return { ok: ok, bytes: bytes, nrc: nrc, txHex: txHex, rxHex: formatHexBytes(bytes) };
    }

    async _sendRoutineWithSessionCheck(opName, subFunction, data, acceptFn, parseOpts) {
        const txHex = formatHexBytes([0x31].concat(data));
        const t0 = Date.now();
        let reply = await this.diag.physical(
            ECU_IHKA, 0x31, data, 5000, acceptFn,
            { maxRetries: 0, callTimeoutMs: 8000, hardTimeoutMs: 12000 }
        );
        let receivedAt = Date.now();
        let parsed = parseServiceRoutineReply(reply, subFunction, parseOpts);
        let sessionEscalated = false;

        this._recordAudit({
            at: receivedAt,
            receivedAt: receivedAt,
            op: opName,
            txHex: txHex,
            rxHex: formatHexBytes(parsed.bytes) || 'TIMEOUT',
            status: parsed.status,
            nrc: parsed.nrc !== undefined ? parsed.nrc : null,
            nrcName: parsed.nrcName || null,
            elapsedMs: Date.now() - t0
        });

        // If IHKA4 explicitly requires Extended Diagnostic Session (NRC 0x7E or 0x7F),
        // open 10 03 once and re-issue the routine. Never retry on timeout or other NRCs.
        if (parsed.status === 'rejected' && parsed.sessionRequired) {
            const ses = await this._sendSessionControl(SESSION.EXTENDED);
            if (ses.ok) {
                sessionEscalated = true;
                const t1 = Date.now();
                reply = await this.diag.physical(
                    ECU_IHKA, 0x31, data, 5000, acceptFn,
                    { maxRetries: 0, callTimeoutMs: 8000, hardTimeoutMs: 12000 }
                );
                receivedAt = Date.now();
                parsed = parseServiceRoutineReply(reply, subFunction, parseOpts);
                this._recordAudit({
                    at: receivedAt,
                    receivedAt: receivedAt,
                    op: opName + '_EXT',
                    txHex: txHex,
                    rxHex: formatHexBytes(parsed.bytes) || 'TIMEOUT',
                    status: parsed.status,
                    nrc: parsed.nrc !== undefined ? parsed.nrc : null,
                    nrcName: parsed.nrcName || null,
                    elapsedMs: Date.now() - t1
                });
            }
        }

        return Object.assign({}, parsed, {
            txHex: txHex,
            rxHex: formatHexBytes(parsed.bytes),
            receivedAt: receivedAt,
            sessionEscalated: sessionEscalated
        });
    }

    async setPosition(profile, position) {
        this._ensureEligibleAndReady(profile);
        const value = positionByte(position);
        const data = [SUBFUNCTION.START, ROUTINE_ID[0], ROUTINE_ID[1], SELECTOR, value];
        const opName = position === 'SYNC' ? 'SYNC' : 'START';
        this._inFlight = true;
        try {
            const parsed = await this._sendRoutineWithSessionCheck(
                opName, SUBFUNCTION.START, data,
                (uds) => (uds[0] === 0x71 && uds[1] === SUBFUNCTION.START &&
                    uds[2] === ROUTINE_ID[0] && uds[3] === ROUTINE_ID[1] &&
                    uds[4] === SELECTOR) ||
                    (uds[0] === 0x7F && uds[1] === 0x31),
                { requireSelector: true }
            );
            if (parsed.status === 'accepted') {
                if (position === 'SYNC') {
                    this.overrideActive = false;
                    this.lastRequestedPosition = 'SYNC';
                    this.stopKeepAlive();
                } else {
                    this.overrideActive = true;
                    this.lastRequestedPosition = value;
                    if (this.keepAliveEnabled) this._ensureKeepAliveTimer(profile);
                }
            } else {
                this.stopKeepAlive();
            }
            return Object.assign({ target: ECU_IHKA, selector: SELECTOR, value: value }, parsed);
        } finally {
            this._inFlight = false;
        }
    }

    /**
     * Service programme StopRoutine (31 02 A1 22 17, falling back to ISO 3-byte
     * 31 02 A1 22 ONLY on NRC 0x13 incorrectMessageLength) to release the rear
     * stratification damper back to IHKA4 / B58 automatic control.
     * Also returns IHKA4 to Default Session (10 01) if Extended Session was opened.
     */
    async stopRoutine(profile, options) {
        this._ensureEligibleAndReady(profile);
        const opts = options || {};
        this.stopKeepAlive();
        const useSelector = opts.includeSelector !== false;
        let data = buildStopRoutineData(useSelector);
        const acceptFn = (uds) => (uds[0] === 0x71 && uds[1] === SUBFUNCTION.STOP &&
            uds[2] === ROUTINE_ID[0] && uds[3] === ROUTINE_ID[1]) ||
            (uds[0] === 0x7F && uds[1] === 0x31);

        this._inFlight = true;
        try {
            let parsed = await this._sendRoutineWithSessionCheck(
                'STOP', SUBFUNCTION.STOP, data, acceptFn, { requireSelector: false }
            );
            if (useSelector && parsed.status === 'rejected' && parsed.nrc === 0x13) {
                data = buildStopRoutineData(false);
                parsed = await this._sendRoutineWithSessionCheck(
                    'STOP_SHORT', SUBFUNCTION.STOP, data, acceptFn, { requireSelector: false }
                );
            }
            let sessionRestored = false;
            if (this.sessionMode === 'extended') {
                const def = await this._sendSessionControl(SESSION.DEFAULT);
                sessionRestored = def.ok;
            }
            if (parsed.status === 'accepted') {
                this.overrideActive = false;
                this.lastRequestedPosition = null;
            }
            return Object.assign({
                target: ECU_IHKA,
                selector: SELECTOR,
                subFunction: SUBFUNCTION.STOP,
                sessionRestored: sessionRestored
            }, parsed);
        } finally {
            this._inFlight = false;
        }
    }

    /**
     * Service programme RequestRoutineResults (31 03 A1 22 17, falling back to
     * 31 03 A1 22 on NRC 0x13 incorrectMessageLength) — read-only query returning
     * the raw routineStatusRecord bytes reported by IHKA4.
     */
    async requestResult(profile, options) {
        this._ensureEligibleAndReady(profile);
        const opts = options || {};
        const useSelector = opts.includeSelector !== false;
        let data = buildResultRoutineData(useSelector);
        const acceptFn = (uds) => (uds[0] === 0x71 && uds[1] === SUBFUNCTION.RESULT &&
            uds[2] === ROUTINE_ID[0] && uds[3] === ROUTINE_ID[1]) ||
            (uds[0] === 0x7F && uds[1] === 0x31);

        this._inFlight = true;
        try {
            let parsed = await this._sendRoutineWithSessionCheck(
                'RESULT', SUBFUNCTION.RESULT, data, acceptFn, { requireSelector: false }
            );
            if (useSelector && parsed.status === 'rejected' && parsed.nrc === 0x13) {
                data = buildResultRoutineData(false);
                parsed = await this._sendRoutineWithSessionCheck(
                    'RESULT_SHORT', SUBFUNCTION.RESULT, data, acceptFn, { requireSelector: false }
                );
            }
            if (parsed.status === 'accepted') {
                this.lastResultRecord = {
                    bytes: parsed.routineStatusRecord.slice(),
                    hex: formatHexBytes(parsed.routineStatusRecord) || '(empty)',
                    fullHex: parsed.rxHex,
                    at: Date.now()
                };
            }
            return Object.assign({
                target: ECU_IHKA,
                selector: SELECTOR,
                subFunction: SUBFUNCTION.RESULT
            }, parsed);
        } finally {
            this._inFlight = false;
        }
    }

    /**
     * Single UDS TesterPresent (3E 00 -> 7E 00) heartbeat to keep an active
     * IHKA4 service override / extended diagnostic session alive past S3Server.
     */
    async sendTesterPresent(profile) {
        this._ensureEligibleAndReady(profile);
        if (this._inFlight) return { status: 'skipped', bytes: [] };
        this._inFlight = true;
        const t0 = Date.now();
        try {
            const reply = await this.diag.physical(
                ECU_IHKA, 0x3E, [0x00], 1500,
                (uds) => (uds[0] === 0x7E && uds[1] === 0x00) || (uds[0] === 0x7F && uds[1] === 0x3E),
                { maxRetries: 0, callTimeoutMs: 2500, hardTimeoutMs: 3500 }
            );
            const bytes = Array.isArray(reply) || (reply instanceof Uint8Array) ? Array.from(reply) : [];
            const ok = bytes[0] === 0x7E && bytes[1] === 0x00;
            const nrc = bytes[0] === 0x7F && bytes[1] === 0x3E ? bytes[2] : null;
            this.keepAliveCount++;
            this.keepAliveLastOk = ok;
            if (!ok) {
                this._recordAudit({
                    at: Date.now(),
                    op: 'KEEPALIVE',
                    txHex: '3E 00',
                    rxHex: formatHexBytes(bytes) || 'TIMEOUT',
                    status: nrc !== null ? 'rejected' : 'timeout',
                    nrc: nrc,
                    nrcName: nrc !== null ? nrcLabel(nrc) : null,
                    elapsedMs: Date.now() - t0
                });
            }
            return {
                status: ok ? 'accepted' : nrc !== null ? 'rejected' : 'timeout',
                bytes: bytes,
                nrc: nrc
            };
        } finally {
            this._inFlight = false;
        }
    }

    setKeepAlive(enabled, profile, onTick) {
        this.keepAliveEnabled = !!enabled;
        this._keepAliveProfile = profile || this._keepAliveProfile;
        this._keepAliveCallback = typeof onTick === 'function' ? onTick : this._keepAliveCallback;
        if (!this.keepAliveEnabled) {
            this.stopKeepAlive();
            return;
        }
        if (this.overrideActive && this._keepAliveProfile) {
            this._ensureKeepAliveTimer(this._keepAliveProfile);
        }
    }

    _ensureKeepAliveTimer(profile) {
        if (profile) this._keepAliveProfile = profile;
        if (this._keepAliveTimer) return;
        this._keepAliveTimer = setInterval(() => {
            if (!this.keepAliveEnabled || !this.overrideActive || !this._keepAliveProfile) {
                this.stopKeepAlive();
                return;
            }
            if (this._inFlight || !this.ready || !this.diag.available) return;
            this.sendTesterPresent(this._keepAliveProfile).then((res) => {
                if (this._keepAliveCallback) this._keepAliveCallback(res);
            }).catch((err) => {
                this.keepAliveLastOk = false;
                if (this.log && typeof this.log.warn === 'function') {
                    this.log.warn('IHKA keep-alive error: ' + String(err && err.message || err));
                }
            });
        }, KEEP_ALIVE_INTERVAL_MS);
        if (this._keepAliveTimer && typeof this._keepAliveTimer.unref === 'function') {
            this._keepAliveTimer.unref();
        }
    }

    stopKeepAlive() {
        if (this._keepAliveTimer) {
            clearInterval(this._keepAliveTimer);
            this._keepAliveTimer = null;
        }
    }

    dispose() {
        this.stopKeepAlive();
    }

    getSnapshot() {
        return {
            ready: this.ready,
            available: !!(this.diag && this.diag.available),
            sessionMode: this.sessionMode,
            overrideActive: this.overrideActive,
            lastRequestedPosition: this.lastRequestedPosition,
            lastResultRecord: this.lastResultRecord ? Object.assign({}, this.lastResultRecord) : null,
            keepAliveEnabled: this.keepAliveEnabled,
            keepAliveActive: !!this._keepAliveTimer,
            keepAliveCount: this.keepAliveCount,
            keepAliveLastOk: this.keepAliveLastOk,
            auditLog: this.auditLog.slice(0, 6)
        };
    }
}

const ROTARY_DEBOUNCE_MS = 1200;
const TOUCH_DEBOUNCE_MS = 500;

/**
 * Coalescing command scheduler for iDrive rotary vs immediate preset/IHKA buttons.
 *
 * - scheduleRotary(cmd): sliding debounce (default 1200 ms). Resets on every rotary
 *   detent so no intermediate UDS 0x31 frames are sent while the user keeps turning.
 * - sendImmediate(cmd): cancels any pending rotary/touch timer and dispatches with
 *   0 ms delay (used by MAX A/C, MAX HEAT, SYNC, and REAR CLIMA / IHKA buttons).
 * - If a UDS request is currently in-flight on TASU, incoming commands are coalesced
 *   (latest intent wins) instead of being silently dropped.
 */
function createCommandScheduler(options) {
    const opts = options || {};
    const execute = typeof opts.execute === 'function' ? opts.execute : () => Promise.resolve();
    const setTimer = typeof opts.setTimer === 'function' ? opts.setTimer : setTimeout;
    const clearTimer = typeof opts.clearTimer === 'function' ? opts.clearTimer : clearTimeout;
    const rotaryDelayMs = Number.isFinite(Number(opts.rotaryDelayMs))
        ? Math.max(0, Number(opts.rotaryDelayMs))
        : ROTARY_DEBOUNCE_MS;
    const touchDelayMs = Number.isFinite(Number(opts.touchDelayMs))
        ? Math.max(0, Number(opts.touchDelayMs))
        : TOUCH_DEBOUNCE_MS;

    let timer = null;
    let pendingDelayed = null;
    let queuedAfterBusy = null;
    let inFlight = false;

    function clearPendingTimer() {
        if (timer !== null) {
            clearTimer(timer);
            timer = null;
        }
        pendingDelayed = null;
    }

    function dispatchNow(cmd) {
        if (inFlight) {
            queuedAfterBusy = cmd;
            return Promise.resolve();
        }
        inFlight = true;
        let p;
        try {
            p = Promise.resolve(execute(cmd));
        } catch (err) {
            p = Promise.reject(err);
        }
        return p
            .catch(() => {})
            .then(() => {
                inFlight = false;
                if (queuedAfterBusy !== null && timer === null) {
                    const next = queuedAfterBusy;
                    queuedAfterBusy = null;
                    return dispatchNow(next);
                }
                return undefined;
            });
    }

    function scheduleDelayed(cmd, delayMs) {
        clearPendingTimer();
        // A newer rotary/touch adjustment supersedes any previously queued post-busy action
        queuedAfterBusy = null;
        pendingDelayed = cmd;
        timer = setTimer(() => {
            timer = null;
            const ready = pendingDelayed;
            pendingDelayed = null;
            if (ready !== null) {
                dispatchNow(ready);
            }
        }, delayMs);
    }

    return {
        rotaryDelayMs: rotaryDelayMs,
        touchDelayMs: touchDelayMs,
        scheduleRotary(cmd) {
            scheduleDelayed(cmd, rotaryDelayMs);
        },
        scheduleTouch(cmd) {
            scheduleDelayed(cmd, touchDelayMs);
        },
        sendImmediate(cmd) {
            clearPendingTimer();
            return dispatchNow(cmd);
        },
        flushDelayed() {
            if (timer === null || pendingDelayed === null) return false;
            const ready = pendingDelayed;
            clearPendingTimer();
            dispatchNow(ready);
            return true;
        },
        cancel() {
            clearPendingTimer();
            queuedAfterBusy = null;
        },
        hasPendingTimer() {
            return timer !== null;
        },
        isBusy() {
            return inFlight;
        }
    };
}

module.exports = {
    ECU_IHKA,
    IHKA_G05_SGBD,
    IHKA_G05_SGBD_INDEX,
    IHKA4_HARDWARE,
    ROUTINE_ID,
    SELECTOR,
    SUBFUNCTION,
    SESSION,
    POSITIONS,
    TEMP_MIN_C,
    TEMP_MAX_C,
    TEMP_STEP_C,
    SYNC_REFERENCE_POSITIONS,
    SESSION_REQUIRED_NRCS,
    KEEP_ALIVE_INTERVAL_MS,
    ROTARY_DEBOUNCE_MS,
    TOUCH_DEBOUNCE_MS,
    NRC_LABELS,
    formatHexBytes,
    nrcLabel,
    temperatureToPositionPercent,
    temperatureToPosition,
    positionToTemperatureC,
    isSyncReferencePosition,
    positionByte,
    buildRoutineData,
    buildStopRoutineData,
    buildResultRoutineData,
    parseRoutineReply,
    parseServiceRoutineReply,
    isEligibleIhka,
    createCommandScheduler,
    IhkaActuator
};
