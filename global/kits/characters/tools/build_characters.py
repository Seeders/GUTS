"""GUTS characters kit: Synty modular characters -> rigged, animated, equippable GLBs.

Run from a game folder (Blender 4.x, headless):

    blender -b -P <guts>/global/kits/characters/tools/build_characters.py -- [--bodies human_m,human_f] [--no-clips] [--no-items] [--items-only]

Reads collections/settings/configs/characters.json (see the kit README) and writes

    resources/characters/<body>.glb          every part the body can wear, one skinned mesh each, on one armature
    resources/characters/<body>_clips.glb    the armature with every clip as its own animation (named as in config)
    resources/characters/<item>.glb          held items (weapons, shields), grip at the origin, business end up (+Y)
    resources/characters/textures/*.png      the pack's colour atlases (parts and items carry UVs, no images)
    collections/data/characterItems/*.json   a starter catalog: one item per worn part set and per held item
                                             (existing files are left alone, so hand edits stay)
    resources/characters/catalog.json        what was built: parts per body, clips, items

Nothing from the pack is shipped with GUTS: the pack folders come from the game's config.

Bodies keep the pack's own proportions (no restyling) scaled to config `height` (world units).
Bones take Mixamo names (mixamorig:Hips, mixamorig:RightHand, mixamorig:RightHandIndex1, ...).

Clips are Kevin Iglesias "Human Animations" FBX (rig B-hips, B-upperArm.L, ...), retargeted straight onto the
Synty armature: both rigs are T-posed, so each bone takes its source bone's rotation *change from rest*, measured in
a frame both rigs share (up: hips to head, forward: heel to toe). Fingers are retargeted too (Kevin's middle finger
drives Synty's three-finger mitten), so hands close on what they hold. The hips' travel scales by hip height.
"""
import bpy, json, math, os, re, sys, glob, shutil
from mathutils import Matrix, Quaternion, Vector

ARGS = sys.argv[sys.argv.index('--') + 1:] if '--' in sys.argv else []
def arg(name, default=None):
    return ARGS[ARGS.index(name) + 1] if name in ARGS else default

ROOT = os.path.abspath(arg('--project', os.getcwd()))
CONFIG = os.path.join(ROOT, 'collections', 'settings', 'configs', 'characters.json')
OUT = os.path.join(ROOT, 'resources', 'characters')
ITEMS = os.path.join(ROOT, 'collections', 'data', 'characterItems')

# Synty bone -> Mixamo bone (no prefix). Fingers: Synty has a thumb, an index finger and a three-finger mitten
# ("Finger"); the mitten takes Mixamo's pinky name, so a hand's knuckle line runs index -> pinky (HoldFrame).
SYNTY_TO_MIXAMO = {
    'Hips': 'Hips', 'Spine_01': 'Spine', 'Spine_02': 'Spine1', 'Spine_03': 'Spine2', 'Neck': 'Neck', 'Head': 'Head',
    'Clavicle_L': 'LeftShoulder', 'Shoulder_L': 'LeftArm', 'Elbow_L': 'LeftForeArm', 'Hand_L': 'LeftHand',
    'Clavicle_R': 'RightShoulder', 'Shoulder_R': 'RightArm', 'Elbow_R': 'RightForeArm', 'Hand_R': 'RightHand',
    'UpperLeg_L': 'LeftUpLeg', 'LowerLeg_L': 'LeftLeg', 'Ankle_L': 'LeftFoot', 'Ball_L': 'LeftToeBase', 'Toes_L': 'LeftToe_End',
    'UpperLeg_R': 'RightUpLeg', 'LowerLeg_R': 'RightLeg', 'Ankle_R': 'RightFoot', 'Ball_R': 'RightToeBase', 'Toes_R': 'RightToe_End',
}
for side, suffix in (('Left', ''), ('Right', '.001')):
    for n in (1, 2, 3):
        SYNTY_TO_MIXAMO[f'Thumb_0{n}{suffix}'] = f'{side}HandThumb{n}'
    for n in (1, 2, 3, 4):
        SYNTY_TO_MIXAMO[f'IndexFinger_0{n}{suffix}'] = f'{side}HandIndex{n}'
        SYNTY_TO_MIXAMO[f'Finger_0{n}{suffix}'] = f'{side}HandPinky{n}'

# Mixamo bone (as renamed above) <- Kevin's bone. Spine1 has no source: it rides Spine.
KEVIN = {
    'Hips': 'B-hips', 'Spine': 'B-spine', 'Spine2': 'B-chest', 'Neck': 'B-neck', 'Head': 'B-head',
    'LeftUpLeg': 'B-thigh.L', 'LeftLeg': 'B-shin.L', 'LeftFoot': 'B-foot.L', 'LeftToeBase': 'B-toe.L',
    'RightUpLeg': 'B-thigh.R', 'RightLeg': 'B-shin.R', 'RightFoot': 'B-foot.R', 'RightToeBase': 'B-toe.R',
}
for side, s in (('Left', 'L'), ('Right', 'R')):
    KEVIN.update({f'{side}Shoulder': f'B-shoulder.{s}', f'{side}Arm': f'B-upperArm.{s}', f'{side}ForeArm': f'B-forearm.{s}', f'{side}Hand': f'B-hand.{s}'})
    for n in (1, 2, 3):
        KEVIN[f'{side}HandThumb{n}'] = f'B-thumb0{n}.{s}'
        KEVIN[f'{side}HandIndex{n}'] = f'B-indexFinger0{n}.{s}'
        KEVIN[f'{side}HandPinky{n}'] = f'B-middleFinger0{n}.{s}'

FPS = 30


def log(*a):
    print('[characters]', *a, flush=True)


# ==================== CONFIG ====================

def load_config():
    if not os.path.exists(CONFIG):
        raise SystemExit(f'no config: {CONFIG}')
    cfg = json.load(open(CONFIG))
    src = cfg.get('sources', {})
    synty = src.get('synty')
    if not synty or not os.path.isdir(synty):
        raise SystemExit(f'sources.synty is not a folder: {synty}')
    cfg['_fbx'] = src.get('fbx') or os.path.join(synty, 'Models', 'FixedScale', 'ModularCharacters.fbx')
    cfg['_textures'] = src.get('textures') or os.path.join(synty, 'Textures', 'Textures')
    cfg['_weapons'] = src.get('weapons') or os.path.join(synty, 'Models', 'Weapons')
    cfg['_kevin'] = src.get('kevin')
    return cfg


def kevin_file(cfg, body, name):
    """A clip's FBX: config clips map a name to a file stem, '{K}' -> the body's Kevin prefix (HumanM / HumanF)."""
    stem = name.replace('{K}', body.get('kevin', 'HumanM'))
    if not hasattr(kevin_file, 'index'):
        kevin_file.index = {}
        for p in glob.glob(os.path.join(cfg['_kevin'], '**', '*.fbx'), recursive=True):
            if os.sep + 'RootMotion' + os.sep in p or '/RootMotion/' in p.replace('\\', '/'):
                continue                                   # in-place clips only
            kevin_file.index.setdefault(os.path.splitext(os.path.basename(p))[0], p)
    return kevin_file.index.get(stem)


# ==================== BODY ====================

def reset():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def import_fbx(path):
    before = set(bpy.data.objects)
    bpy.ops.import_scene.fbx(filepath=path)
    return [o for o in bpy.data.objects if o not in before]


def wanted_part(name, sex, cfg):
    other = 'Female' if sex == 'Male' else 'Male'
    if f'_{other}_' in name or name.endswith(f'_{other}'):
        return False
    for pat in cfg.get('excludeParts', []):
        if re.search(pat, name):
            return False
    return True


def load_custom(cfg, arm, sex):
    """Your own parts (config customParts: folders of .blend files, from a gear script using gearlib.py): every mesh
    object named for this sex (or for none) joins the body on its armature, weights and all."""
    other = 'Female' if sex == 'Male' else 'Male'
    n = 0
    for folder in cfg.get('customParts', []):
        for path in sorted(glob.glob(os.path.join(ROOT, folder, '*.blend'))):
            with bpy.data.libraries.load(path) as (src, dst):
                dst.objects = [o for o in src.objects if o.startswith('Cus_') and f'_{other}_' not in o]
            for o in dst.objects:
                if o is None or o.type != 'MESH':
                    continue
                bpy.context.scene.collection.objects.link(o)
                pinv = o.matrix_parent_inverse.copy()      # made against an identical armature: keep its placing
                o.parent = arm
                o.matrix_parent_inverse = pinv
                mod = next((m for m in o.modifiers if m.type == 'ARMATURE'), None) or o.modifiers.new('Armature', 'ARMATURE')
                mod.object = arm
                n += 1
    if n:
        log('  custom parts', n)


def measure_height(arm, sex):
    probe = [bpy.data.objects[n] for n in (f'Chr_Head_{sex}_00', f'Chr_LegLeft_{sex}_00') if n in bpy.data.objects]
    zs = [(o.matrix_world @ Vector(c)).z for o in probe for c in o.bound_box]
    return max(zs) - min(zs)


def rename_bones(arm):
    for syn, mix in SYNTY_TO_MIXAMO.items():
        if syn in arm.data.bones:
            arm.data.bones[syn].name = f'mixamorig:{mix}'


def frame_of(heads):
    """A rig's shared frame: rows right, up (hips -> head), forward (heel -> toe), as a rotation matrix."""
    up = (heads['Head'] - heads['Hips']).normalized()
    fwd = heads['ToeL'] - heads['FootL']
    fwd = (fwd - up * fwd.dot(up)).normalized()
    return Matrix((up.cross(fwd), up, fwd))


def chain(arm):
    out = []
    def walk(b):
        out.append(b)
        for c in b.children:
            walk(c)
    for b in arm.data.bones:
        if b.parent is None:
            walk(b)
    return out


# ==================== CLIPS ====================

def sample_kevin(path):
    """Per frame, each Kevin bone's world rotation change from rest (in the rig's shared frame) and the hips' travel
    (shared frame, as a share of the rig's hip height). Returns (frames, duration)."""
    objs = import_fbx(path)
    ka = next(o for o in objs if o.type == 'ARMATURE')
    act = ka.animation_data.action
    W = ka.matrix_world
    rest = {b.name: W @ b.matrix_local for b in ka.data.bones}
    hw = lambda n: W @ ka.data.bones[n].head_local
    C = frame_of({'Head': hw('B-head'), 'Hips': hw('B-hips'), 'FootL': hw('B-foot.L'), 'ToeL': W @ ka.data.bones['B-toe.L'].tail_local})
    Cq = C.to_quaternion()
    hip_h = (C @ (hw('B-hips') - hw('B-foot.L'))).y + 0.0001
    rest_hips = hw('B-hips')
    sc = bpy.context.scene
    f0, f1 = act.frame_range
    src_fps = sc.render.fps / sc.render.fps_base
    duration = max(1.0, f1 - f0) / src_fps
    n = max(2, int(round(duration * FPS)) + 1)
    frames = []
    for k in range(n):
        fr = f0 + (f1 - f0) * k / (n - 1)
        sc.frame_set(int(math.floor(fr)), subframe=fr - math.floor(fr))
        # the root carries the FBX's axis turn and any travel: read every bone against it
        fix = rest['B-root'] @ (W @ ka.pose.bones['B-root'].matrix).inverted()
        rot = {}
        for mix, kb in KEVIN.items():
            if kb not in ka.pose.bones:
                continue
            world = (fix @ W @ ka.pose.bones[kb].matrix).to_quaternion()
            d = world @ rest[kb].to_quaternion().inverted()
            rot[mix] = Cq @ d @ Cq.inverted()
        hips = fix @ W @ ka.pose.bones['B-hips'].head
        frames.append({'rot': rot, 'hips': (C @ (hips - rest_hips)) / hip_h})
    # clean up the import (armature, its meshes, action)
    for o in objs:
        bpy.data.objects.remove(o, do_unlink=True)
    bpy.data.actions.remove(act)
    for a in [a for a in bpy.data.armatures if a.users == 0]:
        bpy.data.armatures.remove(a)
    return frames, duration


def keyframes(arm, name, frames):
    """Write sampled frames onto the body's armature as an action."""
    A = arm.matrix_world.copy()
    A_inv, A_rot = A.inverted(), A.to_quaternion()
    bones = chain(arm)
    hw = lambda n: A @ arm.data.bones[f'mixamorig:{n}'].head_local
    C = frame_of({'Head': hw('Head'), 'Hips': hw('Hips'), 'FootL': hw('LeftFoot'), 'ToeL': hw('LeftToeBase')})
    Cq = C.to_quaternion()
    Ct = C.transposed()
    hip_h = (C @ (hw('Hips') - hw('LeftFoot'))).y
    rest_world = {b.name: A @ b.matrix_local for b in bones}
    rest_rot = {k: m.to_3x3().normalized().to_quaternion() for k, m in rest_world.items()}
    rest_hips = rest_world['mixamorig:Hips'].translation.copy()
    act = bpy.data.actions.new(name)
    arm.animation_data_create()
    arm.animation_data.action = act
    for pb in arm.pose.bones:
        pb.rotation_mode = 'QUATERNION'
    prev = {}
    curves = {}
    def fc(path, i, group):
        key = (path, i)
        if key not in curves:
            curves[key] = act.fcurves.new(path, index=i, action_group=group)
        return curves[key]
    for f, fr in enumerate(frames):
        pose = {}
        for b in bones:
            M = pose[b.parent.name] @ (b.parent.matrix_local.inverted() @ b.matrix_local) if b.parent else b.matrix_local.copy()
            mix = b.name[len('mixamorig:'):] if b.name.startswith('mixamorig:') else None
            d = fr['rot'].get(mix) if mix else None
            if d is not None:
                want = A_rot.inverted() @ ((Cq.inverted() @ d @ Cq) @ rest_rot[b.name])
                pos = M.translation.copy()
                if mix == 'Hips':
                    pos = A_inv @ (rest_hips + Ct @ (fr['hips'] * hip_h))
                M = Matrix.Translation(pos) @ want.to_matrix().to_4x4()
            pose[b.name] = M
        for b in bones:
            if b.parent:
                basis = (b.parent.matrix_local.inverted() @ b.matrix_local).inverted() @ pose[b.parent.name].inverted() @ pose[b.name]
            else:
                basis = b.matrix_local.inverted() @ pose[b.name]
            loc, rot, _ = basis.decompose()
            if b.name in prev:
                rot.make_compatible(prev[b.name])
            prev[b.name] = rot
            p = f'pose.bones["{b.name}"]'
            for i in range(3):
                fc(p + '.location', i, b.name).keyframe_points.insert(f, loc[i], options={'FAST'})
            for i in range(4):
                fc(p + '.rotation_quaternion', i, b.name).keyframe_points.insert(f, rot[i], options={'FAST'})
    for c in act.fcurves:
        c.update()
    act.use_fake_user = True
    return act


# ==================== OUTPUT ====================

def export_glb(path, objs, active, **kw):
    bpy.ops.object.select_all(action='DESELECT')
    for o in objs:
        o.select_set(True)
    bpy.context.view_layer.objects.active = active
    bpy.ops.export_scene.gltf(filepath=path, export_format='GLB', use_selection=True, export_yup=True,
                              export_apply=False, export_def_bones=False, export_materials='PLACEHOLDER',
                              export_image_format='NONE', export_extras=True, **kw)


def build_body(cfg, bid, body, do_clips):
    sex = body['sex']
    reset()
    import_fbx(cfg['_fbx'])
    arm = next(o for o in bpy.data.objects if o.type == 'ARMATURE')
    if arm.animation_data:
        arm.animation_data.action = None
    for a in list(bpy.data.actions):                 # the pack's own take: not a clip
        bpy.data.actions.remove(a)
    load_custom(cfg, arm, sex)
    for o in list(bpy.data.objects):
        if o.type == 'MESH' and not wanted_part(o.name, sex, cfg):
            bpy.data.objects.remove(o, do_unlink=True)
    parts = sorted(o.name for o in bpy.data.objects if o.type == 'MESH')
    # height: the bare body (head and legs) -> config height in world units
    tall = measure_height(arm, sex)
    k = body.get('height', cfg.get('height', 1.8)) / tall
    arm.scale = tuple(s * k for s in arm.scale)
    bpy.context.view_layer.update()
    rename_bones(arm)
    smooth = cfg.get('smoothAngle')
    meshes = [o for o in bpy.data.objects if o.type == 'MESH']
    if smooth:
        with bpy.context.temp_override(selected_editable_objects=meshes, selected_objects=meshes, active_object=meshes[0], object=meshes[0]):
            bpy.ops.object.shade_smooth_by_angle(angle=math.radians(smooth))
    for o in meshes:                                 # one placeholder material: the runtime picks the atlas
        o.data.materials.clear()
    mat = bpy.data.materials.new('atlas')
    for o in meshes:
        o.data.materials.append(mat)
    os.makedirs(OUT, exist_ok=True)
    export_glb(os.path.join(OUT, f'{bid}.glb'), [arm] + meshes, arm, export_animations=False)
    log('BODY', bid, len(parts), 'parts', sum(len(o.data.vertices) for o in meshes), 'verts')
    clips = {}
    if do_clips and cfg.get('clips'):
        for name, spec in cfg['clips'].items():
            spec = spec if isinstance(spec, dict) else {'file': spec}
            path = kevin_file(cfg, body, spec['file'])
            if not path:
                log('  clip', name, 'MISSING', spec['file'])
                continue
            frames, dur = sample_kevin(path)
            keyframes(arm, name, frames)
            clips[name] = {'duration': round(dur, 3), 'loop': spec.get('loop', True), 'source': os.path.basename(path)}
            log('  clip', name, len(frames), 'frames', round(dur, 2), 's')
        # export the armature with every clip as its own NLA track (one glTF animation each, named by the track)
        arm.animation_data.action = None
        for name in clips:
            act = bpy.data.actions[name]
            tr = arm.animation_data.nla_tracks.new()
            tr.name = name
            st = tr.strips.new(name, 0, act)
            st.name = name
        for pb in arm.pose.bones:
            pb.location = (0, 0, 0); pb.rotation_quaternion = (1, 0, 0, 0)
        sc = bpy.context.scene
        sc.render.fps = FPS
        sc.render.fps_base = 1
        for o in meshes:
            bpy.data.objects.remove(o, do_unlink=True)
        export_glb(os.path.join(OUT, f'{bid}_clips.glb'), [arm], arm, export_animations=True, export_animation_mode='NLA_TRACKS',
                   export_force_sampling=True, export_reset_pose_bones=True)
    return {'sex': sex, 'scale': round(k, 5), 'parts': parts, 'clips': clips}


# ==================== HELD ITEMS ====================

def held_kind(name):
    n = name.lower()
    if 'shield' in n:
        return 'shield'
    if 'bow' in n:
        return 'bow'
    if 'staff' in n or 'joust' in n:
        return 'staff'
    if 'axe' in n or 'mace' in n or 'hammer' in n:
        return 'head'
    return 'blade'


def profile(pts, bins=40):
    """Width of the item in slices along Z (its long axis), from its lowest to its highest point."""
    lo = min(p.z for p in pts); hi = max(p.z for p in pts)
    L = max(hi - lo, 1e-6)
    mn = [[1e9, 1e9] for _ in range(bins)]; mx = [[-1e9, -1e9] for _ in range(bins)]
    for p in pts:
        b = min(bins - 1, int((p.z - lo) / L * bins))
        mn[b][0] = min(mn[b][0], p.x); mx[b][0] = max(mx[b][0], p.x)
        mn[b][1] = min(mn[b][1], p.y); mx[b][1] = max(mx[b][1], p.y)
    w = [max(mx[b][0] - mn[b][0], mx[b][1] - mn[b][1]) if mx[b][0] > -1e8 else 0 for b in range(bins)]
    return lo, L, w


def grip_of(pts, kind):
    """Where the fist goes, along Z (the pack's weapons stand along +Z, business end up), and the handle's span:
    a blade's grip between its pommel and its guard, a hafted head's a third up its handle, a staff's 40% up."""
    lo, L, w = profile(pts)
    N = len(w)
    if kind == 'staff':
        return lo + 0.4 * L, None, None
    if kind == 'shield':
        return None, None, None
    # the handle: the narrowest stretch in the lower half; the guard (or head) where it widens past halfway to the widest
    hw = min(x for x in w[:N // 2] if x > 0)
    top = max(w)
    if top > hw * 1.6:
        wide = hw + 0.5 * (top - hw)
        b = 0
        while b < N // 2 and w[b] > wide:
            b += 1                                          # past a big pommel
        start = b
        while b < N - 1 and not (w[b] > wide):
            b += 1                                          # up the handle to where it widens
        if start < b < N * 0.95:
            butt, guard = lo + start / N * L, lo + b / N * L
            g = butt + (guard - butt) * (0.5 if kind == 'blade' else 1 / 3)
            return g, butt, guard
    return lo + 0.16 * L, None, None


def build_items(cfg):
    folder = cfg['_weapons']
    want = cfg.get('heldItems')                            # optional list of FBX stems; default: every weapon
    files = sorted(glob.glob(os.path.join(folder, '*.fbx')))
    out = {}
    for p in files:
        stem = os.path.splitext(os.path.basename(p))[0]
        if want and stem not in want:
            continue
        if re.search(r'_Cover_', stem):
            continue                                       # scabbards: not held
        reset()
        objs = import_fbx(p)
        meshes = [o for o in objs if o.type == 'MESH']
        if not meshes:
            continue
        # bake transforms, then centre across (some models sit far from their origin) and drop the grip on the origin
        for o in meshes:
            o.data.transform(o.matrix_world)
            o.matrix_world = Matrix.Identity(4)
        pts = [v.co.copy() for o in meshes for v in o.data.vertices]
        kind = held_kind(stem)
        cx = (min(q.x for q in pts) + max(q.x for q in pts)) / 2
        cy = (min(q.y for q in pts) + max(q.y for q in pts)) / 2
        g, butt, guard = grip_of(pts, kind)
        if kind == 'shield':
            g = (min(q.z for q in pts) + max(q.z for q in pts)) / 2
        shift = Vector((-cx, -cy, -g))
        for o in meshes:
            o.data.transform(Matrix.Translation(shift))
        pts = [q + shift for q in pts]
        lo = min(q.z for q in pts); hi = max(q.z for q in pts)
        # across: a blade's flat (its wider side), a head's mass side, a shield's face (its thin axis, away from the
        # straps). glTF: Blender (x, y, z) -> (x, z, -y)
        ex = max(q.x for q in pts) - min(q.x for q in pts); ey = max(q.y for q in pts) - min(q.y for q in pts)
        if kind == 'shield':
            front = sum(q.y for q in pts) / len(pts)
            s = (0, 0, -1) if front < 0 else (0, 0, 1)     # out from the face (the straps' side pulls the mean back)
        elif kind == 'head':
            top = [q for q in pts if q.z > lo + 0.75 * (hi - lo)]
            if ey >= ex:
                s = (0, 0, -1) if sum(q.y for q in top) / len(top) >= 0 else (0, 0, 1)
            else:
                s = (1, 0, 0) if sum(q.x for q in top) / len(top) >= 0 else (-1, 0, 0)
        else:
            s = (0, 0, 1) if ey >= ex else (1, 0, 0)
        for o in meshes:
            o.data.materials.clear()
        mat = bpy.data.materials.new('atlas')
        for o in meshes:
            o.data.materials.append(mat)
        if len(meshes) > 1:
            with bpy.context.temp_override(selected_editable_objects=meshes, selected_objects=meshes, active_object=meshes[0], object=meshes[0]):
                bpy.ops.object.join()
            meshes = [meshes[0]]
        iid = re.sub(r'^SM_Wep_', '', stem).lower()
        meshes[0].name = iid
        export_glb(os.path.join(OUT, f'{iid}.glb'), meshes, meshes[0], export_animations=False)
        hold = {'kind': kind, 't': [0, 1, 0], 's': list(s), 'grip': [0, 0, 0], 'length': round(hi - lo, 4)}
        if butt is not None:
            hold['butt'] = [0, round(butt - g, 4), 0]
            hold['guard'] = [0, round(guard - g, 4), 0]
        out[iid] = {'source': stem, 'hold': hold}
        log('ITEM', iid, kind, 'len', round(hi - lo, 3))
    return out


def write_catalog_items(bodies, held):
    """A starter catalog: worn sets (by the pack's set number) and held items. Existing files are kept."""
    os.makedirs(ITEMS, exist_ok=True)
    made = 0
    def put(iid, data):
        nonlocal made
        p = os.path.join(ITEMS, f'{iid}.json')
        if os.path.exists(p):
            return
        with open(p, 'w', newline='\n') as fh:
            json.dump(data, fh, indent=2)
            fh.write('\n')
        made += 1
    male = next((b['parts'] for b in bodies.values() if b['sex'] == 'Male'), [])
    allp = set(p for b in bodies.values() for p in b['parts'])
    def sets(prefix):
        return sorted({int(m.group(1)) for p in allp for m in [re.match(rf'^{prefix}_(\d+)$', p)] if m})
    SLOTS = {
        'chest': ['Chr_Torso_Male_{n}', 'Chr_ArmUpperLeft_Male_{n}', 'Chr_ArmUpperRight_Male_{n}'],
        'hands': ['Chr_ArmLowerLeft_Male_{n}', 'Chr_ArmLowerRight_Male_{n}', 'Chr_HandLeft_Male_{n}', 'Chr_HandRight_Male_{n}'],
        'waist': ['Chr_Hips_Male_{n}'],
        'legs': ['Chr_LegLeft_Male_{n}', 'Chr_LegRight_Male_{n}'],
    }
    for slot, parts in SLOTS.items():
        for n in sets(parts[0].replace('_{n}', '').replace('Male', 'Male')):
            if n == 0:
                continue                                   # _00: the bare body
            look = [p.replace('{n}', f'{n:02d}') for p in parts]
            if not all(l in male for l in look):
                continue
            put(f'{slot}_{n:02d}', {'title': f'{slot.title()} {n:02d}', 'slot': slot, 'look': look})
    for prefix, slot, tag, extra in (('Chr_HeadCoverings_No_Hair', 'head', 'helm', {'hides': ['hair']}),
                                     ('Chr_HeadCoverings_No_FacialHair', 'head', 'mask', {'hides': ['hair', 'beard']}),
                                     ('Chr_HeadCoverings_Base_Hair', 'head', 'hood', {}),
                                     ('Chr_HelmetAttachment', 'helmetCrest', 'crest', {}),
                                     ('Chr_BackAttachment', 'back', 'back', {}),
                                     ('Chr_ShoulderAttachRight', 'shoulders', 'shoulders', {}),
                                     ('Chr_ElbowAttachRight', 'elbows', 'elbows', {}),
                                     ('Chr_KneeAttachRight', 'knees', 'knees', {}),
                                     ('Chr_HipsAttachment', 'belt', 'belt', {})):
        for n in sets(prefix):
            look = [f'{prefix}_{n:02d}']
            if 'Right' in prefix:
                look.append(look[0].replace('Right', 'Left'))
            put(f'{tag}_{n:02d}', {'title': f'{tag.title()} {n:02d}', 'slot': slot, 'look': look, **extra})
    for iid, h in held.items():
        slot = 'offHand' if h['hold']['kind'] == 'shield' else 'mainHand'
        put(iid, {'title': iid.replace('_', ' ').title(), 'slot': slot, 'model': f'characters/{iid}.glb',
                  'hold': h['hold'], 'twoHanded': h['hold']['kind'] == 'staff' or 'large' in iid})
    log('ITEMS written', made, '(existing kept)')


def copy_textures(cfg):
    dst = os.path.join(OUT, 'textures')
    os.makedirs(dst, exist_ok=True)
    names = []
    for p in sorted(glob.glob(os.path.join(cfg['_textures'], '*.png'))):
        shutil.copyfile(p, os.path.join(dst, os.path.basename(p)))
        names.append(os.path.basename(p))
    log('TEXTURES', len(names))
    return names


def main():
    cfg = load_config()
    os.makedirs(OUT, exist_ok=True)
    cat_path = os.path.join(OUT, 'catalog.json')
    catalog = json.load(open(cat_path)) if os.path.exists(cat_path) else {}
    catalog.setdefault('bodies', {})
    if '--items-only' not in ARGS:
        catalog['textures'] = copy_textures(cfg)
        want = arg('--bodies')
        keys = want.split(',') if want else list(cfg['bodies'])
        for bid in keys:
            catalog['bodies'][bid] = build_body(cfg, bid, cfg['bodies'][bid], '--no-clips' not in ARGS)
    if '--no-items' not in ARGS:
        catalog['held'] = build_items(cfg)
    write_catalog_items(catalog['bodies'], catalog.get('held', {}))
    with open(cat_path, 'w', newline='\n') as fh:
        json.dump(catalog, fh, indent=1)
    log('DONE', cat_path)


if __name__ == '__main__':
    main()
