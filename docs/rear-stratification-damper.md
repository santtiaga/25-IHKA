# Rear Stratification Damper — Operating Principle & Service Programme Control

**Target Vehicle (Verified from Uploaded E-Sys Backup):** BMW G31 LCI 520d ECE LL RWD (`B47D20`, series `G031`, type key `31BN`, time criteria `1120`, VIN `WBA31BN080CF89845`)  
**I-Step:** Current/Last `S15A-24-07-530` · Shipment `S15A-20-11-528`  
**Climate Option Code:** `SA 534` (3/2-zone / "2.5-zone" IHKA) — **no `SA 4NB`** (no 4-zone rear FKA/HKA control unit or auxiliary rear blower)  
**Target Control Unit:** `IHKA4` (`0x78` on `IK_CAN`, SGBD `IHKA_G05`, `22 F1 50` SGBD index `0F2830`, HWEL `000051C7_001_000_000`, SWFL `000051C4_001_057_001`, CAFD `000051C9_004_028_002`)  
**BMW OEM Part Numbers:** `64115B3ED63` → `64115B4C6F0` → `64115B4AA19` → `64115B60A05` → `64115B6B582` → **`64115B79352`** (→ `64115B93B31`), BMW ETK diagram `64_2174` (*Control unit air conditioning sys.*)

---

## 1. Hardware & Vehicle Baseline

### 1.1 Part Numbers `64115B3ED63` and `64115B79352`
In BMW ETK Main Group `64` (*Heater and Air Conditioning*), Sub-Group `64_2174` (*Control unit air conditioning sys.*), both **`64115B3ED63`** and **`64115B79352`** identify the **IHKA4 climate control module** (`HWEL 000051C7`) in the same BMW supersession chain:

- `64115B3ED63` (discontinued) → `64115B4C6F0` → `64115B4AA19` → `64115B60A05` → `64115B6B582` → **`64115B79352`** (superseding replacement, later `64115B93B31`).
- Physically mounted behind the dashboard on the passenger side toward the center console, separate from the front IHKA button panel (BMW Technical Training `ST1604 G30 Climate Control`, §1.1).

### 1.2 Target Vehicle Network & SVT Topology (from `SVT_ECU.xml` & `FA.xml`)
- **`HU_MGU` (`0x63`)**: `SYSTEMBUS_ETHERNET` + `IK_CAN`, `HWEL 0000786A`, `22 F1 50` SGBD index `0F25B0` (`HU_MGU`). Hosts ID7 applications and BMW `InternalTasu` diagnostic transport.
- **`BDC_GW3` (`0x10`) / `BDC_BODY3` (`0x40`)**: `HWEL 00004159`, `22 F1 50` SGBD index `0F2680` (`BDC_G05`). Bridges `HU_MGU` (`SYSTEMBUS_ETHERNET`) to `IHKA4` (`IK_CAN`, `busID=20`), and reads the analog rear stratification potentiometer (`CAFD_00007083_032_083_011`, group `30A0 AirConditioning`).
- **`IHKA4` (`0x78`)**: `IK_CAN`, `ISO14229Enabled="true"`, `SecurityEnabled="false"`, `HWEL 000051C7_001_000_000`, `SWFL 000051C4_001_057_001`, `CAFD 000051C9_004_028_002` (811 bytes, SHA-256 `34d77c1787eff4e1a918a5996ef9023833e675548279eb37dea9f287e5709db9`), `22 F1 50` SGBD index **`0F2830`** → **`IHKA_G05`**.
- **No Rear Climate ECU**: Neither `FKA` (`0x79`) nor `HKA` (`0x7B`) is present in `SVT_ECU.xml`, matching `SA 534` without `SA 4NB`.

---

## 2. Operating Principle of the Rear Stratification Damper (`SA 534` / 3/2-Zone)

BMW designates standard G30/G31 `SA 534` as a **3/2-zone** (colloquially **2.5-zone**) system (`ST1604 G30 Climate Control`, §2.1 & §2.1.3):
- **"3"**: Three temperature-adjustable zones — driver, front passenger, and rear passenger compartment via **stratification**.
- **"2"**: Two independently controlled airflow/blower zones — driver and front passenger only.

### 2.1 End-to-End Signal & Mechanical Control Chain

```
[B58 Rear Stratification Wheel]   (Analog potentiometer + locator LED in rear console grille)
              │  (Analog voltage / resistance)
              ▼
      [BDC_BODY3 (0x40)]          (Monitors pot; DTC 804365 short-to-GND / 804366 open/B+)
              │  (IK_CAN via BDC_GW3 0x10)
              ▼
        [IHKA4 (0x78)]            (SGBD IHKA_G05 / 0F2830 · PN 64115B3ED63 / 64115B79352)
              │  (HVAC LIN bus, 4-pin daisy-chained stepper network)
              ▼
[Stepper Motor #15: Rear Vent]    (Bipolar stepper + integrated ASIC + reduction gearbox;
                                   DTC 80111B/C/D & 80112D blocking / desired position failed)
              │  (Mechanical shaft)
              ▼
  [Rear Stratification Damper]    (Blends cold post-evaporator air vs warm post-heater-core air
                                   feeding the under-console duct to the rear center vents)
```

1. **Manual Input (`B58` — Item #12 in `ST1604` Wiring Diagram):** A blue/red knurled thumbwheel on the rear center console ventilation grille rotates a conventional analog potentiometer. Rear passengers can also mechanically throttle/shut off air volume via the side grille shut-off wheels, while total air delivery comes solely from the single brushless front main blower motor in the passenger footwell.
2. **Input Acquisition (`BDC_BODY3`, `0x40`):** `BDC_BODY3` directly reads the rear stratification potentiometer signal (verified by BMW `bdc_g05` / `bdc_g11` fault definitions `804365` *Fond stratification control: Short circuit to ground* and `804366` *Line disconnection or short circuit to B+*) and broadcasts the setpoint over `IK_CAN` to `IHKA4`.
3. **Climate Arbitration (`IHKA4`, `0x78`):** `IHKA4` computes target flap positions for all **12 LIN stepper motors** on the HVAC distribution housing (defrost, fresh air, recirculation, left/right front blending, left/right front footwell, driver/passenger ventilation, driver/passenger stratification, and **#15 Stepper motor for ventilation, rear passenger compartment**).
4. **LIN Daisy-Chain Stepper Actuator & Calibration:**
   - All stepper motors share a 4-pin daisy-chained LIN harness (`KL30`, `GND`, `LIN-in`, `LIN-out`) and carry an integrated LIN ASIC driving a bipolar stepper motor through a high-ratio reduction gearbox.
   - **Auto-Addressing:** Because individual motors are mechanically interchangeable, `IHKA4` assigns LIN node addresses sequentially along the daisy chain via shunt-current auto-addressing.
   - **Reference Run / End-Stop Calibration:** During initialization/calibration (ISTA service function), `IHKA4` drives each flap to its mechanical end-stops using stall/blocking detection so step counts map accurately to `0%..100%` travel. Mechanical jamming or failed position reach logs `80111B`/`80111C`/`80111D` or `80112D` in `IHKA_G05`.
5. **Thermodynamic Mixing:** Inside the heater/A-C distribution box, filtered air passes through the evaporator and splits into a cold bypass path and a warm heater-core path. The rear stratification damper proportions the cold vs warm blend entering the center-console rear duct:
   - `0%` (`0x00`) = full cold/bypass stratification.
   - `0%..70%` (`0x00..0x46`) = observed continuous working stratification range on `IHKA_G05` `A122/0x17`.
   - `100%` (`0x64`, `SYNC`) = observed special state (NOT an ordinary linear end-stop; isolated and gated behind reference-position verification + fresh user arm).

### 2.2 Why the UDS Service Programme Is Required on `SA 534`
On `SA 534` vehicles (without 4-zone `SA 4NB`), `HU_MGU` only exposes **front** stratification over SOME/IP (`controlStratificationDR/PS`). There is no OEM SOME/IP method to command the rear stratification damper from iDrive, because BMW expects the rear thumbwheel (`B58` → `BDC_BODY3`) to be the sole user input. Consequently, controlling the rear stratification damper in software from `HU_MGU` uses `IHKA4`'s own **ISO 14229 UDS `RoutineControl` (`0x31`) service programme** over BMW's internal `InternalTasu` diagnostic gateway.

---

## 3. BMW Service Programme Protocol (`IHKA_G05` · `0x78` · `A122/0x17`)

### 3.1 Real-Car Discovery Fix (`22 F1 50` → `0F2830`)
BMW's `ReadOnlyDiag.discover()` broadcasts functional UDS `22 F1 50` (`ReadDataByIdentifier`, SGBD index) and returns the raw 6-hex-digit SGBD index per responding ECU. In BMW's EDIABAS/ISTA table (`sgbd_index.json`):
- **`78 0F2830` → `IHKA_G05`** (`IHKA4`, target G31 LCI / G05 / G20)
- `78 0F21B0` → `IHKA_G11` (pre-LCI `IHKA3` — rejected by eligibility guard)
- `78 0F2838` → `IHKA_G09` (rejected by eligibility guard)

`vehicle_profile.js` now resolves `78 0F2830` → `IHKA_G05` while preserving `sgbdIndex: '0F2830'`, and `ihka_actuator.js` checks both symbolic `'IHKA_G05'` and raw `'0F2830'` at `0x78`.

### 3.2 UDS RoutineControl Lifecycle Implemented in `ihka_actuator.js`

| Operation | UDS Request (to `0x78`) | Expected Positive Reply | Behavior & Safety Guard |
|---|---|---|---|
| **Start / Set Damper** | `31 01 A1 22 17 <XX>` | `71 01 A1 22 17 [record…]` | `<XX>` clamped to `0x00..0x46` (`0–70%`) for normal control; `maxRetries: 0`. |
| **Gated SYNC** | `31 01 A1 22 17 64` | `71 01 A1 22 17 [record…]` | Blocked unless `0%`, `35%`, or `70%` was accepted **and** user performed a fresh Arm. |
| **Stop / Return to Auto** | `31 02 A1 22 17` *(or `31 02 A1 22` on NRC `0x13`)* | `71 02 A1 22 [17 …]` | Terminates override, cancels keep-alive, restores `10 01` if extended session was opened, hands damper back to `IHKA4` / `B58` wheel. |
| **Request Routine Results** | `31 03 A1 22 17` *(or `31 03 A1 22` on NRC `0x13`)* | `71 03 A1 22 [17] <record…>` | Read-only query; logs and displays raw `routineStatusRecord` hex without inventing unverified angle scaling. |
| **Extended Session (on demand)** | `10 03` | `50 03 …` | Triggered **only** if `IHKA4` explicitly replies `7F 31 7E` or `7F 31 7F`; never triggered on timeout or `0x22`/`0x31`. |
| **Default Session Restore** | `10 01` | `50 01 …` | Sent automatically on `StopRoutine` when extended session was opened. |
| **Optional Keep-Alive** | `3E 00` (every 2000 ms) | `7E 00` | Opt-in toggle while override is active (`S3Server` protection); stopped immediately on Stop, SYNC, lock, or exit. |

### 3.3 Verification Boundary (Honest Provenance)
- **Confirmed from BMW primary sources & target vehicle backup:** `SA 534` 3/2-zone architecture (`ST1604`), `B58` → `BDC_BODY3` (`804365`/`804366`) → `IK_CAN` → `IHKA4` (`HWEL 000051C7`, `64115B3ED63`/`64115B79352`, `22 F1 50` index `0F2830` = `IHKA_G05`) → LIN stepper motor #15 (`80111B–D`/`80112D`), and `InternalTasu` UDS framing conventions (`10 03`, `3E 00`, `31`).
- **Still requires live stationary on-car ISTA capture on `WBA31BN080CF89845`:** exact byte layout of the `A122/0x17` `routineStatusRecord`, whether `31 02` / `31 03` expect the trailing `0x17` selector byte (handled automatically on NRC `0x13`), physical air-outlet temperature calibration of the linear `16–28 °C` ↔ `0–70%` mapping, and physical behavior of `0x64` (`SYNC`).

---

## 4. Application Integration (`main.js` & `app.json`)

- **Read-Only Boot:** Startup runs only `ReadOnlyDiag` (`22 F1 50` + `22 F1 90`) and displays `READ ONLY` in the header badge. Zero `0x31`, `0x10`, or `0x3E` frames leave the head unit until explicitly armed by the user.
- **Page 0 (`Climate · Rear zone`):** Unified OEM MGU22 45°-skewed 25-step scale (`16.0–28.0 °C` ↔ `0–70%`) with rotary-controller (`G.button`) and touch controls: `Arm damper`, `−0.5°`, `+0.5°`, `0% Cold`, `35% Mid`, `70% Warm`, `Auto (31 02)`, and live `IHKA4 0x78` status card.
- **Page 5 (`IHKA service`):** Full BMW service-programme workbench displaying ECU eligibility, `IHKA_G05 [0F2830]` / `HWEL 000051C7` / `64115B3ED63 / 64115B79352`, session & keep-alive telemetry, 25-step touch+rotary scale, `Arm / Recover`, `Stop / Auto (31 02)`, `Read Result (31 03)`, `Keep-Alive: ON/OFF`, strictly gated `SYNC (0x64)`, and live TX/RX UDS audit log.
