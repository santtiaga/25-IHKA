'use strict';

/**
 * 2.5 Zone Climate
 *
 * BMW ID7 (1920x720, mgu-render/1) climate monitor and rear stratification
 * damper service-programme controller with authentic BMW MGU22 (iDrive 8)
 * visual resources (StageBackground, PanelBasic, SelectionBar, climate button
 * chrome, OEM colorregistry_*.pbc My Modes palettes, and AssetDB icons).
 *
 * Startup performs strictly read-only UDS ECU discovery (22 F1 50 -> SGBD
 * index resolution including 78 0F2830 -> IHKA_G05) and VIN reads (22 F1 90).
 * Rear stratification damper actuation uses the manually armed IHKA4 (0x78)
 * UDS RoutineControl 0x31 service programme (RID A122 / selector 0x17:
 * 31 01 Start, 31 02 Stop/Auto release, 31 03 RequestResults, 10 03/01 session
 * handling on session NRC, and optional 3E 00 TesterPresent keep-alive).
 * No SOME/IP climate-control writes are made.
 *
 * The MGU App Kit runtime is supplied by the pinned upstream build workflow:
 * kit/runtime/* is packaged as ./kit/* by its build.py.
 */
const mgu = require('./kit/mgu');
const G = require('./kit/gauges');
const { withAlpha } = require('./kit/canvas');
const { ClimateState } = require('./climate_state');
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
    nrcLabel
} = require('./ihka_actuator');
const { ECU } = require('./kit/ecus');
const { identifyVehicle, createInitialProfile } = require('./vehicle_profile');
const { grabCatalog, DEFAULT_SOURCE } = require('./catalog_grabber');
const { temperatureTickPolygons } = require('./climate_scale_geometry');
const MGU22 = require('./mgu22_theme');

const W = MGU22.LAYOUT.W, H = MGU22.LAYOUT.H;
const PAGES = ['Climate', 'IHKA status', 'System', 'Catalog', 'SOME/IP explorer', 'IHKA service'];
const PAGE_ITEMS = [
    { label: 'Climate', shortLabel: 'Climate', icon: 'rear_seat' },
    { label: 'IHKA status', shortLabel: 'IHKA status', icon: 'vehicle_status' },
    { label: 'System', shortLabel: 'System', icon: 'info' },
    { label: 'Catalog', shortLabel: 'Catalog', icon: 'download' },
    { label: 'SOME/IP explorer', shortLabel: 'SOME/IP', icon: 'list_devices' },
    { label: 'IHKA service', shortLabel: 'IHKA svc', icon: 'wrench' }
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
const SIGNAL_ICONS = {
    master: 'fan',
    climate: 'seat_heat',
    climate2: 'ac'
};

mgu.run({
    async start(ctx) {
        const { ui, log, signals } = ctx;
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
        let ihkaSyncArmed = false;
        let ihkaBusy = false;
        let ihkaLastResult = 'Discovering IHKA4 (0x78) via 22 F1 50…';
        let ihkaOrdinaryPositionSent = false;
        let ihkaTemperatureC = 22;
        let ihkaLocked = false;
        let ihkaLockReason = '';
        let ihkaTouching = false;
        let ihkaTouchPage = -1;
        let ihkaDebounce = null;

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

            // The kit's watch() resolves with { error, available, ... } on
            // setup failures; it does not necessarily reject its promise.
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

        function isEnabledStatus(value) {
            const normalized = String(value).trim().replace(/^["']|["']$/g, '').toUpperCase();
            return normalized === 'ON' || normalized === 'ACTIVE' ||
                normalized === 'TRUE' || normalized === '1';
        }

        function isActiveTelemetry(value) {
            if (isEnabledStatus(value)) return true;
            const normalized = String(value).trim().replace(/^["']|["']$/g, '').toUpperCase();
            if (/^STAGE_[1-9]/.test(normalized)) return true;
            const n = Number(normalized);
            return isFinite(n) && n > 0;
        }

        function isDisabledStatus(value) {
            const normalized = String(value).trim().replace(/^["']|["']$/g, '').toUpperCase();
            return normalized === 'OFF' || normalized === 'INACTIVE' ||
                normalized === 'FALSE' || normalized === '0';
        }

        function entryByKey(key) {
            const list = state.entries();
            for (let i = 0; i < list.length; i++) {
                if (list[i].key === key) return list[i];
            }
            return null;
        }

        function shortValue(entry, fallback) {
            if (!entry || !entry.value) return fallback || 'WAIT';
            const v = String(entry.value).trim();
            return v.length > 9 ? v.slice(0, 8) + '…' : v;
        }

        function ihkaUnit() {
            return (vehicleProfile.units || []).find((item) => Number(item.address) === ECU_IHKA) || null;
        }

        function isDamperReady() {
            return isEligibleIhka(vehicleProfile) && !ihkaLocked;
        }

        function damperStatePillInfo(snap) {
            if (ihkaBusy) return { text: 'SENDING UDS…', status: 'warning' };
            if (ihkaLocked) return { text: 'LOCKED · RECOVER', status: 'error' };
            if (snap.lastRequestedPosition === 'SYNC') return { text: 'SYNC 0x64', status: 'available' };
            if (snap.overrideActive && typeof snap.lastRequestedPosition === 'number') {
                return { text: 'HOLD · ' + snap.lastRequestedPosition + '%', status: 'available' };
            }
            if (isEligibleIhka(vehicleProfile)) return { text: 'IHKA4 READY', status: 'available' };
            if (ihkaUnit()) return { text: 'ECU INELIGIBLE', status: 'warning' };
            return { text: 'DISCOVERING…', status: 'waiting' };
        }

        function formatUnitSgbd(unit) {
            if (!unit) return 'not discovered';
            if (unit.sgbd && unit.sgbdIndex && unit.sgbd !== unit.sgbdIndex) {
                return unit.sgbd + ' [' + unit.sgbdIndex + ']';
            }
            return unit.sgbd || unit.sgbdIndex || 'unknown';
        }

        function drawRear(cv, t) {
            MGU22.drawMgu22Shell(cv, t, 'Climate · Rear zone', 'rear_seat');
            const snap = ihkaActuator.getSnapshot();
            const unit = ihkaUnit();
            const eligible = isEligibleIhka(vehicleProfile);
            const liveReady = eligible && !ihkaLocked;
            const mapped = temperatureToPosition(ihkaTemperatureC);
            const hexByte = mapped.byte.toString(16).padStart(2, '0').toUpperCase();
            const pill = damperStatePillInfo(snap);

            // Left primary OEM Climate Drawer surface
            const cardX = 284, cardY = 118, cardW = 856, cardH = 326;
            MGU22.drawDrawerCard(cv, t, cardX, cardY, cardW, cardH, {
                glow: true,
                highlight: liveReady || snap.overrideActive
            });

            MGU22.drawSectionLabel(cv, t, cardX + 24, cardY + 24, 'Rear stratification damper · IHKA4 0x78');
            cv.text(
                eligible
                    ? 'Rear climate control · 16.0–28.0 °C (0–70% flap)'
                    : unit
                        ? 'Rear damper blocked · requires IHKA_G05 (0F2830)'
                        : 'Rear stratification damper · discovering IHKA4 (0x78)…',
                cardX + 24, cardY + 52, 20, t.text, { font: 'bold' }
            );
            MGU22.drawStatusPill(cv, t, cardX + cardW - 208, cardY + 18, 184, pill.text, pill.status,
                liveReady || snap.overrideActive ? 'wrench' : 'lock');

            // Recessed OEM ID8_2_Content_Climate_Slider_Grid band
            const rt = MGU22.LAYOUT.rearTrack;
            const left = rt.left, right = rt.right, y = rt.y;
            const totalWidth = right - left;
            cv.roundRect(left - 56, y - 34, totalWidth + 112, 86, 8, withAlpha(MGU22.SEMANTIC.sliderGrid, 0.84));
            cv.strokeRoundRect(left - 56, y - 34, totalWidth + 112, 86, 8, 1,
                withAlpha(liveReady ? t.edgeE7 : MGU22.SEMANTIC.drawerE1, liveReady ? 0.82 : 0.6));

            // Flanking OEM cold/hot icons + caps (Text_Climate_Cold #2a88f3 / Text_Climate_Hot #ff3031)
            MGU22.drawIcon(cv, 'minus', left - 36, y + 2, 28, t.cold);
            MGU22.drawIcon(cv, 'plus', right + 36, y + 2, 28, t.hot);
            cv.fillRect(left - 20, y - 1, 18, 6, t.cold);
            cv.fillRect(right + 2, y - 1, 18, 6, t.hot);

            // Subtle OEM climate_bar_base-style cold->neutral->hot ramp beneath the ticks
            cv.rampRect(left, y + 8, totalWidth, 4, 2, [
                withAlpha(t.cold, 0.78),
                withAlpha(t.edgeE7, 0.32),
                withAlpha(t.hot, 0.78)
            ]);

            // Keep the verified OEM 45-degree parallelogram temperature tick geometry untouched.
            const TEMP_MIN = 16, TEMP_MAX = 28, TEMP_STEP = 0.5;
            const positions = Math.round((TEMP_MAX - TEMP_MIN) / TEMP_STEP) + 1;
            const selectedIndex = Math.round((ihkaTemperatureC - TEMP_MIN) / TEMP_STEP);
            const marks = temperatureTickPolygons({
                left: left, right: right, top: y, count: positions, gap: 1, height: 3, skew: 3
            });
            marks.forEach((points, idx) => cv.quad(
                points,
                idx === selectedIndex && (liveReady || snap.overrideActive)
                    ? t.cursorA0
                    : MGU22.SEMANTIC.climateFrame4
            ));
            cv.fillRect(left, y + 3, totalWidth, 1, '#151b21');

            // OEM triangular pointer positioned at live rear damper setpoint
            const fraction = selectedIndex / (positions - 1);
            const markerX = left + totalWidth * fraction;
            const markerTop = y - 10;
            const markerWidth = 30;
            const markerHeight = 11;
            for (let row = 0; row < markerHeight; row++) {
                const inset = Math.min(row, Math.floor((markerWidth - 1) / 2));
                cv.fillRect(Math.round(markerX - markerWidth / 2 + inset), markerTop + row,
                    markerWidth - inset * 2, 1, t.cursorA0);
            }
            cv.fillRect(Math.round(markerX) - 1, markerTop + 2, 2, 7, MGU22.SEMANTIC.climateFrame3);

            cv.text('16 °C · 0%', left, y + 36, 14, t.cold, { font: 'bold' });
            const centerLabel = eligible
                ? ihkaTemperatureC.toFixed(1) + ' °C · ' + mapped.percent + '% (0x' + hexByte + ')'
                : ihkaTemperatureC.toFixed(1) + ' °C · ' + (unit ? 'INELIGIBLE' : 'SCANNING');
            cv.text(centerLabel, (left + right) / 2, y + 36, 15, t.textFocused, { align: 'center', font: 'bold', spacing: 0.5 });
            cv.text('28 °C · 70%', right, y + 36, 14, t.hot, { align: 'right', font: 'bold' });

            // Direct rotary + touch rear damper control bar inside OEM Climate Drawer
            const ctrlY = cardY + 174; // y = 292..326
            if (cv.own && typeof G.button === 'function') {
                if (ihkaLocked) {
                    G.button(cv, t, cardX + 24, ctrlY, 210, 34, 'Recover damper',
                        armIhkaTest,
                        { key: 'rear_recover', primary: true, busy: ihkaBusy });
                    G.button(cv, t, cardX + 246, ctrlY, 170, 34, 'Auto (31 02)',
                        stopIhkaOverride,
                        { key: 'rear_stop_locked', busy: ihkaBusy || !eligible });
                    G.button(cv, t, cardX + 428, ctrlY, 178, 34, 'IHKA service',
                        () => setPage(5),
                        { key: 'rear_open_svc' });
                } else {
                    G.button(cv, t, cardX + 24, ctrlY, 82, 34, '-0.5°',
                        () => nudgeIhkaTemperature(-0.5),
                        { key: 'rear_minus', busy: ihkaBusy || !eligible || ihkaTemperatureC <= 16 });
                    G.button(cv, t, cardX + 114, ctrlY, 82, 34, '+0.5°',
                        () => nudgeIhkaTemperature(0.5),
                        { key: 'rear_plus', busy: ihkaBusy || !eligible || ihkaTemperatureC >= 28 });
                    G.button(cv, t, cardX + 210, ctrlY, 114, 34, '0% Cold',
                        () => commandPresetPosition(0),
                        { key: 'rear_p0', busy: ihkaBusy || !eligible });
                    G.button(cv, t, cardX + 332, ctrlY, 114, 34, '35% Mid',
                        () => commandPresetPosition(35),
                        { key: 'rear_p35', busy: ihkaBusy || !eligible });
                    G.button(cv, t, cardX + 454, ctrlY, 120, 34, '70% Warm',
                        () => commandPresetPosition(70),
                        { key: 'rear_p70', busy: ihkaBusy || !eligible });
                    G.button(cv, t, cardX + 588, ctrlY, 146, 34, 'Auto (31 02)',
                        stopIhkaOverride,
                        { key: 'rear_stop', busy: ihkaBusy || !eligible });
                    G.button(cv, t, cardX + 742, ctrlY, 90, 34, 'Service',
                        () => setPage(5),
                        { key: 'rear_svc' });
                }
            }

            // Single-line UDS / service status summary above the 4 chrome tiles
            const statusLine = ihkaBusy
                ? 'UDS -> 0x78 awaiting IHKA4 service response…'
                : (ihkaLockReason || ihkaLastResult);
            cv.text(statusLine.length > 78 ? statusLine.slice(0, 75) + '…' : statusLine,
                cardX + 24, cardY + 234, 14,
                ihkaBusy || ihkaLocked ? t.warn : (snap.overrideActive || eligible ? t.textFocused : t.dim));

            // Bottom OEM climate drawer chrome tiles (real climatecontrol_button_selected.png mask)
            const acEntry = entryByKey('airConditioning');
            const blowerEntry = entryByKey('blower');
            const rearSeatEntry = entryByKey('seatHeatingDriverRear') || entryByKey('seatHeatingPassengerRear');
            const sysEntry = entryByKey('climateSystem');

            const tileY = cardY + 256; // y = 374..432
            const tileGap = 18;
            const tileStartX = cardX + Math.round((cardW - (4 * 162 + 3 * tileGap)) / 2);
            MGU22.drawClimateChromeTile(cv, t, tileStartX, tileY,
                'ac', 'Cooling', shortValue(acEntry, 'WAIT'),
                acEntry && isActiveTelemetry(acEntry.value), t.cold);
            MGU22.drawClimateChromeTile(cv, t, tileStartX + (162 + tileGap), tileY,
                blowerEntry && isActiveTelemetry(blowerEntry.value) ? 'fan_filled' : 'fan',
                'Blower', shortValue(blowerEntry, 'WAIT'),
                blowerEntry && isActiveTelemetry(blowerEntry.value), t.accent);
            MGU22.drawClimateChromeTile(cv, t, tileStartX + 2 * (162 + tileGap), tileY,
                'seat_heat', 'Rear seat', shortValue(rearSeatEntry, 'WAIT'),
                rearSeatEntry && isActiveTelemetry(rearSeatEntry.value), t.hot);
            MGU22.drawClimateChromeTile(cv, t, tileStartX + 3 * (162 + tileGap), tileY,
                'air_dist', 'System', shortValue(sysEntry, 'WAIT'),
                sysEntry && isActiveTelemetry(sysEntry.value), t.accent2);

            // Right secondary OEM Drawer surface: live telemetry & IHKA4 damper status
            const sideX = 1156, sideY = 118, sideW = 392, sideH = 326;
            MGU22.drawDrawerCard(cv, t, sideX, sideY, sideW, sideH, { alpha: 0.72 });
            MGU22.drawSectionLabel(cv, t, sideX + 20, sideY + 26, 'Zone data');

            const masterStatus = signalStates.master || 'waiting';
            const masterLabel = masterStatus === 'live' ? 'LIVE' :
                masterStatus === 'available' ? 'AVAILABLE' :
                masterStatus === 'error' ? 'ERROR' : 'WAITING';
            MGU22.drawStatusPill(cv, t, sideX + 20, sideY + 40, sideW - 40,
                'ClimateMaster · ' + masterLabel, masterStatus, 'fan');

            MGU22.drawSectionLabel(cv, t, sideX + 20, sideY + 96, 'Reported temperature setpoints');
            const setpointEntry = entryByKey('zoneTemperatureSetpoints');
            const setpointValue = setpointEntry ? setpointEntry.value : 'Waiting for data';
            cv.roundRect(sideX + 20, sideY + 106, sideW - 40, 50, 5, withAlpha(MGU22.SEMANTIC.climateAreaBg, 0.55));
            cv.strokeRoundRect(sideX + 20, sideY + 106, sideW - 40, 50, 5, 1, withAlpha(MGU22.SEMANTIC.drawerE1, 0.5));
            cv.text(setpointValue.length > 34 ? setpointValue.slice(0, 31) + '…' : setpointValue,
                sideX + 32, sideY + 130, 16, setpointEntry ? t.text : t.dim, { font: setpointEntry ? 'bold' : 'label' });
            cv.text('Raw SOME/IP climate telemetry', sideX + 32, sideY + 148, 12, t.dim);

            MGU22.drawSectionLabel(cv, t, sideX + 20, sideY + 180, 'Cabin temperature (raw)');
            const cabinEntry = entryByKey('cabinTemperature');
            MGU22.drawIcon(cv, 'temp', sideX + 32, sideY + 204, 22, cabinEntry ? t.accent : t.dim);
            cv.text(cabinEntry ? cabinEntry.value.slice(0, 28) : 'Waiting for data',
                sideX + 52, sideY + 210, 16, cabinEntry ? t.text : t.dim);

            cv.fillRect(sideX + 20, sideY + 230, sideW - 40, 1, withAlpha(MGU22.SEMANTIC.drawerE1, 0.45));
            MGU22.drawSectionLabel(cv, t, sideX + 20, sideY + 252, 'IHKA4 damper service');
            MGU22.drawIcon(cv, 'wrench', sideX + 32, sideY + 276, 20, eligible ? t.ok : t.dim);
            cv.text(unit ? ('0x78 · ' + formatUnitSgbd(unit)) : '0x78 IHKA4 discovering…',
                sideX + 50, sideY + 281, 15, eligible ? t.text : t.dim, { font: eligible ? 'bold' : 'label' });
            const modeText = snap.overrideActive
                ? ('Override ' + snap.lastRequestedPosition + '% · Sess: ' + snap.sessionMode + ' · KA: ' + (snap.keepAliveEnabled ? 'ON' : 'OFF'))
                : snap.lastRequestedPosition === 'SYNC'
                    ? ('SYNC 0x64 acknowledged · Sess: ' + snap.sessionMode)
                    : ('IHKA4 / B58 auto · Sess: ' + snap.sessionMode + ' · KA: ' + (snap.keepAliveEnabled ? 'ON' : 'OFF'));
            cv.text(modeText.slice(0, 44), sideX + 20, sideY + 306, 13, snap.overrideActive ? t.textFocused : t.dim);

            MGU22.drawFooterNotice(cv, t,
                eligible
                    ? 'Live IHKA4 damper control (0x78 A122/17) · 0–70% range · press Auto (31 02) to restore B58 wheel'
                    : 'Identifying 0x78 IHKA_G05 (0F2830) via 22 F1 50 · damper writes unlock automatically once verified',
                snap.overrideActive ? 'warning' : 'neutral');
        }

        function drawStatus(cv, t) {
            MGU22.drawMgu22Shell(cv, t, 'IHKA / climate signal monitor', 'vehicle_status');

            Object.keys(SIGNALS).forEach((key, index) => {
                const x = 284 + index * 428;
                const status = signalStates[key];
                const label = status === 'live' ? 'LIVE' :
                    status === 'available' ? 'PROVIDER AVAILABLE' :
                    status === 'error' ? 'ERROR' : 'WAITING';
                MGU22.drawDrawerCard(cv, t, x, 118, 408, 76, { alpha: 0.72 });
                MGU22.drawIcon(cv, SIGNAL_ICONS[key], x + 28, 142, 22, status === 'live' ? t.ok : t.accent2);
                cv.text(SIGNAL_LABELS[key], x + 46, 148, 16, t.text, { font: 'bold' });
                MGU22.drawStatusPill(cv, t, x + 16, 158, 376, label, status);
            });

            MGU22.drawDrawerCard(cv, t, 284, 206, 1264, 238, { alpha: 0.72 });
            const rows = state.entries();
            if (!rows.length) {
                MGU22.drawIcon(cv, 'fan', 330, 322, 42, withAlpha(t.dim, 0.55));
                cv.text('Waiting for climate status values…', 370, 320, 24, t.dim);
                cv.text('Subscribed read-only to ClimateMaster, Climate, and Climate2 SOME/IP fields.',
                    370, 350, 15, withAlpha(t.dim, 0.8));
            } else {
                rows.slice(0, 10).forEach((row, index) => {
                    const y = 232 + index * 21;
                    const value = row.value.length > 86 ? row.value.slice(0, 83) + '…' : row.value;
                    MGU22.drawDataRow(cv, t, 304, y, 1224, row.label, value, null,
                        isEnabledStatus(row.value), isDisabledStatus(row.value), index);
                });
            }

            const errors = Object.keys(signalErrors).map((key) =>
                SIGNAL_LABELS[key] + ': ' + signalErrors[key]);
            if (errors.length) {
                MGU22.drawFooterNotice(cv, t, 'Signal setup warning: ' + errors.join(' | '), 'warning');
            } else {
                MGU22.drawFooterNotice(cv, t, 'Raw SOME/IP climate monitor · read-only · damper actuation uses UDS 0x31 service programme', 'neutral');
            }
        }

        function drawIhkaActuator(cv, t) {
            MGU22.drawMgu22Shell(cv, t, 'IHKA4 rear damper · Service programme (A122/17)', 'wrench');
            const unit = ihkaUnit();
            const eligible = isEligibleIhka(vehicleProfile);
            const snap = ihkaActuator.getSnapshot();
            const pill = damperStatePillInfo(snap);

            // Top ECU, hardware & session strip (y = 118..194)
            MGU22.drawDrawerCard(cv, t, 284, 118, 1264, 76, { alpha: 0.74 });
            MGU22.drawSectionLabel(cv, t, 304, 138, 'Target ECU · IK_CAN');
            MGU22.drawStatusPill(cv, t, 304, 150, 288,
                eligible ? 'IHKA4 · 0x78 ELIGIBLE' : unit ? 'IHKA · 0x78 INELIGIBLE' : 'IHKA · NOT DISCOVERED',
                eligible ? 'available' : unit ? 'warning' : 'error', 'vehicle_status');
            if (eligible) {
                cv.text('SGBD: ' + formatUnitSgbd(unit) + '  ·  HWEL ' + IHKA4_HARDWARE.hwel.slice(0, 8),
                    612, 148, 16, t.text, { font: 'bold' });
                cv.text('PN ' + IHKA4_HARDWARE.partNumbers.join(' / ') +
                    '  ·  TASU: ' + ihkaTransportStatus +
                    '  ·  Sess: ' + snap.sessionMode +
                    '  ·  KA: ' + (snap.keepAliveEnabled ? ('ON (' + snap.keepAliveCount + ')') : 'OFF'),
                    612, 174, 14, t.dim);
            } else {
                cv.text('Detected: ' + formatUnitSgbd(unit) + '  ·  Required: IHKA_G05 [0F2830]',
                    612, 148, 16, unit ? t.warn : t.text, { font: 'bold' });
                cv.text('Target PN ' + IHKA4_HARDWARE.partNumbers.join(' / ') +
                    ' (HWEL ' + IHKA4_HARDWARE.hwel.slice(0, 8) + ')  ·  TASU: ' + ihkaTransportStatus,
                    612, 174, 14, t.dim);
            }

            MGU22.drawStatusPill(cv, t, 1248, 142, 280, pill.text, pill.status,
                (eligible && !ihkaLocked) || snap.overrideActive ? 'wrench' : 'lock');

            // Center OEM interactive damper scale + preset strip (y = 204..336)
            MGU22.drawDrawerCard(cv, t, 284, 204, 1264, 132, {
                glow: eligible || snap.overrideActive,
                highlight: (eligible && !ihkaLocked) || snap.overrideActive
            });
            MGU22.drawSectionLabel(cv, t, 304, 224,
                'Rear stratification damper · 16.0–28.0 °C (0–70% working range · Routine A122 / 0x17)');

            const tr = MGU22.LAYOUT.ihkaTrack;
            const trackLeft = tr.left, trackRight = tr.right, trackY = tr.y;
            const trackWidth = trackRight - trackLeft;
            const selectedIndex = Math.round((ihkaTemperatureC - 16) / 0.5);
            const fraction = selectedIndex / 24;

            MGU22.drawIcon(cv, 'minus', trackLeft - 24, trackY + 3, 26, t.cold);
            MGU22.drawIcon(cv, 'plus', trackRight + 24, trackY + 3, 26, t.hot);

            cv.roundRect(trackLeft, trackY, trackWidth, 8, 4, MGU22.SEMANTIC.sliderGrid);
            const fillW = Math.round(trackWidth * fraction);
            if (fillW > 2) {
                cv.rampRect(trackLeft, trackY, fillW, 8, 4, [t.cold, t.accent2, t.hot], trackLeft, trackWidth);
            }

            // Preserve all 25 visible ticks (one for each 0.5 °C position)
            const tickIntervals = 24;
            for (let i = 0; i <= tickIntervals; i++) {
                const tickCenterX = trackLeft + trackWidth * i / tickIntervals;
                cv.fillRect(Math.round(tickCenterX) - 1, trackY - 6, 2, 20,
                    i === selectedIndex ? t.cursorA0 : withAlpha(MGU22.SEMANTIC.climateFrame4, 0.72));
            }
            const markerX = trackLeft + trackWidth * fraction;
            cv.roundRect(Math.round(markerX) - 6, trackY - 11, 12, 30, 4, t.cursorA0);
            cv.fillRect(Math.round(markerX) - 1, trackY - 7, 2, 22, MGU22.SEMANTIC.climateAreaBg);

            cv.text('16 °C (0%)', trackLeft, trackY + 34, 13, t.cold, { font: 'bold' });
            cv.text('22 °C (35%)', (trackLeft + trackRight) / 2, trackY + 34, 13, t.dim, { align: 'center' });
            cv.text('28 °C (70%)', trackRight, trackY + 34, 13, t.hot, { align: 'right', font: 'bold' });

            // Rotary + touch preset buttons inside scale card (y = 298..330)
            if (cv.own && typeof G.button === 'function') {
                const py = 298;
                G.button(cv, t, 304, py, 78, 32, '-0.5°', () => nudgeIhkaTemperature(-0.5),
                    { key: 'svc_minus', busy: ihkaBusy || ihkaLocked || !eligible || ihkaTemperatureC <= 16 });
                G.button(cv, t, 390, py, 78, 32, '+0.5°', () => nudgeIhkaTemperature(0.5),
                    { key: 'svc_plus', busy: ihkaBusy || ihkaLocked || !eligible || ihkaTemperatureC >= 28 });
                G.button(cv, t, 482, py, 108, 32, '0% Cold', () => commandPresetPosition(0),
                    { key: 'svc_p0', busy: ihkaBusy || ihkaLocked || !eligible });
                G.button(cv, t, 598, py, 108, 32, '35% Mid', () => commandPresetPosition(35),
                    { key: 'svc_p35', busy: ihkaBusy || ihkaLocked || !eligible });
                G.button(cv, t, 714, py, 114, 32, '70% Warm', () => commandPresetPosition(70),
                    { key: 'svc_p70', busy: ihkaBusy || ihkaLocked || !eligible });
                G.button(cv, t, 842, py, 178, 32,
                    'Keep-Alive: ' + (snap.keepAliveEnabled ? 'ON' : 'OFF'),
                    toggleIhkaKeepAlive,
                    { key: 'svc_ka', primary: snap.keepAliveEnabled, busy: ihkaBusy });
            }

            // Big right-hand numeric readout inside slider card
            const mapped = temperatureToPosition(ihkaTemperatureC);
            const hexByte = mapped.byte.toString(16).padStart(2, '0').toUpperCase();
            cv.fillRect(1188, 220, 1, 102, withAlpha(MGU22.SEMANTIC.drawerE1, 0.55));
            cv.text(ihkaTemperatureC.toFixed(1) + ' °C', 1212, 268, 38, t.text, { font: 'bold' });
            cv.text('Flap: ' + mapped.percent + '%  ·  XX: ' + hexByte, 1212, 296, 16, t.textFocused);
            cv.text('0–70% limit · 500 ms debounce', 1212, 320, 13, t.dim);
            cv.text('Reference position: ' + (ihkaOrdinaryPositionSent ? 'COMMAND SENT' : 'NOT SENT') +
                ' · ACK not required', 1212, 340, 12, ihkaOrdinaryPositionSent ? t.textFocused : t.dim);

            // Bottom UDS service programme actions + live TX/RX audit trail (y = 346..448)
            MGU22.drawDrawerCard(cv, t, 284, 346, 1264, 102, { alpha: 0.78 });
            MGU22.drawSectionLabel(cv, t, 304, 366, 'UDS service programme (31 01 start · 31 02 stop/auto · 31 03 result)');
            const liveMsg = ihkaBusy ? 'Sending UDS command…' : (ihkaLockReason || ihkaLastResult);
            const headline = (ihkaBusy || snap.overrideActive)
                ? ('TX 31 01 A1 22 17 ' + hexByte + '  ·  ' + liveMsg)
                : liveMsg;
            cv.text(headline.length > 74 ? headline.slice(0, 71) + '…' : headline,
                304, 390, 16, ihkaBusy || ihkaLocked ? t.warn : t.accent2, { font: 'bold' });

            const latest = snap.auditLog && snap.auditLog[0];
            const line1 = latest
                ? (latest.op + ': TX ' + latest.txHex + ' -> RX ' + latest.rxHex +
                    ' · ' + latest.status + ' · ' + latest.elapsedMs + ' ms')
                : 'Audit: IHKA4 service programme ready (no 0x31 writes sent yet)';
            cv.text(line1.length > 94 ? line1.slice(0, 91) + '…' : line1, 304, 414, 13, t.text);

            const rxDate = latest ? new Date(latest.receivedAt || latest.at) : null;
            const rxTime = rxDate
                ? (rxDate.toLocaleTimeString() + '.' + String(rxDate.getMilliseconds()).padStart(3, '0'))
                : '';
            const line2 = latest
                ? ('RX received ' + rxTime + ' · raw: ' + (latest.rxHex || 'TIMEOUT'))
                : 'Signal chain: B58 -> BDC_BODY3 (0x40) -> IK_CAN -> IHKA4 (0x78) -> LIN #15';
            cv.text(line2.length > 94 ? line2.slice(0, 91) + '…' : line2, 304, 434, 13,
                latest && latest.rxHex && latest.rxHex !== 'TIMEOUT' ? t.textFocused : t.dim);

            if (cv.own && typeof G.button === 'function') {
                const bx1 = 964, bx2 = 1252, bw = 276, bh = 36;
                G.button(cv, t, bx1, 358, bw, bh,
                    ihkaLocked ? 'Recover lock' : ihkaSyncArmed ? 'SYNC Armed' : 'Arm SYNC (0x64)',
                    armIhkaTest,
                    { key: 'ihka_arm', primary: ihkaLocked || ihkaSyncArmed, busy: ihkaBusy || (!ihkaLocked && !eligible) });
                G.button(cv, t, bx2, 358, bw, bh, 'Stop / Auto (31 02)',
                    stopIhkaOverride,
                    { key: 'ihka_stop', busy: ihkaBusy || !eligible });
                G.button(cv, t, bx1, 402, bw, bh, 'Read Result (31 03)',
                    readIhkaResult,
                    { key: 'ihka_result', busy: ihkaBusy || !eligible });
                G.button(cv, t, bx2, 402, bw, bh, 'SYNC (0x64)',
                    () => sendIhkaPosition('SYNC'),
                    { key: 'ihka_sync', busy: ihkaBusy || ihkaLocked || !eligible || !ihkaSyncArmed || !ihkaOrdinaryPositionSent });
            }

            MGU22.drawFooterNotice(cv, t,
                'Live IHKA4 service programme (0x78 A122/17) · 3E 00 keep-alive holds override until Stop / Auto (31 02)',
                'warning');
        }

        function drawSomeipExplorer(cv, t) {
            MGU22.drawMgu22Shell(cv, t, 'SOME/IP catalog explorer', 'list_devices');
            if (!catalogAnalysis) {
                MGU22.drawDrawerCard(cv, t, 284, 118, 1264, 326, { glow: true });
                MGU22.drawIcon(cv, 'list_devices', 344, 240, 52, t.accent2);
                cv.text('No catalog has been analyzed yet.', 392, 232, 26, t.text, { font: 'bold' });
                cv.text('Open Catalog grabber and capture someip-interfaces.json to get started.', 392, 272, 19, t.dim);
                cv.text('The explorer is schema-tolerant and reports raw keys, paths, and identifiers.', 392, 306, 17, withAlpha(t.dim, 0.85));
                MGU22.drawFooterNotice(cv, t, 'Structural overview only · IDs and meanings are not inferred, and nothing is written to the vehicle.', 'neutral');
                return;
            }
            const s = catalogAnalysis.stats;
            MGU22.drawMetricCard(cv, t, 284, 118, 224, 96, 'Objects', s.objects, '');
            MGU22.drawMetricCard(cv, t, 524, 118, 224, 96, 'Arrays', s.arrays, '');
            MGU22.drawMetricCard(cv, t, 764, 118, 224, 96, 'Values', s.scalarValues, '');
            MGU22.drawMetricCard(cv, t, 1004, 118, 224, 96, 'Depth', s.maxDepth, '');
            MGU22.drawStatusPill(cv, t, 1244, 148, 304, 'Candidate records: ' + catalogAnalysis.recordCount, 'available', 'list_devices');

            MGU22.drawDrawerCard(cv, t, 284, 226, 1264, 218, { alpha: 0.74 });
            MGU22.drawSectionLabel(cv, t, 304, 250, 'Common keys');
            const keys = catalogAnalysis.commonKeys.slice(0, 10).map((x) => x.key + ' (' + x.count + ')').join('   ·   ');
            cv.text(keys.slice(0, 115), 304, 276, 16, t.text);
            MGU22.drawSectionLabel(cv, t, 304, 308, 'Discovered objects');
            catalogAnalysis.records.slice(0, 4).forEach((r, i) => {
                const ids = r.identifiers.map((x) => x.key + '=' + x.value).join(', ');
                cv.text((i + 1) + '. ' + String(r.label).slice(0, 44) + '  ' + (ids || r.path).slice(0, 82),
                    304, 336 + i * 24, 15, t.text);
            });
            MGU22.drawFooterNotice(cv, t, 'Structural overview only · IDs and meanings are not inferred, and nothing is written to the vehicle.', 'warning');
        }

        function drawAbout(cv, t) {
            MGU22.drawMgu22Shell(cv, t, 'System information', 'info');

            // Hero identity card
            MGU22.drawDrawerCard(cv, t, 284, 118, 1264, 108, { glow: true, highlight: true });
            MGU22.drawIcon(cv, 'vehicle_status', 342, 172, 54, t.accent2);
            cv.text('2.5 Zone Climate', 392, 158, 32, t.text, { font: 'bold' });
            cv.text('Target: G31 LCI SA 534 · IHKA4 0x78 (IHKA_G05 / 0F2830) · PN 64115B3ED63 / 64115B79352',
                392, 188, 17, t.textFocused);
            cv.text('Build 0.2.0 · Rear stratification damper service programme (A122/0x17: 31 01 / 31 02 / 31 03)',
                392, 212, 15, t.dim);

            // Left: detected vehicle & VIN
            MGU22.drawDrawerCard(cv, t, 284, 238, 520, 206, { alpha: 0.74 });
            MGU22.drawSectionLabel(cv, t, 304, 264, 'Detected vehicle');
            const statusLabels = {
                waiting: 'WAITING',
                scanning: 'SCANNING ECUS',
                'reading-vin': 'READING VIN',
                identified: 'IDENTIFIED',
                discovered: 'ECUS FOUND · VIN NOT READ',
                unavailable: 'TASU UNAVAILABLE',
                error: 'IDENTIFICATION ERROR'
            };
            const profileStatus = vehicleProfile.status || 'waiting';
            MGU22.drawStatusPill(cv, t, 304, 278, 340,
                statusLabels[profileStatus] || profileStatus,
                profileStatus === 'identified' ? 'live' : profileStatus === 'error' ? 'error' : 'waiting',
                'vehicle_status');

            MGU22.drawSectionLabel(cv, t, 304, 344, 'VIN');
            cv.text(vehicleProfile.vin || 'Not available', 304, 376, 22,
                vehicleProfile.vin ? t.text : t.dim, { font: vehicleProfile.vin ? 'bold' : 'label' });
            if (vehicleProfile.vinEcu !== null && vehicleProfile.vinEcu !== undefined) {
                cv.text('Read from ' + (ECU[vehicleProfile.vinEcu] || ('ECU 0x' + vehicleProfile.vinEcu.toString(16).toUpperCase())),
                    304, 404, 14, t.dim);
            }

            // Right: ECU inventory & rear damper signal chain
            MGU22.drawDrawerCard(cv, t, 820, 238, 728, 206, { alpha: 0.74 });
            const units = vehicleProfile.units || [];
            const fmtUnit = (unit) => {
                const hex = '0x' + Number(unit.address).toString(16).toUpperCase().padStart(2, '0');
                const id = unit.sgbd || unit.sgbdIndex || ECU[unit.address] || 'ECU';
                return hex + ' ' + id;
            };
            const row1 = units.slice(0, 3).map(fmtUnit).join('   ·   ');
            const row2 = units.slice(3, 6).map(fmtUnit).join('   ·   ');
            MGU22.drawSectionLabel(cv, t, 840, 264, 'ECU inventory · ' + units.length + ' detected');
            cv.text(row1 || 'No ECU inventory yet', 840, 292, 15, units.length ? t.text : t.dim, { font: units.length ? 'bold' : 'label' });
            if (row2) cv.text(row2, 840, 316, 15, t.text, { font: 'bold' });
            if (vehicleProfile.error) {
                cv.text(String(vehicleProfile.error).slice(0, 88), 840, 346, 14, t.warn);
            } else {
                cv.text('Rear damper loop: B58 -> BDC_BODY3 (0x40) -> IK_CAN -> IHKA4 (0x78) -> LIN #15',
                    840, 350, 14, t.textFocused);
                cv.text('SVT ref: HWEL 000051C7 · SWFL 000051C4 · CAFD 000051C9 · S15A-24-07-530',
                    840, 376, 13, t.dim);
            }
            cv.text('UDS: 22 F1 50/F1 90 identification + live 0x31 A122/17 damper control (auto 3E 00 keep-alive).',
                840, 412, 14, t.dim);

            MGU22.drawFooterNotice(cv, t,
                'Live IHKA4 damper control unlocks automatically once 0x78 IHKA_G05 (0F2830) is confirmed · 0x64 SYNC double-gated',
                'neutral');
        }

        function drawCatalogGrabber(cv, t) {
            MGU22.drawMgu22Shell(cv, t, 'SOME/IP catalog', 'download');

            MGU22.drawDrawerCard(cv, t, 284, 118, 1264, 96, { alpha: 0.74 });
            MGU22.drawIcon(cv, 'download', 330, 166, 36, t.accent2);
            MGU22.drawSectionLabel(cv, t, 366, 144, 'System file');
            cv.text(DEFAULT_SOURCE, 366, 174, 21, t.text, { font: 'bold' });
            cv.text('The original file is copied unchanged to the app data directory.', 366, 198, 15, t.dim);

            MGU22.drawDrawerCard(cv, t, 284, 226, 1264, 218, { alpha: 0.74 });
            if (catalogBusy) {
                cv.text('Reading and validating catalog…', 308, 336, 25, t.accent, { font: 'bold' });
            } else if (!catalogResult) {
                cv.text('No catalog captured yet. Select "Catalog" to begin.', 308, 336, 22, t.dim);
            } else if (catalogResult.error) {
                MGU22.drawStatusPill(cv, t, 308, 248, 210, 'Grab failed', 'error', 'warning');
                cv.text(catalogResult.error.slice(0, 110), 308, 316, 18, t.warn);
                cv.text('Check file permissions and the source path on the head unit.', 308, 352, 16, t.dim);
            } else {
                MGU22.drawStatusPill(cv, t, 308, 248, 260, 'Capture successful', 'available', 'download');
                cv.text('Size: ' + catalogResult.bytes + ' bytes', 308, 308, 19, t.text);
                cv.text('Top-level entries: ' + catalogResult.rootEntries, 640, 308, 19, t.text);
                cv.text('SHA-256: ' + catalogResult.sha256.slice(0, 32) + '…', 308, 344, 16, t.dim);
                cv.text('Saved: ' + catalogResult.outputPath, 308, 382, 15, t.text);
                cv.text('Metadata: ' + catalogResult.metadataPath, 308, 412, 15, t.dim);
            }
            MGU22.drawFooterNotice(cv, t, 'Read-only operation · the source file is never modified', 'neutral');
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
            if (page === 0) drawRear(cv, theme);
            else if (page === 1) drawStatus(cv, theme);
            else if (page === 2) drawAbout(cv, theme);
            else if (page === 3) drawCatalogGrabber(cv, theme);
            else if (page === 4) drawSomeipExplorer(cv, theme);
            else drawIhkaActuator(cv, theme);
            MGU22.drawSelectionRail(cv, theme, PAGE_ITEMS, page, setPage);
            const snap = ihkaActuator.getSnapshot();
            const eligible = isEligibleIhka(vehicleProfile);
            const badges = snap.overrideActive
                ? [{ text: 'DAMPER ' + snap.lastRequestedPosition + '%', color: 'warn' }]
                : ihkaLocked
                    ? [{ text: 'LOCKED', color: 'warn' }]
                    : ihkaSyncArmed
                        ? [{ text: 'SYNC ARMED', color: 'warn' }]
                        : eligible
                            ? [{ text: 'IHKA4 LIVE', color: 'ok' }]
                            : ihkaUnit()
                                ? [{ text: 'INELIGIBLE', color: 'warn' }]
                                : [{ text: 'SCANNING', color: 'accent' }];
            G.frame(cv, theme, [], -1, badges);
            await ui.image('MAIN_GFX', cv);
        }

        function setPage(next) {
            page = (next + PAGES.length) % PAGES.length;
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

        function armIhkaTest() {
            if (ihkaBusy) return;
            // Explicit recovery after an NRC/timeout lockout, or fresh arm for 0x64 SYNC.
            const wasLocked = ihkaLocked;
            ihkaLocked = false;
            ihkaLockReason = '';
            if (wasLocked) {
                ihkaSyncArmed = false;
                ihkaLastResult = 'Lock cleared · rear damper live control ready';
                log.warn('IHKA4 rear damper lockout recovered by user');
                return render();
            }
            if (!isEligibleIhka(vehicleProfile)) {
                ihkaSyncArmed = false;
                ihkaLastResult = 'Blocked: exact IHKA_G05 (0F2830) at 0x78 is required';
                return render();
            }
            if (!ihkaOrdinaryPositionSent) {
                ihkaSyncArmed = false;
                ihkaLastResult = 'SYNC requires a 0%, 35% or 70% position command first (ACK not required)';
                return render();
            }
            ihkaSyncArmed = true;
            ihkaLastResult = 'SYNC (0x64) armed — press SYNC to run damper calibration';
            log.warn('IHKA4 SYNC (0x64) armed by user; target ECU 0x78, routine A122/17');
            return render();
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

        function updateIhkaTemperatureFromX(x, track) {
            if (ihkaBusy || ihkaLocked) return;
            const tr = track || MGU22.LAYOUT.ihkaTrack;
            const ratio = Math.max(0, Math.min(1, (x - tr.left) / (tr.right - tr.left)));
            const halfDegreeIndex = Math.round(ratio * 24);
            ihkaTemperatureC = 16 + halfDegreeIndex * 0.5;
            const mapped = temperatureToPosition(ihkaTemperatureC);
            ihkaLastResult = 'Target ' + ihkaTemperatureC.toFixed(1) + ' °C -> ' + mapped.percent + '% (pending send)';
            render();
        }

        function nudgeIhkaTemperature(deltaC) {
            if (ihkaBusy || ihkaLocked) return;
            if (!isEligibleIhka(vehicleProfile)) {
                ihkaLastResult = 'Blocked: exact IHKA_G05 (0F2830) at 0x78 is required';
                render();
                return;
            }
            const next = Math.max(16, Math.min(28, Math.round((ihkaTemperatureC + deltaC) * 2) / 2));
            ihkaTemperatureC = next;
            const mapped = temperatureToPosition(ihkaTemperatureC);
            ihkaLastResult = 'Target ' + ihkaTemperatureC.toFixed(1) + ' °C -> ' + mapped.percent + '% (500 ms debounce)';
            render();
            scheduleIhkaTemperature();
        }

        function commandPresetPosition(percent) {
            if (ihkaBusy || ihkaLocked) return;
            if (!isEligibleIhka(vehicleProfile)) {
                ihkaLastResult = 'Blocked: exact IHKA_G05 (0F2830) at 0x78 is required';
                render();
                return;
            }
            if (ihkaDebounce !== null) {
                clearTimeout(ihkaDebounce);
                ihkaDebounce = null;
            }
            ihkaTemperatureC = positionToTemperatureC(percent);
            return sendIhkaTemperature();
        }

        function scheduleIhkaTemperature() {
            if (ihkaDebounce !== null) clearTimeout(ihkaDebounce);
            if (ihkaBusy || ihkaLocked) {
                render();
                return;
            }
            ihkaDebounce = setTimeout(() => {
                ihkaDebounce = null;
                if (!ihkaTouching) sendIhkaTemperature();
            }, 500);
        }

        async function sendIhkaTemperature() {
            if (ihkaBusy || ihkaLocked) return;
            if (!isEligibleIhka(vehicleProfile)) {
                ihkaLastResult = 'Blocked: exact IHKA_G05 (0F2830) at 0x78 is required';
                await render();
                return;
            }
            const target = temperatureToPosition(ihkaTemperatureC);
            ihkaSyncArmed = false;
            ihkaBusy = true;
            ihkaLocked = true;
            ihkaLockReason = 'Waiting for IHKA4 acknowledgement';
            ihkaLastResult = 'TX 31 01 A1 22 17 ' + target.byte.toString(16).padStart(2, '0').toUpperCase() +
                ' (' + target.temperatureC.toFixed(1) + ' °C -> ' + target.percent + '%)';
            await render();
            try {
                const result = await ihkaActuator.setPosition(vehicleProfile, target.percent);
                // A reference command is considered issued once the UDS transaction
                // returns, even if the ECU's positive ACK is absent or non-standard.
                // SYNC still requires an explicit user arm after this reference command.
                if (isSyncReferencePosition(target.percent)) ihkaOrdinaryPositionSent = true;
                if (result.status === 'accepted') {
                    ihkaLocked = false;
                    ihkaLockReason = '';
                    ihkaLastResult = 'Accepted · RX ' + (result.rxHex || formatHexBytes(result.bytes)) +
                        (result.sessionEscalated ? ' (ext sess)' : '');
                } else {
                    // A missing/unexpected positive reply is telemetry, not a control lockout.
                    // Keep the slider available so the driver can issue the next setpoint.
                    ihkaLocked = false;
                    ihkaLockReason = '';
                    ihkaLastResult = result.status === 'rejected'
                        ? 'NRC 0x' + result.nrc.toString(16).padStart(2, '0').toUpperCase() +
                          ' (' + nrcLabel(result.nrc) + ') · next command remains available'
                        : 'No positive response (' + result.status + ') · next command remains available';
                }
                log.info('IHKA4 damper target ' + target.temperatureC + ' °C (' + target.percent + '%): ' + JSON.stringify(result));
            } catch (error) {
                ihkaLocked = false;
                ihkaLockReason = '';
                ihkaLastResult = 'Request failed (control remains available): ' + String(error && error.message || error);
                log.warn('IHKA4 damper target: ' + ihkaLastResult);
            } finally {
                ihkaBusy = false;
                await render();
            }
        }

        async function sendIhkaPosition(position) {
            if (ihkaBusy || ihkaLocked) return;
            if (position === 'SYNC' && (!ihkaOrdinaryPositionSent || !ihkaSyncArmed)) {
                ihkaSyncArmed = false;
                ihkaLastResult = !ihkaOrdinaryPositionSent
                    ? 'SYNC blocked: first send a 0%, 35% or 70% reference position (ACK not required)'
                    : 'SYNC blocked: press Arm SYNC before invoking SYNC';
                await render();
                return;
            }
            ihkaSyncArmed = false;
            if (!isEligibleIhka(vehicleProfile)) {
                ihkaLastResult = 'Blocked: discovered IHKA_G05 (0F2830) at 0x78 is required';
                await render();
                return;
            }
            ihkaBusy = true;
            ihkaLocked = true;
            ihkaLockReason = 'Waiting for IHKA4 acknowledgement';
            ihkaLastResult = 'Request: ' + (position === 'SYNC' ? 'SYNC (0x64)' : position + '%');
            await render();
            try {
                const result = await ihkaActuator.setPosition(vehicleProfile, position);
                // Record reference-position dispatch independently of ACK parsing.
                if (isSyncReferencePosition(position)) ihkaOrdinaryPositionSent = true;
                if (result.status === 'accepted') {
                    ihkaLocked = false;
                    ihkaLockReason = '';
                    ihkaLastResult = (position === 'SYNC' ? 'SYNC accepted · RX ' : 'Accepted · RX ') +
                        formatHexBytes(result.bytes);
                } else if (result.status === 'rejected') {
                    ihkaLocked = false;
                    ihkaLockReason = '';
                    ihkaLastResult = 'NRC 0x' + result.nrc.toString(16).padStart(2, '0').toUpperCase() +
                        ' (' + nrcLabel(result.nrc) + ') · next command remains available';
                } else {
                    ihkaLocked = false;
                    ihkaLockReason = '';
                    ihkaLastResult = 'No positive response (' + result.status + ') · next command remains available';
                }
                log.info('IHKA4 RoutineControl result: ' + JSON.stringify(result));
            } catch (error) {
                ihkaLocked = false;
                ihkaLockReason = '';
                ihkaLastResult = 'Request failed (control remains available): ' + String(error && error.message || error);
                log.warn('IHKA4 RoutineControl: ' + ihkaLastResult);
            } finally {
                ihkaBusy = false;
                await render();
            }
        }

        async function stopIhkaOverride() {
            if (ihkaBusy) return;
            if (ihkaDebounce !== null) {
                clearTimeout(ihkaDebounce);
                ihkaDebounce = null;
            }
            if (!isEligibleIhka(vehicleProfile)) {
                ihkaActuator.stopKeepAlive();
                ihkaSyncArmed = false;
                ihkaLastResult = 'Blocked: discovered IHKA_G05 (0F2830) at 0x78 is required';
                await render();
                return;
            }
            ihkaBusy = true;
            ihkaSyncArmed = false;
            ihkaLastResult = 'TX 31 02 A1 22 17 (StopRoutine · returning damper to IHKA4 / B58 auto)…';
            await render();
            try {
                const result = await ihkaActuator.stopRoutine(vehicleProfile);
                if (result.status === 'accepted') {
                    ihkaLocked = false;
                    ihkaLockReason = '';
                    ihkaLastResult = 'Released to IHKA4 / B58 auto · RX ' + formatHexBytes(result.bytes) +
                        (result.sessionRestored ? ' + 10 01' : '');
                } else if (result.status === 'rejected') {
                    ihkaLocked = true;
                    ihkaLockReason = 'StopRoutine rejected · NRC 0x' + result.nrc.toString(16).padStart(2, '0').toUpperCase() +
                        ' (' + nrcLabel(result.nrc) + ')';
                    ihkaLastResult = ihkaLockReason;
                } else {
                    ihkaLocked = true;
                    ihkaLockReason = 'StopRoutine no valid reply · ' + result.status;
                    ihkaLastResult = ihkaLockReason;
                }
                log.info('IHKA4 StopRoutine result: ' + JSON.stringify(result));
            } catch (error) {
                ihkaLocked = true;
                ihkaLockReason = 'StopRoutine failed · press Recover';
                ihkaLastResult = 'StopRoutine failed: ' + String(error && error.message || error);
                log.warn('IHKA4 StopRoutine: ' + ihkaLastResult);
            } finally {
                ihkaBusy = false;
                await render();
            }
        }

        async function readIhkaResult() {
            if (ihkaBusy) return;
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
                    ihkaLastResult = 'IHKA4 ready · drag scale or tap preset (16.0–28.0 °C / 0–70%)';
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

        // In ID7 full-screen mgu-render/1 mode, page navigation lives in both
        // the top header tabs and the OEM SelectionBar rail; hiding BTN_PAGE_PREV
        // keeps the 1920px slim button bar unclipped for Catalog / Auto / Arm SYNC / SYNC.
        if (typeof ctx.hideButton === 'function') ctx.hideButton('BTN_PAGE_PREV');

        ui.onClick('BTN_PAGE', () => setPage(page + 1));
        ui.onClick('BTN_PAGE_PREV', () => setPage(page - 1));
        ui.onClick('BTN_GRAB_CATALOG', runCatalogGrab);
        ui.onClick('BTN_IHKA_ARM', armIhkaTest);
        ui.onClick('BTN_IHKA_STOP', stopIhkaOverride);
        ui.onClick('BTN_IHKA_SYNC', () => sendIhkaPosition('SYNC'));
        ctx.onTab((index) => { if (index !== page) setPage(index); });
        if (ctx.settings && typeof ctx.settings.onChange === 'function') {
            ctx.settings.onChange((key) => { if (key === 'theme') render(); });
        }
        ctx.onTouch((phase, x, y) => {
            const activeTrack = page === 5
                ? MGU22.LAYOUT.ihkaTrack
                : (page === 0 ? MGU22.LAYOUT.rearTrack : null);
            if (!activeTrack) {
                if (ihkaTouching && phase === 3) { ihkaTouching = false; ihkaTouchPage = -1; }
                return false;
            }
            if (phase === 1) {
                if (y < activeTrack.y - 26 || y > activeTrack.y + 24 ||
                    x < activeTrack.left - 24 || x > activeTrack.right + 24 ||
                    ihkaBusy || ihkaLocked) {
                    return false;
                }
                ihkaTouching = true;
                ihkaTouchPage = page;
                updateIhkaTemperatureFromX(x, activeTrack);
                return true;
            }
            if (!ihkaTouching) return false;
            const lockedTrack = ihkaTouchPage === 0 ? MGU22.LAYOUT.rearTrack : MGU22.LAYOUT.ihkaTrack;
            if (phase === 2) {
                updateIhkaTemperatureFromX(x, lockedTrack);
                return true;
            }
            if (phase === 3) {
                updateIhkaTemperatureFromX(x, lockedTrack);
                ihkaTouching = false;
                ihkaTouchPage = -1;
                scheduleIhkaTemperature();
                return true;
            }
            return true;
        });

        if (typeof process !== 'undefined' && process && typeof process.once === 'function') {
            process.once('beforeExit', () => ihkaActuator.dispose());
        }

        ctx.loop('MAIN', 4, render);
        render().then(() => log.info('2.5 Zone Climate 0.2.0 ready (standalone MGU22 ID7 + live IHKA4 A122/17 damper control)'))
            .catch((error) => log.warn('first render: ' + (error && error.message || error)));
    }
});
