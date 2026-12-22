'use strict';

const assert = require('assert');
const assets = require('../mgu22_assets');
const MGU22 = require('../mgu22_theme');

// 1. Verify Study 1 GPU atlas limits (gfx.c: ATLAS_W/2 = 1024, shelf budget <= 512)
['surfaces', 'icons'].forEach((kind) => {
    const atlas = assets.getAtlas(kind);
    assert(atlas, 'missing atlas ' + kind);
    assert(atlas.atlasW > 0 && atlas.atlasW <= 1024, kind + ' width exceeds 1024: ' + atlas.atlasW);
    assert(atlas.atlasH > 0 && atlas.atlasH <= 512, kind + ' height exceeds 512: ' + atlas.atlasH);
    assert.strictEqual(atlas.alpha.length, atlas.atlasW * atlas.atlasH, kind + ' alpha byte length mismatch');

    const names = Object.keys(atlas.sprites);
    assert(names.length > 0, kind + ' has no sprites');
    names.forEach((name) => {
        const sp = atlas.sprites[name];
        const x = sp[0], y = sp[1], w = sp[2], h = sp[3];
        assert(x >= 1 && y >= 1, kind + '.' + name + ' missing >=1px left/top gutter');
        assert(x + w + 1 <= atlas.atlasW && y + h + 1 <= atlas.atlasH,
            kind + '.' + name + ' missing >=1px right/bottom gutter');
        // Verify non-empty alpha content
        let nonZero = 0;
        for (let py = y; py < y + h; py++) {
            for (let px = x; px < x + w; px++) {
                if (atlas.alpha[py * atlas.atlasW + px] > 0) nonZero++;
            }
        }
        assert(nonZero > 0, kind + '.' + name + ' is completely transparent');
    });
});

// 2. Verify all 24 OEM AssetDB icons are present and square
const expectedIcons = [
    'rear_seat', 'fan', 'fan_filled', 'ac', 'auto', 'sync', 'air_dist', 'recirc',
    'fresh_air', 'air_quality', 'seat_heat', 'seat_heat_dist', 'temp', 'minus',
    'plus', 'arrow_up', 'arrow_down', 'vehicle_status', 'info', 'download',
    'list_devices', 'wrench', 'lock', 'warning'
];
const iconAtlas = assets.getAtlas('icons');
expectedIcons.forEach((name) => {
    const sp = iconAtlas.sprites[name];
    assert(sp, 'missing OEM icon: ' + name);
    assert.strictEqual(sp[2], sp[3], 'icon ' + name + ' must be square for uniform OP.GLYPHS scaling');
});

// 3. Verify OEM My Modes themes and legacy aliases
assert.strictEqual(MGU22.resolveTheme('mgu22_personal').stageB1, '#020810');
assert.strictEqual(MGU22.resolveTheme('mgu22_sport').stageB2, '#141a42');
assert.strictEqual(MGU22.resolveTheme('mgu22_efficient').sliderS1, '#4ba2c3');
assert.strictEqual(MGU22.resolveTheme('mgu22_expressive').primaryMode, '#fffd50');
assert.strictEqual(MGU22.resolveTheme('ice').key, 'mgu22_personal');
assert.strictEqual(MGU22.resolveTheme('m_red').key, 'mgu22_sport');
assert.strictEqual(MGU22.resolveTheme('m_tricolour').key, 'mgu22_efficient');
assert.strictEqual(MGU22.resolveTheme('amber').key, 'mgu22_expressive');
assert.strictEqual(MGU22.SEMANTIC.cold, '#2a88f3');
assert.strictEqual(MGU22.SEMANTIC.hot, '#ff3031');

// 4. Verify uniform-aspect parity on software fallback (_blit) and zero OP.IMAGE dependency
const blits = [];
const mockCanvas = {
    w: 1600,
    h: 520,
    targets: [],
    fillRect: () => {},
    gradientRect: () => {},
    roundRect: () => {},
    strokeRoundRect: () => {},
    card: () => {},
    quad: () => {},
    text: () => 0,
    target: function (x, y, w, h, fn, key) { this.targets.push({ x, y, w, h, key }); },
    _blit: function (atlas, gx, gy, gw, gh, dx, dy, scale) {
        blits.push({ family: atlas.family, gw, gh, scale });
    }
};

const theme = MGU22.resolveTheme('mgu22_personal');
MGU22.drawMgu22Shell(mockCanvas, theme, 'Rear climate', 'rear_seat', { showFooter: false });
MGU22.drawSelectionRail(mockCanvas, theme, [
    { label: 'Climate', shortLabel: 'Climate', icon: 'rear_seat' },
    { label: 'Debug', shortLabel: 'Debug', icon: 'wrench' }
], 0, () => {});
MGU22.drawClimateChromeTile(mockCanvas, theme, 370, 382, null, 'MAX A/C', '', true, theme.cold, {
    scale: 1.5, key: 'btn_max_ac', onClick: () => {}
});
MGU22.drawClimateChromeTile(mockCanvas, theme, 653, 382, null, 'MAX HEAT', '', false, theme.hot, {
    scale: 1.5, disabled: true, key: 'btn_max_heat', onClick: () => {}
});
MGU22.drawClimateChromeTile(mockCanvas, theme, 1219, 382, 'rear_seat', 'REAR CLIMA', '', true, theme.cursorA1, {
    scale: 1.5, key: 'btn_rear_clima', onClick: () => {}
});

assert(blits.length >= 18, 'expected OEM surface & icon blits, got ' + blits.length);
assert.strictEqual(mockCanvas.targets.length, 4, 'expected 2 SelectionBar + 2 active chrome tile targets (disabled tile omitted)');
assert.strictEqual(mockCanvas.targets[2].key, 'btn_max_ac');
assert.strictEqual(mockCanvas.targets[3].key, 'btn_rear_clima');

// 5. Verify segmented gradient colors (cold blue -> neutral -> hot red, active vs inactive)
const cCold = MGU22.segmentGradientColor(0, true, false);
const cMid = MGU22.segmentGradientColor(0.5, true, false);
const cHot = MGU22.segmentGradientColor(1, true, false);
const cDim = MGU22.segmentGradientColor(0, false, false);
assert(cCold[2] > cCold[0] && cCold[3] >= 230, 'cold segment must be vivid blue: ' + JSON.stringify(cCold));
assert(cHot[0] > cHot[2] && cHot[3] >= 230, 'hot segment must be vivid red: ' + JSON.stringify(cHot));
assert(Math.abs(cMid[0] - cMid[2]) < 40, 'mid segment must be neutral: ' + JSON.stringify(cMid));
assert(cDim[3] < 150, 'inactive segment must be visibly dimmed: ' + JSON.stringify(cDim));

// Check every surface sprite used in shell has exact uniform scale (w/gw === h/gh)
const surf = assets.getAtlas('surfaces').sprites;
const aspectChecks = [
    ['stage_glow', 1600, 520],
    ['stage_spot_a', 1600, 520],
    ['stage_spot_b', 1600, 520],
    ['panel_b', MGU22.LAYOUT.panel.w, MGU22.LAYOUT.panel.h],
    ['panel_r', MGU22.LAYOUT.panel.w, MGU22.LAYOUT.panel.h],
    ['selbar_b', MGU22.LAYOUT.rail.w, MGU22.LAYOUT.rail.h],
    ['selbar_r', MGU22.LAYOUT.rail.w, MGU22.LAYOUT.rail.h],
    ['selbar_shadow', 48, MGU22.LAYOUT.rail.h],
    ['panel_shadow_l', 48, MGU22.LAYOUT.panel.h],
    ['panel_shadow_r', 48, MGU22.LAYOUT.panel.h],
    ['panel_edge_v_g', 2, MGU22.LAYOUT.panel.h],
    ['panel_edge_v_r', 2, MGU22.LAYOUT.panel.h],
    ['panel_edge_h_g', 660, 2],
    ['panel_edge_h_r', 660, 2],
    ['cursor_wash', 208, 56],
    ['climate_btn_body', 162, 58],
    ['climate_btn_rim', 162, 58],
    ['climate_btn_body', 243, 87],
    ['climate_btn_rim', 243, 87]
];
aspectChecks.forEach((chk) => {
    const sp = surf[chk[0]];
    assert(sp, 'missing surface sprite ' + chk[0]);
    const sx = chk[1] / sp[2];
    const sy = chk[2] / sp[3];
    assert(Math.abs(sx - sy) < 1e-6,
        'non-uniform scale on ' + chk[0] + ': sx=' + sx + ' sy=' + sy);
});

// 6. Verify custom 140x140 RGBA app tile icon (root + store copy)
const fs = require('fs');
const path = require('path');
const rootIcon = fs.readFileSync(path.join(__dirname, '..', 'icon.png'));
const storeIcon = fs.readFileSync(path.join(__dirname, '..', 'store', 'icon.png'));
assert(rootIcon.equals(storeIcon), 'icon.png and store/icon.png must match byte-for-byte');
assert.strictEqual(rootIcon.slice(0, 8).toString('hex'), '89504e470d0a1a0a', 'icon.png must be a valid PNG');
assert.strictEqual(rootIcon.readUInt32BE(16), 140, 'icon.png width must be 140 px');
assert.strictEqual(rootIcon.readUInt32BE(20), 140, 'icon.png height must be 140 px');
assert.strictEqual(rootIcon[25], 6, 'icon.png must be RGBA (color type 6)');

console.log('mgu22_oem_ui.test.js: all checks passed (' + blits.length + ' OEM blits + 140x140 RGBA icon verified)');
