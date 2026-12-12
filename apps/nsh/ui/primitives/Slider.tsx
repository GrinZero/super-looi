import { Slider } from "nsh/base";

/** App-owned vertical slider using `Slider` from `nsh/base` with styled track, indicator, range and thumb parts. */
export function VerticalPitchSlider(props: {
  value: number;
  min: number;
  max: number;
  step: number;
  disabled?: boolean;
  accessibilityLabel: string;
  testID?: string;
  onChange: (value: number) => void;
  onChangeEnd?: (value: number) => void;
}) {
  return (
    <Slider
      testID={props.testID}
      axis="vertical"
      min={props.min}
      max={props.max}
      step={props.step}
      value={props.value}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      onChange={(ev) => {
        if (typeof ev.value === "number") {
          props.onChange(ev.value);
        }
      }}
      onChangeEnd={(ev) => {
        if (typeof ev.value === "number") {
          props.onChangeEnd?.(ev.value);
        }
      }}
      class="w-11 h-28 items-center justify-center disabled:opacity-40"
      trackClass="w-11 h-full items-center justify-center"
      indicatorClass="w-2 h-full rounded-full bg-border items-center"
      rangeClass="w-2 rounded-full bg-foreground"
      thumbClass="w-5 h-5 rounded-full bg-foreground border-2 border-card active:scale-110 motion-reduce:active:scale-100 focus:border-ring"
    />
  );
}

/** App-owned horizontal slider using `Slider` from `nsh/base` with styled track, indicator, range and thumb parts. */
export function HorizontalValueSlider(props: {
  value: number;
  min: number;
  max: number;
  step: number;
  disabled?: boolean;
  accessibilityLabel: string;
  testID?: string;
  onChange: (value: number) => void;
  onChangeEnd?: (value: number) => void;
}) {
  return (
    <Slider
      testID={props.testID}
      axis="horizontal"
      min={props.min}
      max={props.max}
      step={props.step}
      value={props.value}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      onChange={(ev) => {
        if (typeof ev.value === "number") {
          props.onChange(ev.value);
        }
      }}
      onChangeEnd={(ev) => {
        if (typeof ev.value === "number") {
          props.onChangeEnd?.(ev.value);
        }
      }}
      class="w-full h-11 items-center justify-center disabled:opacity-40"
      trackClass="w-full h-11 justify-center"
      indicatorClass="w-full h-2 rounded-full bg-border justify-center"
      rangeClass="h-2 rounded-full bg-foreground"
      thumbClass="w-5 h-5 rounded-full bg-foreground border-2 border-card active:scale-110 motion-reduce:active:scale-100 focus:border-ring"
    />
  );
}
