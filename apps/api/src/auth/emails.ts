import type { MemberLocale } from '@gitaudience/shared';
import type { MailMessage } from '../infra/mail/mail.module.js';
import { renderEmailHtml, safeHttpUrl } from '../infra/mail/templates/render.js';

/**
 * Emails of the login (fiche 10; these texts are the reference, #134, #152), in the language of the console that asked
 * for them (English by default, #71). Multipart (plain text + MJML HTML):
 * all dynamic values are HTML-escaped, and no link other than the one of the
 * instance is rendered.
 */

const loginCodeCopy: Record<MemberLocale, { subject: (code: string) => string; validity: string; ignore: string }> = {
  en: {
    subject: (code) => `Your GitAudience login code: ${code}`,
    validity: 'It is valid for 10 minutes, for at most 5 attempts.',
    ignore: 'If you did not ask for this code, ignore this email.',
  },
  fr: {
    subject: (code) => `Votre code de connexion GitAudience : ${code}`,
    validity: 'Il est valable 10 minutes, pour 5 essais au plus.',
    ignore: "Si vous n'avez pas demandé ce code, ignorez cet email.",
  },
  de: {
    subject: (code) => `Ihr GitAudience-Anmeldecode: ${code}`,
    validity: 'Er ist 10 Minuten lang für höchstens 5 Versuche gültig.',
    ignore: 'Wenn Sie diesen Code nicht angefordert haben, ignorieren Sie diese E-Mail.',
  },
  es: {
    subject: (code) => `Tu código de inicio de sesión en GitAudience: ${code}`,
    validity: 'Es válido durante 10 minutos, para un máximo de 5 intentos.',
    ignore: 'Si no solicitaste este código, ignora este correo.',
  },
  'pt-BR': {
    subject: (code) => `Seu código de login no GitAudience: ${code}`,
    validity: 'Ele é válido por 10 minutos, para no máximo 5 tentativas.',
    ignore: 'Se você não solicitou este código, ignore este e-mail.',
  },
  'zh-CN': {
    subject: (code) => `您的 GitAudience 登录验证码：${code}`,
    validity: '验证码在 10 分钟内有效，最多可尝试 5 次。',
    ignore: '如果您未请求此验证码，请忽略此邮件。',
  },
};

const invitationCopy: Record<
  MemberLocale,
  { subject: string; intro: string; openLink: (link: string) => string; validity: string }
> = {
  en: {
    subject: 'Invitation to join GitAudience',
    intro: 'You are invited to join a GitAudience instance.',
    openLink: (link) => `Open this link to log in with a code sent by email: ${link}`,
    validity: 'The invitation is valid for 7 days.',
  },
  fr: {
    subject: 'Invitation à rejoindre GitAudience',
    intro: 'Vous êtes invité à rejoindre une instance GitAudience.',
    openLink: (link) => `Ouvrez ce lien pour vous connecter avec un code reçu par email : ${link}`,
    validity: "L'invitation est valable 7 jours.",
  },
  de: {
    subject: 'Einladung zu GitAudience',
    intro: 'Sie wurden eingeladen, einer GitAudience-Instanz beizutreten.',
    openLink: (link) => `Öffnen Sie diesen Link, um sich mit einem per E-Mail gesendeten Code anzumelden: ${link}`,
    validity: 'Die Einladung ist 7 Tage gültig.',
  },
  es: {
    subject: 'Invitación para unirte a GitAudience',
    intro: 'Has sido invitado a unirte a una instancia de GitAudience.',
    openLink: (link) => `Abre este enlace para iniciar sesión con un código enviado por correo electrónico: ${link}`,
    validity: 'La invitación es válida durante 7 días.',
  },
  'pt-BR': {
    subject: 'Convite para participar do GitAudience',
    intro: 'Você foi convidado para participar de uma instância do GitAudience.',
    openLink: (link) => `Abra este link para entrar com um código enviado por e-mail: ${link}`,
    validity: 'O convite é válido por 7 dias.',
  },
  'zh-CN': {
    subject: '邀请加入 GitAudience',
    intro: '您受邀加入一个 GitAudience 实例。',
    openLink: (link) => `打开此链接，使用邮件中的验证码登录：${link}`,
    validity: '邀请有效期为 7 天。',
  },
};

export function loginCodeEmail(to: string, code: string, locale: MemberLocale = 'en'): MailMessage {
  const copy = loginCodeCopy[locale];
  const subject = copy.subject(code);
  const text = [subject, '', copy.validity, copy.ignore].join('\n');
  const html = renderEmailHtml('login-code', locale, {
    title: subject,
    preview: subject,
    values: { CODE: code },
  });
  return { to, subject, text, html };
}

export function invitationEmail(to: string, link: string, locale: MemberLocale = 'en'): MailMessage {
  const safeLink = safeHttpUrl(link);
  const copy = invitationCopy[locale];
  const text = [copy.intro, '', copy.openLink(link), '', copy.validity].join('\n');
  const html = renderEmailHtml('invitation', locale, {
    title: copy.subject,
    preview: copy.intro,
    values: { LINK: safeLink },
  });
  return { to, subject: copy.subject, text, html };
}
