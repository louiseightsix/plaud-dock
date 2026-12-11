# Wiring, Pinout & Assembly Guide

Complete wiring and mechanical assembly instructions for the ESP32-C3 SuperMini + single USB-C power-bank PMIC build.

## Wiring Overview

```text
                       ┌──────────────────────────┐
  Nokia BL-5C (+) ────►│ B+       USB-C       5V  ├───┬──► ESP32-C3 SuperMini 5V
  Nokia BL-5C (-) ────►│ B-    Power-Bank         │   └──► OEM Mag Head 5V (Red)
  (BSI unconnected)    │          PMIC            │
                       │                      GND ├───┬──► ESP32-C3 SuperMini GND
  Side Tactile   ┌────►│ KEY                      │   ├──► OEM Mag Head GND (Black)
  KEY Button     └────►│ GND                      │   └──► microSD GND
                       └──────────────────────────┘

  ESP32-C3 SuperMini              SPI microSD Breakout
  ──────────────────              ────────────────────
  3.3V (or 5V*) ────────────────► VCC  (*see voltage warning below)
  GND           ────────────────► GND
  GPIO7  (MOSI) ────────────────► MOSI
  GPIO2  (MISO) ────────────────► MISO
  GPIO6  (SCK)  ────────────────► SCK / CLK
  GPIO10 (CS)   ────────────────► CS
```

## 1. Power Network (PMIC & Battery)

The PMIC handles USB-C charging, 1S Li-ion protection, 5 V boost, auto-wake on Plaud load, and `0 µA` auto-shutoff once the Plaud finishes charging and the ESP32 enters deep sleep.

| Component | Pin / Pad | Connects To | Notes |
| --- | --- | --- | --- |
| **Nokia BL-5C** | `+` (Spring Contact) | PMIC `B+` | Use 26–28 AWG silicone wire. |
| **Nokia BL-5C** | `-` (Spring Contact) | PMIC `B-` | Center `BSI` pad on battery is left unconnected. |
| **PMIC** | `OUT 5V` | ESP32-C3 `5V`<br>OEM Mag Head `5V` | Single 5 V rail powers both MCU and Plaud charging. |
| **PMIC** | `OUT GND` | ESP32-C3 `GND`<br>OEM Mag Head `GND` | Common ground for all components. |

## 2. Manual Wake Circuit (Side `KEY` Button)

Wakes the PMIC immediately when re-docking a Plaud Note that is already at 100% (`0.00 A` draw), or to force an upload of recordings buffered on microSD during travel.

| Component | Pin | Connects To | Notes |
| --- | --- | --- | --- |
| **Tactile Switch (`6 × 6 × 3 mm`)** | Pin 1 | PMIC `KEY` pad | Momentary pull-to-ground wakes the 5 V boost. |
| **Tactile Switch (`6 × 6 × 3 mm`)** | Pin 2 | PMIC `GND` | Common ground. |

## 3. MicroSD Storage (SPI2)

> **⚠️ Voltage Warning:**
> - If your microSD breakout is a **bare 3.3 V module** (no onboard voltage regulator/level shifter), power `VCC` from the ESP32-C3's **`3.3V`** pin.
> - If it is a **5 V Arduino-style module** (with an onboard AMS1117 3.3 V regulator), power `VCC` from **`5V`** (`OUT 5V` or ESP32 `5V`).

| ESP32-C3 SuperMini | SPI Role | MicroSD Breakout | Notes |
| --- | --- | --- | --- |
| `3.3V` (or `5V`) | Power | `VCC` | See voltage warning above. |
| `GND` | Ground | `GND` | |
| `GPIO7` | MOSI | `MOSI` | Data from ESP32 to SD |
| `GPIO2` | MISO | `MISO` | Data from SD to ESP32 |
| `GPIO6` | SCK | `SCK` / `CLK` | Clock |
| `GPIO10` | CS | `CS` | Chip Select |

## 4. OEM Magnetic Charging Head (Power Only)

The 4-pin magnetic port is used strictly for **5 V + GND** charging. All audio transfer happens wirelessly over BLE and 2.4 GHz Wi-Fi.

| OEM Mag Head Wire | Connects To | Notes |
| --- | --- | --- |
| **5 V** (typically Red) | PMIC `OUT 5V` | Verify polarity with a multimeter before soldering. |
| **GND** (typically Black) | PMIC `OUT GND` | Trim and insulate any unused data wires—do not connect them. |

---

## Mechanical Assembly Order

1. **Bench-test first (before gluing anything):**
   - Flash the ESP32-C3 SuperMini (start with `DEEP_SLEEP_AFTER_SYNC=0` for serial monitor testing, then switch to `DEEP_SLEEP_AFTER_SYNC=1` once verified).
   - Verify PMIC auto-wake on Plaud drop-in, `KEY` button manual wake, microSD mount/write, Cloudflare upload, deep sleep, and PMIC auto-shutoff once the Plaud is full.
2. **Prepare `bottom_tub`:**
   - Solder leads to the two `3 × 10 mm` leaf-spring battery contacts, hook them into the 2-channel printed carrier (`+` and `-`, leaving the center anti-short divider clear), and secure with a drop of glue on the flat backing faces.
   - Dry-fit the Nokia BL-5C to verify clean spring compression and polarity (`B+` / `B-`).
   - Seat the PMIC into the `+Y` USB-C bay and apply a strip of **Kapton or electrical tape** over the top of the PMIC's metal USB-C shield (the OEM magnetic plug sits directly above it).
   - Glue the `6 × 6 × 3 mm` tactile `KEY` button into the `-X` side pocket (`12.5 mm` from the `+Y` USB-C edge) so the `2 mm` plunger protrudes cleanly through the wall.
   - Route short silicone wires and tuck the ESP32-C3 SuperMini and SPI microSD breakout (with a FAT32 card inserted) into the `+X` electronics channel.
3. **Mount the OEM magnetic head in `top_tray`:**
   - Clear any stray support debris from the oversized underside stepped recess of `top_tray`.
   - Dry-fit the shortened OEM magnetic head so its upper nose (`18.4 × 4.7 mm`) seats flush through the upper slot (`0.5 mm` proud above the tray floor) and confirm magnetic alignment with the Plaud Note.
   - Glue the lower plug body into the stepped pocket (the `2.0 mm` upper plastic lip bears all upward pull-out force when lifting the Plaud). Keep the `5V + GND` leads short and exiting toward `+X` so they clear the PMIC cleanly.
4. **Close the shell:**
   - Bring `top_tray` down onto `bottom_tub` along the flat `Z = 12.4 mm` seam, checking that no wires are pinched over the battery or screw bosses.
   - Fasten with **4× M2 × 12 mm** countersunk screws from the underside into the recessed corner counterbores.
   - Press **4× Ø8 mm × 1 mm** adhesive silicone feet into the coaxial corner dimples directly over the screw heads.
