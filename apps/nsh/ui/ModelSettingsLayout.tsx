import { Scroll, View, windowSize, type JSX } from "nsh";

export function ModelSettingsLayout(props: { left: () => JSX.Element; right: () => JSX.Element }) {
  const wide = () => windowSize().width >= 600;

  return (
    <If
      when={wide()}
      else={
        <Scroll class="flex-1" contentClass="gap-3.5 pb-6">
          {props.left()}
          {props.right()}
        </Scroll>
      }
    >
      <View class="flex-1 flex-row gap-3.5 min-h-0">
        <View style={{ flex: 7, minWidth: 0, minHeight: 0 }}>
          <Scroll class="flex-1" contentClass="gap-3 pb-4">
            {props.left()}
          </Scroll>
        </View>
        <View style={{ flex: 5, minWidth: 0, minHeight: 0 }}>
          <Scroll class="flex-1" contentClass="gap-3 pb-4">
            {props.right()}
          </Scroll>
        </View>
      </View>
    </If>
  );
}
