# Hardware BOM & Physical Budget (Draft)

> Status: **Draft — finalizing BOM is currently blocked on measuring Plaud Note 5V draw when already fully charged (~99–100%) to decide Option A vs. Option B.**

## Reference Dimensions & Specs — Plaud Note

- **Length:** ~85.6 mm
- **Width:** ~54.1 mm
- **Thickness:** ~2.99 mm
- **Weight:** ~30 g
- **Internal Battery:** 400 mAh
- **Charging Interface:** Proprietary 4-pin magnetic pads on **back face, bottom center** (rated DC 5V / 0.5A; **bench-measured active charge: 5V / ~0.2A / ~1W**; ~2 hours full charge)
- **Status LED:** Solid **purple** while charging, solid **green** when full

## Target Dock Envelope & Use Case

- **Use Case:** Pocket-sized, cord-free, battery-powered **drop-on landing pad** for the **bare Plaud Note** (sits loose on a desk, nightstand, or kitchen table; packs easily for travel). Taking the Plaud off the dock before recording is expected.
- **Draft v0.1 Footprint:** `60.1 × 91.6 mm` (bare Plaud `54.1 × 85.6 mm` + `0.4 mm` clearance + `2.6 mm` rim wall per side, with twin curved side finger-lift scoops).
- **Draft v0.1 Thickness:** `17.4 mm` shell (`18.59 mm` with bare Plaud docked; Plaud sits `1.19 mm` proud above the `1.8 mm` tray rim). Support-free 2-piece split at `Z = 12.4 mm` (`bottom_tub` + `top_tray` + `mag_retainer`).

## Candidate Components

| Subsystem | Candidate Part | Notes |
| --- | --- | --- |
| MCU | **Seeed XIAO ESP32S3** (21 × 17.5 mm, 8 MB PSRAM, onboard LiPo charger) *or* **ESP32-C3 SuperMini** | Both support 2.4 GHz Wi-Fi + BLE 5; **ESP32-C3 SuperMini** already hardware-verified at 260 KB/s w/ 193 KB free heap |
| Storage | Compact SPI microSD module | Local recording buffer (travel/offline) & `session_id` sync ledger |
| Battery | **Nokia BL-5C** (on-hand, measured **53.3 × 33.9 × 5.7 mm**, 3.7 V nominal / 4.2 V full, ~1020 mAh / ~3.8 Wh) | Verified holding charge & flat (5.7 mm); built-in PCM protection; standard 4.2 V Li-ion charger compatible (~1.5–1.8 full Plaud charges). Mounted lengthwise on `-X` side in Draft v0.2 CAD with contacts facing `+Y`. |
| Battery Contacts | **2× on-hand leaf-spring battery contacts** (mounted in an integrated 3D-printed 2-channel carrier block) | Zero extra parts to order; keeps BL-5C removable with zero soldering to the cell. Printed carrier in `bottom_tub` has a center anti-short divider, flat glue backing faces, and top hook-in slots (`+` and `-` wired, middle `BSI` pad unused). |
| Power & Trigger | **Option A:** Auto-wake 5V power-bank PMIC (e.g., IP5306/IP5328/SW6106) *or* **Option B:** USB-C LiPo charger + low-Iq 3.3V LDO + GPIO-switched 5V boost + presence sensor | Decided by USB power-meter bench test (see below) |
| Presence Sensor *(Option B only)* | Hall-effect sensor (e.g., DRV5032) *or* low-force SMD tray microswitch | Wakes ESP32 from deep sleep on drop-in regardless of Plaud battery level |
| Magnetic Head | Spare OEM Plaud 4-pin magnetic cable (shortened, **5V + GND only**) | Flush-mounted in top face |

## Power & Dock-Trigger Options (Pending Bench Test)

See `docs/architecture.md` for full state-machine and trade-off details. Summary of the two candidates:

### Option A — Charge-Current Auto-Wake (Power-Bank PMIC)
- **How it works:** A single auto-wake power-bank board boosts the LiPo to 5V only when a load (the Plaud) connects, booting the ESP32 directly. Once the ESP32 sleeps and the Plaud hits 100%, total draw falls below ~50 mA and the PMIC shuts 5V off completely (**0 µA idle**).
- **Pros:** Minimum part count/wiring, 0 µA standby, automatic full-charge shutoff.
- **Cons / Risks:** May fail to wake when re-docking after a quick 2–5 min note at ~98–99% Plaud battery; stays continuously powered while the dock itself is plugged into USB-C; cannot wake on a timer to retry travel uploads once back home.

### Option B — Always-On 3.3V LDO + Presence Trigger + Switched 5V Boost
- **How it works:** ESP32 runs off a low-Iq 3.3V LDO in deep sleep (~15–25 µA). A hidden Hall sensor (or tray microswitch) wakes the ESP32 on every drop-in; the ESP32 gates a dedicated 5V boost converter to the Plaud magnetic head (holding it on in deep sleep via GPIO hold while charging, then turning it off when full or lifted).
- **Pros:** 100% reliable trigger even at 99–100% Plaud battery; works identically on LiPo or USB-C; can skip charging when Plaud is already near full; supports periodic upload retries when returning from travel.
- **Cons / Risks:** More discrete boards/wiring and requires physical placement of the presence sensor.

### USB Power-Meter Bench Test (Before Finalizing Power BOM)
- [x] Measure steady Plaud charging current at <80% battery (purple LED): **5 V, ~0.2 A (~1 W)** *(~0.5C for the 400 mAh cell — well above typical ~50 mA PMIC cutoff during active charging, and very easy on a compact 5 V boost + Nokia BL-5C)*
- [ ] Measure steady Plaud current at 100% full (green LED) *(just hit green LED: **~0.08 A / 80 mA**; unplug/replug spiked to **0.13 A** then settled back to **0.08 A** — waiting to see if it tapers down to ~0.00 A after CV termination or stays at ~0.08 A)*
- [ ] Measure plug-in spike & steady current when re-docking after a 2–5 min recording starting from 100% (~99%)
- [ ] Verify whether applying 5V automatically wakes idle Plaud BLE advertising (`0x504C`)

## Mechanical & Assembly Hardware (Draft v0.1 Enclosure)

| Part | Qty | Spec / Notes |
| --- | --- | --- |
| 3D-Printed Parts | 3 | `bottom_tub` + `top_tray` + `mag_retainer` (~36 cm³ / ~45 g PLA or PETG, support-free; generated in `hardware/enclosure/`) |
| Case Fasteners | 4 | **M2 × 14 mm** countersunk flat-head screws (DIN 7991) — self-tapping (`Ø1.85 mm` pilot) *or* **M2 × 3 mm** brass heat-set inserts (`Ø3.2 mm` boss) |
| Retainer Fasteners | 2 | **M2 × 4 mm** pan-head screws securing `mag_retainer` under the OEM magnetic head |
| Anti-Slip Feet | 4 | **Ø8 mm × 1 mm** stick-on silicone bumper dots (bottom locating dimples) |
| Misc Wiring | — | 26–28 AWG silicone wire, Kapton tape / thin foam pad for battery cushioning |

## Open Mechanical Decisions

- [x] **Bare vs. cased fit:** Locked in for the **bare Plaud Note** (day-to-day carry is bare; portable drop-on landing pad for desk/nightstand/table/travel).
- [x] **Alignment geometry:** **Shallow recessed tray** (`1.8 mm` rim + `0.5 mm` 45° lead-in chamfer + twin side finger-lift scoops) for blind one-handed drop-in and effortless pinch pickup.
- [x] **Shell fastening:** **4× bottom M2 countersunk screws** joining a support-free 2-piece bottom tub + top tray (easy to open and iterate during prototyping).
- [x] **External ports:** **USB-C only externally** (centered on `+Y` top edge; microSD stays internal for a cleaner pocketable exterior).
- [x] **LED visibility:** Bare Plaud sits `1.2 mm` proud above the `1.8 mm` tray rim so its front charging LED (purple/green) is naturally visible; no upward-facing dock LEDs so it stays dark on a nightstand.
- [ ] **Cable handling:** Shorten & solder a spare OEM magnetic cable inside the enclosure (current v0.1 CAD baseline, with printed underside retainer strap) vs. routing an uncut cable.
- [ ] **Screw engagement:** Direct M2 self-tapping into printed plastic (`screw_pilot_d = 1.85 mm`, current draft) vs. M2×3 mm brass heat-set inserts (`3.2 mm`).
- [ ] **Caliper measurements & CAD exports policy:** Capture exact dimensions of OEM magnetic head (`mag_y_center`, slot/flange), Nokia cell, and final PCBs in `hardware/enclosure/src/params.py`; decide whether to commit or `.gitignore` generated `hardware/enclosure/exports/`.
