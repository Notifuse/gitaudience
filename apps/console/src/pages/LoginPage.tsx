import type { MemberLocale } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import { Button, Input } from 'antd';
import { type ClipboardEvent, type FormEvent, type KeyboardEvent, useEffect, useRef, useState } from 'react';
import { ApiError, apiErrorOf, errorMessage } from '../api/client.js';
import { api } from '../api/v17.js';
import loginBg from '../assets/login-bg.webp';
import { applyMemberLocale, meQuery } from '../auth/session.js';
import { LanguageSwitch } from '../components/LanguageSwitch.js';
import { Logo } from '../components/Logo.js';
import { errorText, field, h2, label, muted, small } from '../components/ui.js';
import { normalizeConsoleLocale } from '../i18n/locale.js';
import { projectsQuery } from '../projects/queries.js';

const CODE_LENGTH = 6;
const RESEND_DELAY_S = 30;
const PHOTO_AUTHOR_URL = 'https://unsplash.com/@timdegroot';

export interface LoginSearch {
  invitation?: string;
  error?: string;
}

/**
 * Écran de connexion (fiche 10, `docs/identite-graphique.md` §4.7) :
 * - Fond photo naturel sans voile, carte centrée `base-100` (`440px`, rayon 8 px, bordure 0,5 px).
 * - Aucune bannière Sponsor et aucun appel vers `check.gitaudience.com` (`T10.18`).
 * - Crédit photo unique (`Photo by Tim de Groot`) en blanc sur la photo ; soumission automatique dès 6 chiffres.
 */
export function LoginPage({ inviteToken, error }: { inviteToken?: string; error?: string }) {
  const { t, i18n } = useLingui();
  const locale: MemberLocale = normalizeConsoleLocale(i18n.locale);
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const invitation = useQuery({
    queryKey: ['auth', 'invitation', inviteToken],
    queryFn: () => api.invitationAddress(inviteToken ?? ''),
    enabled: inviteToken !== undefined && inviteToken !== '',
    retry: false,
  });

  const [step, setStep] = useState<'email' | 'code'>('email');
  const [email, setEmail] = useState('');
  const [digits, setDigits] = useState<string[]>(() => Array<string>(CODE_LENGTH).fill(''));
  const [cooldown, setCooldown] = useState(0);
  const boxRefs = useRef<Array<HTMLInputElement | null>>([]);
  const verifyingRef = useRef(false);

  useEffect(() => {
    if (invitation.data !== undefined && email === '') setEmail(invitation.data);
  }, [invitation.data, email]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = setInterval(() => setCooldown((value) => (value > 0 ? value - 1 : 0)), 1_000);
    return () => clearInterval(timer);
  }, [cooldown]);

  useEffect(() => {
    if (step === 'code') boxRefs.current[0]?.focus();
  }, [step]);

  const sendCode = useMutation({
    mutationFn: () => api.requestCode(email.trim(), locale),
    onSuccess: () => {
      setStep('code');
      setDigits(Array<string>(CODE_LENGTH).fill(''));
      setCooldown(RESEND_DELAY_S);
    },
  });

  const verify = useMutation({
    mutationFn: (code: string) => api.verifyCode(email.trim(), code),
    onSuccess: async (member) => {
      applyMemberLocale(member);
      queryClient.setQueryData(meQuery.queryKey, member);
      await queryClient.invalidateQueries({ queryKey: projectsQuery.queryKey });
      await navigate({ to: '/' });
    },
    onError: () => {
      setDigits(Array<string>(CODE_LENGTH).fill(''));
      setTimeout(() => boxRefs.current[0]?.focus(), 0);
    },
    onSettled: () => {
      verifyingRef.current = false;
    },
  });

  const submitEmail = (event: FormEvent) => {
    event.preventDefault();
    if (email.trim() === '' || sendCode.isPending) return;
    verifyingRef.current = false;
    verify.reset();
    sendCode.mutate();
  };

  const triggerVerify = (code: string) => {
    if (code.length !== CODE_LENGTH || verify.isPending || verifyingRef.current) return;
    verifyingRef.current = true;
    verify.mutate(code);
  };

  const fullCode = digits.join('');
  const submitCode = (event: FormEvent) => {
    event.preventDefault();
    triggerVerify(fullCode);
  };

  // Auto-submit as soon as the 6 digits are in (typed, pasted or filled by the browser).
  const autoSubmit = (next: string[]) => {
    triggerVerify(next.join(''));
  };

  const handleDigitChange = (index: number, raw: string) => {
    const clean = raw.replace(/\D/g, '');
    if (clean === '') {
      const next = [...digits];
      next[index] = '';
      setDigits(next);
      return;
    }
    const next = [...digits];
    for (let offset = 0; offset < clean.length && index + offset < CODE_LENGTH; offset += 1) {
      next[index + offset] = clean[offset] ?? '';
    }
    setDigits(next);
    const focusIndex = Math.min(CODE_LENGTH - 1, index + clean.length);
    boxRefs.current[focusIndex]?.focus();
    autoSubmit(next);
  };

  const handleDigitKeyDown = (index: number, event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === 'Backspace' && digits[index] === '' && index > 0) {
      boxRefs.current[index - 1]?.focus();
    } else if (event.key === 'ArrowLeft' && index > 0) {
      boxRefs.current[index - 1]?.focus();
    } else if (event.key === 'ArrowRight' && index < CODE_LENGTH - 1) {
      boxRefs.current[index + 1]?.focus();
    }
  };

  const handleDigitPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const pasted = event.clipboardData.getData('text').replace(/\D/g, '').slice(0, CODE_LENGTH);
    if (pasted === '') return;
    event.preventDefault();
    const next = Array.from({ length: CODE_LENGTH }, (_, idx) => pasted[idx] ?? '');
    setDigits(next);
    boxRefs.current[Math.min(CODE_LENGTH - 1, pasted.length)]?.focus();
    autoSubmit(next);
  };

  const activeError = step === 'email' ? sendCode.error : (verify.error ?? sendCode.error);
  const errorTextShown =
    activeError === null
      ? null
      : activeError instanceof ApiError
        ? (errorMessage(activeError, locale) ?? t`Something went wrong. Try again.`)
        : t`Check your connection, then try again.`;

  return (
    <div
      className="relative flex min-h-screen w-full flex-col items-center justify-start bg-base-content bg-cover bg-fixed bg-center p-6 pt-[12vh]"
      style={{
        backgroundImage: `url(${loginBg})`,
      }}
    >
      <div className="flex w-full max-w-[440px] flex-col gap-3">
        <div data-on-photo="" className="flex items-center justify-between gap-2">
          <Logo size={24} onPhoto />
          <LanguageSwitch onPhoto />
        </div>
        <main className="flex w-full flex-col gap-5 rounded-box border-[0.5px] border-solid border-btn-border bg-base-100 px-6 pt-7 pb-6">
          {step === 'email' ? (
            <form onSubmit={submitEmail} className="flex flex-col gap-4">
              <div className="flex flex-col gap-1">
                <h1 className={h2}>
                  {invitation.data !== undefined ? <Trans>Accept your invitation</Trans> : <Trans>Sign in</Trans>}
                </h1>
                <span className={muted}>
                  {invitation.data !== undefined ? (
                    <Trans>Enter your email to receive a 6-digit login code.</Trans>
                  ) : (
                    <Trans>Enter your email address to receive a one-time 6-digit code.</Trans>
                  )}
                </span>
              </div>

              {error !== undefined ? (
                <span role="alert" className={errorText}>
                  {errorMessage(apiErrorOf(400, { code: error }), locale) ??
                    t`This sign-in link is invalid or has expired.`}
                </span>
              ) : null}

              {invitation.isError ? (
                <span role="alert" className={errorText}>
                  <Trans>This invitation link is invalid or has expired.</Trans>
                </span>
              ) : null}

              <div className={field}>
                <label htmlFor="login-email" className={label}>
                  <Trans>Email address</Trans>
                </label>
                <Input
                  id="login-email"
                  type="email"
                  autoComplete="email"
                  autoFocus
                  required
                  placeholder={t`you@company.com`}
                  value={email}
                  onChange={(event) => {
                    setEmail(event.target.value);
                    sendCode.reset();
                  }}
                />
              </div>

              {errorTextShown === null ? null : (
                <span role="alert" className={errorText}>
                  {errorTextShown}
                </span>
              )}

              <Button
                type="primary"
                htmlType="submit"
                block
                loading={sendCode.isPending}
                disabled={email.trim() === ''}
              >
                <Trans>Send a code</Trans>
              </Button>
            </form>
          ) : (
            <form onSubmit={submitCode} className="flex flex-col gap-4">
              <div className="flex flex-col gap-1">
                <h1 className={h2}>
                  <Trans>Enter the code</Trans>
                </h1>
                <span className={muted}>
                  <Trans>If this address has access, a code has been sent to {email.trim()}.</Trans>
                </span>
              </div>

              <fieldset className="m-0 flex flex-col gap-1.5 border-0 p-0">
                <legend className={`${label} mb-1.5 p-0`}>
                  <Trans>6-digit code</Trans>
                </legend>
                <div className="flex justify-center gap-2">
                  {digits.map((digit, index) => (
                    <input
                      // biome-ignore lint/suspicious/noArrayIndexKey: fixed 6-box OTP input
                      key={index}
                      ref={(node) => {
                        boxRefs.current[index] = node;
                      }}
                      type="text"
                      inputMode="numeric"
                      autoComplete={index === 0 ? 'one-time-code' : 'off'}
                      maxLength={CODE_LENGTH}
                      aria-label={t`Digit ${index + 1}`}
                      aria-invalid={verify.isError}
                      value={digit}
                      onChange={(event) => handleDigitChange(index, event.target.value)}
                      onKeyDown={(event) => handleDigitKeyDown(index, event)}
                      onPaste={handleDigitPaste}
                      className={`h-[52px] w-[44px] rounded-field border border-solid bg-base-100 text-center font-mono text-page font-medium text-base-content focus:outline-none ${
                        verify.isError
                          ? 'border-error-content focus:border-error-content focus:ring-2 focus:ring-error-light'
                          : 'border-control-border hover:border-primary-hover focus:border-primary focus:ring-2 focus:ring-primary/18'
                      }`}
                    />
                  ))}
                </div>
              </fieldset>

              {errorTextShown === null ? null : (
                <span role="alert" className={errorText}>
                  {errorTextShown}
                </span>
              )}

              <Button
                type="primary"
                htmlType="submit"
                block
                loading={verify.isPending}
                disabled={fullCode.length !== CODE_LENGTH}
              >
                <Trans>Sign in</Trans>
              </Button>

              <div className={`flex items-center justify-between gap-2 ${small}`}>
                <button
                  type="button"
                  disabled={cooldown > 0 || sendCode.isPending}
                  onClick={() => sendCode.mutate()}
                  className="cursor-pointer border-0 bg-transparent p-0 font-medium text-primary-text hover:text-primary-hover hover:underline disabled:cursor-not-allowed disabled:text-base-content/20 disabled:no-underline"
                >
                  {cooldown > 0 ? <Trans>Resend code ({cooldown}s)</Trans> : <Trans>Resend code</Trans>}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setStep('email');
                    verify.reset();
                    sendCode.reset();
                  }}
                  className="cursor-pointer border-0 bg-transparent p-0 font-medium text-primary-text hover:text-primary-hover hover:underline"
                >
                  <Trans>Change email</Trans>
                </button>
              </div>
            </form>
          )}
        </main>
      </div>

      <span data-on-photo="" className="fixed bottom-3 left-4 text-caption text-base-100/80">
        <Trans>Photo by</Trans>{' '}
        <a
          href={PHOTO_AUTHOR_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="text-base-100 underline hover:text-base-100"
        >
          Tim de Groot
        </a>
      </span>
    </div>
  );
}
