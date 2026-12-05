"""Parametric build123d geometry for the Plaud Note portable dock.

Printable parts (all designed for support-free FDM printing):
- build_bottom_tub(p):   Main housing tub (Z=0..split_z) with USB-C cutout,
                         4x M2 countersunk holes, silicone foot dimples, and
                         internal component organizer ribs.
- build_top_tray(p):     Shallow drop-in Plaud alignment tray (Z=split_z..total_height)
                         with twin side finger-lift scoops, 45-deg lead-in chamfer,
                         OEM 4-pin magnetic head pocket, Hall sensor pocket, and
                         wire routing channel.
- build_mag_retainer(p): Small underside bridge that mechanically locks the OEM
                         magnetic head flush in the top tray against pull-out.

Reference ghost models (for fit checks & assembly renders only):
- build_plaud_ghost(p)
- build_internal_ghosts(p)
"""

from __future__ import annotations

from build123d import (
    Align,
    Axis,
    Box,
    BuildLine,
    BuildPart,
    BuildSketch,
    Circle,
    Cylinder,
    Locations,
    Mode,
    Part,
    Plane,
    Rectangle,
    RectangleRounded,
    SlotOverall,
    chamfer,
    extrude,
    fillet,
    loft,
    make_face,
)

from params import DockParams


def _add_organizer_bay(
    cx: float,
    cy: float,
    w: float,
    l: float,
    rib_t: float,
    rib_h: float,
    z_base: float,
    open_sides: tuple[str, ...] = (),
) -> Part:
    """Create thin corner/wall organizer ribs around a component bay."""
    with BuildPart() as bp:
        half_w = w / 2.0 + rib_t / 2.0
        half_l = l / 2.0 + rib_t / 2.0
        # Build 4 short wall segments, leaving gaps on open_sides for wire access
        seg_x = w * 0.65
        seg_y = l * 0.65
        if "north" not in open_sides:
            with Locations((cx, cy + half_l, z_base + rib_h / 2.0)):
                Box(seg_x, rib_t, rib_h)
        if "south" not in open_sides:
            with Locations((cx, cy - half_l, z_base + rib_h / 2.0)):
                Box(seg_x, rib_t, rib_h)
        if "east" not in open_sides:
            with Locations((cx + half_w, cy, z_base + rib_h / 2.0)):
                Box(rib_t, seg_y, rib_h)
        if "west" not in open_sides:
            with Locations((cx - half_w, cy, z_base + rib_h / 2.0)):
                Box(rib_t, seg_y, rib_h)
    return bp.part


def _add_leaf_spring_carrier(p: DockParams, z_base: float) -> Part:
    """Create an insulated 2-channel leaf-spring contact carrier at the +Y end of the BL-5C bay.

    Features:
    - Solid backing wall (+Y) to glue flat leaf-spring backs against
    - Top hook-in vertical slots (behind each contact seat) to hook bent spring tabs into
    - Center anti-short insulating fin + outer guard fins separating (+) and (-) springs
    """
    outer_guard = 1.6
    total_w = p.batt_pad_pitch + p.batt_spring_w + 2.0 * outer_guard
    half_pitch = p.batt_pad_pitch / 2.0
    y_back_center = p.batt_conn_y_front + p.batt_conn_wall_y / 2.0
    y_fin_center = p.batt_conn_y_front - p.batt_conn_fin_y / 2.0
    z_center = z_base + p.batt_conn_h / 2.0

    with BuildPart() as carrier:
        # 1. Main backing wall (solid support behind both contacts)
        with Locations((p.batt_conn_x, y_back_center, z_center)):
            Box(total_w, p.batt_conn_wall_y, p.batt_conn_h)

        # 2. Center anti-short divider fin between (+) and (-)
        divider_w = p.batt_pad_pitch - p.batt_spring_w
        if divider_w > 0.6:
            with Locations((p.batt_conn_x, y_fin_center, z_center)):
                Box(divider_w, p.batt_conn_fin_y, p.batt_conn_h)

        # 3. Outer left/right guard fins keeping leaf springs aligned to BL-5C pads
        for side in (-1.0, 1.0):
            gx = p.batt_conn_x + side * (half_pitch + p.batt_spring_w / 2.0 + outer_guard / 2.0)
            with Locations((gx, y_fin_center, z_center)):
                Box(outer_guard, p.batt_conn_fin_y, p.batt_conn_h)

        # 4. Two top hook-in slots behind the front face (hook bent spring top tabs straight in)
        slot_y = p.batt_conn_y_front + p.batt_conn_wall_y * 0.55
        slot_z = z_base + p.batt_conn_h - p.batt_hook_slot_depth / 2.0
        for side in (-1.0, 1.0):
            sx = p.batt_conn_x + side * half_pitch
            with Locations((sx, slot_y, slot_z)):
                Box(
                    p.batt_spring_w,
                    p.batt_hook_slot_y,
                    p.batt_hook_slot_depth + 0.1,
                    mode=Mode.SUBTRACT,
                )

    return carrier.part


def build_bottom_tub(p: DockParams) -> Part:
    """Build the main bottom tub housing (prints flat on Z=0, support-free)."""
    with BuildPart() as tub:
        # 1. Outer solid body (Z=0..split_z)
        with BuildSketch(Plane.XY):
            RectangleRounded(p.outer_width, p.outer_length, p.outer_corner_r)
        extrude(amount=p.split_z)

        # Bottom exterior 45-deg chamfer (clean print bed release + hand comfort)
        bottom_edges = tub.edges().filter_by(lambda e: abs(e.center().Z) < 0.05)
        chamfer(bottom_edges, length=p.bottom_chamfer)

        # 2. Hollow internal cavity (Z=bottom_floor_t..split_z)
        with BuildSketch(Plane.XY.offset(p.bottom_floor_t)):
            RectangleRounded(p.cavity_width, p.cavity_length, p.cavity_corner_r)
        extrude(amount=p.cavity_h + 0.1, mode=Mode.SUBTRACT)

        # 3. 45-deg beveled self-centering mating lip along top inner edge
        #    Base ring sits at Z=split_z (width=1.2 mm), tapers inward over seam_lip_h
        lip_outer_w = p.cavity_width + 2.4
        lip_outer_l = p.cavity_length + 2.4
        lip_outer_r = p.cavity_corner_r + 1.2
        with BuildPart(mode=Mode.ADD):
            with BuildSketch(Plane.XY.offset(p.split_z)):
                RectangleRounded(lip_outer_w, lip_outer_l, lip_outer_r)
            with BuildSketch(Plane.XY.offset(p.split_z + p.seam_lip_h)):
                RectangleRounded(
                    lip_outer_w - 2.0 * p.seam_lip_h,
                    lip_outer_l - 2.0 * p.seam_lip_h,
                    max(0.8, lip_outer_r - p.seam_lip_h),
                )
            loft()
            # Punch out center so it is a perimeter ring
            with BuildSketch(Plane.XY.offset(p.split_z - 0.05)):
                RectangleRounded(p.cavity_width, p.cavity_length, p.cavity_corner_r)
            extrude(amount=p.seam_lip_h + 0.2, mode=Mode.SUBTRACT)

        # 4. 4x Corner M2 screw columns (Z=0..split_z)
        with BuildSketch(Plane.XY.offset(p.bottom_floor_t)):
            with Locations(*p.screw_positions):
                Circle(p.boss_od / 2.0)
        extrude(amount=p.cavity_h)

        # 5. Cut M2 through-holes + 90-deg countersinks from Z=0
        csk_depth = (p.screw_csk_d - p.screw_through_d) / 2.0
        with Locations(*[(x, y, 0.0) for x, y in p.screw_positions]):
            # Through hole
            Cylinder(
                radius=p.screw_through_d / 2.0,
                height=p.split_z + 1.0,
                align=(Align.CENTER, Align.CENTER, Align.MIN),
                mode=Mode.SUBTRACT,
            )
        # 90-deg countersink cone at Z=0
        for sx, sy in p.screw_positions:
            with BuildPart(mode=Mode.SUBTRACT):
                with BuildSketch(Plane.XY.offset(-0.05)):
                    with Locations((sx, sy)):
                        Circle(p.screw_csk_d / 2.0 + 0.05)
                with BuildSketch(Plane.XY.offset(csk_depth)):
                    with Locations((sx, sy)):
                        Circle(p.screw_through_d / 2.0)
                loft()

        # 6. 4x Silicone anti-slip foot locating dimples on Z=0
        with BuildSketch(Plane.XY):
            with Locations(*p.foot_positions):
                Circle(p.foot_d / 2.0)
        extrude(amount=p.foot_depth, mode=Mode.SUBTRACT)

        # 7. Internal component organizer ribs on cavity floor
        z0 = p.bottom_floor_t
        # Nokia BL-5C battery bay (flush to -X cavity wall; sturdy south backstop & east divider
        # resist spring-loaded contact push; open north for spring contact block)
        tub.part += _add_organizer_bay(
            p.lipo_bay_x,
            p.lipo_bay_y,
            p.lipo_bay_w,
            p.lipo_bay_l,
            p.rib_t,
            p.batt_rib_h,
            z0,
            open_sides=("west", "north"),
        )
        # Integrated 2-channel leaf-spring contact carrier at +Y end of BL-5C bay
        # (center anti-short fin + top hook-in slots + flat glue backing faces)
        tub.part += _add_leaf_spring_carrier(p, z0)
        # MCU bay (+X strip, bounded west by battery divider and east by +X cavity wall)
        tub.part += _add_organizer_bay(
            p.mcu_bay_x,
            p.mcu_bay_y,
            p.mcu_bay_w,
            p.mcu_bay_l,
            p.rib_t,
            p.rib_h,
            z0,
            open_sides=("west", "east", "north"),
        )
        # Compact 3.3V SPI microSD bay (below MCU in +X strip)
        tub.part += _add_organizer_bay(
            p.sd_bay_x,
            p.sd_bay_y,
            p.sd_bay_w,
            p.sd_bay_l,
            p.rib_t,
            p.rib_h,
            z0,
            open_sides=("west", "east", "north"),
        )
        # USB-C Charger / PMIC bay (open north to USB-C wall & south for battery/MCU leads)
        tub.part += _add_organizer_bay(
            p.pmic_bay_x,
            p.pmic_bay_y,
            p.pmic_bay_w,
            p.pmic_bay_l,
            p.rib_t,
            p.rib_h,
            z0,
            open_sides=("north", "south"),
        )

        # 8. External USB-C port cutout centered on +Y short edge
        y_wall_outer = p.outer_length / 2.0
        usbc_plane = Plane.XZ.offset(-y_wall_outer)
        # Through-slot
        with BuildSketch(usbc_plane):
            with Locations((0.0, p.usbc_z_center)):
                SlotOverall(p.usbc_w, p.usbc_h)
        extrude(amount=p.wall_t + 2.0, both=True, mode=Mode.SUBTRACT)

        # Shallow outer relief pocket for USB-C cable boot
        with BuildSketch(Plane.XZ.offset(-(y_wall_outer + 0.1))):
            with Locations((0.0, p.usbc_z_center)):
                SlotOverall(p.usbc_bevel_w, p.usbc_bevel_h)
        extrude(amount=p.usbc_bevel_depth + 0.1, mode=Mode.SUBTRACT)

        # Trim any accidental lip protrusion above the USB-C wall? No, USB-C is at Z=5.6±1.9=3.7..7.5,
        # well below split_z=12.4!

    part = tub.part
    part.label = "bottom_tub"
    return part


def build_top_tray(p: DockParams) -> Part:
    """Build the top drop-in alignment tray (prints flat on Z=split_z, support-free)."""
    # Build 45-deg mating groove ring explicitly so boolean subtraction is clean
    with BuildPart() as mating_ring:
        lip_outer_w = p.cavity_width + 2.4 + 2.0 * p.seam_clearance
        lip_outer_l = p.cavity_length + 2.4 + 2.0 * p.seam_clearance
        lip_outer_r = p.cavity_corner_r + 1.2 + p.seam_clearance
        groove_h = p.seam_lip_h + 0.15
        with BuildSketch(Plane.XY.offset(p.split_z - 0.05)):
            RectangleRounded(lip_outer_w, lip_outer_l, lip_outer_r)
        with BuildSketch(Plane.XY.offset(p.split_z + groove_h)):
            RectangleRounded(
                lip_outer_w - 2.0 * groove_h,
                lip_outer_l - 2.0 * groove_h,
                max(0.8, lip_outer_r - groove_h),
            )
        loft()
        with BuildSketch(Plane.XY.offset(p.split_z - 0.1)):
            RectangleRounded(
                p.cavity_width - 2.0 * p.seam_clearance,
                p.cavity_length - 2.0 * p.seam_clearance,
                max(0.8, p.cavity_corner_r - p.seam_clearance),
            )
        extrude(amount=groove_h + 0.3, mode=Mode.SUBTRACT)

    with BuildPart() as tray:
        # 1. Outer solid slab (Z=split_z..total_height)
        with BuildSketch(Plane.XY.offset(p.split_z)):
            RectangleRounded(p.outer_width, p.outer_length, p.outer_corner_r)
        extrude(amount=p.tray_floor_t + p.tray_depth)

        top_edges = tray.edges().filter_by(
            lambda e: abs(e.center().Z - p.total_height) < 0.05
        )
        fillet(top_edges, radius=p.top_fillet)

        # 2. Recessed Plaud alignment tray pocket
        with BuildSketch(Plane.XY.offset(p.tray_floor_z)):
            RectangleRounded(p.tray_width, p.tray_length, p.tray_corner_r)
        extrude(amount=p.tray_depth + 0.2, mode=Mode.SUBTRACT)

        # 45-deg funnel lead-in chamfer around inner tray opening
        c = p.tray_leadin_chamfer
        with BuildPart(mode=Mode.SUBTRACT):
            with BuildSketch(Plane.XY.offset(p.total_height - c)):
                RectangleRounded(p.tray_width, p.tray_length, p.tray_corner_r)
            with BuildSketch(Plane.XY.offset(p.total_height + 0.1)):
                RectangleRounded(
                    p.tray_width + 2.0 * (c + 0.1),
                    p.tray_length + 2.0 * (c + 0.1),
                    p.tray_corner_r + c + 0.1,
                )
            loft()

        # 3. Twin side finger-lift scoops (-X and +X rims)
        #    Smooth circular-arc scoop tangent to tray_floor_z (~24.3 mm opening along Y)
        scoop_cut_w = p.rim_wall + 4.0
        for side_sign in (-1.0, 1.0):
            sx = side_sign * (p.outer_width / 2.0 - p.rim_wall / 2.0)
            with BuildSketch(Plane.YZ.offset(sx)):
                with Locations((p.scoop_y_center, p.tray_floor_z + p.scoop_arc_r)):
                    Circle(p.scoop_arc_r)
            extrude(amount=scoop_cut_w / 2.0, both=True, mode=Mode.SUBTRACT)

        # 4. Subtract 45-deg mating groove on underside
        tray.part -= mating_ring.part

        # 5. 4x Blind M2 pilot holes from underside (Z=split_z..split_z+screw_pilot_depth)
        with Locations(*[(x, y, p.split_z) for x, y in p.screw_positions]):
            Cylinder(
                radius=p.screw_pilot_d / 2.0,
                height=p.screw_pilot_depth,
                align=(Align.CENTER, Align.CENTER, Align.MIN),
                mode=Mode.SUBTRACT,
            )

        # 6. OEM 4-pin magnetic head pocket:
        #    a) Through-slot flush to tray floor
        with BuildSketch(Plane.XY.offset(p.split_z - 0.1)):
            with Locations((0.0, p.mag_y_center)):
                SlotOverall(p.mag_slot_w, p.mag_slot_h)
        extrude(amount=p.tray_floor_t + 0.3, mode=Mode.SUBTRACT)

        #    b) Stepped underside flange recess (prevents upward pull-out)
        with BuildSketch(Plane.XY.offset(p.split_z - 0.05)):
            with Locations((0.0, p.mag_y_center)):
                SlotOverall(
                    p.mag_slot_w + 2.0 * p.mag_recess_margin,
                    p.mag_slot_h + 2.0 * p.mag_recess_margin,
                )
        extrude(amount=p.mag_recess_depth + 0.05, mode=Mode.SUBTRACT)

        #    c) 2x M2 blind pilot holes for the magnetic head retainer strap
        with Locations(
            (-p.mag_retainer_screw_x, p.mag_y_center, p.split_z),
            (p.mag_retainer_screw_x, p.mag_y_center, p.split_z),
        ):
            Cylinder(
                radius=p.screw_pilot_d / 2.0,
                height=p.screw_pilot_depth,
                align=(Align.CENTER, Align.CENTER, Align.MIN),
                mode=Mode.SUBTRACT,
            )

        # 7. Optional Hall-effect sensor blind pocket (Option B ready)
        hall_depth = p.tray_floor_t - p.hall_ceiling_t
        with BuildSketch(Plane.XY.offset(p.split_z - 0.05)):
            with Locations((p.hall_x, p.hall_y)):
                RectangleRounded(p.hall_w, p.hall_h, 1.0)
        extrude(amount=hall_depth + 0.05, mode=Mode.SUBTRACT)

        # 8. Underside wire routing channel from magnetic head (+Y) to PMIC / 5V boost bay
        ch_y_start = p.mag_y_center + p.mag_slot_h / 2.0
        ch_y_end = p.pmic_bay_y - p.pmic_bay_l / 2.0 + 2.0
        ch_len = ch_y_end - ch_y_start
        with BuildSketch(Plane.XY.offset(p.split_z - 0.05)):
            with Locations((0.0, ch_y_start + ch_len / 2.0)):
                Rectangle(p.wire_ch_w, ch_len)
        extrude(amount=p.wire_ch_depth + 0.05, mode=Mode.SUBTRACT)

    part = tray.part
    part.label = "top_tray"
    return part


def build_mag_retainer(p: DockParams) -> Part:
    """Build the underside magnetic head retainer strap (Z=split_z-retainer_t..split_z)."""
    z_bot = p.split_z - p.mag_retainer_t
    with BuildPart() as strap:
        with BuildSketch(Plane.XY.offset(z_bot)):
            with Locations((0.0, p.mag_y_center)):
                RectangleRounded(p.mag_retainer_span, p.mag_retainer_depth, 2.5)
        extrude(amount=p.mag_retainer_t)

        # 2x M2 screw clearance holes
        with Locations(
            (-p.mag_retainer_screw_x, p.mag_y_center, z_bot - 0.1),
            (p.mag_retainer_screw_x, p.mag_y_center, z_bot - 0.1),
        ):
            Cylinder(
                radius=p.screw_through_d / 2.0,
                height=p.mag_retainer_t + 0.3,
                align=(Align.CENTER, Align.CENTER, Align.MIN),
                mode=Mode.SUBTRACT,
            )

        # Wire exit notch on +Y edge of retainer strap
        with BuildSketch(Plane.XY.offset(z_bot - 0.1)):
            with Locations((0.0, p.mag_y_center + p.mag_retainer_depth / 2.0 - 1.5)):
                Rectangle(p.wire_ch_w + 0.6, 4.5)
        extrude(amount=p.mag_retainer_t + 0.3, mode=Mode.SUBTRACT)

    part = strap.part
    part.label = "mag_retainer"
    return part


def build_plaud_ghost(p: DockParams, z_lift: float = 0.0) -> Part:
    """Reference bare Plaud Note model seated in the tray (not for printing)."""
    z0 = p.tray_floor_z + z_lift
    with BuildPart() as plaud:
        with BuildSketch(Plane.XY.offset(z0)):
            RectangleRounded(p.plaud_width, p.plaud_length, p.plaud_corner_r)
        extrude(amount=p.plaud_thickness)

        # Subtle visual groove for record button & LED on top face (+Y upper-right)
        with BuildSketch(Plane.XY.offset(z0 + p.plaud_thickness)):
            with Locations((14.0, 26.0)):
                Circle(3.8)
            with Locations((14.0, 18.0)):
                Circle(0.9)
        extrude(amount=-0.25, mode=Mode.SUBTRACT)

    part = plaud.part
    part.label = "plaud_note_ghost"
    return part


def build_internal_ghosts(p: DockParams) -> dict[str, Part]:
    """Placeholder solids for internal electronics (for clearance verification & renders)."""
    z0 = p.bottom_floor_t + 0.3
    ghosts: dict[str, Part] = {}

    # 1. Nokia BL-5C Battery (measured 33.9 x 53.3 x 5.7 mm, lengthwise on -X side)
    with BuildPart() as lipo:
        with BuildSketch(Plane.XY.offset(z0)):
            with Locations((p.lipo_bay_x, p.lipo_bay_y)):
                RectangleRounded(p.lipo_ghost_w, p.lipo_ghost_l, 1.5)
        extrude(amount=p.lipo_ghost_t)
    lipo.part.label = "nokia_bl5c_ghost"
    ghosts["lipo"] = lipo.part

    # 1b. Pair of DIY Leaf-Spring Battery Contacts seated in the (+) / (-) carrier channels
    half_pitch = p.batt_pad_pitch / 2.0
    spring_w = p.batt_spring_w - 0.5
    spring_t_y = 1.1  # Flexed leaf-spring stand-off toward BL-5C pads
    spring_y_c = p.batt_conn_y_front - spring_t_y / 2.0 - 0.05
    spring_h = p.batt_conn_h - 0.6
    with BuildPart() as conn:
        for side in (-1.0, 1.0):
            sx = p.batt_conn_x + side * half_pitch
            with Locations((sx, spring_y_c, z0 + 0.3 + spring_h / 2.0)):
                Box(spring_w, spring_t_y, spring_h)
    conn.part.label = "batt_leaf_springs_ghost"
    ghosts["batt_conn"] = conn.part

    # 2. MCU (Seeed XIAO ESP32S3 / ESP32-C3 SuperMini)
    with BuildPart() as mcu:
        with BuildSketch(Plane.XY.offset(z0)):
            with Locations((p.mcu_bay_x, p.mcu_bay_y)):
                RectangleRounded(p.mcu_bay_w - 0.8, p.mcu_bay_l - 0.8, 0.8)
        extrude(amount=p.mcu_ghost_t)
    mcu.part.label = "mcu_ghost"
    ghosts["mcu"] = mcu.part

    # 3. SPI microSD Breakout
    with BuildPart() as sd:
        with BuildSketch(Plane.XY.offset(z0)):
            with Locations((p.sd_bay_x, p.sd_bay_y)):
                RectangleRounded(p.sd_bay_w - 1.0, p.sd_bay_l - 1.0, 0.6)
        extrude(amount=p.sd_ghost_t)
    sd.part.label = "microsd_ghost"
    ghosts["microsd"] = sd.part

    # 4. USB-C Charger / PMIC Board
    with BuildPart() as pmic:
        with BuildSketch(Plane.XY.offset(z0)):
            with Locations((p.pmic_bay_x, p.pmic_bay_y)):
                RectangleRounded(p.pmic_bay_w - 1.0, p.pmic_bay_l - 1.0, 0.8)
        extrude(amount=p.pmic_ghost_t)
    pmic.part.label = "pmic_ghost"
    ghosts["pmic"] = pmic.part

    # 5. OEM 4-pin Magnetic Charging Head (seated flush at tray_floor_z)
    with BuildPart() as mag:
        with BuildSketch(Plane.XY.offset(p.tray_floor_z - 4.4)):
            with Locations((0.0, p.mag_y_center)):
                SlotOverall(p.mag_slot_w - 0.4, p.mag_slot_h - 0.4)
        extrude(amount=4.4)
    mag.part.label = "oem_mag_head_ghost"
    ghosts["mag_head"] = mag.part

    return ghosts
