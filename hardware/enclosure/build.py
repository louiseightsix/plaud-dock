#!/usr/bin/env python3
"""Build parametric STEP, STL, and PNG preview renders for the Plaud Dock."""

from __future__ import annotations

import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT / "src"))

from build123d import Compound, export_step, export_stl  # noqa: E402

from dock import (  # noqa: E402
    build_bottom_tub,
    build_internal_ghosts,
    build_mag_retainer,
    build_plaud_ghost,
    build_top_tray,
)
from params import DockParams  # noqa: E402
from render import render_bottom_and_underside, render_preview_sheet  # noqa: E402


def main() -> None:
    p = DockParams()
    exports_dir = ROOT / "exports"
    preview_dir = exports_dir / "previews"
    ghost_dir = exports_dir / "_ghosts"
    for d in (exports_dir, preview_dir, ghost_dir):
        d.mkdir(parents=True, exist_ok=True)

    print("Building parametric Plaud Dock enclosure (draft v0.2 — BL-5C lengthwise)...")
    print(
        f"  Outer envelope : {p.outer_width:.1f} × {p.outer_length:.1f} × {p.total_height:.1f} mm"
    )
    print(
        f"  Docked height  : {p.docked_total_height:.2f} mm (Plaud proud by {p.plaud_thickness - p.tray_depth:.2f} mm)"
    )
    print(
        f"  Tray pocket    : {p.tray_width:.1f} × {p.tray_length:.1f} × {p.tray_depth:.1f} mm"
    )
    print(
        f"  Internal cavity: {p.cavity_width:.1f} × {p.cavity_length:.1f} × {p.cavity_h:.1f} mm (split at Z={p.split_z:.1f} mm)"
    )

    bottom_tub = build_bottom_tub(p)
    top_tray = build_top_tray(p)
    mag_retainer = build_mag_retainer(p)
    plaud_ghost = build_plaud_ghost(p)
    internal_ghosts = build_internal_ghosts(p)

    # Automated B-Rep interference check (zero overlap between mating & internal parts)
    check_pairs = [
        ("bottom_tub", bottom_tub, "top_tray", top_tray),
        ("top_tray", top_tray, "plaud_ghost", plaud_ghost),
        ("bottom_tub", bottom_tub, "mag_retainer", mag_retainer),
        ("top_tray", top_tray, "mag_retainer", mag_retainer),
        ("mag_retainer", mag_retainer, "lipo", internal_ghosts["lipo"]),
        ("mag_retainer", mag_retainer, "microsd", internal_ghosts["microsd"]),
        ("bottom_tub", bottom_tub, "lipo", internal_ghosts["lipo"]),
        ("bottom_tub", bottom_tub, "batt_conn", internal_ghosts["batt_conn"]),
        ("lipo", internal_ghosts["lipo"], "batt_conn", internal_ghosts["batt_conn"]),
        ("lipo", internal_ghosts["lipo"], "mcu", internal_ghosts["mcu"]),
        ("lipo", internal_ghosts["lipo"], "microsd", internal_ghosts["microsd"]),
        ("lipo", internal_ghosts["lipo"], "pmic", internal_ghosts["pmic"]),
        ("bottom_tub", bottom_tub, "mcu", internal_ghosts["mcu"]),
        ("bottom_tub", bottom_tub, "microsd", internal_ghosts["microsd"]),
        ("bottom_tub", bottom_tub, "pmic", internal_ghosts["pmic"]),
        ("top_tray", top_tray, "mag_head", internal_ghosts["mag_head"]),
    ]
    print("Running B-Rep clearance / interference checks...")
    interferences = 0
    for name_a, part_a, name_b, part_b in check_pairs:
        inter = part_a & part_b
        vol = inter.volume if inter is not None else 0.0
        if vol > 0.05:
            print(f"  [FAIL] Interference between {name_a} and {name_b}: {vol:.2f} mm³")
            interferences += 1
        else:
            print(f"  [OK]   {name_a} <-> {name_b}: 0.00 mm³")
    if interferences:
        raise RuntimeError(f"Detected {interferences} interference(s); fix geometry before export.")

    # Export printable parts (STEP + STL)
    printable = {
        "bottom_tub": bottom_tub,
        "top_tray": top_tray,
        "mag_retainer": mag_retainer,
    }
    stl_paths: dict[str, Path] = {}
    for name, part in printable.items():
        step_path = exports_dir / f"plaud_dock_{name}.step"
        stl_path = exports_dir / f"plaud_dock_{name}.stl"
        export_step(part, str(step_path))
        export_stl(part, str(stl_path), tolerance=0.05, angular_tolerance=0.1)
        stl_paths[name] = stl_path
        vol_cm3 = part.volume / 1000.0
        print(f"  Exported {name:14s}: {vol_cm3:5.2f} cm³ -> {stl_path.name}, {step_path.name}")

    # Export full assembly STEP (printable + reference ghosts)
    assembly = Compound(
        label="plaud_dock_assembly",
        children=[
            bottom_tub,
            top_tray,
            mag_retainer,
            plaud_ghost,
            *internal_ghosts.values(),
        ],
    )
    asm_step = exports_dir / "plaud_dock_assembly.step"
    export_step(assembly, str(asm_step))
    print(f"  Exported full assembly -> {asm_step.name}")

    # Export ghost STLs solely for preview rendering
    ghost_parts = {"plaud": plaud_ghost, **internal_ghosts}
    for name, part in ghost_parts.items():
        g_stl = ghost_dir / f"{name}.stl"
        export_stl(part, str(g_stl), tolerance=0.1, angular_tolerance=0.2)
        stl_paths[name] = g_stl

    # Generate visual preview renders
    overview_png = preview_dir / "dock_overview.png"
    underside_png = preview_dir / "dock_underside.png"
    render_preview_sheet(stl_paths, overview_png)
    render_bottom_and_underside(stl_paths, underside_png)
    print(f"  Rendered previews -> {overview_png.name}, {underside_png.name}")


if __name__ == "__main__":
    main()
