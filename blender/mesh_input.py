import json
import math
from collections import Counter
from posixpath import normpath, dirname, join
from xml.etree import ElementTree as ET
from zipfile import ZipFile

import bpy


def hex_rgb(value):
    value = value.removeprefix("#")
    if len(value) not in (6, 8):
        raise ValueError("Invalid model color")
    return tuple(int(value[i:i+2], 16) for i in (0, 2, 4))


def local(tag):
    return tag.split("}")[-1]


def children(element, name):
    return (x for x in element if local(x.tag) == name)


def child(element, name):
    return next(children(element, name), None)


def file_bytes(archive, path, limit):
    info = archive.getinfo(path)
    if info.file_size > limit:
        raise ValueError("3MF entry exceeds the safe processing limit")
    data = archive.read(info)
    if b"<!DOCTYPE" in data.upper() or b"<!ENTITY" in data.upper():
        raise ValueError("Unsupported XML declaration in 3MF")
    return data


def xml(archive, path):
    return ET.fromstring(file_bytes(archive, path, 250 * 1024 * 1024))


def transform(value):
    m = list(map(float, value.split()))
    if len(m) != 12 or not all(map(math.isfinite, m)):
        raise ValueError("Invalid 3MF component transform")
    return lambda p: tuple(sum(m[3*j+i]*p[j] for j in range(3))+m[9+i] for i in range(3))


def parts_from_3mf(path):
    # Settings are read only for the source swatches (paint indices). They are never
    # carried into the output project or used as printer or filament parameters.
    with ZipFile(path) as z:
        if any(n.endswith(".gcode") for n in z.namelist()):
            raise ValueError("Please supply an editable color 3MF, rather than a sliced file")
        config_name = "Metadata/project_settings.config"
        source_colors = json.loads(file_bytes(z, config_name, 4 * 1024 * 1024)).get("filament_colour", []) if config_name in z.namelist() else []
        part_config = {}
        if "Metadata/model_settings.config" in z.namelist():
            for entry in children(xml(z, "Metadata/model_settings.config"), "object"):
                for part in [entry, *children(entry, "part")]:
                    extruder = next((m.get("value") for m in children(part, "metadata") if m.get("key") == "extruder"), None)
                    if extruder is not None:
                        part_config[part.get("id")] = int(extruder)
        roots = {}
        resources = {}
        root_path = "3D/3dmodel.model"

        def document(name):
            if name not in roots:
                roots[name] = xml(z, name)
                rs = child(roots[name], "resources")
                if rs is None:
                    raise ValueError("3MF file has no model resources")
                resources[name] = {e.attrib["id"]: e for e in rs if "id" in e.attrib}
            return roots[name]

        def resolve(document_path, eid):
            document(document_path)
            return resources[document_path].get(eid) if eid else None

        def color_property(group, idx):
            entries = [e for e in group if local(e.tag) in ("color", "base")]
            return hex_rgb(entries[int(idx)].get("color") or entries[int(idx)].attrib["displaycolor"])

        def parse_faces(name, obj, mesh, inherited_slot):
            palette_cache = {}
            vertices = child(mesh, "vertices")
            triangles = child(mesh, "triangles")
            if vertices is None or triangles is None:
                raise ValueError("3MF mesh is missing vertices or triangles")
            points = [tuple(float(v.attrib[k]) for k in "xyz") for v in children(vertices, "vertex")]
            faces = []
            slot = part_config.get(obj.get("id"), inherited_slot)
            paint_codes = {"4": 1, "8": 2, **{str(i)+"C": i+3 for i in range(10)}}
            for tri in children(triangles, "triangle"):
                a = tri.attrib
                pid = a.get("pid", obj.get("pid"))
                key = (pid, a.get("p1", obj.get("pindex")), a.get("p2"), a.get("p3"))
                if pid:
                    group = resolve(name, pid)
                    if group is None and name != root_path:
                        group = resolve(root_path, pid)
                    if group is None or local(group.tag) not in {"colorgroup", "basematerials"} or key[1] is None:
                        raise ValueError("3MF color properties need explicit solid color groups")
                    if key not in palette_cache:
                        indices = [key[1], key[2] or key[1], key[3] or key[1]]
                        swatches = [color_property(group, idx) for idx in indices]
                        palette_cache[key] = Counter(swatches).most_common(1)[0][0]
                    rgb = palette_cache[key]
                else:
                    paint = a.get("paint_color", "").upper()
                    if paint and paint not in paint_codes:
                        raise ValueError("Unsupported subdivided paint without standard 3MF face colors")
                    painted = paint_codes.get(paint, slot)
                    if painted is None or not 1 <= painted <= len(source_colors):
                        raise ValueError("3MF has no readable colors for this mesh")
                    rgb = hex_rgb(source_colors[painted-1])
                faces.append((tuple(int(a[k]) for k in ("v1","v2","v3")), rgb))
            return points, faces

        def visit(name, oid, moves, stack, inherited_slot=None):
            if (name, oid) in stack or len(stack) > 24:
                raise ValueError("Invalid nested 3MF component")
            obj = resolve(name, oid)
            if obj is None or local(obj.tag) != "object":
                raise ValueError("Missing 3MF component object")
            slot = part_config.get(oid, inherited_slot)
            mesh = child(obj, "mesh")
            if mesh is not None:
                points, faces = parse_faces(name, obj, mesh, slot)
                for move in reversed(moves):
                    points = list(map(move, points))
                yield points, faces
            components = child(obj, "components")
            if components is not None:
                for c in children(components, "component"):
                    rel = next((v for k,v in c.attrib.items() if local(k) == "path"), None)
                    path = normpath(rel.lstrip("/") if rel.startswith("/") else join(dirname(name),rel)) if rel else name
                    if not path.startswith("3D/") or path not in z.namelist():
                        raise ValueError("Unsupported external 3MF component")
                    step = [transform(c.attrib["transform"])] if c.get("transform") else []
                    yield from visit(path, c.attrib["objectid"], [*moves, *step], [*stack, (name, oid)], slot)

        build = child(document(root_path), "build")
        if build is None:
            raise ValueError("3MF build section is missing")
        items = [e for e in children(build, "item") if e.get("printable") != "0"]
        if len(items) != 1:
            raise ValueError("V1 requires one printable object per input")
        item = items[0]
        path = next((v.lstrip("/") for k,v in item.attrib.items() if local(k) == "path"), root_path)
        if path not in z.namelist() or not path.startswith("3D/"):
            raise ValueError("Unsupported 3MF build reference")
        moves = [transform(item.attrib["transform"])] if item.get("transform") else []
        return list(visit(path, item.attrib["objectid"], moves, []))


def parts_from_glb(source, max_faces):
    bpy.ops.import_scene.gltf(filepath=str(source))
    objects = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    for obj in objects:
        obj.data.calc_loop_triangles()
    face_count = sum(len(obj.data.loop_triangles) for obj in objects)
    if face_count > max_faces:
        if face_count > 6_000_000:
            raise ValueError("分色 GLB 超过当前的 600 万面处理上限。")
        from dense_glb import read_colored_mesh
        return None, read_colored_mesh(objects), face_count
    parts = []
    for obj in objects:
        mesh = obj.data
        color = next(iter(mesh.color_attributes), None)
        if color is None or color.domain not in {"POINT", "CORNER"}:
            raise ValueError("GLB needs Hi3D multicolor vertex colors")
        faces = []
        for tri in mesh.loop_triangles:
            indices = tri.vertices if color.domain == "POINT" else tri.loops
            swatches = [color.data[i].color_srgb for i in indices]
            rgb = tuple(round(sum(s[k] for s in swatches) * 85) for k in range(3))
            faces.append((tuple(tri.vertices), rgb))
        parts.append(([tuple(obj.matrix_world @ v.co) for v in mesh.vertices], faces))
    return parts, None, face_count
