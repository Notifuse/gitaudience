import { Trans } from '@lingui/react/macro';
import { useQueryClient } from '@tanstack/react-query';
import { Button } from 'antd';
import { Monitor } from 'lucide-react';
import { useEffect, useId, useRef, useState } from 'react';
import { persistMemberLocale } from '../auth/session.js';
import { LanguageSwitch } from './LanguageSwitch.js';
import { Logo } from './Logo.js';

const DISMISSED_KEY = 'gitaudience:desktop-notice-dismissed';
const SMALL_SCREEN = '(max-width: 1023px)';

function wasDismissed(): boolean {
  try {
    return sessionStorage.getItem(DISMISSED_KEY) === '1';
  } catch {
    return false;
  }
}

/** A once-per-tab warning; the console remains available at every screen size. */
export function SmallScreenNotice() {
  const queryClient = useQueryClient();
  const dialogRef = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const descriptionId = useId();
  const hintId = useId();
  const [dismissed, setDismissed] = useState(wasDismissed);
  const [smallScreen, setSmallScreen] = useState(() => window.matchMedia(SMALL_SCREEN).matches);

  useEffect(() => {
    const media = window.matchMedia(SMALL_SCREEN);
    const update = () => setSmallScreen(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, []);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (smallScreen && !dismissed) {
      if (!dialog.open) dialog.showModal();
    } else if (dialog.open) {
      dialog.close();
    }
    return () => {
      if (dialog.open) dialog.close();
    };
  }, [smallScreen, dismissed]);

  const dismiss = () => {
    setDismissed(true);
    try {
      sessionStorage.setItem(DISMISSED_KEY, '1');
    } catch {
      // The in-memory choice still applies when browser storage is unavailable.
    }
  };

  if (!smallScreen || dismissed) return null;

  return (
    <dialog
      ref={dialogRef}
      data-testid="desktop-screen-notice"
      aria-modal="true"
      aria-labelledby={titleId}
      aria-describedby={`${descriptionId} ${hintId}`}
      onCancel={(event) => {
        event.preventDefault();
        dismiss();
      }}
      className="desktop-screen-notice fixed inset-0 m-0 h-dvh max-h-none w-screen max-w-none overflow-y-auto border-0 bg-base-100 p-0 text-base-content"
    >
      <div className="desktop-screen-notice-content flex min-h-full flex-col gap-8">
        <header className="flex shrink-0 items-center justify-between gap-3">
          <Logo />
          <LanguageSwitch
            size="large"
            getPopupContainer={(trigger) => trigger.closest<HTMLDialogElement>('dialog') ?? trigger}
            onChange={(locale) => persistMemberLocale(queryClient, locale)}
          />
        </header>
        <div className="mx-auto flex w-full max-w-sm flex-1 flex-col items-center justify-center py-8 text-center">
          <div className="mb-8 flex h-20 w-20 items-center justify-center rounded-2xl bg-primary-light text-primary-text">
            <Monitor size={40} strokeWidth={1.5} aria-hidden="true" />
          </div>
          <h1 id={titleId} className="m-0 text-page font-semibold text-balance">
            <Trans>Designed for a desktop</Trans>
          </h1>
          <p id={descriptionId} className="mb-0 mt-4 text-title leading-relaxed text-base-content/80">
            <Trans>
              The GitAudience console works best on a large screen. Open it on a computer to explore your dashboards and
              audience data.
            </Trans>
          </p>
        </div>
        <footer className="mx-auto flex w-full max-w-sm shrink-0 flex-col items-center gap-4 text-center">
          <p id={hintId} className="m-0 text-body leading-relaxed text-base-content/70">
            <Trans>You can continue here, but some content may be harder to read.</Trans>
          </p>
          <Button type="primary" block className="min-h-[44px] whitespace-normal" onClick={dismiss}>
            <Trans>Continue on this screen</Trans>
          </Button>
          <a
            href="https://www.gitaudience.com"
            className="inline-flex min-h-[44px] items-center text-body text-primary-text underline-offset-4 hover:underline"
          >
            <Trans>Back to website</Trans>
          </a>
        </footer>
      </div>
    </dialog>
  );
}
