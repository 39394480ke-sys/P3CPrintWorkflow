import bpy
import numpy as np
from mathutils import Matrix, Vector


def render_views(bm, labels, palette, folder, cut_mm, colors):
    mesh = bpy.data.meshes.new("PrintPreview")
    model = bpy.data.objects.new("PrintPreview", mesh)
    # Imported objects are still in the scene. Hide them from the preview.
    for obj in bpy.context.scene.objects:
        obj.hide_render = True
    bpy.context.collection.objects.link(model)
    for i, color in enumerate(colors):
        material = bpy.data.materials.new("Color%d" % i)
        rgba = [int(color[j:j+2],16)/255 for j in (1,3,5)]
        rgba = [x/12.92 if x <= 0.04045 else ((x+.055)/1.055)**2.4 for x in rgba]
        material.diffuse_color = [*rgba,1]
        mesh.materials.append(material)
    for face in bm.faces:
        face.material_index = palette[face[labels]] - 1
    bm.to_mesh(mesh)
    mesh.transform(Matrix.Translation((0, 0, -cut_mm)))
    positions = np.empty((len(mesh.vertices), 3), dtype=np.float32)
    mesh.vertices.foreach_get("co", positions.ravel())
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_WORKBENCH"
    scene.render.resolution_x = 440
    scene.render.resolution_y = 440
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    # Transparent background lets the workbench viewport supply its own dark backdrop.
    scene.render.film_transparent = True
    scene.view_settings.view_transform = "Standard"
    scene.display.shading.light = "STUDIO"
    scene.display.shading.color_type = "MATERIAL"
    scene.display.shading.show_shadows = False
    scene.display.shading.show_cavity = True
    scene.display.shading.background_type = "WORLD"
    scene.world = scene.world or bpy.data.worlds.new('PreviewWorld')
    scene.world.color = (.11,.13,.16)
    camera_data = bpy.data.cameras.new("PreviewCamera")
    camera = bpy.data.objects.new("PreviewCamera", camera_data)
    bpy.context.collection.objects.link(camera)
    scene.camera = camera
    bounds = np.ptp(positions, axis=0)
    target = Vector((0,0,bounds[2]/2))
    camera_data.type = "ORTHO"
    camera_data.ortho_scale = max(bounds)*1.35
    camera_data.clip_end = 4000
    for name, view in {"front":(-.18,-1,.20),"side":(1,0,.18),"back":(.15,1,.2),"bottom":(0,-.001,-1)}.items():
        if name == "bottom":
            contact = bpy.data.materials.new("BedContact")
            contact.diffuse_color = (.11, .8, .19, 1)
            mesh.materials.append(contact)
            material_ids = np.empty(len(mesh.polygons), dtype=np.int32)
            vertex_ids = np.empty((len(mesh.polygons), 3), dtype=np.int32)
            mesh.polygons.foreach_get("material_index", material_ids)
            mesh.loops.foreach_get("vertex_index", vertex_ids.ravel())
            material_ids[np.all(np.abs(positions[vertex_ids, 2]) < .001, axis=1)] = len(colors)
            mesh.polygons.foreach_set("material_index", material_ids)
        camera.location = target + Vector(view).normalized() * (max(bounds)*3)
        camera.rotation_euler = (target-camera.location).to_track_quat("-Z","Y").to_euler()
        scene.render.filepath = str(folder / (name+".png"))
        bpy.ops.render.render(write_still=True)
