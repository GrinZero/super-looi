import "@formatjs/intl-locale/polyfill.js";
import "@formatjs/intl-pluralrules/polyfill.js";
import "@formatjs/intl-pluralrules/locale-data/en.js";
import "@formatjs/intl-pluralrules/locale-data/zh.js";
import i18next from "i18next";
import { pluginsEn, pluginsZh } from "./plugins-catalog";
import { extraEn, extraZh } from "./extra-catalog";
import { homeAndTraceEn, homeAndTraceZh } from "./home-and-trace-catalog";
import { en, zh } from "./catalog";
import { runtimeEn, runtimeZh } from "./runtime-catalog";
import { tieredModelsEn, tieredModelsZh } from "./tiered-models-catalog";
import { updatesEn, updatesZh } from "./updates-catalog";
import { uxCraftEn, uxCraftZh } from "./ux-craft-catalog";

export type AppLocale = "zh-CN" | "en-US";
export type LanguagePreference = "system" | AppLocale;
export type MessageKey =
  | keyof typeof zh
  | keyof typeof runtimeZh
  | keyof typeof extraZh
  | keyof typeof homeAndTraceZh
  | keyof typeof pluginsZh
  | keyof typeof tieredModelsZh
  | keyof typeof updatesZh
  | keyof typeof uxCraftZh
  | "taskCount";

export function resolveLocale(preference: LanguagePreference, systemLocale: string): AppLocale {
  if (preference !== "system") return preference;
  return /^en(?:-|$)/i.test(systemLocale) ? "en-US" : "zh-CN";
}

const zhResources: Record<string, string> = {
  ...zh,
  ...runtimeZh,
  ...extraZh,
  ...homeAndTraceZh,
  ...pluginsZh,
  ...tieredModelsZh,
  ...updatesZh,
  ...uxCraftZh,
};
const enResources: Record<string, string> = {
  ...en,
  ...runtimeEn,
  ...extraEn,
  ...homeAndTraceEn,
  ...pluginsEn,
  ...tieredModelsEn,
  ...updatesEn,
  ...uxCraftEn,
};
const zhDict = new Map<string, string>(Object.entries(zhResources));
const enDict = new Map<string, string>(Object.entries(enResources));
const extraMessageKeys = new Set<string>([
  ...Object.keys(extraZh),
  ...Object.keys(tieredModelsZh),
]);

type PluginBundleMaps = Record<AppLocale, Map<string, string>>;
const pluginBundles = new Map<string, PluginBundleMaps>();

const engine = i18next.createInstance();
void engine.init({
  initAsync: false,
  lng: "zh-CN",
  fallbackLng: "zh-CN",
  resources: {
    "zh-CN": { translation: zhResources },
    "en-US": { translation: enResources },
  },
  interpolation: { escapeValue: false },
});

const DEFAULT_DATE_FORMATTERS: Record<AppLocale, Intl.DateTimeFormat> = {
  "zh-CN": new Intl.DateTimeFormat("zh-CN"),
  "en-US": new Intl.DateTimeFormat("en-US"),
};
const DEFAULT_NUMBER_FORMATTERS: Record<AppLocale, Intl.NumberFormat> = {
  "zh-CN": new Intl.NumberFormat("zh-CN"),
  "en-US": new Intl.NumberFormat("en-US"),
};
const DATE_FORMATTER_CACHE_LIMIT = 64;
const NUMBER_FORMATTER_CACHE_LIMIT = 16;
const dateFormatterCache = new Map<string, Intl.DateTimeFormat>();
const numberFormatterCache = new Map<string, Intl.NumberFormat>();

function hasSpecialI18nextParam(parameters: Record<string, unknown>): boolean {
  return (
    "count" in parameters ||
    "context" in parameters ||
    "defaultValue" in parameters ||
    "ns" in parameters ||
    "lng" in parameters ||
    "lngs" in parameters ||
    "fallbackLng" in parameters ||
    "ordinal" in parameters ||
    "replace" in parameters ||
    "returnObjects" in parameters ||
    "postProcess" in parameters ||
    "interpolation" in parameters
  );
}

function interpolateFast(
  template: string,
  parameters?: Record<string, unknown>,
): string | null {
  if (parameters === undefined) {
    return template.includes("$t(") ? null : template;
  }
  if (hasSpecialI18nextParam(parameters)) return null;
  let open = template.indexOf("{{");
  if (open === -1) {
    return template.includes("$t(") ? null : template;
  }
  if (template.includes("$t(")) return null;
  let out = "";
  let cursor = 0;
  while (open !== -1) {
    const close = template.indexOf("}}", open + 2);
    if (close === -1) return null;
    const rawKey = template.slice(open + 2, close).trim();
    if (
      !rawKey ||
      rawKey.includes(",") ||
      rawKey.includes(".") ||
      rawKey.includes("{{")
    ) {
      return null;
    }
    out += template.slice(cursor, open);
    if (Object.hasOwn(parameters, rawKey)) {
      const value = parameters[rawKey];
      out += value === undefined || value === null ? "" : String(value);
    } else {
      out += template.slice(open, close + 2);
    }
    cursor = close + 2;
    open = template.indexOf("{{", cursor);
  }
  out += template.slice(cursor);
  return out;
}

function lookupBaseTemplate(key: string, locale: AppLocale): string | undefined {
  return locale === "en-US" ? (enDict.get(key) ?? zhDict.get(key)) : zhDict.get(key);
}

function isEmptyDateOptions(options: Intl.DateTimeFormatOptions): boolean {
  for (const key in options) {
    if (Object.hasOwn(options, key) && options[key as keyof Intl.DateTimeFormatOptions] !== undefined) {
      return false;
    }
  }
  return true;
}

function buildDateCacheKey(locale: AppLocale, options: Intl.DateTimeFormatOptions): string {
  const keys = Object.keys(options).sort();
  let key = locale;
  for (const name of keys) {
    const value = options[name as keyof Intl.DateTimeFormatOptions];
    if (value !== undefined) {
      key += `|${name}:${String(value)}`;
    }
  }
  return key;
}

// The single app store owns preference and system-locale reactivity.
let readLocale: () => AppLocale = () => "zh-CN";
export function bindLocale(reader: () => AppLocale): void { readLocale = reader; }
export function currentLocale(): AppLocale { return readLocale(); }
export function t(key: MessageKey, parameters?: Record<string, unknown>): string {
  const locale = readLocale();
  const template = lookupBaseTemplate(key, locale);
  if (template !== undefined) {
    const fast = interpolateFast(template, parameters);
    if (fast !== null) return fast;
  }
  return String(engine.t(key, parameters ? { ...parameters, lng: locale } : { lng: locale }));
}
/** Each signed UI carries the locale entries from its own release. */
export function pluginTranslator(id: string, messages: Record<AppLocale, Record<string, string>>) {
  const namespace = `plugin.${id}`;
  const bundleMaps: PluginBundleMaps = {
    "en-US": new Map<string, string>(Object.entries(messages["en-US"] ?? {})),
    "zh-CN": new Map<string, string>(Object.entries(messages["zh-CN"] ?? {})),
  };
  pluginBundles.set(namespace, bundleMaps);
  for (const locale of ["en-US", "zh-CN"] as const) {
    engine.removeResourceBundle(locale, namespace);
    engine.addResourceBundle(locale, namespace, messages[locale]);
  }
  return (key: string, parameters?: Record<string, unknown>) => {
    const locale = readLocale();
    const activeBundles = pluginBundles.get(namespace);
    let template = activeBundles
      ? (locale === "en-US"
          ? (activeBundles["en-US"].get(key) ?? activeBundles["zh-CN"].get(key))
          : activeBundles["zh-CN"].get(key))
      : undefined;
    if (template === undefined) {
      template = lookupBaseTemplate(key, locale);
    }
    if (template !== undefined) {
      const fast = interpolateFast(template, parameters);
      if (fast !== null) return fast;
    }
    return String(
      engine.t(key, parameters ? { ...parameters, lng: locale, ns: [namespace, "translation"] } : { lng: locale, ns: [namespace, "translation"] }),
    );
  };
}
export function formatDate(value: string | number | Date, options: Intl.DateTimeFormatOptions = {}): string {
  const locale = readLocale();
  const date = value instanceof Date ? value : new Date(value);
  if (isEmptyDateOptions(options)) {
    const fmt = DEFAULT_DATE_FORMATTERS[locale];
    if (fmt) return fmt.format(date);
  }
  const cacheKey = buildDateCacheKey(locale, options);
  let fmt = dateFormatterCache.get(cacheKey);
  if (!fmt) {
    if (dateFormatterCache.size >= DATE_FORMATTER_CACHE_LIMIT) {
      const oldest = dateFormatterCache.keys().next().value;
      if (oldest !== undefined) dateFormatterCache.delete(oldest);
    }
    fmt = new Intl.DateTimeFormat(locale, options);
    dateFormatterCache.set(cacheKey, fmt);
  }
  return fmt.format(date);
}
export function formatNumber(value: number): string {
  const locale = readLocale();
  let fmt = DEFAULT_NUMBER_FORMATTERS[locale] ?? numberFormatterCache.get(locale);
  if (!fmt) {
    if (numberFormatterCache.size >= NUMBER_FORMATTER_CACHE_LIMIT) {
      const oldest = numberFormatterCache.keys().next().value;
      if (oldest !== undefined) numberFormatterCache.delete(oldest);
    }
    fmt = new Intl.NumberFormat(locale);
    numberFormatterCache.set(locale, fmt);
  }
  return fmt.format(value);
}

/** Runtime messages carry a stable identifier; user/model text remains untouched. */
export function translateMessage(value: string): string {
  if (!value) return value;
  if (!value.startsWith("@looi:")) {
    return extraMessageKeys.has(value) ? t(value as MessageKey) : value;
  }
  const separator = value.indexOf("|");
  return separator < 0 ? t(value.slice(6) as MessageKey) : t(value.slice(6, separator) as MessageKey, JSON.parse(value.slice(separator + 1)));
}
