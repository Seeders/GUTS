/**
 * Keyboard, mouse, touch and gamepad as one snapshot per tick: game.input (client only).
 *
 * A game opts in by listing "GameInput" in game.json libraries; game.json "input" configures it:
 *   "input": {
 *     "actions": { "jump": ["Space", "PadA"], "fire": ["Mouse0", "PadRT"] },
 *     "axes":    { "steer": { "neg": ["KeyA", "ArrowLeft"], "pos": ["KeyD", "ArrowRight"], "pad": "LX" } },
 *     "preventDefault": ["Space", "Tab"],      // also every code an action or axis binds
 *     "deadZone": 0.15,                          // gamepad sticks (radial)
 *     "noContextMenu": true                      // right click never opens the browser menu
 *   }
 *
 * Codes are KeyboardEvent.code names ('KeyW', 'Space', 'ShiftLeft', 'Digit1'), 'Mouse0' 'Mouse1' 'Mouse2'
 * (left, middle, right), gamepad buttons 'PadA' 'PadB' 'PadX' 'PadY' 'PadLB' 'PadRB' 'PadLT' 'PadRT'
 * 'PadBack' 'PadStart' 'PadLS' 'PadRS' 'PadUp' 'PadDown' 'PadLeft' 'PadRight' (standard mapping), and any
 * name a game sets itself with setVirtual (on-screen buttons: holdButton).
 *
 * Within one tick every system sees the same answers:
 *   down(code)       held now                pressed(code)    went down since the last tick (pressedCodes(): all)
 *   released(code)   went up since the last tick
 * A tap shorter than a tick still reads pressed (and released) for that tick. The same three for actions:
 * action(name), actionPressed(name), actionReleased(name); axis(name) is -1..1 from keys and stick.
 *   pointer          { x, y, dx, dy, wheel, locked }: dx/dy/wheel summed since the last tick
 *   look()           pointer movement since the last frame, for mouse look in onFrame: { dx, dy }
 *   pad              { connected, LX, LY, RX, RY, LT, RT } (after the dead zone)
 *   touches          [{ id, x, y, startX, startY }] fingers on the screen now
 *   device           last device used: 'keyboard' | 'mouse' | 'touch' | 'pad'
 *
 * Keys and buttons clear when the window loses focus (no stuck keys). Keys typed into a text field are
 * ignored. inject(state) feeds a test harness's inputs in place of the devices until inject(null).
 */
class GameInput {
    static PAD_BUTTONS = ['PadA', 'PadB', 'PadX', 'PadY', 'PadLB', 'PadRB', 'PadLT', 'PadRT', 'PadBack', 'PadStart',
        'PadLS', 'PadRS', 'PadUp', 'PadDown', 'PadLeft', 'PadRight'];

    constructor(config = {}) {
        this.config = config;
        this.actions = {};
        this.axes = {};
        this.deadZone = config.deadZone ?? 0.15;
        this.enabled = true;

        this._held = new Set();          // devices now
        this._edgeDown = new Set();      // went down since the last tick
        this._edgeUp = new Set();        // went up since the last tick
        this._virtual = new Set();       // setVirtual codes held
        this._down = new Set();          // this tick's answers
        this._pressed = new Set();
        this._released = new Set();
        this._prevPad = new Set();
        this._injected = null;

        this.pointer = { x: 0, y: 0, dx: 0, dy: 0, wheel: 0, locked: false };
        this._acc = { dx: 0, dy: 0, wheel: 0 };      // since the last tick
        this._look = { dx: 0, dy: 0 };               // since the last frame
        this._lookOut = { dx: 0, dy: 0 };
        this.pad = { connected: false, LX: 0, LY: 0, RX: 0, RY: 0, LT: 0, RT: 0 };
        this.touches = [];
        this.device = 'keyboard';
        this._preventCodes = new Set(config.preventDefault || []);
        this.bind(config.actions || {}, config.axes || {});

        if (typeof window !== 'undefined') this._listen();
    }

    // ---- bindings -------------------------------------------------------------------------------------

    /** Replace or add action and axis bindings (a settings screen can rebind at runtime). */
    bind(actions = {}, axes = {}) {
        for (const [name, codes] of Object.entries(actions)) this.actions[name] = [].concat(codes);
        for (const [name, def] of Object.entries(axes)) this.axes[name] = { neg: [].concat(def.neg || []), pos: [].concat(def.pos || []), pad: def.pad || null };
        for (const codes of Object.values(this.actions)) codes.forEach(c => this._preventCodes.add(c));
        for (const a of Object.values(this.axes)) [...a.neg, ...a.pos].forEach(c => this._preventCodes.add(c));
    }

    // ---- per-tick answers -----------------------------------------------------------------------------

    down(code) { return this._down.has(code); }
    pressed(code) { return this._pressed.has(code); }
    released(code) { return this._released.has(code); }
    /** Every code that went down this tick (read only), e.g. to hand number keys to a weapon switch. */
    pressedCodes() { return this._pressed; }

    action(name) { return this._any(name, this._down); }
    actionPressed(name) { return this._any(name, this._pressed); }
    actionReleased(name) { return this._any(name, this._released); }

    axis(name) {
        const inj = this._injected?.axes?.[name];
        if (inj !== undefined) return Math.max(-1, Math.min(1, +inj || 0));
        const a = this.axes[name];
        if (!a) return 0;
        let v = (a.pos.some(c => this._down.has(c)) ? 1 : 0) - (a.neg.some(c => this._down.has(c)) ? 1 : 0);
        if (a.pad && !this._injected) { const s = this.pad[a.pad] || 0; if (Math.abs(s) > Math.abs(v)) v = s; }
        return v;
    }

    _any(name, set) {
        const codes = this.actions[name];
        if (!codes) return false;
        for (let i = 0; i < codes.length; i++) if (set.has(codes[i])) return true;
        return false;
    }

    /** Pointer movement since the last frame (mouse look). Read once per frame; the engine resets it. */
    look() { return this._lookOut; }

    // ---- on-screen and game-made buttons --------------------------------------------------------------

    /** Hold or let go of a code of the game's own (an on-screen button, a touch zone): reads like a key. */
    setVirtual(code, on) {
        if (on) { if (!this._virtual.has(code)) { this._virtual.add(code); this._edgeDown.add(code); } }
        else if (this._virtual.delete(code)) this._edgeUp.add(code);
    }

    /** Make a DOM element a button for `code` (pointer down holds it, up lets go). Returns a remover. */
    holdButton(el, code) {
        const on = e => { e.preventDefault(); this.device = 'touch'; try { el.setPointerCapture(e.pointerId); } catch { /* gone */ } el.classList.add('down'); this.setVirtual(code, true); };
        const off = () => { el.classList.remove('down'); this.setVirtual(code, false); };
        const menu = e => e.preventDefault();
        el.addEventListener('pointerdown', on);
        el.addEventListener('pointerup', off);
        el.addEventListener('pointercancel', off);
        el.addEventListener('contextmenu', menu);
        return () => { off(); el.removeEventListener('pointerdown', on); el.removeEventListener('pointerup', off); el.removeEventListener('pointercancel', off); el.removeEventListener('contextmenu', menu); };
    }

    // ---- pointer lock ---------------------------------------------------------------------------------

    /** Ask for pointer lock on `el`; resolves true or false (browsers refuse for about a second after Esc). */
    lockPointer(el) {
        try {
            const r = el.requestPointerLock();
            return r && r.then ? r.then(() => true, () => false) : Promise.resolve(true);
        } catch { return Promise.resolve(false); }
    }

    unlockPointer() { if (document.pointerLockElement) document.exitPointerLock(); }

    // ---- test harness ---------------------------------------------------------------------------------

    /**
     * Replace the devices with a harness's inputs until inject(null):
     *   { down: ['KeyW', ...] or { KeyW: true }, actions: { jump: true }, axes: { steer: -1 },
     *     pointer: { dx, dy, wheel }, look: { dx, dy }, pad: { LX, LY, RX, RY, LT, RT } }
     * Codes held in one inject and not the next read released, as from a real device. While injecting,
     * pointer.locked reads true (a harness plays as a mouse locked to the game) unless pointer.locked is false.
     */
    inject(state) {
        this._injected = state || null;
        if (!state) { this._held.clear(); this._virtual.clear(); }
        this.pointer.locked = state ? state.pointer?.locked !== false : typeof document !== 'undefined' && !!document.pointerLockElement;
    }

    // ---- engine side ----------------------------------------------------------------------------------

    /** Start of a tick (BaseECSGame.update): this tick's answers from what happened since the last one. */
    beginTick() {
        const prev = this._down;
        const now = new Set();
        const pressed = this._pressed, released = this._released;
        pressed.clear(); released.clear();
        if (this._injected) {
            const inj = this._injected, d = inj.down;
            if (Array.isArray(d)) d.forEach(c => now.add(c));
            else if (d) for (const [c, on] of Object.entries(d)) if (on) now.add(c);
            if (inj.actions) for (const [name, on] of Object.entries(inj.actions)) if (on && this.actions[name]) now.add(this.actions[name][0]);
            for (const c of now) if (!prev.has(c)) pressed.add(c);
            for (const c of prev) if (!now.has(c)) released.add(c);
            const p = inj.pointer || {};
            this.pointer.dx = p.dx || 0; this.pointer.dy = p.dy || 0; this.pointer.wheel = p.wheel || 0;
            const pad = this.pad, ip = inj.pad;
            pad.connected = !!ip;
            for (const k of ['LX', 'LY', 'RX', 'RY', 'LT', 'RT']) pad[k] = ip?.[k] || 0;
            this._edgeDown.clear(); this._edgeUp.clear();
            this._acc.dx = this._acc.dy = this._acc.wheel = 0;
        } else {
            this._pollPad();
            for (const c of this._held) now.add(c);
            for (const c of this._virtual) now.add(c);
            for (const c of this._edgeDown) pressed.add(c);
            for (const c of this._edgeUp) released.add(c);
            // a code that went down between ticks reads pressed even if it is already up again
            for (const c of now) if (!prev.has(c)) pressed.add(c);
            for (const c of prev) if (!now.has(c)) released.add(c);
            this._edgeDown.clear(); this._edgeUp.clear();
            this.pointer.dx = this._acc.dx; this.pointer.dy = this._acc.dy; this.pointer.wheel = this._acc.wheel;
            this._acc.dx = this._acc.dy = this._acc.wheel = 0;
        }
        if (!this.enabled) { now.clear(); pressed.clear(); }
        this._down = now;
    }

    /** Start of a displayed frame (BaseECSGame.runFrame): look() = movement since the last frame. */
    beginFrame() {
        const inj = this._injected?.look;
        if (inj) { this._lookOut.dx = inj.dx || 0; this._lookOut.dy = inj.dy || 0; inj.dx = inj.dy = 0; }
        else { this._lookOut.dx = this._look.dx; this._lookOut.dy = this._look.dy; }
        this._look.dx = this._look.dy = 0;
        if (!this.enabled) this._lookOut.dx = this._lookOut.dy = 0;
    }

    _pollPad() {
        const pads = typeof navigator !== 'undefined' && navigator.getGamepads ? navigator.getGamepads() : [];
        let gp = null;
        for (const p of pads || []) if (p && p.connected) { gp = p; break; }
        const pad = this.pad;
        pad.connected = !!gp;
        for (const c of this._prevPad) this._held.delete(c);
        this._prevPad.clear();
        if (!gp) { pad.LX = pad.LY = pad.RX = pad.RY = pad.LT = pad.RT = 0; return; }
        const dz = this.deadZone;
        const stick = (x, y) => { const m = Math.hypot(x, y); if (m === 0 || m < dz) return [0, 0]; const k = Math.min(1, (m - dz) / (1 - dz)) / m; return [x * k, y * k]; };
        [pad.LX, pad.LY] = stick(gp.axes[0] || 0, gp.axes[1] || 0);
        [pad.RX, pad.RY] = stick(gp.axes[2] || 0, gp.axes[3] || 0);
        pad.LT = gp.buttons[6]?.value || 0;
        pad.RT = gp.buttons[7]?.value || 0;
        let any = pad.LX || pad.LY || pad.RX || pad.RY;
        GameInput.PAD_BUTTONS.forEach((code, i) => {
            const b = gp.buttons[i];
            if (b && (b.pressed || b.value > 0.5)) { this._held.add(code); this._prevPad.add(code); any = true; }
        });
        if (any) this.device = 'pad';
    }

    _typing(e) {
        const t = e.target;
        return t && (t.isContentEditable || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT');
    }

    _listen() {
        const h = this._handlers = {
            keydown: e => {
                if (this._typing(e)) return;
                if (this._preventCodes.has(e.code)) e.preventDefault();
                if (e.repeat) return;
                this.device = 'keyboard';
                if (!this._held.has(e.code)) { this._held.add(e.code); this._edgeDown.add(e.code); }
            },
            keyup: e => {
                if (this._held.delete(e.code)) this._edgeUp.add(e.code);
            },
            mousedown: e => {
                const c = 'Mouse' + e.button;
                this.device = 'mouse';
                if (!this._held.has(c)) { this._held.add(c); this._edgeDown.add(c); }
            },
            mouseup: e => {
                const c = 'Mouse' + e.button;
                if (this._held.delete(c)) this._edgeUp.add(c);
            },
            mousemove: e => {
                this.pointer.x = e.clientX; this.pointer.y = e.clientY;
                let dx = e.movementX || 0, dy = e.movementY || 0;
                // Remote desktop, some touchpads and a Chrome pointer-lock bug report a cursor warp as one huge
                // jump (hundreds of px, often the wrong way). A real flick builds up over several events, so drop
                // any single move far bigger than the recent average.
                const m = Math.max(Math.abs(dx), Math.abs(dy)), avg = this._moveAvg || 0;
                if (m > 120 && m > avg * 6 + 40) { dx = 0; dy = 0; this._moveAvg = avg * 0.5; }
                else this._moveAvg = avg * 0.8 + m * 0.2;
                this._acc.dx += dx; this._acc.dy += dy;
                this._look.dx += dx; this._look.dy += dy;
            },
            wheel: e => { this._acc.wheel += Math.sign(e.deltaY); },
            touchstart: e => { this.device = 'touch'; this._touches(e); },
            touchmove: e => this._touches(e),
            touchend: e => this._touches(e),
            touchcancel: e => this._touches(e),
            blur: () => {
                for (const c of this._held) this._edgeUp.add(c);
                for (const c of this._virtual) this._edgeUp.add(c);
                this._held.clear(); this._virtual.clear(); this._prevPad.clear();
            },
            contextmenu: e => { if (this.config.noContextMenu) e.preventDefault(); },
            pointerlockchange: () => { this.pointer.locked = !!document.pointerLockElement; }
        };
        window.addEventListener('keydown', h.keydown);
        window.addEventListener('keyup', h.keyup);
        window.addEventListener('mousedown', h.mousedown);
        window.addEventListener('mouseup', h.mouseup);
        window.addEventListener('mousemove', h.mousemove);
        window.addEventListener('wheel', h.wheel, { passive: true });
        for (const t of ['touchstart', 'touchmove', 'touchend', 'touchcancel']) window.addEventListener(t, h[t], { passive: true });
        window.addEventListener('blur', h.blur);
        window.addEventListener('contextmenu', h.contextmenu);
        document.addEventListener('pointerlockchange', h.pointerlockchange);
    }

    _touches(e) {
        const prev = new Map(this.touches.map(t => [t.id, t]));
        this.touches = [...e.touches].map(t => {
            const p = prev.get(t.identifier);
            return { id: t.identifier, x: t.clientX, y: t.clientY, startX: p ? p.startX : t.clientX, startY: p ? p.startY : t.clientY };
        });
    }

    /** Remove every listener (the game is torn down). */
    dispose() {
        const h = this._handlers;
        if (!h) return;
        for (const t of ['keydown', 'keyup', 'mousedown', 'mouseup', 'mousemove', 'wheel', 'touchstart', 'touchmove', 'touchend', 'touchcancel', 'blur', 'contextmenu']) window.removeEventListener(t, h[t]);
        document.removeEventListener('pointerlockchange', h.pointerlockchange);
        this._handlers = null;
    }
}

