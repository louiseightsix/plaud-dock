# Enclosure CAD (`build123d`)

3D-printable parametric CAD for the Plaud Dock enclosure written in **Python `build123d`**, exporting `.step`, `.stl`, and inspection preview renders.

Pre-built exports for the BOM dimensions live in [`exports/`](exports/):
- `plaud_dock_bottom_tub.{step,stl}` — main housing tub (prints flat on `Z = 0`, support-free)
- `plaud_dock_top_tray.{step,stl}` — raised slipper alignment tray with `+4.0 mm` hollow underside skirt
- `plaud_dock_assembly.step` — full multi-body assembly including bare Plaud Note and internal component clearances
- `previews/` — overview and underside inspection renders

## Customizing & Rebuilding CAD

If any component you source (PMIC, microSD breakout, battery, or magnetic head) differs from the defaults in [`docs/bom.md`](../../docs/bom.md), edit `DockParams` in [`src/params.py`](src/params.py) and regenerate:

```bash
cd hardware/enclosure
uv venv --python 3.12 .venv
uv pip install --python .venv/bin/python -e .
.venv/bin/python build.py
```

`build.py`:
1. Generates both printable B-Rep parts and internal reference solids from `DockParams`.
2. Runs automated **B-Rep interference checks** across all 15 mating and internal pairs (failing if any overlap exceeds `0.05 mm³`).
3. Exports `.step` and `.stl` models into `exports/` and updates the preview sheets in `exports/previews/`.

## Enclosure Geometry (v0.3)

- **Outer envelope:** `60.1 × 92.6 × 21.4 mm` (`22.59 mm` total height with a bare Plaud Note docked; the Plaud sits `1.19 mm` proud above the lower tray rim so its charging LED stays visible).
- **Asymmetric slipper tray:** Matches the Plaud Note's sweeping ~`7 mm` bottom corners and square top corners with `10.0 mm` bottom / `3.0 mm` top outer corners. The `1.8 mm` raised alignment lip stops above the twin side finger-lift scoops (`scoop_y_center = -6.0 mm`), leaving a flat upper deck for easy blind drop-in and pinch pickup.
- **Magnetic port over PMIC (`+Y` edge):** Placing the Plaud's charging port at the `+Y` end (same edge as the USB-C charging port) keeps `5V + GND` leads short and places USB-C at the bottom when the dock stands upright.
- **2-piece flat-seam split (`Z = 12.4 mm`):**
  - Joined by **4× M2 × 12 mm** countersunk screws in `2.5 mm` deep `Ø4.4 mm` counterbores coaxial with **4× Ø8.2 mm** silicone foot dimples, hiding all fasteners beneath the rubber feet.
  - A **`4.0 mm` hollow underside skirt** on `top_tray` gives vertical clearance for the `8.0 mm` OEM magnetic plug above the `4.3 mm` PMIC.
- **Self-locating stepped magnetic plug pocket:**
  - Upper through-slot (`18.8 × 5.1 mm`, `2.0 mm` deep) aligns the `18.4 × 4.7 × 2.5 mm` magnetic nose at `0.5 mm` proud above the tray floor and mechanically bears upward pull-out force.
  - Underside recess (`1.2 mm` deep) is oversized `+2.0 mm` around the `23.5 × 6.5 × 5.5 mm` lower body so support debris clears cleanly and the plug glues flush.
- **Internal packaging (`55.3 × 87.8 × 10.6 mm` tub cavity + `4.0 mm` lid headroom):**
  - **Left (`-X`) battery bay:** Nokia BL-5C (`33.9 × 53.3 × 5.7 mm`) + integrated 2-channel leaf-spring carrier (`7.2 mm` pad offset, `5.5 mm` pitch, center anti-short divider).
  - **Top-center (`+Y`) bay:** USB-C power-bank PMIC (`20.0 × 25.0 × 4.3 mm`, centered USB-C with `0.5 mm` overhang).
  - **Side `KEY` button (`-X` wall):** `6 × 6 × 3 mm` tactile switch (`2 mm` plunger) in a `1.8 mm` recessed pocket (`0.6 mm` outer wall → `1.4 mm` protrusion), `12.5 mm` from the `+Y` USB-C edge.
  - **Right (`+X`) electronics channel:** ESP32-C3 SuperMini (`18.6 × 22.8 mm`) + SPI microSD breakout (`18.5 × 28.5 mm` with card inserted).

## Slicing & Printing Tips (FDM / PLA)

- **Prefer `.step` over `.stl`** in modern slicers (OrcaSlicer / Bambu Studio / PrusaSlicer) for smoother arcs on the `10 mm` corners, counterbores, and USB-C cutout.
- **Recommended settings:** `0.16 mm` layer height, `3` perimeters/walls, **Arachne** wall generator, `15–20%` gyroid infill.
- **`bottom_tub`:** Print flat on `Z = 0`, **supports off**.
- **`top_tray`:** Print flat on its underside (`Z = split_z`), **build-plate supports on** (Normal / Snug) for the `4.0 mm` hollow underside skirt.
- **Filament tip:** Printing `top_tray` in **translucent/clear PLA** over an opaque `bottom_tub` turns the internal ESP32-C3 and PMIC LEDs into a diffused status glow around the rim while syncing.
