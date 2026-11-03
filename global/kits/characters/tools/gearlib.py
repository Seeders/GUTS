"""gearlib - helpers for modelling your own low-poly gear onto the Synty modular rig, in Blender, by script.

A game's gear script (Blender, headless) imports this, loads the pack's body, builds meshes with bmesh, colours them
from the pack's atlas swatches (so they share the characters' one material and flat look), weights them (rigid to a
bone, or copied from the nearest body surface so cloth and mail bend with the body) and saves them as parts:

    import sys; sys.path.insert(0, '<guts>/global/kits/characters/tools'); import gearlib as G
    body = G.load_body(cfg, 'Male')                       # the kit armature + bare body parts (unrenamed Synty bones)
    m = G.mesh_from_bmesh('Cus_HelmMontefortino_Male_01', bm)
    G.paint(m, {'bronze': (0.69, 0.53, 0.3)})             # each face's 'mat' layer -> nearest atlas swatch UV
    G.rigid(m, body, 'Head')  /  G.skin(m, body)          # weights
    G.save_parts([m, ...], 'art/parts/roman_Male.blend')  # build_characters.py loads configs customParts folders

Parts are named Cus_<Name>_<Sex>_NN (items name the _Male_ one; a female body takes _Female_). Make each part for
every sex by measuring that sex's body (G.landmarks) rather than scaling one.
"""
import bpy, bmesh, math, os
from mathutils import Vector, kdtree

BARE = ['Chr_Head_{S}_00', 'Chr_Torso_{S}_00', 'Chr_ArmUpperLeft_{S}_00', 'Chr_ArmUpperRight_{S}_00', 'Chr_ArmLowerLeft_{S}_00',
        'Chr_ArmLowerRight_{S}_00', 'Chr_HandLeft_{S}_00', 'Chr_HandRight_{S}_00', 'Chr_Hips_{S}_00', 'Chr_LegLeft_{S}_00', 'Chr_LegRight_{S}_00']


class Body:
    def __init__(self, arm, parts, sex, atlas):
        self.arm, self.parts, self.sex, self.atlas = arm, parts, sex, atlas

    def part(self, name):
        return self.parts.get(name.replace('{S}', self.sex))

    def bone(self, name):
        """A bone's head in world space."""
        return self.arm.matrix_world @ self.arm.data.bones[name].head_local

    def bone_tail(self, name):
        return self.arm.matrix_world @ self.arm.data.bones[name].tail_local


def load_body(cfg, sex):
    """Reset Blender, import the pack, keep only this sex's bare body parts (for reference and weights)."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.ops.import_scene.fbx(filepath=cfg['_fbx'])
    arm = next(o for o in bpy.data.objects if o.type == 'ARMATURE')
    keep = {n.replace('{S}', sex) for n in BARE}
    for o in list(bpy.data.objects):
        if o.type == 'MESH' and o.name not in keep:
            bpy.data.objects.remove(o, do_unlink=True)
    parts = {o.name: o for o in bpy.data.objects if o.type == 'MESH'}
    atlas = bpy.data.images.load(os.path.join(cfg['_textures'], cfg.get('texture', 'PolygonFantasyHero_Texture_01.png')), check_existing=True)
    return Body(arm, parts, sex, atlas)


def world_verts(obj):
    return [obj.matrix_world @ v.co for v in obj.data.vertices]


def bbox(points):
    lo = Vector((min(p.x for p in points), min(p.y for p in points), min(p.z for p in points)))
    hi = Vector((max(p.x for p in points), max(p.y for p in points), max(p.z for p in points)))
    return lo, hi


def landmarks(body):
    """Measures of this body (world metres; Z up, the body faces -Y)."""
    head = world_verts(body.part('Chr_Head_{S}_00'))
    hlo, hi = bbox(head)
    L = {
        'head_lo': hlo, 'head_hi': hi,
        'eyes': body.bone('Eyes') if 'Eyes' in body.arm.data.bones else body.bone('Head') + Vector((0, 0, 0.08)),
        'head': body.bone('Head'), 'neck': body.bone('Neck'), 'crown': body.bone('Head_Attachment') if 'Head_Attachment' in body.arm.data.bones else Vector((0, 0, hi.z)),
        'chest': body.bone('Spine_03'), 'spine': body.bone('Spine_01'), 'hips': body.bone('Hips'),
        'shoulder_l': body.bone('Shoulder_L'), 'shoulder_r': body.bone('Shoulder_R'),
        'knee_l': body.bone('LowerLeg_L'), 'knee_r': body.bone('LowerLeg_R'),
        'ankle_l': body.bone('Ankle_L'), 'ankle_r': body.bone('Ankle_R'),
        'thigh_l': body.bone('UpperLeg_L'), 'thigh_r': body.bone('UpperLeg_R'),
    }
    # the skull: the head part above the neck joint (the head mesh carries the neck)
    skull = [p for p in head if p.z > L['head'].z + 0.02]
    slo, shi = bbox(skull)
    L['skull_lo'], L['skull_hi'] = slo, shi
    L['skull_c'] = (slo + shi) / 2
    return L


# ==================== COLOUR ====================

def swatches(img, step=4):
    """Flat colour cells of the atlas: [(rgb, uv)] where a pixel and its neighbours agree (Blender rows are bottom-up)."""
    if getattr(img, '_sw', None):
        return img._sw
    w, h = img.size
    px = img.pixels[:]
    out = {}
    def at(x, y):
        k = (y * w + x) * 4
        return (px[k], px[k + 1], px[k + 2])
    for y in range(2, h - 2, step):
        for x in range(2, w - 2, step):
            c = at(x, y)
            if all(max(abs(a - b) for a, b in zip(c, at(x + dx, y + dy))) < 0.01 for dx, dy in ((2, 0), (-2, 0), (0, 2), (0, -2))):
                key = tuple(round(v * 64) for v in c)
                out.setdefault(key, (c, ((x + 0.5) / w, (y + 0.5) / h)))
    return list(out.values())


SWATCH_CACHE = {}

def uv_for(img, rgb):
    """The UV of the atlas swatch nearest an sRGB colour (0..1)."""
    key = (img.name, tuple(round(v, 3) for v in rgb))
    if key not in SWATCH_CACHE:
        sw = SWATCH_CACHE.setdefault(('sw', img.name), None) or swatches(img)
        SWATCH_CACHE[('sw', img.name)] = sw
        # compare in a perceptual-ish space: weight green, then red
        def d(c):
            return 2 * (c[0] - rgb[0]) ** 2 + 4 * (c[1] - rgb[1]) ** 2 + 3 * (c[2] - rgb[2]) ** 2
        SWATCH_CACHE[key] = min(sw, key=lambda s: d(s[0]))[1]
    return SWATCH_CACHE[key]


def paint(obj, palette, default=None):
    """Give every face the UV of its colour: faces carry an int layer 'mat' indexing list(palette) (see Builder)."""
    me = obj.data
    if not me.uv_layers:
        me.uv_layers.new(name='UVMap')
    uv = me.uv_layers.active.data
    names = list(palette)
    layer = me.attributes.get('mat')
    for poly in me.polygons:
        i = layer.data[poly.index].value if layer else 0
        rgb = palette[names[min(i, len(names) - 1)]] if names else default
        u = uv_for(BODY_ATLAS[0], rgb)
        for li in poly.loop_indices:
            uv[li].uv = u


BODY_ATLAS = [None]


class Builder:
    """A bmesh with a per-face colour index ('mat'), and low-poly primitives placed in world space."""

    def __init__(self, palette):
        self.bm = bmesh.new()
        self.mat = self.bm.faces.layers.int.new('mat')
        self.palette = list(palette)

    def col(self, name):
        return self.palette.index(name)

    def face(self, verts, colour):
        f = self.bm.faces.new([self.bm.verts.new(v) if isinstance(v, Vector) else v for v in verts])
        f[self.mat] = self.col(colour)
        return f

    def ring(self, centre, rx, ry, n, z_off=0.0, phase=0.0):
        return [self.bm.verts.new(centre + Vector((math.cos(phase + 2 * math.pi * i / n) * rx, math.sin(phase + 2 * math.pi * i / n) * ry, z_off))) for i in range(n)]

    def bridge(self, a, b, colour, closed=True):
        n = len(a)
        for i in range(n if closed else n - 1):
            j = (i + 1) % n
            f = self.bm.faces.new([a[i], a[j], b[j], b[i]])
            f[self.mat] = self.col(colour)

    def cap(self, ring, colour, centre=None):
        if centre is None:
            f = self.bm.faces.new(ring)
            f[self.mat] = self.col(colour)
            return
        c = self.bm.verts.new(centre)
        n = len(ring)
        for i in range(n):
            f = self.bm.faces.new([ring[i], ring[(i + 1) % n], c])
            f[self.mat] = self.col(colour)

    def box(self, centre, size, colour, rot=None):
        sx, sy, sz = size[0] / 2, size[1] / 2, size[2] / 2
        pts = [Vector((x, y, z)) for z in (-sz, sz) for y in (-sy, sy) for x in (-sx, sx)]
        if rot:
            pts = [rot @ p for p in pts]
        v = [self.bm.verts.new(centre + p) for p in pts]
        for q in ((0, 1, 3, 2), (4, 6, 7, 5), (0, 4, 5, 1), (2, 3, 7, 6), (0, 2, 6, 4), (1, 5, 7, 3)):
            f = self.bm.faces.new([v[i] for i in q])
            f[self.mat] = self.col(colour)

    def mesh(self, name):
        bmesh.ops.recalc_face_normals(self.bm, faces=self.bm.faces)
        me = bpy.data.meshes.new(name)
        self.bm.to_mesh(me)                              # the bmesh face layer 'mat' becomes a face attribute
        self.bm.free()
        obj = bpy.data.objects.new(name, me)
        bpy.context.scene.collection.objects.link(obj)
        return obj


def finish(obj, palette):
    """Colour a Builder mesh's faces from the atlas."""
    paint(obj, palette)
    for p in obj.data.polygons:
        p.use_smooth = False


# ==================== WEIGHTS ====================

def rigid(obj, body, bone):
    for g in list(obj.vertex_groups):
        obj.vertex_groups.remove(g)
    g = obj.vertex_groups.new(name=bone)
    g.add(list(range(len(obj.data.vertices))), 1.0, 'REPLACE')
    bind(obj, body)


def skin(obj, body, refs=None, k=4, only=None):
    """Each vertex takes the weights of the nearest body vertices (inverse-distance blend of k). refs: body part names
    to copy from (default: every bare part). only: restrict to these bones (others dropped, the rest renormalised)."""
    refs = [body.part(r) for r in refs] if refs else list(body.parts.values())
    pts, wts = [], []
    for r in refs:
        names = {g.index: g.name for g in r.vertex_groups}
        W = r.matrix_world
        for v in r.data.vertices:
            pts.append(W @ v.co)
            wts.append({names[g.group]: g.weight for g in v.groups if g.weight > 0.001})
    tree = kdtree.KDTree(len(pts))
    for i, p in enumerate(pts):
        tree.insert(p, i)
    tree.balance()
    for g in list(obj.vertex_groups):
        obj.vertex_groups.remove(g)
    groups = {}
    W = obj.matrix_world
    for v in obj.data.vertices:
        acc = {}
        near = tree.find_n(W @ v.co, k)
        tot = 0.0
        for (co, i, d) in near:
            s = 1.0 / max(d, 1e-4) ** 2
            tot += s
            for b, w in wts[i].items():
                if only and b not in only:
                    continue
                acc[b] = acc.get(b, 0) + w * s
        n = sum(acc.values()) or 1
        for b, w in acc.items():
            if b not in groups:
                groups[b] = obj.vertex_groups.new(name=b)
            groups[b].add([v.index], w / n, 'REPLACE')
    bind(obj, body)


def bind(obj, body):
    obj.parent = body.arm
    obj.matrix_parent_inverse = body.arm.matrix_world.inverted()
    mod = next((m for m in obj.modifiers if m.type == 'ARMATURE'), None) or obj.modifiers.new('Armature', 'ARMATURE')
    mod.object = body.arm


# ==================== FROM THE BODY ====================

def shell(body, part, name, push, colour_fn, keep=None):
    """A copy of a bare body part pushed out along its normals (a garment that follows the body exactly, weights
    and all). colour_fn(face_centre_world, normal) -> palette index or None (keep the face's own UV: skin stays skin).
    keep(face_centre) -> False drops the face (cut a sleeve short)."""
    src = body.part(part)
    obj = src.copy()
    obj.data = src.data.copy()
    obj.name = name
    obj.data.name = name
    bpy.context.scene.collection.objects.link(obj)
    me = obj.data
    W = obj.matrix_world
    bm = bmesh.new()
    bm.from_mesh(me)
    bm.normal_update()
    for v in bm.verts:
        v.co = v.co + v.normal * (push / max(W.to_scale().x, 1e-6))
    if keep:
        drop = [f for f in bm.faces if not keep(W @ f.calc_center_median())]
        bmesh.ops.delete(bm, geom=drop, context='FACES')
    bm.to_mesh(me)
    bm.free()
    obj['shell_colour'] = 1
    return obj


def shell_paint(obj, palette, colour_fn):
    me = obj.data
    uv = me.uv_layers.active.data
    names = list(palette)
    W = obj.matrix_world
    for p in me.polygons:
        i = colour_fn(W @ p.center, (W.to_3x3() @ p.normal).normalized())
        if i is None:
            continue
        u = uv_for(BODY_ATLAS[0], palette[names[i]] if isinstance(i, int) else palette[i])
        for li in p.loop_indices:
            uv[li].uv = u


# ==================== SAVE ====================

def save_parts(objs, path):
    """Write these parts (and nothing else) to a .blend the build tool loads."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    for o in objs:
        o.data.materials.clear()
    bpy.data.libraries.write(path, set(objs) | {o.data for o in objs}, fake_user=True)
    print('[gear] saved', len(objs), 'parts ->', path, flush=True)


def save_held(obj, path):
    """A held item (unskinned, grip at the origin, business end +Z, face -Y) as a GLB."""
    os.makedirs(os.path.dirname(path), exist_ok=True)
    obj.data.materials.clear()
    obj.data.materials.append(bpy.data.materials.get('atlas') or bpy.data.materials.new('atlas'))
    bpy.ops.object.select_all(action='DESELECT')
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.export_scene.gltf(filepath=path, export_format='GLB', use_selection=True, export_yup=True,
                              export_materials='PLACEHOLDER', export_image_format='NONE', export_animations=False)
    print('[gear] held ->', path, flush=True)
