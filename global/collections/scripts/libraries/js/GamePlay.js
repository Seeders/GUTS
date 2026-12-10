/**
 * A test harness in the page: window.GUTS_PLAY (client only). A game opts in by listing "GamePlay" in
 * game.json libraries. A script (or an agent driving the browser) freezes the game, plays it in exact
 * slices of ticks with chosen inputs, and reads back what happened:
 *
 *   GUTS_PLAY.freeze()                                    stop the clock (frames keep drawing); the readout
 *   await GUTS_PLAY.step(1500, { down: ['KeyW'] })       hold W for exactly 90 ticks at 60 Hz, freeze, readout
 *   await GUTS_PLAY.step(16, { down: ['KeyW', 'Digit2'] })   one tick more with 2 tapped (W stays held)
 *   await GUTS_PLAY.step(500, { look: { dx: 200 } })     mouse look: 200 px spread evenly over the slice
 *   GUTS_PLAY.state()                                     the readout now
 *   GUTS_PLAY.unfreeze()                                  real time and real devices again
 *
 * step(ms, inputs, { realtime }) runs round(ms / tick) ticks (at least one), as fast as the display frame
 * budget allows (game seconds in a fraction of a second), or at real pace with { realtime: true }. Each
 * tick is followed by one frame (onFrame once a tick), so a slice comes out the same at any speed.
 * inputs (GameInput's inject): { down: [codes], actions: { name: true }, axes: { name: -1..1 },
 *   pointer: { dx, dy, wheel }, look: { dx, dy }, pad: { LX, LY, RX, RY, LT, RT } }
 * Codes held in one step and the next stay held (no new press); left out of the next, they read released.
 * pointer and look are totals for the whole slice; wheel lands on the first tick.
 *
 * Readout: { tick, now } plus what every enabled system's playState() returns (merged; each system picks
 * its own keys). Games without game.input (no GameInput library) still freeze and step; their keys are
 * sent as keydown / keyup events on window at the slice's first tick, which raw listeners pick up.
 *
 * Load the page with ?gutsplay to be frozen from the first tick (a run that must repeat starts there).
 *
 * seed(n) makes Math.random a seeded generator inside stepped ticks (and their frames) until unseed(), so
 * a run with the same start, inputs and seed comes out the same. Frames drawn while frozen keep the real
 * Math.random, so how long a script waits between steps never moves the sequence. (What reads
 * performance.now() or the network still varies.) seeded(fn) runs fn with it in force: a click that
 * starts a level, say.
 */
class GamePlay {
    constructor(game) {
        this.game = game;
        this.frozen = false;
        this._scale = 1;
        this._sent = new Set();          // (no game.input) codes sent down as events
        this._rng = null;                // seed(): the seeded generator, in force inside stepped ticks
        this._real = null;
        // ?gutsplay in the page's address: frozen from the first tick, so a scripted run starts from the same
        // state however long the page took to load (nothing has ticked on a title screen in the meantime)
        if (typeof location !== 'undefined' && /[?&]gutsplay(=|&|$)/.test(location.search)) this.freeze();
    }

    get engine() { return this.game.app; }

    /** Stop the clock and take the devices away; frames keep drawing. The readout. */
    freeze() {
        if (!this.frozen) {
            this._scale = this.game.time.scale || 1;
            this.game.time.scale = 0;
            this.game.input?.inject({});
            this.frozen = true;
        }
        return this.state();
    }

    /** Back to real time and the real devices. */
    unfreeze() {
        if (!this.frozen) return this.state();
        this._sendKeys([]);
        this.game.input?.inject(null);
        this.game.time.scale = this._scale;
        this.engine?.resetAccumulator?.();
        this.frozen = false;
        return this.state();
    }

    /** Play ms of game time with these inputs held, then freeze again. Resolves to the readout. */
    async step(ms = 250, inputs = {}, { realtime = false } = {}) {
        if (!this.engine?.stepTicks) throw new Error('[GUTS_PLAY] this engine cannot step (a client Engine is needed)');
        this.freeze();
        const dt = this.game.time.dt || 1 / 60;
        const n = Math.max(1, Math.round(ms / 1000 / dt));
        const input = this.game.input;
        const down = Array.isArray(inputs.down) ? inputs.down : Object.keys(inputs.down || {}).filter(k => inputs.down[k]);
        const p = inputs.pointer || {}, l = inputs.look || {};
        const per = { pdx: (p.dx || 0) / n, pdy: (p.dy || 0) / n, ldx: (l.dx || 0) / n, ldy: (l.dy || 0) / n };
        await this.engine.stepTicks(n, {
            realtime,
            beforeTick: (i) => {
                if (input) {
                    input.inject({
                        down, actions: inputs.actions, axes: inputs.axes, pad: inputs.pad,
                        pointer: { dx: per.pdx, dy: per.pdy, wheel: i === 0 ? (p.wheel || 0) : 0 },
                        look: { dx: per.ldx, dy: per.ldy }
                    });
                } else if (i === 0) this._sendKeys(down);
                if (this._rng) { this._real = Math.random; Math.random = this._rng; }
            },
            afterTick: () => { if (this._real) { Math.random = this._real; this._real = null; } }
        });
        return this.state();
    }

    /** The readout: the clock, and every enabled system's playState() merged. */
    state() {
        const g = this.game, out = { tick: g.time?.tick ?? g.tickCount, now: +(g.time?.now ?? 0).toFixed(3), frozen: this.frozen };
        for (const sys of g.systems || []) {
            if (!sys.enabled || typeof sys.playState !== 'function') continue;
            try { Object.assign(out, sys.playState()); } catch (e) { out[`${sys.constructor.name}Error`] = String(e?.message || e); }
        }
        return out;
    }

    /** Math.random from a seed (mulberry32) inside stepped ticks, until unseed(). */
    seed(n = 1) {
        let a = n >>> 0;
        this._rng = () => {
            a = (a + 0x6D2B79F5) >>> 0;
            let t = a;
            t = Math.imul(t ^ (t >>> 15), t | 1);
            t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
        };
    }

    unseed() { this._rng = null; }

    /** Run fn with the seeded Math.random in force (a click that starts a level, rolled from the seed). */
    seeded(fn) {
        if (!this._rng) return fn();
        const real = Math.random;
        Math.random = this._rng;
        try { return fn(); } finally { Math.random = real; }
    }

    /** (no game.input) keydown for codes newly held, keyup for codes let go, as events on window. */
    _sendKeys(codes) {
        if (typeof window === 'undefined') return;
        const want = new Set(codes);
        for (const c of this._sent) if (!want.has(c)) window.dispatchEvent(new KeyboardEvent('keyup', { code: c, key: GamePlay.keyOf(c), bubbles: true }));
        for (const c of want) if (!this._sent.has(c)) window.dispatchEvent(new KeyboardEvent('keydown', { code: c, key: GamePlay.keyOf(c), bubbles: true }));
        this._sent = want;
    }

    /** A KeyboardEvent.key for a code: KeyW -> w, Digit2 -> 2, Space -> ' ', others as named. */
    static keyOf(code) {
        if (/^Key[A-Z]$/.test(code)) return code.slice(3).toLowerCase();
        if (/^Digit\d$/.test(code)) return code.slice(5);
        if (code === 'Space') return ' ';
        return code.replace(/(Left|Right)$/, '');
    }
}
