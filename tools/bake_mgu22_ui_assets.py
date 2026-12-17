#!/usr/bin/env python3
"""Bake decoded BMW MGU22 (iDrive 8) OEM graphical resources into compact
Node.js 8 alpha-mask atlases for idrive7-apps / mgu-render (OP.GLYPHS).

Why alpha-mask atlases (M.ATLAS / OP.GLYPHS) instead of OP.IMAGE?
- In mgu-render/1 (native GPU mode on MGU), OP.IMAGE is disabled.
- OP.GLYPHS works identically across mgu-render/1, upstream mgu-renderd,
  the software canvas.js PNG fallback, and the WASM/WebGL2 emulator.
- Every atlas stays <= 1024x512 (respecting gfx.c ATLAS_W/2 = 1024 and the
  shared 2048x4096 GL_ALPHA shelf budget) with 1 px transparent gutters.
- Every surface mask is baked at the exact target aspect ratio so software
  canvas.js uniform scaling (scale = w / gw) matches GPU rendering 1:1.
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import json
import math
import zlib
from pathlib import Path
from PIL import Image


REPO_ROOT = Path(__file__).resolve().parent.parent
DEFAULT_PANEL_DIR = REPO_ROOT / "research" / "assets" / "id8-panel-materials"
DEFAULT_OUT = REPO_ROOT / "mgu22_assets.js"

ICON_SPECS = [
    ("rear_seat", "icon_RearSeat"),
    ("fan", "icon_Fan"),
    ("fan_filled", "icon_Fan_filled"),
    ("ac", "icon_Climate_AC"),
    ("auto", "icon_Auto"),
    ("sync", "icon_ClimateControlSync"),
    ("air_dist", "icon_Climate_Airdistribution"),
    ("recirc", "icon_ClimateControl_AirRecirculation"),
    ("fresh_air", "icon_ClimateControl_FreshAir"),
    ("air_quality", "icon_AirQuality"),
    ("seat_heat", "icon_SeatHeating_LeftSeat"),
    ("seat_heat_dist", "icon_HeatingDistributionSeat"),
    ("temp", "icon_OutsideTemperature"),
    ("minus", "icon_Minus_ClimateSlider"),
    ("plus", "icon_Plus_ClimateSlider"),
    ("arrow_up", "icon_ArrowUp_ClimateSlider"),
    ("arrow_down", "icon_ArrowDown_ClimateSlider"),
    ("vehicle_status", "icon_VehicleStatus"),
    ("info", "icon_Information"),
    ("download", "icon_Download"),
    ("list_devices", "icon_ListOfDevices"),
    ("wrench", "icon_CCMScrewWrench"),
    ("lock", "icon_Lock"),
    ("warning", "icon_Warning"),
]


def sha256_short(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()[:16]


def clamp_u8(v: float) -> int:
    return max(0, min(255, int(round(v))))


def mirror_stage_half(im: Image.Image, target_w: int, target_h: int, v_fraction: float) -> Image.Image:
    """Reproduce id8_Background_Stage fx_background.vert/.frag UV mapping:
    - OpenGL textures are bottom-up -> flip vertically so floor glow sits at bottom.
    - x=0 in the half-width texture is screen center -> mirror via abs(uvBGSpot.x).
    - v_fraction is the bottom screen fraction covered (1/2.0 for tex0, 1/2.66 for tex2).
    """
    half_w = target_w // 2
    band_h = max(1, int(round(target_h * v_fraction)))
    # In raw decoded bitmap, row 0 is OpenGL bottom (v=0) and fades to 0 toward row H-1.
    # Flip vertically so bright bottom sits at row band_h-1 (bottom of screen).
    upright = im.convert("RGBA").transpose(Image.FLIP_TOP_BOTTOM)
    right_half = upright.resize((half_w, band_h), Image.Resampling.LANCZOS)
    left_half = right_half.transpose(Image.FLIP_LEFT_RIGHT)
    full = Image.new("RGBA", (target_w, target_h), (0, 0, 0, 0))
    y0 = target_h - band_h
    full.paste(left_half, (0, y0))
    full.paste(right_half, (half_w, y0))
    return full


def extract_partition_masks(im: Image.Image, target_w: int, target_h: int,
                            crop_border: int = 0, flip_v: bool = True,
                            use_alpha: bool = False):
    """Decompose an RGB partition-of-unity weight map (G=ca, B=cc, R=cb) into
    two sequential Porter-Duff alpha masks so:
      step 0: fillRect(ca)
      step 1: blit(mask_b, cc)   with alpha_b = B / (G + B)
      step 2: blit(mask_r, cb)   with alpha_r = R
    yields exact G*ca + B*cc + R*cb!
    """
    src = im.convert("RGBA")
    if crop_border > 0:
        w, h = src.size
        src = src.crop((crop_border, crop_border, w - crop_border, h - crop_border))
    if flip_v:
        src = src.transpose(Image.FLIP_TOP_BOTTOM)
    rs = src.resize((target_w, target_h), Image.Resampling.LANCZOS)
    px = rs.load()
    mb = Image.new("L", (target_w, target_h), 0)
    mr = Image.new("L", (target_w, target_h), 0)
    pb = mb.load()
    pr = mr.load()
    for y in range(target_h):
        for x in range(target_w):
            r, g, b, a = px[x, y]
            s = r + g + b
            if s <= 0:
                continue
            rn = r / s
            gn = g / s
            bn = b / s
            gb = gn + bn
            ab = (bn / gb) if gb > 1e-6 else 0.0
            ar = rn
            if use_alpha:
                # Modulate softly if source alpha varies (selectionbar fade)
                af = a / 255.0
                ab *= af
                ar *= af
            pb[x, y] = clamp_u8(ab * 255.0)
            pr[x, y] = clamp_u8(ar * 255.0)
    return mb, mr


def build_surfaces_atlas(panel_dir: Path, decoded_dir: Path):
    atlas_w, atlas_h = 1024, 384
    atlas = Image.new("L", (atlas_w, atlas_h), 0)
    sprites = {}
    sources = {}

    def put(name: str, img_l: Image.Image, x: int, y: int):
        w, h = img_l.size
        assert x >= 1 and y >= 1 and x + w + 1 <= atlas_w and y + h + 1 <= atlas_h, (name, x, y, w, h)
        atlas.paste(img_l, (x, y))
        sprites[name] = [x, y, w, h]

    # 1. StageBackground (id8_Background_Stage): 320x104 -> draws at 1600x520 (scale = 5.0)
    st_dir = decoded_dir / "id8_Background_Stage" / "bitmaps"
    p_glow = st_dir / "tex_floorspot2_bitmap.png"
    p_spot = st_dir / "tex_floorspot_bitmap.png"
    sources["stage_glow"] = {"file": "id8_Background_Stage/tex_floorspot2_bitmap.png", "sha256_16": sha256_short(p_glow)}
    sources["stage_spot"] = {"file": "id8_Background_Stage/tex_floorspot_bitmap.png", "sha256_16": sha256_short(p_spot)}

    glow_full = mirror_stage_half(Image.open(p_glow), 320, 104, 1.0 / 1.85)
    stage_glow_l = glow_full.getchannel("A")
    put("stage_glow", stage_glow_l, 2, 2)

    spot_full = mirror_stage_half(Image.open(p_spot), 320, 104, 1.0 / 2.2)
    spot_px = spot_full.load()
    spot_a = Image.new("L", (320, 104), 0)
    spot_b = Image.new("L", (320, 104), 0)
    pa = spot_a.load()
    pb = spot_b.load()
    for y in range(104):
        for x in range(320):
            r, g, b, a = spot_px[x, y]
            pa[x, y] = a
            # Inner highlight channel (smplPlayerList.g normalized to 0..1 * a)
            pb[x, y] = clamp_u8(min(255.0, (g / 50.0) * a))
    put("stage_spot_a", spot_a, 326, 2)
    put("stage_spot_b", spot_b, 650, 2)

    # 2. PanelBasic (id8_panel_basic): 165x58 -> draws at 1320x464 (exact scale = 8.0)
    pb_dir = panel_dir / "id8_panel_basic" / "bitmaps"
    p_panel = pb_dir / "tex_panel_bitmap.png"
    p_edge = pb_dir / "tex_edge_bitmap.png"
    p_shadow = pb_dir / "tex_Shadow_bitmap.png"
    sources["panel_basic"] = {"file": "id8_panel_basic/tex_panel_bitmap.png", "sha256_16": sha256_short(p_panel)}
    sources["panel_edge"] = {"file": "id8_panel_basic/tex_edge_bitmap.png", "sha256_16": sha256_short(p_edge)}
    sources["panel_shadow"] = {"file": "id8_panel_basic/tex_Shadow_bitmap.png", "sha256_16": sha256_short(p_shadow)}

    # Crop 1px border to strip the 4 (128,128,128) corner exporter artifacts
    panel_b, panel_r = extract_partition_masks(Image.open(p_panel), 165, 58, crop_border=1, flip_v=True)
    put("panel_b", panel_b, 2, 110)
    put("panel_r", panel_r, 171, 110)

    # 3. Climate drawer button (climate_slider_round_button): 162x58 -> draws at 162x58 (scale=1) or 122x44
    p_cbtn = decoded_dir / "climate_slider_round_button" / "bitmaps" / "climatecontrol_button_selected.png.png"
    sources["climate_btn"] = {"file": "climate_slider_round_button/climatecontrol_button_selected.png", "sha256_16": sha256_short(p_cbtn)}
    cbtn_src = Image.open(p_cbtn).convert("RGBA").resize((162, 58), Image.Resampling.LANCZOS)
    cpx = cbtn_src.load()
    cbtn_body = Image.new("L", (162, 58), 0)
    cbtn_rim = Image.new("L", (162, 58), 0)
    cb_p = cbtn_body.load()
    cr_p = cbtn_rim.load()
    for y in range(58):
        for x in range(162):
            r, g, b, a = cpx[x, y]
            lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255.0
            val = lum * (a / 255.0)
            # Split bright top luminous bevel (y <= 6 or strong brightness) vs translucent glass body
            if y <= 6 and val > 0.35:
                cr_p[x, y] = clamp_u8(val * 255.0)
                cb_p[x, y] = clamp_u8(val * 120.0)
            else:
                cb_p[x, y] = clamp_u8(min(255.0, val * 255.0 * 2.1))
                cr_p[x, y] = 0
    put("climate_btn_body", cbtn_body, 340, 110)
    put("climate_btn_rim", cbtn_rim, 506, 110)

    # 4. SelectionBar (id8_panel_selectionbar): 55x116 -> draws at 220x464 (exact scale = 4.0)
    sb_dir = panel_dir / "id8_panel_selectionbar" / "bitmaps"
    p_stile = sb_dir / "tex_tile_bitmap.png"
    p_sshad = sb_dir / "tex_shadow_outer_bitmap.png"
    sources["selbar_tile"] = {"file": "id8_panel_selectionbar/tex_tile_bitmap.png", "sha256_16": sha256_short(p_stile)}
    sources["selbar_shadow"] = {"file": "id8_panel_selectionbar/tex_shadow_outer_bitmap.png", "sha256_16": sha256_short(p_sshad)}

    sel_b, sel_r = extract_partition_masks(Image.open(p_stile), 55, 116, crop_border=0, flip_v=True)
    put("selbar_b", sel_b, 2, 174)
    put("selbar_r", sel_r, 61, 174)

    # SelectionBar outer shadow (64x4 green channel -> 12x116 -> draws at 48x464, scale = 4.0)
    ss_im = Image.open(p_sshad).convert("RGB").resize((12, 116), Image.Resampling.LANCZOS)
    put("selbar_shadow", ss_im.getchannel("G"), 120, 174)

    # PanelBasic side shadows (128x4: left half G=0..63, right half R=64..127 -> 12x116 -> draws at 48x464)
    sh_im = Image.open(p_shadow).convert("RGB")
    sh_l = sh_im.crop((0, 0, 64, 4)).resize((12, 116), Image.Resampling.LANCZOS).getchannel("G")
    sh_r = sh_im.crop((64, 0, 128, 4)).resize((12, 116), Image.Resampling.LANCZOS).getchannel("R")
    put("panel_shadow_l", sh_l, 136, 174)
    put("panel_shadow_r", sh_r, 152, 174)

    # 5. PanelBasic luminous vertical specular edge (tex_edge_bitmap 4x64 -> 1x232 -> draws at 2x464, scale = 2.0)
    edge_im = Image.open(p_edge).convert("RGB").transpose(Image.FLIP_TOP_BOTTOM).resize((1, 232), Image.Resampling.LANCZOS)
    put("panel_edge_v_g", edge_im.getchannel("G"), 674, 110)
    put("panel_edge_v_r", edge_im.getchannel("R"), 678, 110)

    # Horizontal specular edge (rotated tex_edge -> 330x1 -> draws at 660x2, scale = 2.0)
    edge_h = Image.open(p_edge).convert("RGB").transpose(Image.ROTATE_90).resize((330, 1), Image.Resampling.LANCZOS)
    put("panel_edge_h_g", edge_h.getchannel("G"), 2, 296)
    put("panel_edge_h_r", edge_h.getchannel("R"), 336, 296)

    # 6. SelectionBar cursor glow wash (52x14 -> draws at 208x56, scale = 4.0)
    # Smooth horizontal falloff inspired by cursor/effect_00.frag + ID8_2_Content_Climate_Cursor_A1..A3
    cwash = Image.new("L", (52, 14), 0)
    cw_p = cwash.load()
    for y in range(14):
        vy = 1.0 - abs((y + 0.5) / 14.0 - 0.5) * 0.35
        for x in range(52):
            t = x / 51.0
            fx = math.pow(max(0.0, 1.0 - t), 1.75)
            cw_p[x, y] = clamp_u8(fx * vy * 255.0)
    put("cursor_wash", cwash, 170, 174)

    # Secondary wide inner glow for climate hero cards (160x16 -> draws at 640x64, scale = 4.0)
    hero_glow = Image.new("L", (160, 16), 0)
    hg_p = hero_glow.load()
    for y in range(16):
        vy = math.pow(1.0 - y / 15.0, 1.6)
        for x in range(160):
            dx = abs((x + 0.5) / 160.0 - 0.5) * 2.0
            vx = max(0.0, 1.0 - dx * dx)
            hg_p[x, y] = clamp_u8(vx * vy * 255.0)
    put("card_glow_top", hero_glow, 170, 194)

    return atlas, sprites, sources


def build_icons_atlas(decoded_dir: Path):
    cell = 64
    pad = 2
    stride = cell + pad * 2  # 68
    cols = 8
    rows = (len(ICON_SPECS) + cols - 1) // cols  # 3
    atlas_w = cols * stride  # 544 <= 1024
    atlas_h = rows * stride  # 204 <= 512
    atlas = Image.new("L", (atlas_w, atlas_h), 0)
    sprites = {}
    sources = {}
    icon_root = decoded_dir / "icons"

    for idx, (key, oem_name) in enumerate(ICON_SPECS):
        r, c = divmod(idx, cols)
        x = c * stride + pad
        y = r * stride + pad
        pngs = sorted((icon_root / oem_name).glob("*.png"))
        if not pngs:
            raise FileNotFoundError(f"Missing decoded icon PNG for {oem_name}")
        p = pngs[0]
        sources[key] = {"oem": oem_name, "sha256_16": sha256_short(p)}
        # Flip vertically from OpenGL bottom-up storage to top-down 2D canvas coordinates!
        im = Image.open(p).convert("RGBA").transpose(Image.FLIP_TOP_BOTTOM)
        im = im.resize((cell, cell), Image.Resampling.LANCZOS)
        # Preserve multi-tone brightness (e.g. icon_RearSeat dimmed front vs bright rear seats)
        # via alpha = round(luminance * alpha / 255).
        px = im.load()
        out_l = Image.new("L", (cell, cell), 0)
        ol = out_l.load()
        for py in range(cell):
            for px_i in range(cell):
                rv, gv, bv, av = px[px_i, py]
                if av == 0:
                    continue
                lum = (0.299 * rv + 0.587 * gv + 0.114 * bv) / 255.0
                ol[px_i, py] = clamp_u8(lum * av)
        atlas.paste(out_l, (x, y))
        sprites[key] = [x, y, cell, cell]

    return atlas, sprites, sources


def encode_atlas(im: Image.Image) -> str:
    raw = im.tobytes()
    comp = zlib.compress(raw, level=9)
    return base64.b64encode(comp).decode("ascii")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--panel-dir", type=Path, default=DEFAULT_PANEL_DIR)
    parser.add_argument("--decoded-dir", type=Path, required=True)
    parser.add_argument("--out", type=Path, default=DEFAULT_OUT)
    parser.add_argument("--debug-dir", type=Path, default=None)
    args = parser.parse_args()

    surf_im, surf_sprites, surf_sources = build_surfaces_atlas(args.panel_dir, args.decoded_dir)
    icon_im, icon_sprites, icon_sources = build_icons_atlas(args.decoded_dir)

    if args.debug_dir:
        args.debug_dir.mkdir(parents=True, exist_ok=True)
        surf_im.save(args.debug_dir / "debug_mgu22_surfaces_atlas.png")
        icon_im.save(args.debug_dir / "debug_mgu22_icons_atlas.png")

    surf_b64 = encode_atlas(surf_im)
    icon_b64 = encode_atlas(icon_im)

    payload = {
        "surfaces": {
            "family": "mgu22_surfaces",
            "size": 1,
            "cacheKey": "id8_v1",
            "atlasW": surf_im.width,
            "atlasH": surf_im.height,
            "sprites": surf_sprites,
            "zlibBase64": surf_b64,
        },
        "icons": {
            "family": "mgu22_icons",
            "size": 64,
            "cacheKey": "id8_v1",
            "atlasW": icon_im.width,
            "atlasH": icon_im.height,
            "sprites": icon_sprites,
            "zlibBase64": icon_b64,
        },
        "provenance": {
            "source_root": "MGU22_filesystem/extracted/swfk_0000a6b1_007_023_004/rootfs/id8",
            "surfaces": surf_sources,
            "icons": icon_sources,
        },
    }

    js = (
        "'use strict';\n"
        "/**\n"
        " * Baked BMW MGU22 (iDrive 8) OEM alpha-mask atlases (StageBackground,\n"
        " * PanelBasic, SelectionBar, Climate button chrome, and 24 AssetDB icons).\n"
        " *\n"
        " * Generated by tools/bake_mgu22_ui_assets.py from decoded RAMSES 27\n"
        " * resources in MGU22_filesystem/extracted. Strict Node.js 8 syntax.\n"
        " */\n"
        "const zlib = require('zlib');\n\n"
        "const DATA = " + json.dumps(payload, separators=(",", ":")) + ";\n\n"
        "const unpacked = Object.create(null);\n\n"
        "function getAtlas(kind) {\n"
        "    if (unpacked[kind]) return unpacked[kind];\n"
        "    const spec = DATA[kind];\n"
        "    if (!spec) return null;\n"
        "    const alpha = zlib.inflateSync(Buffer.from(spec.zlibBase64, 'base64'));\n"
        "    const obj = {\n"
        "        family: spec.family,\n"
        "        size: spec.size,\n"
        "        cacheKey: spec.cacheKey,\n"
        "        atlasW: spec.atlasW,\n"
        "        atlasH: spec.atlasH,\n"
        "        alpha: alpha,\n"
        "        sprites: spec.sprites\n"
        "    };\n"
        "    unpacked[kind] = obj;\n"
        "    return obj;\n"
        "}\n\n"
        "module.exports = {\n"
        "    getAtlas: getAtlas,\n"
        "    PROVENANCE: DATA.provenance\n"
        "};\n"
    )
    args.out.write_text(js, encoding="utf-8")
    print(f"Wrote {args.out} ({len(js)} bytes)")
    print(f"  surfaces: {surf_im.width}x{surf_im.height}, {len(surf_sprites)} sprites, b64={len(surf_b64)}B")
    print(f"  icons:    {icon_im.width}x{icon_im.height}, {len(icon_sprites)} sprites, b64={len(icon_b64)}B")


if __name__ == "__main__":
    main()
