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

async function main() {
    fs.mkdirSync(OUT_DIR, { recursive: true });
    const isExternalKit = KIT_ROOT !== APP_ROOT;
    const stageSrc = path.join(KIT_ROOT, 'apps', 'zone_climate');
    const stageDist = path.join(KIT_ROOT, 'dist', 'zone_climate');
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
    const buildOut = execFileSync('python3', [path.join(KIT_ROOT, 'kit', 'tools', 'build.py'), '--preview-only', 'zone_climate'], {
        cwd: KIT_ROOT,
        encoding: 'utf8'
    });
    console.log(buildOut.trim());

    const results = [];
    try {
        // 1. Boot ready on Page 0 (Climate · Rear zone, ID8 Personal) with real G31 LCI ECUs:
        //    zero unsolicited 0x31 writes at startup, live control buttons active, and NO duplicate top page tabs!
        results.push(await runScenario('01_id7_climate_personal_live_ready', stageDist, catalogFile, 'ice', async (hu, sig, tel) => {
            assert(tel.tasuRequests.some((r) => r.target === 0xDF && r.sid === 0x22), 'Expected functional 22 F1 50');
            assert(tel.tasuRequests.some((r) => r.target === 0x12 && r.sid === 0x22), 'Expected physical 22 F1 90 VIN');
            assert(!tel.tasuRequests.some((r) => r.sid === 0x31 || r.sid === 0x10 || r.sid === 0x3E),
                'No unsolicited 0x31/0x10/0x3E writes before user action');
            const keys = ((hu.display && hu.display.pageTargets) || []).map((t) => t.key);
            assert(keys.indexOf('rear_p70') >= 0 && keys.indexOf('rear_stop') >= 0 && keys.indexOf('rail_5') >= 0,
                'Expected live damper controls + side rail targets on Page 0 (found: ' + keys.join(', ') + ')');
            const topTabs = hu.display._tabList().tabs;
            assert.deepStrictEqual(topTabs, ['Settings'],
                'Expected no duplicate top page tabs (only Settings in header), got: ' + JSON.stringify(topTabs));
        }));

        // 2. Direct live drag on Page 0 45° rear stratification scale (NO Arm click required!) -> 25.0 °C -> 31 01 A1 22 17 35
        results.push(await runScenario('01b_id7_climate_damper_active', stageDist, catalogFile, 'ice', async (hu, sig, tel) => {
            // MGU22.LAYOUT.rearTrack: left=360, right=1064, y=228 -> 25.0 °C = 75%
            const x25 = Math.round(360 + (1064 - 360) * 0.75);
            assert(hu.display.onTouch(1, x25, 228) === true, 'Expected Page 0 rear scale touch down');
            assert(hu.display.onTouch(2, x25, 228) === true, 'Expected Page 0 rear scale touch move');
            assert(hu.display.onTouch(3, x25, 228) === true, 'Expected Page 0 rear scale touch up');
            await sleep(650);
            const startReq = tel.tasuRequests.find((r) => r.target === 0x78 && r.sid === 0x31 && r.data[0] === 0x01);
            assert(startReq, 'Expected UDS 31 01 A1 22 17 XX sent to IHKA4 0x78 directly from Page 0');
            assert.deepStrictEqual(startReq.data, [0x01, 0xA1, 0x22, 0x17, 0x35], 'Expected 25.0 °C -> 53% (0x35)');
        }));

        // 3. Page 2 (System) via side rail click (rail_2) — resolved IHKA_G05 [0F2830], BDC_G05, HU_MGU, VIN WBA31BN080CF89845
        results.push(await runScenario('04_id7_system_identified', stageDist, catalogFile, 'ice', async (hu) => {
            clickCanvasTarget(hu, 'rail_2');
            await sleep(80);
        }));

        // 4. Page 5 (IHKA service) via side rail click (rail_5) — direct 70% Warm preset + Extended Session 10 03 + 31 03 Read Result
        results.push(await runScenario('06_id7_ihka_service_live_flow', stageDist, catalogFile, 'ice', async (hu, sig, tel) => {
            clickCanvasTarget(hu, 'rail_5');
            await waitForTarget(hu, 'svc_p70', 1500);
            // Trigger 70% Warm preset (28.0 °C -> 0x46): NRC 7E -> auto 10 03 -> re-sends 31 01 -> 71 01!
            clickCanvasTarget(hu, 'svc_p70');
            await waitForTarget(hu, 'ihka_result', 2000);
            // Query routine results via Read Result (31 03)
            clickCanvasTarget(hu, 'ihka_result');
            await sleep(220);
            await hu.loopFn();

            const seq = tel.tasuRequests.filter((r) => r.target === 0x78 && r.sid !== 0x3E).map((r) => [r.sid, r.data]);
            assert.deepStrictEqual(seq, [
                [0x31, [0x01, 0xA1, 0x22, 0x17, 0x46]],
                [0x10, [0x03]],
                [0x31, [0x01, 0xA1, 0x22, 0x17, 0x46]],
                [0x31, [0x03, 0xA1, 0x22, 0x17]]
            ], 'Expected exact 31 01 -> 7E -> 10 03 -> 31 01 -> 31 03 service sequence');
        }, { requireExtendedSession: true }));

        // 5. Page 5 (IHKA service) — direct 35% Mid -> Stop / Auto (31 02) release + Default Session (10 01) restore
        results.push(await runScenario('06b_id7_ihka_service_released_auto', stageDist, catalogFile, 'ice', async (hu, sig, tel) => {
            clickCanvasTarget(hu, 'rail_5');
            await waitForTarget(hu, 'svc_p35', 1500);
            clickCanvasTarget(hu, 'svc_p35');
            await waitForTarget(hu, 'ihka_stop', 2000);
            await hu.handlers.BTN_IHKA_STOP({});
            await sleep(220);
            await hu.loopFn();

            const seq = tel.tasuRequests.filter((r) => r.target === 0x78 && r.sid !== 0x3E).map((r) => [r.sid, r.data]);
            assert.deepStrictEqual(seq, [
                [0x31, [0x01, 0xA1, 0x22, 0x17, 0x23]],
                [0x10, [0x03]],
                [0x31, [0x01, 0xA1, 0x22, 0x17, 0x23]],
                [0x31, [0x02, 0xA1, 0x22, 0x17]],
                [0x10, [0x01]]
            ], 'Expected exact StopRoutine 31 02 + DefaultSession 10 01 hand-back');
        }, { requireExtendedSession: true }));

        // 6. Safety negative test: ineligible IHKA_G11 (0F21B0) MUST still block 0x31 writes
        results.push(await runScenario('06c_id7_ihka_ineligible_blocked', stageDist, catalogFile, 'm_red', async (hu, sig, tel) => {
            for (let k = 0; k < 5; k++) await hu.handlers.BTN_PAGE({});
            // Drag MGU22.LAYOUT.ihkaTrack (left=324, right=1140, y=250 -> 25.0 °C)
            const x25 = Math.round(324 + (1140 - 324) * 0.75);
            assert(hu.display.onTouch(1, x25, 250) === true, 'Expected touch down on IHKA slider');
            assert(hu.display.onTouch(3, x25, 250) === true, 'Expected touch up on IHKA slider');
            await sleep(650);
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
