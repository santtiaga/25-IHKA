'use strict';

/**
 * 2.5 Zone Climate
 *
 * BMW ID7 (1920x720, mgu-render/1) single-tab rear climate controller with
 * authentic BMW MGU22 (iDrive 8) visual resources and a temporary pre-release
 * Debug tab for vehicle / SOME/IP / UDS diagnostics.
 *
 * Startup performs strictly read-only UDS ECU discovery (22 F1 50 -> SGBD
 * index resolution including 78 0F2830 -> IHKA_G05) and VIN reads (22 F1 90).
 * No UDS 0x31 damper writes occur until the user activates REAR CLIMA (ARM IHKA).
 * Rear stratification damper actuation uses IHKA4 (0x78) UDS RoutineControl 0x31
 * (RID A122 / selector 0x17: 31 01 Start 0..70% or 0x64 SYNC/100%, 31 02 Stop/Auto,
 * 31 03 RequestResults, 10 03/01 session escalation/restore, 3E 00 keep-alive).
 *
 * Strict Node.js 8 syntax.
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const { withAlpha } = require('./kit/canvas');
const { ClimateState, parseCabinTemperatureC } = require('./climate_state');
const { ReadOnlyDiag } = require('./kit/readonly-diag');
const { Diag } = require('./kit/diag');
const {
    ECU_IHKA,
    IHKA4_HARDWARE,
    IhkaActuator,
    isEligibleIhka,
    temperatureToPosition,
    positionToTemperatureC,
    isSyncReferencePosition,
    formatHexBytes,
    nrcLabel,
    ROTARY_DEBOUNCE_MS,
    TOUCH_DEBOUNCE_MS,
    createCommandScheduler
} = require('./ihka_actuator');
const { ECU } = require('./kit/ecus');
const { identifyVehicle, createInitialProfile } = require('./vehicle_profile');
const { grabCatalog, DEFAULT_SOURCE } = require('./catalog_grabber');
const { temperatureTickPolygons } = require('./climate_scale_geometry');
const MGU22 = require('./mgu22_theme');

const W = MGU22.LAYOUT.W;
const H = MGU22.LAYOUT.H;
const TEMP_MIN = 16;
const TEMP_MAX = 28;
const TEMP_STEP = 0.5;
const TEMP_POSITIONS = Math.round((TEMP_MAX - TEMP_MIN) / TEMP_STEP) + 1; // 25 segments

const PAGES = ['Climate', 'Debug'];
const PAGE_ITEMS = [
    { label: 'Climate', shortLabel: 'Climate', icon: 'rear_seat' },
    { label: 'Debug', shortLabel: 'Debug', icon: 'wrench' }
];
const SIGNALS = {
    master: 'de.bmw.infotainment.climate.climatemaster.ClimateMaster',
    climate: 'de.bmw.infotainment.climate.Climate',
    climate2: 'de.bmw.infotainment.climate.Climate2'
};
const SIGNAL_LABELS = {
    master: 'ClimateMaster',
    climate: 'Climate',
    climate2: 'Climate2'
};

mgu.run({
    async start(ctx) {
        const { ui, log, signals } = ctx;
        const appVersion = (ctx.spec && ctx.spec.version) || '0.3.4';
        const state = new ClimateState();
        let page = 0;

        const signalStates = { master: 'waiting', climate: 'waiting', climate2: 'waiting' };
        const signalErrors = Object.create(null);
        let catalogResult = null;
        let catalogBusy = false;
        let catalogAnalysis = null;
        let vehicleProfile = createInitialProfile();
        let vehicleScanStarted = false;

        const ihkaActuator = new IhkaActuator(signals, log, Diag);
        let ihkaTransportStatus = 'initializing';
        let ihkaKeepAliveTouched = false;
        let ihkaArmed = false;                  // REAR CLIMA (ARM IHKA takeover)
        let ihkaBusy = false;
        let ihkaLastResult = 'Discovering IHKA4 (0x78) via 22 F1 50…';
        let ihkaOrdinaryPositionSent = false;   // Reference 0/35/70% command dispatched (ACK not required)
        let ihkaCommandSentThisArm = false;     // Whether any 31 01 write happened in current armed session
        let ihkaSyncSelected = false;           // True when SYNC (100% / 0x64) is the active selection
        let ihkaLastTargetPercent = null;       // Last requested damper target (0..70 or 100)
        let ihkaTemperatureC = 22.0;
        let ihkaTouching = false;
        let scaleRotaryEditing = false;
        const commandScheduler = createCommandScheduler({
            rotaryDelayMs: ROTARY_DEBOUNCE_MS,
            touchDelayMs: TOUCH_DEBOUNCE_MS,
            execute: (cmd) => executeScheduledCommand(cmd)
        });

        const watch = (key, iface, handlers) => {
            if (!signals || typeof signals.watch !== 'function') {
                signalStates[key] = 'error';
                signalErrors[key] = 'SOME/IP signal API unavailable';
                return;
            }
            const wrapped = Object.create(null);
            Object.keys(handlers).forEach((field) => {
                wrapped[field] = (value) => {
                    signalStates[key] = 'live';
                    handlers[field](value);
                };
            });
            Promise.resolve(signals.watch(iface, '1', wrapped, log)).then((sub) => {
                if (sub && sub.error) {
                    signalStates[key] = 'error';
                    signalErrors[key] = sub.error;
                    log.warn('climate signals ' + iface + ': ' + sub.error);
                } else if (signalStates[key] !== 'live') {
                    signalStates[key] = sub && sub.available ? 'available' : 'waiting';
                }
            }).catch((error) => {
                signalStates[key] = 'error';
                signalErrors[key] = String(error && error.message || error);
                log.warn('climate signals ' + iface + ': ' + signalErrors[key]);
            });
        };

        watch('master', SIGNALS.master, {
            statusClimateSystemOn: (v) => state.update('climateSystem', v),
            statusAirCondAC: (v) => state.update('airConditioning', v),
            statusAirCondMaxAC: (v) => state.update('maxAirConditioning', v),
            statusTemperature: (v) => state.update('zoneTemperatureSetpoints', v)
        });
        watch('climate', SIGNALS.climate, {
            statusSeatHeatingDR: (v) => state.update('seatHeatingDriver', v),
            statusSeatHeatingDRR: (v) => state.update('seatHeatingDriverRear', v),
            statusSeatHeatingPS: (v) => state.update('seatHeatingPassenger', v),
            statusSeatHeatingPSR: (v) => state.update('seatHeatingPassengerRear', v)
        });
        watch('climate2', SIGNALS.climate2, {
            statusTemperatureInside: (v) => state.update('cabinTemperature', v),
            statusACFrontFunctions: (v) => state.update('acFrontFunctions', v),
            statusACFront: (v) => state.update('acFront', v),
            statusAirConditionDRStatus: (v) => state.update('blower', v),
            statusActualValuePowerACCompressor: (v) => state.update('compressorPower', v)
        });

        function currentTheme() {
            const settingKey = ctx.settings && typeof ctx.settings.get === 'function'
                ? ctx.settings.get('theme') : 'mgu22_personal';
            return MGU22.resolveTheme(settingKey, ctx.theme ? ctx.theme() : null);
        }

        function currentFocusKey() {
            return typeof ctx.focusKey === 'function' ? ctx.focusKey() : null;
        }

        function setFocusTarget(key) {
            if (typeof ctx.focusTarget === 'function') ctx.focusTarget(key);
        }

        function entryByKey(key) {
            const list = state.entries();
            for (let i = 0; i < list.length; i++) {
                if (list[i].key === key) return list[i];
            }
            return null;
        }

        function cabinTemperatureC() {
            return parseCabinTemperatureC(state.rawValue('cabinTemperature'));
        }

        function cabinTemperatureDisplay() {
            const num = cabinTemperatureC();
            if (num !== null) return num.toFixed(1) + ' °C';
            const entry = entryByKey('cabinTemperature');
            if (entry && entry.value && entry.value !== '—') {
                const s = String(entry.value).trim();
                return s.length > 14 ? s.slice(0, 12) + '…' : s;
            }
            return '--.- °C';
        }

        function snapTempC(tempC) {
            const clamped = Math.max(TEMP_MIN, Math.min(TEMP_MAX, tempC));
            return Math.round(clamped / TEMP_STEP) * TEMP_STEP;
        }

        function ihkaUnit() {
            return (vehicleProfile.units || []).find((item) => Number(item.address) === ECU_IHKA) || null;
        }

        function formatUnitSgbd(unit) {
            if (!unit) return 'not discovered';
            if (unit.sgbd && unit.sgbdIndex && unit.sgbd !== unit.sgbdIndex) {
                return unit.sgbd + ' [' + unit.sgbdIndex + ']';
            }
            return unit.sgbd || unit.sgbdIndex || 'unknown';
        }

        function formatTimeMs(ts) {
            if (!ts) return '';
            const d = new Date(ts);
            const pad = (n, w) => String(n).padStart(w || 2, '0');
            return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) + '.' + pad(d.getMilliseconds(), 3);
        }

        function drawClimateMain(cv, t) {
            MGU22.drawMgu22Shell(cv, t, 'Rear climate', 'rear_seat', { showFooter: false });
            const unit = ihkaUnit();
            const eligible = isEligibleIhka(vehicleProfile);
            const scaleActive = ihkaArmed && eligible;
            const rawCabinNum = cabinTemperatureC();

            // Subtle ambient top wash directly on PanelBasic glass (no nested box-in-box border)
            MGU22.drawSprite(cv, 'surfaces', 'card_glow_top', 596, 106, 640, 64,
                withAlpha(scaleActive ? t.stageB5 : MGU22.SEMANTIC.drawerE1, scaleActive ? 0.18 : 0.08));

            // Temperature hero block (native MGU22 Global_FontSize_ClimateTemp hierarchy)
            // Single clean label "Temperature" in Sentence case; displays raw cabin temperature
            // when REAR CLIMA (ARM IHKA) is inactive, or scale setpoint when active.
            const rt = MGU22.LAYOUT.rearTrack;
            cv.text('Temperature', rt.left, 146, 19, MGU22.SEMANTIC.climateSmall, { font: 'label' });

            const tempNumText = scaleActive
                ? ihkaTemperatureC.toFixed(1)
                : (rawCabinNum !== null ? rawCabinNum.toFixed(1) : '--.-');
            const numSize = 64;
            const numColor = scaleActive ? t.text : withAlpha(t.text, 0.84);
            const numW = cv.text(tempNumText, rt.left, 214, numSize, numColor, { font: 'bold' });
            cv.text('°C', rt.left + (numW || 136) + 10, 214, 30,
                withAlpha(t.text, scaleActive ? 0.78 : 0.56), { font: 'label' });

            // Segmented 45-degree parallelogram temperature scale (ID8_2_Content_Climate_Slider_Grid)
            // - NO "-" / "+" caps, NO lower bar, NO centered readout under scale
            // - Cold -> Neutral -> Hot gradient painted directly on the 25 upper segments
            // - FIRST selectable element in iDrive rotary focus ring when REAR CLIMA is active
            const left = rt.left, right = rt.right, y = rt.y;
            const totalWidth = right - left;

            cv.roundRect(rt.boxX, rt.boxY, rt.boxW, rt.boxH, 8,
                withAlpha(MGU22.SEMANTIC.sliderGrid, scaleActive ? 0.58 : 0.34));
            // Tapered native MGU22 specular top hairline (fx_buttonbarslider top highlight)
            cv.rampRect(rt.boxX + 16, rt.boxY, rt.boxW - 32, 1.5, 0.75, [
                withAlpha(MGU22.SEMANTIC.drawerE2, 0),
                withAlpha(MGU22.SEMANTIC.drawerE2, scaleActive ? 0.28 : 0.11),
                withAlpha(MGU22.SEMANTIC.drawerE2, 0)
            ]);

            // Pointer position: setpoint when armed, current raw cabin temperature when inactive
            let displayFraction = 0.5;
            let selectedIndex = -1;
            if (scaleActive) {
                selectedIndex = Math.round((ihkaTemperatureC - TEMP_MIN) / TEMP_STEP);
                displayFraction = selectedIndex / (TEMP_POSITIONS - 1);
            } else if (rawCabinNum !== null) {
                const clampedCabin = Math.max(TEMP_MIN, Math.min(TEMP_MAX, rawCabinNum));
                displayFraction = (clampedCabin - TEMP_MIN) / (TEMP_MAX - TEMP_MIN);
                selectedIndex = Math.round(displayFraction * (TEMP_POSITIONS - 1));
            }

            const markerX = left + totalWidth * displayFraction;
            const segHeight = 14;
            const markerTop = y - 18;
            const markerBottom = y - 5;

            // Active rotary edit-mode feathered BMW MGU22 spotlight tracking the pointer (zero hard rings or box borders)
            if (scaleActive && scaleRotaryEditing) {
                const liveSeg = MGU22.segmentGradientColor(displayFraction, true, true);
                const thermalHalo = [liveSeg[0], liveSeg[1], liveSeg[2], 255];
                // Real decoded MGU22 feathered downward light cone (card_glow_top 160x16 -> 320x32 uniform 2x)
                const coneW = 320, coneH = 32;
                const coneX = Math.max(rt.boxX + 4, Math.min(rt.boxX + rt.boxW - coneW - 4, Math.round(markerX - coneW / 2)));
                MGU22.drawSprite(cv, 'surfaces', 'card_glow_top', coneX, rt.boxY + 1, coneW, coneH, withAlpha(t.cursorA1, 0.44));
                MGU22.drawSprite(cv, 'surfaces', 'card_glow_top', coneX, rt.boxY + 1, coneW, coneH, withAlpha(thermalHalo, 0.26));
                // Smooth tapered thermal sheen directly beneath the active segment (zero hard edges)
                const sheenW = 144;
                const sx0 = Math.max(left, markerX - sheenW / 2);
                const sx1 = Math.min(right, markerX + sheenW / 2);
                if (sx1 > sx0 + 8) {
                    cv.rampRect(sx0, y + segHeight + 2, sx1 - sx0, 6, 3, [
                        withAlpha(t.cursorA1, 0),
                        withAlpha(t.cursorA1, 0.42),
                        withAlpha(t.cursorA0, 0.78),
                        withAlpha(t.cursorA1, 0.42),
                        withAlpha(t.cursorA1, 0)
                    ]);
                }
            }

            const marks = temperatureTickPolygons({
                left: left,
                right: right,
                top: y,
                count: TEMP_POSITIONS,
                gap: 2,
                height: segHeight,
                skew: segHeight
            });
            for (let idx = 0; idx < marks.length; idx++) {
                const frac = idx / (TEMP_POSITIONS - 1);
                const segColor = MGU22.segmentGradientColor(frac, scaleActive, scaleActive && idx === selectedIndex);
                cv.quad(marks[idx], segColor);
            }
            cv.fillRect(left, y + segHeight + 1, totalWidth, 1, withAlpha('#060a10', 0.72));

            // Analytic anti-aliased OEM vector pointer (solid convex quad, zero jagged stair-stepping)
            const pointerColor = scaleActive
                ? (scaleRotaryEditing ? '#ffffff' : t.cursorA0)
                : withAlpha(MGU22.SEMANTIC.climateFrame4, 0.74);
            cv.quad([
                [markerX - 13, markerTop],
                [markerX + 13, markerTop],
                [markerX + 1.2, markerBottom],
                [markerX - 1.2, markerBottom]
            ], pointerColor);

            // Minimal scale range endpoints only (no centered text under scale)
            cv.text('16 °C', left, rt.boxY + rt.boxH - 11, 14,
                scaleActive ? withAlpha(t.cold, 0.92) : withAlpha(MGU22.SEMANTIC.inactive, 0.62), { font: 'bold' });
            cv.text('28 °C', right, rt.boxY + rt.boxH - 11, 14,
                scaleActive ? withAlpha(t.hot, 0.92) : withAlpha(MGU22.SEMANTIC.inactive, 0.62), { align: 'right', font: 'bold' });

            // Register temperature scale as FIRST selectable element in iDrive rotary ring when active
            if (scaleActive && cv && typeof cv.target === 'function') {
                cv.target(rt.boxX, rt.boxY, rt.boxW, rt.boxH, toggleScaleRotaryEdit, 'rear_scale', 8, {
                    first: true,
                    focusStyle: 'mgu22_glow',
                    focusColors: { a0: t.cursorA0, a1: t.cursorA1, a2: t.cursorA2, edge: t.edgeE2 },
                    anchorFrac: displayFraction,
                    anchorPad: left - rt.boxX,
                    onStep: stepIhkaTemperatureRotary,
                    onExit: exitScaleRotaryEdit,
                    isEditing: () => scaleRotaryEditing
                });
            }

            // Native MGU22 LT_StripLine_Regular hairline above the 4 climate buttons
            cv.fillRect(left, 356, totalWidth, 1, withAlpha(MGU22.SEMANTIC.drawerE1, 0.42));

            // 4 Native MGU22 Chrome Trapezoid Buttons (243x87 = exact OEM climatecontrol_button_selected.png size)
            // Single clean label per button (no damper percentages, no duplicated text-icons)
            const tileScale = 1.5;
            const tileW = Math.round(162 * tileScale); // 243
            const tileGap = 40;
            const tileY = 382;                         // y = 382..469
            const p = MGU22.LAYOUT.panel;
            const tileStartX = p.x + Math.round((p.w - (4 * tileW + 3 * tileGap)) / 2); // 370

            const presetsDisabled = !scaleActive;
            const maxAcActive = scaleActive && !ihkaSyncSelected && ihkaLastTargetPercent === 0;
            const maxHeatActive = scaleActive && !ihkaSyncSelected && ihkaLastTargetPercent === 70;
            const syncActive = scaleActive && ihkaSyncSelected;
            const rearClimaDisabled = !ihkaArmed && !eligible;

            MGU22.drawClimateChromeTile(cv, t, tileStartX, tileY,
                null, 'MAX A/C', '',
                maxAcActive, t.cold, {
                    scale: tileScale,
                    disabled: presetsDisabled,
                    key: 'btn_max_ac',
                    onClick: () => commandPresetPosition(0)
                });

            MGU22.drawClimateChromeTile(cv, t, tileStartX + (tileW + tileGap), tileY,
                null, 'MAX HEAT', '',
                maxHeatActive, t.hot, {
                    scale: tileScale,
                    disabled: presetsDisabled,
                    key: 'btn_max_heat',
                    onClick: () => commandPresetPosition(70)
                });

            MGU22.drawClimateChromeTile(cv, t, tileStartX + 2 * (tileW + tileGap), tileY,
                null, 'SYNC', '',
                syncActive, t.textFocused, {
                    scale: tileScale,
                    disabled: presetsDisabled,
                    key: 'btn_sync',
                    onClick: () => sendIhkaSync()
                });

            MGU22.drawClimateChromeTile(cv, t, tileStartX + 3 * (tileW + tileGap), tileY,
                'rear_seat', 'REAR CLIMA', '',
                ihkaArmed, t.cursorA1, {
                    scale: tileScale,
                    disabled: rearClimaDisabled,
                    key: 'btn_rear_clima',
                    onClick: toggleRearClimaArm,
                    targetOpts: !scaleActive ? { first: true } : null
                });

            // Quiet safety notice ONLY if an incompatible IHKA ECU is detected (zero footer clutter otherwise)
            if (unit && !eligible) {
                cv.text('Incompatible IHKA ECU at 0x78 · see Debug', p.x + Math.round(p.w / 2), 494, 14,
                    t.warn, { align: 'center' });
            }
        }

        function drawDebugTab(cv, t) {
            MGU22.drawMgu22Shell(cv, t, 'Debug · Pre-release diagnostics', 'wrench');
            const unit = ihkaUnit();
            const eligible = isEligibleIhka(vehicleProfile);
            const snap = ihkaActuator.getSnapshot();

            // Top-Left Card: Vehicle, ECU inventory & IHKA4 service state (x=284..904, y=118..276)
            MGU22.drawDrawerCard(cv, t, 284, 118, 620, 158, { alpha: 0.74 });
            MGU22.drawSectionLabel(cv, t, 304, 138, 'Vehicle & IHKA4 (0x78) · Temporary debug');
            MGU22.drawStatusPill(cv, t, 304, 148, 266,
                eligible ? 'IHKA4 · 0x78 ELIGIBLE' : unit ? 'IHKA · 0x78 INELIGIBLE' : 'SCANNING ECUS…',
                eligible ? 'available' : unit ? 'warning' : 'waiting', 'vehicle_status');
            cv.text('VIN: ' + (vehicleProfile.vin || 'not read'), 582, 168, 15,
                vehicleProfile.vin ? t.text : t.dim, { font: vehicleProfile.vin ? 'bold' : 'label' });

            cv.text('SGBD: ' + formatUnitSgbd(unit) + '  ·  HWEL ' + IHKA4_HARDWARE.hwel.slice(0, 8) +
                '  ·  PN ' + IHKA4_HARDWARE.partNumbers.join('/'),
                304, 198, 13, eligible ? t.text : t.warn);

            const units = vehicleProfile.units || [];
            const fmtUnit = (u) => '0x' + Number(u.address).toString(16).toUpperCase().padStart(2, '0') + ' ' +
                (u.sgbd || u.sgbdIndex || ECU[u.address] || 'ECU');
            const ecuLine = units.length ? units.slice(0, 6).map(fmtUnit).join(' · ') : 'No ECUs discovered yet';
            cv.text('ECUs (' + units.length + '): ' + (ecuLine.length > 76 ? ecuLine.slice(0, 73) + '…' : ecuLine),
                304, 222, 12, units.length ? t.textFocused : t.dim);

            const armedStr = ihkaArmed ? 'ON' : 'OFF';
            const ovrStr = ihkaSyncSelected ? 'SYNC(100%)' : (snap.overrideActive ? (snap.lastRequestedPosition + '%') : 'AUTO');
            cv.text('ARM: ' + armedStr + ' · State: ' + ovrStr + ' · Sess: ' + snap.sessionMode +
                ' · KA: ' + (snap.keepAliveEnabled ? ('ON(' + snap.keepAliveCount + ')') : 'OFF'),
                304, 244, 13, ihkaArmed ? t.textFocused : t.dim);
            cv.text('TASU: ' + ihkaTransportStatus + ' · Ref sent: ' + (ihkaOrdinaryPositionSent ? 'YES' : 'NO') +
                ' · Build ' + appVersion,
                304, 264, 12, t.dim);

            // Top-Right Card: Live SOME/IP telemetry (x=920..1548, y=118..276)
            MGU22.drawDrawerCard(cv, t, 920, 118, 628, 158, { alpha: 0.74 });
            MGU22.drawSectionLabel(cv, t, 940, 138, 'SOME/IP signals (read-only)');
            const sigSummary = Object.keys(SIGNALS).map((k) =>
                SIGNAL_LABELS[k] + ': ' + String(signalStates[k] || 'waiting').toUpperCase()
            ).join('  ·  ');
            cv.text(sigSummary, 940, 158, 13,
                signalStates.master === 'live' || signalStates.climate2 === 'live' ? t.ok : t.dim, { font: 'bold' });

            const rawCabin = entryByKey('cabinTemperature');
            const parsedCabin = cabinTemperatureC();
            const rawSetpoints = entryByKey('zoneTemperatureSetpoints');
            const rawAc = entryByKey('airConditioning');
            const rawMaxAc = entryByKey('maxAirConditioning');
            const rawSys = entryByKey('climateSystem');
            const rawBlower = entryByKey('blower');
            const rawComp = entryByKey('compressorPower');
            const rawFront = entryByKey('acFront');
            const rawSeatDR = entryByKey('seatHeatingDriver');
            const rawSeatDRR = entryByKey('seatHeatingDriverRear');
            const rawSeatPS = entryByKey('seatHeatingPassenger');
            const rawSeatPSR = entryByKey('seatHeatingPassengerRear');

            const valOrDash = (e) => (e && e.value ? String(e.value) : '—');
            const debugRows = [
                ['Cabin temp (raw)', valOrDash(rawCabin) + (parsedCabin !== null ? ('  ->  ' + parsedCabin.toFixed(1) + ' °C') : '')],
                ['Zone setpoints', valOrDash(rawSetpoints)],
                ['Sys / A/C / MAX', valOrDash(rawSys) + ' / ' + valOrDash(rawAc) + ' / ' + valOrDash(rawMaxAc)],
                ['Blower / Comp / Frt', valOrDash(rawBlower) + ' / ' + valOrDash(rawComp) + ' / ' + valOrDash(rawFront)],
                ['Seats DR/DRR/PS/PSR', valOrDash(rawSeatDR) + '/' + valOrDash(rawSeatDRR) + '/' + valOrDash(rawSeatPS) + '/' + valOrDash(rawSeatPSR)]
            ];
            for (let i = 0; i < debugRows.length; i++) {
                const ry = 180 + i * 20;
                const valText = debugRows[i][1].length > 44 ? debugRows[i][1].slice(0, 41) + '…' : debugRows[i][1];
                cv.text(debugRows[i][0], 940, ry, 13, t.dim);
                cv.text(valText, 1110, ry, 13, t.text);
            }

            // Bottom Card: UDS Audit Trail + 31 03 Result + Catalog + Debug Actions (x=284..1548, y=286..446)
            MGU22.drawDrawerCard(cv, t, 284, 286, 1264, 160, { alpha: 0.78 });
            MGU22.drawSectionLabel(cv, t, 304, 306, 'UDS audit log (0x78 A122/17) & Catalog grabber');

            const liveMsg = ihkaBusy ? 'Sending UDS command…' : ihkaLastResult;
            cv.text(liveMsg.length > 76 ? liveMsg.slice(0, 73) + '…' : liveMsg,
                304, 328, 15, ihkaBusy ? t.warn : t.accent2, { font: 'bold' });

            const logs = snap.auditLog || [];
            if (!logs.length) {
                cv.text('Audit: no UDS 0x31 / 0x10 frames sent yet (read-only startup).', 304, 354, 13, t.dim);
                cv.text('Signal chain: B58 -> BDC_BODY3 (0x40) -> IK_CAN -> IHKA4 (0x78) -> LIN #15', 304, 376, 13, t.dim);
            } else {
                const showCount = Math.min(3, logs.length);
                for (let i = 0; i < showCount; i++) {
                    const recItem = logs[i];
                    const ts = formatTimeMs(recItem.receivedAt || recItem.at);
                    const rowStr = '[' + ts + '] ' + recItem.op + ': TX ' + recItem.txHex +
                        ' -> RX ' + recItem.rxHex + ' (' + recItem.status + ', ' + recItem.elapsedMs + 'ms)';
                    cv.text(rowStr.length > 86 ? rowStr.slice(0, 83) + '…' : rowStr,
                        304, 352 + i * 20, 12,
                        i === 0 && recItem.rxHex && recItem.rxHex !== 'TIMEOUT' ? t.textFocused : t.text);
                }
            }

            // 31 03 last result & Catalog summary line at bottom of debug card
            const resRec = snap.lastResultRecord ? ('31 03 rec: ' + snap.lastResultRecord.hex) : '31 03 rec: none';
            const catText = catalogBusy
                ? 'Catalog: grabbing…'
                : catalogResult && catalogResult.error
                    ? ('Catalog ERR: ' + catalogResult.error.slice(0, 32))
                    : catalogResult
                        ? ('Catalog OK: ' + catalogResult.bytes + ' B · ' +
                            (catalogAnalysis ? (catalogAnalysis.recordCount + ' recs') : (catalogResult.rootEntries + ' roots')) +
                            ' · ' + catalogResult.sha256.slice(0, 10))
                        : 'Catalog: not captured';
            const summaryLine = resRec + '   |   ' + catText;
            cv.text(summaryLine.length > 86 ? summaryLine.slice(0, 83) + '…' : summaryLine,
                304, 434, 13, catalogResult && !catalogResult.error ? t.ok : t.dim);

            // Right-side debug action buttons (2x2 grid)
            if (cv.own && typeof G.button === 'function') {
                const bx1 = 972, bx2 = 1256, bw = 272, bh = 38;
                G.button(cv, t, bx1, 314, bw, bh, 'Read Result (31 03)',
                    readIhkaResult,
                    { key: 'dbg_result', busy: ihkaBusy || !eligible });
                G.button(cv, t, bx2, 314, bw, bh, 'Keep-Alive: ' + (snap.keepAliveEnabled ? 'ON' : 'OFF'),
                    toggleIhkaKeepAlive,
                    { key: 'dbg_ka', primary: snap.keepAliveEnabled, busy: ihkaBusy });
                G.button(cv, t, bx1, 362, bw, bh, catalogBusy ? 'Grabbing…' : 'Grab Catalog',
                    runCatalogGrab,
                    { key: 'dbg_catalog', busy: catalogBusy });
                G.button(cv, t, bx2, 362, bw, bh, 'Stop / Auto (31 02)',
                    () => releaseToAuto(),
                    { key: 'dbg_stop', busy: ihkaBusy || !eligible });
                cv.text('Temp pre-release diagnostics · remove tab for final release',
                    bx1, 434, 12, t.dim);
            }

            const errs = Object.keys(signalErrors).map((k) => SIGNAL_LABELS[k] + ': ' + signalErrors[k]);
            MGU22.drawFooterNotice(cv, t,
                errs.length
                    ? ('Signal warning: ' + errs.join(' | '))
                    : ('Temporary debug tab (pre-release) · SVT ref HWEL 000051C7 · SWFL 000051C4 · CAFD 000051C9'),
                errs.length ? 'warning' : 'neutral');
        }

        async function runCatalogGrab() {
            if (catalogBusy) return;
            catalogBusy = true;
            catalogResult = null;
            await render();
            try {
                const sourcePath = (process && process.env && process.env.ZONE_CLIMATE_CATALOG_SOURCE) || DEFAULT_SOURCE;
                catalogResult = grabCatalog({ destDir: ctx.dataDir, sourcePath: sourcePath });
                catalogAnalysis = catalogResult.interpretation || null;
                log.info('SOME/IP catalog copied: ' + catalogResult.bytes + ' bytes, sha256=' + catalogResult.sha256);
            } catch (error) {
                catalogResult = { error: String(error && error.message || error) };
                log.warn('SOME/IP catalog grab failed: ' + catalogResult.error);
            } finally {
                catalogBusy = false;
                await render();
            }
        }

        async function render() {
            const theme = currentTheme();
            const cv = ctx.canvas(W, H).clear(theme.bg);
            if (page === 0) drawClimateMain(cv, theme);
            else drawDebugTab(cv, theme);
            MGU22.drawSelectionRail(cv, theme, PAGE_ITEMS, page, setPage);

            const eligible = isEligibleIhka(vehicleProfile);
            // Keep top HMI strip pure on Climate tab (no Standby/MAX A/C/Rear % badge clutter);
            // show diagnostic badge only on the temporary Debug tab or if an incompatible ECU blocks writes.
            const badges = page === 1
                ? [{ text: 'DEBUG', color: 'accent' }]
                : (!eligible && ihkaUnit() ? [{ text: 'INELIGIBLE', color: 'warn' }] : []);
            // Empty top page tabs and no Settings button: title-only top HMI strip;
            // navigation stays exclusively on the left OEM SelectionBar.
            G.frame(cv, theme, [], -1, badges);
            await ui.image('MAIN_GFX', cv);
        }

        function setPage(next) {
            const nextPage = (next + PAGES.length) % PAGES.length;
            if (nextPage !== 0) scaleRotaryEditing = false;
            page = nextPage;
            ui.text('BTN_PAGE', 'Next page');
            ui.text('BTN_PAGE_PREV', 'Previous page');
            return render();
        }

        async function initIhkaTransport() {
            try {
                if (ihkaActuator.diag && typeof ihkaActuator.diag.on === 'function') {
                    ihkaActuator.diag.on('available', (avail) => {
                        ihkaTransportStatus = avail ? 'available' : 'waiting for TASU';
                        render();
                    });
                }
                await ihkaActuator.init();
                ihkaTransportStatus = ihkaActuator.diag.available ? 'available' : 'waiting for TASU';
            } catch (error) {
                ihkaTransportStatus = 'unavailable: ' + String(error && error.message || error);
            }
            await render();
        }

        function executeScheduledCommand(cmd) {
            if (!cmd) return Promise.resolve();
            if (cmd.type === 'temperature') return executeSendTemperature(cmd.temperatureC);
            if (cmd.type === 'sync') return executeSendSync();
            if (cmd.type === 'release') return executeReleaseToAuto(!!cmd.focusRearClima);
            if (cmd.type === 'read_result') return executeReadResult();
            return Promise.resolve();
        }

        function toggleScaleRotaryEdit() {
            if (!ihkaArmed || !isEligibleIhka(vehicleProfile)) {
                scaleRotaryEditing = false;
                return render();
            }
            if (scaleRotaryEditing) {
                scaleRotaryEditing = false;
                if (commandScheduler.flushDelayed()) {
                    return render();
                }
                return render();
            }
            scaleRotaryEditing = true;
            return render();
        }

        function exitScaleRotaryEdit() {
            if (!scaleRotaryEditing) return;
            scaleRotaryEditing = false;
            render();
        }

        function stepIhkaTemperatureRotary(deltaSteps) {
            if (!ihkaArmed || !isEligibleIhka(vehicleProfile)) return;
            const step = Number(deltaSteps) || 0;
            if (!step) return;
            const next = snapTempC(ihkaTemperatureC + step * TEMP_STEP);
            if (next === ihkaTemperatureC && !ihkaSyncSelected) return;
            ihkaTemperatureC = next;
            ihkaSyncSelected = false;
            const mapped = temperatureToPosition(ihkaTemperatureC);
            ihkaLastTargetPercent = mapped.percent;
            ihkaLastResult = 'Target ' + ihkaTemperatureC.toFixed(1) + ' °C -> ' + mapped.percent +
                '% (' + ROTARY_DEBOUNCE_MS + ' ms rotary delay)';
            render();
            commandScheduler.scheduleRotary({ type: 'temperature', temperatureC: ihkaTemperatureC });
        }

        function toggleRearClimaArm() {
            if (!ihkaArmed) {
                if (!isEligibleIhka(vehicleProfile)) {
                    ihkaLastResult = 'Blocked: exact IHKA_G05 (0F2830) at 0x78 is required';
                    return render();
                }
                commandScheduler.cancel();
                ihkaArmed = true;
                ihkaSyncSelected = false;
                ihkaCommandSentThisArm = false;
                scaleRotaryEditing = false;
                const cabinC = cabinTemperatureC();
                ihkaTemperatureC = cabinC !== null ? snapTempC(cabinC) : 22.0;
                ihkaLastTargetPercent = null;
                if (!ihkaKeepAliveTouched) {
                    ihkaActuator.setKeepAlive(true, vehicleProfile, () => { render(); });
                }
                ihkaLastResult = 'REAR CLIMA active · adjust scale, MAX A/C (0%), MAX HEAT (70%) or SYNC (100%)';
                log.info('REAR CLIMA (ARM IHKA) activated at ' + ihkaTemperatureC.toFixed(1) + ' °C');
                const wasRotary = currentFocusKey() === 'tgt:btn_rear_clima';
                return render().then(() => {
                    if (wasRotary) setFocusTarget('rear_scale');
                });
            }
            return releaseToAuto();
        }

        function releaseToAuto() {
            const snap = ihkaActuator.getSnapshot();
            const needStop = isEligibleIhka(vehicleProfile) &&
                (ihkaCommandSentThisArm || commandScheduler.isBusy() || snap.overrideActive ||
                    snap.sessionMode === 'extended' || ihkaSyncSelected);
            const focusWasActiveCtrl = currentFocusKey() === 'tgt:rear_scale' ||
                currentFocusKey() === 'tgt:btn_max_ac' ||
                currentFocusKey() === 'tgt:btn_max_heat' ||
                currentFocusKey() === 'tgt:btn_sync';

            commandScheduler.cancel();
            scaleRotaryEditing = false;
            ihkaArmed = false;
            ihkaSyncSelected = false;
            ihkaLastTargetPercent = null;
            ihkaCommandSentThisArm = false;
            ihkaActuator.stopKeepAlive();

            if (!needStop) {
                ihkaLastResult = 'REAR CLIMA off · automatic IHKA4 / B58 control';
                return render().then(() => {
                    if (focusWasActiveCtrl) setFocusTarget('btn_rear_clima');
                });
            }

            // Immediate 0 ms StopRoutine (31 02) + DefaultSession (10 01)
            return commandScheduler.sendImmediate({ type: 'release', focusRearClima: focusWasActiveCtrl });
        }

        async function executeReleaseToAuto(focusRearClima) {
            ihkaBusy = true;
            ihkaLastResult = 'TX 31 02 A1 22 17 (releasing damper to IHKA4 / B58 auto)…';
            await render();
            try {
                const result = await ihkaActuator.stopRoutine(vehicleProfile);
                if (result.status === 'accepted') {
                    ihkaLastResult = 'Released to IHKA4 / B58 auto · RX ' + formatHexBytes(result.bytes) +
                        (result.sessionRestored ? ' + 10 01' : '');
                } else if (result.status === 'rejected') {
                    ihkaLastResult = 'StopRoutine NRC 0x' + result.nrc.toString(16).padStart(2, '0').toUpperCase() +
                        ' (' + nrcLabel(result.nrc) + ') · disarmed cleanly';
                } else {
                    ihkaLastResult = 'StopRoutine no positive reply (' + result.status + ') · disarmed cleanly';
                }
                log.info('IHKA4 StopRoutine result: ' + JSON.stringify(result));
            } catch (error) {
                ihkaLastResult = 'StopRoutine failed (disarmed cleanly): ' + String(error && error.message || error);
                log.warn('IHKA4 StopRoutine: ' + ihkaLastResult);
            } finally {
                ihkaBusy = false;
                await render();
                if (focusRearClima) setFocusTarget('btn_rear_clima');
            }
        }

        function toggleIhkaKeepAlive() {
            if (ihkaBusy) return;
            ihkaKeepAliveTouched = true;
            const next = !ihkaActuator.keepAliveEnabled;
            ihkaActuator.setKeepAlive(next, vehicleProfile, () => { render(); });
            ihkaLastResult = next
                ? 'Keep-Alive enabled (3E 00 every 2 s while override is active)'
                : 'Keep-Alive disabled';
            return render();
        }

        function updateIhkaTemperatureFromX(x) {
            if (!ihkaArmed) return;
            const rt = MGU22.LAYOUT.rearTrack;
            const ratio = Math.max(0, Math.min(1, (x - rt.left) / (rt.right - rt.left)));
            const halfDegreeIndex = Math.round(ratio * (TEMP_POSITIONS - 1));
            ihkaTemperatureC = TEMP_MIN + halfDegreeIndex * TEMP_STEP;
            ihkaSyncSelected = false;
            const mapped = temperatureToPosition(ihkaTemperatureC);
            ihkaLastTargetPercent = mapped.percent;
            ihkaLastResult = 'Target ' + ihkaTemperatureC.toFixed(1) + ' °C -> ' + mapped.percent + '% (pending send)';
            render();
        }

        function commandPresetPosition(percent) {
            if (!ihkaArmed) return;
            if (!isEligibleIhka(vehicleProfile)) {
                ihkaLastResult = 'Blocked: exact IHKA_G05 (0F2830) at 0x78 is required';
                return render();
            }
            scaleRotaryEditing = false;
            ihkaSyncSelected = false;
            ihkaTemperatureC = positionToTemperatureC(percent);
            ihkaLastTargetPercent = percent;
            // Immediate 0 ms dispatch for MAX A/C and MAX HEAT (cancels any pending rotary timer)
            return commandScheduler.sendImmediate({ type: 'temperature', temperatureC: ihkaTemperatureC });
        }

        async function executeSendTemperature(tempC) {
            if (!ihkaArmed || ihkaTouching) return;
            if (!isEligibleIhka(vehicleProfile)) {
                ihkaLastResult = 'Blocked: exact IHKA_G05 (0F2830) at 0x78 is required';
                await render();
                return;
            }
            const sendTemp = Number.isFinite(Number(tempC)) ? snapTempC(tempC) : ihkaTemperatureC;
            const target = temperatureToPosition(sendTemp);
            ihkaSyncSelected = false;
            ihkaLastTargetPercent = target.percent;
            ihkaBusy = true;
            ihkaLastResult = 'TX 31 01 A1 22 17 ' + target.byte.toString(16).padStart(2, '0').toUpperCase() +
                ' (' + target.temperatureC.toFixed(1) + ' °C -> ' + target.percent + '%)';
            await render();
            try {
                const result = await ihkaActuator.setPosition(vehicleProfile, target.percent);
                ihkaCommandSentThisArm = true;
                if (isSyncReferencePosition(target.percent)) ihkaOrdinaryPositionSent = true;
                if (result.status === 'accepted') {
                    ihkaLastResult = 'Accepted · RX ' + (result.rxHex || formatHexBytes(result.bytes)) +
                        (result.sessionEscalated ? ' (ext sess)' : '');
                } else {
                    // Missing/unexpected positive reply is telemetry, not a control lockout (PR #3).
                    ihkaLastResult = result.status === 'rejected'
                        ? 'NRC 0x' + result.nrc.toString(16).padStart(2, '0').toUpperCase() +
                          ' (' + nrcLabel(result.nrc) + ') · next command remains available'
                        : 'No positive response (' + result.status + ') · next command remains available';
                }
                log.info('IHKA4 damper target ' + target.temperatureC + ' °C (' + target.percent + '%): ' + JSON.stringify(result));
            } catch (error) {
                ihkaLastResult = 'Request failed (control remains available): ' + String(error && error.message || error);
                log.warn('IHKA4 damper target: ' + ihkaLastResult);
            } finally {
                ihkaBusy = false;
                await render();
            }
        }

        function sendIhkaSync() {
            if (!ihkaArmed) return;
            if (!isEligibleIhka(vehicleProfile)) {
                ihkaLastResult = 'Blocked: discovered IHKA_G05 (0F2830) at 0x78 is required';
                return render();
            }
            scaleRotaryEditing = false;
            ihkaSyncSelected = true;
            ihkaLastTargetPercent = 100;
            // Immediate 0 ms dispatch for SYNC (cancels any pending rotary timer)
            return commandScheduler.sendImmediate({ type: 'sync' });
        }

        async function executeSendSync() {
            if (!ihkaArmed) return;
            if (!isEligibleIhka(vehicleProfile)) {
                ihkaLastResult = 'Blocked: discovered IHKA_G05 (0F2830) at 0x78 is required';
                await render();
                return;
            }
            ihkaSyncSelected = true;
            ihkaLastTargetPercent = 100;
            ihkaBusy = true;
            ihkaLastResult = 'TX 31 01 A1 22 17 64 (SYNC · 100% damper)';
            await render();
            try {
                const result = await ihkaActuator.setPosition(vehicleProfile, 'SYNC');
                ihkaCommandSentThisArm = true;
                if (result.status === 'accepted') {
                    ihkaLastResult = 'SYNC (100%) accepted · RX ' + formatHexBytes(result.bytes) +
                        (result.sessionEscalated ? ' (ext sess)' : '');
                } else if (result.status === 'rejected') {
                    ihkaLastResult = 'SYNC NRC 0x' + result.nrc.toString(16).padStart(2, '0').toUpperCase() +
                        ' (' + nrcLabel(result.nrc) + ') · next command remains available';
                } else {
                    ihkaLastResult = 'SYNC no positive response (' + result.status + ') · next command remains available';
                }
                log.info('IHKA4 SYNC (100% / 0x64) result: ' + JSON.stringify(result));
            } catch (error) {
                ihkaLastResult = 'SYNC failed (control remains available): ' + String(error && error.message || error);
                log.warn('IHKA4 SYNC: ' + ihkaLastResult);
            } finally {
                ihkaBusy = false;
                await render();
            }
        }

        function readIhkaResult() {
            if (!isEligibleIhka(vehicleProfile)) {
                ihkaLastResult = 'Blocked: discovered IHKA_G05 (0F2830) at 0x78 is required';
                return render();
            }
            return commandScheduler.sendImmediate({ type: 'read_result' });
        }

        async function executeReadResult() {
            if (!isEligibleIhka(vehicleProfile)) {
                ihkaLastResult = 'Blocked: discovered IHKA_G05 (0F2830) at 0x78 is required';
                await render();
                return;
            }
            ihkaBusy = true;
            ihkaLastResult = 'TX 31 03 A1 22 17 (RequestRoutineResults)…';
            await render();
            try {
                const result = await ihkaActuator.requestResult(vehicleProfile);
                if (result.status === 'accepted') {
                    const recHex = formatHexBytes(result.routineStatusRecord) || '(none)';
                    ihkaLastResult = '31 03 Result OK · record: ' + recHex;
                } else if (result.status === 'rejected') {
                    ihkaLastResult = '31 03 rejected · NRC 0x' + result.nrc.toString(16).padStart(2, '0').toUpperCase() +
                        ' (' + nrcLabel(result.nrc) + ')';
                } else {
                    ihkaLastResult = '31 03 no valid reply · ' + result.status;
                }
                log.info('IHKA4 RequestRoutineResults: ' + JSON.stringify(result));
            } catch (error) {
                ihkaLastResult = '31 03 failed: ' + String(error && error.message || error);
                log.warn('IHKA4 RequestRoutineResults: ' + ihkaLastResult);
            } finally {
                ihkaBusy = false;
                await render();
            }
        }

        function applyProfileReadyState(profile) {
            if (isEligibleIhka(profile)) {
                if (!ihkaKeepAliveTouched) {
                    ihkaActuator.setKeepAlive(true, profile, () => { render(); });
                }
                if (ihkaLastResult.indexOf('Discovering') === 0 || ihkaLastResult.indexOf('Blocked:') === 0) {
                    ihkaLastResult = 'IHKA4 ready · press REAR CLIMA to activate control';
                }
            } else if ((profile.status === 'identified' || profile.status === 'discovered') &&
                ihkaUnit() && ihkaLastResult.indexOf('Discovering') === 0) {
                ihkaLastResult = 'Blocked: exact IHKA_G05 (0F2830) at 0x78 is required';
            }
        }

        function startVehicleIdentification() {
            if (vehicleScanStarted) return;
            vehicleScanStarted = true;
            identifyVehicle(ReadOnlyDiag, signals, log, (profile) => {
                vehicleProfile = profile;
                applyProfileReadyState(profile);
            }).then((profile) => {
                vehicleProfile = profile;
                applyProfileReadyState(profile);
                log.info('vehicle profile: ' + profile.status +
                    ', ECUs=' + profile.units.length +
                    (profile.vin ? ', VIN=' + profile.vin : ''));
                render();
            }).catch((error) => {
                vehicleProfile.status = 'error';
                vehicleProfile.error = String(error && error.message || error);
                log.warn('vehicle profile: ' + vehicleProfile.error);
                render();
            });
        }

        startVehicleIdentification();
        initIhkaTransport();

        // Full-screen ID7 mode uses zero bottom-bar buttons and a clean title-only top header (no Settings)
        if (typeof ctx.hideButton === 'function') {
            ctx.hideButton('BTN_PAGE_PREV');
            ctx.hideButton('BTN_SETTINGS');
        }

        ui.onClick('BTN_PAGE', () => setPage(page + 1));
        ui.onClick('BTN_PAGE_PREV', () => setPage(page - 1));
        ctx.onTab((index) => { if (index !== page) setPage(index); });
        if (ctx.settings && typeof ctx.settings.onChange === 'function') {
            ctx.settings.onChange((key) => { if (key === 'theme') render(); });
        }

        ctx.onTouch((phase, x, y) => {
            if (page !== 0 || !ihkaArmed || !isEligibleIhka(vehicleProfile)) {
                if (ihkaTouching && phase === 3) ihkaTouching = false;
                return false;
            }
            const rt = MGU22.LAYOUT.rearTrack;
            if (phase === 1) {
                if (y < rt.boxY || y > rt.boxY + rt.boxH ||
                    x < rt.boxX || x > rt.boxX + rt.boxW) {
                    return false;
                }
                commandScheduler.cancel();
                scaleRotaryEditing = false;
                ihkaTouching = true;
                updateIhkaTemperatureFromX(x);
                return true;
            }
            if (!ihkaTouching) return false;
            if (phase === 2) {
                updateIhkaTemperatureFromX(x);
                return true;
            }
            if (phase === 3) {
                updateIhkaTemperatureFromX(x);
                ihkaTouching = false;
                commandScheduler.scheduleTouch({ type: 'temperature', temperatureC: ihkaTemperatureC });
                return true;
            }
            return true;
        });

        if (typeof process !== 'undefined' && process && typeof process.once === 'function') {
            process.once('beforeExit', () => {
                commandScheduler.cancel();
                ihkaActuator.dispose();
            });
        }

        ctx.loop('MAIN', 4, render);
        render().then(() => log.info('2.5 Zone Climate ' + appVersion + ' ready (single-tab MGU22 ID7 + REAR CLIMA ARM IHKA + temporary Debug tab)'))
            .catch((error) => log.warn('first render: ' + (error && error.message || error)));
    }
});
