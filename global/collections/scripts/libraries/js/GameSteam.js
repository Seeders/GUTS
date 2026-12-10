/**
 * Steam for GUTS games: game.steam (client only). A game opts in by listing "GameSteam" in game.json
 * libraries. In the desktop build (`guts steam build`, the Electron shell in GUTS/desktop) the calls reach
 * Steam through steamworks.js; in a browser, on itch or with Steam closed, every call does nothing and
 * answers false/null, so the same game code runs everywhere.
 *
 *   game.steam.available                  true when the desktop shell is talking to a running Steam
 *   game.steam.desktop                    true in the desktop build at all (show a Quit button: game.steam.quit())
 *   game.steam.user                       { name, steamId, language, deck } or null
 *   game.steam.unlock('ACH_WIN_ONE')      achievement api names from the Steamworks partner site
 *   game.steam.isUnlocked(id) / clear(id)
 *   game.steam.stat('runs')               an int stat (null when unknown)
 *   game.steam.setStat('runs', 3)         set; stored with storeStats(), or within a second on its own
 *   game.steam.addStat('runs', 1)
 *   game.steam.cloud.save('save1.json', text) / load(name) / remove(name) / list()   Steam Cloud files
 *   game.steam.presence('In the dining car')   rich presence text friends see (needs the "status" key
 *                                              unless the app has a localized steam_display token)
 *   game.steam.openUrl('https://...')     a page in the Steam overlay (else the browser)
 *
 * Saves: localStorage already persists in the desktop build (one stable app:// origin). Steam Cloud is for
 * carrying them between machines: the save system writes both, and on load prefers the newer.
 */
class GameSteam {
    constructor(game) {
        this.game = game;
        const desktop = typeof window !== 'undefined' ? window.desktop : null;
        this.bridge = desktop && desktop.steam ? desktop.steam : null;
        this.desktop = !!desktop;
        let info = null;
        try { info = this.bridge ? this.bridge.info() : null; } catch (e) { info = null; }
        this.info = info;
        this.available = !!(info && info.ok);
        this.user = this.available ? { name: info.name, steamId: info.steamId, language: info.language, deck: !!info.deck } : null;
        this.cloudEnabled = this.available && !!info.cloud;
        this._storeTimer = null;
        const call = (op, ...args) => { if (!this.available) return null; try { return this.bridge[op](...args); } catch (e) { return null; } };
        this._call = call;
        this.cloud = {
            save: (name, text) => this.cloudEnabled ? !!call('cloudSave', name, String(text)) : false,
            load: name => this.cloudEnabled ? call('cloudLoad', name) : null,
            remove: name => this.cloudEnabled ? !!call('cloudDelete', name) : false,
            list: () => (this.cloudEnabled && call('cloudList')) || []
        };
    }

    unlock(id) { return !!this._call('unlock', id); }
    isUnlocked(id) { return !!this._call('isUnlocked', id); }
    clear(id) { return !!this._call('clear', id); }

    stat(name) { return this._call('getStat', name); }
    setStat(name, value) {
        const ok = !!this._call('setStat', name, value);
        if (ok && !this._storeTimer) this._storeTimer = setTimeout(() => this.storeStats(), 1000);
        return ok;
    }
    addStat(name, by = 1) { return this.setStat(name, (this.stat(name) || 0) + by); }
    storeStats() { clearTimeout(this._storeTimer); this._storeTimer = null; return !!this._call('storeStats'); }

    presence(text, key = 'status') { return !!this._call('presence', key, text); }
    openUrl(url) {
        if (this.available && this._call('overlayUrl', url)) return true;
        if (typeof window !== 'undefined') window.open(url, '_blank');
        return false;
    }
    quit() { if (this.desktop) window.desktop.quit(); }
}
