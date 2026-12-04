import { type BadgeVariantId, badgeVariants, SPONSOR_CONTACT_URL } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { type KeyboardEvent, useRef, useState } from 'react';
import compactBadge from '../assets/badges/compact.svg';
import darkBadge from '../assets/badges/dark.svg';
import lightBadge from '../assets/badges/light.svg';
import { CodeBlock } from '../components/CodeBlock.js';
import { mutedSoft, small } from '../components/ui.js';

/**
 * README badge picker (fiche 25): 4 style thumbnails as a radio group, each showing the real badge
 * (`assets/badges/`, on a dark ground for the dark style; the text variant as an underlined link), then the
 * Markdown line and its copy button. Uses canonical `badgeVariants` from `@gitaudience/shared` (3 SVG Markdown
 * badges + 1 plain Markdown link, zero HTML). `withSponsor` adds the sponsor line (blocking window); the limit
 * card shows sponsoring in its own box.
 */
export function BadgePicker({ withSponsor = true }: { withSponsor?: boolean }) {
  const { t } = useLingui();
  const [selected, setSelected] = useState<BadgeVariantId>('light');
  const radios = useRef<(HTMLButtonElement | null)[]>([]);

  const variant = badgeVariants.find((item) => item.id === selected) ?? badgeVariants[0];
  const labelOf = (id: BadgeVariantId): string => {
    switch (id) {
      case 'light':
        return t({ message: 'Light', context: 'badge variant' });
      case 'dark':
        return t({ message: 'Dark', context: 'badge variant' });
      case 'compact':
        return t({ message: 'Compact', context: 'badge variant' });
      case 'text':
        return t`Text link`;
    }
  };

  const choose = (id: BadgeVariantId) => {
    setSelected(id);
  };

  // Radio group keyboard pattern: arrows move the choice and the focus (roving tabindex).
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const step =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? 1
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? -1
          : 0;
    if (step === 0) return;
    event.preventDefault();
    const next = (index + step + badgeVariants.length) % badgeVariants.length;
    const target = badgeVariants[next];
    if (target === undefined) return;
    choose(target.id);
    radios.current[next]?.focus();
  };

  return (
    <div className="flex flex-col gap-3" data-testid="badge-picker">
      <div role="radiogroup" aria-label={t`Badge style`} className="grid grid-cols-2 gap-2 sm:grid-cols-4">
        {badgeVariants.map((item, index) => {
          const on = item.id === selected;
          return (
            // biome-ignore lint/a11y/useSemanticElements: each style is a thumbnail showing the badge image, which a native radio input cannot hold; arrows move the choice (roving tabindex)
            <button
              key={item.id}
              ref={(node) => {
                radios.current[index] = node;
              }}
              type="button"
              role="radio"
              aria-checked={on}
              tabIndex={on ? 0 : -1}
              onClick={() => choose(item.id)}
              onKeyDown={(event) => onKeyDown(event, index)}
              data-testid={`badge-variant-${item.id}`}
              className={`flex min-w-0 cursor-pointer flex-col items-stretch gap-1.5 rounded-box border border-solid bg-base-100 p-1.5 text-left font-[inherit] transition-colors ${
                on ? 'border-primary' : 'border-btn-border hover:border-primary/50'
              }`}
            >
              <span
                className={`flex h-11 items-center justify-center overflow-hidden rounded-field px-1.5 [&_img]:h-auto [&_img]:max-w-full ${
                  item.id === 'dark' ? 'bg-base-content' : 'bg-base-100'
                }`}
              >
                <BadgePreview id={item.id} />
              </span>
              <span className={`px-0.5 pb-0.5 text-caption text-base-content ${on ? 'font-semibold' : 'font-normal'}`}>
                {labelOf(item.id)}
              </span>
            </button>
          );
        })}
      </div>

      {variant === undefined ? null : (
        <CodeBlock
          key={variant.id}
          code={variant.markdown}
          testId="badge-markdown"
          label={<Trans>Markdown for your README</Trans>}
          copyLabel={<Trans>Copy Markdown</Trans>}
        />
      )}

      {withSponsor ? (
        <div className={`flex flex-wrap items-center justify-between gap-2 ${small} ${mutedSoft}`}>
          <span>
            <Trans>Add this line to your repository README, or sponsor GitAudience directly.</Trans>
          </span>
          <a
            href={SPONSOR_CONTACT_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-primary-text hover:underline"
          >
            <Trans>Become a sponsor</Trans> →
          </a>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The real size of each badge file of the site (`assets/badges/`, copied from `gitaudience-website/public/badges/`):
 * the root `width` and `height` of the SVG, checked against the files by the test.
 */
export const BADGE_PREVIEW_SIZES = {
  light: { width: 201, height: 20 },
  dark: { width: 201, height: 20 },
  compact: { width: 98, height: 20 },
} as const;

const badgeFiles = { light: lightBadge, dark: darkBadge, compact: compactBadge } as const;

/**
 * Preview of each badge style (spec §6.3): the very SVG files of the site, served by the console itself
 * (`img-src 'self'`, no external request); the text variant stays an underlined text link. The image is
 * decorative (`alt=""`): the style is named by the label of its thumbnail.
 */
export function BadgePreview({ id }: { id: BadgeVariantId }) {
  if (id === 'text') {
    return (
      <span className="text-caption font-medium text-primary-text underline">Audience insights by GitAudience</span>
    );
  }
  const size = BADGE_PREVIEW_SIZES[id];
  return <img src={badgeFiles[id]} width={size.width} height={size.height} alt="" />;
}
