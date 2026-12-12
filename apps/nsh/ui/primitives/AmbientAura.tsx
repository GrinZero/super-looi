import {
  Canvas,
  colorScheme,
  createAnimatedValue,
  effect,
  lifecycle,
  reduceMotion,
  Shader,
  shadersAvailable,
  signal,
  token,
  View,
} from "nsh";

export type AmbientAuraTone = "idle" | "live" | "attention";
export type AmbientAuraVariant = "horizon" | "voice_orb";

const HORIZON_WGSL = `
struct Uniforms {
  primary: vec4f,
  ambient: vec4f,
  intensity: f32,
  phase: f32,
};

fn shade(uv: vec2f) -> vec4f {
  let t = nsh.time * 0.45 + uniforms.phase;
  let wave_x = 0.5 + 0.18 * sin(t * 0.85) + 0.08 * cos(t * 0.42);
  let dx = (uv.x - wave_x) * 1.45;
  let dy = uv.y * 2.15;
  let radial = exp(-(dx * dx * 1.8 + dy * dy * 2.4));

  let drift_x = 0.5 + 0.30 * cos(t * 0.62 + 1.4);
  let dx2 = (uv.x - drift_x) * 1.25;
  let secondary = exp(-(dx2 * dx2 * 2.2 + dy * dy * 3.0)) * 0.55;

  let hairline = exp(-pow(uv.y * 16.0, 2.0)) * (0.28 + 0.72 * radial);
  let mix_ratio = clamp(secondary / (radial + secondary + 0.001), 0.0, 1.0);
  let rgb = mix(uniforms.primary.rgb, uniforms.ambient.rgb, mix_ratio * 0.45);
  let alpha = clamp((radial * 0.62 + secondary * 0.38 + hairline * 0.32) * uniforms.intensity, 0.0, 0.36);
  return vec4f(rgb, alpha);
}
`;

const VOICE_ORB_WGSL = `
struct Uniforms {
  primary: vec4f,
  ambient: vec4f,
  intensity: f32,
  level: f32,
};

fn shade(uv: vec2f) -> vec4f {
  let t = nsh.time * 0.9;
  let p = (uv - vec2f(0.5, 0.46)) * vec2f(1.35, 1.0);
  let r = length(p);
  let breathe = 0.24 + uniforms.level * 0.18 + 0.025 * sin(t * 1.6);
  let core = exp(-pow(r / max(0.14, breathe), 2.0));
  let ring_radius = breathe * 1.32;
  let ring = exp(-pow((r - ring_radius) * 11.0, 2.0)) * (0.28 + uniforms.level * 0.55);
  let angle = atan2(p.y, p.x);
  let ripple = 0.5 + 0.5 * sin(angle * 3.0 - t * 1.4);
  let rgb = mix(uniforms.primary.rgb, uniforms.ambient.rgb, ripple * 0.38);
  let alpha = clamp((core * 0.52 + ring * 0.48) * uniforms.intensity, 0.0, 0.44);
  return vec4f(rgb, alpha);
}
`;

/** Subtle GPU shader atmosphere for the Control Deck horizon and Voice Stage orb, with automatic Canvas fallback and reduced-motion pause. */
export function AmbientAura(props: {
  variant?: AmbientAuraVariant;
  tone?: AmbientAuraTone;
  active?: boolean;
  level?: number;
  class?: string;
}) {
  const shaderFailed = signal(false);
  const animatedLevel = createAnimatedValue(0);

  effect(() => {
    const target = Math.max(0, Math.min(1, props.level ?? 0));
    if (reduceMotion()) {
      animatedLevel.set(target);
      return;
    }
    void animatedLevel.timing(target, { duration: 110, easing: "easeOut" });
  });

  const variant = (): AmbientAuraVariant => props.variant ?? "horizon";
  const tone = (): AmbientAuraTone => props.tone ?? "idle";
  const isDark = () => colorScheme() === "dark";

  const primaryToken = () => {
    if (tone() === "live") return "deck-aura-live";
    if (tone() === "attention") return "deck-aura-warn";
    return "deck-aura-primary";
  };

  const intensity = () => {
    if (variant() === "voice_orb") {
      if (tone() === "live") return isDark() ? 0.58 : 0.34;
      if (tone() === "attention") return isDark() ? 0.46 : 0.28;
      return isDark() ? 0.28 : 0.16;
    }
    if (tone() === "live") return isDark() ? 0.34 : 0.22;
    if (tone() === "attention") return isDark() ? 0.32 : 0.20;
    return isDark() ? 0.20 : 0.14;
  };

  const paused = () =>
    reduceMotion() ||
    lifecycle() !== "active" ||
    props.active === false ||
    tone() === "idle";

  const useShader = () => shadersAvailable() && !shaderFailed();

  return (
    <View
      class={props.class ?? "absolute inset-0 overflow-hidden"}
      style={{ pointerEvents: "none" }}
      accessibilityElementsHidden={true}
    >
      <If
        when={useShader()}
        else={
          <Canvas
            class="flex-1"
            accessibilityElementsHidden={true}
            draw={(cx, size) => {
              const w = size.width;
              const h = size.height;
              if (w <= 0 || h <= 0) return;
              cx.clearRect(0, 0, w, h);
              const centerX = w * 0.5;
              const centerY = variant() === "voice_orb" ? h * 0.46 : 0;
              const radius = variant() === "voice_orb" ? Math.max(w, h) * 0.52 : Math.max(w * 0.55, h * 1.4);
              const grad = cx.createRadialGradient(centerX, centerY, 0, centerX, centerY, radius);
              cx.globalAlpha = intensity() * 0.55;
              grad.addColorStop(0, token(primaryToken()));
              grad.addColorStop(1, token("transparent"));
              cx.fillStyle = grad;
              cx.fillRect(0, 0, w, h);
              cx.globalAlpha = 1;
            }}
          />
        }
      >
        <Shader
          class="flex-1"
          accessibilityElementsHidden={true}
          renderScale={0.5}
          paused={paused()}
          source={variant() === "voice_orb" ? VOICE_ORB_WGSL : HORIZON_WGSL}
          uniforms={
            variant() === "voice_orb"
              ? {
                  primary: token(primaryToken()),
                  ambient: token("deck-aura-ambient"),
                  intensity: intensity(),
                  level: animatedLevel,
                }
              : {
                  primary: token(primaryToken()),
                  ambient: token("deck-aura-ambient"),
                  intensity: intensity(),
                  phase: 0.4,
                }
          }
          onError={() => shaderFailed.set(true)}
        />
      </If>
    </View>
  );
}
