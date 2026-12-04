import type { Executor } from '@gitaudience/db';
import { type AlertRow, readAlert } from '@gitaudience/db/alerts/read';
import { readActiveOwners } from '@gitaudience/db/auth/read';
import { errorCatalog, isMemberLocale, type JobData, type MemberLocale, type WorkerEnv } from '@gitaudience/shared';
import { Inject, Injectable, Logger, type OnApplicationBootstrap } from '@nestjs/common';
import type { Job } from 'pg-boss';
import { JobWorker } from '../jobs/job-worker.js';
import { DB, ENV } from '../tokens.js';
import { MAILER, type Mailer, type MailMessage } from './mail.module.js';
import { renderEmailHtml, safeHttpUrl } from './templates/render.js';

function text(detail: AlertRow['detail'], name: string, fallback: string): string {
  const value = (detail as Record<string, unknown>)[name];
  return typeof value === 'string' ? value : fallback;
}

const alertCopy: Record<
  MemberLocale,
  {
    installationSuspended: (account: string) => string;
    manifestFailed: string;
    repoLookupFailed: (repo: string) => string;
    genericAlert: string;
    subject: string;
    seeSettings: (url: string) => string;
  }
> = {
  en: {
    installationSuspended: (account) => `The installation of the App on ${account} is suspended: no sync.`,
    manifestFailed: 'The creation of the App on GitHub did not succeed: start again.',
    repoLookupFailed: (repo) => `The repository ${repo} could not be read on GitHub.`,
    genericAlert: 'A new alert is open on your GitAudience instance.',
    subject: 'GitAudience: new alert',
    seeSettings: (url) => `See Settings: ${url}`,
  },
  fr: {
    installationSuspended: (account) => `L'installation de l'App sur ${account} est suspendue : aucune sync.`,
    manifestFailed: "La création de l'App sur GitHub n'a pas abouti : recommencez.",
    repoLookupFailed: (repo) => `Le repo ${repo} n'a pas pu être lu sur GitHub.`,
    genericAlert: 'Une nouvelle alerte est ouverte sur votre instance GitAudience.',
    subject: 'GitAudience : nouvelle alerte',
    seeSettings: (url) => `Voir Réglages : ${url}`,
  },
  de: {
    installationSuspended: (account) =>
      `Die Installation der GitHub App auf ${account} ist ausgesetzt: keine Synchronisierung.`,
    manifestFailed: 'Die Erstellung der App auf GitHub ist fehlgeschlagen: starten Sie erneut.',
    repoLookupFailed: (repo) => `Das Repository ${repo} konnte auf GitHub nicht gelesen werden.`,
    genericAlert: 'Eine neue Warnung ist in Ihrer GitAudience-Instanz offen.',
    subject: 'GitAudience: neue Warnung',
    seeSettings: (url) => `Einstellungen öffnen: ${url}`,
  },
  es: {
    installationSuspended: (account) =>
      `La instalación de la App en ${account} está suspendida: no hay sincronización.`,
    manifestFailed: 'No se pudo completar la creación de la App en GitHub: vuelve a intentarlo.',
    repoLookupFailed: (repo) => `No se pudo leer el repositorio ${repo} en GitHub.`,
    genericAlert: 'Hay una nueva alerta abierta en tu instancia de GitAudience.',
    subject: 'GitAudience: nueva alerta',
    seeSettings: (url) => `Ver Ajustes: ${url}`,
  },
  'pt-BR': {
    installationSuspended: (account) => `A instalação do App em ${account} está suspensa: sem sincronização.`,
    manifestFailed: 'A criação do App no GitHub falhou: tente novamente.',
    repoLookupFailed: (repo) => `Não foi possível ler o repositório ${repo} no GitHub.`,
    genericAlert: 'Há um novo alerta aberto na sua instância do GitAudience.',
    subject: 'GitAudience: novo alerta',
    seeSettings: (url) => `Ver Configurações: ${url}`,
  },
  'zh-CN': {
    installationSuspended: (account) => `${account} 上的 App 安装已暂停：无法同步。`,
    manifestFailed: '在 GitHub 上创建 App 失败：请重新开始。',
    repoLookupFailed: (repo) => `无法在 GitHub 上读取仓库 ${repo}。`,
    genericAlert: '您的 GitAudience 实例有一条新的告警。',
    subject: 'GitAudience：新告警',
    seeSettings: (url) => `查看设置：${url}`,
  },
};

/** The sentence of an alert, as Settings shows it (fiche 11, #85, #152); a kind without its own text says an alert is open. */
export function alertSentence(alert: Pick<AlertRow, 'kind' | 'key' | 'detail'>, locale: MemberLocale): string {
  const account = text(alert.detail, 'account', alert.key);
  const repo = text(alert.detail, 'full_name', alert.key);
  const copy = alertCopy[locale];
  switch (alert.kind) {
    case 'installation_not_selected':
      return `${account} · ${errorCatalog.installation_not_selected.message[locale]}`;
    case 'installation_suspended':
      return copy.installationSuspended(account);
    case 'manifest_failed':
      return copy.manifestFailed;
    case 'repo_lookup_failed':
      return copy.repoLookupFailed(repo);
    default:
      return copy.genericAlert;
  }
}

/** The email of a new alert (model §2.2, #152): multipart (plain text + MJML HTML), the sentence and the link to Settings; never a code nor a token. */
export function alertEmail(
  to: string,
  alert: Pick<AlertRow, 'kind' | 'key' | 'detail'>,
  locale: MemberLocale,
  publicUrl: string,
): MailMessage {
  const settings = `${publicUrl.replace(/\/+$/, '')}/settings`;
  const safeSettings = safeHttpUrl(settings);
  const sentence = alertSentence(alert, locale);
  const copy = alertCopy[locale];
  const textBody = [sentence, '', copy.seeSettings(settings)].join('\n');
  const html = renderEmailHtml('alert', locale, {
    title: copy.subject,
    preview: sentence,
    values: { SENTENCE: sentence, LINK: safeSettings },
  });
  return { to, subject: copy.subject, text: textBody, html };
}

/**
 * `mail.send` (fiche 03, model §2.2, #85, #152), the job part of MailModule, run
 * by the worker: the alert is read again; nothing for an alert resolved or
 * gone; otherwise one email to each active owner, in their language
 * (`owner.locale ?? 'en'`). The addresses are read here, never carried by the
 * job, and never logged. A rerun may send the emails again (accepted).
 */
@Injectable()
export class AlertMailJobs implements OnApplicationBootstrap {
  private readonly logger = new Logger('Mail');

  constructor(
    @Inject(DB) private readonly db: Executor,
    @Inject(JobWorker) private readonly worker: JobWorker,
    @Inject(MAILER) private readonly mailer: Mailer,
    @Inject(ENV) private readonly env: Pick<WorkerEnv, 'PUBLIC_URL'>,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // Fiche 03: concurrency 2.
    await this.worker.work('mail.send', (job) => this.send(job), { localConcurrency: 2 });
  }

  async send(job: Job<JobData<'mail.send'>>): Promise<void> {
    const alert = await readAlert(this.db, job.data.alert_id);
    if (alert === null || alert.resolvedAt !== null) {
      this.logger.log({ alertId: job.data.alert_id }, 'alert email skipped: alert resolved or gone');
      return;
    }
    const owners = await readActiveOwners(this.db);
    for (const owner of owners) {
      const locale: MemberLocale = isMemberLocale(owner.locale) ? owner.locale : 'en';
      await this.mailer.send(alertEmail(owner.email, alert, locale, this.env.PUBLIC_URL));
    }
    this.logger.log({ alertId: alert.id, kind: alert.kind, recipients: owners.length }, 'alert email sent');
  }
}
