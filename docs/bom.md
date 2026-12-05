# Hardware BOM & Physical Budget (Draft)

> Status: **Draft — finalize MCU and power board after Phase 1 protocol verification.**

## Reference Dimensions & Specs — Plaud Note

- **Length:** ~85.6 mm
- **Width:** ~54.1 mm
- **Thickness:** ~2.99 mm
- **Weight:** ~30 g
- **Internal Battery:** 400 mAh
- **Charging Interface:** Proprietary 4-pin magnetic pads on **back face, bottom center** (DC 5V / 0.5A; ~2 hours full charge)
- **Status LED:** Solid **purple** while charging, solid **green** when full

## Target Dock Envelope

- **Footprint:** ~85.6 × 54.1 mm (or +2–3 mm per side if using a recessed alignment rim — TBD)
- **Target Thickness:** ~15–20 mm total stack-up (e.g., 1.5 mm bottom wall + 6 mm LiPo + 5–7 mm PCB/MCU/SD/magnet pocket + 2 mm top face)

## Candidate Components

| Subsystem | Candidate Part | Notes |
| --- | --- | --- |
| MCU | **Seeed XIAO ESP32S3** (21 × 17.5 mm, 2.4 GHz Wi-Fi + BLE 5 + 8 MB PSRAM) | Locked in after Phase 1 confirmed 2.4 GHz hotspot |
| Storage | Compact SPI microSD module | Local recording buffer & sync ledger |
| Battery | Flat LiPo pouch (1000–1500 mAh, ~5–6 mm thick) | ~2–3 full Plaud Note recharges + ESP32 syncs |
| Power / USB-C | USB-C LiPo charger + 3.3V LDO (MCU) + switchable 5V boost (Plaud) | See power architecture rationale below |
| Dock Detection | Hall-effect sensor (e.g., DRV5032) | Wakes ESP32 from deep sleep when Plaud snaps on |
| Magnetic Head | Spare OEM Plaud 4-pin magnetic cable (shortened, 5V + GND only) | Flush-mounted in top face |

## Power Architecture Rationale

Off-the-shelf USB-C power-bank modules (such as IP5306 boards) have two quirks that complicate an always-ready dock:
1. **Low-current auto-shutoff (~50–80 mA):** Good for stopping charging once the Plaud is full, but often requires a physical button press to wake the 5V output when the Plaud is set down, and can drop power to the ESP32 when idle.
2. **Boost converter quiescent drain:** Keeping a 5V boost rail continuously enabled drains the LiPo in days instead of weeks.

**Preferred architecture:**
- Power the ESP32 from a low-quiescent-current **3.3V LDO** directly off the LiPo (via a USB-C charger with load-sharing/power-path) so the MCU can stay in **deep sleep** for weeks.
- Gate a dedicated **5V boost converter** (feeding the Plaud magnetic head) with a GPIO-controlled load switch / MOSFET, enabled by the ESP32 when the Hall-effect sensor detects the Plaud Note docked.

## Open Mechanical Decisions

- [x] **Bare vs. cased fit:** Locked in for the **bare Plaud Note** (day-to-day carry is bare; portable drop-on landing pad for desk/nightstand/table/travel).
- [ ] **Alignment geometry:** Exact flush footprint relying purely on magnets vs. a ~2–3 mm raised rim/recessed tray for one-handed drop-in self-alignment?
- [ ] **LED visibility:** Include a small cutout or light-pipe so the Plaud Note's charging LED (purple/green) is visible while docked (and keep any dock LED dark while idle on a nightstand)?
- [ ] **Cable handling:** Shorten & solder a spare OEM magnetic cable inside the enclosure (thinnest) vs. routing an uncut cable?
