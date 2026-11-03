/**
 * CharacterSystem - characters (CharacterKit) on entities, client side.
 *
 * createCharacter(entityId, spec) dresses an entity as a character: { body, appearance, equipment, texture }
 * (see CharacterKit). The character's object goes in the scene the game gives (setCharacterScene, or the
 * getWorldScene service), follows the entity's transform (position, and rotation.y as its facing) every
 * frame and animates. Changes: equipCharacter(entityId, slot, itemId), setCharacterAppearance(entityId, changes),
 * playCharacterClip(entityId, clip, opts) (opts as Character.play; also { role: 'attack' } to let the stance pick).
 * The kit (getCharacterKit) reads collections/settings/configs/characters.json and the characterItems collection.
 *
 * Events: onCharacterReady { entityId, character } once its look is on.
 */
class CharacterSystem extends GUTS.BaseSystem {
    static services = ['getCharacterKit', 'createCharacter', 'getCharacter', 'removeCharacter', 'equipCharacter',
        'setCharacterAppearance', 'playCharacterClip', 'setCharacterScene'];

    constructor(game) {
        super(game);
        this.game.characterSystem = this;
        this.characters = new Map();         // entityId -> Character
        this._loading = new Map();           // entityId -> Promise<Character>
        this._scene = null;
        this._last = null;
    }

    getCharacterKit() {
        if (!this.kit) {
            const C = this.collections;
            this.kit = new GUTS.CharacterKit({ config: C.configs?.characters, items: C.characterItems || {} });
        }
        return this.kit;
    }

    setCharacterScene(scene) {
        this._scene = scene;
        for (const ch of this.characters.values()) if (ch.object.parent !== scene) scene?.add(ch.object);
    }

    scene() {
        if (this._scene) return this._scene;
        return this.game.hasService?.('getWorldScene') ? this.game.call('getWorldScene') : null;
    }

    createCharacter(entityId, spec) {
        this.removeCharacter(entityId);
        const job = this.getCharacterKit().create(spec).then(ch => {
            if (this._loading.get(entityId) !== job) { ch.dispose(); return null; }     // removed or replaced meanwhile
            this._loading.delete(entityId);
            this.characters.set(entityId, ch);
            this.scene()?.add(ch.object);
            this._sync(entityId, ch);
            ch.play(ch.clipFor('idle') || ch.clipNames[0], { fade: 0 });
            this.game.triggerEvent?.('onCharacterReady', { entityId, character: ch });
            return ch;
        });
        this._loading.set(entityId, job);
        return job;
    }

    getCharacter(entityId) { return this.characters.get(entityId) || null; }

    removeCharacter(entityId) {
        this._loading.delete(entityId);
        const ch = this.characters.get(entityId);
        if (ch) { ch.dispose(); this.characters.delete(entityId); }
    }

    async _when(entityId) { return this.characters.get(entityId) || await this._loading.get(entityId) || null; }

    async equipCharacter(entityId, slot, itemId) { const ch = await this._when(entityId); return ch?.equip(slot, itemId); }

    async setCharacterAppearance(entityId, changes) { const ch = await this._when(entityId); return ch?.setAppearance(changes); }

    playCharacterClip(entityId, clip, opts = {}) {
        const ch = this.characters.get(entityId);
        if (!ch) return null;
        const name = opts.role ? ch.clipFor(opts.role, opts.n || 0) : clip;
        if (opts.role && !opts.then && !(opts.loop ?? this.kit.config.clips?.[name]?.loop !== false)) opts = { ...opts, then: ch.clipFor('combatIdle') || ch.clipFor('idle') };
        return name ? ch.play(name, opts) : null;
    }

    _sync(entityId, ch) {
        const t = this.game.getComponent?.(entityId, 'transform');
        if (!t) return;
        ch.object.position.set(t.position.x, t.position.y, t.position.z);
        ch.object.rotation.y = t.rotation?.y || 0;
    }

    update() {
        const now = performance.now() / 1000;
        const dt = this._last == null ? 0 : Math.min(0.1, now - this._last);
        this._last = now;
        for (const [id, ch] of this.characters) {
            this._sync(id, ch);
            ch.update(dt);
        }
    }

    entityDestroyed(entityId) { this.removeCharacter(entityId); }

    onSceneUnload() {
        for (const id of [...this.characters.keys()]) this.removeCharacter(id);
        this._loading.clear();
    }
}

if (typeof window !== 'undefined') { window.GUTS = window.GUTS || {}; window.GUTS.CharacterSystem = CharacterSystem; }
export default CharacterSystem;
export { CharacterSystem };
