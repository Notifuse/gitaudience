import { CheckOutlined, DownOutlined, GlobalOutlined } from '@ant-design/icons';
import { useLingui } from '@lingui/react/macro';
import { Dropdown, type MenuProps } from 'antd';
import { activateLocale } from '../i18n/i18n.js';
import { type ConsoleLocale, normalizeConsoleLocale, saveBrowserLocale } from '../i18n/locale.js';

export interface LanguageOption {
  locale: ConsoleLocale;
  /** Compact code shown on the trigger button. */
  shortLabel: string;
  /** Endonym shown in the dropdown menu so every user can find their language regardless of active locale (#152). */
  nativeLabel: string;
}

export const LANGUAGE_OPTIONS: readonly LanguageOption[] = [
  { locale: 'en', shortLabel: 'EN', nativeLabel: 'English' },
  { locale: 'fr', shortLabel: 'FR', nativeLabel: 'Français' },
  { locale: 'de', shortLabel: 'DE', nativeLabel: 'Deutsch' },
  { locale: 'es', shortLabel: 'ES', nativeLabel: 'Español' },
  { locale: 'pt-BR', shortLabel: 'PT-BR', nativeLabel: 'Português (Brasil)' },
  { locale: 'zh-CN', shortLabel: '中文', nativeLabel: '简体中文' },
];

const OPTION_BY_LOCALE = new Map<ConsoleLocale, LanguageOption>(
  LANGUAGE_OPTIONS.map((option) => [option.locale, option]),
);

/**
 * Compact 6-language selector dropdown (#71, #152; `docs/identite-graphique.md` §4.4):
 * shown at the top-right of the project tab bar (`primary-light` surface), as well as on `/login`
 * and journey headers (`onPhoto`: translucent `base-100/10` track with solid `base-100` label).
 */
export function LanguageSwitch({
  onChange,
  onPhoto = false,
  size = 'small',
  getPopupContainer,
}: {
  onChange?: (locale: ConsoleLocale) => void;
  onPhoto?: boolean;
  /** `large`: touch target; `default`: project tab bar; `small` elsewhere. */
  size?: 'small' | 'default' | 'large';
  getPopupContainer?: (trigger: HTMLElement) => HTMLElement;
}) {
  const { t, i18n } = useLingui();
  const current = normalizeConsoleLocale(i18n.locale);
  const currentOption = OPTION_BY_LOCALE.get(current) ?? { locale: 'en', shortLabel: 'EN', nativeLabel: 'English' };

  const choose = (next: ConsoleLocale) => {
    activateLocale(next);
    saveBrowserLocale(next);
    onChange?.(next);
  };

  const items: MenuProps['items'] = LANGUAGE_OPTIONS.map((option) => {
    const active = option.locale === current;
    return {
      key: option.locale,
      label: (
        <span className="flex min-w-[156px] items-center justify-between gap-3">
          <span className={active ? 'font-semibold text-base-content' : 'text-base-content'}>{option.nativeLabel}</span>
          <span className="inline-flex items-center gap-1.5 text-caption text-base-content/70">
            <span>{option.shortLabel}</span>
            {active ? <CheckOutlined aria-hidden="true" className="text-primary-text" /> : null}
          </span>
        </span>
      ),
      onClick: () => choose(option.locale),
    };
  });

  const triggerClass = onPhoto
    ? 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-sm border-[0.5px] border-solid border-base-100/25 bg-base-100/10 px-2 font-[inherit] text-caption font-medium text-base-100 backdrop-blur-sm transition-colors hover:bg-base-100/20'
    : size === 'large'
      ? 'inline-flex min-h-[44px] cursor-pointer items-center gap-2 rounded-field border-0 bg-primary-light px-3 font-[inherit] text-body font-medium text-base-content transition-colors hover:bg-primary-light/80'
      : size === 'default'
        ? 'inline-flex h-7 cursor-pointer items-center gap-1.5 rounded-field border-0 bg-primary-light px-2.5 font-[inherit] text-body font-medium text-base-content transition-colors hover:bg-primary-light/80'
        : 'inline-flex h-6 cursor-pointer items-center gap-1.5 rounded-sm border-0 bg-primary-light px-2 font-[inherit] text-caption font-medium text-base-content transition-colors hover:bg-primary-light/80';

  return (
    <Dropdown
      menu={{ items, selectedKeys: [current] }}
      trigger={['click']}
      placement="bottomRight"
      getPopupContainer={getPopupContainer}
    >
      <button
        type="button"
        aria-label={t`Language`}
        data-testid="language-switch"
        data-locale={current}
        className={triggerClass}
      >
        <GlobalOutlined aria-hidden="true" />
        <span>{currentOption.shortLabel}</span>
        <DownOutlined aria-hidden="true" className="text-caption opacity-70" />
      </button>
    </Dropdown>
  );
}
