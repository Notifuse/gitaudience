import type { Executor } from '@gitaudience/db';
import { addressMayLogIn, findMemberByEmail, findMemberById, type MemberRow } from '@gitaudience/db/auth/read';
import {
  acceptInvitation,
  consumeLoginCode,
  countLoginCodeAttempt,
  createSession,
  deleteSession,
  discardLoginCodes,
  lockLoginLink,
  recordLogin,
  replaceLoginCode,
  setMemberLocale,
} from '@gitaudience/db/auth/write';
import {
  authRules,
  type CodeRequest,
  type CodeVerify,
  DomainError,
  type MemberLocale,
  type MemberView,
  memberViewSchema,
} from '@gitaudience/shared';
import { Inject, Injectable, Optional } from '@nestjs/common';
import type { Clock } from '../infra/clock/clock.js';
import { UnitOfWork } from '../infra/db/unit-of-work.js';
import { type MailMessage, MailOutbox } from '../infra/mail/mail.module.js';
import { SlidingWindowCounter } from '../infra/rate-limit/sliding-window.js';
import { CLOCK, DB } from '../infra/tokens.js';
import { loginCodeEmail } from './emails.js';
import { LoginSecrets } from './secrets.js';

/**
 * Limits of the code requests (model §5, fiche 10): 3 per address per 15
 * minutes and 20 per IP per hour, counted for any address (member, invited
 * or unknown) and any IP, in memory; only the accepted requests count.
 */
@Injectable()
export class CodeRequestLimiter {
  private readonly byAddress = new SlidingWindowCounter(
    authRules.codeRequestsPerAddress.limit,
    authRules.codeRequestsPerAddress.windowMs,
  );
  private readonly byIp = new SlidingWindowCounter(
    authRules.codeRequestsPerIp.limit,
    authRules.codeRequestsPerIp.windowMs,
  );

  /** Counts the request and returns true, or returns false without counting it. */
  tryAcquire(email: string, ip: string, now: Date): boolean {
    if (!this.byAddress.allows(email, now) || !this.byIp.allows(ip, now)) return false;
    this.byAddress.record(email, now);
    this.byIp.record(ip, now);
    return true;
  }
}

/**
 * Limits of the code verifications (fiche 10, #83), the minimum of the
 * self-hosted v1: the in-memory counter of the code requests, reused as it
 * is, counts the failures of any address, 10 per hour per address + IP and
 * 50 per day per address over all IPs. Checked before any read of the
 * database; a refusal is not a failure. No alert, no log.
 */
@Injectable()
export class CodeVerifyLimiter {
  private readonly failuresByAddressAndIp = new SlidingWindowCounter(
    authRules.verifyFailuresPerAddressAndIp.limit,
    authRules.verifyFailuresPerAddressAndIp.windowMs,
  );
  private readonly failuresByAddress = new SlidingWindowCounter(
    authRules.verifyFailuresPerAddress.limit,
    authRules.verifyFailuresPerAddress.windowMs,
  );

  /** Whether this address may be verified from this IP at `now`. */
  allows(email: string, ip: string, now: Date): boolean {
    return this.failuresByAddressAndIp.allows(pairKey(email, ip), now) && this.failuresByAddress.allows(email, now);
  }

  recordFailure(email: string, ip: string, now: Date): void {
    this.failuresByAddressAndIp.record(pairKey(email, ip), now);
    this.failuresByAddress.record(email, now);
  }
}

/** One key per address and IP; an address cannot hold a newline (emailSchema). */
function pairKey(email: string, ip: string): string {
  return `${email}\n${ip}`;
}

/** The member as the console sees it (`GET /api/auth/me`), parsed by its output schema (AGENTS.md §8). */
export function memberView(member: MemberRow): MemberView {
  return memberViewSchema.parse({
    id: member.id,
    email: member.email,
    role: member.role,
    isRoot: member.isRoot,
    locale: member.locale,
  });
}

export interface NewSession {
  member: MemberRow;
  /** The token of the cookie, never stored in clear. */
  token: string;
}

type Outcome = { ok: true; session: NewSession } | { ok: false };

/**
 * Login by email and code (fiche 10): request, verification, link of
 * `gitaudience login-link`, logout, language of the member.
 */
@Injectable()
export class AuthService {
  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(UnitOfWork) private readonly uow: UnitOfWork,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LoginSecrets) private readonly secrets: LoginSecrets,
    @Inject(CodeRequestLimiter) private readonly limiter: CodeRequestLimiter,
    @Inject(CodeVerifyLimiter) private readonly verifyLimiter: CodeVerifyLimiter,
    @Optional() @Inject(MailOutbox) private readonly outbox?: MailOutbox,
  ) {}

  /**
   * `POST /api/auth/code`: beyond the limits, `rate_limited` for every
   * address; otherwise the caller answers the same 202 at once. Everything
   * that depends on the address runs after the response (model §5: "même
   * temps de réponse, membre ou non"): for an active member or a valid
   * invitation, the previous code is replaced and the new one emailed.
   */
  async requestCode(input: CodeRequest, ip: string): Promise<void> {
    if (this.outbox === undefined) throw new DomainError('demo_read_only');
    const now = this.clock.now();
    if (!this.limiter.tryAcquire(input.email, ip, now)) throw new DomainError('rate_limited');
    this.outbox.deliverLater(() => this.issueCode(input, ip, now), 'login_code');
  }

  /** The code of an address that has access, written then emailed; null for any other address. */
  private async issueCode(input: CodeRequest, ip: string, now: Date): Promise<MailMessage | null> {
    if (!(await addressMayLogIn(this.db, input.email, now))) return null;
    const code = this.secrets.newCode();
    await this.uow.run(({ tx }) =>
      replaceLoginCode(tx, {
        email: input.email,
        secretHmac: this.secrets.codeHmac(input.email, code),
        expiresAt: new Date(now.getTime() + authRules.codeTtlMs),
        ip,
      }),
    );
    return loginCodeEmail(input.email, code, input.locale);
  }

  /**
   * `POST /api/auth/verify` (fiche 10, #83): beyond the limits, `rate_limited`
   * for every address, before any read. Otherwise the same work for any
   * address: one statement counts an attempt on the valid code of the address
   * (the right code counts one too), then the HMAC is always computed and
   * compared in constant time, against a dummy value when there is no code.
   * The right code opens a session only if the address may still log in
   * (active member, or valid invitation, read again in the transaction).
   * Any failure is `invalid_code`, with the same message whatever the reason.
   */
  async verifyCode(input: CodeVerify, ip: string): Promise<NewSession> {
    const now = this.clock.now();
    if (!this.verifyLimiter.allows(input.email, ip, now)) throw new DomainError('rate_limited');
    const outcome = await this.uow.run(async ({ tx }): Promise<Outcome> => {
      const code = await countLoginCodeAttempt(tx, input.email, now, authRules.codeMaxAttempts);
      const given = this.secrets.codeHmac(input.email, input.code);
      const matches = this.secrets.sameDigest(code?.secretHmac ?? this.secrets.dummyDigest, given);
      if (code === null || !matches) return { ok: false };
      return this.openSession(tx, input.email, now, code.id);
    });
    if (outcome.ok) return outcome.session;
    this.verifyLimiter.recordFailure(input.email, ip, now);
    throw new DomainError('invalid_code');
  }

  /** `GET /api/auth/link?token=`: the link of `gitaudience login-link`, 15 minutes, once. Null when unusable. */
  async useLink(token: string): Promise<NewSession | null> {
    const now = this.clock.now();
    const outcome = await this.uow.run(async ({ tx }): Promise<Outcome> => {
      const link = await lockLoginLink(tx, this.secrets.linkHmac(token));
      if (link === null || link.expiresAt <= now) return { ok: false };
      return this.openSession(tx, link.email, now, link.id);
    });
    return outcome.ok ? outcome.session : null;
  }

  /**
   * The code or link `secretId` is right: the address must still be an
   * active member or have a valid invitation (accepted here); then the code
   * is consumed, the other codes of the address are discarded and a session
   * is created. Otherwise nothing is consumed.
   */
  private async openSession(tx: Executor, email: string, now: Date, secretId: number): Promise<Outcome> {
    const found = await findMemberByEmail(tx, email);
    const member = found?.status === 'active' ? found : await acceptInvitation(tx, email, now);
    if (member === null) return { ok: false };
    await consumeLoginCode(tx, secretId, now);
    await discardLoginCodes(tx, email);
    const token = this.secrets.newToken();
    await createSession(
      tx,
      {
        tokenHash: this.secrets.tokenHash(token),
        memberId: member.id,
        expiresAt: new Date(now.getTime() + authRules.sessionTtlMs),
      },
      now,
    );
    await recordLogin(tx, member.id, now);
    return { ok: true, session: { member: { ...member, lastLoginAt: now }, token } };
  }

  async logout(token: string): Promise<void> {
    await this.uow.run(({ tx }) => deleteSession(tx, this.secrets.tokenHash(token)));
  }

  async setLocale(memberId: number, locale: MemberLocale | null): Promise<MemberView> {
    await this.uow.run(({ tx }) => setMemberLocale(tx, memberId, locale));
    const member = await findMemberById(this.db, memberId);
    if (member === null) throw new DomainError('not_found');
    return memberView(member);
  }
}
