import { useSyncExternalStore } from "react";
import english from "./locales/en-US.json" with { type: "json" };

export type AppLanguage = "pt-BR" | "en-US";

const storageKey = "behavetracker.language.v1";
const translations: Readonly<Record<string, string>> = english;
const listeners = new Set<() => void>();

function loadLanguage(): AppLanguage {
  try {
    return localStorage.getItem(storageKey) === "en-US" ? "en-US" : "pt-BR";
  } catch {
    return "pt-BR";
  }
}

let language = loadLanguage();

export function getAppLanguage(): AppLanguage {
  return language;
}

export function setAppLanguage(next: AppLanguage) {
  if (next === language) return;
  try {
    localStorage.setItem(storageKey, next);
  } catch {
    // The preference still applies for the current session.
  }
  language = next;
  if (typeof document !== "undefined") document.documentElement.lang = next;
  listeners.forEach(listener => listener());
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useAppLanguage() {
  return useSyncExternalStore(subscribe, getAppLanguage);
}

export function t(message: string, ...values: unknown[]): string {
  const localized = language === "en-US" && Object.hasOwn(translations, message)
    ? translations[message]
    : message;
  return values.length ? localized.replace(/\{(\d+)\}/g, (placeholder, index: string) =>
    Number(index) < values.length ? String(values[Number(index)]) : placeholder) : localized;
}
