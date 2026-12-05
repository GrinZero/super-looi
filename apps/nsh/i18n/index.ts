import "@formatjs/intl-locale/polyfill.js";
import "@formatjs/intl-pluralrules/polyfill.js";
import "@formatjs/intl-pluralrules/locale-data/en.js";
import "@formatjs/intl-pluralrules/locale-data/zh.js";
import i18next from "i18next";
import { pluginsEn, pluginsZh } from "./plugins-catalog";
import { extraEn, extraZh } from "./extra-catalog";
import { en, zh } from "./catalog";
import { runtimeEn, runtimeZh } from "./runtime-catalog";
import { tieredModelsEn, tieredModelsZh } from "./tiered-models-catalog";
import { updatesEn, updatesZh } from "./updates-catalog";

export type AppLocale = "zh-CN" | "en-US";
export type LanguagePreference = "system" | AppLocale;
export type MessageKey =
  | keyof typeof zh
  | keyof typeof runtimeZh
  | keyof typeof extraZh
  | keyof typeof pluginsZh
  | keyof typeof tieredModelsZh
  | keyof typeof updatesZh
  | "taskCount";

export function resolveLocale(preference: LanguagePreference, systemLocale: string): AppLocale {
  if (preference !== "system") return preference;
  return /^en(?:-|$)/i.test(systemLocale) ? "en-US" : "zh-CN";
}

const engine = i18next.createInstance();
void engine.init({
  initAsync: false,
  lng: "zh-CN",
  fallbackLng: "zh-CN",
  resources: {
    "zh-CN": { translation: { ...zh, ...runtimeZh, ...extraZh, ...pluginsZh, ...tieredModelsZh, ...updatesZh } },
    "en-US": { translation: { ...en, ...runtimeEn, ...extraEn, ...pluginsEn, ...tieredModelsEn, ...updatesEn } },
  },
  interpolation: { escapeValue: false },
});

// The single app store owns preference and system-locale reactivity.
let readLocale: () => AppLocale = () => "zh-CN";
export function bindLocale(reader: () => AppLocale): void { readLocale = reader; }
export function t(key: MessageKey, parameters?: Record<string, unknown>): string {
  return String(engine.t(key, { ...parameters, lng: readLocale() }));
}
/** Each signed UI carries the locale entries from its own release. */
export function pluginTranslator(id: string, messages: Record<AppLocale, Record<string, string>>) {
  const namespace = `plugin.${id}`;
  for (const locale of ["en-US", "zh-CN"] as const) {
    engine.removeResourceBundle(locale, namespace);
    engine.addResourceBundle(locale, namespace, messages[locale]);
  }
  return (key: string, parameters?: Record<string, unknown>) =>
    String(engine.t(key, { ...parameters, lng: readLocale(), ns: [namespace, "translation"] }));
}
export function formatDate(value: string | number | Date, options: Intl.DateTimeFormatOptions = {}): string {
  return new Intl.DateTimeFormat(readLocale(), options).format(new Date(value));
}
export function formatNumber(value: number): string {
  return new Intl.NumberFormat(readLocale()).format(value);
}

/** Runtime messages carry a stable identifier; user/model text remains untouched. */
export function translateMessage(value: string): string {
  if (!value.startsWith("@looi:")) {
    return Object.hasOwn(extraZh, value) || Object.hasOwn(tieredModelsZh, value)
      ? t(value as MessageKey)
      : value;
  }
  const separator = value.indexOf("|");
  return separator < 0 ? t(value.slice(6) as MessageKey) : t(value.slice(6, separator) as MessageKey, JSON.parse(value.slice(separator + 1)));
}
