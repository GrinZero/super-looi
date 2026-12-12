import { safeAreaInsets, signal } from "nsh";

export interface HorizontalCutoutInsets {
  readonly left: number;
  readonly right: number;
}

/** Shared display cutout insets populated by App root from host bridge events so overlays avoid camera islands automatically. */
const cutoutSignal = signal<HorizontalCutoutInsets>({ left: 0, right: 0 });

export function setDisplayCutoutInsets(insets: HorizontalCutoutInsets): void {
  const current = cutoutSignal();
  if (current.left !== insets.left || current.right !== insets.right) {
    cutoutSignal.set({ left: insets.left, right: insets.right });
  }
}

export function displayCutoutInsets(): HorizontalCutoutInsets {
  return cutoutSignal();
}

/** Effective screen safe insets combining platform safe areas with Android/iOS cutout compensation. */
export function effectiveSafeInsets(): {
  top: number;
  bottom: number;
  left: number;
  right: number;
} {
  const sa = safeAreaInsets()();
  const cutout = cutoutSignal();
  return {
    top: sa.top,
    bottom: sa.bottom,
    left: sa.left + cutout.left,
    right: sa.right + cutout.right,
  };
}
