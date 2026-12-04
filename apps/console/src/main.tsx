import './zod-csp.js';
import { StyleProvider } from '@ant-design/cssinjs';
import { LoadingOutlined } from '@ant-design/icons';
import { I18nProvider, useLingui } from '@lingui/react';
import { MutationCache, QueryCache, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from '@tanstack/react-router';
import { ConfigProvider } from 'antd';
import type { Locale as AntdLocale } from 'antd/es/locale';
import deDE from 'antd/locale/de_DE';
import enUS from 'antd/locale/en_US';
import esES from 'antd/locale/es_ES';
import frFR from 'antd/locale/fr_FR';
import ptBR from 'antd/locale/pt_BR';
import zhCN from 'antd/locale/zh_CN';
import { type ReactNode, StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { sessionLostHandler } from './auth/sessionLost.js';
import { SmallScreenNotice } from './components/SmallScreenNotice.js';
import { activateLocale, i18n } from './i18n/i18n.js';
import {
  browserLanguages,
  type ConsoleLocale,
  detectLocale,
  normalizeConsoleLocale,
  readSavedLocale,
} from './i18n/locale.js';
import { projectLimitQueryErrorHandler } from './projects/queries.js';
import { createAppRouter } from './router.js';
import { consoleTheme } from './theme/antd.js';
import './styles.css';

const antdLocales: Record<ConsoleLocale, AntdLocale> = {
  en: enUS,
  fr: frFR,
  de: deDE,
  es: esES,
  'pt-BR': ptBR,
  'zh-CN': zhCN,
};

activateLocale(readSavedLocale() ?? detectLocale(browserLanguages()));

// A 401 on an authenticated call, once a screen is open: the cache is emptied and the login screen opens (fiche 10).
const onSessionLost = sessionLostHandler({
  clear: () => queryClient.clear(),
  toLogin: () => void router.navigate({ to: '/login' }),
});
const queryClient: QueryClient = new QueryClient({
  queryCache: new QueryCache({
    onError: (error, query) => {
      onSessionLost(error);
      onProjectLimit(error, query);
    },
  }),
  mutationCache: new MutationCache({ onError: onSessionLost }),
});
const onProjectLimit = projectLimitQueryErrorHandler(queryClient);
const router = createAppRouter(queryClient);

function LocalizedConfigProvider({ children }: { children: ReactNode }) {
  const { i18n: activeI18n } = useLingui();
  const locale = normalizeConsoleLocale(activeI18n.locale);
  return (
    <ConfigProvider
      locale={antdLocales[locale]}
      theme={consoleTheme}
      button={{ loadingIcon: <LoadingOutlined spin aria-hidden="true" /> }}
    >
      {children}
    </ConfigProvider>
  );
}

const root = document.getElementById('root');
if (root === null) throw new Error('#root is missing');

createRoot(root).render(
  <StrictMode>
    <StyleProvider layer>
      <I18nProvider i18n={i18n}>
        <LocalizedConfigProvider>
          <QueryClientProvider client={queryClient}>
            <SmallScreenNotice />
            <RouterProvider router={router} />
          </QueryClientProvider>
        </LocalizedConfigProvider>
      </I18nProvider>
    </StyleProvider>
  </StrictMode>,
);
