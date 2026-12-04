import type { ApiEnv } from '@gitaudience/shared';
import { type DynamicModule, Inject, Injectable, Logger, Module, type OnApplicationShutdown } from '@nestjs/common';
import nodemailer from 'nodemailer';
import { ENV } from '../tokens.js';

/** An email of the instance: codes and invitations from the api (fiche 10), alerts from the worker (fiche 03). */
export interface MailMessage {
  to: string;
  subject: string;
  text: string;
  html: string;
}

export interface Mailer {
  send(message: MailMessage): Promise<void>;
}

export const MAILER = Symbol('MAILER');

type SmtpEnv = Pick<
  ApiEnv,
  'SMTP_HOST' | 'SMTP_PORT' | 'SMTP_USERNAME' | 'SMTP_PASSWORD' | 'SMTP_FROM_EMAIL' | 'SMTP_FROM_NAME' | 'SMTP_USE_TLS'
>;

/**
 * SMTP of the instance (fiche 00, #61, #79): authentication only when
 * `SMTP_USERNAME` and `SMTP_PASSWORD` are given. `SMTP_USE_TLS`: on port 465,
 * TLS from the first byte; on another port, STARTTLS required; false, plain
 * SMTP (a local relay, Mailpit).
 */
export function smtpTransportOptions(env: SmtpEnv) {
  const implicitTls = env.SMTP_USE_TLS && env.SMTP_PORT === 465;
  return {
    host: env.SMTP_HOST,
    port: env.SMTP_PORT,
    secure: implicitTls,
    requireTLS: env.SMTP_USE_TLS && !implicitTls,
    ignoreTLS: !env.SMTP_USE_TLS,
    ...(env.SMTP_USERNAME !== undefined && env.SMTP_PASSWORD !== undefined
      ? { auth: { user: env.SMTP_USERNAME, pass: env.SMTP_PASSWORD } }
      : {}),
  };
}

export function smtpMailer(env: SmtpEnv): Mailer {
  const transport = nodemailer.createTransport(smtpTransportOptions(env));
  const from = { name: env.SMTP_FROM_NAME, address: env.SMTP_FROM_EMAIL };
  return {
    async send(message) {
      await transport.sendMail({
        from,
        to: message.to,
        subject: message.subject,
        text: message.text,
        html: message.html,
      });
    },
  };
}

function errorCodeOf(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error ? String(error.code) : undefined;
}

/** Tries of an email sent by the api (model §5: two; when both fail, the user asks again). */
export const MAIL_ATTEMPTS = 2;

/**
 * Sends the emails of the api in the process, after the response (model §5,
 * P11): never through the job queue, so that no code nor token is stored
 * there. A failure is logged by its kind only: neither the address nor the
 * error text (an SMTP refusal can quote the address).
 */
@Injectable()
export class MailOutbox implements OnApplicationShutdown {
  private readonly logger = new Logger('Mail');
  private readonly pending = new Set<Promise<void>>();

  constructor(@Inject(MAILER) private readonly mailer: Mailer) {}

  /**
   * Queues the sending after the current response; `kind` names the email in
   * the logs. The message may be prepared after the response too (`compose`,
   * which returns null when there is nothing to send): what it does then
   * takes no time from the response.
   */
  deliverLater(message: MailMessage | (() => Promise<MailMessage | null>), kind: string): void {
    const delivery = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => this.deliver(message, kind))
      .finally(() => this.pending.delete(delivery));
    this.pending.add(delivery);
  }

  private async deliver(source: MailMessage | (() => Promise<MailMessage | null>), kind: string): Promise<void> {
    let message: MailMessage | null;
    try {
      message = typeof source === 'function' ? await source() : source;
    } catch (error) {
      this.logger.warn({ kind, errorCode: errorCodeOf(error) }, 'email not prepared');
      return;
    }
    if (message === null) return;
    for (let attempt = 1; attempt <= MAIL_ATTEMPTS; attempt += 1) {
      try {
        await this.mailer.send(message);
        return;
      } catch (error) {
        this.logger.warn({ kind, attempt, errorCode: errorCodeOf(error) }, 'email not sent');
      }
    }
  }

  /** Resolves when every queued email has been sent or given up (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  async onApplicationShutdown(): Promise<void> {
    await this.idle();
  }
}

export interface MailModuleOptions {
  /** Replaces the SMTP mailer (tests). */
  mailer?: Mailer;
}

@Module({})
export class MailModule {
  static register(options: MailModuleOptions = {}): DynamicModule {
    return {
      module: MailModule,
      global: true,
      providers: [
        options.mailer === undefined
          ? { provide: MAILER, useFactory: (env: SmtpEnv) => smtpMailer(env), inject: [ENV] }
          : { provide: MAILER, useValue: options.mailer },
        MailOutbox,
      ],
      exports: [MailOutbox],
    };
  }
}
