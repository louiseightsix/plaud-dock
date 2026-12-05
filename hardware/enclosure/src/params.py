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
    plaud_corner_r: float = 3.2      # [SPEC] Credit-card ISO/IEC 7810 ID-1 (~3.18 mm)

    # --- Recessed top alignment tray ---
    tray_clearance: float = 0.4      # [DESIGN] Per-side XY clearance for drop-in FDM fit
    rim_wall: float = 2.6            # [DESIGN] Perimeter wall thickness around tray
    tray_depth: float = 1.8          # [DESIGN] Shallow rim leaves ~1.2 mm of Plaud proud
    tray_leadin_chamfer: float = 0.5 # [DESIGN] 45-deg funnel chamfer around inner tray rim
    tray_floor_t: float = 3.2        # [DESIGN] Floor thickness under Plaud (Z=12.4..15.6)

    # --- Side finger-lift scoops (one-handed pinch pickup) ---
    scoop_y_center: float = 6.0      # [DESIGN] Slightly above center for natural balance
    scoop_arc_r: float = 42.0        # [DESIGN] Smooth cylinder arc (~24.3 mm opening along Y)

    # --- Outer shell & split plane ---
    wall_t: float = 2.4              # [DESIGN] Main tub side wall thickness
    bottom_floor_t: float = 1.8      # [DESIGN] Bottom exterior wall thickness
    cavity_h: float = 10.6           # [DESIGN] Internal cavity height (Z=1.8..12.4)
    bottom_chamfer: float = 1.0      # [DESIGN] 45-deg bottom edge chamfer (no elephant foot)
    top_fillet: float = 0.8          # [DESIGN] Subtle comfort fillet on top exterior edge
    seam_lip_h: float = 1.0          # [DESIGN] 45-deg self-centering registration lip height
    seam_clearance: float = 0.2      # [DESIGN] Fit clearance on mating seam

    # --- 4x Bottom M2 countersunk screws ---
    screw_x: float = 23.6            # [DESIGN] Corner column X offset
    screw_y: float = 39.4            # [DESIGN] Corner column Y offset
    boss_od: float = 5.6             # [DESIGN] Corner screw column outer diameter
    screw_through_d: float = 2.3     # [DESIGN] M2 clearance hole in bottom tub
    screw_csk_d: float = 4.2         # [DESIGN] M2 DIN 7991 countersink head diameter
    screw_pilot_d: float = 1.85      # [DESIGN] M2 self-tapping pilot in top tray (3.2 for heat-set)
    screw_pilot_depth: float = 2.6   # [DESIGN] Blind depth into top tray (0.6 mm below tray floor)

    # --- Silicone anti-slip feet recesses (bottom face) ---
    foot_x: float = 17.5             # [DESIGN] Inboard of screws
    foot_y: float = 31.0             # [DESIGN]
    foot_d: float = 8.2              # [DESIGN] Fits 8 mm stick-on silicone dots
    foot_depth: float = 0.35         # [DESIGN] Locating dimple depth

    # --- OEM 4-pin magnetic charging head pocket (underside of top tray) ---
    mag_y_center: float = -31.0      # [DRAFT_ESTIMATE] ~11.8 mm from Plaud bottom edge (-42.8)
    mag_slot_w: float = 18.6         # [DRAFT_ESTIMATE] Through-slot X width
    mag_slot_h: float = 7.6          # [DRAFT_ESTIMATE] Through-slot Y height
    mag_recess_margin: float = 1.5   # [DRAFT_ESTIMATE] Stepped flange margin on underside
    mag_recess_depth: float = 1.4    # [DRAFT_ESTIMATE] Stepped flange depth from Z=12.4
    mag_retainer_t: float = 2.0      # [DESIGN] Printed bottom retainer strap thickness
    mag_retainer_span: float = 29.0  # [DESIGN] Total strap width (X)
    mag_retainer_depth: float = 11.0 # [DESIGN] Strap length (Y)
    mag_retainer_screw_x: float = 12.0  # [DESIGN] M2 retainer screw offset from X=0

    # --- Optional Hall-effect sensor pocket (Option B ready) ---
    hall_x: float = 19.0             # [DRAFT_ESTIMATE] Clear of mag retainer strap (+14.5 mm)
    hall_y: float = -31.0            # [DRAFT_ESTIMATE] Aligned with Plaud magnet axis
    hall_w: float = 6.0              # [DRAFT_ESTIMATE] Pocket X
    hall_h: float = 6.0              # [DRAFT_ESTIMATE] Pocket Y
    hall_ceiling_t: float = 0.8      # [DESIGN] Remaining thin wall under Plaud

    # --- Wire channel on underside of top tray ---
    wire_ch_w: float = 4.2           # [DESIGN] Width for 5V + GND leads
    wire_ch_depth: float = 1.4       # [DESIGN] Depth into top tray underside

    # --- External USB-C port (centered on +Y short edge) ---
    usbc_w: float = 9.4              # [SPEC] Standard USB-C receptacle opening + tolerance
    usbc_h: float = 3.8              # [SPEC]
    usbc_z_center: float = 5.6       # [DRAFT_ESTIMATE] Center height from Z=0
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
    lipo_bay_y: float = -8.0         # [DESIGN] Y center (-35.0 to +19.0, clears -Y screw boss)
    lipo_ghost_w: float = 33.9       # [SPEC] Measured BL-5C width (X)
    lipo_ghost_l: float = 53.3       # [SPEC] Measured BL-5C length (Y)
    lipo_ghost_t: float = 5.7        # [SPEC] Measured BL-5C thickness (Z)

    # Integrated 2-channel leaf-spring battery contact carrier (+Y end of BL-5C bay)
    # Supports either hooking top bent tabs into the vertical slots or gluing flat spring backs.
    batt_conn_x: float = -17.5       # [DRAFT_ESTIMATE] Center X of BL-5C (+ / -) pad pair
    batt_pad_pitch: float = 5.0      # [DRAFT_ESTIMATE] Center-to-center spacing (+ to - across BSI)
    batt_spring_w: float = 2.4       # [DRAFT_ESTIMATE] Per-contact channel width (X)
    batt_conn_y_front: float = 20.4  # [DESIGN] Backing seat Y (1.75 mm spring gap from BL-5C +18.65)
    batt_conn_wall_y: float = 2.4    # [DESIGN] Backing wall thickness (Y)
    batt_conn_fin_y: float = 1.2     # [DESIGN] Forward anti-short divider & side guard depth (-Y)
    batt_conn_h: float = 6.2         # [DESIGN] Carrier height above cavity floor (Z=1.8..8.0)
    batt_hook_slot_y: float = 0.9    # [DESIGN] Top hook-in slot thickness (Y) for bent spring tabs
    batt_hook_slot_depth: float = 3.6  # [DESIGN] Top hook-in slot depth from top of carrier

    # MCU bay (Seeed XIAO ESP32S3 17.5x21 or ESP32-C3 SuperMini 18x22.5, lengthwise on +X strip)
    mcu_bay_w: float = 18.6          # [DRAFT_ESTIMATE] X (fits +8.05..+27.65 strip, antenna near +X wall)
    mcu_bay_l: float = 22.8          # [DRAFT_ESTIMATE] Y
    mcu_bay_x: float = 17.85         # [DESIGN] Centered in +X electronics strip
    mcu_bay_y: float = 10.0          # [DESIGN] Y center (-1.4 to +21.4)
    mcu_ghost_t: float = 4.5         # [DRAFT_ESTIMATE]

    # microSD breakout bay (compact 3.3V SPI module, below MCU on +X strip)
    sd_bay_w: float = 16.5           # [DRAFT_ESTIMATE] X
    sd_bay_l: float = 17.0           # [DRAFT_ESTIMATE] Y
    sd_bay_x: float = 17.85          # [DESIGN] Centered in +X electronics strip
    sd_bay_y: float = -13.5          # [DESIGN] Y center (-22.0 to -5.0; leaves -Y aux bay near Hall)
    sd_ghost_t: float = 3.8          # [DRAFT_ESTIMATE]

    # USB-C Charger / PMIC bay (aligned to +Y USB-C port)
    pmic_bay_w: float = 20.0         # [DRAFT_ESTIMATE] X (-10.0 to +10.0)
    pmic_bay_l: float = 17.0         # [DRAFT_ESTIMATE] Y (+25.0 to +42.0)
    pmic_bay_x: float = 0.0          # [DESIGN] Centered behind USB-C port
    pmic_bay_y: float = 33.5         # [DESIGN] Y center
    pmic_ghost_t: float = 5.0        # [DRAFT_ESTIMATE]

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
        return self.tray_width + 2.0 * self.rim_wall

    @property
    def outer_length(self) -> float:
        return self.tray_length + 2.0 * self.rim_wall

    @property
    def outer_corner_r(self) -> float:
        return self.tray_corner_r + self.rim_wall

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
    def split_z(self) -> float:
        return self.bottom_floor_t + self.cavity_h

    @property
    def tray_floor_z(self) -> float:
        return self.split_z + self.tray_floor_t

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
