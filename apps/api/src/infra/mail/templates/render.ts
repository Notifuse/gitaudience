import { readFileSync } from 'node:fs';
import type { MemberLocale } from '@gitaudience/shared';
import { Engine } from 'mrml';

export type EmailTemplateKind = 'login-code' | 'invitation' | 'alert';

const HTML_ESCAPE_MAP: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

/** Escapes all HTML-significant characters so untrusted data can never inject markup or attributes. */
export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

/** Escapes XML text characters for static localized copy injected before MJML compilation. */
function escapeXmlText(value: string): string {
  return value.replace(/[&<>]/g, (ch) => HTML_ESCAPE_MAP[ch] ?? ch);
}

/** Validates that a link uses http or https (AGENTS.md §9) and returns its normalized URL string. */
export function safeHttpUrl(raw: string): string {
  const parsed = new URL(raw);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported email link protocol: ${parsed.protocol}`);
  }
  return parsed.href;
}

/**
 * Static MJML body templates (3 files total, never interpolated from `locale` — #152):
 * localized copy lives in typed dictionaries below and is baked in once per `(kind, locale)`.
 */
const baseMjml = readFileSync(new URL('./base.mjml', import.meta.url), 'utf8');
const bodyTemplates: Record<EmailTemplateKind, string> = {
  'login-code': readFileSync(new URL('./login-code.mjml', import.meta.url), 'utf8'),
  invitation: readFileSync(new URL('./invitation.mjml', import.meta.url), 'utf8'),
  alert: readFileSync(new URL('./alert.mjml', import.meta.url), 'utf8'),
};

const staticCopy: Record<EmailTemplateKind, Record<MemberLocale, Readonly<Record<string, string>>>> = {
  'login-code': {
    en: {
      STATIC_HEADING: 'Your login code',
      STATIC_VALIDITY: 'It is valid for 10 minutes, for at most 5 attempts.',
      STATIC_IGNORE: 'If you did not ask for this code, ignore this email.',
    },
    fr: {
      STATIC_HEADING: 'Votre code de connexion',
      STATIC_VALIDITY: 'Il est valable 10 minutes, pour 5 essais au plus.',
      STATIC_IGNORE: "Si vous n'avez pas demandé ce code, ignorez cet email.",
    },
    de: {
      STATIC_HEADING: 'Ihr Anmeldecode',
      STATIC_VALIDITY: 'Er ist 10 Minuten lang für höchstens 5 Versuche gültig.',
      STATIC_IGNORE: 'Wenn Sie diesen Code nicht angefordert haben, ignorieren Sie diese E-Mail.',
    },
    es: {
      STATIC_HEADING: 'Tu código de inicio de sesión',
      STATIC_VALIDITY: 'Es válido durante 10 minutos, para un máximo de 5 intentos.',
      STATIC_IGNORE: 'Si no solicitaste este código, ignora este correo.',
    },
    'pt-BR': {
      STATIC_HEADING: 'Seu código de login',
      STATIC_VALIDITY: 'Ele é válido por 10 minutos, para no máximo 5 tentativas.',
      STATIC_IGNORE: 'Se você não solicitou este código, ignore este e-mail.',
    },
    'zh-CN': {
      STATIC_HEADING: '您的登录验证码',
      STATIC_VALIDITY: '验证码在 10 分钟内有效，最多可尝试 5 次。',
      STATIC_IGNORE: '如果您未请求此验证码，请忽略此邮件。',
    },
  },
  invitation: {
    en: {
      STATIC_HEADING: 'Join GitAudience',
      STATIC_INTRO: 'You are invited to join a GitAudience instance.',
      STATIC_BODY: 'Open this link to log in with a code sent by email:',
      STATIC_BUTTON: 'Log in',
      STATIC_VALIDITY: 'The invitation is valid for 7 days.',
    },
    fr: {
      STATIC_HEADING: 'Rejoignez GitAudience',
      STATIC_INTRO: 'Vous êtes invité à rejoindre une instance GitAudience.',
      STATIC_BODY: 'Ouvrez ce lien pour vous connecter avec un code reçu par email :',
      STATIC_BUTTON: 'Se connecter',
      STATIC_VALIDITY: "L'invitation est valable 7 jours.",
    },
    de: {
      STATIC_HEADING: 'GitAudience beitreten',
      STATIC_INTRO: 'Sie wurden eingeladen, einer GitAudience-Instanz beizutreten.',
      STATIC_BODY: 'Öffnen Sie diesen Link, um sich mit einem per E-Mail gesendeten Code anzumelden:',
      STATIC_BUTTON: 'Anmelden',
      STATIC_VALIDITY: 'Die Einladung ist 7 Tage gültig.',
    },
    es: {
      STATIC_HEADING: 'Únete a GitAudience',
      STATIC_INTRO: 'Has sido invitado a unirte a una instancia de GitAudience.',
      STATIC_BODY: 'Abre este enlace para iniciar sesión con un código enviado por correo electrónico:',
      STATIC_BUTTON: 'Iniciar sesión',
      STATIC_VALIDITY: 'La invitación es válida durante 7 días.',
    },
    'pt-BR': {
      STATIC_HEADING: 'Participe do GitAudience',
      STATIC_INTRO: 'Você foi convidado para participar de uma instância do GitAudience.',
      STATIC_BODY: 'Abra este link para entrar com um código enviado por e-mail:',
      STATIC_BUTTON: 'Entrar',
      STATIC_VALIDITY: 'O convite é válido por 7 dias.',
    },
    'zh-CN': {
      STATIC_HEADING: '加入 GitAudience',
      STATIC_INTRO: '您受邀加入一个 GitAudience 实例。',
      STATIC_BODY: '打开此链接，通过邮件收到的验证码登录：',
      STATIC_BUTTON: '登录',
      STATIC_VALIDITY: '邀请有效期为 7 天。',
    },
  },
  alert: {
    en: { STATIC_HEADING: 'New GitAudience alert', STATIC_BUTTON: 'See Settings' },
    fr: { STATIC_HEADING: 'Nouvelle alerte GitAudience', STATIC_BUTTON: 'Voir Réglages' },
    de: { STATIC_HEADING: 'Neue GitAudience-Warnung', STATIC_BUTTON: 'Einstellungen öffnen' },
    es: { STATIC_HEADING: 'Nueva alerta de GitAudience', STATIC_BUTTON: 'Ver Ajustes' },
    'pt-BR': { STATIC_HEADING: 'Novo alerta do GitAudience', STATIC_BUTTON: 'Ver Configurações' },
    'zh-CN': { STATIC_HEADING: 'GitAudience 新提醒', STATIC_BUTTON: '查看设置' },
  },
};

const compiledCache = new Map<string, string>();

/**
 * Compiles a static `(kind, locale)` MJML template once with MRML (WASM) and caches the resulting HTML shell.
 * Dynamic values are never passed to the MJML parser: they are HTML-escaped and substituted afterwards.
 */
function compileTemplate(kind: EmailTemplateKind, locale: MemberLocale): string {
  const key = `${kind}.${locale}`;
  const cached = compiledCache.get(key);
  if (cached !== undefined) return cached;

  // Splice the body into the base because MRML's mj-include merges included elements into one cell.
  let fullMjml = baseMjml.replace('<mj-include path="./body.mjml" />', bodyTemplates[kind]);
  if (fullMjml === baseMjml) throw new Error(`MJML base template has no body slot for ${key}`);
  for (const [token, text] of Object.entries(staticCopy[kind][locale])) {
    fullMjml = fullMjml.replaceAll(`__${token}__`, () => escapeXmlText(text));
  }
  const engine = new Engine();
  try {
    engine.setRenderOptions({
      disableComments: true,
      socialIconOrigin: null,
      fonts: {},
    });
    const result = engine.toHtml(fullMjml);
    if (result.type === 'error') {
      throw new Error(`MJML compilation failed for ${key}: ${result.message}`);
    }
    if (result.warnings.length > 0) {
      throw new Error(`MJML compilation warnings for ${key}: ${result.warnings.map((w) => w.kind).join(', ')}`);
    }
    compiledCache.set(key, result.content);
    return result.content;
  } finally {
    engine.free();
  }
}

export interface RenderEmailOptions {
  title: string;
  preview: string;
  /** Plain-text placeholder values (key without underscores, e.g. `CODE` -> `__CODE__`); HTML-escaped before insertion. */
  values: Record<string, string>;
}

/** Renders the cached HTML shell for a system email, escaping every dynamic placeholder value. */
export function renderEmailHtml(kind: EmailTemplateKind, locale: MemberLocale, options: RenderEmailOptions): string {
  let html = compileTemplate(kind, locale);
  const allValues: Record<string, string> = {
    LANG: locale,
    TITLE: options.title,
    PREVIEW: options.preview,
    ...options.values,
  };
  for (const [name, rawValue] of Object.entries(allValues)) {
    const escaped = escapeHtml(rawValue);
    html = html.replaceAll(`__${name}__`, () => escaped);
  }
  return html;
}
