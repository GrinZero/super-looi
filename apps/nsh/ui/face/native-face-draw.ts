import {
  Animated,
  type CanvasNumber,
  type CanvasRenderingContext2D,
} from "nsh";
import {
  resolveFaceExpressionRecipe,
  type FaceExpression,
  type FaceGlyphKind,
} from "../face-recipes";
import {
  drawLocalOrbLayer,
  drawLocalSingleEye,
  drawNativeTransitionBrow,
} from "./native-face-eyes";
import { drawNativeGlyph, type NativeEyeAnchor } from "./native-face-glyphs";
import { drawLocalMouthShape } from "./native-face-mouth";
import {
  addCanvasNumbers,
  mulCanvasNumbers,
  nativeColorLerp,
  nativeLerp,
  sampleNativeWave,
  type FaceTransitionScene,
  type NativeFaceChannels,
} from "./native-face-motion";
import { clamp, resolveTintPalette, type TokenResolver } from "./palette";

export interface FaceInsetsLike {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

interface NativeKinematics {
  readonly eyeDx: readonly [CanvasNumber, CanvasNumber];
  readonly eyeDy: readonly [CanvasNumber, CanvasNumber];
  readonly mouthDx: CanvasNumber;
  readonly mouthDy: CanvasNumber;
  readonly mouthScale: CanvasNumber;
}

const ZERO_NATIVE_KINEMATICS: NativeKinematics = {
  eyeDx: [0, 0],
  eyeDy: [0, 0],
  mouthDx: 0,
  mouthDy: 0,
  mouthScale: 1,
};

function buildNativeKinematics(
  expression: FaceExpression,
  channels: NativeFaceChannels,
  ambientActive: boolean,
): NativeKinematics {
  if (!ambientActive) return ZERO_NATIVE_KINEMATICS;
  const fast = channels.ambientFast;
  const slow = channels.ambientSlow;
  switch (expression) {
    case "laughing": {
      const hop = sampleNativeWave(fast, 16, (p) => -Math.abs(Math.sin(p * Math.PI * 2)));
      return {
        eyeDx: [0, 0],
        eyeDy: [Animated.multiply(hop, 5.5), Animated.multiply(hop, 5.5)],
        mouthDx: 0,
        mouthDy: Animated.multiply(hop, 3.6),
        mouthScale: sampleNativeWave(fast, 16, (p) => 1 + Math.abs(Math.sin(p * Math.PI * 2)) * 0.04),
      };
    }
    case "excited_bounce": {
      const hop = sampleNativeWave(fast, 16, (p) => -Math.abs(Math.sin(p * Math.PI * 2)));
      return {
        eyeDx: [0, 0],
        eyeDy: [Animated.multiply(hop, 6), Animated.multiply(hop, 6)],
        mouthDx: 0,
        mouthDy: Animated.multiply(hop, 4),
        mouthScale: 1,
      };
    }
    case "dizzy_spiral": {
      const ox = sampleNativeWave(fast, 12, (p) => Math.sin(p * Math.PI * 2) * 3.5);
      const oy = sampleNativeWave(fast, 12, (p) => Math.sin(p * Math.PI * 4) * 2.2);
      return {
        eyeDx: [ox, Animated.multiply(ox, -1)],
        eyeDy: [oy, Animated.multiply(oy, -1)],
        mouthDx: sampleNativeWave(fast, 12, (p) => Math.sin(p * Math.PI * 2) * 2.5),
        mouthDy: 0,
        mouthScale: 1,
      };
    }
    case "munching": {
      const chew = sampleNativeWave(fast, 16, (p) => Math.sin(p * Math.PI * 4));
      return {
        eyeDx: [0, 0],
        eyeDy: [Animated.multiply(chew, 1.2), Animated.multiply(chew, 1.2)],
        mouthDx: 0,
        mouthDy: Animated.multiply(chew, 2.8),
        mouthScale: sampleNativeWave(fast, 16, (p) => 1 + Math.sin(p * Math.PI * 4) * 0.06),
      };
    }
    case "sipping_straw": {
      const sip = sampleNativeWave(fast, 12, (p) => Math.sin(p * Math.PI * 2) * 2);
      return {
        eyeDx: [0, 0],
        eyeDy: [sip, sip],
        mouthDx: 0,
        mouthDy: 0,
        mouthScale: 1,
      };
    }
    case "music_vibe": {
      const nod = sampleNativeWave(fast, 12, (p) => Math.sin(p * Math.PI * 2));
      const sway = sampleNativeWave(slow, 12, (p) => Math.sin(p * Math.PI * 2));
      return {
        eyeDx: [Animated.multiply(sway, 2.5), Animated.multiply(sway, 2.5)],
        eyeDy: [Animated.multiply(nod, 3.4), Animated.multiply(nod, 3.4)],
        mouthDx: Animated.multiply(sway, 2),
        mouthDy: Animated.multiply(nod, 2.4),
        mouthScale: 1,
      };
    }
    case "reading_scan": {
      const scanDx = sampleNativeWave(slow, 16, (p) => {
        if (p < 0.42) return 14 * (p / 0.42);
        if (p < 0.58) {
          const r = (p - 0.42) / 0.16;
          return 14 - 28 * (0.5 - 0.5 * Math.cos(r * Math.PI));
        }
        return -14 * (1 - (p - 0.58) / 0.42);
      });
      return {
        eyeDx: [scanDx, scanDx],
        eyeDy: [0, 0],
        mouthDx: Animated.multiply(scanDx, 0.18),
        mouthDy: 0,
        mouthScale: 1,
      };
    }
    default:
      return ZERO_NATIVE_KINEMATICS;
  }
}

/**
 * Records a zero-JS-per-frame native animated display list for `<RobotFace>`.
 * Every transition, gaze glide, blink, and ambient micro-motion replays natively
 * on the OS UI thread (`CADisplayLink` / `Choreographer`).
 */
export function drawNativeAnimatedFace(
  cx: CanvasRenderingContext2D,
  size: { width: number; height: number },
  scene: FaceTransitionScene,
  channels: NativeFaceChannels,
  shift: { dx: number; dy: number },
  resolveToken: TokenResolver,
  insets: FaceInsetsLike,
  skipBackdrop: boolean,
  drawBackdrop: (
    cx: CanvasRenderingContext2D,
    size: { width: number; height: number },
    resolveToken: TokenResolver,
    insets: FaceInsetsLike,
  ) => void,
): void {
  const u = channels.exprU;
  const transitioning = scene.transitioning && scene.from !== scene.to;
  const fromRecipe = resolveFaceExpressionRecipe(scene.from);
  const toRecipe = resolveFaceExpressionRecipe(scene.to);
  const fromTint = fromRecipe.tint ?? "warm";
  const toTint = toRecipe.tint ?? "warm";
  const fromPalette = resolveTintPalette(fromTint, resolveToken);
  const toPalette =
    fromTint === toTint ? fromPalette : resolveTintPalette(toTint, resolveToken);
  const fromAmbient = clamp(fromRecipe.ambientOpacity ?? 1, 0.1, 1);
  const toAmbient = clamp(toRecipe.ambientOpacity ?? 1, 0.1, 1);
  const blendedAmbient = nativeLerp(u, fromAmbient, toAmbient, transitioning);
  const blendedStroke = nativeColorLerp(u, fromPalette.stroke, toPalette.stroke, transitioning);
  const blendedCore = nativeColorLerp(u, fromPalette.core, toPalette.core, transitioning);

  const toKin = buildNativeKinematics(scene.to, channels, scene.ambientActive);

  const shiftX = clamp(shift.dx, -6, 6);
  const shiftY = clamp(shift.dy, -6, 6);
  const faceWidth = Math.max(0, size.width - insets.left - insets.right);
  const faceHeight = Math.max(0, size.height - insets.top - insets.bottom);
  const faceCenterX = insets.left + faceWidth / 2;
  const faceCenterY = insets.top + faceHeight / 2;
  const scale = Math.max(
    0.01,
    Math.min(1.08, (faceWidth - 32) / 620, (faceHeight - 80) / 340),
  );

  cx.clearRect(0, 0, size.width, size.height);
  if (!skipBackdrop) {
    drawBackdrop(cx, size, resolveToken, insets);
  }

  const gazeEyeX = Animated.multiply(channels.gazeX, 10);
  const gazeEyeY = Animated.multiply(channels.gazeY, -9);
  const gazeMouthX = Animated.multiply(channels.gazeX, 4);
  const gazeMouthY = Animated.multiply(channels.gazeY, -3);

  cx.save();
  cx.translate(
    faceCenterX - 310 * scale + shiftX,
    faceCenterY - 170 * scale + shiftY,
  );
  cx.scale(scale, scale);

  const eyeAnchors: [NativeEyeAnchor, NativeEyeAnchor] = [0, 1].map((index) => {
    const anchorX = index === 0 ? 130 : 490;
    const fSpec = fromRecipe.eyes[index];
    const tSpec = toRecipe.eyes[index];
    const baseDx = nativeLerp(u, fSpec.dx ?? 0, tSpec.dx ?? 0, transitioning);
    const baseDy = nativeLerp(u, fSpec.dy ?? 0, tSpec.dy ?? 0, transitioning);
    const kinDx = toKin.eyeDx[index];
    const kinDy = toKin.eyeDy[index];
    return {
      x: addCanvasNumbers(addCanvasNumbers(anchorX, gazeEyeX), addCanvasNumbers(baseDx, kinDx)),
      y: addCanvasNumbers(addCanvasNumbers(158, gazeEyeY), addCanvasNumbers(baseDy, kinDy)),
      scale: tSpec.scale ?? 1,
    };
  }) as [NativeEyeAnchor, NativeEyeAnchor];

  const fromGlyphSet = new Set<FaceGlyphKind>(fromRecipe.glyphs ?? []);
  const toGlyphSet = new Set<FaceGlyphKind>(toRecipe.glyphs ?? []);
  const allGlyphs = new Set<FaceGlyphKind>([
    ...(fromRecipe.glyphs ?? []),
    ...(toRecipe.glyphs ?? []),
  ]);

  const renderGlyphLayer = (underlay: boolean) => {
    for (const glyph of allGlyphs) {
      const isUnder = glyph === "blush" || glyph === "scan_trails";
      if (isUnder !== underlay) continue;
      const inFrom = fromGlyphSet.has(glyph);
      const inTo = toGlyphSet.has(glyph);
      let gAlpha: CanvasNumber = blendedAmbient;
      let offsetY: CanvasNumber = 0;
      let glyphPalette = toPalette;
      if (transitioning && inFrom && !inTo) {
        gAlpha = u.interpolate({ inputRange: [0, 0.45, 1], outputRange: [fromAmbient, 0, 0] });
        offsetY = u.interpolate({ inputRange: [0, 0.45, 1], outputRange: [0, -8, -8] });
        glyphPalette = fromPalette;
      } else if (transitioning && !inFrom && inTo) {
        gAlpha = u.interpolate({ inputRange: [0, 0.32, 1], outputRange: [0, 0, toAmbient] });
        offsetY = u.interpolate({ inputRange: [0, 0.32, 1], outputRange: [8, 8, 0] });
        glyphPalette = toPalette;
      }
      cx.save();
      if (offsetY !== 0) cx.translate(0, offsetY);
      drawNativeGlyph(
        cx,
        glyph,
        eyeAnchors,
        gAlpha,
        glyphPalette,
        resolveToken,
        channels,
        scene.ambientActive,
      );
      cx.restore();
    }
  };

  renderGlyphLayer(true);

  const allowsBlinkTo = toRecipe.eyes.every((e) => (e.shape ?? "orb") === "orb");
  const allowsBlinkFrom = fromRecipe.eyes.every((e) => (e.shape ?? "orb") === "orb");

  for (let index = 0; index < 2; index++) {
    const fSpec = fromRecipe.eyes[index];
    const tSpec = toRecipe.eyes[index];
    const fromShape = fSpec.shape ?? "orb";
    const toShape = tSpec.shape ?? "orb";
    const blendedScale = nativeLerp(u, fSpec.scale ?? 1, tSpec.scale ?? 1, transitioning);

    cx.save();
    cx.translate(eyeAnchors[index].x, eyeAnchors[index].y);
    cx.scale(blendedScale, blendedScale);

    if (!transitioning) {
      drawLocalSingleEye(
        cx,
        index,
        tSpec,
        toAmbient,
        toTint === "coral",
        toPalette,
        channels,
        scene.ambientActive,
        allowsBlinkTo && toShape === "orb",
        true,
      );
    } else if (fromShape === toShape && toShape === "orb") {
      // Smooth continuous orb <-> orb eyelid, tint, and brow interpolation
      const eyeOpacity = nativeLerp(u, fSpec.opacity ?? 1, tSpec.opacity ?? 1, true);
      const baseAlpha = mulCanvasNumbers(blendedAmbient, eyeOpacity);
      const applyBlink = allowsBlinkFrom && allowsBlinkTo;
      const blinkSquashY: CanvasNumber = applyBlink
        ? channels.blink.interpolate({ inputRange: [0, 0.96, 1], outputRange: [1, 0.04, 0.025] })
        : 1;
      const orbBlinkFade: CanvasNumber = applyBlink
        ? channels.blink.interpolate({ inputRange: [0, 0.92, 1], outputRange: [1, 0.45, 0] })
        : 1;
      const orbAlpha = mulCanvasNumbers(baseAlpha, orbBlinkFade);
      const radius = 92;

      cx.save();
      if (applyBlink) cx.scale(1, blinkSquashY);
      cx.save();
      if (fSpec.eyelid || tSpec.eyelid) {
        const fTop = clamp(fSpec.eyelid?.top ?? 0, 0, 0.85);
        const tTop = clamp(tSpec.eyelid?.top ?? 0, 0, 0.85);
        const fBot = clamp(fSpec.eyelid?.bottom ?? 0, 0, 0.85);
        const tBot = clamp(tSpec.eyelid?.bottom ?? 0, 0, 0.85);
        const fClipTop = fTop > 0 ? -radius + fTop * 2 * radius : -radius * 1.68;
        const tClipTop = tTop > 0 ? -radius + tTop * 2 * radius : -radius * 1.68;
        const fClipBot = fBot > 0 ? radius - fBot * 2 * radius : radius * 1.68;
        const tClipBot = tBot > 0 ? radius - tBot * 2 * radius : radius * 1.68;
        const clipTop = nativeLerp(u, fClipTop, tClipTop, true);
        const clipHeight = nativeLerp(
          u,
          Math.max(4, fClipBot - fClipTop),
          Math.max(4, tClipBot - tClipTop),
          true,
        );
        const fromAng = fSpec.eyelid ? (fSpec.eyelid.angleDeg ?? 0) : (tSpec.eyelid?.angleDeg ?? 0);
        const toAng = tSpec.eyelid ? (tSpec.eyelid.angleDeg ?? 0) : (fSpec.eyelid?.angleDeg ?? 0);
        const angleRad = mulCanvasNumbers(nativeLerp(u, fromAng, toAng, true), Math.PI / 180);
        if (angleRad !== 0) cx.rotate(angleRad);
        cx.beginPath();
        cx.rect(-radius * 1.68, clipTop, radius * 3.36, clipHeight);
        cx.clip();
        if (angleRad !== 0) cx.rotate(mulCanvasNumbers(angleRad, -1));
      }
      const rippleFade = nativeLerp(
        u,
        (fSpec.rippleRings ?? 0) > 0 ? 1 : 0,
        (tSpec.rippleRings ?? 0) > 0 ? 1 : 0,
        true,
      );
      const maxRipples = Math.max(fSpec.rippleRings ?? 0, tSpec.rippleRings ?? 0);
      if (fromTint === toTint) {
        cx.globalAlpha = orbAlpha;
        drawLocalOrbLayer(cx, toTint === "coral", toPalette, maxRipples, rippleFade, orbAlpha, channels, scene.ambientActive);
      } else {
        const outAlpha = mulCanvasNumbers(orbAlpha, u.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }));
        const inAlpha = mulCanvasNumbers(orbAlpha, u.interpolate({ inputRange: [0, 1], outputRange: [0, 1] }));
        cx.save();
        cx.globalAlpha = outAlpha;
        drawLocalOrbLayer(cx, fromTint === "coral", fromPalette, fSpec.rippleRings ?? 0, rippleFade, outAlpha, channels, scene.ambientActive);
        cx.restore();
        cx.save();
        cx.globalAlpha = inAlpha;
        drawLocalOrbLayer(cx, toTint === "coral", toPalette, tSpec.rippleRings ?? 0, rippleFade, inAlpha, channels, scene.ambientActive);
        cx.restore();
      }
      cx.restore();

      if (fSpec.underArc || tSpec.underArc) {
        const underFade = nativeLerp(u, fSpec.underArc ? 1 : 0, tSpec.underArc ? 1 : 0, true);
        cx.save();
        cx.strokeStyle = blendedCore;
        cx.lineCap = "round";
        cx.lineWidth = 3.5;
        cx.globalAlpha = mulCanvasNumbers(mulCanvasNumbers(orbAlpha, underFade), 0.65);
        cx.beginPath();
        cx.arc(0, 14, radius + 6, Math.PI * 0.24, Math.PI * 0.76);
        cx.stroke();
        cx.globalAlpha = mulCanvasNumbers(mulCanvasNumbers(orbAlpha, underFade), 0.34);
        cx.beginPath();
        cx.arc(0, 22, radius + 10, Math.PI * 0.28, Math.PI * 0.72);
        cx.stroke();
        cx.restore();
      }
      cx.restore();

      if (applyBlink) {
        const closedLineAlpha = mulCanvasNumbers(
          baseAlpha,
          channels.blink.interpolate({ inputRange: [0, 0.9, 0.98, 1], outputRange: [0, 0, 0.45, 0.45] }),
        );
        cx.save();
        cx.strokeStyle = blendedStroke;
        cx.globalAlpha = closedLineAlpha;
        cx.lineWidth = 4;
        cx.lineCap = "round";
        cx.beginPath();
        cx.moveTo(-78, 0);
        cx.lineTo(78, 0);
        cx.stroke();
        cx.restore();
      }

      drawNativeTransitionBrow(cx, fSpec.brow, tSpec.brow, baseAlpha, u, true, blendedStroke);
    } else if (fromShape === toShape) {
      // Non-orb same shape: clean crossfade at continuously gliding position & scale
      const eyeOpacity = nativeLerp(u, fSpec.opacity ?? 1, tSpec.opacity ?? 1, true);
      const outAlpha = mulCanvasNumbers(fromAmbient, u.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }));
      const inAlpha = mulCanvasNumbers(toAmbient, u.interpolate({ inputRange: [0, 1], outputRange: [0, 1] }));
      if (fromTint === toTint && (fSpec.opacity ?? 1) === (tSpec.opacity ?? 1)) {
        drawLocalSingleEye(cx, index, tSpec, blendedAmbient, toTint === "coral", toPalette, channels, scene.ambientActive, false, false);
      } else {
        drawLocalSingleEye(cx, index, fSpec, outAlpha, fromTint === "coral", fromPalette, channels, scene.ambientActive, false, false);
        drawLocalSingleEye(cx, index, tSpec, inAlpha, toTint === "coral", toPalette, channels, scene.ambientActive, false, false);
      }
      drawNativeTransitionBrow(
        cx,
        fSpec.brow,
        tSpec.brow,
        mulCanvasNumbers(blendedAmbient, eyeOpacity),
        u,
        true,
        blendedStroke,
      );
    } else {
      // Discrete cross-shape handoff (zero-ghosting organic micro-blink squash out -> spring pop in)
      const outScaleY = u.interpolate({
        inputRange: [0, 0.44, 1],
        outputRange: [1, 0.06, 0.06],
      });
      const outAlpha = u.interpolate({
        inputRange: [0, 0.36, 0.44, 1],
        outputRange: [fromAmbient, fromAmbient * 0.25, 0, 0],
      });
      cx.save();
      cx.scale(1, outScaleY);
      drawLocalSingleEye(cx, index, fSpec, outAlpha, fromTint === "coral", fromPalette, channels, scene.ambientActive, false, true);
      cx.restore();

      const inScaleY = u.interpolate({
        inputRange: [0, 0.42, 0.84, 1],
        outputRange: [0.08, 0.08, 1.05, 1],
      });
      const inAlpha = u.interpolate({
        inputRange: [0, 0.42, 0.56, 1],
        outputRange: [0, 0, toAmbient, toAmbient],
      });
      cx.save();
      cx.scale(1, inScaleY);
      drawLocalSingleEye(cx, index, tSpec, inAlpha, toTint === "coral", toPalette, channels, scene.ambientActive, false, true);
      cx.restore();
    }

    cx.restore();
  }

  // Expression mouth
  const mouthX = addCanvasNumbers(
    addCanvasNumbers(310, gazeMouthX),
    addCanvasNumbers(nativeLerp(u, fromRecipe.mouth.dx ?? 0, toRecipe.mouth.dx ?? 0, transitioning), toKin.mouthDx),
  );
  const mouthY = addCanvasNumbers(
    addCanvasNumbers(263, gazeMouthY),
    addCanvasNumbers(nativeLerp(u, fromRecipe.mouth.dy ?? 0, toRecipe.mouth.dy ?? 0, transitioning), toKin.mouthDy),
  );
  cx.save();
  cx.translate(mouthX, mouthY);
  if (!transitioning || fromRecipe.mouth.kind === toRecipe.mouth.kind) {
    const mScale = mulCanvasNumbers(
      nativeLerp(u, fromRecipe.mouth.scale ?? 1, toRecipe.mouth.scale ?? 1, transitioning),
      toKin.mouthScale,
    );
    const tiltRad = mulCanvasNumbers(
      nativeLerp(u, fromRecipe.mouth.tiltDeg ?? 0, toRecipe.mouth.tiltDeg ?? 0, transitioning),
      Math.PI / 180,
    );
    const mAlpha = mulCanvasNumbers(
      blendedAmbient,
      nativeLerp(u, fromRecipe.mouth.opacity ?? 1, toRecipe.mouth.opacity ?? 1, transitioning),
    );
    if (tiltRad !== 0) cx.rotate(tiltRad);
    if (mScale !== 1) cx.scale(mScale, mScale);
    drawLocalMouthShape(cx, toRecipe.mouth, mAlpha, blendedStroke, blendedCore, channels, scene.ambientActive);
  } else {
    if (fromRecipe.mouth.kind !== "none") {
      const outSy = u.interpolate({ inputRange: [0, 0.42, 1], outputRange: [1, 0.14, 0.14] });
      const outSx = u.interpolate({ inputRange: [0, 0.42, 1], outputRange: [1, 0.84, 0.84] });
      const outAlpha = mulCanvasNumbers(
        fromRecipe.mouth.opacity ?? 1,
        u.interpolate({ inputRange: [0, 0.42, 1], outputRange: [fromAmbient, 0, 0] }),
      );
      cx.save();
      if (fromRecipe.mouth.tiltDeg) cx.rotate((fromRecipe.mouth.tiltDeg * Math.PI) / 180);
      cx.scale(
        mulCanvasNumbers(outSx, fromRecipe.mouth.scale ?? 1),
        mulCanvasNumbers(outSy, fromRecipe.mouth.scale ?? 1),
      );
      drawLocalMouthShape(cx, fromRecipe.mouth, outAlpha, fromPalette.stroke, fromPalette.core, channels, scene.ambientActive);
      cx.restore();
    }
    if (toRecipe.mouth.kind !== "none") {
      const inSy = u.interpolate({ inputRange: [0, 0.42, 0.84, 1], outputRange: [0.16, 0.16, 1.05, 1] });
      const inSx = u.interpolate({ inputRange: [0, 0.42, 1], outputRange: [0.84, 0.84, 1] });
      const inAlpha = mulCanvasNumbers(
        toRecipe.mouth.opacity ?? 1,
        u.interpolate({ inputRange: [0, 0.42, 0.56, 1], outputRange: [0, 0, toAmbient, toAmbient] }),
      );
      cx.save();
      if (toRecipe.mouth.tiltDeg) cx.rotate((toRecipe.mouth.tiltDeg * Math.PI) / 180);
      cx.scale(
        mulCanvasNumbers(inSx, mulCanvasNumbers(toRecipe.mouth.scale ?? 1, toKin.mouthScale)),
        mulCanvasNumbers(inSy, mulCanvasNumbers(toRecipe.mouth.scale ?? 1, toKin.mouthScale)),
      );
      drawLocalMouthShape(cx, toRecipe.mouth, inAlpha, toPalette.stroke, toPalette.core, channels, scene.ambientActive);
      cx.restore();
    }
  }
  cx.restore();

  renderGlyphLayer(false);
  cx.restore();
}
