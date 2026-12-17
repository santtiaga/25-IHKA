# BMW ID7 Real GPU E2E Verification Report

Verification summary for **2.5 Zone Climate `0.2.0`** targeting **BMW MGU ID7 (`1920×720`, `mgu-render/1`, OpenGL ES 2, Node.js 8)** with the MGU22 OEM visual layer and the `IHKA4` (`0x78`, `IHKA_G05` / `0F2830`, PN `64115B3ED63` → `64115B79352`) rear stratification damper service programme (`RoutineControl 0x31`, RID `0xA122`, selector `0x17`).

## Reproducing Locally

With `idrive7-apps` checked out alongside this repository (or passed via `--kit /path/to/idrive7-apps`) and `mgu-renderd` built in `idrive7-apps/kit/renderd/mgu-renderd`:

```bash
# Unit tests (all 9 suites)
for t in tests/*.test.js; do node "$t"; done

# Real ID7 mgu-renderd OpenGL ES 2 replay (6 scenarios, outputs 1920x720 PNGs)
node tools/run_id7_gpu_e2e_test.js --out /tmp/id7_damper_e2e
```

## Verified Scenarios (`1920×720`, `mgu-render/1`, `llvmpipe` OpenGL ES 2)

| Scenario | Verified Runtime / UDS Sequence | Stream & Render Check |
| :--- | :--- | :--- |
| `01_id7_climate_personal_readonly` | Functional `22 F1 50` (`78 0F2830` → `IHKA_G05`) + physical `22 F1 90` (`WBA31BN080CF89845`); strictly zero `0x31`/`0x10`/`0x3E` TX on boot | **PASS** — 4 frames, `1920×720`, `M.IMAGE = 0` |
| `01b_id7_climate_damper_active` | `BTN_IHKA_ARM` → touch drag on Page 0 45° rear scale (`25.0 °C`) → 500 ms debounce → `31 01 A1 22 17 35` → `71 01 A1 22 17 01 35` | **PASS** — 11 frames, `1920×720`, `M.IMAGE = 0` |
| `04_id7_system_identified` | Page 2 displays all 6 resolved ECUs (`0x12 DME8FF_R`, `0x18 GSB231`, `0x40 BDC_G05`, `0x60 KOMBSP18`, `0x63 HU_MGU`, `0x78 IHKA_G05`), VIN, SVT `HWEL 000051C7`, and `B58 -> BDC_BODY3 -> IK_CAN -> IHKA4 -> LIN #15` | **PASS** — 6 frames, `1920×720`, `M.IMAGE = 0` |
| `06_id7_ihka_service_live_flow` | Page 5 `70% Warm` (`0x46`) → NRC `0x7E` → automatic `10 03` Extended Session → retry `31 01 A1 22 17 46` → `71 01 ... 01 46` → `Read Result` `31 03 A1 22 17` → `71 03 ... 01 46` | **PASS** — 32 frames, `1920×720`, `M.IMAGE = 0` |
| `06b_id7_ihka_service_released_auto` | Page 5 `35% Mid` (`0x23`) with `10 03` escalation → `BTN_IHKA_STOP` (`31 02 A1 22 17`) → `10 01` Default Session restore → `IHKA4 / B58 auto` | **PASS** — 22 frames, `1920×720`, `M.IMAGE = 0` |
| `06c_id7_ihka_ineligible_blocked` | `0x78` reports `0F21B0` (`IHKA_G11`) in ID8 Sport theme → armed slider drag blocked with zero `0x31` TX; header shows `Detected: IHKA_G11 [0F21B0] · Required: IHKA_G05 [0F2830]` | **PASS** — 13 frames, `1920×720`, `M.IMAGE = 0` |

## Constraints Verified

- **Node.js 8 syntax compatibility:** Verified across all 9 runtime JS files (`app.json` targets BMW MGU ID7 Node.js 8 runtime).
- **`mgu-render/1` protocol compliance:** Every captured GPU stream uploads `M.ATLAS (4)` and cached `M.LAYER (6)` shell frames with **0** forbidden `M.IMAGE (11)` commands.
- **BMW ID7 font atlas audit:** Verified ASCII `-` (`-0.5°`) rather than Unicode `U+2212` across UI labels.
- **Safety interlocks:** Startup remains strictly read-only (`22 F1 50` / `22 F1 90`); `0x31` writes require explicit user Arm, exact `0x78` `IHKA_G05` (`0F2830`), `0–70%` clamp, `maxRetries: 0`, and double-gated `0x64 SYNC`.
