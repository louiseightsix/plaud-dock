# enclosure

3D-printable parametric CAD for the Plaud Dock enclosure using **Python `build123d`**, exporting both `.step` and `.stl` models plus studio preview renders.

## Quick Start

```bash
cd hardware/enclosure
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python -e .
.venv/bin/python build.py
```

Running `build.py`:
1. Generates all printable B-Rep parts and reference ghost solids from `src/params.py` (`DockParams`).
2. Runs automated **B-Rep interference checks** (verifying `0.00 mm³` overlap across all mating & internal parts).
3. Exports `.step` and `.stl` files into `exports/`:
   - `plaud_dock_bottom_tub.{stl,step}` — main housing tub (prints flat on `Z = 0`, support-free)
   - `plaud_dock_top_tray.{stl,step}` — shallow drop-in alignment tray (prints flat on `Z = 12.4 mm`, support-free)
   - `plaud_dock_mag_retainer.{stl,step}` — underside retainer strap securing the OEM 4-pin magnetic head against pull-out
   - `plaud_dock_assembly.step` — full multi-body assembly including bare Plaud Note & internal electronics placeholders
4. Renders inspection sheets into `exports/previews/` (`dock_overview.png`, `dock_underside.png`).

## Draft v0.1 Design Summary

- **Outer envelope:** `60.1 × 91.6 × 17.4 mm` (`18.59 mm` total height with bare Plaud Note docked; Plaud sits `1.19 mm` proud above the rim).
- **Drop-in alignment tray:** `54.9 × 86.4 × 1.8 mm` recessed pocket (`0.4 mm` per-side clearance around the `54.1 × 85.6 × 2.99 mm` bare Plaud Note), `0.5 mm` 45° funnel lead-in chamfer, and twin curved side finger-lift scoops for one-handed pinch pickup.
- **2-piece support-free split (`Z = 12.4 mm`):** 45° beveled self-centering mating seam secured by **4× bottom M2 countersunk screws** (`M2 × 14 mm`, DIN 7991) + 4× recessed Ø8 mm silicone foot dimples. Splitting under the tray lets you iterate/re-print the top tray alone in ~15 minutes after caliper measurements.
- **External ports:** Centered `+Y` **USB-C port** only (microSD stays internal inside the upper bay for a clean pocketable exterior).
- **Internal packaging (`55.3 × 86.8 × 10.6 mm` cavity):**
  - **Lower bay:** Sideways flat LiPo pouch (`50.6 × 36.0 × 6.4 mm`, fits 1100–1500 mAh 603450/603550 pouches) with `2.6 mm` clearance under the magnetic head retainer.
  - **Upper-left bay:** MCU (`22.8 × 18.2 mm`, fits Seeed XIAO ESP32S3 or ESP32-C3 SuperMini, antenna near outer `-X` wall).
  - **Upper-right bay:** Compact SPI microSD module (`17.0 × 16.0 mm`).
  - **Top-center bay:** USB-C charger / PMIC module (`20.0 × 18.0 mm`) aligned behind the `+Y` USB-C cutout.
  - **Underside of top tray:** Stepped OEM magnetic head pocket + M2 retainer strap, wire routing channel, and an optional Hall-effect sensor blind pocket (`0.8 mm` ceiling) if Option B is chosen.

## Parameters Pending Caliper Measurement

All placeholder values are tagged `# [DRAFT_ESTIMATE]` in `src/params.py` and should be updated once physical parts are measured:
- `mag_y_center`, `mag_slot_w`, `mag_slot_h`, `mag_recess_margin`, `mag_recess_depth` (OEM 4-pin magnetic head)
- `usbc_z_center` and `pmic_bay_*` (final charger / PMIC board)
- `lipo_bay_*` (final LiPo pouch dimensions)
- `mcu_bay_*` and `sd_bay_*` (final MCU & microSD breakout dimensions)
- `screw_pilot_d` (`1.85 mm` for self-tapping M2, or `3.2 mm` for M2×3 heat-set inserts)
