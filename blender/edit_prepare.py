"""Turn a brush mask drawn on one preview view into an edit package for an AI.

Run headless: blender -b --factory-startup --python edit_prepare.py -- base.3mf mask.png view.png VIEW out_dir

The camera matches render_views.py, so the mask pixels map back onto the same
model faces the user saw. Writes into out_dir:
  base.glb     object P3CModel (corner colors) and object BrushRegion (the circled faces)
  overlay.png  the view with the circled area tinted
  mask.json    selection statistics
"""
import bpy
import json
import sys
from collections import Counter
from pathlib import Path

import numpy as np
from mathutils import Vector
from mathutils.bvhtree import BVHTree

sys.path.insert(0, str(Path(__file__).parent))
from mesh_input import parts_from_3mf

VIEWS = {"front": (-.18, -1, .20), "side": (1, 0, .18), "back": (.15, 1, .2), "bottom": (0, -.001, -1)}
TINT = np.array([0.32, 0.88, 0.48])
PLATE_CENTRE = 128.0

base_file, mask_file, view_file, view_name, out_dir = sys.argv[sys.argv.index("--") + 1:]
out = Path(out_dir)
if view_name not in VIEWS:
    raise ValueError("Unknown view")
bpy.ops.wm.read_factory_settings(use_empty=True)

point_sets, tri_sets, color_sets, offset = [], [], [], 0
for points, faces in parts_from_3mf(base_file):
    point_sets.append(np.asarray(points, dtype=np.float64))
    tri_sets.append(np.asarray([f[0] for f in faces], dtype=np.int64) + offset)
    color_sets.append(np.asarray([f[1] for f in faces], dtype=np.int64))
    offset += len(points)
points = np.concatenate(point_sets)
tris = np.concatenate(tri_sets)
rgb = np.concatenate(color_sets)
del point_sets, tri_sets, color_sets
# prepare.py places the model at the plate centre (build transform 128 128 0);
# render_views.py rendered it around the origin.
points[:, :2] -= PLATE_CENTRE

# Camera, exactly as render_views.py places it for this view.
bounds = np.ptp(points, axis=0)
size = float(max(bounds))
target = Vector((0, 0, float(bounds[2]) / 2))
direction = Vector(VIEWS[view_name]).normalized()
basis = (-direction).to_track_quat("-Z", "Y").to_matrix()
right, up = np.array(basis.col[0]), np.array(basis.col[1])
scale = size * 1.35

image = bpy.data.images.load(mask_file)
width, height = image.size
pixels = np.empty(width * height * 4, dtype=np.float32)
image.pixels.foreach_get(pixels)
alpha = pixels.reshape(height, width, 4)[:, :, 3]  # rows run bottom to top
if not (alpha > 0.1).any():
    raise ValueError("圈选区域是空的，请先用画笔圈出要修改的地方。")

corners = points[tris]
centers = corners.mean(axis=1)
normals = np.cross(corners[:, 1] - corners[:, 0], corners[:, 2] - corners[:, 0])
areas = np.linalg.norm(normals, axis=1) / 2
relative = centers - np.array(target)
u = relative @ right / scale + 0.5
v = relative @ up / scale + 0.5
col = np.clip((u * width).astype(np.int64), 0, width - 1)
row = np.clip((v * height).astype(np.int64), 0, height - 1)
inside = (u >= 0) & (u < 1) & (v >= 0) & (v < 1) & (alpha[row, col] > 0.1)
facing = normals @ np.array(direction) > 0
candidates = np.nonzero(inside & facing)[0]

# Keep only faces the camera actually sees: nothing may sit between the face and the camera.
tree = BVHTree.FromPolygons([tuple(p) for p in points], [tuple(t) for t in tris], all_triangles=True)
eps = size * 1e-5
selected = []
for i in candidates:
    origin = Vector(centers[i]) + direction * eps
    hit = tree.ray_cast(origin, direction)
    if hit[0] is None:
        selected.append(i)
selected = np.asarray(selected, dtype=np.int64)
if not len(selected):
    raise ValueError("圈选区域没有落在这个视角能看到的模型表面上，请重新圈选。")

# Edit package: the full model with corner colors, plus the circled faces as a separate object.
def build(name, faces):
    used, remap = np.unique(tris[faces].ravel(), return_inverse=True)
    mesh = bpy.data.meshes.new(name)
    mesh.vertices.add(len(used))
    mesh.vertices.foreach_set("co", points[used].astype(np.float32).ravel())
    count = len(faces)
    mesh.loops.add(count * 3)
    mesh.polygons.add(count)
    mesh.loops.foreach_set("vertex_index", remap.astype(np.int32))
    mesh.polygons.foreach_set("loop_start", np.arange(0, count * 3, 3, dtype=np.int32))
    mesh.polygons.foreach_set("loop_total", np.full(count, 3, dtype=np.int32))
    mesh.update(calc_edges=True)
    colors = mesh.color_attributes.new("Color", "BYTE_COLOR", "CORNER")
    corner = np.repeat(rgb[faces] / 255.0, 3, axis=0)
    corner = np.hstack([corner, np.ones((len(corner), 1))]).astype(np.float32)
    colors.data.foreach_set("color_srgb", corner.ravel())
    mesh.color_attributes.active_color = colors
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.collection.objects.link(obj)
    return obj

model = build("P3CModel", np.arange(len(tris)))
region = build("BrushRegion", selected)
bpy.ops.object.select_all(action="SELECT")
bpy.ops.export_scene.gltf(filepath=str(out / "base.glb"), export_format="GLB", use_selection=True,
                          export_vertex_color="ACTIVE", export_materials="NONE", export_yup=True)

# Overlay image for people and AI: the circled area tinted on the original view.
view = bpy.data.images.load(view_file)
if tuple(view.size) == (width, height):
    shown = np.empty(width * height * 4, dtype=np.float32)
    view.pixels.foreach_get(shown)
    shown = shown.reshape(height, width, 4)
    mask = (alpha > 0.1)[:, :, None]
    blended = np.where(mask, shown[:, :, :3] * 0.45 + TINT * 0.55, shown[:, :, :3])
    shown = np.dstack([blended, np.maximum(shown[:, :, 3], mask[:, :, 0] * 0.85)])
    overlay = bpy.data.images.new("overlay", width, height, alpha=True)
    overlay.pixels.foreach_set(shown.astype(np.float32).ravel())
    overlay.filepath_raw = str(out / "overlay.png")
    overlay.file_format = "PNG"
    overlay.save()

color_count = Counter("#%02X%02X%02X" % tuple(c) for c in rgb[selected])
low, high = points[tris[selected]].reshape(-1, 3).min(axis=0), points[tris[selected]].reshape(-1, 3).max(axis=0)
palette = Counter("#%02X%02X%02X" % tuple(c) for c in rgb)
summary = {
    "view": view_name,
    "faces": int(len(selected)),
    "area_mm2": round(float(areas[selected].sum()), 2),
    "colors": [{"hex": h, "faces": n} for h, n in color_count.most_common()],
    "palette": [h for h, _ in palette.most_common()],
    "bbox_mm": [[round(float(x), 2) for x in low], [round(float(x), 2) for x in high]],
    "model_faces": int(len(tris)),
}
(out / "mask.json").write_text(json.dumps(summary, ensure_ascii=False), encoding="utf-8")
print("EDIT_MASK=" + json.dumps(summary, separators=(",", ":")))
