"""Parametric dimensions for the Plaud Note portable charging & offload dock.

Coordinate convention:
- X: Width (Plaud short axis, centered at 0)
- Y: Length (Plaud long axis, centered at 0; -Y = bottom/magnetic port, +Y = top/USB-C)
- Z: Height (Z = 0 is the bottom exterior face resting on a desk/nightstand)

Tags:
- [SPEC]           Published Plaud Note / ISO standard dimension
- [DESIGN]         Chosen enclosure design parameter
- [DRAFT_ESTIMATE] Placeholder until verified with calipers on physical parts
"""

from dataclasses import dataclass


@dataclass(frozen=True)
class DockParams:
    # --- Bare Plaud Note reference envelope ---
    plaud_width: float = 54.1        # [SPEC] X (mm)
    plaud_length: float = 85.6       # [SPEC] Y (mm)
    plaud_thickness: float = 2.99    # [SPEC] Z (mm)
    plaud_corner_r: float = 7.0      # [SPEC] Sweeping bottom corners; top is square (lip removed)

    # --- Recessed top alignment tray ---
    tray_clearance: float = 0.4      # [DESIGN] Per-side XY clearance for drop-in FDM fit
    rim_wall_x: float = 2.6          # [DESIGN] Side perimeter wall thickness (keeps width 60.1 mm)
    rim_wall_y_bottom: float = 2.6   # [DESIGN] Bottom (+Y) perimeter wall thickness
    rim_wall_y_top: float = 3.6      # [DESIGN] Top (-Y) perimeter wall (+1.0 mm tight border for square Plaud top)
    outer_top_corner_r: float = 3.0  # [DESIGN] Crisp outer corner radius at -Y (square Plaud top end)
    tray_depth: float = 1.8          # [DESIGN] Shallow rim leaves ~1.2 mm of Plaud proud
    tray_leadin_chamfer: float = 0.5 # [DESIGN] 45-deg funnel chamfer around inner tray rim
    tray_skirt_h: float = 4.0        # [DESIGN] Raised hollow skirt on underside of top_tray (+4.0 mm internal headroom)
    tray_floor_t: float = 3.2        # [DESIGN] Floor thickness under Plaud (Z=16.4..19.6)

    # --- Side finger-lift scoops (one-handed pinch pickup) ---
    scoop_y_center: float = -6.0     # [DESIGN] Shifted toward non-magnetic (-Y) Plaud top for easy peel-off
    scoop_arc_r: float = 42.0        # [DESIGN] Smooth cylinder arc (~24.3 mm opening along Y)

    # --- Outer shell & split plane ---
    wall_t: float = 2.4              # [DESIGN] Main tub side wall thickness
    bottom_floor_t: float = 1.8      # [DESIGN] Bottom exterior wall thickness
    cavity_h: float = 10.6           # [DESIGN] Internal cavity height (Z=1.8..12.4)
    bottom_chamfer: float = 1.0      # [DESIGN] 45-deg bottom edge chamfer (no elephant foot)
    top_fillet: float = 0.8          # [DESIGN] Subtle comfort fillet on top exterior edge
    seam_lip_h: float = 0.0          # [DESIGN] Flat seam to ensure huge surface area on print bed
    seam_clearance: float = 0.0      # [DESIGN] Fit clearance on mating seam (not needed for flat seam)

    # --- 4x Bottom M2 x 12 mm countersunk screws (recessed under silicone feet) ---
    screw_x: float = 23.6            # [DESIGN] Corner column X offset
    screw_y: float = 41.5            # [DESIGN] Moved outward to clear BL-5C lengthwise
    boss_od: float = 5.6             # [DESIGN] Corner screw column outer diameter
    screw_through_d: float = 2.3     # [DESIGN] M2 clearance hole in bottom tub
    screw_csk_d: float = 4.4         # [DESIGN] M2 DIN 7991 countersink / counterbore diameter
    screw_cbore_depth: float = 2.5   # [DESIGN] Counterbore depth from Z=0 (12mm screw reaches Z=14.5mm)
    screw_pilot_d: float = 1.85      # [DESIGN] M2 self-tapping pilot in top tray (3.2 for heat-set)
    screw_pilot_depth: float = 6.2   # [DESIGN] Blind depth into raised top tray (Z=12.4..18.6, fits 12mm or 16mm screws)

    # --- Silicone anti-slip feet recesses (bottom face, centered directly over screw holes) ---
    foot_x: float = 23.6             # [DESIGN] Coaxial with corner screws to hide screw heads
    foot_y: float = 41.5             # [DESIGN] Coaxial with corner screws
    foot_d: float = 8.2              # [DESIGN] Fits 8 mm stick-on silicone dots (1.9 mm adhesive ring around counterbore)
    foot_depth: float = 0.35         # [DESIGN] Locating dimple depth

    # --- OEM 4-pin magnetic charging head pocket (underside of top tray, +Y end above PMIC) ---
    # Plaud is oriented upright with its bottom/charging port at +Y (same end as USB-C).
    # Measured plug: 8.0 mm total = 2.5 mm upper nose (18.4 x 4.7 mm) + 5.5 mm lower body (23.5 x 6.5 mm).
    # Docked stack: 3.0 mm Plaud + 8.0 mm plug = 10.5 mm -> nose nests 0.5 mm proud above tray floor.
    # Step sits at Z = tray_floor_z + 0.5 - 2.5 = 13.6 mm (1.2 mm above split_z=12.4 mm), giving a
    # 2.0 mm solid plastic stop shelf against upward pull-out; plug is glued into the 1.2 mm recess
    # (retainer strap omitted to keep full 2.0 mm clearance above the 4.3 mm PMIC at Z=6.1 mm).
    mag_y_center: float = 39.3       # [SPEC] 4.0 mm from Plaud bottom (+Y) edge (+43.3 w/ tray_offset_y=+0.5)
    mag_slot_w: float = 18.8         # [SPEC] Upper nose through-slot X (18.4 mm + 0.4 mm clearance)
    mag_slot_h: float = 5.1          # [SPEC] Upper nose through-slot Y (4.7 mm + 0.4 mm clearance)
    mag_recess_w: float = 27.9       # [DESIGN] Oversized lower inset X (+2.0 mm per side for easy seating/debris clearing)
    mag_recess_h: float = 10.9       # [DESIGN] Oversized lower inset Y (+2.0 mm per side, clamped to +Y inner wall)
    mag_recess_depth: float = 1.2    # [SPEC] Pocket depth above skirt ceiling (locks 2.5 mm nose 0.5 mm proud)
    mag_nose_w: float = 18.4         # [SPEC] Measured upper nose width (X)
    mag_nose_h: float = 4.7          # [SPEC] Measured upper nose height (Y)
    mag_nose_t: float = 2.5          # [SPEC] Measured upper nose depth (8.0 - 5.5 mm)
    mag_lower_w: float = 23.5        # [SPEC] Measured lower plug body width (X)
    mag_lower_h: float = 6.5         # [SPEC] Measured lower plug body height (Y)
    mag_lower_t: float = 5.5         # [SPEC] Measured lower plug body depth (Z=8.1..13.6 mm)
    mag_proud_h: float = 0.5         # [SPEC] Nose protrusion above tray floor into Plaud recess

    # --- External USB-C port (centered on +Y short edge) ---
    usbc_w: float = 9.4              # [SPEC] Standard USB-C receptacle opening + tolerance
    usbc_h: float = 3.8              # [SPEC]
    usbc_z_center: float = 4.6       # [DESIGN] 4.3mm PMIC with flush USB-C -> 1.2 PCB + 1.55 center = 2.75mm + 1.8mm floor
    usbc_bevel_w: float = 12.4       # [DESIGN] Outer plug boot relief width
    usbc_bevel_h: float = 6.6        # [DESIGN] Outer plug boot relief height
    usbc_bevel_depth: float = 0.7    # [DESIGN] Shallow outer recess

    # --- Internal component bays (organizer ribs in bottom tub) ---
    rib_t: float = 1.2               # [DESIGN] Organizer rib wall thickness
    rib_h: float = 2.6               # [DESIGN] Organizer rib height above cavity floor
    batt_rib_h: float = 3.8          # [DESIGN] Taller backstop/divider ribs for spring-loaded BL-5C

    # Nokia BL-5C Li-ion battery bay (measured 53.3 x 33.9 x 5.7 mm, lengthwise on -X side)
    # Contacts face +Y toward the spring-loaded contact block & USB-C charger/PMIC.
    lipo_bay_w: float = 34.5         # [SPEC] X (33.9 mm measured width + 0.6 mm clearance)
    lipo_bay_l: float = 54.0         # [SPEC] Y (53.3 mm measured length + 0.7 mm clearance)
    lipo_bay_x: float = -10.4        # [DESIGN] Flush against -X cavity wall (-27.65 to +6.85)
    lipo_bay_y: float = -11.5        # [DESIGN] Shifted +Y tightly to fit between 25.5mm PMIC and bottom screw
    lipo_ghost_w: float = 33.9       # [SPEC] Measured BL-5C width (X)
    lipo_ghost_l: float = 53.3       # [SPEC] Measured BL-5C length (Y)
    lipo_ghost_t: float = 5.7        # [SPEC] Measured BL-5C thickness (Z)

    # Integrated 2-channel leaf-spring battery contact carrier (+Y end of BL-5C bay)
    # Supports either hooking top bent tabs into the vertical slots or gluing flat spring backs.
    batt_conn_x: float = -20.15      # [SPEC] 7.2mm from left edge of 33.9mm battery (bay center -10.4)
    batt_pad_pitch: float = 5.5      # [SPEC] Center-to-center spacing (+ to -)
    batt_spring_w: float = 3.0       # [SPEC] Per-contact channel width (X) measured 3mm wide
    batt_conn_y_front: float = 16.7  # [DESIGN] Backing seat Y (1.2 mm gap from BL-5C +15.5)
    batt_conn_wall_y: float = 2.4    # [DESIGN] Backing wall thickness (Y)
    batt_conn_fin_y: float = 1.2     # [DESIGN] Forward anti-short divider & side guard depth (-Y)
    batt_conn_h: float = 6.2         # [DESIGN] Carrier height above cavity floor (Z=1.8..8.0)
    batt_hook_slot_y: float = 0.9    # [DESIGN] Top hook-in slot thickness (Y) for bent spring tabs
    batt_hook_slot_depth: float = 3.6  # [DESIGN] Top hook-in slot depth from top of carrier

    # MCU bay (Seeed XIAO ESP32S3 17.5x21 or ESP32-C3 SuperMini 18x22.5, lengthwise on +X strip)
    mcu_bay_w: float = 18.6          # [DRAFT_ESTIMATE] X (fits +8.05..+27.65 strip, antenna near +X wall)
    mcu_bay_l: float = 22.8          # [DRAFT_ESTIMATE] Y
    mcu_bay_x: float = 17.85         # [DESIGN] Centered in +X electronics strip
    mcu_bay_y: float = 4.6           # [DESIGN] Shifted -Y to clear PMIC +X corner
    mcu_ghost_t: float = 4.5         # [DRAFT_ESTIMATE]

    # microSD breakout bay (compact 3.3V SPI module, below MCU on +X strip)
    sd_bay_w: float = 18.5           # [SPEC] 18mm board + clearance
    sd_bay_l: float = 28.5           # [SPEC] 28mm total with inserted card + clearance
    sd_bay_x: float = 17.85          # [DESIGN] Centered in +X electronics strip
    sd_bay_y: float = -23.0          # [DESIGN] Shifted further -Y to fit 28mm length under MCU
    sd_ghost_t: float = 3.8          # [DRAFT_ESTIMATE]

    # USB-C Charger / PMIC bay (aligned to +Y USB-C port)
    pmic_bay_w: float = 20.5         # [SPEC] Measured 20mm + 0.5mm clearance
    pmic_bay_l: float = 25.5         # [SPEC] Measured 25mm + 0.5mm clearance
    pmic_bay_x: float = 0.0          # [DESIGN] Centered behind USB-C port
    pmic_bay_y: float = 30.65        # [DESIGN] Flush against inside +Y wall (43.4)
    pmic_ghost_t: float = 4.3        # [SPEC] Measured 4.3mm max height

    # --- Manual Wake Side KEY Button (-X wall = right side with Plaud upright & USB-C at bottom) ---
    btn_side: float = -1.0           # [DESIGN] -1.0 = -X wall (opposite magnetic cable exit on +X/left)
    btn_size: float = 6.0            # [SPEC] Switch body width/height (6x6 mm)
    btn_body_depth: float = 3.0      # [SPEC] Switch body thickness
    btn_plunger_d: float = 3.6       # [DESIGN] Plunger clearance hole diameter (assumes ~3.2mm plunger)
    btn_plunger_prot: float = 2.0    # [SPEC] Plunger protrusion from body
    btn_y: float = 30.3              # [DESIGN] Edge of 6x6 button = 12.5mm from +Y USB-C outer edge (45.8 - 12.5 - 3.0)
    btn_z: float = 6.5               # [DESIGN] Z height center (between floor 1.8 and split 12.4)
    btn_recess: float = 1.8          # [DESIGN] Deeper recess into 2.4mm wall (leaves 0.6mm wall -> 1.4mm plunger stick-out)

    # --- Derived properties ---
    @property
    def tray_width(self) -> float:
        return self.plaud_width + 2.0 * self.tray_clearance

    @property
    def tray_length(self) -> float:
        return self.plaud_length + 2.0 * self.tray_clearance

    @property
    def tray_corner_r(self) -> float:
        return self.plaud_corner_r + self.tray_clearance

    @property
    def outer_width(self) -> float:
        return self.tray_width + 2.0 * self.rim_wall_x

    @property
    def outer_length(self) -> float:
        return self.tray_length + self.rim_wall_y_bottom + self.rim_wall_y_top

    @property
    def tray_offset_y(self) -> float:
        # Shift tray toward bottom (+Y) to account for the asymmetric longer top wall
        return (self.rim_wall_y_top - self.rim_wall_y_bottom) / 2.0

    @property
    def outer_corner_r(self) -> float:
        return self.tray_corner_r + self.rim_wall_x

    @property
    def cavity_width(self) -> float:
        return self.outer_width - 2.0 * self.wall_t

    @property
    def cavity_length(self) -> float:
        return self.outer_length - 2.0 * self.wall_t

    @property
    def cavity_corner_r(self) -> float:
        return max(1.0, self.outer_corner_r - self.wall_t)

    @property
    def cavity_top_corner_r(self) -> float:
        return max(1.0, self.outer_top_corner_r - self.wall_t)

    @property
    def split_z(self) -> float:
        return self.bottom_floor_t + self.cavity_h

    @property
    def tray_ceiling_z(self) -> float:
        return self.split_z + self.tray_skirt_h

    @property
    def tray_floor_z(self) -> float:
        return self.tray_ceiling_z + self.tray_floor_t

    @property
    def total_height(self) -> float:
        return self.tray_floor_z + self.tray_depth

    @property
    def docked_total_height(self) -> float:
        return self.tray_floor_z + self.plaud_thickness

    @property
    def screw_positions(self) -> list[tuple[float, float]]:
        return [
            (-self.screw_x, -self.screw_y),
            (self.screw_x, -self.screw_y),
            (-self.screw_x, self.screw_y),
            (self.screw_x, self.screw_y),
        ]

    @property
    def foot_positions(self) -> list[tuple[float, float]]:
        return [
            (-self.foot_x, -self.foot_y),
            (self.foot_x, -self.foot_y),
            (-self.foot_x, self.foot_y),
            (self.foot_x, self.foot_y),
        ]
