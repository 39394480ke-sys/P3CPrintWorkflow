import bpy
import numpy as np


def read_colored_mesh(objects):
    """Read dense GLB geometry and face colors without expanding it into Python lists."""
    point_sets, triangle_sets, color_sets = [], [], []
    offset = 0
    for obj in objects:
        mesh = obj.data
        attr = next(iter(mesh.color_attributes), None)
        if attr is None or attr.domain not in {"POINT", "CORNER"}:
            raise ValueError("GLB needs Hi3D multicolor vertex colors")
        points = np.empty((len(mesh.vertices), 3), dtype=np.float32)
        mesh.vertices.foreach_get("co", points.ravel())
        world = np.asarray(obj.matrix_world, dtype=np.float32)
        points = points @ world[:3, :3].T + world[:3, 3]
        triangles = np.empty((len(mesh.loop_triangles), 3), dtype=np.int32)
        mesh.loop_triangles.foreach_get("vertices", triangles.ravel())
        if attr.domain == "CORNER":
            indices = np.empty_like(triangles)
            mesh.loop_triangles.foreach_get("loops", indices.ravel())
        else:
            indices = triangles
        rgba = np.empty((len(attr.data), 4), dtype=np.float32)
        attr.data.foreach_get("color_srgb", rgba.ravel())
        colors = np.rint(rgba[indices, :3].mean(axis=1) * 255).astype(np.int32)
        color_sets.append(colors[:, 0] * 65536 + colors[:, 1] * 256 + colors[:, 2])
        point_sets.append(points)
        triangle_sets.append(triangles + offset)
        offset += len(points)

    points = np.concatenate(point_sets)
    triangles = np.concatenate(triangle_sets)
    color_codes = np.concatenate(color_sets)
    del point_sets, triangle_sets, color_sets
    if not np.isfinite(points).all() or not np.ptp(points[:, 2]):
        raise ValueError("Invalid mesh coordinates")

    # Hi3D duplicates positions along color-patch edges. Join identical
    # positions so the surface is connected across those edges.
    points, mapping = np.unique(points, axis=0, return_inverse=True)
    triangles = mapping[triangles].astype(np.int32)
    del mapping
    keep = ((triangles[:, 0] != triangles[:, 1]) & (triangles[:, 1] != triangles[:, 2])
            & (triangles[:, 0] != triangles[:, 2]))
    triangles = triangles[keep]
    colors, material_ids = np.unique(color_codes[keep], return_inverse=True)
    del color_codes, keep
    palette = [(int(c) >> 16, (int(c) >> 8) & 255, int(c) & 255) for c in colors]
    for obj in objects:
        mesh = obj.data
        bpy.data.objects.remove(obj, do_unlink=True)
        if mesh.users == 0:
            bpy.data.meshes.remove(mesh)
    return points, triangles, material_ids.astype(np.int32), palette


def as_mesh(points, triangles, material_ids):
    merged = bpy.data.meshes.new("DensePrintMesh")
    merged.vertices.add(len(points))
    merged.loops.add(triangles.size)
    merged.polygons.add(len(triangles))
    merged.vertices.foreach_set("co", points.astype(np.float32, copy=False).ravel())
    merged.polygons.foreach_set("loop_start", np.arange(0, triangles.size, 3, dtype=np.int32))
    merged.polygons.foreach_set("vertices", triangles.ravel())
    merged.attributes.new("palette", "INT", "FACE").data.foreach_set("value", material_ids)
    merged.update(calc_edges=True)
    merged.validate(clean_customdata=False)
    return merged
