# Characters kit

Rigged, animated characters that wear and hold equipment: modular bodies built offline from a Synty pack (tools/build_characters.py) with Kevin Iglesias clips retargeted on, one skinned part per piece of gear, looks from slots and appearance options, skin and hair recolouring, weapons and shields held by a measured hand frame (HoldFrame), stances that pick the clip for idle, attack, block, hit and death.

**Requires kits:** none (core only). Needs the `threejs` and `GLTFLoader` libraries.

## Systems

| System | Services it provides |
|---|---|
| `CharacterSystem` | `getCharacterKit`, `createCharacter`, `getCharacter`, `removeCharacter`, `equipCharacter`, `setCharacterAppearance`, `playCharacterClip`, `setCharacterScene` |

## Libraries

`CharacterKit` (with `Character`), `HoldFrame`

## Art comes from your own packs

GUTS ships no art. The build tool reads the packs from wherever you keep them (your Unity project's
`Assets` folder, say) and writes GLBs into your game. Tested with Synty POLYGON Fantasy Hero
Characters (`ModularCharacters.fbx`, its weapons and colour atlases) and Kevin Iglesias Human
Animations (male and female clips).

## Setting it up

1. game.json: `"kits": ["characters"]`, libraries `threejs`, `GLTFLoader`, `HoldFrame`, `CharacterKit`,
   system `CharacterSystem` (also in the scene's systems).
2. `collections/settings/configs/characters.json`:

   ```json
   {
     "sources": { "synty": "C:/.../Assets/PolygonFantasyHeroCharacters",
                  "kevin": "C:/.../Assets/Kevin Iglesias/Human Animations/Animations" },
     "path": "resources/characters/",
     "height": 1.8,
     "excludeParts": ["^Chr_Ear_"],
     "bodies": { "human_m": { "sex": "Male", "kevin": "HumanM" },
                 "human_f": { "sex": "Female", "kevin": "HumanF", "height": 1.68 } },
     "clips": { "idle": "{K}@Idle01", "attack1H": { "file": "{K}@Attack1H01_R", "loop": false } },
     "appearance": { "hair": { "part": "Chr_Hair_{n}", "range": { "Male": [1, 38], "Female": [1, 38] }, "none": true } },
     "skinColors": ["f3d2b8", "..."], "hairColors": ["1b1612", "..."],
     "slots": { "chest": { "bare": ["Chr_Torso_Male_00", "..."] }, "mainHand": { "held": "RightHand" } }
   }
   ```

   `clips` map a clip name to a Kevin FBX file stem (`{K}` becomes the body's `kevin` prefix; files
   are found anywhere under `sources.kevin`, RootMotion folders skipped). `appearance` options put a part
   in by number (`{S}` sex, `{n}` the pick, -1 none). Slots without an item show their `bare` parts;
   `held` slots hold an item in that hand. The Wardrobe project's config is a complete example.
3. Build (Blender 4.x), from the game folder:

   ```
   blender -b -P node_modules/guts/global/kits/characters/tools/build_characters.py -- [--bodies human_m] [--no-clips] [--no-items] [--items-only]
   ```

   Writes `resources/characters/` (`<body>.glb`, `<body>_clips.glb`, held items, `textures/`,
   `catalog.json`) and a starter item catalog in `collections/data/characterItems/` (one item per worn
   part set, per head covering and per held item; existing files are kept, so edit freely).

## Items (`characterItems` collection)

```json
{ "title": "Iron Cap", "slot": "head", "look": ["Chr_HeadCoverings_No_Hair_02"], "hides": ["hair"] }
{ "title": "Sword", "slot": "mainHand", "model": "characters/sword_01.glb",
  "hold": { "kind": "blade", "t": [0,1,0], "s": [0,0,1], "grip": [0,0,0], "butt": [0,-0.1,0], "guard": [0,0.1,0] } }
```

`look` names male parts (a female body takes the `_Female_` ones). `hides` takes appearance options off
(hair, beard, brows). `hold.kind`: blade, head (axes, maces), staff, bow, shield. `twoHanded` empties the
off hand and picks the two-handed stance. `texture` picks another of the pack's colour atlases.

## Using it

```js
const id = game.createEntity();
game.addComponent(id, 'transform', { position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0 } });
game.call('setCharacterScene', scene);
const hero = await game.call('createCharacter', id, {
    body: 'human_f', appearance: { face: 3, hair: 9, skin: 1, hairColor: 5 },
    equipment: { chest: 'chest_13', legs: 'legs_13', mainHand: 'sword_01', offHand: 'shield_03' } });
game.call('equipCharacter', id, 'head', 'helm_04');                 // shows at once
game.call('playCharacterClip', id, null, { role: 'attack' });        // the stance picks attack1H, then back to idle1H
hero.play('death');                                                   // or any clip by name
```

Without ECS: `new GUTS.CharacterKit({ config, items }).create(spec)` gives a `Character` with `object`
(add it to a scene), `equip`, `setAppearance`, `setTexture`, `play(name, { fade, loop, speed, then })`,
`clipFor(role)`, `bone(name)`, `update(dt)`.

A character draws one skinned mesh per part (about 12-18 draws). Fine for party and tactical games;
for crowds, merge per look (the Defiance games' ModelManager looks do that with VAT).
