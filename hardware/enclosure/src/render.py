"""Headless studio-quality 3D CAD renderer with a true per-pixel Z-buffer.

Uses pure NumPy + Pillow + trimesh (no OpenGL/X11/matplotlib mplot3d z-sorting bugs):
- Exact per-pixel depth buffer (handles concave cavities, nested parts, cutaways cleanly)
- Orthographic CAD camera with key + fill + rim lighting
- Crease-edge overlay (sharp edges > 28 deg drawn crisply for engineering readability)
- 2x supersampled anti-aliasing
"""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

import numpy as np
import trimesh
from PIL import Image, ImageDraw, ImageFont


@dataclass
class RenderItem:
    mesh: trimesh.Trimesh
    color: tuple[float, float, float]
    offset: tuple[float, float, float] = (0.0, 0.0, 0.0)
    flip_x180: bool = False


def _camera_basis(elev_deg: float, azim_deg: float) -> tuple[np.ndarray, np.ndarray, np.ndarray]:
    """Return orthonormal camera (right, up, forward_to_eye) vectors."""
    elev = np.deg2rad(elev_deg)
    azim = np.deg2rad(azim_deg)
    eye_dir = np.array(
        [
            np.cos(elev) * np.cos(azim),
            np.cos(elev) * np.sin(azim),
            np.sin(elev),
        ],
        dtype=np.float64,
    )
    eye_dir /= np.linalg.norm(eye_dir)
    world_up = np.array([0.0, 0.0, 1.0], dtype=np.float64)
    if abs(np.dot(eye_dir, world_up)) > 0.99:
        world_up = np.array([0.0, 1.0, 0.0], dtype=np.float64)
    right = np.cross(world_up, eye_dir)
    right /= np.linalg.norm(right)
    up = np.cross(eye_dir, right)
    up /= np.linalg.norm(up)
    return right, up, eye_dir


def _extract_crease_segments(mesh: trimesh.Trimesh, angle_deg: float = 28.0) -> np.ndarray:
    """Return (M, 2, 3) array of sharp feature-edge 3D line segments."""
    if len(mesh.face_adjacency) == 0:
        return np.zeros((0, 2, 3), dtype=np.float64)
    angles = mesh.face_adjacency_angles
    mask = angles > np.deg2rad(angle_deg)
    edges = mesh.face_adjacency_edges[mask]
    if len(edges) == 0:
        return np.zeros((0, 2, 3), dtype=np.float64)
    return mesh.vertices[edges]


def render_panel(
    items: list[RenderItem],
    width: int = 860,
    height: int = 660,
    elev: float = 32.0,
    azim: float = -52.0,
    bg_rgb: tuple[int, int, int] = (246, 248, 251),
    margin: float = 0.86,
    ssaa: int = 2,
) -> Image.Image:
    """Rasterize a list of RenderItems with an exact per-pixel Z-buffer."""
    rw, rh = width * ssaa, height * ssaa
    right, up, eye_dir = _camera_basis(elev, azim)

    # Light directions in camera-relative world space (attached to viewer for crisp CAD look)
    key_light = 0.55 * eye_dir + 0.55 * up - 0.45 * right
    key_light /= np.linalg.norm(key_light)
    fill_light = 0.45 * eye_dir - 0.15 * up + 0.70 * right
    fill_light /= np.linalg.norm(fill_light)
    rim_light = -0.35 * eye_dir + 0.80 * up + 0.25 * right
    rim_light /= np.linalg.norm(rim_light)

    # Transform all meshes and compute projected 2D bounding box
    transformed: list[tuple[np.ndarray, np.ndarray, np.ndarray, tuple[float, float, float], np.ndarray]] = []
    all_u: list[np.ndarray] = []
    all_v: list[np.ndarray] = []

    for it in items:
        m = it.mesh.copy()
        if it.flip_x180:
            rot = trimesh.transformations.rotation_matrix(np.pi, [0.0, 1.0, 0.0])
            m.apply_transform(rot)
        verts = m.vertices + np.array(it.offset, dtype=np.float64)
        faces = m.faces
        normals = m.face_normals.copy()
        creases = _extract_crease_segments(m)
        if len(creases) > 0:
            creases = creases + np.array(it.offset, dtype=np.float64)

        u = verts @ right
        v = verts @ up
        d = verts @ eye_dir  # larger d = closer to camera
        all_u.append(u)
        all_v.append(v)
        transformed.append((np.stack([u, v, d], axis=1), faces, normals, it.color, creases))

    u_cat = np.concatenate(all_u)
    v_cat = np.concatenate(all_v)
    u_min, u_max = float(u_cat.min()), float(u_cat.max())
    v_min, v_max = float(v_cat.min()), float(v_cat.max())
    u_mid = 0.5 * (u_min + u_max)
    v_mid = 0.5 * (v_min + v_max)
    span_u = max(u_max - u_min, 1e-3)
    span_v = max(v_max - v_min, 1e-3)
    scale = margin * min(rw / span_u, rh / span_v)

    # Framebuffer & depth buffer
    color_buf = np.empty((rh, rw, 3), dtype=np.uint8)
    color_buf[:, :] = bg_rgb
    z_buf = np.full((rh, rw), -np.inf, dtype=np.float32)

    def project_uv(u_arr: np.ndarray, v_arr: np.ndarray) -> tuple[np.ndarray, np.ndarray]:
        px = (u_arr - u_mid) * scale + 0.5 * rw
        py = 0.5 * rh - (v_arr - v_mid) * scale
        return px, py

    # Rasterize triangles with backface culling and per-pixel Z-test
    for uvd, faces, normals, base_rgb, _creases in transformed:
        # Backface cull (dot with eye_dir > -0.02)
        ndote = normals @ eye_dir
        vis = ndote > -0.02
        if not np.any(vis):
            continue
        v_faces = faces[vis]
        v_normals = normals[vis]

        # Directional CAD lighting (key + fill + subtle specular + rim)
        ndotk = np.clip(v_normals @ key_light, 0.0, 1.0)
        ndotf = np.clip(v_normals @ fill_light, 0.0, 1.0)
        ndotr = np.clip(v_normals @ rim_light, 0.0, 1.0)
        half_vec = key_light + eye_dir
        half_vec /= np.linalg.norm(half_vec)
        spec = np.clip(v_normals @ half_vec, 0.0, 1.0) ** 28

        lum = 0.30 + 0.52 * ndotk + 0.22 * ndotf + 0.08 * ndotr
        rgb = np.array(base_rgb, dtype=np.float64)[None, :] * lum[:, None] + 0.14 * spec[:, None]
        rgb = np.clip(rgb * 255.0, 0.0, 255.0).astype(np.uint8)

        px, py = project_uv(uvd[:, 0], uvd[:, 1])
        pz = uvd[:, 2].astype(np.float32)

        x0 = px[v_faces[:, 0]]
        y0 = py[v_faces[:, 0]]
        z0 = pz[v_faces[:, 0]]
        x1 = px[v_faces[:, 1]]
        y1 = py[v_faces[:, 1]]
        z1 = pz[v_faces[:, 1]]
        x2 = px[v_faces[:, 2]]
        y2 = py[v_faces[:, 2]]
        z2 = pz[v_faces[:, 2]]

        # Signed double-area in screen space
        area = (x1 - x0) * (y2 - y0) - (y1 - y0) * (x2 - x0)
        valid = np.abs(area) > 1e-4

        for i in np.nonzero(valid)[0]:
            ax0, ay0, az0 = x0[i], y0[i], z0[i]
            ax1, ay1, az1 = x1[i], y1[i], z1[i]
            ax2, ay2, az2 = x2[i], y2[i], z2[i]
            ar = area[i]

            minx = max(0, int(np.floor(min(ax0, ax1, ax2))))
            maxx = min(rw - 1, int(np.ceil(max(ax0, ax1, ax2))))
            miny = max(0, int(np.floor(min(ay0, ay1, ay2))))
            maxy = min(rh - 1, int(np.ceil(max(ay0, ay1, ay2))))
            if minx > maxx or miny > maxy:
                continue

            xs = np.arange(minx, maxx + 1, dtype=np.float32) + 0.5
            ys = np.arange(miny, maxy + 1, dtype=np.float32) + 0.5
            gx, gy = np.meshgrid(xs, ys)

            inv_ar = 1.0 / ar
            w0 = ((ax1 - gx) * (ay2 - gy) - (ay1 - gy) * (ax2 - gx)) * inv_ar
            w1 = ((ax2 - gx) * (ay0 - gy) - (ay2 - gy) * (ax0 - gx)) * inv_ar
            w2 = 1.0 - w0 - w1

            inside = (w0 >= -1e-4) & (w1 >= -1e-4) & (w2 >= -1e-4)
            if not np.any(inside):
                continue

            z_interp = w0 * az0 + w1 * az1 + w2 * az2
            sub_z = z_buf[miny : maxy + 1, minx : maxx + 1]
            mask = inside & (z_interp > sub_z)
            if np.any(mask):
                sub_z[mask] = z_interp[mask]
                color_buf[miny : maxy + 1, minx : maxx + 1][mask] = rgb[i]

    # Subtle depth-tested crease edge overlay for razor-sharp CAD readability
    edge_rgb = np.array([30, 36, 46], dtype=np.float32)
    z_bias = 0.25  # tiny forward bias so edges don't z-fight their own faces
    for _uvd, _faces, _normals, _base_rgb, creases in transformed:
        if len(creases) == 0:
            continue
        p0 = creases[:, 0, :]
        p1 = creases[:, 1, :]
        u0, v0, d0 = p0 @ right, p0 @ up, p0 @ eye_dir
        u1, v1, d1 = p1 @ right, p1 @ up, p1 @ eye_dir
        sx0, sy0 = project_uv(u0, v0)
        sx1, sy1 = project_uv(u1, v1)
        lens = np.hypot(sx1 - sx0, sy1 - sy0)
        for i in range(len(creases)):
            steps = max(2, int(np.ceil(lens[i] * 1.1)))
            if steps > 4000:
                continue
            t = np.linspace(0.0, 1.0, steps, dtype=np.float32)
            lx = np.rint(sx0[i] + t * (sx1[i] - sx0[i])).astype(np.int32)
            ly = np.rint(sy0[i] + t * (sy1[i] - sy0[i])).astype(np.int32)
            lz = (d0[i] + t * (d1[i] - d0[i]) + z_bias).astype(np.float32)
            ok = (lx >= 0) & (lx < rw) & (ly >= 0) & (ly < rh)
            lx, ly, lz = lx[ok], ly[ok], lz[ok]
            vis_px = lz >= z_buf[ly, lx]
            if np.any(vis_px):
                vx, vy = lx[vis_px], ly[vis_px]
                color_buf[vy, vx] = (0.55 * color_buf[vy, vx] + 0.45 * edge_rgb).astype(np.uint8)

    img = Image.fromarray(color_buf, mode="RGB")
    if ssaa > 1:
        img = img.resize((width, height), Image.Resampling.LANCZOS)
    return img


def _load_font(size: int) -> ImageFont.FreeTypeFont | ImageFont.ImageFont:
    for candidate in (
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
        "/usr/share/fonts/TTF/DejaVuSans-Bold.ttf",
    ):
        if Path(candidate).exists():
            return ImageFont.truetype(candidate, size=size)
    return ImageFont.load_default()


def _compose_grid(
    title: str,
    panels: list[tuple[str, Image.Image]],
    cols: int,
    out_png: Path,
) -> None:
    pw, ph = panels[0][1].size
    rows = (len(panels) + cols - 1) // cols
    header_h = 66
    caption_h = 34
    pad = 20

    total_w = cols * pw + (cols + 1) * pad
    total_h = header_h + rows * (ph + caption_h) + (rows + 1) * pad

    canvas = Image.new("RGB", (total_w, total_h), (255, 255, 255))
    draw = ImageDraw.Draw(canvas)
    title_font = _load_font(24)
    cap_font = _load_font(16)

    draw.text((pad, 20), title, fill=(15, 23, 42), font=title_font)

    for idx, (caption, img) in enumerate(panels):
        r = idx // cols
        c = idx % cols
        x = pad + c * (pw + pad)
        y = header_h + pad + r * (ph + caption_h + pad)
        draw.text((x + 4, y + 4), caption, fill=(51, 65, 85), font=cap_font)
        canvas.paste(img, (x, y + caption_h))
        draw.rectangle(
            [x, y + caption_h, x + pw - 1, y + caption_h + ph - 1],
            outline=(226, 232, 240),
            width=2,
        )

    out_png.parent.mkdir(parents=True, exist_ok=True)
    canvas.save(out_png)


def render_preview_sheet(stl_paths: dict[str, Path], out_png: Path) -> None:
    """Render a 2x2 studio CAD inspection sheet."""
    m = {k: trimesh.load(str(v), force="mesh") for k, v in stl_paths.items()}

    c_tub = (0.30, 0.34, 0.40)      # Charcoal slate bottom tub
    c_tray = (0.46, 0.51, 0.58)     # Cool graphite top tray
    c_retainer = (0.90, 0.46, 0.18) # Accent orange retainer strap
    c_plaud = (0.82, 0.85, 0.89)    # Anodized aluminum Plaud Note
    c_lipo = (0.88, 0.74, 0.24)     # Gold/amber Nokia BL-5C cell
    c_conn = (0.85, 0.48, 0.16)     # Copper spring-loaded battery contact block
    c_mcu = (0.18, 0.62, 0.38)      # Green MCU PCB
    c_sd = (0.22, 0.48, 0.82)       # Blue microSD module
    c_pmic = (0.64, 0.30, 0.72)     # Purple USB-C PMIC board
    c_mag = (0.86, 0.26, 0.26)      # Red OEM magnetic head

    p1 = render_panel(
        [
            RenderItem(m["bottom_tub"], c_tub),
            RenderItem(m["top_tray"], c_tray),
            RenderItem(m["mag_head"], c_mag),
        ],
        elev=34,
        azim=-52,
    )

    p2 = render_panel(
        [
            RenderItem(m["bottom_tub"], c_tub),
            RenderItem(m["top_tray"], c_tray),
            RenderItem(m["plaud"], c_plaud),
        ],
        elev=28,
        azim=42,
    )

    p3 = render_panel(
        [
            RenderItem(m["bottom_tub"], c_tub, (0, 0, 0.0)),
            RenderItem(m["lipo"], c_lipo, (0, 0, 5.0)),
            RenderItem(m["batt_conn"], c_conn, (0, 0, 5.0)),
            RenderItem(m["mcu"], c_mcu, (0, 0, 5.0)),
            RenderItem(m["microsd"], c_sd, (0, 0, 5.0)),
            RenderItem(m["pmic"], c_pmic, (0, 0, 5.0)),
            RenderItem(m["mag_retainer"], c_retainer, (0, 0, 18.0)),
            RenderItem(m["mag_head"], c_mag, (0, 0, 26.0)),
            RenderItem(m["top_tray"], c_tray, (0, 0, 28.0)),
            RenderItem(m["plaud"], c_plaud, (0, 0, 44.0)),
        ],
        elev=24,
        azim=-48,
    )

    p4 = render_panel(
        [
            RenderItem(m["bottom_tub"], c_tub),
            RenderItem(m["lipo"], c_lipo),
            RenderItem(m["batt_conn"], c_conn),
            RenderItem(m["mcu"], c_mcu),
            RenderItem(m["microsd"], c_sd),
            RenderItem(m["pmic"], c_pmic),
        ],
        elev=68,
        azim=-90,
    )

    _compose_grid(
        "plaud-dock — Draft v0.2 Enclosure (60.1 × 91.6 × 17.4 mm, Lengthwise Nokia BL-5C)",
        [
            ("1. Empty Dock (Recessed Tray, Twin Finger Scoops, Mag Head)", p1),
            ("2. Docked Bare Plaud Note (+Y USB-C Port & 1.2 mm Proud Edge)", p2),
            ("3. Exploded Stack-Up (Tub → BL-5C + Spring Contacts + PCBs → Tray → Plaud)", p3),
            ("4. Internal Layout (Gold=BL-5C, Copper=Spring Contacts, Green=MCU, Blue=SD, Purple=PMIC)", p4),
        ],
        cols=2,
        out_png=out_png,
    )


def render_bottom_and_underside(stl_paths: dict[str, Path], out_png: Path) -> None:
    """Render bottom exterior (M2 screws + feet) and top-tray underside (mag pocket + Hall + wire channel)."""
    m = {k: trimesh.load(str(v), force="mesh") for k, v in stl_paths.items()}
    c_tub = (0.30, 0.34, 0.40)
    c_tray = (0.46, 0.51, 0.58)
    c_retainer = (0.90, 0.46, 0.18)

    p_bot = render_panel(
        [RenderItem(m["bottom_tub"], c_tub, flip_x180=True)],
        width=760,
        height=620,
        elev=52,
        azim=-58,
    )

    # Note: after 180-deg flip around Y, Z is inverted, so +Z moves away from tray floor!
    p_under = render_panel(
        [
            RenderItem(m["top_tray"], c_tray, flip_x180=True),
            RenderItem(m["mag_retainer"], c_retainer, offset=(0.0, 0.0, 8.0), flip_x180=True),
        ],
        width=760,
        height=620,
        elev=48,
        azim=-55,
    )

    _compose_grid(
        "plaud-dock — Bottom Exterior & Top-Tray Underside Inspection",
        [
            ("Bottom Face (4× M2 Countersunk Screws + 4× Ø8 mm Silicone Foot Dimples)", p_bot),
            ("Top Tray Underside (45° Seam Groove, Mag Flange, Hall Pocket, Wire Channel)", p_under),
        ],
        cols=2,
        out_png=out_png,
    )
