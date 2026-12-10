// GUTS desktop shell: the page's only bridge to the shell (copied into the game's desktop/ by `guts steam`).
//   window.desktop.quit()             close the game (show a Quit button only when window.desktop exists)
//   window.desktop.steam.<op>(...)    a Steam call answered by main.js (see steamCalls there); null when Steam is off
// Games use GUTS's GameSteam library (game.steam) rather than calling this directly.
const { contextBridge, ipcRenderer } = require('electron');
const call = op => (...args) => ipcRenderer.sendSync('steam', op, ...args);
const ops = ['info', 'unlock', 'isUnlocked', 'clear', 'getStat', 'setStat', 'storeStats', 'resetStats',
    'cloudSave', 'cloudLoad', 'cloudDelete', 'cloudList', 'presence', 'overlayUrl'];
contextBridge.exposeInMainWorld('desktop', {
    quit: () => ipcRenderer.send('quit'),
    steam: Object.fromEntries(ops.map(op => [op, call(op)]))
});
