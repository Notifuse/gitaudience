import { type MemberLocale, memberLocales } from '@gitaudience/shared';
import { describe, expect, it } from 'vitest';
import { invitationEmail, loginCodeEmail } from '../../../auth/emails.js';
import { alertEmail } from '../alert-mail.js';

function assertCommonLayout(html: string, expectedLang: MemberLocale): void {
  expect(html).toContain('<!doctype html>');
  expect(html).toContain(`lang="${expectedLang}"`);
  // Header & footer brand mark (text logo, no external image or third-party font).
  expect(html).toContain('GitAudience');
  expect(html).not.toContain('fonts.googleapis.com');
  expect(html).not.toContain('fonts.gstatic.com');
  // Thème pastel (décision #127, docs/identite-graphique.md §8) : page claire base-200, carte base-100,
  // texte base-content, police système d'antd (sans Outfit), aucun dégradé, rayons de 8 px.
  expect(html).toContain('#F9FAFB');
  expect(html).toContain('#FFFFFF');
  expect(html).toContain('#161616');
  expect(html).toContain('#FF7A1A');
  expect(html).toContain('BlinkMacSystemFont');
  expect(html).not.toContain('Outfit');
  expect(html).not.toMatch(/#1B6E48|#EBECEE|#121314|#0E171E|#121C22|#FF865B|#9FB9D0|#E9D4FF|#8000D9/i);
  expect(html).toContain('name="color-scheme" content="light"');
  expect(html).toContain('name="supported-color-schemes" content="light"');
  // La couleur de page claire figure aussi sur chaque section (bgcolor) au cas où la messagerie retire <body> (§8).
  expect(html.match(/bgcolor="#F9FAFB"/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
  // Les liens détectés par iOS Mail gardent la couleur du texte environnant.
  expect(html).toContain('x-apple-data-detectors');
  expect(html).not.toMatch(/linear-gradient|radial-gradient/i);
  for (const match of html.matchAll(/border-radius\s*:\s*(\d+)px/gi)) {
    expect(Number(match[1])).toBeLessThanOrEqual(8);
  }
  // No unresolved template placeholder tokens.
  expect(html).not.toMatch(/__[A-Z_]+__/);
}

describe('MJML system emails', () => {
  describe('loginCodeEmail', () => {
    it('renders en HTML and preserves exact plain text by default and with locale en', () => {
      const en = loginCodeEmail('user@example.test', '482910', 'en');
      const def = loginCodeEmail('user@example.test', '482910');

      expect(def).toEqual(en);
      expect(en.to).toBe('user@example.test');
      expect(en.subject).toBe('Your GitAudience login code: 482910');
      expect(en.text).toBe(
        [
          'Your GitAudience login code: 482910',
          '',
          'It is valid for 10 minutes, for at most 5 attempts.',
          'If you did not ask for this code, ignore this email.',
        ].join('\n'),
      );

      assertCommonLayout(en.html, 'en');
      expect(en.html).toContain('Your GitAudience login code:');
      expect(en.html).toContain('482910');
      // Fond et texte du bloc de code en ligne (§8).
      expect(en.html).toMatch(/bgcolor="#E5E6E7"|background-color:#E5E6E7/);
      expect(en.html).toContain('color:#161616');
      expect(en.html).toContain('It is valid for 10 minutes, for at most 5 attempts.');
      expect(en.html).toContain('If you did not ask for this code, ignore this email.');
      // No French strings in English email.
      expect(en.html).not.toContain('Votre code');
      expect(en.html).not.toContain('valable 10 minutes');
    });

    it('renders fr HTML and preserves exact plain text', () => {
      const fr = loginCodeEmail('user@example.test', '482910', 'fr');

      expect(fr.subject).toBe('Votre code de connexion GitAudience : 482910');
      expect(fr.text).toBe(
        [
          'Votre code de connexion GitAudience : 482910',
          '',
          'Il est valable 10 minutes, pour 5 essais au plus.',
          "Si vous n'avez pas demandé ce code, ignorez cet email.",
        ].join('\n'),
      );

      assertCommonLayout(fr.html, 'fr');
      expect(fr.html).toContain('Votre code de connexion GitAudience :');
      expect(fr.html).toContain('482910');
      expect(fr.html).toContain('Il est valable 10 minutes, pour 5 essais au plus.');
      expect(fr.html).toContain("Si vous n'avez pas demandé ce code, ignorez cet email.");
      // No English strings in French email.
      expect(fr.html).not.toContain('Your GitAudience login code');
      expect(fr.html).not.toContain('ignore this email');
    });

    it('HTML-escapes unexpected characters in code', () => {
      const payload = '<script>alert("x")</script>&\'';
      const mail = loginCodeEmail('user@example.test', payload, 'en');

      expect(mail.html).not.toContain('<script>');
      expect(mail.html).toContain('&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;');
    });
  });

  describe('invitationEmail', () => {
    const inviteUrl = 'https://audience.example.test/login?invitation=tok_abc&x=1';

    it('renders en HTML with primary button and preserves exact plain text', () => {
      const en = invitationEmail('new@example.test', inviteUrl, 'en');
      const def = invitationEmail('new@example.test', inviteUrl);

      expect(def).toEqual(en);
      expect(en.subject).toBe('Invitation to join GitAudience');
      expect(en.text).toBe(
        [
          'You are invited to join a GitAudience instance.',
          '',
          `Open this link to log in with a code sent by email: ${inviteUrl}`,
          '',
          'The invitation is valid for 7 days.',
        ].join('\n'),
      );

      assertCommonLayout(en.html, 'en');
      expect(en.html).toContain('#6A5AF9');
      expect(en.html).toContain('#5B4BEB');
      // Bouton au rayon des boutons de la console (6 px, #132).
      expect(en.html).toMatch(/border-radius:6px;[^"]*background:#6A5AF9/);
      expect(en.html).toContain('You are invited to join a GitAudience instance.');
      expect(en.html).toContain('Open this link to log in with a code sent by email:');
      expect(en.html).toContain('The invitation is valid for 7 days.');
      // Escaped URL inside href and fallback link.
      const escapedUrl = 'https://audience.example.test/login?invitation=tok_abc&amp;x=1';
      expect(en.html).toContain(`href="${escapedUrl}"`);
      expect(en.html).toContain(`>${escapedUrl}</a>`);
      // Couleur du lien de secours en ligne, pas seulement dans <mj-style> (§8).
      expect(en.html).toContain('style="color:#5B4BEB;text-decoration:underline;word-break:break-all;"');
      // No French text.
      expect(en.html).not.toContain('Vous êtes invité');
      expect(en.html).not.toContain('valable 7 jours');
    });

    it('renders fr HTML with primary button and preserves exact plain text', () => {
      const fr = invitationEmail('new@example.test', inviteUrl, 'fr');

      expect(fr.subject).toBe('Invitation à rejoindre GitAudience');
      expect(fr.text).toBe(
        [
          'Vous êtes invité à rejoindre une instance GitAudience.',
          '',
          `Ouvrez ce lien pour vous connecter avec un code reçu par email : ${inviteUrl}`,
          '',
          "L'invitation est valable 7 jours.",
        ].join('\n'),
      );

      assertCommonLayout(fr.html, 'fr');
      expect(fr.html).toContain('#6A5AF9');
      expect(fr.html).toContain('#5B4BEB');
      expect(fr.html).toContain('Vous êtes invité à rejoindre une instance GitAudience.');
      expect(fr.html).toContain('Ouvrez ce lien pour vous connecter avec un code reçu par email :');
      expect(fr.html).toContain("L'invitation est valable 7 jours.");
      const escapedUrl = 'https://audience.example.test/login?invitation=tok_abc&amp;x=1';
      expect(fr.html).toContain(`href="${escapedUrl}"`);
      // No English text.
      expect(fr.html).not.toContain('You are invited');
      expect(fr.html).not.toContain('valid for 7 days');
    });

    it('escapes HTML quotes in link and rejects non-http(s) URLs', () => {
      const quoteLink = 'https://audience.example.test/login?invitation=a"b<c>';
      const mail = invitationEmail('new@example.test', quoteLink, 'en');
      expect(mail.html).not.toContain('a"b<c>');
      expect(mail.html).toContain('https://audience.example.test/login?invitation=a%22b%3Cc%3E');

      expect(() => invitationEmail('new@example.test', 'javascript:alert(1)', 'en')).toThrow();
      expect(() => invitationEmail('new@example.test', 'data:text/html,<script>1</script>', 'en')).toThrow();
    });
  });

  describe('alertEmail', () => {
    const alert = { kind: 'installation_suspended', key: '78', detail: { account: 'acme' } };
    const publicUrl = 'https://audience.example.test/';

    it('renders en HTML and preserves exact plain text', () => {
      const en = alertEmail('owner@example.test', alert, 'en', publicUrl);

      expect(en.subject).toBe('GitAudience: new alert');
      expect(en.text).toBe(
        [
          'The installation of the App on acme is suspended: no sync.',
          '',
          'See Settings: https://audience.example.test/settings',
        ].join('\n'),
      );

      assertCommonLayout(en.html, 'en');
      expect(en.html).toContain('#6A5AF9');
      expect(en.html).toContain('#5B4BEB');
      expect(en.html).toContain('The installation of the App on acme is suspended: no sync.');
      // Fond, bordure et couleur du lien de secours de l'alerte en ligne (§8).
      expect(en.html).toMatch(/bgcolor="#FFEDDB"|background-color:#FFEDDB/);
      expect(en.html).toContain('border:1px solid #FFB667');
      expect(en.html).toContain('style="color:#5B4BEB;text-decoration:underline;word-break:break-all;"');
      expect(en.html).toContain('See Settings');
      expect(en.html).toContain('href="https://audience.example.test/settings"');
      // No French text.
      expect(en.html).not.toContain('Voir Réglages');
      expect(en.html).not.toContain('nouvelle alerte');
    });

    it('renders fr HTML and preserves exact plain text', () => {
      const fr = alertEmail('owner@example.test', alert, 'fr', publicUrl);

      expect(fr.subject).toBe('GitAudience : nouvelle alerte');
      expect(fr.text).toBe(
        [
          "L'installation de l'App sur acme est suspendue : aucune sync.",
          '',
          'Voir Réglages : https://audience.example.test/settings',
        ].join('\n'),
      );

      assertCommonLayout(fr.html, 'fr');
      expect(fr.html).toContain('#6A5AF9');
      expect(fr.html).toContain('#5B4BEB');
      expect(fr.html).toContain('L&#39;installation de l&#39;App sur acme est suspendue : aucune sync.');
      expect(fr.html).toContain('Voir Réglages');
      expect(fr.html).toContain('href="https://audience.example.test/settings"');
      // No English text.
      expect(fr.html).not.toContain('See Settings');
      expect(fr.html).not.toContain('is suspended');
    });

    it('HTML-escapes untrusted alert detail fields and rejects non-http(s) publicUrl', () => {
      const xssAlert = {
        kind: 'repo_lookup_failed',
        key: 'k',
        detail: { full_name: '<img src=x onerror="alert(1)"> & org/repo' },
      };
      const mail = alertEmail('owner@example.test', xssAlert, 'en', publicUrl);

      expect(mail.html).not.toContain('<img');
      expect(mail.html).toContain('&lt;img src=x onerror=&quot;alert(1)&quot;&gt; &amp; org/repo');
      expect(() => alertEmail('owner@example.test', alert, 'en', 'javascript:alert(1)')).toThrow();
    });
  });
});

describe('MJML system emails: all 6 locales & vertical spacing (#152)', () => {
  it('renders login-code, invitation and alert emails in all 6 locales with proper lang attribute, CJK font fallback, and clean spacing', () => {
    const alert = { kind: 'installation_suspended', key: '78', detail: { account: 'acme' } };
    for (const locale of memberLocales) {
      const code = loginCodeEmail('a@example.com', '482913', locale);
      assertCommonLayout(code.html, locale);
      expect(code.html).toContain('PingFang SC');
      expect(code.html).toContain('482913');
      expect(code.subject).toContain('482913');
      expect(code.text).toContain('482913');
      expect(code.html).toContain('padding:0 0 16px 0');
      expect(code.html).toContain('padding:0 0 20px 0');
      expect(code.html).not.toContain('10px 25px');

      const invitation = invitationEmail('a@example.com', 'https://example.com/login?invitation=x', locale);
      assertCommonLayout(invitation.html, locale);
      expect(invitation.html).toContain('padding:0 0 20px 0');
      expect(invitation.html.match(/padding:0 0 16px 0/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
      expect(invitation.text).toContain('https://example.com/login?invitation=x');

      const alertMail = alertEmail('owner@example.com', alert, locale, 'https://example.com/');
      assertCommonLayout(alertMail.html, locale);
      expect(alertMail.text).toContain('https://example.com/settings');
      expect(alertMail.html).toContain('href="https://example.com/settings"');
    }
  });
});
