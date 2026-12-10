class Engine extends BaseEngine {
    static MAX_DEBT = 0.25;     // seconds of owed ticks past which the loop drops them (gameLoop)
    static STEP_BUDGET_MS = 12; // a test harness's fast steps: ticks run per display frame until this is spent (stepTicks)

    constructor(target) {
        super();
        this.applicationTarget = document.getElementById(target);
        this.isServer = false;
        this.tickRate = 1 / 20; // 20 TPS
        this.lastTick = 0;
        const urlParams = new URLSearchParams(window.location.search);
        this.serverMode = urlParams.get('isServer');
        this.services = new Map();
        window.APP = this;
    }

    async init(projectName) {
        this.currentProjectName = projectName;
        this.collections = await this.loadCollections();
        if (!this.collections) {
            console.error("Failed to load game configuration");
            return;
        }

        let projectConfig = this.collections.configs.game;

        // Show the app container
        this.applicationTarget.style.display = '';

        // Create game instance
        this.gameInstance = new GUTS[projectConfig.appLibrary](this);

        // Run loader (loaders call game.init() themselves)
        const loader = new GUTS[projectConfig.appLoaderLibrary](this.gameInstance);
        await loader.load();

        // Allow game config to override tick rate (default is 20 TPS)
        if (projectConfig.tickRate) {
            this.tickRate = 1 / projectConfig.tickRate;
            // Also update the game's fixed delta time to match
            if (this.gameInstance && this.gameInstance.FIXED_DELTA_TIME !== undefined) {
                this.gameInstance.FIXED_DELTA_TIME = this.tickRate;
            }
            if (this.gameInstance?.time) this.gameInstance.time.dt = this.tickRate;
        }

        this.start();
    }

    getCurrentProject(){ 
        return this.currentProjectName;
    }

    getResourcesPath(){
        if(window){
            // Directory of the current page + 'resources/'. Handles '/',
            // '/index.html', and subdirectory hosting alike — the old
            // replace('index.html') broke when the page was served at '/'
            // (nothing to replace → the resources/ prefix was lost and
            // every texture/model request 404'd).
            const dir = window.location.pathname.replace(/[^/]*$/, '');
            return dir + 'resources/';
        }
        return "resources/";
    }

    async loadCollections() {

        // Use compiled collections from webpack build
        if (window.COMPILED_GAME?.collections) {
            return window.COMPILED_GAME.collections;
        }

        // No collections available
        console.warn('No collections found in COMPILED_GAME');
        return {};
    }

    hideLoadingScreen() {
        document.body.style = "";
        requestAnimationFrame(() => {
            this.applicationTarget.style = '';
        });
    }
    async gameLoop() {
        if (!this.running) return;
        // One pass at a time, one frame booked at a time: a pass still awaiting its tick when the
        // tab is hidden and shown again used to book a second requestAnimationFrame chain (every
        // frame then drew twice).
        this.animationFrameId = null;
        if (this._inLoop) return;
        this._inLoop = true;
        try { await this._loopPass(); } finally { this._inLoop = false; }
        if (this.useRAF && this.running) this._bookFrame();
    }

    _bookFrame() {
        if (!this.animationFrameId) this.animationFrameId = requestAnimationFrame(() => this.gameLoop());
    }

    async _loopPass() {

        const now = this.getCurrentTime();
        const deltaTime = (now - this.lastTick) / 1000;
        this.lastTick = now;
        const game = this.gameInstance;

        // A test harness's steps (stepTicks: the GamePlay library) run instead of the clock
        if (this._step) return this._runStep(deltaTime);

        // Ticks per real second, as a multiple of the tick rate: game.time.scale (0.5 slow motion,
        // 2 fast-forward, 0 frozen), times the older game.state.battleSpeed. The sim step stays
        // tickRate, so a faster or slower game is still deterministic.
        const speed = (game?.time?.scale ?? 1) * (game?.state?.battleSpeed || 1);
        let ticksProcessed = 0;
        let tickInterval = this.tickRate;

        if (speed > 0) {
            // Always accumulate time for fixed timestep
            this.accumulator += deltaTime;
            tickInterval = this.tickRate / speed;
            const maxTicksPerFrame = Math.max(1, Math.ceil(3 * speed));
            // A stall (a long first frame, a GPU upload) is not paid back: at 3 ticks a frame, each one
            // rendering, seconds owed would mean minutes of triple work. Small slips still catch up.
            if (this.accumulator > Math.max(Engine.MAX_DEBT, 2 * tickInterval)) this.accumulator = tickInterval;

            // only the frame's last tick is drawn (BaseECSGame: drawThisTick)
            const ticks = Math.min(maxTicksPerFrame, Math.floor(this.accumulator / tickInterval));
            while (this.accumulator >= tickInterval && ticksProcessed < maxTicksPerFrame) {
                if (game) game.drawThisTick = ticksProcessed >= ticks - 1;
                await this.tick();
                this.accumulator -= tickInterval;
                ticksProcessed++;
            }
        } else {
            this.accumulator = 0;
        }

        // Every displayed frame, ticks or not: systems' onFrame(frameDt, alpha) (BaseECSGame.runFrame)
        if (game?.runFrame && this.useRAF) {
            const alpha = speed > 0 ? Math.min(1, Math.max(0, this.accumulator / tickInterval)) : 1;
            game.runFrame(Math.min(deltaTime, 0.1), alpha);
        }
    }

    /**
     * Run exactly n ticks for a test harness (the GamePlay library, window.GUTS_PLAY), whatever the clock says,
     * then resolve. Each tick is followed by one frame (runFrame with frameDt = the tick, alpha 1), so what
     * systems do in onFrame happens once a tick too and a run is the same at any speed. As many ticks a
     * display frame as fit in STEP_BUDGET_MS (fast: game seconds in a fraction of one), or with
     * { realtime: true } one per tick of real time. beforeTick(i) runs before tick i (0..n-1), afterTick(i)
     * after it and its frame.
     */
    stepTicks(n, { realtime = false, beforeTick = null, afterTick = null } = {}) {
        if (this._step) return Promise.reject(new Error('[Engine] stepTicks: a step is already running'));
        n = Math.max(0, Math.floor(n));
        if (!n) return Promise.resolve(0);
        return new Promise(resolve => { this._step = { n, i: 0, realtime, beforeTick, afterTick, resolve, acc: 0 }; });
    }

    async _runStep(deltaTime) {
        const s = this._step, game = this.gameInstance, t0 = performance.now();
        if (s.realtime) s.acc = Math.min(s.acc + deltaTime, 3 * this.tickRate);
        while (s.i < s.n) {
            if (s.realtime) { if (s.acc < this.tickRate) break; s.acc -= this.tickRate; }
            else if (s.i > 0 && performance.now() - t0 > Engine.STEP_BUDGET_MS) break;
            if (s.beforeTick) s.beforeTick(s.i);
            try {
                if (game) game.drawThisTick = true;
                await this.tick();
                if (game?.runFrame) game.runFrame(this.tickRate, 1);
            } finally {
                if (s.afterTick) s.afterTick(s.i);
            }
            s.i++;
        }
        if (s.i >= s.n) {
            this._step = null;
            this.accumulator = 0;
            s.resolve(s.n);
        }
    }

    /**
     * Reset the accumulator to prevent catchup after sync
     */
    resetAccumulator() {
        this.accumulator = 0;
        this.lastTick = this.getCurrentTime();
    }

    handleVisibilityChange() {
        if (document.hidden) {
            // Tab is hidden - switch to setInterval
            this.useRAF = false;
            if (this.animationFrameId) {
                cancelAnimationFrame(this.animationFrameId);
                this.animationFrameId = null;
            }
            // game.json "pauseWhenHidden": true stops the game while the tab is hidden (a
            // single-player game: no battery spent on a game nobody sees). Otherwise it keeps
            // running in the background on a timer (online games must keep up with the server).
            if (this.collections?.configs?.game?.pauseWhenHidden) {
                if (this.gameInstance?.triggerEvent) this.gameInstance.triggerEvent('onTabHidden');
                return;
            }
            this.intervalId = setInterval(() => this.gameLoop(), 16);
        } else {
            // Tab is visible - switch to requestAnimationFrame
            this.useRAF = true;
            if (this.intervalId) {
                clearInterval(this.intervalId);
                this.intervalId = null;
            }
            // Back from a pause while hidden: time spent away is not owed
            if (this.collections?.configs?.game?.pauseWhenHidden) this.resetAccumulator();
            // Notify game that tab became visible (for catchup handling)
            if (this.gameInstance?.triggerEvent) {
                this.gameInstance.triggerEvent('onTabVisible');
            }
            this._bookFrame();
        }
    }

    async tick() {
        // Update all active game rooms
        if (this.gameInstance && this.gameInstance.update) {
            await this.gameInstance.update(this.tickRate);        
        }
        
    }
    start() {
        super.start();
        this.lastTick = this.getCurrentTime();
        this.useRAF = true;

        // Listen for tab visibility changes
        this.visibilityHandler = () => this.handleVisibilityChange();
        document.addEventListener('visibilitychange', this.visibilityHandler);

        // Start with requestAnimationFrame
        this._bookFrame();
        requestAnimationFrame(() => {
            this.hideLoadingScreen();
        });
    }

    stop() {
        super.stop();
        if (this.animationFrameId) {
            cancelAnimationFrame(this.animationFrameId);
            this.animationFrameId = null;
        }
        if (this.intervalId) {
            clearInterval(this.intervalId);
            this.intervalId = null;
        }
        if (this.visibilityHandler) {
            document.removeEventListener('visibilitychange', this.visibilityHandler);
            this.visibilityHandler = null;
        }
    }
    getCurrentTime() {
        return performance.now();
    }

    addService(key, serviceInstance) {
        if(!this.services.get(key)){
            this.services.set(key, serviceInstance);
        } else {
            console.warn('duplicate service key', key);
        }
    }
}