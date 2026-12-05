# electronics

Wiring diagrams, pinouts, and schematics (or KiCad files if moving to a custom carrier PCB).

## Status: Pending Power-Meter Bench Test

Before locking in the wiring diagram and final BOM, we are bench-testing the Plaud Note's charging current across states (normal charging, 100% green-LED idle, and ~99% re-dock after a quick recording) plus idle BLE wake behavior to choose between two power/trigger topologies (detailed in `../../docs/architecture.md` and `../../docs/bom.md`):

1. **Option A — Charge-Current Auto-Wake PMIC:** Single auto-wake 5V power-bank board feeding both the Plaud magnetic head (5V + GND only) and the ESP32. Zero idle draw and automatic full-charge shutoff, provided ~99% re-dock reliably wakes the PMIC.
2. **Option B — Always-On 3.3V LDO + Presence Trigger + Switched 5V Boost:** ESP32 sleeps on a low-Iq 3.3V LDO (~20 µA), wakes on a Hall-effect sensor (or tray microswitch) regardless of Plaud battery %, and gates a 5V boost converter via GPIO (with deep-sleep GPIO hold while charging).
