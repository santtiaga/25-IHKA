#!/bin/sh
# Self-contained build + test + car-kit packaging for 2.5 Zone Climate (macOS & Linux).
#
# Usage:
#   ./build.sh                 # English build -> dist/mgu-custom-apps.tar.gz + dist/santtiaga_25ihka@0.3.1.mgu
#   ./build.sh --language ru   # Russian build -> dist/mgu-custom-apps-ru.tar.gz
#   ./build.sh --require-sdk   # Require local oap-sdk/ instead of unit-SDK auto-extract
set -eu

ROOT=$(cd "$(dirname "$0")" && pwd)
cd "$ROOT"

echo "[1/3] Running unit tests..."
for t in tests/state.test.js tests/vehicle_profile.test.js tests/ihka_actuator.test.js tests/climate_scale_geometry.test.js tests/mgu22_oem_ui.test.js; do
    node "$t"
done

echo "[2/3] Building BMW MGU ID7 package & car kit..."
python3 kit/tools/make_kit.py "$@"

echo "[3/3] Verifying KIT_SUMS checksums (macOS & Linux compatible)..."
python3 - <<'PY'
import hashlib, pathlib, sys
for kit_dir in sorted(pathlib.Path("dist").glob("mgu-custom-apps*")):
    if not kit_dir.is_dir():
        continue
    sums = kit_dir / "KIT_SUMS"
    if not sums.is_file():
        continue
    for line in sums.read_text(encoding="utf-8").splitlines():
        if not line.strip():
            continue
        want, rel = line.split("  ", 1)
        got = hashlib.md5((kit_dir / rel).read_bytes()).hexdigest()
        if got != want:
            sys.exit(f"CHECKSUM MISMATCH in {kit_dir}/{rel}: {got} != {want}")
    print(f"KIT_SUMS verified OK: {kit_dir}")
PY

echo ""
echo "Build complete:"
ls -lh dist/*.mgu dist/*.tgz dist/*.tar.gz 2>/dev/null || true
echo ""
echo "Next step — push & install onto BMW MGU head unit from Mac:"
echo "  HU=root@<head-unit-ip> ./deploy/push-to-car.sh check"
echo "  HU=root@<head-unit-ip> ./deploy/push-to-car.sh install"
echo "Or copy dist/mgu-custom-apps/ to a USB stick and run on the unit:"
echo "  sh deploy-car.sh check && sh deploy-car.sh install"
