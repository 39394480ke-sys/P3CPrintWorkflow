import bpy
import bmesh
import gc
import json
import sys
import numpy as np
from collections import defaultdict
from itertools import islice
from pathlib import Path
from zipfile import ZipFile, ZIP_DEFLATED

sys.path.insert(0, str(Path(__file__).parent))
from mesh_input import parts_from_3mf, parts_from_glb, hex_rgb
from bed_pose import auto_tilt, rotation_for
from render_views import render_views

source_file, profile_file, output_file, profiles, job = map(Path, sys.argv[sys.argv.index("--") + 1:])
request = json.loads((job / "settings.json").read_text(encoding="utf-8"))
bpy.ops.wm.read_factory_settings(use_empty=True)
max_faces = 2_100_000
is_3mf = source_file.suffix.lower() == ".3mf"
dense = None
if is_3mf:
    parts = parts_from_3mf(source_file)
    source_faces = sum(len(triangles) for _, triangles in parts)
else:
    parts, dense, source_faces = parts_from_glb(source_file, max_faces)
if not parts and dense is None:
    raise RuntimeError("No colored meshes found")
prepared_faces = len(dense[1]) if dense is not None else source_faces
if is_3mf and prepared_faces > max_faces:
    raise RuntimeError("网格超过 210 万三角面，请先降低网格复杂度并保留分色。")
if is_3mf:
    gc.collect()
coordinates = dense[0] if dense is not None else np.asarray([v for points,_ in parts for v in points], dtype=float)
if not coordinates.size or not np.isfinite(coordinates).all():
    raise RuntimeError("Invalid mesh coordinates")
if not np.ptp(coordinates[:, 2]):
    raise RuntimeError("Invalid model height")
cut_mm = request["cut_mm"]
pose_mode = request.get("pose_mode", "auto")
if pose_mode == "manual":
    pitch, roll = request["pitch_deg"], request["roll_deg"]
elif pose_mode == "auto":
    pitch, roll = auto_tilt(coordinates, request["height_mm"], cut_mm)
else:
    pitch, roll = 0, 0
rotation = rotation_for(pitch, roll) if pitch or roll else None
if rotation is not None:
    coordinates = coordinates @ rotation.T
bounds = list(zip(coordinates.min(axis=0), coordinates.max(axis=0)))
del coordinates
if bounds[2][1] <= bounds[2][0]:
    raise RuntimeError("Invalid model height after orientation")
scale = (request["height_mm"] + cut_mm) / (bounds[2][1] - bounds[2][0])
if max((hi-lo)*scale for lo,hi in bounds[:2]) > 250:
    raise RuntimeError("Model footprint is larger than the P3C plate")
bm = bmesh.new()
origin = tuple(sum(pair) / 2 if axis < 2 else pair[0] for axis, pair in enumerate(bounds))
if dense is not None:
    from dense_glb import as_mesh
    points, triangles, material_ids, palette = dense
    if rotation is not None:
        points = points @ rotation.T
    mesh = as_mesh((points - origin) * scale, triangles, material_ids)
    bm.from_mesh(mesh)
    bpy.data.meshes.remove(mesh)
    label = bm.faces.layers.int["palette"]
    index_by_color = {color: i for i, color in enumerate(palette)}
    del dense, points, triangles, material_ids
else:
    label = bm.faces.layers.int.new("palette")
    palette = []
    index_by_color = {}
    for points, triangles in parts:
        if rotation is not None:
            points = np.asarray(points) @ rotation.T
        verts = [
            bm.verts.new(tuple((point[k]-origin[k])*scale for k in range(3)))
            for point in points
        ]
        for indices, color in triangles:
            if any(i < 0 or i >= len(verts) for i in indices):
                raise RuntimeError("Invalid triangle vertex index")
            if color not in index_by_color:
                index_by_color[color] = len(palette)
                palette.append(color)
            try:
                face = bm.faces.new([verts[i] for i in indices])
            except ValueError:
                continue
            face[label] = index_by_color[color]
    del points, triangles, verts
del parts

bmesh.ops.remove_doubles(bm, verts=list(bm.verts), dist=0.0015)
bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
if cut_mm > 0:
    cut = bmesh.ops.bisect_plane(
        bm, geom=list(bm.verts) + list(bm.edges) + list(bm.faces),
        dist=0.00005, plane_co=(0, 0, cut_mm), plane_no=(0, 0, 1),
        clear_inner=True
    )
    edges = [e for e in cut["geom_cut"] if isinstance(e, bmesh.types.BMEdge) and e.is_boundary and all(abs(v.co.z - cut_mm) < 0.001 for v in e.verts)]
    if not edges:
        raise RuntimeError("No closed bottom cross-section found")
    dominant_bottom = defaultdict(float)
    for edge in edges:
        for face in edge.link_faces:
            dominant_bottom[face[label]] += edge.calc_length()
    cap = bmesh.ops.holes_fill(bm, edges=edges, sides=0)["faces"]
    if not cap:
        raise RuntimeError("Bottom did not cap")
    for face in cap:
        nearby = defaultdict(float)
        for edge in face.edges:
            for other in edge.link_faces:
                if other != face and other not in cap:
                    nearby[other[label]] += edge.calc_length()
        region = nearby or dominant_bottom
        face[label] = max(region, key=region.get)

bmesh.ops.triangulate(bm, faces=[f for f in bm.faces if len(f.verts) != 3])
bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
boundary_faces = {edge.link_faces[0] for edge in bm.edges if edge.is_boundary}
# A stray triangle can have one or two free edges attached to an otherwise closed surface.
stray_faces = [
    face for face in boundary_faces
    if len(face.edges) == 3 and face.calc_area() < 0.005
    and max(edge.calc_length() for edge in face.edges) < 0.5
    and tuple(sorted(len(edge.link_faces) for edge in face.edges)) in {(1, 1, 3), (1, 3, 3)}
]
if stray_faces:
    bmesh.ops.delete(bm, geom=stray_faces, context="FACES_ONLY")
short_nonmanifold_edges = [edge for edge in bm.edges if len(edge.link_faces) > 2 and edge.calc_length() < 0.075]
if short_nonmanifold_edges:
    bmesh.ops.collapse(bm, edges=short_nonmanifold_edges)
wire_edges = [edge for edge in bm.edges if edge.is_wire]
if wire_edges:
    bmesh.ops.delete(bm, geom=wire_edges, context="EDGES")
remaining = set(edge for edge in bm.edges if edge.is_boundary)
while remaining:
    one = remaining.pop()
    connected = [one]
    for edge in connected:
        for v in edge.verts:
            for neighbor in v.link_edges:
                if neighbor in remaining:
                    remaining.remove(neighbor)
                    connected.append(neighbor)
    if sum(e.calc_length() for e in connected) <= 12:
        area_by_color = defaultdict(float)
        for edge in connected:
            for f in edge.link_faces:
                area_by_color[f[label]] += edge.calc_length()
        for new_face in bmesh.ops.holes_fill(bm, edges=connected, sides=0)["faces"]:
            new_face[label] = max(area_by_color, key=area_by_color.get)
bmesh.ops.triangulate(bm, faces=[f for f in bm.faces if len(f.verts) != 3])
bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
bm.normal_update()
for face in bm.faces:
    face.tag = False
components = []
for face in bm.faces:
    if face.tag:
        continue
    face.tag = True
    component = [face]
    for item in component:
        for edge in item.edges:
            for neighbor in edge.link_faces:
                if not neighbor.tag:
                    neighbor.tag = True
                    component.append(neighbor)
    components.append((sum(f.calc_area() for f in component), component))
components.sort(key=lambda item:item[0], reverse=True)
total_area = sum(a for a,_ in components)
if total_area <= 0.0:
    raise RuntimeError("No printable surface")
discarded = [face for area, component in components[1:] if area / total_area < 0.001 for face in component]
if discarded:
    bmesh.ops.delete(bm, geom=discarded, context="FACES")
retained = [area for area,_ in components if area / total_area >= 0.001]
del components, component, discarded
bm.verts.index_update()
bm.verts.ensure_lookup_table()
color_area = defaultdict(float)
for f in bm.faces:
    color_area[f[label]] += f.calc_area()
total_area = sum(color_area.values())
open_edges = sum(not edge.is_manifold for edge in bm.edges)
if open_edges or len(retained) != 1:
    longest = max((edge.calc_length() for edge in bm.edges if not edge.is_manifold), default=0)
    raise RuntimeError(
        "网格未通过一体打印检查：%d 个连通部件，%d 条开口或非流形边（最长 %.3f mm）。请导入修复后的分色模型。"
        % (len(retained), open_edges, longest))
front_area, back_area = 0.0, 0.0
bed_vertices = set()
for face in bm.faces:
    if all(abs(v.co.z - cut_mm) < 0.001 for v in face.verts):
        area = face.calc_area()
        bed_vertices.update(face.verts)
        if face.calc_center_median().y < 0:
            front_area += area
        else:
            back_area += area
bed_area = front_area + back_area
if bed_area <= .05:
    raise RuntimeError("Model does not have a printable flat contact area")
bed_span = [max(v.co[axis] for v in bed_vertices) - min(v.co[axis] for v in bed_vertices) for axis in (0, 1)]
ordered_colors = sorted(color_area, key=lambda i: (-color_area[i],i))
locked = [hex_rgb(code) for code in request["locked_colors"]]
for color in locked:
    if color not in index_by_color or index_by_color[color] not in color_area:
        raise ValueError("Locked color is absent from the printable surface")
active = [index_by_color[c] for c in locked]
for i in ordered_colors:
    if len(active) >= request["max_colors"]:
        break
    if i not in active and color_area[i] / total_area * 100 >= request["min_percent"]:
        active.append(i)
if not active:
    active = [ordered_colors[0]]

def nearest_region(i):
    c = palette[i]
    return min(active, key=lambda j: sum((x-y)**2 for x,y in zip(c,palette[j])))
remap = {i:(i if i in active else nearest_region(i)) for i in color_area}
active.sort(key=lambda i:(-color_area[i],i))
slots = {i:k+1 for k,i in enumerate(active)}
hex_colors = ["#%02X%02X%02X" % palette[i] for i in active]
paint = ("", "4", "8", "0C", "1C", "2C")
reduced = defaultdict(float)
for i, area in color_area.items():
    reduced[remap[i]] += area

project = "P3C multicolor model"
app = "BambuStudio-02.09.02.62"
vertex_xml = (f'<vertex x="{v.co.x:.6f}" y="{v.co.y:.6f}" z="{max(0.0,v.co.z-cut_mm):.6f}"/>' for v in bm.verts)
triangle_xml = (
    '<triangle v1="%d" v2="%d" v3="%d" paint_color="%s"/>' % (*[v.index for v in f.verts],paint[slots[remap[f[label]]]])
    for f in bm.faces)
model_header = f'''<?xml version="1.0" encoding="UTF-8"?>
<model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02" xmlns:BambuStudio="http://schemas.bambulab.com/package/2021">
<metadata name="Application">{app}</metadata><metadata name="BambuStudio:3mfVersion">1</metadata><metadata name="Title">{project}</metadata>
<resources><object id="1" type="model" name="{project}"><mesh><vertices>'''
model_footer = f'''</triangles></mesh></object>
<object id="2" type="model" name="{project}"><components><component objectid="1" transform="1 0 0 0 1 0 0 0 1 0 0 0"/></components></object></resources>
<build><item objectid="2" transform="1 0 0 0 1 0 0 0 1 128 128 0" printable="1"/></build></model>'''

def write_mesh_elements(stream, elements):
    while chunk := list(islice(elements, 8192)):
        stream.write("\n".join(chunk).encode("utf-8"))

settings = json.loads(profile_file.read_text(encoding="utf-8-sig"))
def process_profile(name):
    preset = json.loads((profiles / "process" / (name + ".json")).read_text(encoding="utf-8-sig"))
    base = process_profile(preset["inherits"]) if preset.get("inherits") else {}
    return dict(base, **preset)

process_name = "0.20mm Standard @BBL P3C"
machine_name = "Bambu Lab P3C 0.4 nozzle"
pla_name = "Bambu PLA Basic @BBL P3C"
native_machine = json.loads((profiles / "machine" / (machine_name + ".json")).read_text(encoding="utf-8-sig"))
if settings.get("printer_settings_id") != machine_name or native_machine.get("default_print_profile") != process_name:
    raise RuntimeError("P3C 0.4 native machine or default process mismatch")
num = len(active)
native_count = len(settings["filament_colour"])
if settings.get("filament_settings_id") != [pla_name] * native_count or settings.get("filament_type") != ["PLA"] * native_count:
    raise RuntimeError("Trusted Bambu template must have PLA Basic on every color")
if num > native_count:
    raise RuntimeError("Requested palette exceeds the trusted PLA profile")
for key, value in list(settings.items()):
    if not isinstance(value, list):
        continue
    if len(value) == native_count and not key.startswith("extruder_"):
        settings[key] = value[:num]
    elif len(value) == 2 * native_count and key != "flush_volumes_vector":
        settings[key] = value[:2 * num]
# Bambu's variable-width filament fields record the vector size of each slot.
for key_with_sizes in settings["filament_dev_value_count"]:
    key, sizes = key_with_sizes.split(":", 1)
    counts = [int(value) for value in sizes.split(",")]
    if len(counts) != native_count or key not in settings:
        raise RuntimeError("Bambu PLA Basic 预设的逐料位字段与模板不匹配")
    settings[key] = settings[key][:sum(counts[:num])]
settings["filament_dev_value_count"] = [
    key + ":" + ",".join(sizes.split(",")[:num])
    for key, sizes in (entry.split(":", 1) for entry in settings["filament_dev_value_count"])
]
settings["inherits_group"] = settings["inherits_group"][:num + 2]
base_flush = settings.get("flush_volumes_matrix",[])
if len(base_flush) == native_count ** 2:
    settings["flush_volumes_matrix"] = [base_flush[native_count*i+j] for i in range(num) for j in range(num)]
if len(settings.get("flush_volumes_vector",[])) == native_count * 2:
    settings["flush_volumes_vector"] = settings["flush_volumes_vector"][:num*2]

for k,v in process_profile(process_name).items():
    if k in settings and k not in {"name","version","from","instantiation","inherits","include","setting_id","print_settings_id","type"}:
        settings[k] = v
if float(settings["layer_height"]) != 0.20:
    raise RuntimeError("Native process did not resolve to 0.20 mm standard")
settings.update({
    "print_settings_id": process_name,
    "filament_colour": hex_colors,
    "filament_multi_colour": hex_colors,
    "enable_support": "1",
    "support_type": "tree(auto)",
    "support_threshold_angle": "25",
    "support_on_build_plate_only": "0",
    "wipe_tower_x": "175",
    "wipe_tower_y": "82",
    "different_settings_to_system": [
        "enable_support;support_type;support_threshold_angle;support_on_build_plate_only"
    ] + [""] * (num + 1),
})
print("SETTINGS_REPORT="+json.dumps({
    "machine":settings["printer_settings_id"],
    "process":settings["print_settings_id"],
    "layer":settings["layer_height"],
    "filaments":settings["filament_settings_id"],
    "support":settings["support_type"],
    "threshold":settings["support_threshold_angle"]
},separators=(",",":")))
extruders = " ".join(["1"] * num)
volumes = " ".join(["0"] * num)
meta_xml = f'''<config>
<object id="2"><metadata key="name" value="{project}"/><metadata key="extruder" value="1"/><metadata face_count="{len(bm.faces)}"/>
<part id="1" subtype="normal_part"><metadata key="name" value="{project}"/><metadata key="extruder" value="1"/><mesh_stat face_count="{len(bm.faces)}" edges_fixed="0" degenerate_facets="0" facets_removed="0" facets_reversed="0" backwards_edges="0"/></part></object>
<plate><metadata key="plater_id" value="1"/><metadata key="plater_name" value=""/><metadata key="locked" value="false"/><metadata key="filament_map_mode" value="Auto For Flush"/><metadata key="filament_maps" value="{extruders}"/><metadata key="filament_volume_maps" value="{volumes}"/>
<model_instance><metadata key="object_id" value="2"/><metadata key="instance_id" value="0"/><metadata key="identify_id" value="1"/></model_instance></plate></config>'''
types = '''<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/><Default Extension="config" ContentType="application/octet-stream"/></Types>'''
rels = '''<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel-1" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'''
with ZipFile(output_file, "x", compression=ZIP_DEFLATED, compresslevel=5) as z:
    z.writestr("[Content_Types].xml",types)
    z.writestr("_rels/.rels",rels)
    with z.open("3D/3dmodel.model", "w") as stream:
        stream.write(model_header.encode("utf-8"))
        write_mesh_elements(stream, vertex_xml)
        stream.write(b"</vertices><triangles>")
        write_mesh_elements(stream, triangle_xml)
        stream.write(model_footer.encode("utf-8"))
    z.writestr("Metadata/project_settings.config",json.dumps(settings,separators=(",",":")))
    z.writestr("Metadata/model_settings.config",meta_xml)
original_colors = [
    {"hex":"#%02X%02X%02X" % palette[i], "percent":round(v*100/total_area, 5)}
    for i,v in sorted(color_area.items(),key=lambda entry:-entry[1])]
area_report = [{"slot":slots[i],"hex":c,"area_percent":round(reduced[i]*100/total_area,2)}
               for i,c in zip(active,hex_colors)]
summary = {
    "colors":area_report, "raw_colors":original_colors,
    "remap":[{"from":"#%02X%02X%02X" % palette[i],"to":"#%02X%02X%02X" % palette[j]} for i,j in remap.items()],
    "components":len(retained),"open_or_nonmanifold_edges":open_edges,
    "source_faces":source_faces,"prepared_faces":prepared_faces,
    "removed_stray_faces":len(stray_faces),
    "pose":{"mode":pose_mode,"pitch_deg":pitch,"roll_deg":roll},
    "bed_contact":{"span_mm":[round(span,2) for span in bed_span],
                   "front_mm2":round(front_area,2),"back_mm2":round(back_area,2)},
    "bed_area_mm2":round(bed_area,2),"faces":len(bm.faces), "cut_mm":cut_mm,
    "dimensions_mm":[round(max(v.co[k] for v in bm.verts)-min(v.co[k] for v in bm.verts),2) for k in range(3)]
}
render_views(bm,label,{i:slots[j] for i,j in remap.items()},job,cut_mm,hex_colors)
(job/"model.json").write_text(json.dumps(summary,ensure_ascii=False),encoding="utf-8")
print("PRINT_REPORT="+json.dumps(summary,separators=(",",":")))
