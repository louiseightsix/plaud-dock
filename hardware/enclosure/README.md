# enclosure

3D-printable parametric CAD for the Plaud Dock enclosure using **Python `build123d`**, exporting both `.step` and `.stl` models.

## Locked-In Design Requirements

- **Use case:** Pocket-sized, portable, cord-free **drop-on landing pad** (sits loose on a desk, nightstand, or kitchen table; packs easily for travel).
- **Fit:** Sized for the **bare Plaud Note** (~85.6 × 54.1 × 2.99 mm, no case).
- **Interaction:** One-handed drop-on / pick-up (taking the Plaud off the dock before recording is expected).
- **Magnetic head:** Flush-mounted OEM 4-pin magnetic head on the top face (power-only: 5V + GND).
- **Target envelope:** ~85.6 × 54.1 mm footprint (+2–3 mm per side if adding a recessed alignment rim), ~15–20 mm total thickness.

## Open Mechanical Choices (Tracked in `docs/bom.md`)

- Shallow ~2–3 mm recessed alignment tray vs. flush magnet-only top face
- Viewing notch / light-pipe for the Plaud Note's charging LED (purple/green) and nightstand-dark idle behavior
- Presence sensor pocket (Hall sensor or tray microswitch) if Option B is selected after the power-meter bench test
- Shortened internal OEM cable solder-in vs. routing an uncut cable
