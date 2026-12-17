# Vendored MGU App Kit (`kit/` & `deploy/`)

This repository vendors the minimal subset of [`cauliflowermossgrape/idrive7-apps`](https://github.com/cauliflowermossgrape/idrive7-apps) (MIT license, see [LICENSE.idrive7-apps](LICENSE.idrive7-apps)) required to build, test, preview, and install **2.5 Zone Climate** as a completely self-contained BMW MGU ID7 application without cloning any external repository.

- **Upstream commit:** `fa3889af1030acb8815f093da8415757c0aafe51` (2026-12-04)
- **Vendored components:**
  - `kit/runtime/` — the 22 runtime modules reachable from `2.5 Zone Climate`, font atlases (`bold`, `gear`, `label`, `light`, `num`), `qrlog-dict-1.txt`, and `ru` locale/Cyrillic font support.
  - `kit/platform/permissions.json` — OAP platform permission manifest.
  - `kit/renderd/prebuilt/` — prebuilt x86-64 `mgu-renderd`, `mgu-inputgate.so`, HMI template/guard scripts, systemd units, and licenses.
  - `kit/tools/` — standalone `build.py`, `make_kit.py`, Node.js 8–compatible `extract_sdk.js`, `localize.py`, `pack_data.py`, `make_icon.js`, `oapgen/gen.js`, `hu-stub.js`, `preview.js`.
  - `deploy/` — `deploy-car.sh`, `mgu-app-install.sh` (with on-unit `oap-sdk` auto-extraction when built without a local BMW `oap-sdk/`), `mainapp-patch.js`, `make-car-kit.{sh,cmd}`, `push-to-car.{sh,ps1}`.

## Standalone Build Commands

```bash
# Build dist/zone_climate@0.2.0.mgu, dist/zone_climate@0.2.0.tgz, and dist/mgu-custom-apps.tar.gz
python3 kit/tools/make_kit.py

# Or build Russian-localized kit
python3 kit/tools/make_kit.py --language ru

# Optional: pre-bundle BMW oap-sdk from your own head unit before building
node kit/tools/extract_sdk.js /path/to/x_call/source/javascript/app.js oap-sdk
python3 kit/tools/make_kit.py --require-sdk

# Run unit tests + real 1920x720 mgu-renderd OpenGL ES 2 E2E tests
for t in tests/*.test.js; do node "$t"; done
node tools/run_id7_gpu_e2e_test.js --out /tmp/id7_e2e
```
