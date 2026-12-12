import { computed, createMotion, effect, reduceMotion, signal, View, type JSX } from "nsh";

/**
 * Builds a page on its first visit, then preserves its drafts and scroll position.
 * Plays a crisp 150ms fade-in + 6pt settle when reactivated (instant when reduceMotion is on).
 */
export function RetainedPage(props: { active: boolean; children?: JSX.Element }) {
  const active = computed(() => props.active);
  const visited = signal(active());
  const motion = createMotion();
  let hasVisited = visited();
  let wasActive = active();

  effect(() => {
    const nowActive = active();
    if (!hasVisited && nowActive) {
      hasVisited = true;
      visited.set(true);
    }
    if (nowActive && !wasActive) {
      if (reduceMotion()) {
        motion.opacity.set(1);
        motion.translateY.set(0);
      } else {
        motion.opacity.set(0.92);
        motion.translateY.set(6);
        void motion.opacity.timing(1, { duration: 150, easing: "easeOut" });
        void motion.translateY.timing(0, { duration: 150, easing: "easeOut" });
      }
    }
    wasActive = nowActive;
  });

  return (
    <If when={visited()}>
      <View
        class="flex-1 flex-col min-h-0 min-w-0"
        style={{
          ...motion.style,
          display: active() ? "flex" : "none",
        }}
      >
        {props.children}
      </View>
    </If>
  );
}
