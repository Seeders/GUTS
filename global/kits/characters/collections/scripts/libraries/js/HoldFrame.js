/**
 * HoldFrame - how a hand holds an item, measured, never tuned per item.
 *
 * A held item is placed by matching two frames:
 *
 *   the hand's (hand): in its own bone's frame, from its knuckle and thumb bones. `at` is the fist's hollow, where the
 *     middle of a haft lies: FIST.fwd of the way from the wrist to the knuckles and FIST.palm of that out on the palm's
 *     side (the side the thumb closes over). `axis` is the line the curled fingers close round, from the little finger
 *     to the forefinger (a held thing's business end comes out over the thumb); `fwd` runs from the wrist to the
 *     knuckles; `palm` out from the palm. L: wrist to knuckles.
 *
 *   the item's (item): in its model's frame. `t` along its length toward the business end, `s` across it (a blade's
 *     flat, a hafted head's poll-to-edge, a shield's face), its grip point by kind: a blade's in the middle of its hilt
 *     (between the guard and the butt), a hafted head's a third of the way up its handle, a staff's where its frame
 *     puts it, a bow's half a fist below its middle, so the top of the fist is where the arrow rests.
 *     The characters kit's build tool writes this frame into each held item ("hold": { kind, t, s, grip, butt?, guard? }).
 *
 *   place(hand, item, kind, k): the item's axis along the hand's, its face to FACE[kind], its grip on the hollow.
 *     k: model units to the hand bone's units. Shields (placeShield) lie on the forearm, face out from the back of
 *     the hand, top along the fist's axis.
 *
 * Originally from The Descent (MmoClientSystem.buildGear / MmoViewModelSystem), where both views share it.
 */
class HoldFrame {
    static KINDS = new Set(['blade', 'head', 'bow', 'staff', 'shield']);
    static FIST = { fwd: 0.70, palm: 0.30 };             // the hollow, as shares of wrist-to-knuckles
    static FIST_HALF = 0.42;                             // half the fist's height along the haft, as a share of wrist-to-knuckles
    static HEAD_GRIP = 1 / 3;                            // a hafted head's grip: this share of its handle up from the butt
    static FACE = { blade: 1, head: -1, staff: 1, bow: 1 };
    static SHIELD = { back: 0.55, out: 0.45 };           // a shield's centre: back up the forearm, out from the back of the hand (shares of L)

    /** The hand's frame from bone points in its own bone's frame (the wrist at the origin): I index knuckle, K little finger's, T thumb tip. */
    static hand(I, K, T) {
        const k = I.clone().add(K).multiplyScalar(0.5), L = k.length();
        if (L < 1e-6) return null;
        const fwd = k.clone().divideScalar(L);
        const axis = I.clone().sub(K); axis.sub(fwd.clone().multiplyScalar(axis.dot(fwd))).normalize();
        const palm = new THREE.Vector3().crossVectors(fwd, axis).normalize();
        if (palm.dot(T) < 0) palm.negate();
        const at = fwd.clone().multiplyScalar(L * HoldFrame.FIST.fwd).addScaledVector(palm, L * HoldFrame.FIST.palm);
        return { at, axis, fwd, palm, L };
    }

    static _finders = {
        index: /^(mixamorig:?)?(Left|Right)?(HandIndex1|IndexFinger_?0?1(\d{3})?)$|Index1$/,
        pinky: /^(mixamorig:?)?(Left|Right)?(HandPinky1|Finger_?0?1(\d{3})?)$|Pinky1$/,
        thumb3: /Thumb_?0?3(\d{3})?$|Thumb3$/,
        thumb2: /Thumb_?0?2(\d{3})?$|Thumb2$/
    };

    /** The hand's frame from live bones (as they stand now), in the hand bone's own frame. */
    static handFromBones(hand) {
        const F = HoldFrame._finders;
        const find = (re) => { let f = null; hand.traverse(b => { if (!f && b.isBone && b !== hand && re.test(b.name)) f = b; }); return f; };
        const ix = find(F.index), px = find(F.pinky), th = find(F.thumb3) || find(F.thumb2);
        if (!ix || !px || !th) return null;
        const inv = new THREE.Matrix4().copy(hand.matrixWorld).invert();
        const loc = (b) => new THREE.Vector3().setFromMatrixPosition(b.matrixWorld).applyMatrix4(inv);
        return HoldFrame.hand(loc(ix), loc(px), loc(th));
    }

    /** The hand's frame from a skeleton's bind pose, by its hand bone's index. */
    static handFromSkeleton(sk, hi) {
        const bind = (i) => new THREE.Matrix4().copy(sk.boneInverses[i]).invert();
        const H = bind(hi), P = new THREE.Vector3(), Q = new THREE.Quaternion(), S = new THREE.Vector3();
        H.decompose(P, Q, S);
        const Qi = Q.clone().invert(), loc = (i) => new THREE.Vector3().setFromMatrixPosition(bind(i)).sub(P).applyQuaternion(Qi).divide(S);
        const F = HoldFrame._finders;
        const find = (re) => { let f = -1; sk.bones[hi].traverse(b => { if (f < 0 && b !== sk.bones[hi] && re.test(b.name)) f = sk.bones.indexOf(b); }); return f; };
        const ix = find(F.index), px = find(F.pinky);
        let th = find(F.thumb3); if (th < 0) th = find(F.thumb2);
        if (ix < 0 || px < 0 || th < 0) return null;
        return HoldFrame.hand(loc(ix), loc(px), loc(th));
    }

    /** An item frame from a held item's "hold" data ({ t, s, grip, butt?, guard?, length? }: arrays). */
    static frameFrom(hold) {
        const V = (a) => a ? new THREE.Vector3(a[0], a[1], a[2]) : null;
        return { t: V(hold.t || [0, 1, 0]), s: V(hold.s || [0, 0, 1]), grip: V(hold.grip || [0, 0, 0]), butt: V(hold.butt), guard: V(hold.guard), len: hold.length || 1 };
    }

    /** The item's grip, axis and face in its model's frame. halfFist: half the fist's height in model units (bows). */
    static item(f, kind, halfFist = 0, mid = null) {
        const t = f.t.clone().normalize(), s = f.s.clone().sub(t.clone().multiplyScalar(f.s.dot(t))).normalize();
        let grip;
        if (kind === 'blade' && f.guard && f.butt) grip = f.guard.clone().lerp(f.butt, 0.5);
        else if (kind === 'head' && f.butt && f.guard) grip = f.butt.clone().lerp(f.guard, HoldFrame.HEAD_GRIP);
        else if (kind === 'bow') grip = (mid || f.grip).clone().addScaledVector(t, -halfFist);
        else grip = f.grip.clone();
        return { grip, t, s };
    }

    /**
     * The item in the hand: R (a turn) and pos, so that a model point p lies at R·(p·k) + pos in the hand bone's frame.
     */
    static place(hand, item, kind, k, opts = {}) {
        if (kind === 'shield') return HoldFrame.placeShield(hand, item, k, opts.mode);
        const basis = (x, y) => new THREE.Matrix4().makeBasis(x, y, new THREE.Vector3().crossVectors(x, y));
        const face = hand.fwd.clone().multiplyScalar(HoldFrame.FACE[kind] ?? 1);
        const y = face.sub(hand.axis.clone().multiplyScalar(face.dot(hand.axis))).normalize();
        const R = basis(hand.axis, y).multiply(basis(item.t, item.s).transpose());
        const pos = hand.at.clone().sub(item.grip.clone().multiplyScalar(k).applyMatrix4(R));
        return { R, pos };
    }

    /**
     * A shield. mode 'arm' (default): strapped on the forearm, its top (t) along the fist's axis, its face (s) out from
     * the back of the hand. 'fist': the same turn, its grip in the fist (a scutum or Gallic shield held behind its boss).
     * 'hang': gripped in the fist with the arm hanging: its top back up the forearm. (Clips hold the hand differently
     * relaxed and fighting, so a held shield can take a second mode for relaxed clips: CharacterKit hold.relaxedMode.)
     */
    static placeShield(hand, item, k, mode = 'arm') {
        const basis = (x, y) => new THREE.Matrix4().makeBasis(x, y, new THREE.Vector3().crossVectors(x, y));
        const out = hand.palm.clone().negate();
        const along = mode === 'hang' ? hand.fwd.clone().negate() : hand.axis.clone();
        const up = along.sub(out.clone().multiplyScalar(along.dot(out))).normalize();
        const R = basis(up, out).multiply(basis(item.t, item.s).transpose());
        const anchor = mode === 'arm'
            ? hand.at.clone().addScaledVector(hand.fwd, -HoldFrame.SHIELD.back * hand.L).addScaledVector(out, HoldFrame.SHIELD.out * hand.L)
            : hand.at.clone().addScaledVector(out, 0.15 * hand.L);
        const pos = anchor.sub(item.grip.clone().multiplyScalar(k).applyMatrix4(R));
        return { R, pos };
    }

    /** The place as a matrix (the item's local matrix under the hand bone). */
    static matrix(placed, k) {
        return new THREE.Matrix4().makeTranslation(placed.pos.x, placed.pos.y, placed.pos.z).multiply(placed.R).multiply(new THREE.Matrix4().makeScale(k, k, k));
    }

    /** Half the fist's height, in the hand bone's units. */
    static halfFist(hand) { return hand.L * HoldFrame.FIST_HALF; }
}

if (typeof window !== 'undefined') { window.GUTS = window.GUTS || {}; window.GUTS.HoldFrame = HoldFrame; }
if (typeof global !== 'undefined') { if (!global.GUTS) global.GUTS = {}; global.GUTS.HoldFrame = HoldFrame; }
export default HoldFrame;
export { HoldFrame };
