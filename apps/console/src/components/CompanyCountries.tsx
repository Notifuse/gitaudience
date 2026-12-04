import { useLingui } from '@lingui/react/macro';
import { Popover } from 'antd';
import { normalizeConsoleLocale } from '../i18n/locale.js';
import { muted } from './ui.js';

function useLocalizedCountry(): (code: string) => string {
  const { i18n } = useLingui();
  const locale = normalizeConsoleLocale(i18n.locale);
  const names = new Intl.DisplayNames([locale], { type: 'region' });
  return (code) => {
    try {
      return names.of(code) ?? code;
    } catch {
      return code;
    }
  };
}

/**
 * Country cell for the Companies tables: shows `—` when none, the primary country when one,
 * or the primary country with a `+N` Popover listing all distinct countries of its stargazers.
 */
export function CompanyCountries({ countries }: { countries: readonly string[] }) {
  const countryName = useLocalizedCountry();
  const first = countries[0];
  if (first === undefined) return <span className={muted}>—</span>;
  const primary = countryName(first);
  if (countries.length === 1) return <span className="whitespace-nowrap">{primary}</span>;
  const extra = countries.length - 1;
  const labels = countries.map(countryName);
  return (
    <Popover
      trigger={['hover', 'focus']}
      placement="bottom"
      content={
        <ul className="m-0 flex list-none flex-col gap-1 p-0 text-caption text-base-content">
          {labels.map((label, index) => (
            <li key={countries[index]} className="whitespace-nowrap">
              {label}
            </li>
          ))}
        </ul>
      }
    >
      <span
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard trigger for the company countries Popover
        tabIndex={0}
        className="inline-flex cursor-help items-center gap-1.5 whitespace-nowrap rounded-xs focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-text"
      >
        <span>{primary}</span>
        <span className="inline-flex h-5 items-center rounded-selector bg-primary-soft px-1.5 text-caption font-medium text-primary-text">
          +{extra}
        </span>
      </span>
    </Popover>
  );
}
