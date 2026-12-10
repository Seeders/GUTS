// GUTS desktop shell (Electron) for Steam builds. `guts steam build|run` copies this file, preload.js and
// shell.json (made from the game's desktop/steam.json) into the game's desktop/ folder; edit them here, not there.
//
// Serves the built web game (web/) from app://game so saves (localStorage) live under one stable origin, starts
// fullscreen (F11 / Alt+Enter toggle, remembered), and talks to Steam through steamworks.js when Steam is running.
// The page reaches the shell only through window.desktop (preload.js); GUTS's GameSteam library wraps it.
const { app, BrowserWindow, protocol, net, shell, Menu, ipcMain } = require('electron');
const path = require('path'), fs = require('fs'), url = require('url');

const WEB = path.join(__dirname, 'web');
const DEV = !app.isPackaged;
const CONFIG = (() => { try { return JSON.parse(fs.readFileSync(path.join(__dirname, 'shell.json'), 'utf8')); } catch (e) { return {}; } })();
const TITLE = CONFIG.productName || 'GUTS game';

// ---- Steam ----
// App id: STEAM_APP_ID, else steam_appid.txt next to the exe (dev), else shell.json's appId. A packaged build with a
// real app id that was started outside Steam relaunches through Steam (Valve's rule for released games); 480 is
// Valve's shared test app (Spacewar), never relaunched.
let steam = null, steamError = '';
function steamAppId() {
    if (process.env.STEAM_APP_ID) return +process.env.STEAM_APP_ID;
    for (const dir of [path.dirname(process.execPath), process.cwd(), __dirname]) {
        try { const id = parseInt(fs.readFileSync(path.join(dir, 'steam_appid.txt'), 'utf8'), 10); if (id) return id; } catch (e) { /* none here */ }
    }
    return +CONFIG.appId || 0;
}
try {
    const steamworks = require('steamworks.js');
    const id = steamAppId();
    if (!DEV && id && id !== 480 && steamworks.restartAppIfNecessary(id)) { app.exit(0); return; }
    steam = id ? steamworks.init(id) : steamworks.init();   // no id: launched by Steam, which passes it
    steamworks.electronEnableSteamOverlay();
    console.log(`[steam] ready: app ${steam.utils.getAppId()} as ${steam.localplayer.getName()}`);
} catch (e) {
    steam = null; steamError = e.message;
    console.log('[steam] not available:', e.message);
}

// Every Steam call the page can make (preload.js sends them synchronously: all are quick local calls).
// Anything that fails answers null, so the game never breaks over Steam.
const steamCalls = {
    info: () => steam ? { ok: true, appId: steam.utils.getAppId(), name: steam.localplayer.getName(), steamId: String(steam.localplayer.getSteamId().steamId64),
        language: steam.apps.currentGameLanguage(), deck: steam.utils.isSteamRunningOnSteamDeck(), cloud: steam.cloud.isEnabledForAccount() && steam.cloud.isEnabledForApp() }
        : { ok: false, error: steamError },
    unlock: id => steam.achievement.activate(id) && steam.stats.store(),
    isUnlocked: id => steam.achievement.isActivated(id),
    clear: id => steam.achievement.clear(id) && steam.stats.store(),
    getStat: name => steam.stats.getInt(name),
    setStat: (name, v) => steam.stats.setInt(name, Math.round(v)),
    storeStats: () => steam.stats.store(),
    resetStats: achievementsToo => steam.stats.resetAll(!!achievementsToo) && steam.stats.store(),
    cloudSave: (name, text) => steam.cloud.writeFile(name, text),
    cloudLoad: name => steam.cloud.fileExists(name) ? steam.cloud.readFile(name) : null,
    cloudDelete: name => steam.cloud.deleteFile(name),
    cloudList: () => steam.cloud.listFiles().map(f => ({ name: f.name, size: Number(f.size) })),
    presence: (key, value) => { steam.localplayer.setRichPresence(key, value == null ? null : String(value)); return true; },
    overlayUrl: u => { if (/^https?:/.test(u)) steam.overlay.activateToWebPage(u); return true; }
};
ipcMain.on('steam', (e, op, ...args) => {
    if (op === 'info') { e.returnValue = steamCalls.info(); return; }
    try { e.returnValue = steam && steamCalls[op] ? steamCalls[op](...args) ?? null : null; }
    catch (err) { console.log(`[steam] ${op} failed:`, err.message); e.returnValue = null; }
});
ipcMain.on('quit', () => app.quit());

// ---- window settings (fullscreen or not), kept in the user data folder ----
const SETTINGS = path.join(app.getPath('userData'), 'window.json');
const loadSettings = () => { try { return JSON.parse(fs.readFileSync(SETTINGS, 'utf8')); } catch (e) { return { fullscreen: CONFIG.fullscreen !== false }; } };
const saveSettings = s => { try { fs.writeFileSync(SETTINGS, JSON.stringify(s)); } catch (e) { /* read-only: never mind */ } };

protocol.registerSchemesAsPrivileged([{ scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } }]);

if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
function createWindow() {
    const s = loadSettings(), w = CONFIG.window || {};
    win = new BrowserWindow({
        width: w.width || 1600, height: w.height || 900, minWidth: w.minWidth || 960, minHeight: w.minHeight || 540,
        fullscreen: !!s.fullscreen, backgroundColor: CONFIG.background || '#000000', show: false,
        title: TITLE, autoHideMenuBar: true,
        icon: path.join(__dirname, 'icon.png'),
        webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, devTools: DEV, backgroundThrottling: false }
    });
    Menu.setApplicationMenu(null);
    win.once('ready-to-show', () => win.show());
    win.loadURL('app://game/index.html');

    // F11 / Alt+Enter toggle fullscreen; Ctrl+Shift+I opens dev tools in development only
    win.webContents.on('before-input-event', (e, input) => {
        if (input.type !== 'keyDown') return;
        if (input.key === 'F11' || (input.key === 'Enter' && input.alt)) {
            e.preventDefault();
            const full = !win.isFullScreen(); win.setFullScreen(full); saveSettings({ ...loadSettings(), fullscreen: full });
        } else if (DEV && input.key === 'I' && input.control && input.shift) win.webContents.toggleDevTools();
    });
    // links open in the real browser; the game never navigates away
    win.webContents.setWindowOpenHandler(({ url: u }) => { if (/^https?:/.test(u)) shell.openExternal(u); return { action: 'deny' }; });
    win.webContents.on('will-navigate', (e, u) => { if (!u.startsWith('app://game/')) { e.preventDefault(); if (/^https?:/.test(u)) shell.openExternal(u); } });
    win.on('closed', () => { win = null; });

    // smoke test: GUTS_SHOT=<png> [GUTS_SHOT_WAIT=ms] [GUTS_SHOT_JS=<expression>] -> after the wait, print what Steam
    // and the page say (and the expression's value), save a screenshot, quit
    if (process.env.GUTS_SHOT) win.webContents.once('did-finish-load', () => setTimeout(async () => {
        const probe = `({ desktop: typeof window.desktop, steam: window.desktop && window.desktop.steam.info(), gameSteam: !!(window.APP && window.APP.gameInstance && window.APP.gameInstance.steam && window.APP.gameInstance.steam.available),
            errors: (window.__gutsErrors || []).slice(0, 5)${process.env.GUTS_SHOT_JS ? `, js: (() => { try { return ${process.env.GUTS_SHOT_JS}; } catch (e) { return 'threw: ' + e.message; } })()` : ''} })`;
        try { console.log('[shot]', JSON.stringify(await win.webContents.executeJavaScript(probe))); } catch (e) { console.log('[shot] probe failed:', e.message); }
        fs.writeFileSync(process.env.GUTS_SHOT, (await win.webContents.capturePage()).toPNG());
        console.log('[shot] saved', process.env.GUTS_SHOT);
        app.quit();
    }, +process.env.GUTS_SHOT_WAIT || 9000));
    if (process.env.GUTS_SHOT) win.webContents.on('console-message', (...a) => { const d = a[0] && a[0].level !== undefined ? a[0] : { level: a[1], message: a[2] };
        if (d.level === 'error' || d.level === 3) console.log('[page error]', d.message); });
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

app.whenReady().then(() => {
    // app://game/<path> -> web/<path>; nothing outside web/ is reachable
    protocol.handle('app', req => {
        const p = decodeURIComponent(new URL(req.url).pathname);
        const file = path.normalize(path.join(WEB, p));
        if (!file.startsWith(WEB)) return new Response('Not found', { status: 404 });
        return net.fetch(url.pathToFileURL(file).toString());
    });
    createWindow();
});

app.on('window-all-closed', () => app.quit());
