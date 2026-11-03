/**
 * CharacterKit - rigged, animated characters that wear and hold equipment (the characters kit).
 *
 * Bodies are built offline from a modular pack (Synty) by tools/build_characters.py: one GLB per body with every
 * part as its own skinned mesh on one armature, one GLB of clips, held items with a measured grip. At runtime a
 * character is a clone of the body's bones carrying only the parts its look needs (sharing the body's geometry),
 * an AnimationMixer, and held items parented to its hand bones (HoldFrame).
 *
 *   const kit = new GUTS.CharacterKit({ config: collections.configs.characters, items: collections.characterItems });
 *   const hero = await kit.create({ body: 'human_m', appearance: { face: 3, hair: 12, skin: 2, hairColor: 4 },
 *                                   equipment: { chest: 'chest_05', mainHand: 'sword_01', offHand: 'shield_03' } });
 *   scene.add(hero.object);
 *   await hero.equip('head', 'head_no_hair_04');   // changes show at once
 *   hero.play('attack1H', { then: 'idle1H' });
 *   hero.update(dt);                               // each frame (or let CharacterSystem do it)
 *
 * A look is built from the config's slots: each slot shows its worn item's `look` parts (part names for the male
 * body; a female body takes the matching _Female_ ones), else the slot's `bare` parts. Appearance options add
 * the face, hair, brows and beard; a worn item's `hides` (['hair'], ['hair', 'beard']) takes those off.
 * Colours: appearance.skin / hairColor are indexes into config skinColors / hairColors (or '#rrggbb'); skin is
 * recoloured wherever the atlas shows the body's skin swatch, hair parts are tinted whole.
 */
class CharacterKit {
    static BONE = (name) => `mixamorig${name}`;          // bones carry Mixamo names (three.js drops the ':')

    /** What a held kind stands, attacks and blocks with (clip names in the config; missing clips fall back to the plain ones). */
    static STANCES = {
        none:   { idle: 'idle', combatIdle: 'combatIdle', attack: ['punch', 'kick'], block: null, hit: 'hit', death: 'death' },
        blade:  { idle: 'idle', combatIdle: 'idle1H', attack: ['attack1H', 'attack1H2', 'attack1H3'], block: 'parry1H', hit: 'hit', death: 'death' },
        head:   { idle: 'idle', combatIdle: 'idle1H', attack: ['attack1H', 'attack1H2', 'attack1H3'], block: 'parry1H', hit: 'hit', death: 'death' },
        twoHand:{ idle: 'idle', combatIdle: 'idle2H', attack: ['attack2H', 'attack2H2'], block: 'parry2H', hit: 'hit', death: 'death' },
        staff:  { idle: 'idle', combatIdle: 'idleCast', attack: ['cast', 'castCall'], block: null, hit: 'hit', death: 'death' },
        bow:    { idle: 'idle', combatIdle: 'idleBow', attack: ['bowRelease'], block: null, hit: 'hit', death: 'death' },
        shield: { block: 'blockShield', bash: 'attackShield' }
    };

    static RELAXED = ['idle', 'idleBreak', 'walk', 'run', 'walkBack', 'strafeLeft', 'strafeRight', 'turnLeft', 'turnRight', 'loot'];

    constructor({ config, items = {}, basePath = '' } = {}) {
        if (!config) throw new Error('[CharacterKit] needs configs/characters.json');
        this.config = config;
        this.items = items || {};
        this.base = basePath + (config.path || 'resources/characters/');
        this.loader = new THREE.GLTFLoader();
        this._bodies = new Map();
        this._models = new Map();
        this._textures = new Map();
        this._catalog = null;
    }

    // ==================== LOADING ====================

    _gltf(file) {
        return new Promise((res, rej) => this.loader.load(this.base + file, res, undefined, rej));
    }

    catalog() {
        if (!this._catalog) this._catalog = fetch(this.base + 'catalog.json').then(r => r.ok ? r.json() : {}).catch(() => ({}));
        return this._catalog;
    }

    texture(name = this.config.texture || 'PolygonFantasyHero_Texture_01.png') {
        if (!this._textures.has(name)) {
            this._textures.set(name, new Promise((res, rej) => new THREE.TextureLoader().load(this.base + 'textures/' + name, (t) => {
                t.colorSpace = THREE.SRGBColorSpace;
                t.flipY = false;                                       // glTF UVs
                t.magFilter = THREE.NearestFilter;                     // a palette atlas: crisp swatches
                t.generateMipmaps = false;
                t.minFilter = THREE.LinearFilter;
                res(t);
            }, undefined, rej)));
        }
        return this._textures.get(name);
    }

    /** A body: its model (every part), clips and measures; loaded once. */
    loadBody(id) {
        if (!this._bodies.has(id)) this._bodies.set(id, (async () => {
            const def = this.config.bodies?.[id];
            if (!def) throw new Error(`[CharacterKit] no body '${id}'`);
            const [model, clips, catalog] = await Promise.all([
                this._gltf(`${id}.glb`), this._gltf(`${id}_clips.glb`).catch(() => null), this.catalog()]);
            const parts = new Map();
            model.scene.traverse(o => { if (o.isSkinnedMesh) parts.set(o.name, o); });
            model.scene.updateMatrixWorld(true);
            return { id, def, sex: def.sex || 'Male', scene: model.scene, parts, clips: new Map((clips?.animations || []).map(a => [a.name, a])),
                scale: catalog?.bodies?.[id]?.scale || 1, hands: new Map(), swatches: new Map() };
        })());
        return this._bodies.get(id);
    }

    /** A held item's model (cached; each holder gets a clone sharing its geometry). */
    loadModel(file) {
        if (!this._models.has(file)) this._models.set(file, new Promise((res, rej) => this.loader.load(file.startsWith('http') || file.startsWith('/') ? file : this.base + file.replace(/^characters\//, ''), g => res(g.scene), undefined, rej)));
        return this._models.get(file);
    }

    item(id) { return id ? this.items[id] || null : null; }

    // ==================== LOOKS ====================

    /** A part name for a body of the given sex (looks name male parts). */
    static sexed(part, sex) {
        return sex === 'Female' ? part.replace('_Male_', '_Female_') : part;
    }

    /** The parts a character shows: [part names], from its body, appearance and equipment. */
    lookParts(body, appearance = {}, equipment = {}) {
        const cfg = this.config, sex = body.sex, parts = [], hidden = new Set();
        for (const [slot, sdef] of Object.entries(cfg.slots || {})) {
            if (sdef.held) continue;
            const it = this.item(equipment[slot]);
            if (it?.look) { parts.push(...it.look); (it.hides || []).forEach(h => hidden.add(h)); }
            else if (sdef.bare) parts.push(...sdef.bare);
        }
        for (const [key, opt] of Object.entries(cfg.appearance || {})) {
            if (hidden.has(key)) continue;
            const range = opt.range?.[sex];
            if (!range) continue;
            const dflt = typeof opt.default === 'object' ? opt.default?.[sex] : opt.default;
            const n = appearance[key] ?? dflt ?? -1;
            if (n < range[0] || n > range[1]) continue;               // none (-1) or not for this sex
            parts.push(opt.part.replace('{S}', sex).replace('{n}', String(n).padStart(2, '0')));
        }
        return [...new Set(parts.map(p => CharacterKit.sexed(p, sex)))].filter(p => body.parts.has(p));
    }

    /** A colour pick: an index into a palette list, '#rrggbb', or null (the atlas's own). */
    pickColour(v, list) {
        if (v == null || v === -1 || v === '') return null;
        if (typeof v === 'string') return new THREE.Color(v.startsWith('#') ? v : `#${v}`);
        const hex = list?.[v];
        return hex ? new THREE.Color(`#${hex}`) : null;
    }

    // ==================== RECOLOUR ====================
    //
    // The pack's atlas is a palette of flat swatches. Skin shows on many parts (bare arms under a tunic, a face), so
    // the body's skin swatches (measured from its bare head and torso) are recoloured wherever a texel matches one;
    // hair parts are tinted whole. Both happen in the material's shader, so a look stays one material per kind.

    async _atlasPixels(tex) {
        if (tex.userData.px) return tex.userData.px;
        const img = tex.image, c = document.createElement('canvas');
        c.width = img.width; c.height = img.height;
        const g = c.getContext('2d', { willReadFrequently: true });
        g.drawImage(img, 0, 0);
        tex.userData.px = { w: c.width, h: c.height, data: g.getImageData(0, 0, c.width, c.height).data };
        return tex.userData.px;
    }

    /** Swatch colours (sRGB 0..1) most used by these parts' faces, most first. */
    static _modes(px, meshes, filter = () => true, max = 4) {
        const counts = new Map();
        for (const m of meshes) {
            const uv = m?.geometry?.getAttribute('uv');
            if (!uv) continue;
            for (let i = 0; i < uv.count; i++) {
                const x = Math.min(px.w - 1, Math.max(0, Math.floor((((uv.getX(i) % 1) + 1) % 1) * px.w)));
                const y = Math.min(px.h - 1, Math.max(0, Math.floor((((uv.getY(i) % 1) + 1) % 1) * px.h)));
                const k = (y * px.w + x) * 4, c = [px.data[k] / 255, px.data[k + 1] / 255, px.data[k + 2] / 255];
                if (!filter(c)) continue;
                const key = c.map(v => Math.round(v * 40) / 40).join();
                counts.set(key, (counts.get(key) || 0) + 1);
            }
        }
        return [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, max).map(([k]) => k.split(',').map(Number));
    }

    async swatches(body, texName) {
        if (body.swatches.has(texName)) return body.swatches.get(texName);
        const tex = await this.texture(texName), px = await this._atlasPixels(tex), sex = body.sex;
        const skinLike = (c) => c[0] > 0.55 && c[0] >= c[1] && c[1] >= c[2] * 0.85 && c[0] - c[2] > 0.08;   // not stubble, trousers or belts
        const skinParts = [`Chr_Head_${sex}_00`, `Chr_Torso_${sex}_00`, `Chr_ArmUpperLeft_${sex}_00`].map(n => body.parts.get(n));
        const skin = CharacterKit._modes(px, skinParts, skinLike, 3);
        const hairRe = new RegExp(this.config.hairParts || '^Chr_(Hair|FacialHair|Eyebrow)_');
        const hairPart = [...body.parts.values()].find(p => /^Chr_Hair_/.test(p.name));
        const hair = CharacterKit._modes(px, [hairPart], () => true, 1)[0] || [0.5, 0.4, 0.3];
        const out = { skin, hair, hairRe };
        body.swatches.set(texName, out);
        return out;
    }

    static _lin(v) { return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); }

    /** A recolouring material over an atlas: { skinSrc (sRGB), skinTo (THREE.Color), whole (THREE.Color multiplier) }. */
    material(tex, { skinSrc = [], skinTo = null, whole = null } = {}) {
        const mat = new THREE.MeshStandardMaterial({ map: tex, roughness: 1, metalness: 0 });
        const src = [0, 1, 2].map(i => new THREE.Vector3(...(skinSrc[i] || [9, 9, 9])));
        let mul = new THREE.Vector3(1, 1, 1);
        if (skinTo && skinSrc[0]) {
            const s = skinSrc[0].map(CharacterKit._lin);
            mul = new THREE.Vector3(skinTo.r / Math.max(s[0], 0.01), skinTo.g / Math.max(s[1], 0.01), skinTo.b / Math.max(s[2], 0.01));
        }
        const u = {
            uSkinSrc: { value: src }, uSkinMul: { value: mul }, uSkinTol: { value: skinTo ? 0.045 : -1 },
            uWhole: { value: whole ? new THREE.Vector3(whole.r, whole.g, whole.b) : new THREE.Vector3(1, 1, 1) }
        };
        mat.userData.recolor = u;
        mat.onBeforeCompile = (sh) => {
            Object.assign(sh.uniforms, u);
            sh.fragmentShader = sh.fragmentShader
                .replace('#include <common>', '#include <common>\nuniform vec3 uSkinSrc[3];\nuniform vec3 uSkinMul;\nuniform float uSkinTol;\nuniform vec3 uWhole;')
                .replace('#include <map_fragment>', `#include <map_fragment>
    {
        vec3 cs = pow(max(diffuseColor.rgb, vec3(0.0)), vec3(1.0 / 2.2));
        for (int i = 0; i < 3; i++) { if (distance(cs, uSkinSrc[i]) < uSkinTol) { diffuseColor.rgb *= uSkinMul; break; } }
        diffuseColor.rgb *= uWhole;
    }`);
        };
        mat.customProgramCacheKey = () => 'guts-character-recolor';
        return mat;
    }

    // ==================== CHARACTERS ====================

    /** A new character: { body, appearance?, equipment?, texture? }. Resolves once its look and held items are on. */
    async create(spec) {
        const body = await this.loadBody(spec.body);
        const ch = new Character(this, body, spec);
        await ch.refresh();
        return ch;
    }

    /** Which stance a set of equipment fights in (STANCES keys). */
    // ==================== PORTRAITS ====================

    /**
     * A head-and-shoulders portrait of a character spec as a PNG data URL (cached per look). opts: { size: [w, h],
     * background: css colour or null (transparent), zoom (1: head and shoulders), clip ('idle') }.
     * One small offscreen renderer is shared; portraits render one at a time.
     */
    portrait(spec, opts = {}) {
        const [w, h] = opts.size || [96, 120];
        const key = JSON.stringify([spec.body, spec.appearance, spec.equipment, spec.texture, w, h, opts.zoom, opts.background]);
        this._portraits = this._portraits || new Map();
        if (!this._portraits.has(key)) {
            const job = (this._portraitQueue || Promise.resolve()).then(() => this._renderPortrait(spec, w, h, opts)).catch(e => { console.warn('[CharacterKit] portrait', e); return null; });
            this._portraitQueue = job;
            this._portraits.set(key, job);
        }
        return this._portraits.get(key);
    }

    async _renderPortrait(spec, w, h, opts) {
        if (!this._pr) {
            const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
            renderer.outputColorSpace = THREE.SRGBColorSpace;
            const scene = new THREE.Scene();
            scene.add(new THREE.HemisphereLight(0xfff2de, 0x403830, 1.6));
            const key = new THREE.DirectionalLight(0xfff0dc, 2.4); key.position.set(1.2, 2.2, 2.5); scene.add(key);
            const rim = new THREE.DirectionalLight(0x9fb8ff, 1.2); rim.position.set(-2, 1.5, -1.5); scene.add(rim);
            this._pr = { renderer, scene, camera: new THREE.PerspectiveCamera(24, 1, 0.05, 20) };
        }
        const { renderer, scene, camera } = this._pr;
        renderer.setSize(w, h, false);
        renderer.setClearColor(opts.background || 0x000000, opts.background ? 1 : 0);
        camera.aspect = w / h;
        const ch = await this.create(spec);
        try {
            scene.add(ch.object);
            const clip = opts.clip || 'idle';
            if (ch.hasClip(clip)) { ch.play(clip, { fade: 0 }); ch.mixer.update(0.4); }
            ch.object.updateMatrixWorld(true);
            const head = new THREE.Vector3();
            (ch.bone('Head') || ch.object).getWorldPosition(head);
            const z = opts.zoom || 1;
            const target = head.clone().add(new THREE.Vector3(0, 0.1, 0));
            camera.position.set(head.x + 0.3 / z, head.y + 0.14, head.z + 1.15 / z);
            camera.lookAt(target.x, target.y - 0.04, target.z);
            camera.updateProjectionMatrix();
            await new Promise(r => setTimeout(r, 30));
            renderer.render(scene, camera);
            return renderer.domElement.toDataURL('image/png');
        } finally {
            scene.remove(ch.object);
            ch.dispose();
        }
    }

    stanceOf(equipment = {}) {
        const main = this.item(equipment.mainHand);
        const kind = main?.hold?.kind;
        if (!kind) return 'none';
        if (kind === 'bow') return 'bow';
        if (kind === 'staff') return main.twoHanded === false ? 'blade' : 'staff';
        if (main.twoHanded) return 'twoHand';
        return kind;
    }
}

/** One character: a clone of its body's bones wearing its look's parts. See CharacterKit. */
class Character {
    constructor(kit, body, spec = {}) {
        this.kit = kit;
        this.body = body;
        this.appearance = { ...(spec.appearance || {}) };
        this.equipment = { ...(spec.equipment || {}) };
        this.textureName = spec.texture || kit.config.texture || 'PolygonFantasyHero_Texture_01.png';
        this.object = new THREE.Group();
        this.object.name = `character_${body.id}`;
        // the bones: the body's scene graph without its meshes
        const byName = new Map();
        const cloneTree = (o) => {
            const c = o.clone(false);
            byName.set(o.name, c);
            for (const ch of o.children) if (!ch.isMesh) c.add(cloneTree(ch));
            return c;
        };
        this.rig = cloneTree(body.scene);
        this.object.add(this.rig);
        this.nodes = byName;
        this.object.updateMatrixWorld(true);
        this._skeletons = new Map();
        this._parts = new Map();                     // part name -> SkinnedMesh (kept once made)
        this._held = new Map();                      // slot -> { itemId, obj }
        this.mixer = new THREE.AnimationMixer(this.rig);
        this.current = null;
        this.mixer.addEventListener('finished', (e) => this._onFinished(e));
        this._pending = Promise.resolve();
    }

    bone(name) { return this.nodes.get(CharacterKit.BONE(name)) || this.nodes.get(name) || null; }

    /** The parts shown now. */
    get parts() { return [...this._parts.entries()].filter(([, m]) => m.visible).map(([n]) => n); }

    get stance() { return this.kit.stanceOf(this.equipment); }

    _skeletonFor(master) {
        const key = master.skeleton.uuid;
        if (!this._skeletons.has(key)) {
            const bones = master.skeleton.bones.map(b => this.nodes.get(b.name));
            this._skeletons.set(key, new THREE.Skeleton(bones, master.skeleton.boneInverses));
        }
        return this._skeletons.get(key);
    }

    async _materials() {
        const sw = await this.kit.swatches(this.body, this.textureName), tex = await this.kit.texture(this.textureName);
        const skinTo = this.kit.pickColour(this.appearance.skin, this.kit.config.skinColors);
        const hairTo = this.kit.pickColour(this.appearance.hairColor, this.kit.config.hairColors);
        const key = `${this.textureName}|${skinTo?.getHexString() || ''}|${hairTo?.getHexString() || ''}`;
        if (this._matKey === key) return this._mats;
        this._mats?.base.dispose(); this._mats?.hair.dispose();
        let whole = null;
        if (hairTo && sw.hair) {
            const h = sw.hair.map(CharacterKit._lin);
            whole = new THREE.Color(Math.min(8, hairTo.r / Math.max(h[0], 0.01)), Math.min(8, hairTo.g / Math.max(h[1], 0.01)), Math.min(8, hairTo.b / Math.max(h[2], 0.01)));
        }
        this._mats = { base: this.kit.material(tex, { skinSrc: sw.skin, skinTo }), hair: this.kit.material(tex, { whole }), hairRe: sw.hairRe };
        this._matKey = key;
        return this._mats;
    }

    /** Put the look and held items in line with appearance + equipment. Calls queue, so the last one wins. */
    refresh() {
        this._pending = this._pending.then(() => this._refresh()).catch(e => console.error('[CharacterKit] refresh', e));
        return this._pending;
    }

    async _refresh() {
        const want = new Set(this.kit.lookParts(this.body, this.appearance, this.equipment));
        const mats = await this._materials();
        for (const name of want) {
            let m = this._parts.get(name);
            if (!m) {
                const master = this.body.parts.get(name);
                m = new THREE.SkinnedMesh(master.geometry, mats.base);
                m.name = name;
                m.position.copy(master.position); m.quaternion.copy(master.quaternion); m.scale.copy(master.scale);
                (this.nodes.get(master.parent?.name) || this.rig).add(m);
                m.bind(this._skeletonFor(master), master.bindMatrix);
                m.castShadow = true;
                m.frustumCulled = false;                       // bones move it far from its bind box
                this._parts.set(name, m);
            }
            m.material = mats.hairRe.test(name) ? mats.hair : mats.base;
            m.visible = true;
        }
        for (const [name, m] of this._parts) if (!want.has(name)) m.visible = false;
        await this._refreshHeld();
    }

    async _refreshHeld() {
        const slots = this.kit.config.slots || {};
        const main = this.kit.item(this.equipment.mainHand);
        for (const [slot, sdef] of Object.entries(slots)) {
            if (!sdef.held) continue;
            let itemId = this.equipment[slot] || null;
            if (slot !== 'mainHand' && main?.twoHanded && !(this.kit.item(itemId)?.hold?.kind === 'bow')) itemId = null;   // both hands on it
            const had = this._held.get(slot);
            if (had?.itemId === itemId) continue;
            if (had) { had.obj?.parent?.remove(had.obj); this._held.delete(slot); }
            const it = this.kit.item(itemId);
            if (!it?.model) continue;
            const entry = { itemId, obj: null };
            this._held.set(slot, entry);
            const master = await this.kit.loadModel(it.model);
            if (this._held.get(slot) !== entry) continue;            // changed while loading
            const tex = await this.kit.texture(it.texture || this.textureName);
            const obj = master.clone(true);
            obj.traverse(o => { if (o.isMesh) { o.material = this.kit._itemMats?.get(tex) || this._itemMaterial(tex); o.castShadow = true; } });
            obj.matrixAutoUpdate = false;
            const hand = this.bone(sdef.held);
            if (!hand) continue;
            entry.fight = this._holdMatrix(sdef.held, hand, it);
            entry.relaxed = it.hold?.relaxedMode ? this._holdMatrix(sdef.held, hand, it, it.hold.relaxedMode) : null;
            obj.matrix.copy(this._relaxed() && entry.relaxed ? entry.relaxed : entry.fight);
            hand.add(obj);
            entry.obj = obj;
        }
    }

    _itemMaterial(tex) {
        this.kit._itemMats = this.kit._itemMats || new Map();
        if (!this.kit._itemMats.has(tex)) this.kit._itemMats.set(tex, new THREE.MeshStandardMaterial({ map: tex, roughness: 0.85, metalness: 0.1 }));
        return this.kit._itemMats.get(tex);
    }

    /** The item's matrix under the hand bone (HoldFrame), measured on the body's rest pose (once per body and hand). */
    _holdMatrix(handName, hand, it, mode = it.hold?.mode) {
        const HF = GUTS.HoldFrame, body = this.body;
        let h = body.hands.get(handName);
        if (!h) {
            // the rest pose: these bones before any clip has moved them
            this.object.updateMatrixWorld(true);
            const frame = HF.handFromBones(hand);
            const s = new THREE.Vector3(); hand.matrixWorld.decompose(new THREE.Vector3(), new THREE.Quaternion(), s);
            const rootS = new THREE.Vector3(); this.object.matrixWorld.decompose(new THREE.Vector3(), new THREE.Quaternion(), rootS);
            h = { frame, boneScale: s.x / rootS.x };
            body.hands.set(handName, h);
        }
        if (!h.frame) return new THREE.Matrix4();
        const kind = it.hold?.kind || 'blade';
        const k = body.scale / h.boneScale;                     // item units (pack metres) -> the hand bone's
        const f = HF.frameFrom(it.hold || {});
        const item = HF.item(f, kind, HF.halfFist(h.frame) / k);
        return HF.matrix(HF.place(h.frame, item, kind, k, { mode }), k);
    }

    // ==================== CHANGES ====================

    equip(slot, itemId) {
        if (itemId) this.equipment[slot] = itemId; else delete this.equipment[slot];
        return this.refresh();
    }

    unequip(slot) { return this.equip(slot, null); }

    setEquipment(equipment) { this.equipment = { ...equipment }; return this.refresh(); }

    setAppearance(changes) { Object.assign(this.appearance, changes); return this.refresh(); }

    setTexture(name) { this.textureName = name; return this.refresh(); }

    // ==================== ANIMATION ====================

    hasClip(name) { return this.body.clips.has(name); }

    get clipNames() { return [...this.body.clips.keys()]; }

    /** The clip a stance uses for a role ('idle', 'combatIdle', 'attack', 'block', 'hit', 'death'), or null. */
    clipFor(role, n = 0) {
        const st = CharacterKit.STANCES[this.stance] || CharacterKit.STANCES.none;
        let c = (role === 'block' && CharacterKit.STANCES.shield.block && this.kit.item(this.equipment.offHand)?.hold?.kind === 'shield') ? CharacterKit.STANCES.shield.block : st[role];
        if (Array.isArray(c)) c = c[n % c.length];
        if (c && this.hasClip(c)) return c;
        const plain = CharacterKit.STANCES.none[role];
        const p = Array.isArray(plain) ? plain[0] : plain;
        return p && this.hasClip(p) ? p : null;
    }

    /**
     * Play a clip. opts: { fade (s, 0.2), loop (default: the config's), speed (1), then (a clip to go back to when a
     * one-shot ends), onDone }. Returns the AnimationAction, or null for a missing clip.
     */
    play(name, opts = {}) {
        const clip = this.body.clips.get(name);
        if (!clip) return null;
        const loop = opts.loop ?? (this.kit.config.clips?.[name]?.loop !== false);
        const action = this.mixer.clipAction(clip);
        action.reset();
        action.setLoop(loop ? THREE.LoopRepeat : THREE.LoopOnce, Infinity);
        action.clampWhenFinished = !loop;
        action.timeScale = opts.speed ?? 1;
        action.enabled = true;
        const fade = opts.fade ?? 0.2;
        if (this.current && this.current.action !== action) { action.setEffectiveWeight(1); action.crossFadeFrom(this.current.action, fade, false); }
        action.play();
        this.current = { name, action, then: opts.then || null, onDone: opts.onDone || null };
        this._applyHolds();
        return action;
    }

    /** Relaxed clips (config relaxedClips): held items with a hold.relaxedMode take it (a shield hanging at the side). */
    _relaxed() {
        const list = this.kit.config.relaxedClips || CharacterKit.RELAXED;
        return !this.current || list.includes(this.current.name);
    }

    _applyHolds() {
        const relaxed = this._relaxed();
        for (const e of this._held.values()) if (e.obj && e.relaxed) e.obj.matrix.copy(relaxed ? e.relaxed : e.fight);
    }

    _onFinished(e) {
        const cur = this.current;
        if (!cur || cur.action !== e.action) return;
        cur.onDone?.(cur.name);
        if (cur.then && this.current === cur) this.play(cur.then);
    }

    update(dt) { this.mixer.update(dt); }

    dispose() {
        this.mixer.stopAllAction();
        this.object.parent?.remove(this.object);
        this._mats?.base.dispose(); this._mats?.hair.dispose();
        for (const s of this._skeletons.values()) s.dispose?.();
    }
}

CharacterKit.Character = Character;
if (typeof window !== 'undefined') { window.GUTS = window.GUTS || {}; window.GUTS.CharacterKit = CharacterKit; window.GUTS.Character = Character; }
if (typeof global !== 'undefined') { if (!global.GUTS) global.GUTS = {}; global.GUTS.CharacterKit = CharacterKit; global.GUTS.Character = Character; }
export default CharacterKit;
export { CharacterKit, Character };
