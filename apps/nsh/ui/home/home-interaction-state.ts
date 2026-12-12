import { cleanup, signal } from "nsh";

/** Local optimistic slider drafts + double-tap action busy tracker for Home device controls. */
export function createHomeInteractionState() {
  const sliderDrafts = signal<Record<string, number>>({});
  const busyActions = signal<Record<string, boolean>>({});
  const sliderTimers = new Map<string, ReturnType<typeof setTimeout>>();
  cleanup(() => {
    for (const timer of sliderTimers.values()) clearTimeout(timer);
    sliderTimers.clear();
  });

  const readSlider = (key: string, fallback: number): number => {
    const val = sliderDrafts()[key];
    return val !== undefined ? val : fallback;
  };

  const setSliderDraft = (key: string, value: number) => {
    const prevTimer = sliderTimers.get(key);
    if (prevTimer) {
      clearTimeout(prevTimer);
      sliderTimers.delete(key);
    }
    sliderDrafts.update((prev) => ({ ...prev, [key]: value }));
  };

  const commitSliderDraft = (key: string, value: number) => {
    setSliderDraft(key, value);
    const timer = setTimeout(() => {
      sliderTimers.delete(key);
      sliderDrafts.update((prev) => {
        if (!(key in prev)) return prev;
        const next = { ...prev };
        delete next[key];
        return next;
      });
    }, 1800);
    sliderTimers.set(key, timer);
  };

  const isActionBusy = (id: string) => Boolean(busyActions()[id]);
  const setActionBusy = (id: string, busy: boolean) => {
    busyActions.update((prev) => {
      if (busy) return { ...prev, [id]: true };
      if (!(id in prev)) return prev;
      const next = { ...prev };
      delete next[id];
      return next;
    });
  };

  return {
    busyActions,
    readSlider,
    setSliderDraft,
    commitSliderDraft,
    isActionBusy,
    setActionBusy,
  };
}
