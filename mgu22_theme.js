'use strict';
/**
 * BMW MGU22 (iDrive 8) visual system for 2.5 Zone Climate.
 *
 * Combines:
 * - Exact OEM My Modes color palettes decoded from
 *   swfk_0000a6b1_007_023_004/rootfs/id8/widget/colorregistry_*.pbc
 * - Exact OEM layout proportions decoded from
 *   display_3to1/widget/constregistry.pbconst (2880x960 -> 1600x520)
 * - Genuine OEM alpha-mask atlases (StageBackground, PanelBasic, SelectionBar,
 *   climate_slider_round_button, and 24 AssetDB icons) rendered via OP.GLYPHS
 *   (M.ATLAS) and cached in GPU FBO layers (G.layer) for 60 fps parity across
 *   mgu-render/1, mgu-renderd, canvas.js software PNG fallback, and WASM emu.
 *
 * Strict Node.js 8 syntax.
 */
const assets = require('./mgu22_assets');

function optionalRequire(id) {
    try { return require(id); } catch (e) { return null; }
}

const rec = optionalRequire('./kit/record');
const canvasMod = optionalRequire('./kit/canvas');
const gaugesMod = optionalRequire('./kit/gauges');

function fallbackWithAlpha(hex, a) {
    const s = String(hex || '#ffffff').replace('#', '');
    const r = parseInt(s.slice(0, 2), 16) || 0;
    const g = parseInt(s.slice(2, 4), 16) || 0;
    const b = parseInt(s.slice(4, 6), 16) || 0;
    const al = Math.max(0, Math.min(255, Math.round(a * 255)));
    return [r, g, b, al];
}

const withAlpha = (canvasMod && canvasMod.withAlpha) || fallbackWithAlpha;

/**
 * Confirmed OEM layout constants from display_3to1/widget/constregistry.pbconst
 * (2880x960 CID; app_area = 0,76,2880,764; ClimateArea = 120; Statusbar = 76).
 */
const OEM_CONSTANTS = {
    mainSceneWidth: 2880,
    mainSceneHeight: 960,
    statusbarHeight: 76,
    climateAreaHeight: 120,
    backAreaWidth: 288,
    functionbarWidth: 612,
    panelCornerSizeZ: 300,
    panelCornerAngleRatio: 275 / 300,
    selectionBarCornerSizeZ: 400,
    selectionBarElementHeight: 170,
    panelNavTransparency: 0.2,
    selectionBarNavTransparency: 0.45,
    fontSizeClimateTemp: 58,
    fontSizeSelectionBar: 33
};

/**
 * Logical MGU 1600x520 shell geometry preserving OEM MGU22 spatial hierarchy
 * (leaves y=0..36 free for G.frame() tab strip when cv.chrome is absent).
 */
const LAYOUT = {
    W: 1600,
    H: 520,
    rail: { x: 20, y: 44, w: 220, h: 464, itemX: 28, itemW: 204, itemH: 60, itemGap: 8, topPad: 28 },
    panel: { x: 256, y: 44, w: 1320, h: 464, headerH: 60, footerY: 458, footerH: 50, padX: 28 },
    rearTrack: { left: 324, right: 1508, y: 286, boxX: 296, boxY: 248, boxW: 1240, boxH: 88 },
    ihkaTrack: { left: 324, right: 1140, y: 250 }
};

/**
 * Semantic OEM colors from colorregistry_Text.pbc (shared across My Modes).
 */
const SEMANTIC = {
    cold: '#2a88f3',          // Text_Climate_Cold
    hot: '#ff3031',           // Text_Climate_Hot
    ok: '#a8ff00',            // Text_CCM_ok / Icon_Ok
    okSoft: '#6ad97d',        // softened readable status pill green
    warn: '#ffd200',          // Text_CCM_regular
    crit: '#ff3031',          // Text_CCM_critical / Text_Climate_Hot
    info: '#84969c',          // Text_Info
    climateSmall: '#c1c8cb',  // Climate_Info_Small
    drawerB1: '#2d3640',      // ID8_2_Content_Climate_Drawer_B1
    drawerB2: '#242b33',      // ID8_2_Content_Climate_Drawer_B2
    drawerB3: '#181d26',      // ID8_2_Content_Climate_Drawer_B3
    drawerE1: '#3b4e64',      // ID8_2_Content_Climate_Drawer_E1
    drawerE2: '#cfe7ff',      // ID8_2_Content_Climate_Drawer_E2
    drawerE3: '#586c82',      // ID8_2_Content_Climate_Drawer_E3
    drawerE4: '#7d97b4',      // ID8_2_Content_Climate_Drawer_E4
    sliderGrid: '#202738',    // ID8_2_Content_Climate_Slider_Grid
    climateFrame3: '#55606b', // ID8_2_Content_Climate_Frame_CF3
    climateFrame4: '#9fa9b2', // ID8_2_Content_Climate_Frame_CF4
    inactive: '#84969c',      // ID8_2_Content_Climate_inactive_C1
    selBarS1: '#1d2838',      // Content_Panel_SelectionBar_S1
    selBarS2: '#92a5ba',      // Content_Panel_SelectionBar_S2
    selBarS3: '#0e151e',      // Content_Panel_SelectionBar_S3
    cornerL1: '#101317',      // Content_Panel_Triangle_Left_T1
    cornerL2: '#010306',      // Content_Panel_Triangle_Left_T2
    cornerR1: '#161a20',      // Content_Panel_Triangle_Right_T1
    cornerR2: '#050607',      // Content_Panel_Triangle_Right_T2
    climateAreaBg: '#030613'  // Content_Panel_ClimateArea_Panel
};

/**
 * Exact OEM My Modes palettes from colorregistry_{Adaptive,Sport,Efficiency,Joy,Relax}.pbc
 * and colorregistry_Text_{Adaptive,Sport}.pbc.
 */
const OEM_MODES = {
    mgu22_personal: {
        key: 'mgu22_personal',
        name: 'ID8 Personal',
        modeLabel: 'PERSONAL',
        bg: '#020810',
        stageB1: '#020810', stageB2: '#3a577a', stageB3: '#b1caf3',
        stageB4: '#d9e1f1', stageB5: '#3c6c9d', stageB6: '#afd7ff',
        panelP1: '#151c25', panelP2: '#1b232e', panelP3: '#212b39',
        edgeE1: '#2c3137', edgeE2: '#cfe7ff', edgeE3: '#3b4e64',
        edgeE6: '#586c82', edgeE7: '#7d97b4',
        cursorL: '#ffffff', cursorA0: '#fff5e8', cursorA1: '#ffd9a8', cursorA2: '#8a5b60', cursorA4: '#2b3854',
        sliderS1: '#b36f6f', sliderS2: '#ffebc7', sliderS3: '#99a6b0',
        primaryMode: '#fff2d9',
        text: '#ffffff',
        textPrimary: '#ffcba8',
        textSecondary: '#c39d83',
        textFocused: '#a3e3ff',
        textFocusedSec: '#57aee0',
        dim: '#96a2a9',
        off: '#6f7d82',
        accent: '#a3e3ff',
        accent2: '#ffd9a8',
        sel: '#ffd9a8',
        selText: '#ffffff',
        ok: SEMANTIC.okSoft,
        warn: SEMANTIC.warn,
        crit: SEMANTIC.crit,
        cold: SEMANTIC.cold,
        hot: SEMANTIC.hot,
        stripes: ['#a3e3ff', '#3c6c9d', '#ffd9a8']
    },
    mgu22_sport: {
        key: 'mgu22_sport',
        name: 'ID8 Sport',
        modeLabel: 'SPORT',
        bg: '#000000',
        stageB1: '#000000', stageB2: '#141a42', stageB3: '#221d4f',
        stageB4: '#3f4586', stageB5: '#141a42', stageB6: '#15154f',
        panelP1: '#0a0a12', panelP2: '#1f2232', panelP3: '#272b45',
        edgeE1: '#2c3137', edgeE2: '#cfe7ff', edgeE3: '#3b4e64',
        edgeE6: '#586c82', edgeE7: '#7d97b4',
        cursorL: '#ffffff', cursorA0: '#fff1cf', cursorA1: '#fbab49', cursorA2: '#cb4518', cursorA4: '#182447',
        sliderS1: '#c01b1b', sliderS2: '#ffc663', sliderS3: '#99a6b0',
        primaryMode: '#ff0000',
        text: '#ffffff',
        textPrimary: '#f73e3b',
        textSecondary: '#ff8a75',
        textFocused: '#ffeea8',
        textFocusedSec: '#fbab49',
        dim: '#8c9eb0',
        off: '#697a8c',
        accent: '#f73e3b',
        accent2: '#fbab49',
        sel: '#f73e3b',
        selText: '#ffffff',
        ok: SEMANTIC.okSoft,
        warn: SEMANTIC.warn,
        crit: SEMANTIC.crit,
        cold: SEMANTIC.cold,
        hot: SEMANTIC.hot,
        stripes: ['#3f4586', '#f73e3b', '#fbab49']
    },
    mgu22_efficient: {
        key: 'mgu22_efficient',
        name: 'ID8 Efficient',
        modeLabel: 'EFFICIENT',
        bg: '#051015',
        stageB1: '#051015', stageB2: '#3c5567', stageB3: '#aac2cb',
        stageB4: '#d9e1f1', stageB5: '#aab7b1', stageB6: '#545046',
        panelP1: '#161a1f', panelP2: '#1b232e', panelP3: '#212b39',
        edgeE1: '#2c3137', edgeE2: '#cfe7ff', edgeE3: '#3b4e64',
        edgeE6: '#586c82', edgeE7: '#7d97b4',
        cursorL: '#ffffff', cursorA0: '#faedd2', cursorA1: '#f9e2b4', cursorA2: '#3f7892', cursorA4: '#102e47',
        sliderS1: '#4ba2c3', sliderS2: '#f8e3b6', sliderS3: '#99a6b0',
        primaryMode: '#f9e2b2',
        text: '#ffffff',
        textPrimary: '#86d4ee',
        textSecondary: '#aac2cb',
        textFocused: '#f9e2b4',
        textFocusedSec: '#4ba2c3',
        dim: '#92a5ad',
        off: '#687980',
        accent: '#4ba2c3',
        accent2: '#f9e2b4',
        sel: '#4ba2c3',
        selText: '#ffffff',
        ok: SEMANTIC.okSoft,
        warn: SEMANTIC.warn,
        crit: SEMANTIC.crit,
        cold: SEMANTIC.cold,
        hot: SEMANTIC.hot,
        stripes: ['#4ba2c3', '#aac2cb', '#f9e2b4']
    },
    mgu22_expressive: {
        key: 'mgu22_expressive',
        name: 'ID8 Expressive',
        modeLabel: 'EXPRESSIVE',
        bg: '#0a0e1b',
        stageB1: '#0a0e1b', stageB2: '#14acc4', stageB3: '#1c2e54',
        stageB4: '#3c9b9d', stageB5: '#7ad3f0', stageB6: '#7afefd',
        panelP1: '#151c25', panelP2: '#1b232e', panelP3: '#212b39',
        edgeE1: '#2c3137', edgeE2: '#cfe7ff', edgeE3: '#3b4e64',
        edgeE6: '#586c82', edgeE7: '#7d97b4',
        cursorL: '#ffffff', cursorA0: '#ffe221', cursorA1: '#e3d15c', cursorA2: '#71b3ad', cursorA4: '#2b2f59',
        sliderS1: '#c3991a', sliderS2: '#fbfa6e', sliderS3: '#586392',
        primaryMode: '#fffd50',
        text: '#ffffff',
        textPrimary: '#7afefd',
        textSecondary: '#7ad3f0',
        textFocused: '#fffd50',
        textFocusedSec: '#e3d15c',
        dim: '#94aab5',
        off: '#6a7c87',
        accent: '#7ad3f0',
        accent2: '#ffe221',
        sel: '#ffe221',
        selText: '#ffffff',
        ok: SEMANTIC.okSoft,
        warn: SEMANTIC.warn,
        crit: SEMANTIC.crit,
        cold: SEMANTIC.cold,
        hot: SEMANTIC.hot,
        stripes: ['#14acc4', '#7afefd', '#ffe221']
    }
};

const THEME_ALIASES = {
    ice: 'mgu22_personal',
    m_red: 'mgu22_sport',
    m_tricolour: 'mgu22_efficient',
    amber: 'mgu22_expressive',
    personal: 'mgu22_personal',
    adaptive: 'mgu22_personal',
    sport: 'mgu22_sport',
    efficient: 'mgu22_efficient',
    efficiency: 'mgu22_efficient',
    expressive: 'mgu22_expressive',
    joy: 'mgu22_expressive'
};

function resolveTheme(settingKey, kitTheme) {
    let key = String(settingKey || 'mgu22_personal');
    if (THEME_ALIASES[key]) key = THEME_ALIASES[key];
    const base = OEM_MODES[key] || OEM_MODES.mgu22_personal;
    return Object.assign({}, kitTheme || {}, base, { semantic: SEMANTIC });
}

/**
 * Emit a single sprite from an unpacked 8-bit alpha atlas via OP.GLYPHS
 * (works on mgu-render/1, mgu-renderd, canvas.js software play(), and WASM emu).
 * Enforces exact uniform scale parity: caller should pass w/h matching gw/gh.
 */
function drawSprite(cv, atlasKind, spriteName, x, y, w, h, color) {
    const atlas = assets.getAtlas(atlasKind);
    if (!atlas || !atlas.sprites || !atlas.sprites[spriteName]) return false;
    const sp = atlas.sprites[spriteName];
    const gx = sp[0], gy = sp[1], gw = sp[2], gh = sp[3];
    if (!(w > 0 && h > 0 && gw > 0 && gh > 0)) return false;

    if (cv && cv.recording && rec && typeof rec.atlasId === 'function' && typeof rec.pack === 'function') {
        const aid = rec.atlasId(atlas, atlas.family);
        cv.atlases.add(aid);
        cv._grow(12);
        const u = cv.u, fl = cv.f;
        let i = cv.n;
        u[i++] = rec.OP.GLYPHS;
        u[i++] = aid;
        u[i++] = rec.pack(color);
        u[i++] = 1;
        fl[i++] = x;
        fl[i++] = y;
        fl[i++] = w;
        fl[i++] = h;
        fl[i++] = gx;
        fl[i++] = gy;
        fl[i++] = gx + gw;
        fl[i++] = gy + gh;
        cv.n = i;
        return true;
    }

    if (cv && typeof cv._blit === 'function') {
        const col = canvasMod && canvasMod.rgba ? canvasMod.rgba(color) : color;
        cv._blit(atlas, gx, gy, gw, gh, x, y, w / gw, col);
        return true;
    }
    return false;
}

/** Draw a genuine OEM AssetDB icon centered at (cx, cy) with square side `size`. */
function drawIcon(cv, name, cx, cy, size, color) {
    const s = Math.round(size);
    return drawSprite(cv, 'icons', name, Math.round(cx - s / 2), Math.round(cy - s / 2), s, s, color);
}

/**
 * Layer 0: OEM id8_Background_Stage reproduction (fx_background.frag).
 */
function drawStageBackground(cv, t) {
    const W = LAYOUT.W, H = LAYOUT.H;
    // Vertical atmospheric gradient (B1 deep top -> subtle B2 horizon glow -> smooth fade back to B1 at bottom edge)
    cv.gradientRect(0, 0, W, H, [
        [0, t.stageB1],
        [0.46, t.stageB1],
        [0.84, withAlpha(t.stageB2, 0.72)],
        [0.94, withAlpha(t.stageB2, 0.56)],
        [1, t.stageB1]
    ]);
    // Real decoded tex_floorspot2_bitmap (mirrored half-width ambient glow, scale = 5.0)
    drawSprite(cv, 'surfaces', 'stage_glow', 0, 0, W, H, withAlpha(t.stageB5, 0.62));
    // Real decoded tex_floorspot_bitmap (Player/List floor spotlight, scale = 5.0)
    drawSprite(cv, 'surfaces', 'stage_spot_a', 0, 0, W, H, withAlpha(t.stageB3, 0.48));
    drawSprite(cv, 'surfaces', 'stage_spot_b', 0, 0, W, H, withAlpha(t.stageB6, 0.55));
    // Soft bottom vignette into stageB1 so bar-less full-screen placement stays seamless
    cv.gradientRect(0, H - 28, W, 28, [
        [0, withAlpha(t.stageB1, 0)],
        [1, t.stageB1]
    ]);
}

/**
 * Layer 1 (static glass body): OEM id8_panel_selectionbar (fx_tile + shadow + edge).
 */
function drawSelectionBarSurface(cv, t) {
    const r = LAYOUT.rail;
    // Outer shadow right of SelectionBar (real tex_shadow_outer_bitmap, 12x116 -> 48x464)
    drawSprite(cv, 'surfaces', 'selbar_shadow', r.x + r.w, r.y, 48, r.h, withAlpha('#000000', 0.65));

    // SelectionBar glass body: S3 base + S1/S2 partition masks from real tex_tile_bitmap (55x116 -> 220x464)
    cv.fillRect(r.x, r.y, r.w, r.h, withAlpha(SEMANTIC.selBarS3, 0.88));
    drawSprite(cv, 'surfaces', 'selbar_b', r.x, r.y, r.w, r.h, withAlpha(SEMANTIC.selBarS2, 0.22));
    drawSprite(cv, 'surfaces', 'selbar_r', r.x, r.y, r.w, r.h, withAlpha(SEMANTIC.selBarS1, 0.78));

    // Faceted SelectionBar corner bevel (top-left & bottom-right)
    const cSz = 28;
    const cW = Math.round(cSz * OEM_CONSTANTS.panelCornerAngleRatio);
    cv.quad([[r.x, r.y], [r.x + cW, r.y], [r.x, r.y + cSz], [r.x, r.y + cSz]], withAlpha(SEMANTIC.cornerL1, 0.75));
    cv.quad([[r.x + r.w, r.y + r.h], [r.x + r.w - cW, r.y + r.h], [r.x + r.w, r.y + r.h - cSz], [r.x + r.w, r.y + r.h - cSz]], withAlpha(SEMANTIC.cornerR2, 0.75));

    // Luminous right vertical specular edge (real tex_edge_bitmap, 1x232 -> 2x464)
    cv.fillRect(r.x, r.y, r.w, 1, withAlpha(t.edgeE6, 0.55));
    cv.fillRect(r.x, r.y + r.h - 1, r.w, 1, withAlpha(t.edgeE3, 0.45));
    cv.fillRect(r.x, r.y, 1, r.h, withAlpha(t.edgeE3, 0.5));
    drawSprite(cv, 'surfaces', 'panel_edge_v_g', r.x + r.w - 2, r.y, 2, r.h, withAlpha(t.edgeE7, 0.7));
    drawSprite(cv, 'surfaces', 'panel_edge_v_r', r.x + r.w - 2, r.y, 2, r.h, withAlpha(t.edgeE2, 0.85));
}

/**
 * Layer 2 (static 7-mesh composition): OEM id8_panel_basic
 * (shadows + 3-channel tex_panel_bitmap + 275/300 corner triangles + luminous tex_edge + ClimateArea footer).
 */
function drawPanelBasicSurface(cv, t, title, headerIcon, opts) {
    const p = LAYOUT.panel;
    const o = opts || {};
    const showFooter = o.showFooter !== false;

    // 1. Side ambient shadows (real tex_Shadow_bitmap left/right channels, 12x116 -> 48x464)
    drawSprite(cv, 'surfaces', 'panel_shadow_l', p.x - 40, p.y, 48, p.h, withAlpha('#000000', 0.55));
    drawSprite(cv, 'surfaces', 'panel_shadow_r', p.x + p.w - 8, p.y, 48, p.h, withAlpha('#000000', 0.55));

    // 2. Main panel body: exact fx_panel.frag partition-of-unity blend of P1, P3, P2
    //    (real tex_panel_bitmap.png baked at 165x58 -> exact 1320x464 at scale = 8.0)
    cv.fillRect(p.x, p.y, p.w, p.h, withAlpha(t.panelP1, 0.86));
    drawSprite(cv, 'surfaces', 'panel_b', p.x, p.y, p.w, p.h, withAlpha(t.panelP3, 0.86));
    drawSprite(cv, 'surfaces', 'panel_r', p.x, p.y, p.w, p.h, withAlpha(t.panelP2, 0.86));

    // 3. Faceted OEM corner triangles (fx_panel_corner_top / bottom: AngleRatio = 275/300, alpha = 0.75)
    const cornerZ = 84;
    const cornerX = Math.round(cornerZ * OEM_CONSTANTS.panelCornerAngleRatio);
    cv.quad([
        [p.x, p.y],
        [p.x + cornerX, p.y],
        [p.x, p.y + cornerZ],
        [p.x, p.y + cornerZ]
    ], withAlpha(SEMANTIC.cornerL1, 0.75));
    cv.quad([
        [p.x, p.y],
        [p.x + Math.round(cornerX * 0.45), p.y],
        [p.x, p.y + Math.round(cornerZ * 0.45)],
        [p.x, p.y + Math.round(cornerZ * 0.45)]
    ], withAlpha(SEMANTIC.cornerL2, 0.75));

    cv.quad([
        [p.x + p.w, p.y + p.h],
        [p.x + p.w - cornerX * 1.4, p.y + p.h],
        [p.x + p.w, p.y + p.h - cornerZ * 1.4],
        [p.x + p.w, p.y + p.h - cornerZ * 1.4]
    ], withAlpha(SEMANTIC.cornerR1, 0.75));
    cv.quad([
        [p.x + p.w, p.y + p.h],
        [p.x + p.w - Math.round(cornerX * 0.6), p.y + p.h],
        [p.x + p.w, p.y + p.h - Math.round(cornerZ * 0.6)],
        [p.x + p.w, p.y + p.h - Math.round(cornerZ * 0.6)]
    ], withAlpha(SEMANTIC.cornerR2, 0.75));

    // 4. Optional ClimateArea footer strip (used by diagnostic Debug tab; omitted on clean Climate tab)
    if (showFooter) {
        cv.fillRect(p.x + 1, p.footerY, p.w - 2, p.footerH - 1, withAlpha(SEMANTIC.climateAreaBg, 0.82));
        cv.fillRect(p.x + 1, p.footerY, p.w - 2, 1, withAlpha(SEMANTIC.drawerE1, 0.7));
    }

    // 5. Luminous OEM specular edge (fx_edge.frag + real tex_edge_bitmap — pure MGU22, no ID7 accent stripe)
    cv.fillRect(p.x, p.y, p.w, 1, withAlpha(t.edgeE6, 0.55));
    cv.fillRect(p.x, p.y + p.h - 1, p.w, 1, withAlpha(t.edgeE3, 0.5));
    // Top horizontal specular glint (330x1 -> 660x2 at scale = 2.0)
    drawSprite(cv, 'surfaces', 'panel_edge_h_g', p.x, p.y, 660, 2, withAlpha(t.edgeE7, 0.65));
    drawSprite(cv, 'surfaces', 'panel_edge_h_r', p.x, p.y, 660, 2, withAlpha(t.edgeE2, 0.8));
    drawSprite(cv, 'surfaces', 'panel_edge_h_g', p.x + 660, p.y, 660, 2, withAlpha(t.edgeE6, 0.55));
    // Left and right vertical specular edges (1x232 -> 2x464 at scale = 2.0)
    drawSprite(cv, 'surfaces', 'panel_edge_v_g', p.x, p.y, 2, p.h, withAlpha(t.edgeE7, 0.7));
    drawSprite(cv, 'surfaces', 'panel_edge_v_r', p.x, p.y, 2, p.h, withAlpha(t.edgeE2, 0.85));
    drawSprite(cv, 'surfaces', 'panel_edge_v_g', p.x + p.w - 2, p.y, 2, p.h, withAlpha(t.edgeE6, 0.65));
    drawSprite(cv, 'surfaces', 'panel_edge_v_r', p.x + p.w - 2, p.y, 2, p.h, withAlpha(t.edgeE2, 0.75));

    // 6. Clean MGU22 LT_Titlebar_Regular header (icon + title + subtle hairline; no theme badge)
    let tx = p.x + p.padX;
    if (headerIcon) {
        drawIcon(cv, headerIcon, tx + 16, p.y + 33, 28, withAlpha(t.cursorA0 || t.text, 0.92));
        tx += 42;
    }
    if (title) {
        cv.text(String(title), tx, p.y + 42, 26, t.text, { font: 'bold' });
    }
    cv.fillRect(p.x + p.padX, p.y + p.headerH, p.w - p.padX * 2, 1, withAlpha(t.edgeE6, 0.34));
}

/**
 * Draw the entire static MGU22 shell (StageBackground + SelectionBar surface + PanelBasic),
 * cached in a GPU FBO layer via G.layer() when running on the kit Recorder!
 */
function drawMgu22Shell(cv, t, title, headerIcon, opts) {
    const o = opts || {};
    const showFooter = o.showFooter !== false;
    const key = ['mgu22_shell_v3', t.key, title || '', headerIcon || '', showFooter ? 'f1' : 'f0'].join('|');
    if (cv && cv.recording && gaugesMod && typeof gaugesMod.layer === 'function') {
        const L = gaugesMod.layer(key, LAYOUT.W, LAYOUT.H, (lc) => {
            drawStageBackground(lc, t);
            drawSelectionBarSurface(lc, t);
            drawPanelBasicSurface(lc, t, title, headerIcon, o);
        }, cv.textScale);
        cv.blit(L, 0, 0);
        return;
    }
    drawStageBackground(cv, t);
    drawSelectionBarSurface(cv, t);
    drawPanelBasicSurface(cv, t, title, headerIcon, o);
}

/**
 * Draw the interactive OEM SelectionBar items along the left rail.
 * Matches native MGU22 id8_panel_selectionbar + id8_cursor: luminous left CursorA0/CursorL bar
 * and soft cursor_wash without a closed rectangular border.
 */
function drawSelectionRail(cv, t, items, activeIndex, onSelect) {
    const r = LAYOUT.rail;
    for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const y = r.y + r.topPad + i * (r.itemH + r.itemGap);
        const on = i === activeIndex;
        if (on) {
            // OEM cursor glow (cursor_wash 52x14 -> 208x56 at scale = 4.0)
            drawSprite(cv, 'surfaces', 'cursor_wash', r.itemX - 2, y + 2, 208, 56, withAlpha(t.cursorA2, 0.56));
            drawSprite(cv, 'surfaces', 'cursor_wash', r.itemX - 2, y + 2, 208, 56, withAlpha(t.cursorA1, 0.26));
            // Crisp OEM vertical cursor edge bar (Content_CursorA0 / Content_CursorL)
            cv.roundRect(r.itemX, y + 6, 4, r.itemH - 12, 2, t.cursorA0);
            cv.fillRect(r.itemX, y + 12, 2, r.itemH - 24, t.cursorL);
        } else {
            if (i < items.length - 1) {
                cv.fillRect(r.itemX + 12, y + r.itemH + 3, r.itemW - 24, 1, withAlpha(t.edgeE6, 0.18));
            }
        }
        drawIcon(cv, it.icon, r.itemX + 28, y + r.itemH / 2, 28, on ? t.text : withAlpha(SEMANTIC.inactive, 0.85));
        cv.text(String(it.shortLabel || it.label), r.itemX + 52, y + r.itemH / 2 + 6, 18,
            on ? t.text : SEMANTIC.climateSmall, { font: on ? 'bold' : 'label' });
        if (onSelect && cv && typeof cv.target === 'function') {
            cv.target(r.itemX, y + 2, r.itemW, r.itemH - 4, () => onSelect(i), 'rail_' + i, 4);
        }
    }
}

/** OEM ID8 Climate Drawer / Sub-Panel glass card (B1..B3 + E1..E4 luminous top hairline). */
function drawDrawerCard(cv, t, x, y, w, h, opts) {
    const o = opts || {};
    cv.card(x, y, w, h, 6, [
        [0, withAlpha(SEMANTIC.drawerB1, o.alpha || 0.72)],
        [0.5, withAlpha(SEMANTIC.drawerB2, o.alpha || 0.76)],
        [1, withAlpha(SEMANTIC.drawerB3, o.alpha || 0.86)]
    ]);
    if (o.glow && w >= 640) {
        drawSprite(cv, 'surfaces', 'card_glow_top', x + Math.round((w - 640) / 2), y + 1, 640, 64,
            withAlpha(o.glowColor || t.stageB5, 0.22));
    }
    cv.strokeRoundRect(x, y, w, h, 6, 1, withAlpha(o.highlight ? t.edgeE7 : SEMANTIC.drawerE1, o.highlight ? 0.65 : 0.72));
    cv.fillRect(x + 12, y, w - 24, 1, withAlpha(SEMANTIC.drawerE2, o.highlight ? 0.55 : 0.28));
}

const THERMAL_STOPS = [
    [0.00, [42, 136, 243]],   // #2a88f3 Text_Climate_Cold
    [0.28, [79, 195, 247]],   // #4fc3f7 cool glacier cyan
    [0.50, [216, 228, 240]],  // #d8e4f0 crisp neutral silver
    [0.72, [255, 139, 61]],   // #ff8b3d warm amber
    [1.00, [255, 48, 49]]     // #ff3031 Text_Climate_Hot
];

/**
 * Interpolate cold->neutral->hot RGBA color directly for each upper 45-degree
 * parallelogram segment. Active state uses vivid OEM thermal saturation;
 * inactive (standby/disarmed) state dims cleanly over the dark slider track.
 */
function segmentGradientColor(fraction, active, selected) {
    const f = Math.max(0, Math.min(1, Number(fraction) || 0));
    let a = THERMAL_STOPS[0];
    let b = THERMAL_STOPS[THERMAL_STOPS.length - 1];
    for (let i = 0; i < THERMAL_STOPS.length - 1; i++) {
        if (f >= THERMAL_STOPS[i][0] && f <= THERMAL_STOPS[i + 1][0]) {
            a = THERMAL_STOPS[i];
            b = THERMAL_STOPS[i + 1];
            break;
        }
    }
    const span = b[0] - a[0] || 1;
    const u = Math.max(0, Math.min(1, (f - a[0]) / span));
    let r = Math.round(a[1][0] + (b[1][0] - a[1][0]) * u);
    let g = Math.round(a[1][1] + (b[1][1] - a[1][1]) * u);
    let bl = Math.round(a[1][2] + (b[1][2] - a[1][2]) * u);
    if (!active) {
        // Muted standby appearance while ARM IHKA is off
        r = Math.round(r * 0.42 + 40 * 0.58);
        g = Math.round(g * 0.42 + 51 * 0.58);
        bl = Math.round(bl * 0.42 + 66 * 0.58);
        return [r, g, bl, 118];
    }
    if (selected) {
        r = Math.round(r + (255 - r) * 0.38);
        g = Math.round(g + (255 - g) * 0.38);
        bl = Math.round(bl + (255 - bl) * 0.38);
        return [r, g, bl, 255];
    }
    return [r, g, bl, 240];
}

/**
 * OEM Climate trapezoid chrome button using real decoded MGU22
 * climatecontrol_button_selected.png (162x58 -> 243x87 at scale=1.5).
 * Matches native MGU22 states:
 *   - disabled: faint edge silhouette + inactive_C1 (#84969c) text
 *   - idle (OFF): dark hollow trapezoid with metallic silver top edge (climatecontrol_button.png)
 *   - active (ON): luminous downward light cone + glowing CursorA0 crown (climatecontrol_button_selected.png)
 * When `value` is omitted/empty, renders native single-row centered OEM label (with optional icon).
 */
function drawClimateChromeTile(cv, t, x, y, iconName, label, value, active, accentColor, opts) {
    const o = opts || {};
    const scale = o.scale || 1;
    const disabled = !!o.disabled;
    const w = Math.round(162 * scale);
    const h = Math.round(58 * scale);

    if (active && !disabled) {
        const tint = accentColor || t.cursorA1 || t.accent;
        drawSprite(cv, 'surfaces', 'climate_btn_body', x, y, w, h, withAlpha(tint, 0.78));
        drawSprite(cv, 'surfaces', 'climate_btn_rim', x, y, w, h, withAlpha(t.cursorA0, 1.0));
        // Subtle luminous indicator bar along the trapezoid top crown
        const crownW = Math.round(w * 0.44);
        cv.roundRect(x + Math.round((w - crownW) / 2), y + 2, crownW, 3, 1.5, t.cursorA0);
    } else if (disabled) {
        drawSprite(cv, 'surfaces', 'climate_btn_rim', x, y, w, h, withAlpha(SEMANTIC.drawerE1, 0.24));
    } else {
        // Native idle MGU22 climate button: subtle dark glass interior + crisp metallic rim
        drawSprite(cv, 'surfaces', 'climate_btn_body', x, y, w, h, withAlpha(SEMANTIC.drawerE4, 0.12));
        drawSprite(cv, 'surfaces', 'climate_btn_rim', x, y, w, h, withAlpha(SEMANTIC.drawerE2, 0.70));
    }

    const hasSub = value !== null && value !== undefined && String(value) !== '';
    const titleStr = String(label).toUpperCase();

    if (!hasSub) {
        const fontSize = scale > 1.2 ? 19 : 13;
        const textOpts = { font: 'bold', spacing: 0.6 };
        const textCol = disabled ? withAlpha(SEMANTIC.inactive, 0.52) : (active ? t.text : '#dce5ee');
        const centerY = y + Math.round(h * 0.56);
        const baselineY = centerY + Math.round(fontSize * 0.36);

        if (iconName) {
            const iconSz = Math.round(20 * scale);
            const gap = Math.round(8 * scale);
            const tw = (cv && typeof cv.textWidth === 'function')
                ? cv.textWidth(titleStr, fontSize, textOpts)
                : titleStr.length * fontSize * 0.62;
            const totalW = iconSz + gap + tw;
            const startX = x + Math.round((w - totalW) / 2);
            const iconCol = disabled ? withAlpha(SEMANTIC.inactive, 0.48) : (active ? t.text : SEMANTIC.climateSmall);
            drawIcon(cv, iconName, startX + Math.round(iconSz / 2), centerY, iconSz, iconCol);
            cv.text(titleStr, startX + iconSz + gap, baselineY, fontSize, textCol, textOpts);
        } else {
            cv.text(titleStr, x + Math.round(w / 2), baselineY, fontSize, textCol,
                Object.assign({ align: 'center' }, textOpts));
        }
    } else {
        const iconCx = x + Math.round(44 * scale);
        const iconCy = y + Math.round(31 * scale);
        const iconSz = Math.round(24 * scale);
        const iconCol = disabled ? withAlpha(SEMANTIC.inactive, 0.6) : (active ? t.text : SEMANTIC.climateSmall);
        if (iconName) {
            drawIcon(cv, iconName, iconCx, iconCy, iconSz, iconCol);
        }
        const tx = x + Math.round(62 * scale);
        const titleSize = scale > 1.2 ? 16 : 11;
        const subSize = scale > 1.2 ? 13 : 14;
        const titleY = y + Math.round(27 * scale);
        const subY = y + Math.round(44 * scale);
        const titleCol = disabled ? SEMANTIC.inactive : (active ? t.text : t.textFocused);
        const subCol = disabled ? withAlpha(SEMANTIC.inactive, 0.7) : (active ? t.cursorA0 : SEMANTIC.climateSmall);
        cv.text(titleStr, tx, titleY, titleSize, titleCol, { font: 'bold', spacing: 0.5 });
        cv.text(String(value), tx, subY, subSize, subCol, { font: active ? 'bold' : 'label' });
    }

    if (!disabled && typeof o.onClick === 'function' && cv && typeof cv.target === 'function') {
        const padX = Math.round(8 * scale);
        const padY = Math.round(3 * scale);
        const tgtOpts = Object.assign({
            focusStyle: 'mgu22_tile',
            focusColors: { a0: t.cursorA0, a1: t.cursorA1, a2: t.cursorA2, edge: t.edgeE2 }
        }, o.targetOpts || {});
        cv.target(x + padX, y + padY, w - padX * 2, h - padY * 2, o.onClick, o.key || label, 12, tgtOpts);
    }
}

function drawSectionLabel(cv, t, x, y, label) {
    cv.text(String(label).toUpperCase(), x, y, 13, t.textPrimary || t.dim, { font: 'bold', spacing: 1.1 });
}

function drawStatusPill(cv, t, x, y, width, label, status, iconName) {
    const colour = status === 'live' || status === 'available' ? t.ok :
        status === 'error' ? t.crit :
        status === 'warning' ? t.warn :
        status === 'accent' ? t.accent : t.dim;
    cv.roundRect(x, y, width, 30, 5, withAlpha(colour, 0.14));
    cv.strokeRoundRect(x, y, width, 30, 5, 1, withAlpha(colour, 0.36));
    cv.fillRect(x, y + 3, 3, 24, colour);
    let tx = x + 12;
    if (iconName) {
        drawIcon(cv, iconName, x + 20, y + 15, 18, colour);
        tx = x + 34;
    }
    cv.text(String(label).toUpperCase(), tx, y + 20, 14, colour, { font: 'bold', spacing: 0.7 });
}

function drawDataRow(cv, t, x, y, width, label, value, valueColour, active, inactive, rowIndex) {
    if (rowIndex % 2 === 0) {
        cv.fillRect(x - 6, y - 15, width + 12, 21, withAlpha('#ffffff', 0.025));
    }
    cv.text(String(label), x, y, 15, t.dim);
    cv.text(String(value), x + Math.round(width * 0.42), y, 16,
        active ? t.textFocused : inactive ? t.off : (valueColour || t.text),
        { font: active ? 'bold' : 'label' });
    cv.fillRect(x, y + 6, width, 1, withAlpha(SEMANTIC.drawerE1, 0.35));
}

function drawMetricCard(cv, t, x, y, w, h, label, value, unit) {
    drawDrawerCard(cv, t, x, y, w, h, { alpha: 0.62 });
    drawSectionLabel(cv, t, x + 16, y + 24, label);
    cv.text(String(value), x + 16, y + 66, 34, t.text, { font: 'bold' });
    if (unit) cv.text(String(unit), x + 18, y + 86, 13, t.dim);
}

function drawFooterNotice(cv, t, label, status) {
    const p = LAYOUT.panel;
    const colour = status === 'error' ? t.crit :
        status === 'warning' ? t.warn : SEMANTIC.climateSmall;
    const iconName = status === 'warning' || status === 'error' ? 'warning' : 'info';
    const x = p.x + p.padX;
    const cy = p.footerY + Math.round(p.footerH / 2);
    cv.fillRect(x, cy - 11, 3, 22, colour);
    drawIcon(cv, iconName, x + 22, cy, 20, colour);
    cv.text(String(label), x + 40, cy + 5, 15, colour);
}

module.exports = {
    OEM_CONSTANTS: OEM_CONSTANTS,
    LAYOUT: LAYOUT,
    SEMANTIC: SEMANTIC,
    OEM_MODES: OEM_MODES,
    THEME_ALIASES: THEME_ALIASES,
    resolveTheme: resolveTheme,
    segmentGradientColor: segmentGradientColor,
    drawSprite: drawSprite,
    drawIcon: drawIcon,
    drawStageBackground: drawStageBackground,
    drawSelectionBarSurface: drawSelectionBarSurface,
    drawPanelBasicSurface: drawPanelBasicSurface,
    drawMgu22Shell: drawMgu22Shell,
    drawSelectionRail: drawSelectionRail,
    drawDrawerCard: drawDrawerCard,
    drawClimateChromeTile: drawClimateChromeTile,
    drawSectionLabel: drawSectionLabel,
    drawStatusPill: drawStatusPill,
    drawDataRow: drawDataRow,
    drawMetricCard: drawMetricCard,
    drawFooterNotice: drawFooterNotice
};
