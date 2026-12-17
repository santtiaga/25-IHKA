#!/usr/bin/env python3
"""Hydrate additional MGU22 OEM LFS files and decode all RAMSES 27 bitmaps + shaders."""
import argparse
import json
import os
import re
import struct
import urllib.request
from pathlib import Path
from PIL import Image

ROOT = Path(__file__).resolve().parent.parent
REPO = ROOT / "MGU22_filesystem" / "extracted"
CACHE = ROOT / ".cache" / "mgu22_lfs"
OUT = ROOT / ".cache" / "mgu22_decoded"
LFS_URL = "https://github.com/santtiaga/2-5-zone-climate.git/info/lfs/objects/batch"

EXTRA_ICONS = [
    "icon_Climate_AC",
    "icon_Climate_Airdistribution",
    "icon_RearSeat",
    "icon_SeatHeating_LeftSeat",
    "icon_HeatingDistributionSeat",
    "icon_Minus_ClimateSlider",
    "icon_Plus_ClimateSlider",
    "icon_OutsideTemperature",
    "icon_CCMScrewWrench",
    "icon_Download",
    "icon_ListOfDevices",
    "icon_Lock",
    "icon_Warning",
]

EXTRA_REL_FILES = []
for icon in EXTRA_ICONS:
    base = f"swfk_0000a6b1_007_023_004/rootfs/id8/assetDB/icons/class_default/{icon}"
    for fname in ("wbitmaps.res", "wbitmaps.res.ids", "widget.pbw"):
        EXTRA_REL_FILES.append(f"{base}/{fname}")

# Also include climate_slider_round_button files if present
csrb = REPO / "swfk_0000a6b1_007_023_004/rootfs/id8/widgetasset/climate_slider_round_button"
if csrb.exists():
    for p in sorted(csrb.iterdir()):
        if p.is_file():
            EXTRA_REL_FILES.append(str(p.relative_to(REPO)))

# Also include widget_cursor and id8_panel_basic/selectionbar/functionbar? (already decoded in repo!)

def parse_lfs_pointer(path: Path):
    if not path.exists() or path.stat().st_size > 512:
        return None
    txt = path.read_text("utf-8", errors="ignore")
    if not txt.startswith("version https://git-lfs.github.com/spec/v1"):
        return None
    oid_m = re.search(r"oid sha256:([0-9a-f]{64})", txt)
    sz_m = re.search(r"size (\d+)", txt)
    if not oid_m or not sz_m:
        return None
    return oid_m.group(1), int(sz_m.group(1))

def hydrate(rel_files):
    to_fetch = []
    for rel in rel_files:
        src = REPO / rel
        dst = CACHE / rel
        if dst.exists() and dst.stat().st_size > 0 and parse_lfs_pointer(dst) is None:
            continue
        if not src.exists():
            continue
        ptr = parse_lfs_pointer(src)
        if ptr is None:
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(src.read_bytes())
        else:
            to_fetch.append((rel, dst, ptr[0], ptr[1]))
    if not to_fetch:
        print("All extra files already hydrated.")
        return
    print(f"Hydrating {len(to_fetch)} LFS objects...")
    by_oid = {}
    for rel, dst, oid, size in to_fetch:
        by_oid.setdefault(oid, []).append((rel, dst, size))
    objects = [{"oid": oid, "size": items[0][2]} for oid, items in by_oid.items()]
    req = urllib.request.Request(
        LFS_URL,
        data=json.dumps({"operation": "download", "transfers": ["basic"], "objects": objects}).encode(),
        headers={
            "Accept": "application/vnd.git-lfs+json",
            "Content-Type": "application/vnd.git-lfs+json",
        },
        method="POST",
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        data = json.loads(resp.read().decode())
    for obj in data.get("objects", []):
        oid = obj["oid"]
        dl = obj.get("actions", {}).get("download")
        if not dl:
            print(f"WARN: no download action for {oid}")
            continue
        dreq = urllib.request.Request(dl["href"], headers=dl.get("header", {}))
        with urllib.request.urlopen(dreq, timeout=30) as dr:
            blob = dr.read()
        for rel, dst, size in by_oid[oid]:
            dst.parent.mkdir(parents=True, exist_ok=True)
            dst.write_bytes(blob)
    print("Hydration complete.")

def lz4_decompress_block(src: bytes, expected_size: int) -> bytes:
    out = bytearray()
    i = 0
    n = len(src)
    while i < n:
        token = src[i]
        i += 1
        lit_len = token >> 4
        if lit_len == 15:
            while i < n:
                b = src[i]
                i += 1
                lit_len += b
                if b != 255:
                    break
        if lit_len:
            out.extend(src[i:i + lit_len])
            i += lit_len
        if i >= n:
            break
        offset = src[i] | (src[i + 1] << 8)
        i += 2
        if offset == 0:
            raise ValueError("Invalid LZ4 offset 0")
        match_len = (token & 0x0F) + 4
        if (token & 0x0F) == 15:
            while i < n:
                b = src[i]
                i += 1
                match_len += b
                if b != 255:
                    break
        pos = len(out) - offset
        for _ in range(match_len):
            out.append(out[pos])
            pos += 1
    if len(out) != expected_size:
        raise ValueError(f"LZ4 length mismatch: got {len(out)}, expected {expected_size}")
    return bytes(out)

def mip_dimensions(width: int, height: int):
    res = []
    while True:
        res.append((width, height))
        if width == 1 and height == 1:
            return res
        width = max(1, width // 2)
        height = max(1, height // 2)

def rgba_mip_prefix(raw_size: int, width: int, height: int):
    if raw_size % 4:
        return None
    target_pixels = raw_size // 4
    total = 0
    prefix = []
    for dims in mip_dimensions(width, height):
        prefix.append(dims)
        total += dims[0] * dims[1]
        if total == target_pixels:
            return prefix
        if total > target_pixels:
            return None
    return None

def decode_bitmap_res(res_path: Path, ids_path: Path, out_dir: Path):
    data = res_path.read_bytes()
    marker = data.find(b"[GitHash:")
    pre_end = data.find(b"\n", marker) + 1
    resource_type, index_offset, toc_count = struct.unpack_from("<QQQ", data, pre_end)
    if resource_type != 57:
        raise ValueError(f"Expected type 57, got {resource_type}")
    toc_base = pre_end + 24
    toc_records, toc_hashes = [], {}
    for idx in range(toc_count):
        pos = toc_base + idx * 24
        toc_hash = data[pos:pos + 16]
        meta_off = struct.unpack_from("<Q", data, pos + 16)[0]
        toc_hashes[toc_hash.hex()] = idx
        toc_records.append((toc_hash, meta_off))
    names = {}
    if ids_path.exists():
        for line in ids_path.read_text("utf-8", errors="ignore").splitlines():
            m = re.fullmatch(r"0x([0-9a-fA-F]{32})\s+(.+?)\s*", line)
            if not m:
                continue
            printed = bytes.fromhex(m.group(1))
            canonical = printed[:8][::-1] + printed[8:][::-1]
            key = canonical.hex()
            if key in toc_hashes and toc_hashes[key] not in names:
                names[toc_hashes[key]] = m.group(2)
    by_data_hash = {}
    for idx, (toc_hash, off) in enumerate(toc_records):
        size, res_idx, reserved = struct.unpack_from("<QQQ", data, off)
        data_hash = data[off + 24:off + 40]
        width, height, fmt = struct.unpack_from("<III", data, off + 56)
        by_data_hash[data_hash] = {
            "toc_index": idx,
            "name": names.get(idx, f"toc_{idx:02d}"),
            "width": width,
            "height": height,
            "format_code": fmt,
        }
    count = struct.unpack_from("<I", data, index_offset)[0]
    pos = index_offset + 4
    out_dir.mkdir(parents=True, exist_ok=True)
    decoded = []
    for di in range(count):
        kind = struct.unpack_from("<I", data, pos)[0]
        data_hash = data[pos + 4:pos + 20]
        raw_size, comp_size, payload_off, record_size = struct.unpack_from("<IIII", data, pos + 20)
        pos += 36
        meta = by_data_hash[data_hash]
        payload_size = comp_size if comp_size else raw_size
        header_size = record_size - payload_size
        encoded = data[payload_off + header_size:payload_off + record_size]
        raw = lz4_decompress_block(encoded, raw_size) if comp_size else encoded
        w, h = meta["width"], meta["height"]
        safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", meta["name"])
        bpp, rem = divmod(raw_size, w * h)
        mode = {1: "L", 3: "RGB", 4: "RGBA"}.get(bpp) if rem == 0 else None
        png_path = None
        if mode:
            img = Image.frombytes(mode, (w, h), raw)
            png_path = out_dir / f"{safe}.png"
            img.save(png_path, optimize=True)
        else:
            levels = rgba_mip_prefix(raw_size, w, h)
            if levels:
                mode = f"RGBA-mip({len(levels)})"
                img = Image.frombytes("RGBA", (w, h), raw[:w * h * 4])
                png_path = out_dir / f"{safe}.png"
                img.save(png_path, optimize=True)
            else:
                mode = f"RAW({raw_size}B,fmt={meta['format_code']})"
                (out_dir / f"{safe}.raw").write_bytes(raw)
        decoded.append((meta["name"], w, h, mode, png_path))
    return decoded

def decode_effects_res(res_path: Path, ids_path: Path, out_dir: Path):
    data = res_path.read_bytes()
    out_dir.mkdir(parents=True, exist_ok=True)
    # Extract GLSL shaders directly by scanning for #version or precision/attribute/uniform blocks,
    # or parse RAMSES effect records cleanly.
    marker = data.find(b"[GitHash:")
    pre_end = data.find(b"\n", marker) + 1
    resource_type, index_offset, toc_count = struct.unpack_from("<QQQ", data, pre_end)
    toc_base = pre_end + 24
    toc_hashes = {}
    for idx in range(toc_count):
        pos = toc_base + idx * 24
        toc_hashes[data[pos:pos + 16].hex()] = idx
    names = {}
    if ids_path.exists():
        for line in ids_path.read_text("utf-8", errors="ignore").splitlines():
            m = re.fullmatch(r"0x([0-9a-fA-F]{32})\s+(.+?)\s*", line)
            if not m:
                continue
            printed = bytes.fromhex(m.group(1))
            canonical = printed[:8][::-1] + printed[8:][::-1]
            key = canonical.hex()
            if key in toc_hashes:
                names[toc_hashes[key]] = m.group(2)
    count = struct.unpack_from("<I", data, index_offset)[0]
    pos = index_offset + 4
    effects = []
    for di in range(count):
        kind = struct.unpack_from("<I", data, pos)[0]
        data_hash = data[pos + 4:pos + 20]
        raw_size, comp_size, payload_off, record_size = struct.unpack_from("<IIII", data, pos + 20)
        pos += 36
        # In RAMSES 27 effects, payload starts with effect metadata + LZ4 or plain strings
        rec = data[payload_off:payload_off + record_size]
        # Try extracting readable GLSL strings or decompressing LZ4 tail
        payload_size = comp_size if comp_size else raw_size
        header_size = record_size - payload_size
        if header_size > 0 and comp_size:
            try:
                raw = lz4_decompress_block(rec[header_size:], raw_size)
            except Exception:
                raw = rec
        else:
            raw = rec
        # Extract strings: effect name, vertex shader, fragment shader
        chunks = re.findall(rb"[ -~\r\n\t]{16,}", raw)
        glsl = [c.decode("utf-8", "ignore") for c in chunks if b"gl_Position" in c or b"gl_FragColor" in c or b"void main" in c]
        ename = names.get(di, f"effect_{di:02d}")
        safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", ename)
        for j, src in enumerate(glsl):
            ext = "vert" if "gl_Position" in src else "frag"
            p = out_dir / f"{safe}_{j}.{ext}"
            p.write_text(src, encoding="utf-8")
        effects.append((ename, len(glsl)))
    return effects

def main():
    global REPO, CACHE, OUT
    parser = argparse.ArgumentParser(description="Hydrate MGU22 OEM LFS assets and decode RAMSES 27 bitmaps/shaders.")
    parser.add_argument("--extracted", type=Path, default=REPO, help="Path to MGU22_filesystem/extracted")
    parser.add_argument("--cache", type=Path, default=CACHE, help="Directory for hydrated LFS objects")
    parser.add_argument("--out", type=Path, default=OUT, help="Output directory for decoded PNGs and GLSL shaders")
    args = parser.parse_args()
    REPO, CACHE, OUT = args.extracted.resolve(), args.cache.resolve(), args.out.resolve()
    hydrate(EXTRA_REL_FILES)
    print("\n=== DECODING WIDGET ASSETS ===")
    widgets = [
        ("id8_Background_Stage", "swfk_0000a6b1_007_023_004/rootfs/id8/widgetasset/deliveries/background/Stage/id8_Background_Stage"),
        ("id8_panel_climatearea", "swfk_0000a6b1_007_023_004/rootfs/id8/widgetasset/deliveries/panel/id8_panel_climatearea"),
        ("id8_panel_climate_drawer", "swfk_0000a6b1_007_023_004/rootfs/id8/widgetasset/deliveries/panel/id8_panel_climate_drawer"),
        ("climate_slider_round_button", "swfk_0000a6b1_007_023_004/rootfs/id8/widgetasset/climate_slider_round_button"),
    ]
    for label, rel in widgets:
        d = CACHE / rel
        if not d.exists():
            continue
        for rname in ("bitmaps.res", "wbitmaps.res"):
            rp = d / rname
            if rp.exists() and rp.stat().st_size > 0:
                res = decode_bitmap_res(rp, d / (rname + ".ids"), OUT / label / "bitmaps")
                print(f"[{label}] {rname}: {len(res)} bitmaps")
                for name, w, h, mode, p in res:
                    print(f"  - {name}: {w}x{h} {mode}")
        ep = d / "effects.res"
        if ep.exists() and ep.stat().st_size > 0:
            effs = decode_effects_res(ep, d / "effects.res.ids", OUT / label / "shaders")
            print(f"[{label}] effects.res: {effs}")

    print("\n=== DECODING ASSETDB ICONS ===")
    icon_root = CACHE / "swfk_0000a6b1_007_023_004/rootfs/id8/assetDB/icons/class_default"
    for icon_dir in sorted(icon_root.iterdir()):
        if not icon_dir.is_dir():
            continue
        rp = icon_dir / "wbitmaps.res"
        if not rp.exists():
            continue
        res = decode_bitmap_res(rp, icon_dir / "wbitmaps.res.ids", OUT / "icons" / icon_dir.name)
        for name, w, h, mode, p in res:
            bbox = None
            if p and p.exists():
                im = Image.open(p).convert("RGBA")
                bbox = im.getchannel("A").getbbox()
            print(f"  {icon_dir.name:<38} -> {w}x{h} {mode:<16} alpha_bbox={bbox}")

if __name__ == "__main__":
    main()
