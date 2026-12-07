import { effect } from "nsh";
import type { PluginViewContext } from "../../../ui/plugins/ui-contracts";
import type {
  WerewolfCommand,
  WerewolfLocale,
  WerewolfPublicState,
} from "../contracts";
import { normalizeWerewolfLocale } from "../i18n";
import { readWerewolfState } from "./StageCapsule";

const inFlightLocaleByCtx = new WeakMap<object, WerewolfLocale>();

export function useSyncWerewolfLocale(
  ctx: PluginViewContext<WerewolfPublicState, WerewolfCommand>,
): void {
  effect(() => {
    const enabled = ctx.enabled();
    const lifecycle = ctx.lifecycle();
    const locale = normalizeWerewolfLocale(ctx.locale());
    const stateLocale = normalizeWerewolfLocale(readWerewolfState(ctx).locale);
    if (!enabled || lifecycle !== "active") {
      return;
    }
    if (stateLocale === locale) {
      return;
    }
    const ctxKey = ctx as object;
    if (inFlightLocaleByCtx.get(ctxKey) === locale) {
      return;
    }
    inFlightLocaleByCtx.set(ctxKey, locale);
    void ctx
      .sendCommand({ type: "set_locale", locale })
      .catch(() => {})
      .finally(() => {
        if (inFlightLocaleByCtx.get(ctxKey) === locale) {
          inFlightLocaleByCtx.delete(ctxKey);
        }
      });
  });
}
