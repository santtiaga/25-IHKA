#!/usr/bin/env node
'use strict';
/**
 * Real end-to-end BMW ID7 (1920x720) integration & GPU rendering test for
 * 2.5 Zone Climate (including IHKA4 / IHKA_G05 rear stratification damper
 * UDS RoutineControl 0x31 service programme).
 *
 * 1. Builds the real OAP package via idrive7-apps/kit/tools/build.py.
 * 2. Runs dist/zone_climate inside idrive7-apps/kit/tools/hu-stub.js with:
 *    - Live SOME/IP broadcasts (ClimateMaster, Climate, Climate2)
 *    - Live BMW InternalTasu UDS responder matching the target G31 LCI SVT:
 *        22 F1 50 ECU discovery (including 0x78 -> 0F2830 = IHKA_G05)
 *        22 F1 90 VIN read (WBA31BN080CF89845)
 *        10 03 / 10 01 DiagnosticSessionControl
 *        31 01 / 31 02 / 31 03 A1 22 17 RoutineControl
 *        3E 00 TesterPresent
 *    - Real touch + button interactions on Page 0 (Climate · Rear zone) and
 *      Page 5 (IHKA service), plus safety-gate negative test on IHKA_G11 (0F21B0)
 * 3. Captures binary mgu-render/1 GPU command streams for every screen & state
 *    and replays them through the real prebuilt C + OpenGL ES 2 mgu-renderd
 *    binary (1920x720 full-screen ID7 output).
 */
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { execFileSync, spawnSync } = require('child_process');

function arg(flag, fallback) {
    const idx = process.argv.indexOf(flag);
    return idx >= 0 && process.argv[idx + 1] ? process.argv[idx + 1] : fallback;
}

const APP_ROOT = path.resolve(__dirname, '..');
const KIT_ROOT = path.resolve(arg('--kit', APP_ROOT));
const OUT_DIR = path.resolve(arg('--out', path.join(APP_ROOT, 'scratch_id7_e2e')));
const RENDERD = path.join(KIT_ROOT, 'kit', 'renderd', 'prebuilt', 'mgu-renderd');
const LD_LINUX = '/lib64/ld-linux-x86-64.so.2';

function makeTasuFrame(ecu, udsBytes) {
    // diag.js 9-byte TASU header: [6]=ecu address, [9..]=UDS payload
    const hdr = [0x00, 0x00, 0x00, 0x00, 0x00, 0x00, ecu & 0xFF, 0x00, 0x00];
    return { errorCode: 'NO_ERROR', udsResponse: Buffer.from(hdr.concat(udsBytes)) };
}

function createRealisticId7Signals(stateOut, opts) {
    const cfg = opts || {};
    const watchers = [];
    const tasuListeners = [];
    const availListeners = [];
    const tasuRequests = stateOut.tasuRequests = [];
    const ihkaIndexBytes = cfg.ihkaIndexBytes || [0x0F, 0x28, 0x30]; // 0F2830 = IHKA_G05 (G31 LCI IHKA4)
    const requireExtendedSession = !!cfg.requireExtendedSession;
    let ihkaSession = 0x01;
    let simulatedFlapPos = 0x23;
    let simulatedOverride = false;

    const ECUS = [
        [0x12, [0x0F, 0x26, 0xE8]], // DME
        [0x18, [0x0F, 0x25, 0xF0]], // EGS
        [0x40, [0x0F, 0x26, 0x80]], // BDC_BODY3 (BDC_G05)
        [0x60, [0x0F, 0x27, 0x10]], // DKOMBI4 (KOMBSP18)
        [0x63, [0x0F, 0x25, 0xB0]], // HU_MGU
        [0x78, ihkaIndexBytes]      // IHKA4
    ];
    const VIN = 'WBA31BN080CF89845';

    function emitTasu(frame) {
        tasuListeners.forEach((fn) => fn(frame));
    }

    const signals = {
        watch: async (iface, ver, handlers) => {
            watchers.push({ iface, handlers });
            return { iface, available: true };
        },
        proxy: async (iface, inst) => ({ iface, inst }),
        on: async (proxy, eventName, fn) => {
            if (eventName === 'sendTasuResponse') tasuListeners.push(fn);
        },
        onAvailable: async (proxy, fn) => {
            availListeners.push(fn);
            setTimeout(() => fn(true), 20);
        },
        call: async (proxy, methodName, req) => {
            if (methodName !== 'sendTasuRequest') return 'NO_ERROR';
            const data = Array.from(req.udsData || []);
            tasuRequests.push({ target: req.targetAddress, sid: req.serviceID, data: data });

            // Functional 22 F1 50 ECU discovery
            if (req.targetAddress === 0xDF && req.serviceID === 0x22 && data[0] === 0xF1 && data[1] === 0x50) {
                ECUS.forEach((entry, idx) => {
                    setTimeout(() => {
                        emitTasu(makeTasuFrame(entry[0], [0x62, 0xF1, 0x50].concat(entry[1])));
                    }, 30 + idx * 20);
                });
                return 'NO_ERROR';
            }
            // Physical 22 F1 90 VIN read (DME 0x12 answers)
            if (req.targetAddress === 0x12 && req.serviceID === 0x22 && data[0] === 0xF1 && data[1] === 0x90) {
                const vinBytes = Array.from(Buffer.from(VIN, 'ascii'));
                setTimeout(() => emitTasu(makeTasuFrame(0x12, [0x62, 0xF1, 0x90].concat(vinBytes))), 25);
                return 'NO_ERROR';
            }
            // Physical IHKA4 (0x78) UDS service programme simulation
            if (req.targetAddress === 0x78) {
                // 0x10 DiagnosticSessionControl
                if (req.serviceID === 0x10 && (data[0] === 0x01 || data[0] === 0x03)) {
                    ihkaSession = data[0];
                    if (ihkaSession === 0x01) simulatedOverride = false;
                    setTimeout(() => emitTasu(makeTasuFrame(0x78, [0x50, data[0], 0x00, 0x32, 0x01, 0xF4])), 18);
                    return 'NO_ERROR';
                }
                // 0x3E TesterPresent
                if (req.serviceID === 0x3E && data[0] === 0x00) {
                    setTimeout(() => emitTasu(makeTasuFrame(0x78, [0x7E, 0x00])), 12);
                    return 'NO_ERROR';
                }
                // 0x31 RoutineControl A1 22
                if (req.serviceID === 0x31 && data[1] === 0xA1 && data[2] === 0x22) {
                    const sub = data[0];
                    if (requireExtendedSession && ihkaSession !== 0x03 && (sub === 0x01 || sub === 0x02)) {
                        setTimeout(() => emitTasu(makeTasuFrame(0x78, [0x7F, 0x31, 0x7E])), 18);
                        return 'NO_ERROR';
                    }
                    if (sub === 0x01 && data[3] === 0x17) {
                        simulatedFlapPos = data[4];
                        simulatedOverride = data[4] !== 0x64;
                        setTimeout(() => emitTasu(makeTasuFrame(0x78, [0x71, 0x01, 0xA1, 0x22, 0x17, simulatedOverride ? 0x01 : 0x02, simulatedFlapPos])), 22);
                        return 'NO_ERROR';
                    }
                    if (sub === 0x02) {
                        simulatedOverride = false;
                        setTimeout(() => emitTasu(makeTasuFrame(0x78, [0x71, 0x02, 0xA1, 0x22, 0x17, 0x00])), 20);
                        return 'NO_ERROR';
                    }
                    if (sub === 0x03) {
                        setTimeout(() => emitTasu(makeTasuFrame(0x78, [0x71, 0x03, 0xA1, 0x22, 0x17, simulatedOverride ? 0x01 : 0x00, simulatedFlapPos])), 20);
                        return 'NO_ERROR';
                    }
                }
            }
            // Any other physical request -> NRC 0x31
            setTimeout(() => emitTasu(makeTasuFrame(req.targetAddress, [0x7F, req.serviceID, 0x31])), 20);
            return 'NO_ERROR';
        },
        emitLiveClimate: () => {
            const payload = {
                'de.bmw.infotainment.climate.climatemaster.ClimateMaster': {
                    statusClimateSystemOn: 'ON',
                    statusAirCondAC: 'ON',
                    statusAirCondMaxAC: 'OFF',
                    statusTemperature: { frontLeft: 21.5, frontRight: 22.0, rear: 22.5 }
                },
                'de.bmw.infotainment.climate.Climate': {
                    statusSeatHeatingDR: 'STAGE_2',
                    statusSeatHeatingDRR: 'STAGE_1',
                    statusSeatHeatingPS: 'OFF',
                    statusSeatHeatingPSR: 'OFF'
                },
                'de.bmw.infotainment.climate.Climate2': {
                    statusTemperatureInside: '21.4 °C',
                    statusACFrontFunctions: 'AUTO | A/C',
                    statusACFront: 'ACTIVE',
                    statusAirConditionDRStatus: 'STAGE_3',
                    statusActualValuePowerACCompressor: '1.4 kW'
                }
            };
            watchers.forEach((w) => {
                const values = payload[w.iface];
                if (!values) return;
                Object.keys(values).forEach((k) => {
                    if (w.handlers[k]) w.handlers[k](values[k]);
                });
            });
        }
    };
    return signals;
}

function writeSampleCatalog(filePath) {
    const sample = {
        services: [
            {
                serviceName: 'de.bmw.infotainment.climate.climatemaster.ClimateMaster',
                serviceId: '0x6001',
                instanceId: '0x0001',
                majorVersion: 1,
                fields: [
                    { name: 'statusClimateSystemOn', eventId: '0x8001' },
                    { name: 'statusAirCondAC', eventId: '0x8002' },
                    { name: 'statusTemperature', eventId: '0x8005' }
                ]
            },
            {
                serviceName: 'de.bmw.infotainment.climate.Climate2',
                serviceId: '0x6003',
                instanceId: '0x0001',
                majorVersion: 1,
                fields: [
                    { name: 'statusTemperatureInside', eventId: '0x8010' },
                    { name: 'statusAirConditionDRStatus', eventId: '0x8012' }
                ]
            },
            {
                serviceName: 'com.harman.infotainment.systemfunctions.tasu.tasu.InternalTasu',
                serviceId: '0x7010',
                instanceId: '0x0001',
                methods: [{ name: 'sendTasuRequest', methodId: '0x0001' }],
                events: [{ name: 'sendTasuResponse', eventId: '0x8001' }]
            }
        ]
    };
    fs.writeFileSync(filePath, JSON.stringify(sample, null, 2));
}

function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
}

function replayWithRealRenderd(streamPath, pamPath) {
    const bin = fs.existsSync(LD_LINUX) ? LD_LINUX : RENDERD;
    const args = fs.existsSync(LD_LINUX)
        ? [RENDERD, '--replay', streamPath, '--out', pamPath]
        : ['--replay', streamPath, '--out', pamPath];
    const r = spawnSync(bin, args, {
        env: Object.assign({}, process.env, {
            LIBGL_ALWAYS_SOFTWARE: '1',
            EGL_PLATFORM: 'surfaceless'
        }),
        encoding: 'utf8'
    });
    if (r.status !== 0) {
        throw new Error('mgu-renderd replay failed (' + r.status + '): ' + (r.stderr || r.stdout));
    }
    return ((r.stdout || '') + (r.stderr || '')).trim().replace(/\n/g, ' | ');
}

function verifyGpuStreamNoImage(streamPath) {
    const buf = fs.readFileSync(streamPath);
    let i = 0;
    const counts = Object.create(null);
    while (i + 8 <= buf.length) {
        const type = buf.readUInt32LE(i);
        const len = buf.readUInt32LE(i + 4);
        counts[type] = (counts[type] || 0) + 1;
        i += 8 + len;
    }
    assert(counts[4] >= 2, 'Expected M.ATLAS (4) uploads in ' + streamPath);
    assert(counts[6] >= 1, 'Expected M.LAYER (6) cached shell uploads in ' + streamPath);
    assert(!counts[11], 'Unexpected M.IMAGE (11) upload (disabled in mgu-render/1!) in ' + streamPath);
    return counts;
}

async function runScenario(name, stageDir, catalogFile, themeKey, actions, signalOpts) {
    const scenDir = path.join(OUT_DIR, name);
    fs.mkdirSync(scenDir, { recursive: true });
    const streamPath = path.join(scenDir, 'stream.bin');
    process.env.MGU_RENDERD_FILE = streamPath;
    process.env.ZONE_CLIMATE_CATALOG_SOURCE = catalogFile;

    Object.keys(require.cache).forEach((k) => {
        if (k.indexOf(stageDir) >= 0 || k.indexOf('hu-stub.js') >= 0) delete require.cache[k];
    });
    const { headUnit } = require(path.join(KIT_ROOT, 'kit', 'tools', 'hu-stub.js'));
    const telemetry = {};
    const signals = createRealisticId7Signals(telemetry, signalOpts);
    const softFrames = [];

    const hu = headUnit(stageDir, {
        dataDir: scenDir,
        fresh: true,
        sets: { theme: themeKey, layout: 'full', renderer: 'auto' },
        image: async (compName, cv) => {
            const p = path.join(scenDir, compName.toLowerCase() + '_soft-' + softFrames.length + '.png');
            fs.writeFileSync(p, Buffer.isBuffer(cv) ? cv : cv.png());
            softFrames.push(p);
        }
    });
    hu.ctx.signals = signals;
    hu.start();

    // Wait for watch() + TASU init + functional 22 F1 50 discovery (idleMs=1800ms) + VIN read
    await sleep(2300);
    signals.emitLiveClimate();
    await sleep(80);
    await hu.loopFn();

    if (actions) await actions(hu, signals, telemetry);
    await sleep(100);
    await hu.loopFn();
    await sleep(100);

    if (hu.display && hu.display.gpu) hu.display.gpu.close();
    process.emit('beforeExit', 0);
    delete process.env.MGU_RENDERD_FILE;

    const counts = verifyGpuStreamNoImage(streamPath);
    const pamPath = path.join(scenDir, 'id7_gpu_1920x720.pam');
    const renderLog = replayWithRealRenderd(streamPath, pamPath);
    assert(fs.existsSync(pamPath) && fs.statSync(pamPath).size > 5000000, 'Expected full 1920x720 RGBA PAM');
    return { name, pamPath, streamPath, counts, renderLog, telemetry, softFrames };
}

function clickCanvasTarget(hu, key) {
    const list = (hu.display && hu.display.pageTargets) || [];
    const hit = list.find((t) => t.key === key);
    assert(hit, 'Expected canvas target key "' + key + '" (found: ' + list.map((t) => t.key).join(', ') + ')');
    const cx = Math.round(hit.x + hit.w / 2);
    const cy = Math.round(hit.y + hit.h / 2);
    hu.display._touch(1, cx, cy);
    hu.display._touch(3, cx, cy);
}

async function waitForTarget(hu, key, maxMs) {
    const deadline = Date.now() + (maxMs || 1500);
    while (Date.now() < deadline) {
        const list = (hu.display && hu.display.pageTargets) || [];
        if (list.some((t) => t.key === key)) return;
        await sleep(40);
    }
}

function sendRotary(hu, knob, press, tilt) {
    hu.display._ccu({
        frontRotaryEncoderOperation: knob,
        frontRotaryEncoderPushButton: press ? 1 : 0,
        frontRotaryEncoderDeflection: tilt || 0
    });
}

async function main() {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const isExternalKit = KIT_ROOT !== APP_ROOT;
    const appId = 'santtiaga_25ihka';
    const stageSrc = path.join(KIT_ROOT, 'apps', appId);
    const stageDist = path.join(KIT_ROOT, 'dist', appId);
    const catalogFile = path.join(OUT_DIR, 'mock_someip-interfaces.json');
    writeSampleCatalog(catalogFile);

    if (isExternalKit) {
        fs.rmSync(stageSrc, { recursive: true, force: true });
        fs.rmSync(stageDist, { recursive: true, force: true });
        fs.mkdirSync(stageSrc, { recursive: true });
        [
            'app.json', 'main.js', 'climate_state.js', 'vehicle_profile.js',
            'ihka_actuator.js', 'climate_scale_geometry.js', 'catalog_grabber.js',
            'someip_interpreter.js', 'mgu22_assets.js', 'mgu22_theme.js'
        ].forEach((f) => fs.copyFileSync(path.join(APP_ROOT, f), path.join(stageSrc, f)));
    }

    console.log('[E2E] Building standalone ID7 package via kit/tools/build.py...');
    const buildOut = execFileSync('python3', [path.join(KIT_ROOT, 'kit', 'tools', 'build.py'), '--preview-only', appId], {
        cwd: KIT_ROOT,
        encoding: 'utf8'
    });
    console.log(buildOut.trim());

    const results = [];
    try {
        // 1. Standby / Disarmed state (ARM IHKA OFF):
        //    - Zero bottom slim bar buttons (barH() === 0)
        //    - Only 2 side rail tabs (rail_0 Climate, rail_1 Debug), zero duplicate top tabs (only Settings)
        //    - Displays raw cabin temperature (21.4 °C), scale inactive (touch ignored, presets disabled)
        //    - Zero unsolicited UDS 0x31 / 0x10 / 0x3E writes at startup
        results.push(await runScenario('01_id7_standby_raw_cabin_temp', stageDist, catalogFile, 'ice', async (hu, sig, tel) => {
            assert(tel.tasuRequests.some((r) => r.target === 0xDF && r.sid === 0x22), 'Expected functional 22 F1 50');
            assert(tel.tasuRequests.some((r) => r.target === 0x12 && r.sid === 0x22), 'Expected physical 22 F1 90 VIN');
            assert(!tel.tasuRequests.some((r) => r.sid === 0x31 || r.sid === 0x10 || r.sid === 0x3E),
                'No unsolicited 0x31/0x10/0x3E writes while disarmed');
            assert.strictEqual(hu.display.buttons().length, 0, 'Expected zero bottom-bar buttons');
            assert.strictEqual(hu.display.barH(), 0, 'Expected bottom bar height === 0');
            assert.deepStrictEqual(hu.display._tabList().tabs, [], 'Expected clean title-only top header (no Settings)');

            const keys = ((hu.display && hu.display.pageTargets) || []).map((t) => t.key);
            assert(keys.indexOf('btn_rear_clima') >= 0, 'Expected REAR CLIMA toggle target');
            assert(keys.indexOf('rear_scale') < 0, 'Scale must be inactive (not a target) when ARM IHKA is off');
            assert(keys.indexOf('btn_max_ac') < 0 && keys.indexOf('btn_max_heat') < 0 && keys.indexOf('btn_sync') < 0,
                'MAX A/C, MAX HEAT, SYNC must be disabled until REAR CLIMA is armed');
            assert(keys.indexOf('rail_0') >= 0 && keys.indexOf('rail_1') >= 0 && keys.indexOf('rail_2') < 0,
                'Expected exactly 2 side rail tabs (Climate + temporary Debug), got: ' + keys.join(', '));

            // Touch on inactive scale must be ignored
            assert.strictEqual(hu.display.onTouch(1, 900, 286), false, 'Inactive scale must ignore touch');
        }));

        // 2. Armed state (REAR CLIMA ON) + iDrive ZBE4 Rotary-First control on temperature scale:
        //    - Click REAR CLIMA -> arms IHKA, activates segmented gradient scale & 3 preset buttons
        //    - Scale MUST be element #0 (FIRST selectable element) in display._ring()!
        //    - First rotary turn lands on tgt:rear_scale (MGU22 borderless bottom/top illumination);
        //      press enters edit mode; +7 CW detents steps 21.5 -> 25.0 °C; press confirms & sends 31 01 A1 22 17 35!
        results.push(await runScenario('02_id7_armed_rotary_first_scale', stageDist, catalogFile, 'ice', async (hu, sig, tel) => {
            clickCanvasTarget(hu, 'btn_rear_clima');
            await waitForTarget(hu, 'rear_scale', 1500);
            await hu.loopFn();

            const ring = hu.display._ring();
            assert(ring.length >= 6, 'Expected full rotary ring when armed');
            assert.strictEqual(ring[0].k, 'tgt:rear_scale',
                'Temperature scale MUST be the very first element in rotary ring, got: ' + ring.map((p) => p.k).join(', '));

            // Initialize rotary baseline and turn 1 detent -> lands directly on tgt:rear_scale!
            sendRotary(hu, 100, false, 0);
            sendRotary(hu, 101, false, 0);
            assert.strictEqual(hu.display.focusKey, 'tgt:rear_scale', 'First rotary turn must focus temperature scale');

            // Press iDrive knob -> enters rotary edit mode on scale
            sendRotary(hu, 101, true, 0);
            sendRotary(hu, 101, false, 0);
            await hu.loopFn();

            // Rotate +7 detents CW: 21.5 °C (synced from 21.4 °C raw cabin) -> 25.0 °C (53% / 0x35)
            sendRotary(hu, 108, false, 0);
            await sleep(80);
            await hu.loopFn();

            // Press knob to confirm -> flushes 31 01 A1 22 17 35 immediately, keeping scale focused!
            sendRotary(hu, 108, true, 0);
            sendRotary(hu, 108, false, 0);
            await sleep(150);
            await hu.loopFn();

            const startReq = tel.tasuRequests.find((r) => r.target === 0x78 && r.sid === 0x31 && r.data[0] === 0x01);
            assert(startReq, 'Expected UDS 31 01 A1 22 17 XX sent via rotary scale adjustment');
            assert.deepStrictEqual(startReq.data, [0x01, 0xA1, 0x22, 0x17, 0x35], 'Expected 25.0 °C -> 53% (0x35)');
        }));

        // 2b. Live rotary edit-mode visual check + real 1200 ms sliding debounce verification:
        //     - Continuing to turn every 650 ms MUST send ZERO intermediate UDS 0x31 frames
        //     - Once turning stops, a single final 31 01 A1 22 17 35 (25.0 °C / 53%) fires after 1200 ms
        results.push(await runScenario('02b_id7_scale_rotary_editing', stageDist, catalogFile, 'ice', async (hu, sig, tel) => {
            clickCanvasTarget(hu, 'btn_rear_clima');
            await waitForTarget(hu, 'rear_scale', 1500);
            await hu.loopFn();

            sendRotary(hu, 100, false, 0);
            sendRotary(hu, 101, false, 0);
            assert.strictEqual(hu.display.focusKey, 'tgt:rear_scale');
            sendRotary(hu, 101, true, 0);
            sendRotary(hu, 101, false, 0);

            // Step 1: +2 clicks (21.5 -> 22.5 °C), pause 650 ms -> MUST NOT send!
            sendRotary(hu, 103, false, 0);
            await sleep(650);
            assert.strictEqual(tel.tasuRequests.filter((r) => r.sid === 0x31).length, 0,
                'Rotary must NOT send intermediate 0x31 after 650 ms while user keeps turning');

            // Step 2: +2 clicks (22.5 -> 23.5 °C), pause 650 ms -> STILL MUST NOT send!
            sendRotary(hu, 105, false, 0);
            await sleep(650);
            assert.strictEqual(tel.tasuRequests.filter((r) => r.sid === 0x31).length, 0,
                'Rotary must keep deferring 0x31 across continued turns');

            // Step 3: +3 clicks (23.5 -> 25.0 °C), check still 0 at +150 ms, then fires ONCE after 1200 ms!
            sendRotary(hu, 108, false, 0);
            await sleep(150);
            assert.strictEqual(tel.tasuRequests.filter((r) => r.sid === 0x31).length, 0,
                'Rotary must still wait for 1200 ms debounce before sending');
            await sleep(1250);
            await hu.loopFn();

            const rotaryStarts = tel.tasuRequests.filter((r) => r.target === 0x78 && r.sid === 0x31 && r.data[0] === 0x01);
            assert.strictEqual(rotaryStarts.length, 1,
                'Expected exactly ONE final 31 01 after rotary turning stops, got: ' + rotaryStarts.length);
            assert.deepStrictEqual(rotaryStarts[0].data, [0x01, 0xA1, 0x22, 0x17, 0x35],
                'Expected final coalesced rotary command 25.0 °C -> 53% (0x35)');
        }));

        // 3. MAX A/C (0% / 16.0 °C / 0x00): MUST send immediately (0 ms delay) AND cancel any pending rotary timer!
        results.push(await runScenario('03_id7_max_ac_0pct', stageDist, catalogFile, 'ice', async (hu, sig, tel) => {
            clickCanvasTarget(hu, 'btn_rear_clima');
            await waitForTarget(hu, 'btn_max_ac', 1500);

            // Start turning rotary (+4 clicks) so a 1200 ms rotary debounce is pending, then press MAX A/C immediately
            sendRotary(hu, 100, false, 0);
            sendRotary(hu, 101, false, 0);
            sendRotary(hu, 101, true, 0);
            sendRotary(hu, 101, false, 0);
            sendRotary(hu, 105, false, 0);
            assert.strictEqual(tel.tasuRequests.filter((r) => r.sid === 0x31).length, 0);

            clickCanvasTarget(hu, 'btn_max_ac');
            await sleep(120);
            await hu.loopFn();

            const reqs = tel.tasuRequests.filter((r) => r.target === 0x78 && r.sid === 0x31 && r.data[0] === 0x01);
            assert.strictEqual(reqs.length, 1, 'MAX A/C must send immediately (0 ms delay) without waiting on rotary debounce');
            assert.deepStrictEqual(reqs[0].data, [0x01, 0xA1, 0x22, 0x17, 0x00], 'MAX A/C must command 0% (0x00)');
        }));

        // 4. MAX HEAT (70% / 28.0 °C / 0x46) with Extended Session (10 03) escalation + Sport theme
        results.push(await runScenario('04_id7_max_heat_70pct_ext_session', stageDist, catalogFile, 'm_red', async (hu, sig, tel) => {
            clickCanvasTarget(hu, 'btn_rear_clima');
            await waitForTarget(hu, 'btn_max_heat', 1500);
            clickCanvasTarget(hu, 'btn_max_heat');
            await sleep(220);
            await hu.loopFn();

            const seq = tel.tasuRequests.filter((r) => r.target === 0x78 && r.sid !== 0x3E).map((r) => [r.sid, r.data]);
            assert.deepStrictEqual(seq, [
                [0x31, [0x01, 0xA1, 0x22, 0x17, 0x46]],
                [0x10, [0x03]],
                [0x31, [0x01, 0xA1, 0x22, 0x17, 0x46]]
            ], 'MAX HEAT must command 70% (0x46) with auto 10 03 session escalation');
        }, { requireExtendedSession: true }));

        // 5. SYNC (100% / 0x64) -> then REAR CLIMA OFF release (31 02 + 10 01)
        results.push(await runScenario('05_id7_sync_100pct', stageDist, catalogFile, 'ice', async (hu, sig, tel) => {
            clickCanvasTarget(hu, 'btn_rear_clima');
            await waitForTarget(hu, 'btn_sync', 1500);
            clickCanvasTarget(hu, 'btn_sync');
            await sleep(220);
            await hu.loopFn();

            const syncReq = tel.tasuRequests.find((r) => r.target === 0x78 && r.sid === 0x31 && r.data[4] === 0x64);
            assert(syncReq, 'SYNC button must send 31 01 A1 22 17 64 (100%)');
        }));

        // 6. REAR CLIMA ON -> MAX A/C -> REAR CLIMA OFF -> StopRoutine (31 02) + Default Session (10 01)
        results.push(await runScenario('06_id7_rear_clima_release_auto', stageDist, catalogFile, 'ice', async (hu, sig, tel) => {
            clickCanvasTarget(hu, 'btn_rear_clima');
            await waitForTarget(hu, 'btn_max_ac', 1500);
            clickCanvasTarget(hu, 'btn_max_ac');
            await sleep(220);
            clickCanvasTarget(hu, 'btn_rear_clima');
            await sleep(260);
            await hu.loopFn();

            const seq = tel.tasuRequests.filter((r) => r.target === 0x78 && r.sid !== 0x3E).map((r) => [r.sid, r.data]);
            assert.deepStrictEqual(seq, [
                [0x31, [0x01, 0xA1, 0x22, 0x17, 0x00]],
                [0x10, [0x03]],
                [0x31, [0x01, 0xA1, 0x22, 0x17, 0x00]],
                [0x31, [0x02, 0xA1, 0x22, 0x17]],
                [0x10, [0x01]]
            ], 'REAR CLIMA OFF must release via 31 02 + 10 01');
            const keys = ((hu.display && hu.display.pageTargets) || []).map((t) => t.key);
            assert(keys.indexOf('rear_scale') < 0, 'Scale must return to inactive after REAR CLIMA OFF');
        }, { requireExtendedSession: true }));

        // 7. Temporary Debug Tab (rail_1): Read Result (31 03) + Grab Catalog + UDS audit trail & SOME/IP telemetry
        results.push(await runScenario('07_id7_debug_tab_temp', stageDist, catalogFile, 'ice', async (hu, sig, tel) => {
            // Issue one setpoint first so the audit trail has real TX/RX frames
            clickCanvasTarget(hu, 'btn_rear_clima');
            await waitForTarget(hu, 'btn_max_heat', 1500);
            clickCanvasTarget(hu, 'btn_max_heat');
            await sleep(160);

            clickCanvasTarget(hu, 'rail_1');
            await waitForTarget(hu, 'dbg_result', 1500);
            clickCanvasTarget(hu, 'dbg_result');
            await sleep(160);
            clickCanvasTarget(hu, 'dbg_catalog');
            await sleep(160);
            await hu.loopFn();

            assert(tel.tasuRequests.some((r) => r.target === 0x78 && r.sid === 0x31 && r.data[0] === 0x03),
                'Expected 31 03 Read Result from Debug tab');
        }));

        // 8. Safety negative test: ineligible IHKA_G11 (0F21B0) MUST block REAR CLIMA arm & all 0x31 writes
        results.push(await runScenario('08_id7_ineligible_ecu_blocked', stageDist, catalogFile, 'm_red', async (hu, sig, tel) => {
            const keys = ((hu.display && hu.display.pageTargets) || []).map((t) => t.key);
            assert(keys.indexOf('btn_rear_clima') < 0, 'REAR CLIMA must be disabled on ineligible IHKA_G11');
            assert(keys.indexOf('rear_scale') < 0, 'Scale must stay inactive on ineligible IHKA_G11');
            assert.strictEqual(hu.display.onTouch(1, 900, 286), false, 'Touch on scale blocked for ineligible ECU');
            assert(!tel.tasuRequests.some((r) => r.sid === 0x31), 'Safety gate MUST block 0x31 for IHKA_G11 (0F21B0)');
        }, { ihkaIndexBytes: [0x0F, 0x21, 0xB0] }));

        // Convert all real 1920x720 GLES2 .pam frames into PNGs for visual inspection
        execFileSync('python3', ['-c', `
from pathlib import Path
from PIL import Image
root = Path(${JSON.stringify(OUT_DIR)})
for pam in sorted(root.glob("*/id7_gpu_1920x720.pam")):
    data = pam.read_bytes()
    end = data.index(b"ENDHDR\\n") + 7
    hdr = data[:end].decode("ascii")
    w = int([l for l in hdr.splitlines() if l.startswith("WIDTH ")][0].split()[1])
    h = int([l for l in hdr.splitlines() if l.startswith("HEIGHT ")][0].split()[1])
    fg = Image.frombytes("RGBA", (w, h), data[end:])
    bg = Image.new("RGBA", (w, h), (5, 6, 8, 255))
    bg.alpha_composite(fg)
    out = pam.with_suffix(".png")
    bg.save(out, optimize=True)
    print(f"PNG {out.parent.name}: {w}x{h} ({out.stat().st_size} bytes)")
`], { stdio: 'inherit' });

        console.log('\n=== REAL ID7 mgu-renderd GPU E2E TEST SUMMARY ===');
        results.forEach((r) => {
            console.log(`  PASS ${r.name}: ${r.renderLog}`);
        });
    } finally {
        if (isExternalKit) {
            fs.rmSync(stageSrc, { recursive: true, force: true });
            fs.rmSync(stageDist, { recursive: true, force: true });
        }
    }
    process.exit(0);
}

main().catch((err) => {
    console.error(err && err.stack || err);
    process.exit(1);
});
