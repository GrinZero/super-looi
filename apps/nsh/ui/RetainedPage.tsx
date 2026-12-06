import { computed, effect, signal, View, type JSX } from "nsh";

/** Builds a page on its first visit, then keeps its drafts and scroll position. */
export function RetainedPage(props: { active: boolean; children?: JSX.Element }) {
  const active = computed(() => props.active);
  const visited = signal(active());
  let hasVisited = visited();

  effect(() => {
    if (hasVisited) return;
    if (active()) {
      hasVisited = true;
      visited.set(true);
    }
  });

  return (
    <If when={visited()}>
      <View
        class="flex-1 flex-col min-h-0 min-w-0"
        style={{
          display: active() ? "flex" : "none",
        }}
      >
        {props.children}
      </View>
    </If>
  );
}
