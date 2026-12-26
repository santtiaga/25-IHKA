'use strict';

const assert = require('assert');
const {
    ECU_IHKA, IHKA_G05_SGBD_INDEX, IHKA4_HARDWARE,
    POSITIONS, SUBFUNCTION, SESSION, SYNC_REFERENCE_POSITIONS, isSyncReferencePosition,
    positionByte, buildRoutineData, buildStopRoutineData, buildResultRoutineData,
    parseRoutineReply, parseServiceRoutineReply,
    isEligibleIhka, IhkaActuator, temperatureToPositionPercent,
    temperatureToPosition, positionToTemperatureC, TEMP_MIN_C, TEMP_MAX_C, TEMP_STEP_C,
    formatHexBytes, nrcLabel
} = require('../ihka_actuator');

// 1. Hardware metadata & core position constants
assert.strictEqual(ECU_IHKA, 0x78);
assert.strictEqual(IHKA_G05_SGBD_INDEX, '0F2830');
assert.deepStrictEqual(IHKA4_HARDWARE.partNumbers, ['64115B3ED63', '64115B79352']);
assert.deepStrictEqual(POSITIONS, { 0: 0x00, 35: 0x23, 70: 0x46, SYNC: 0x64 });
assert.deepStrictEqual(SYNC_REFERENCE_POSITIONS, [0, 35, 70]);
[0, 35, 70].forEach((value) => assert.strictEqual(isSyncReferencePosition(value), true));
[1, 3, 34, 36, 64, 71, 'SYNC', null].forEach((value) => assert.strictEqual(isSyncReferencePosition(value), false));
assert.strictEqual(TEMP_MIN_C, 16);
assert.strictEqual(TEMP_MAX_C, 28);
assert.strictEqual(TEMP_STEP_C, 0.5);

// 2. Temperature <-> damper position mapping
const temperatureCases = [
    [16, 0], [16.5, 3], [17, 6], [17.5, 9], [18, 12],
    [18.5, 15], [19, 18], [19.5, 20], [20, 23], [20.5, 26],
    [21, 29], [21.5, 32], [22, 35], [22.5, 38], [23, 41],
    [23.5, 44], [24, 47], [24.5, 50], [25, 53], [25.5, 55],
    [26, 58], [26.5, 61], [27, 64], [27.5, 67], [28, 70]
];
temperatureCases.forEach(([temperature, percent]) => {
    assert.strictEqual(temperatureToPositionPercent(temperature), percent);
    assert.deepStrictEqual(temperatureToPosition(temperature), {
        temperatureC: temperature, percent, byte: percent
    });
});
assert.strictEqual(positionToTemperatureC(0), 16);
assert.strictEqual(positionToTemperatureC(35), 22);
assert.strictEqual(positionToTemperatureC(70), 28);
[-1, 15.5, 28.5, 29, NaN, Infinity, 16.25].forEach((temperature) => {
    assert.throws(() => temperatureToPositionPercent(temperature), RangeError);
});
[-1, 71, 100, NaN].forEach((pct) => {
    assert.throws(() => positionToTemperatureC(pct), RangeError);
});

// 3. RoutineControl frame builders & parsers (Start 31 01, Stop 31 02, Result 31 03)
assert.strictEqual(positionByte(0), 0x00);
assert.strictEqual(positionByte(35), 0x23);
assert.strictEqual(positionByte(70), 0x46);
assert.strictEqual(positionByte(3), 0x03);
assert.strictEqual(positionByte(64), 0x40);
assert.throws(() => positionByte(70.5), RangeError);
assert.throws(() => positionByte(71), RangeError);
assert.strictEqual(positionByte('SYNC'), 0x64);
assert.deepStrictEqual(buildRoutineData(35), [0x01, 0xA1, 0x22, 0x17, 0x23]);
assert.deepStrictEqual(buildRoutineData(3), [0x01, 0xA1, 0x22, 0x17, 0x03]);
assert.deepStrictEqual(buildStopRoutineData(), [0x02, 0xA1, 0x22, 0x17]);
assert.deepStrictEqual(buildStopRoutineData(false), [0x02, 0xA1, 0x22]);
assert.deepStrictEqual(buildResultRoutineData(), [0x03, 0xA1, 0x22, 0x17]);
assert.deepStrictEqual(buildResultRoutineData(false), [0x03, 0xA1, 0x22]);
assert.strictEqual(positionByte(1), 0x01);
assert.throws(() => positionByte(100), RangeError);
assert.strictEqual(formatHexBytes([0x31, 0x01, 0xA1, 0x22, 0x17, 0x23]), '31 01 A1 22 17 23');
assert.strictEqual(nrcLabel(0x22), 'conditionsNotCorrect');
assert.strictEqual(nrcLabel(0x7E), 'subFunctionNotSupportedInActiveSession');

// Backward-compatible parseRoutineReply contract
assert.deepStrictEqual(parseRoutineReply([0x71, 0x01, 0xA1, 0x22, 0x17]), {
    status: 'accepted', bytes: [0x71, 0x01, 0xA1, 0x22, 0x17]
});
assert.deepStrictEqual(parseRoutineReply([0x7F, 0x31, 0x22]), {
    status: 'rejected', nrc: 0x22, bytes: [0x7F, 0x31, 0x22]
});
assert.strictEqual(parseRoutineReply(null).status, 'timeout');
assert.strictEqual(parseRoutineReply([0x71, 0x01, 0xA1, 0x22]).status, 'unexpected');
assert.strictEqual(parseRoutineReply([0x71, 0x01, 0xA1, 0x22, 0x18]).status, 'unexpected');

// Full parseServiceRoutineReply contract (0x01 Start, 0x02 Stop, 0x03 Result)
const startParsed = parseServiceRoutineReply([0x71, 0x01, 0xA1, 0x22, 0x17, 0x01, 0x23], SUBFUNCTION.START);
assert.strictEqual(startParsed.status, 'accepted');
assert.strictEqual(startParsed.selectorEchoed, true);
assert.deepStrictEqual(startParsed.routineStatusRecord, [0x01, 0x23]);

const stopShort = parseServiceRoutineReply([0x71, 0x02, 0xA1, 0x22], SUBFUNCTION.STOP);
assert.strictEqual(stopShort.status, 'accepted');
assert.strictEqual(stopShort.selectorEchoed, false);
assert.deepStrictEqual(stopShort.routineStatusRecord, []);

const resultWithRec = parseServiceRoutineReply([0x71, 0x03, 0xA1, 0x22, 0x17, 0x01, 0x46], SUBFUNCTION.RESULT);
assert.strictEqual(resultWithRec.status, 'accepted');
assert.strictEqual(resultWithRec.selectorEchoed, true);
assert.deepStrictEqual(resultWithRec.routineStatusRecord, [0x01, 0x46]);

const sessionNrc = parseServiceRoutineReply([0x7F, 0x31, 0x7E], SUBFUNCTION.START);
assert.strictEqual(sessionNrc.status, 'rejected');
assert.strictEqual(sessionNrc.sessionRequired, true);

// 4. Target ECU eligibility (symbolic IHKA_G05 + real 22 F1 50 index 0F2830)
assert.strictEqual(isEligibleIhka({ status: 'identified', units: [{ address: 0x78, sgbd: 'IHKA_G05' }] }), true);
assert.strictEqual(isEligibleIhka({ status: 'identified', units: [{ address: 0x78, sgbd: '0F2830' }] }), true);
assert.strictEqual(isEligibleIhka({ status: 'discovered', units: [{ address: 0x78, sgbd: 'IHKA_G05', sgbdIndex: '0F2830' }] }), true);
assert.strictEqual(isEligibleIhka({ status: 'identified', units: [{ address: 0x78, sgbd: 'IHKA_G11', sgbdIndex: '0F21B0' }] }), false);
assert.strictEqual(isEligibleIhka({ status: 'identified', units: [{ address: 0x78, sgbd: '007805' }] }), false);
assert.strictEqual(isEligibleIhka({ status: 'waiting', units: [{ address: 0x78, sgbd: 'IHKA_G05' }] }), false);
assert.strictEqual(isEligibleIhka({ status: 'identified', units: [{ address: 0x12, sgbd: 'DME00' }] }), false);

(async () => {
    const eligibleProfile = {
        status: 'identified',
        units: [{ address: 0x78, sgbd: 'IHKA_G05', sgbdIndex: '0F2830' }]
    };

    // Scenario A: Direct StartRoutine (31 01) in default session + Result (31 03) + StopRoutine (31 02)
    const callsA = [];
    class MockDiagDirect {
        constructor() { this.p = null; this.available = true; }
        async init() { this.p = {}; }
        async physical(target, sid, data, timeout, accept, opts) {
            callsA.push([target, sid, data, timeout, accept, opts]);
            if (sid === 0x31 && data[0] === 0x01) return [0x71, 0x01, 0xA1, 0x22, 0x17, 0x01, data[4]];
            if (sid === 0x31 && data[0] === 0x03) return [0x71, 0x03, 0xA1, 0x22, 0x17, 0x01, 0x23];
            if (sid === 0x31 && data[0] === 0x02) return [0x71, 0x02, 0xA1, 0x22, 0x17];
            if (sid === 0x3E && data[0] === 0x00) return [0x7E, 0x00];
            return null;
        }
    }
    const actA = new IhkaActuator({}, { info() {}, warn() {} }, MockDiagDirect);
    await actA.init();
    const resStart = await actA.setPosition(eligibleProfile, 35);
    assert.strictEqual(resStart.status, 'accepted');
    assert.strictEqual(actA.overrideActive, true);
    assert.strictEqual(actA.lastRequestedPosition, 35);
    assert.strictEqual(callsA[0][0], 0x78);
    assert.strictEqual(callsA[0][1], 0x31);
    assert.deepStrictEqual(callsA[0][2], [0x01, 0xA1, 0x22, 0x17, 0x23]);
    assert.strictEqual(callsA[0][5].maxRetries, 0);
    assert(Number.isFinite(resStart.receivedAt), 'StartRoutine must expose response receive timestamp');
    assert.strictEqual(actA.auditLog[0].receivedAt, resStart.receivedAt);
    assert.strictEqual(actA.auditLog[0].rxHex, '71 01 A1 22 17 01 23');

    const resRead = await actA.requestResult(eligibleProfile);
    assert.strictEqual(resRead.status, 'accepted');
    assert.deepStrictEqual(resRead.routineStatusRecord, [0x01, 0x23]);
    assert.strictEqual(actA.lastResultRecord.hex, '01 23');

    const resTp = await actA.sendTesterPresent(eligibleProfile);
    assert.strictEqual(resTp.status, 'accepted');
    assert.strictEqual(actA.keepAliveCount, 1);
    assert.strictEqual(actA.keepAliveLastOk, true);

    const resStop = await actA.stopRoutine(eligibleProfile);
    assert.strictEqual(resStop.status, 'accepted');
    assert.strictEqual(actA.overrideActive, false);
    assert.strictEqual(actA.lastRequestedPosition, null);
    assert.strictEqual(actA.auditLog.length, 3); // START, RESULT, STOP (healthy KA not spamming log)

    // Scenario B: Extended Diagnostic Session escalation (7F 31 7E -> 10 03 -> 50 03 -> 31 01 -> 71 01)
    // and automatic 10 01 DefaultSession restore on StopRoutine + NRC 0x13 fallback to 3-byte 31 02 A1 22
    const callsB = [];
    let sessionState = SESSION.DEFAULT;
    class MockDiagSession {
        constructor() { this.p = null; this.available = true; }
        async init() { this.p = {}; }
        async physical(target, sid, data, timeout, accept, opts) {
            callsB.push({ target, sid, data, maxRetries: opts && opts.maxRetries });
            if (sid === 0x10) {
                sessionState = data[0];
                return [0x50, data[0], 0x00, 0x32, 0x01, 0xF4];
            }
            if (sid === 0x31 && data[0] === 0x01) {
                if (sessionState !== SESSION.EXTENDED) return [0x7F, 0x31, 0x7E];
                return [0x71, 0x01, 0xA1, 0x22, 0x17];
            }
            if (sid === 0x31 && data[0] === 0x02) {
                if (data.length === 4) return [0x7F, 0x31, 0x13]; // ECU wants 3-byte stop
                return [0x71, 0x02, 0xA1, 0x22];
            }
            return null;
        }
    }
    const actB = new IhkaActuator({}, { info() {}, warn() {} }, MockDiagSession);
    await actB.init();
    const resExt = await actB.setPosition(eligibleProfile, 70);
    assert.strictEqual(resExt.status, 'accepted');
    assert.strictEqual(resExt.sessionEscalated, true);
    assert.strictEqual(actB.sessionMode, 'extended');
    assert.deepStrictEqual(callsB.map((c) => [c.sid, c.data]), [
        [0x31, [0x01, 0xA1, 0x22, 0x17, 0x46]],
        [0x10, [0x03]],
        [0x31, [0x01, 0xA1, 0x22, 0x17, 0x46]]
    ]);
    assert(callsB.every((c) => c.maxRetries === 0), 'Every service frame must disable blind retries');

    const resStopB = await actB.stopRoutine(eligibleProfile);
    assert.strictEqual(resStopB.status, 'accepted');
    assert.strictEqual(resStopB.sessionRestored, true);
    assert.strictEqual(actB.sessionMode, 'default');
    assert.deepStrictEqual(callsB.slice(3).map((c) => [c.sid, c.data]), [
        [0x31, [0x02, 0xA1, 0x22, 0x17]],
        [0x31, [0x02, 0xA1, 0x22]],
        [0x10, [0x01]]
    ]);

    // Scenario C: Non-session NRC (0x22 conditionsNotCorrect) must NOT retry or escalate session
    const callsC = [];
    class MockDiagReject {
        constructor() { this.p = null; this.available = true; }
        async init() { this.p = {}; }
        async physical(target, sid, data) {
            callsC.push([sid, data]);
            return [0x7F, 0x31, 0x22];
        }
    }
    const actC = new IhkaActuator({}, { info() {}, warn() {} }, MockDiagReject);
    await actC.init();
    const resRej = await actC.setPosition(eligibleProfile, 0);
    assert.strictEqual(resRej.status, 'rejected');
    assert.strictEqual(resRej.nrc, 0x22);
    assert.strictEqual(callsC.length, 1);

    // Scenario D: a missing positive reply is surfaced as a timestamped timeout,
    // without changing the transport into a permanent lockout state.
    class MockDiagTimeout {
        constructor() { this.p = null; this.available = true; }
        async init() { this.p = {}; }
        async physical() { return null; }
    }
    const actD = new IhkaActuator({}, { info() {}, warn() {} }, MockDiagTimeout);
    await actD.init();
    const resTimeout = await actD.setPosition(eligibleProfile, 22);
    assert.strictEqual(resTimeout.status, 'timeout');
    assert(Number.isFinite(resTimeout.receivedAt));
    assert.strictEqual(actD.auditLog[0].rxHex, 'TIMEOUT');
    assert.strictEqual(actD.auditLog[0].receivedAt, resTimeout.receivedAt);

    // Scenario E: Coalescing rotary debounce (1200 ms) vs immediate 0 ms buttons
    const { ROTARY_DEBOUNCE_MS, TOUCH_DEBOUNCE_MS, createCommandScheduler } = require('../ihka_actuator');
    assert.strictEqual(ROTARY_DEBOUNCE_MS, 1200);
    assert.strictEqual(TOUCH_DEBOUNCE_MS, 500);

    // Deterministic fake clock for timer tests
    let fakeNow = 0;
    let nextTimerId = 1;
    const timers = new Map();
    const fakeSetTimer = (fn, ms) => {
        const id = nextTimerId++;
        timers.set(id, { at: fakeNow + ms, fn: fn });
        return id;
    };
    const fakeClearTimer = (id) => { timers.delete(id); };
    const advanceMs = async (ms) => {
        const target = fakeNow + ms;
        while (true) {
            let earliestId = null;
            let earliestAt = Infinity;
            timers.forEach((entry, id) => {
                if (entry.at <= target && entry.at < earliestAt) {
                    earliestAt = entry.at;
                    earliestId = id;
                }
            });
            if (earliestId === null) break;
            const entry = timers.get(earliestId);
            timers.delete(earliestId);
            fakeNow = entry.at;
            entry.fn();
            await Promise.resolve();
            await Promise.resolve();
            await Promise.resolve();
        }
        fakeNow = target;
    };

    const executed = [];
    let releaseDeferred = null;
    const sched = createCommandScheduler({
        setTimer: fakeSetTimer,
        clearTimer: fakeClearTimer,
        execute: (cmd) => {
            executed.push({ at: fakeNow, cmd: cmd });
            if (cmd.hold) {
                return new Promise((resolve) => { releaseDeferred = resolve; });
            }
            return Promise.resolve();
        }
    });

    // E1: Continuous rotary turning (even with 700-900 ms gaps!) sends ZERO intermediate frames
    sched.scheduleRotary({ type: 'temperature', temperatureC: 22.0 });
    await advanceMs(700);
    assert.strictEqual(executed.length, 0, 'Must not send at 700 ms while rotary keeps turning');
    sched.scheduleRotary({ type: 'temperature', temperatureC: 22.5 });
    await advanceMs(900);
    assert.strictEqual(executed.length, 0, 'Must not send at 900 ms while rotary keeps turning');
    sched.scheduleRotary({ type: 'temperature', temperatureC: 23.0 });
    await advanceMs(1199);
    assert.strictEqual(executed.length, 0, 'Must not send before full 1200 ms rotary delay elapses');
    await advanceMs(1);
    assert.strictEqual(executed.length, 1, 'Must send single coalesced command at 1200 ms');
    assert.strictEqual(executed[0].cmd.temperatureC, 23.0);

    // E2: Immediate buttons (MAX A/C, MAX HEAT, SYNC, REAR CLIMA OFF) execute at 0 ms & cancel rotary timer
    sched.scheduleRotary({ type: 'temperature', temperatureC: 24.5 });
    await advanceMs(400);
    assert.strictEqual(sched.hasPendingTimer(), true);
    await sched.sendImmediate({ type: 'temperature', temperatureC: 16.0, source: 'MAX A/C' });
    assert.strictEqual(sched.hasPendingTimer(), false, 'Immediate button must cancel pending rotary timer');
    assert.strictEqual(executed.length, 2);
    assert.strictEqual(executed[1].at, fakeNow, 'MAX A/C must execute with 0 ms delay');
    assert.strictEqual(executed[1].cmd.temperatureC, 16.0);
    await advanceMs(2000);
    assert.strictEqual(executed.length, 2, 'Cancelled rotary command must never fire later');

    // E3: Explicit knob confirm (flushDelayed) sends immediately once, second call is a no-op
    sched.scheduleRotary({ type: 'temperature', temperatureC: 25.0 });
    await advanceMs(250);
    assert.strictEqual(sched.flushDelayed(), true);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(executed.length, 3);
    assert.strictEqual(executed[2].cmd.temperatureC, 25.0);
    assert.strictEqual(sched.flushDelayed(), false, 'Second flush must not duplicate-send');

    // E4: Rotary turning while an earlier UDS request is still in-flight must NOT be dropped or fire early
    const pHold = sched.sendImmediate({ type: 'temperature', temperatureC: 28.0, hold: true });
    assert.strictEqual(sched.isBusy(), true);
    assert.strictEqual(executed.length, 4);
    sched.scheduleRotary({ type: 'temperature', temperatureC: 26.5 });
    await advanceMs(300);
    // In-flight UDS finishes while user is still inside the 1200 ms rotary debounce window
    releaseDeferred();
    await pHold;
    assert.strictEqual(sched.isBusy(), false);
    assert.strictEqual(executed.length, 4, 'Completing in-flight UDS must NOT prematurely flush active rotary timer');
    await advanceMs(500);
    sched.scheduleRotary({ type: 'temperature', temperatureC: 26.0 });
    await advanceMs(1199);
    assert.strictEqual(executed.length, 4);
    await advanceMs(1);
    assert.strictEqual(executed.length, 5);
    assert.strictEqual(executed[4].cmd.temperatureC, 26.0);

    // E5: Immediate button pressed while UDS is in-flight queues and fires at 0 ms right after completion
    const pHold2 = sched.sendImmediate({ type: 'temperature', temperatureC: 22.0, hold: true });
    sched.sendImmediate({ type: 'sync' });
    assert.strictEqual(executed.length, 6);
    releaseDeferred();
    await pHold2;
    await Promise.resolve();
    await Promise.resolve();
    assert.strictEqual(executed.length, 7);
    assert.strictEqual(executed[6].cmd.type, 'sync');

    actA.dispose();
    actB.dispose();
    actC.dispose();
    actD.dispose();
    console.log('IHKA actuator tests: OK');
})().catch((error) => { console.error(error); process.exitCode = 1; });
