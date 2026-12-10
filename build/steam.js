/**
 * guts steam: a Windows desktop build of a GUTS game for Steam (an Electron shell around the web build, with
 * steamworks.js for achievements, stats, Steam Cloud, rich presence and the overlay), and its upload.
 *
 *   guts steam init                 make desktop/ in the game: steam.json, package.json, .gitignore; npm install
 *   guts steam build                web build of the LAST COMMIT + shell, packaged -> desktop/out/<exeName>-win32-x64/
 *   guts steam build --web-only     only desktop/web/ (what `run` needs); --working as for run
 *   guts steam run                  web-only build, then the game in Electron (app id: steam.json, or 480 if none)
 *       --working                   use the working folder instead of the last commit (builds dist/ in place)
 *       --shot <png>                smoke test: print what Steam says, save a screenshot after --wait ms, quit
 *   guts steam upload               packaged build -> Steam with steamcmd (SteamPipe); needs appId + depotId
 *       --branch <name>             set the build live on that beta branch (never the default branch: do that
 *                                   on the partner site)
 *       --desc <text>               build description (default: the commit)
 *       --dry                       write the build scripts and print the command only
 *
 * The game's desktop/steam.json:
 *   appId, depotId          from the Steamworks partner site (0 until there is one; run then uses 480, Spacewar)
 *   productName, exeName, version, company
 *   background, fullscreen, window { width, height, minWidth, minHeight }
 *   files                   what the page loads, relative to the game (default index.html, dist/client, favicon.ico)
 *   fonts                   folder in desktop/ holding fonts.css + font files: Google Fonts links are swapped for it
 *   buildAccount            the Steam account steamcmd logs in as (or STEAM_BUILD_USER)
 * desktop/icon.png (window) and desktop/icon.ico (exe) are the game's own.
 *
 * The Steamworks SDK (for steamcmd): STEAMWORKS_SDK=<the sdk folder>, else the newest steamworks_sdk_*.zip in
 * Downloads is unpacked once into %LOCALAPPDATA%/GUTS/. The SDK is Valve's and is never copied into a repo.
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync, spawn } = require('child_process');
const { GUTS_ROOT } = require('./paths');

const SHELL_DIR = path.join(GUTS_ROOT, 'desktop');
const VERSIONS = { electron: '45.3.2', packager: '20.3.0', steamworks: '0.4.0' };
const TEST_APP_ID = 480;
const WIN = process.platform === 'win32';
const NPM = WIN ? 'npm.cmd' : 'npm';
// Windows' own tar (bsdtar: reads zip too); Git Bash's GNU tar on PATH takes C:\... for a remote host
const TAR = WIN ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe') : 'tar';

const argv = process.argv.slice(2);
const flag = f => argv.includes(f);
const flagValue = f => { const i = argv.indexOf(f); return i !== -1 ? argv[i + 1] : undefined; };
const die = msg => { console.error(`\n❌ ${msg}\n`); process.exit(1); };
const run = (cmd, args, opts = {}) => {
    const r = spawnSync(cmd, args, { stdio: 'inherit', shell: WIN && /\.cmd$/.test(cmd), ...opts });
    if (r.status !== 0) die(`${cmd} ${args.join(' ')} failed (${r.error ? r.error.message : 'exit ' + r.status})`);
    return r;
};

const game = process.cwd();
const desk = path.join(game, 'desktop');
const sub = argv[0];
if (['init', 'build', 'run', 'upload'].includes(sub) && !fs.existsSync(path.join(game, 'collections', 'settings', 'configs', 'game.json'))) die('no GUTS project here (run guts steam in the game folder)');

function usage() {
    console.log(fs.readFileSync(__filename, 'utf8').match(/\/\*\*([\s\S]*?)\*\//)[1].replace(/^ \* ?/gm, ''));
    process.exit(sub && sub !== 'help' ? 1 : 0);
}

function readConfig() {
    const f = path.join(desk, 'steam.json');
    if (!fs.existsSync(f)) die('no desktop/steam.json: run guts steam init first');
    const c = JSON.parse(fs.readFileSync(f, 'utf8'));
    const title = c.productName || path.basename(game);
    return { appId: 0, depotId: 0, version: '1.0.0', company: '', background: '#000000', fullscreen: true, window: {},
        files: ['index.html', 'dist/client', 'favicon.ico'], fonts: '', buildAccount: '',
        ...c, productName: title, exeName: c.exeName || title.replace(/[^A-Za-z0-9]+/g, '') };
}

// ---- init ----

function init() {
    fs.mkdirSync(desk, { recursive: true });
    const name = path.basename(game);
    const title = name.replace(/([a-z])([A-Z])/g, '$1 $2');
    const steamJson = path.join(desk, 'steam.json');
    if (!fs.existsSync(steamJson)) {
        fs.writeFileSync(steamJson, JSON.stringify({ appId: 0, depotId: 0, productName: title, exeName: name, version: '1.0.0', company: '',
            background: '#000000', fullscreen: true, window: { width: 1600, height: 900, minWidth: 960, minHeight: 540 },
            files: ['index.html', 'dist/client', 'favicon.ico'], fonts: '', buildAccount: '' }, null, 4) + '\n');
        console.log('wrote desktop/steam.json (fill in productName; appId/depotId once Steam gives them)');
    }
    writePackageJson(readConfig());
    const ignore = path.join(desk, '.gitignore');
    const lines = ['node_modules/', 'out/', 'web/', 'steampipe/', 'main.js', 'preload.js', 'shell.json', 'steam_appid.txt'];
    const have = fs.existsSync(ignore) ? fs.readFileSync(ignore, 'utf8').split(/\r?\n/) : [];
    const add = lines.filter(l => !have.includes(l));
    if (add.length) fs.writeFileSync(ignore, [...have.filter(Boolean), '# made by guts steam', ...add].join('\n') + '\n');
    for (const icon of ['icon.png', 'icon.ico']) if (!fs.existsSync(path.join(desk, icon))) console.log(`add desktop/${icon} (the ${icon.endsWith('ico') ? 'exe' : 'window'} icon)`);
    console.log('installing Electron, the packager and steamworks.js in desktop/ ...');
    run(NPM, ['install', '--no-audit', '--no-fund'], { cwd: desk });
    console.log('\nready: guts steam run');
}

function writePackageJson(c) {
    const f = path.join(desk, 'package.json');
    const old = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
    const pkg = {
        name: c.exeName.toLowerCase().replace(/[^a-z0-9-]+/g, '-'), productName: c.productName, version: c.version, private: true,
        description: `${c.productName}: desktop (Steam) build, made by guts steam`, main: 'main.js',
        dependencies: { 'steamworks.js': VERSIONS.steamworks, ...(old.dependencies || {}) },
        devDependencies: { electron: VERSIONS.electron, '@electron/packager': VERSIONS.packager, ...(old.devDependencies || {}) }
    };
    const text = JSON.stringify(pkg, null, 4) + '\n';
    if (!fs.existsSync(f) || fs.readFileSync(f, 'utf8') !== text) fs.writeFileSync(f, text);
}

// ---- build ----

function shortHead() {
    const r = spawnSync('git', ['-C', game, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8' });
    return r.status === 0 ? r.stdout.trim() : 'working';
}

/** The web build in desktop/web/ (+ the shell beside it), and unless webOnly the packaged app. */
function build({ webOnly = false, working = false } = {}) {
    const c = readConfig();
    if (!fs.existsSync(path.join(desk, 'node_modules', 'electron'))) die('desktop/node_modules is missing: run guts steam init');
    writePackageJson(c);

    // 1. the game's web build: the last commit, built fresh in a temp folder (or the working folder with --working)
    let src = game, work = null, link = null;
    if (!working) {
        work = fs.mkdtempSync(path.join(os.tmpdir(), 'guts-steam-'));
        src = path.join(work, 'src'); fs.mkdirSync(src);
        console.log(`exporting ${shortHead()} of ${path.basename(game)}`);
        const tar = path.join(work, 'head.tar');
        run('git', ['-C', game, 'archive', '--format=tar', '-o', tar, 'HEAD']);
        run(TAR, ['-xf', tar, '-C', src]);
        link = path.join(src, 'node_modules');
        if (fs.existsSync(path.join(game, 'node_modules'))) fs.symlinkSync(path.join(game, 'node_modules'), link, 'junction');
    } else console.log('building the working folder');
    try {
        run(process.execPath, [path.join(GUTS_ROOT, 'bin', 'guts.js'), 'build', '--target', 'client', '--production', '--name', `${path.basename(game)}-steam`], { cwd: src, stdio: ['inherit', 'ignore', 'inherit'] });
        makeWeb(c, src);
    } finally {
        // the junction goes first, on its own (removing it never touches the game's node_modules)
        if (link && fs.existsSync(link)) fs.rmdirSync(link);
        if (work) fs.rmSync(work, { recursive: true, force: true });
    }
    // 2. the shell beside web/
    for (const f of ['main.js', 'preload.js']) fs.copyFileSync(path.join(SHELL_DIR, f), path.join(desk, f));
    fs.writeFileSync(path.join(desk, 'shell.json'), JSON.stringify({ productName: c.productName, appId: c.appId, background: c.background,
        fullscreen: c.fullscreen, window: c.window, commit: shortHead() }, null, 4) + '\n');
    console.log(`desktop/web ready (${sizeOf(path.join(desk, 'web'))})`);
    if (webOnly) return c;

    // 3. package: Electron + shell + web/ + steamworks.js (its .node and steam_api64.dll stay outside the asar)
    const out = path.join(desk, 'out');
    fs.rmSync(out, { recursive: true, force: true });
    const args = ['electron-packager', '.', c.exeName, '--platform=win32', '--arch=x64', '--out=out', '--overwrite',
        `--app-version=${c.version}`, `--win32metadata.ProductName=${c.productName}`, `--win32metadata.FileDescription=${c.productName}`,
        '--asar.unpack=**/*.{node,dll}', '--ignore=^/(out|fonts|steampipe|steam\\.json|icon\\.ico|steam_appid\\.txt|README\\.md|\\.gitignore)$'];
    if (c.company) args.push(`--app-copyright=${c.company}`, `--win32metadata.CompanyName=${c.company}`);
    if (fs.existsSync(path.join(desk, 'icon.ico'))) args.push('--icon=icon.ico');
    // node runs the packager straight (no shell: cmd.exe would mangle the | and spaces in the arguments)
    run(process.execPath, [path.join(desk, 'node_modules', '@electron', 'packager', 'bin', 'electron-packager.mjs'), ...args.slice(1)], { cwd: desk, stdio: ['inherit', 'ignore', 'inherit'] });
    const app = path.join(out, `${c.exeName}-win32-x64`);
    // steamworks.js ships every OS: keep Windows; Chromium's UI strings: keep en-US (~48 MB less)
    const dist = path.join(app, 'resources', 'app.asar.unpacked', 'node_modules', 'steamworks.js', 'dist');
    for (const d of ['linux64', 'osx']) fs.rmSync(path.join(dist, d), { recursive: true, force: true });
    const loc = path.join(app, 'locales');
    if (fs.existsSync(loc)) for (const f of fs.readdirSync(loc)) if (f.endsWith('.pak') && f !== 'en-US.pak') fs.rmSync(path.join(loc, f));
    console.log(`\n✅ built ${app} (${sizeOf(app)}): run ${c.exeName}.exe`);
    return c;
}

function makeWeb(c, src) {
    const web = path.join(desk, 'web');
    fs.rmSync(web, { recursive: true, force: true }); fs.mkdirSync(web);
    for (const f of c.files) {
        const from = path.join(src, f);
        if (!fs.existsSync(from)) { if (f === 'favicon.ico') continue; die(`missing ${f} (steam.json files)`); }
        fs.cpSync(from, path.join(web, f), { recursive: true });
    }
    // the engine build copies resources/ into dist/client/resources/ too: when the page ships resources/ itself, drop the twin
    if (fs.existsSync(path.join(web, 'resources')) && fs.existsSync(path.join(web, 'dist/client/resources'))) fs.rmSync(path.join(web, 'dist/client/resources'), { recursive: true });
    for (const f of fs.readdirSync(web, { recursive: true })) if (/\.(map|LICENSE\.txt)$/.test(f)) fs.rmSync(path.join(web, f));
    // fonts: an offline game can't count on Google Fonts; swap in the bundled copies
    const index = path.join(web, 'index.html');
    let html = fs.readFileSync(index, 'utf8');
    if (c.fonts) {
        const fontDir = path.join(desk, c.fonts);
        if (!fs.existsSync(path.join(fontDir, 'fonts.css'))) die(`desktop/${c.fonts}/fonts.css is missing`);
        fs.cpSync(fontDir, path.join(web, 'fonts'), { recursive: true });
        html = html.replace(/\s*<link rel="preconnect"[^>]*>/g, '').replace(/<link href="https:\/\/fonts\.googleapis\.com[^>]*>/g, '<link href="./fonts/fonts.css" rel="stylesheet">');
        if (html.includes('fonts.googleapis')) die('index.html still loads Google Fonts after the swap');
        fs.writeFileSync(index, html);
    } else if (html.includes('fonts.googleapis')) {
        console.warn('⚠️  index.html loads Google Fonts: they will be missing offline (set "fonts" in steam.json)');
    }
}

function sizeOf(dir) {
    let n = 0;
    for (const f of fs.readdirSync(dir, { recursive: true, withFileTypes: true })) if (f.isFile()) n += fs.statSync(path.join(f.parentPath || f.path, f.name)).size;
    return `${(n / 1048576).toFixed(1)} MB`;
}

// ---- run ----

function runGame() {
    const c = build({ webOnly: true, working: flag('--working') });
    const env = { ...process.env };
    if (!env.STEAM_APP_ID) env.STEAM_APP_ID = String(c.appId || TEST_APP_ID);
    const shot = flagValue('--shot');
    if (shot) { env.GUTS_SHOT = path.resolve(shot); if (flagValue('--wait')) env.GUTS_SHOT_WAIT = flagValue('--wait'); if (flagValue('--js')) env.GUTS_SHOT_JS = flagValue('--js'); }
    console.log(`starting ${c.productName} (Steam app ${env.STEAM_APP_ID}${c.appId ? '' : ': Valve\'s test app, no app id yet'})`);
    const child = spawn(process.execPath, [path.join(desk, 'node_modules', 'electron', 'cli.js'), '.'], { cwd: desk, env, stdio: 'inherit' });
    child.on('exit', code => process.exit(code ?? 0));
}

// ---- upload ----

function sdkRoot() {
    if (process.env.STEAMWORKS_SDK) return process.env.STEAMWORKS_SDK;
    const downloads = path.join(os.homedir(), 'Downloads');
    const zips = fs.existsSync(downloads) ? fs.readdirSync(downloads).filter(f => /^steamworks_sdk_\d+\.zip$/.test(f)).sort((a, b) => parseInt(b.match(/\d+/)) - parseInt(a.match(/\d+/))) : [];
    if (!zips.length) die('no Steamworks SDK: set STEAMWORKS_SDK to its sdk folder, or put steamworks_sdk_<n>.zip in Downloads');
    const into = path.join(process.env.LOCALAPPDATA || os.homedir(), 'GUTS', zips[0].replace(/\.zip$/, ''));
    if (!fs.existsSync(path.join(into, 'sdk'))) {
        console.log(`unpacking ${zips[0]} -> ${into}`);
        fs.mkdirSync(into, { recursive: true });
        run(TAR, ['-xf', path.join(downloads, zips[0]), '-C', into]);
    }
    return path.join(into, 'sdk');
}

const vdf = s => String(s).replace(/\\/g, '\\\\').replace(/"/g, '\\"');

function upload() {
    const c = readConfig();
    if (!c.appId || !c.depotId) die('steam.json needs appId and depotId (from the Steamworks partner site) before an upload');
    const branch = flagValue('--branch');
    if (branch === 'default') die('set the default branch live on the partner site (SteamPipe > Builds), not from here');
    const dry = flag('--dry');
    const app = path.join(desk, 'out', `${c.exeName}-win32-x64`);
    if (!fs.existsSync(path.join(app, `${c.exeName}.exe`))) die(`no packaged build in ${app}: run guts steam build first`);
    const shell = JSON.parse(fs.readFileSync(path.join(desk, 'shell.json'), 'utf8'));
    if (shell.commit !== shortHead()) console.warn(`⚠️  the packaged build is ${shell.commit}, HEAD is ${shortHead()}: rebuild to ship the last commit`);
    const pipe = path.join(desk, 'steampipe'); fs.mkdirSync(path.join(pipe, 'output'), { recursive: true });
    const desc = flagValue('--desc') || `${c.productName} ${c.version} (${shell.commit})`;
    const script = path.join(pipe, `app_build_${c.appId}.vdf`);
    fs.writeFileSync(script, `"AppBuild"
{
\t"AppID" "${c.appId}"
\t"Desc" "${vdf(desc)}"
\t"BuildOutput" "${vdf(path.join(pipe, 'output'))}"
\t"ContentRoot" "${vdf(app)}"
${branch ? `\t"SetLive" "${vdf(branch)}"\n` : ''}\t"Depots"
\t{
\t\t"${c.depotId}"
\t\t{
\t\t\t"FileMapping"
\t\t\t{
\t\t\t\t"LocalPath" "*"
\t\t\t\t"DepotPath" "."
\t\t\t\t"recursive" "1"
\t\t\t}
\t\t\t"FileExclusion" "*.pdb"
\t\t}
\t}
}
`);
    const account = process.env.STEAM_BUILD_USER || c.buildAccount;
    if (!account) die('set buildAccount in steam.json (or STEAM_BUILD_USER): the Steam account steamcmd logs in as');
    const steamcmd = dry ? '<sdk>/tools/ContentBuilder/builder/steamcmd.exe' : path.join(sdkRoot(), 'tools', 'ContentBuilder', 'builder', 'steamcmd.exe');
    const args = ['+login', account, '+run_app_build', script, '+quit'];
    console.log(`wrote ${script}\n${steamcmd} ${args.join(' ')}`);
    if (dry) return;
    // steamcmd asks for the password and Steam Guard code itself the first time, then remembers the login
    console.log('steamcmd will ask for the password / Steam Guard code if this machine has not logged in before');
    run(steamcmd, args);
    console.log(`\n✅ uploaded. ${branch ? `Live on the ${branch} branch.` : 'Set it live on the partner site: SteamPipe > Builds.'}`);
}

// last: everything above is defined by now
({ init, build: () => build({ webOnly: flag('--web-only'), working: flag('--working') }), run: runGame, upload }[sub] || usage)();
