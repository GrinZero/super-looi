import { t } from "../../i18n";
import { Canvas, createMotion, effect, lifecycle, openUrl, reduceMotion, Text, token, View } from "nsh";
import { Button, Link, Tooltip } from "nsh/base";
import { ActionIcon, type ActionIconName } from "../HomeIcons";
import { UiIcon } from "./Icon";

const iconButtonStyles = {
  muted: {
    classes:
      "bg-muted border-border hover:bg-accent focus-visible:ring-ring focus-visible:ring-offset-card",
    tone: "foreground",
  },
  primary: {
    classes:
      "bg-primary border-transparent focus-visible:ring-ring focus-visible:ring-offset-card",
    tone: "primaryFg",
  },
  outline: {
    classes:
      "bg-card border-border hover:bg-muted focus-visible:ring-ring focus-visible:ring-offset-card",
    tone: "foreground",
  },
  danger: {
    classes:
      "bg-card border-destructive-border hover:bg-destructive-bg focus-visible:ring-ring focus-visible:ring-offset-card",
    tone: "destructive",
  },
  stage: {
    classes:
      "bg-stage-tile border-stage-pill-border hover:bg-stage-hover-bg focus-visible:ring-stage-ring focus-visible:ring-offset-stage-bg",
    tone: "stageFg",
  },
} as const;

/** Shared toolbar icon button with native spin loading motion and reduced-motion fallback. */
export function IconButton(props: {
  icon: ActionIconName;
  label: string;
  onPress: () => void;
  testID?: string;
  kind?: "primary" | "outline" | "danger" | "stage";
  disabled?: boolean;
  busy?: boolean;
}) {
  const rotation = createMotion();
  effect(() => {
    if (props.busy && lifecycle() === "active" && !reduceMotion()) {
      void rotation.play("spin");
    } else {
      rotation.reset();
    }
    return () => rotation.stop();
  });

  const appearance = () => iconButtonStyles[props.kind ?? "muted"];

  return (
    <Button
      testID={props.testID}
      accessibilityLabel={props.label}
      disabled={props.disabled || props.busy}
      onPress={() => props.onPress()}
      tooltip={
        <Tooltip
          placement="bottom"
          class={
            props.kind === "stage"
              ? "bg-stage-popover border border-stage-popover-border rounded-lg px-2.5 py-1.5"
              : "bg-popover border border-border rounded-lg px-2.5 py-1.5"
          }
        >
          <Text
            class={
              props.kind === "stage"
                ? "text-stage-fg text-xs"
                : "text-popover-foreground text-xs"
            }
          >
            {props.label}
          </Text>
        </Tooltip>
      }
      class={`w-11 h-11 shrink-0 rounded-full border items-center justify-center active:opacity-75 active:scale-[0.95] motion-reduce:active:scale-100 transition duration-150 motion-reduce:transition-none focus-visible:ring-2 focus-visible:ring-offset-2 ${appearance().classes} ${props.busy ? "disabled:opacity-60" : "disabled:opacity-35"}`}
    >
      <View class="w-5 h-5" style={rotation.style}>
        <ActionIcon name={props.icon} tone={appearance().tone} size={20} />
      </View>
    </Button>
  );
}

/** External link with semantic Link role, vector arrow icon, and 48pt touch target. */
export function ExternalLink(props: {
  label: string;
  href: string;
  accessibilityLabel?: string;
  testID?: string;
  onError: (message: string) => void;
}) {
  return (
    <Link
      testID={props.testID}
      href={props.href}
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      openWith="app"
      onOpen={({ href }) => {
        void openUrl(href)
          .then(({ opened }) => {
            if (!opened) props.onError(`openUrl ${href}: ${t("linkNoHandler")}`);
          })
          .catch((cause) => {
            const code =
              cause && typeof cause === "object" && "code" in cause
                ? ` [${String(cause.code)}]`
                : "";
            props.onError(
              `openUrl${code} ${href}: ${cause instanceof Error ? cause.message : String(cause)}`,
            );
          });
      }}
      class="min-h-12 min-w-12 px-2 rounded-lg items-center justify-center hover:bg-muted active:bg-muted focus-visible:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card transition-colors duration-150 motion-reduce:transition-none"
    >
      <View class="flex-row items-center gap-1">
        <Text class="text-muted-foreground text-xs underline">{props.label}</Text>
        <UiIcon name="arrowUpRight" size={13} tone="muted" strokeWidth={1.8} />
      </View>
    </Link>
  );
}

/** App-owned primary/quiet/danger action button using the theme radius scale, accessible states and reduced motion. */
export function ActionButton(props: {
  label: string;
  onPress: () => void;
  disabled?: boolean;
  busy?: boolean;
  selected?: boolean;
  kind?: "primary" | "quiet" | "danger";
  testID?: string;
  compact?: boolean;
}) {
  const spinMotion = createMotion();
  effect(() => {
    if (props.busy && lifecycle() === "active" && !reduceMotion()) {
      void spinMotion.play("spin");
    } else {
      spinMotion.reset();
    }
    return () => spinMotion.stop();
  });

  const containerClass = () => {
    const base = props.compact
      ? "min-h-11 rounded-xl px-3.5"
      : "min-h-12 rounded-(--radius) px-5";
    const disabledOpacity = props.busy ? "disabled:opacity-75" : "disabled:opacity-35";
    const interaction =
      `flex-row items-center justify-center gap-1.5 transition duration-150 motion-reduce:transition-none active:scale-[0.97] motion-reduce:active:scale-100 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-card ${disabledOpacity}`;

    if (props.kind === "primary") {
      return `${base} bg-primary border border-transparent active:opacity-80 ${interaction}`;
    }
    if (props.kind === "danger") {
      return `${base} border border-destructive-border bg-card hover:bg-destructive-bg active:opacity-75 ${interaction}`;
    }
    if (props.selected) {
      return `${base} border border-ring bg-accent hover:bg-accent active:opacity-80 ${interaction}`;
    }
    return `${base} border border-border bg-card hover:bg-muted active:bg-muted ${interaction}`;
  };

  const textClass = () => {
    const size = props.compact ? "text-sm" : "text-sm";
    if (props.kind === "primary") {
      return `text-primary-foreground ${size} font-semibold`;
    }
    if (props.kind === "danger") {
      return `text-destructive ${size} font-medium`;
    }
    return props.selected
      ? `text-foreground ${size} font-semibold`
      : `text-foreground ${size} font-medium`;
  };

  const spinnerStroke = () =>
    props.kind === "primary"
      ? "primary-foreground"
      : props.kind === "danger"
        ? "destructive"
        : "foreground";

  return (
    <Button
      testID={props.testID}
      disabled={props.disabled || props.busy}
      selected={props.selected}
      onPress={() => props.onPress()}
      class={containerClass()}
    >
      <If when={Boolean(props.busy)}>
        <Canvas
          class="w-3.5 h-3.5 shrink-0"
          style={spinMotion.style}
          accessibilityElementsHidden={true}
          draw={(cx, size) => {
            const radius = Math.min(size.width, size.height) / 2 - 1.5;
            cx.lineWidth = 1.8;
            cx.strokeStyle = token("border");
            cx.beginPath();
            cx.arc(size.width / 2, size.height / 2, radius, 0, Math.PI * 2);
            cx.stroke();
            cx.strokeStyle = token(spinnerStroke());
            cx.lineCap = "round";
            cx.beginPath();
            cx.arc(size.width / 2, size.height / 2, radius, -Math.PI / 2, Math.PI / 4);
            cx.stroke();
          }}
        />
      </If>
      <Text class={textClass()} style={{ numberOfLines: 1 }}>
        {props.label}
      </Text>
    </Button>
  );
}
