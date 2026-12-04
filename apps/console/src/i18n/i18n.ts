import { i18n, type Messages } from '@lingui/core';
import { messages as de } from '../locales/de/messages.po';
import { messages as en } from '../locales/en/messages.po';
import { messages as es } from '../locales/es/messages.po';
import { messages as fr } from '../locales/fr/messages.po';
import { messages as ptBR } from '../locales/pt-BR/messages.po';
import { messages as zhCN } from '../locales/zh-CN/messages.po';
import type { ConsoleLocale } from './locale.js';

const catalogs: Record<ConsoleLocale, Messages> = {
  en,
  fr,
  de,
  es,
  'pt-BR': ptBR,
  'zh-CN': zhCN,
};

export function activateLocale(locale: ConsoleLocale): void {
  i18n.loadAndActivate({ locale, messages: catalogs[locale] });
  if (typeof document !== 'undefined') {
    document.documentElement.lang = locale;
  }
}

export { i18n };
