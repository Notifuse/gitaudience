import { describe, expect, it } from 'vitest';
import { smtpTransportOptions } from './mail.module.js';

const base = {
  SMTP_HOST: 'smtp.example.test',
  SMTP_PORT: 587,
  SMTP_USERNAME: undefined,
  SMTP_PASSWORD: undefined,
  SMTP_FROM_EMAIL: 'noreply@example.test',
  SMTP_FROM_NAME: 'GitAudience',
  SMTP_USE_TLS: true,
};

describe('SMTP options (fiche 00, #83)', () => {
  it('T00.15 SMTP_USE_TLS true on port 465: TLS from the connection', () => {
    expect(smtpTransportOptions({ ...base, SMTP_PORT: 465 })).toMatchObject({
      port: 465,
      secure: true,
      requireTLS: false,
      ignoreTLS: false,
    });
  });

  it('T00.15 SMTP_USE_TLS true on another port: STARTTLS required', () => {
    expect(smtpTransportOptions({ ...base, SMTP_PORT: 587 })).toMatchObject({
      secure: false,
      requireTLS: true,
      ignoreTLS: false,
    });
  });

  it('T00.15 SMTP_USE_TLS false: plain SMTP, even when the server offers STARTTLS', () => {
    for (const port of [25, 465, 1025]) {
      expect(smtpTransportOptions({ ...base, SMTP_PORT: port, SMTP_USE_TLS: false })).toMatchObject({
        secure: false,
        requireTLS: false,
        ignoreTLS: true,
      });
    }
  });

  it('T00.15 authentication only with SMTP_USERNAME and SMTP_PASSWORD', () => {
    expect(smtpTransportOptions(base)).not.toHaveProperty('auth');
    expect(smtpTransportOptions({ ...base, SMTP_USERNAME: 'user', SMTP_PASSWORD: 'secret' }).auth).toEqual({
      user: 'user',
      pass: 'secret',
    });
  });
});
