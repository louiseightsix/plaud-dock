# Hardware BOM & Physical Budget

## Reference Specs — Plaud Note (Original, Model `888`)

- **Dimensions:** `85.6 × 54.1 × 2.99 mm` (~30 g)
- **Internal Battery:** `400 mAh`
- **Charging Port:** Proprietary 4-pin magnetic pads on back face, bottom center (`5 V / 0.5 A` rated; measured active charge `5 V / ~0.20 A / ~1 W`, tapering `0.08 A → 0.05 A → 0.03 A → 0.00 A` at full; `0.00–0.02 A` on reconnect when already at 100%)
- **Status LED:** Solid purple while charging, solid green when full

## Final Enclosure Envelope (v0.3)

- **Footprint:** `60.1 × 92.6 mm` (asymmetric `10.0 mm` sweeping bottom corners / `3.0 mm` crisp top corners + lipless upper deck for the Plaud's square top, plus twin curved side finger-lift scoops)
- **Height:** `21.4 mm` shell (`22.59 mm` with bare Plaud docked; bare Plaud sits `1.19 mm` proud above the `1.8 mm` tray rim so its charging LED remains visible)
- **Split:** 2-piece flat seam at `Z = 12.4 mm` (`bottom_tub` + `+4.0 mm` raised `top_tray`)

## Electronic Components

All dimensions below match [`hardware/enclosure/src/params.py`](../hardware/enclosure/src/params.py). If your sourced boards differ slightly, update `DockParams` and regenerate the CAD exports.

| Subsystem | Component & Target Dimensions | Notes |
| --- | --- | --- |
| **MCU** | **ESP32-C3 SuperMini** (`~18 × 22.5 mm`, 2.4 GHz Wi-Fi + BLE 5) | Powered via `5V` pin from the PMIC's 5 V output. No power-LED desoldering needed because the PMIC cuts 5 V to `0 µA` when idle. |
| **Storage** | **SPI microSD breakout** (`18 × 18 mm` PCB, `28 mm` total length with card inserted) + FAT32 microSD card | Wired on `SPI2` (`CS=GPIO10, SCK=GPIO6, MOSI=GPIO7, MISO=GPIO2`). Check whether your breakout is bare 3.3 V or has an onboard 5 V→3.3 V regulator before wiring `VCC` (see [`hardware/electronics/README.md`](../hardware/electronics/README.md)). |
| **Battery** | **Nokia BL-5C** Li-ion cell (`53.3 × 33.9 × 5.7 mm`, 3.7 V nominal / 4.2 V full, ~1020 mAh / ~3.8 Wh) | Flat, widely available, fits lengthwise on the `-X` side. Contacts face the `+Y` PMIC bay (`7.2 mm` pad offset from edge, `5.5 mm` `+`/`-` pitch). |
| **Battery Contacts** | **2× leaf-spring battery contacts** (`3 × 10 mm`) | Seat into the 3D-printed 2-channel carrier inside `bottom_tub` so the BL-5C stays removable with zero soldering to the cell. Only `+` and `-` are wired (middle `BSI` pad unused). |
| **Power & Protection** | **USB-C Power-Bank PMIC module** (`20 × 25 × 4.3 mm`, centered USB-C with `0.5 mm` overhang) | Must support: 1S Li-ion charging + protection, 5 V boost (~2 A), load-insertion auto-wake, low-current auto-shutoff (~45–50 mA), and an external `KEY` trigger pad. Bench-verify auto-wake/auto-shutoff before assembly (some cheap modules are button-only). |
| **Manual Wake Button** | **1× `6 × 6 × 3 mm` tactile switch** (`2 mm` round plunger) | Wired across PMIC `KEY` and `GND`. Fits in the `1.8 mm` recessed `-X` side pocket (`12.5 mm` from `+Y` USB-C edge). |
| **Magnetic Head** | **Spare OEM Plaud 4-pin magnetic charging cable** (shortened; `8.0 mm` total height = `18.4 × 4.7 × 2.5 mm` upper nose + `23.5 × 6.5 × 5.5 mm` lower body) | **Power only (`5V + GND`)**—leave data wires disconnected/insulated. Seats into the stepped pocket in `top_tray` (`0.5 mm` proud above tray floor) directly over the PMIC. |

## Mechanical & Assembly Hardware

| Part | Qty | Spec / Notes |
| --- | --- | --- |
| **3D-Printed Shell** | 2 | `bottom_tub` (opaque PLA, support-free) + `top_tray` (translucent PLA acts as a diffused rim light pipe for internal sync LEDs; build-plate supports only for the `4 mm` skirt) |
| **Case Screws** | 4 | **M2 × 12 mm** countersunk flat-head screws (DIN 7991) — self-tapping into `Ø1.85 mm` printed pilots, recessed `2.5 mm` deep coaxially under the rubber feet |
| **Anti-Slip Feet** | 4 | **Ø8 mm × 1 mm** stick-on silicone bumper dots (placed directly over the 4 recessed corner screw holes) |
| **Consumables** | — | 26–28 AWG silicone wire, cyanoacrylate or epoxy glue (for magnetic head, tactile `KEY` switch, and battery leaf-spring contacts), Kapton or electrical tape (to insulate the PMIC USB-C shield underneath the magnetic head) |
