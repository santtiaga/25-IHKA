# IHKA diagnostics — research notes

## Target

Initial vehicle: BMW G31 LCI 520d MHEV (2021). SVT identifies the climate ECU base variant as
`IHKA4`; the diagnostic family used for the current research is `IHKA_G05`.

## Candidate routine

The public SGBD description for `IHKA_G05` lists routine `A122` (`KLAPPENMOTOREN_POSITIONEN`)
with selector `0x17` named `TEMPERATUR_LUFTVERTEILUNG_HINTEN`.

Candidate request shape reconstructed from the SGBD routine argument table:

```
31 01 A1 22 17 XX
```

This is a protocol reconstruction, not a captured ISTA request and not validated on the target car.
The routine's result table includes rear air-distribution and rear mixed-air actual-position fields,
but the exact field corresponding to the ISTA actuator test still needs correlation.

## Position semantics — do not assume

Vehicle observation supplied during development:
- 0–70% is the working range.
- 100% is a SYNC/special state, not an ordinary mechanical end-stop.

Therefore normal UI targets must be constrained to 0–70%. The app must not send 100% as a
normal position command. The UI should represent SYNC as its own explicit operation only after
the correct vehicle-side command has been identified and validated.

## Required validation before actuation is enabled

1. Capture the complete ISTA actuator-test request and response for the rear temperature/air-volume
   flap at each relevant position.
2. Correlate the physical actuator movement with the `0x17` selector and all relevant result fields.
3. Confirm the RoutineControl stop and result-request sequence from the actual SGBD and/or capture.
4. Verify behavior on the target vehicle with the engine/ignition state and vehicle stationary.
5. Add strict bounds, explicit confirmation, timeout handling, read-back and an audit log.

## Experimental first-pass test implementation

The app now has a separately isolated experimental writer. It uses the pinned App Kit Diag
transport directly; ReadOnlyDiag remains unchanged and is still used for discovery and VIN reads.

The manually armed test page sends one physical request to discovered ECU address 0x78. The slider can issue integer positions throughout 0–70; the table below lists only the three reference positions used by the SYNC interlock:

```
31 01 A1 22 17 XX
```

Candidate values implemented from the working table:

| UI target | XX |
|---|---:|
| 0% | `00` |
| 35% | `23` |
| 70% | `46` |
| SYNC | `64` |

The writer requires a discovered IHKA entry at 0x78 and an explicit Arm action before the first test command. After a positive ordinary response, the temperature slider remains armed for subsequent user touch/release actions; the separate SYNC action requires a fresh Arm action. Transport-level retries are disabled. The page displays the raw positive/negative response or timeout. The current parser accepts only a positive response beginning `71 01 A1 22 17`; a shorter `71 01 A1 22` response is classified as unexpected. This response shape is implementation-specific and still requires a target-car/ISTA capture. An accepted response does not prove that the flap physically reached the requested position. The exact IHKA variant and selector
semantics are still not independently confirmed by a captured target-car exchange.

For the first vehicle test, keep the car safely stationary, ignition on, and observe the rear flap.
Start with a small/known target, then compare the reported response and physical movement. Do not
send SYNC until ordinary position commands have been observed and the meaning of `0x64` is confirmed.
No automatic retries are performed, to avoid repeating an actuator command after an uncertain result.


## Exact target-vehicle evidence from the E-Sys backup

The supplied `backup_bmw.zip` was reopened and verified. Its E-Sys report records current/last I-Step `S15A-24-07-530` and shipment `S15A-20-11-528`.

SVT record for the climate ECU:

- Base variant: `IHKA4`
- Physical diagnostic offset: decimal 120 = `0x78`
- Bus: `IK_CAN`
- HWEL: `000051C7_001_000_000`
- CAFD: `000051C9_004_028_002`
- BTLD: `0000AC95_001_009_012`
- SWFL: `000051C4_001_057_001`

The DTC report labels the ECU `IHKA_G05` and records `80130B — AC-LIN2 No communication` in its 2025-09-06 snapshot. This supports the current diagnostic-family lead but does not validate the A122 routine.

The IHKA NCD in the backup is `CAFD_000051C9_004_028_002.ncd` (811 bytes; SHA-256 `34d77c1787eff4e1a918a5996ef9023833e675548279eb37dea9f287e5709db9`).

The same SVT identifies `BDC_BODY3` at physical offset `0x40`, on `SYSTEMBUS_ETHERNET`, with seven CAFD records in the backup. Their NCDs are indexed in `docs/ihka-research-consolidation-2026-12-01.md`. These NCD bytes are not a substitute for the matching CAFD/FDL parameter dictionary.

## Current service programme implementation — exact capabilities, not vehicle validation

The app now implements the full BMW `IHKA_G05` (`0x78` / `0F2830`) rear stratification damper service programme in `ihka_actuator.js`, `vehicle_profile.js`, and `main.js` (see [rear-stratification-damper.md](rear-stratification-damper.md) for the complete operating principle and ETK `64115B3ED63` → `64115B79352` hardware analysis):

- Startup vehicle identification remains strictly read-only: functional ECU discovery uses UDS `22 F1 50` (resolving real-car 6-hex SGBD indices including `78 0F2830` → `IHKA_G05`, `40 0F2680` → `BDC_G05`, `63 0F25B0` → `HU_MGU`), and VIN reads use physical `22 F1 90`.
- Both Page 0 (`Climate · Rear zone`) and Page 5 (`IHKA service`) stay `READ ONLY` until the user explicitly arms the service programme; zero `0x31`, `0x10`, or `0x3E` frames are sent on startup.
- Target ECU eligibility strictly requires `0x78` positively identified as `IHKA_G05` / `0F2830` (rejecting pre-LCI `IHKA_G11` / `0F21B0` and unknown units).
- The rear stratification damper scale maps 16.0–28.0 °C (0.5 °C steps) linearly to integer positions 0–70% (`0x00..0x46`) via both touchscreen drag and iDrive ZBE4 rotary-controller buttons (`−0.5°`, `+0.5°`, `0% Cold`, `35% Mid`, `70% Warm`), with 500 ms debounce on drag/nudge.
- **RoutineControl lifecycle:**
  - `31 01 A1 22 17 XX`: StartRoutine position command (`0x00..0x46`, or gated `0x64` SYNC). Positive reply requires `71 01 A1 22 17 ...` and captures trailing raw `routineStatusRecord` bytes.
  - `31 02 A1 22 17` *(falling back to 3-byte `31 02 A1 22` only on NRC `0x13`)*: StopRoutine to release override and return rear damper control to `IHKA4` / `B58` rear thumbwheel.
  - `31 03 A1 22 17` *(falling back to 3-byte `31 03 A1 22` only on NRC `0x13`)*: RequestRoutineResults to read raw routine status/telemetry bytes without fabricating uncalibrated scaling.
  - `10 03` Extended Diagnostic Session is opened **only** if `IHKA4` explicitly replies NRC `0x7E` or `0x7F`; `10 01` Default Session is restored on `StopRoutine`.
  - Optional `3E 00` (`TesterPresent` → `7E 00`) 2 s keep-alive timer while override is held, cancelled immediately on Stop, SYNC, lock, or exit.
- Transport retries are disabled (`maxRetries: 0`); any timeout, unexpected reply, or non-session NRC locks actuation until explicit user recovery. All TX/RX frames are recorded in a bounded audit log displayed on Page 5.
- The SYNC (`0x64`) button requires an accepted reference position of `0%`, `35%`, or `70%`, followed by a fresh explicit Arm action.

A positive UDS acknowledgement remains only an ECU routine acknowledgement. It does not establish physical movement, position feedback or a valid calibration.

## Evidence still required

Before relying on the service programme as a calibrated temperature control on the target vehicle (`WBA31BN080CF89845`), capture a complete stationary ISTA exchange for `A122/0x17` (`31 01`, `31 02`, `31 03`), decode the exact `routineStatusRecord` byte fields, observe rear flap motion and vent temperature while stationary, and confirm the physical effect of `0x64` (`SYNC`). The 0–70% working range and 100% (`0x64`) special-state interpretation remain the user's observed working model, not an independently decoded transfer function.
