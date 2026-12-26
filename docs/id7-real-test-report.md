# BMW ID7 Real GPU E2E Verification Report (`v0.3.4`)

Verification summary for **2.5 Zone Climate `0.3.4`** (`santtiaga_25ihka`) targeting **BMW MGU ID7 (`1920×720`, `mgu-render/1`, OpenGL ES 2, Node.js 8)** with the native **MGU22 (OS 8 / ID8)** visual layer, custom `140×140` rear climate console app icon, title-only top HMI header (no `Settings` clutter), borderless MGU22 scale & tile illumination (`fx_buttonbarslider` / `id8_cursor`), single-tab Climate layout (plus temporary pre-release `Debug` tab), iDrive ZBE4 rotary-first segmented temperature scale with **1200 ms sliding debounce** (and **0 ms instant dispatch** for `MAX A/C`, `MAX HEAT`, `SYNC`, and `REAR CLIMA` / `IHKA`), and `IHKA4` (`0x78`, `IHKA_G05` / `0F2830`, PN `64115B3ED63` → `64115B79352`) rear stratification damper service programme (`RoutineControl 0x31`, RID `0xA122`, selector `0x17`).

## Reproducing Locally

All runtime and renderer dependencies are vendored under `kit/` (with `kit/renderd/mgu-renderd` prebuilt for Linux/MGU verification):

```bash
# Unit tests (all 5 suites)
for t in tests/*.test.js; do node "$t"; done

# Standalone build + KIT_SUMS verification
./build.sh

# Real ID7 mgu-renderd OpenGL ES 2 replay (9 scenarios, outputs 1920x720 PNGs)
node tools/run_id7_gpu_e2e_test.js --out /tmp/id7_e2e
```

## Verified Scenarios (`1920×720`, `mgu-render/1`, `llvmpipe` OpenGL ES 2)

| # | Scenario | Verified Runtime / UDS / Rotary Sequence | Stream & Render Check |
| :--- | :--- | :--- | :--- |
| 1 | `01_id7_standby_raw_cabin_temp` | Functional `22 F1 50` (`78 0F2830` → `IHKA_G05`) + physical `22 F1 90` (`WBA31BN080CF89845`); `barH() === 0`; 2 left-rail tabs (`Climate`, `Debug`), title-only top header (`tabs === []`, no `Settings`); `Temperature` shows `21.4 °C` raw cabin temp with dimmed pointer at `21.4 °C`; strictly zero `0x31` TX | **PASS** — `1920×720`, `M.IMAGE = 0` |
| 2 | `02_id7_armed_rotary_first_scale` | `REAR CLIMA` ON → `_ring()[0] === 'tgt:rear_scale'` (scale is first selectable element with borderless MGU22 ambient illumination); rotary press enters edit mode → `+7` detents (`21.5 → 25.0 °C`) → rotary confirm immediately flushes `31 01 A1 22 17 35` → `71 01 A1 22 17 01 35` | **PASS** — `1920×720`, `M.IMAGE = 0` |
| 2b | `02b_id7_scale_rotary_editing` | Live rotary dialing (`scaleRotaryEditing === true`, `1200 ms` sliding debounce): turning `+2` → `650 ms` → `+2` → `650 ms` → `+3` (`25.0 °C`) sends **0 intermediate `0x31` frames**, then sends **1 single final `31 01 A1 22 17 35`** after `1200 ms`; verifies borderless MGU22 `IsEditMode` glow | **PASS** — `1920×720`, `M.IMAGE = 0` |
| 3 | `03_id7_max_ac_0pct` | Rotary turned `+4` clicks (pending `1200 ms` timer), then `MAX A/C` clicked → cancels pending rotary timer and sends `31 01 A1 22 17 00` (`0%`) immediately (`0 ms` delay) | **PASS** — `1920×720`, `M.IMAGE = 0` |
| 4 | `04_id7_max_heat_70pct_ext_session` | `MAX HEAT` button in `ID8 Sport` → immediate `28.0 °C` → NRC `0x7E` → automatic `10 03` Extended Session → retry `31 01 A1 22 17 46` (`70%`) → `71 01 A1 22 17 01 46` | **PASS** — `1920×720`, `M.IMAGE = 0` |
| 5 | `05_id7_sync_100pct` | `SYNC` button → immediate `31 01 A1 22 17 64` (`100%`) → `71 01 A1 22 17 02 64` | **PASS** — `1920×720`, `M.IMAGE = 0` |
| 6 | `06_id7_rear_clima_release_auto` | `REAR CLIMA` OFF → immediate `31 02 A1 22 17` + `10 01` Default Session restore → returns to inactive `raw cabin temp` readout | **PASS** — `1920×720`, `M.IMAGE = 0` |
| 7 | `07_id7_debug_tab_temp` | Temporary `Debug` tab (`rail_1`): `31 03 A1 22 17` Read Result (`01 46`), `Grab Catalog` (`1263 B`), live SOME/IP signals, timestamped UDS audit log | **PASS** — `1920×720`, `M.IMAGE = 0` |
| 8 | `08_id7_ineligible_ecu_blocked` | `0x78` reports `0F21B0` (`IHKA_G11`): `REAR CLIMA` and scale disabled, quiet warning notice shown, strictly zero `0x31` TX | **PASS** — `1920×720`, `M.IMAGE = 0` |

## Constraints Verified

- **Node.js 8 syntax compatibility:** Verified across all 13 runtime JS files (`app.json` targets BMW MGU ID7 Node.js 8 runtime).
- **`mgu-render/1` protocol compliance:** Every captured GPU stream uploads `M.ATLAS (4)` and cached `M.LAYER (6)` shell frames with **0** forbidden `M.IMAGE (11)` commands.
- **MGU22 native design language:** Title-only top header (`headerSettings: false`, zero `Settings` next to title), pure `PanelBasic` specular edge, direct-on-glass `Climate` surface, genuine `climatecontrol_button.png` idle vs `climatecontrol_button_selected.png` active trapezoid states, solid SDF anti-aliased `cv.quad` pointer, unboxed `SelectionBar`, and borderless MGU22 `fx_buttonbarslider` / `id8_cursor` illumination on the focused and actively dialed temperature scale.
- **Safety interlocks:** Startup remains strictly read-only (`22 F1 50` / `22 F1 90`); `0x31` writes require explicit `REAR CLIMA` activation, exact `0x78` `IHKA_G05` (`0F2830`), `0–70%` thermal clamp (`100%` reserved for `SYNC`), and `maxRetries: 0`.
