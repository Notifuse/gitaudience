import type { MemberLocale } from './auth.js';

/**
 * Single error catalog: code, HTTP status, messages in all 6 locales (#152). These are
 * the v1 codes already named by the model §4.9 (v17) and the fiches; a new code is
 * first added to that table. Messages never repeat a value of the request; the HTTP status
 * is used by REST only (MCP answers `isError` with the code).
 */
export const errorCatalog = {
  validation: {
    status: 400,
    message: {
      en: 'The data sent is invalid.',
      fr: 'Les données envoyées ne sont pas valides.',
      de: 'Die gesendeten Daten sind ungültig.',
      es: 'Los datos enviados no son válidos.',
      'pt-BR': 'Os dados enviados são inválidos.',
      'zh-CN': '发送的数据无效。',
    },
  },
  invalid_code: {
    status: 401,
    message: {
      en: 'Invalid or expired code.',
      fr: 'Code invalide ou expiré.',
      de: 'Ungültiger oder abgelaufener Code.',
      es: 'Código no válido o caducado.',
      'pt-BR': 'Código inválido ou expirado.',
      'zh-CN': '验证码无效或已过期。',
    },
  },
  unauthenticated: {
    status: 401,
    message: {
      en: 'Authentication required.',
      fr: 'Authentification requise.',
      de: 'Authentifizierung erforderlich.',
      es: 'Autenticación requerida.',
      'pt-BR': 'Autenticação obrigatória.',
      'zh-CN': '需要身份验证。',
    },
  },
  forbidden_role: {
    status: 403,
    message: {
      en: 'Your role does not allow this action.',
      fr: 'Votre rôle ne permet pas cette action.',
      de: 'Ihre Rolle erlaubt diese Aktion nicht.',
      es: 'Tu rol no permite esta acción.',
      'pt-BR': 'Sua função não permite esta ação.',
      'zh-CN': '您的角色无权执行此操作。',
    },
  },
  forbidden_scope: {
    status: 403,
    message: {
      en: "This token's scope does not allow this tool.",
      fr: 'Le scope de ce token ne permet pas cet outil.',
      de: 'Der Scope dieses Tokens erlaubt dieses Tool nicht.',
      es: 'El alcance de este token no permite usar esta herramienta.',
      'pt-BR': 'O escopo deste token não permite esta ferramenta.',
      'zh-CN': '此令牌的权限范围不允许调用该工具。',
    },
  },
  forbidden_origin: {
    status: 403,
    message: {
      en: "This request's origin is not allowed.",
      fr: "L'origine de cette requête n'est pas autorisée.",
      de: 'Der Ursprung dieser Anfrage ist nicht zulässig.',
      es: 'El origen de esta solicitud no está permitido.',
      'pt-BR': 'A origem desta solicitação não é permitida.',
      'zh-CN': '不允许此请求来源。',
    },
  },
  project_limit_exceeded: {
    status: 403,
    message: {
      en: 'This project exceeds the free limit of 500 enriched stargazers. Add the GitAudience badge to your README, become a sponsor, or trim excess enrichments in the console.',
      fr: 'Ce projet dépasse la limite gratuite de 500 stargazers enrichis. Ajoutez le badge GitAudience au README, devenez sponsor, ou supprimez les enrichissements en trop dans la console.',
      de: 'Dieses Projekt überschreitet das kostenlose Limit von 500 angereicherten Stargazern. Fügen Sie das GitAudience-Badge Ihrer README hinzu, werden Sie Sponsor oder entfernen Sie überschüssige Anreicherungen in der Konsole.',
      es: 'Este proyecto supera el límite gratuito de 500 stargazers enriquecidos. Añade la insignia de GitAudience a tu README, hazte patrocinador o elimina los enriquecimientos sobrantes en la consola.',
      'pt-BR':
        'Este projeto excede o limite gratuito de 500 stargazers enriquecidos. Adicione o badge do GitAudience ao README, torne-se patrocinador ou remova o excedente no console.',
      'zh-CN':
        '此项目已超出 500 位已补全 stargazer 的免费额度。请在 README 中添加 GitAudience 徽章、成为赞助者，或在控制台中清理超出的补全记录。',
    },
  },
  not_found: {
    status: 404,
    message: {
      en: 'Not found.',
      fr: 'Introuvable.',
      de: 'Nicht gefunden.',
      es: 'No encontrado.',
      'pt-BR': 'Não encontrado.',
      'zh-CN': '未找到。',
    },
  },
  lock_not_found: {
    status: 404,
    message: {
      en: 'Unknown lock. Call next_people to get new people.',
      fr: 'Verrou inconnu. Appelez next_people pour obtenir de nouvelles personnes.',
      de: 'Unbekannte Sperre. Rufen Sie next_people auf, um neue Personen zu erhalten.',
      es: 'Bloqueo desconocido. Llama a next_people para obtener nuevas personas.',
      'pt-BR': 'Bloqueio desconhecido. Chame next_people para obter novas pessoas.',
      'zh-CN': '未知锁。请调用 next_people 获取新的人员。',
    },
  },
  lock_closed: {
    status: 409,
    message: {
      en: 'This lock is closed. Call next_people to get new people.',
      fr: 'Ce verrou est clos. Appelez next_people pour obtenir de nouvelles personnes.',
      de: 'Diese Sperre ist geschlossen. Rufen Sie next_people auf, um neue Personen zu erhalten.',
      es: 'Este bloqueo está cerrado. Llama a next_people para obtener nuevas personas.',
      'pt-BR': 'Este bloqueio está fechado. Chame next_people para obter novas pessoas.',
      'zh-CN': '此锁已关闭。请调用 next_people 获取新的人员。',
    },
  },
  lock_expired: {
    status: 409,
    message: {
      en: 'This lock has expired. Call next_people to get new people.',
      fr: 'Ce verrou a expiré. Appelez next_people pour obtenir de nouvelles personnes.',
      de: 'Diese Sperre ist abgelaufen. Rufen Sie next_people auf, um neue Personen zu erhalten.',
      es: 'Este bloqueo ha caducado. Llama a next_people para obtener nuevas personas.',
      'pt-BR': 'Este bloqueio expirou. Chame next_people para obter novas pessoas.',
      'zh-CN': '此锁已过期。请调用 next_people 获取新的人员。',
    },
  },
  config_outdated: {
    status: 409,
    message: {
      en: 'The configuration has changed. Call get_instructions again.',
      fr: 'La configuration a changé. Rappelez get_instructions.',
      de: 'Die Konfiguration hat sich geändert. Rufen Sie get_instructions erneut auf.',
      es: 'La configuración ha cambiado. Vuelve a llamar a get_instructions.',
      'pt-BR': 'A configuração foi alterada. Chame get_instructions novamente.',
      'zh-CN': '配置已更改。请重新调用 get_instructions。',
    },
  },
  no_published_config: {
    status: 409,
    message: {
      en: 'The configuration is not published yet: finish step 6 of the project setup in the console (Publish configuration and start sync), wait for the calibration prompt at step 7, then run it again.',
      fr: "La configuration n'est pas encore publiée : terminez l'étape 6 de l'ajout du projet dans la console (Publier la configuration et lancer la sync), attendez le prompt de calibrage à l'étape 7, puis relancez-le.",
      de: 'Die Konfiguration ist noch nicht veröffentlicht: Schließen Sie Schritt 6 der Projekteinrichtung in der Konsole ab (Konfiguration veröffentlichen und Sync starten), warten Sie auf den Kalibrierungs-Prompt in Schritt 7 und führen Sie ihn erneut aus.',
      es: 'La configuración aún no está publicada: completa el paso 6 de la configuración del proyecto en la consola (Publicar configuración e iniciar sincronización), espera al prompt de calibración del paso 7 y vuelve a ejecutarlo.',
      'pt-BR':
        'A configuração ainda não foi publicada: conclua a etapa 6 da configuração do projeto no console (Publicar configuração e iniciar sincronização), aguarde o prompt de calibração na etapa 7 e execute novamente.',
      'zh-CN':
        '配置尚未发布：请在控制台中完成项目设置的第 6 步（发布配置并开始同步），等待第 7 步的校准提示词出现后再重新运行。',
    },
  },
  no_draft: {
    status: 409,
    message: {
      en: 'There is no draft to publish.',
      fr: 'Aucun brouillon à publier.',
      de: 'Es gibt keinen Entwurf zum Veröffentlichen.',
      es: 'No hay ningún borrador para publicar.',
      'pt-BR': 'Não há rascunho para publicar.',
      'zh-CN': '没有可发布的草稿。',
    },
  },
  draft_outdated: {
    status: 409,
    message: {
      en: 'The draft was changed elsewhere. Reload the page before publishing.',
      fr: 'Le brouillon a été modifié ailleurs. Rechargez la page avant de publier.',
      de: 'Der Entwurf wurde anderswo geändert. Laden Sie die Seite vor dem Veröffentlichen neu.',
      es: 'El borrador se modificó en otro lugar. Recarga la página antes de publicar.',
      'pt-BR': 'O rascunho foi alterado em outro lugar. Recarregue a página antes de publicar.',
      'zh-CN': '草稿已在别处被修改。请在发布前刷新页面。',
    },
  },
  invalid_transition: {
    status: 409,
    message: {
      en: "This action is not possible in the person's current state.",
      fr: "Cette action n'est pas possible dans l'état actuel de la personne.",
      de: 'Diese Aktion ist im aktuellen Zustand der Person nicht möglich.',
      es: 'Esta acción no es posible en el estado actual de la persona.',
      'pt-BR': 'Esta ação não é possível no estado atual desta pessoa.',
      'zh-CN': '此人员当前的状态不支持该操作。',
    },
  },
  review_outdated: {
    status: 409,
    message: {
      en: 'This enrichment is no longer awaiting review.',
      fr: "Cet enrichissement n'est plus à revoir.",
      de: 'Diese Anreicherung wartet nicht mehr auf Überprüfung.',
      es: 'Este enriquecimiento ya no está pendiente de revisión.',
      'pt-BR': 'Este enriquecimento não está mais aguardando revisão.',
      'zh-CN': '该补全记录已不再处于待审核状态。',
    },
  },
  sync_running: {
    status: 409,
    message: {
      en: 'A sync of this repository is already running.',
      fr: 'Une synchronisation de ce repo est déjà en cours.',
      de: 'Eine Synchronisierung dieses Repositorys läuft bereits.',
      es: 'Ya hay una sincronización de este repositorio en curso.',
      'pt-BR': 'Uma sincronização deste repositório já está em andamento.',
      'zh-CN': '此仓库的同步已在运行中。',
    },
  },
  installation_not_selected: {
    status: 409,
    message: {
      en: 'The GitHub App must be installed on selected repositories only.',
      fr: "L'App GitHub doit être installée sur des repos sélectionnés seulement.",
      de: 'Die GitHub App darf nur für ausgewählte Repositorys installiert sein.',
      es: 'La GitHub App debe instalarse solo en repositorios seleccionados.',
      'pt-BR': 'O GitHub App deve ser instalado apenas em repositórios selecionados.',
      'zh-CN': 'GitHub App 必须仅安装到选定的仓库。',
    },
  },
  github_app_already_connected: {
    status: 409,
    message: {
      en: 'A GitHub App is already connected for this account. Disconnect it in Settings › GitHub Apps before creating another one.',
      fr: "Une App GitHub est déjà connectée pour ce compte. Déconnectez-la dans Réglages › Apps GitHub avant d'en créer une autre.",
      de: 'Für dieses Konto ist bereits eine GitHub App verbunden. Trennen Sie sie unter Einstellungen › GitHub Apps, bevor Sie eine neue erstellen.',
      es: 'Ya hay una GitHub App conectada para esta cuenta. Desconéctala en Ajustes › GitHub Apps antes de crear otra.',
      'pt-BR':
        'Já existe um GitHub App conectado para esta conta. Desconecte-o em Configurações › GitHub Apps antes de criar outro.',
      'zh-CN': '此账号已连接一个 GitHub App。请先在“设置 › GitHub Apps”中断开连接，再创建新的应用。',
    },
  },
  github_app_exchange_in_progress: {
    status: 409,
    message: {
      en: 'The GitHub App is being created. Wait a moment, then reload the page.',
      fr: "L'App GitHub est en cours de création. Patientez un instant, puis rechargez la page.",
      de: 'Die GitHub App wird gerade erstellt. Warten Sie einen Moment und laden Sie die Seite neu.',
      es: 'Se está creando la GitHub App. Espera un momento y recarga la página.',
      'pt-BR': 'O GitHub App está sendo criado. Aguarde um momento e recarregue a página.',
      'zh-CN': '正在创建 GitHub App。请稍候片刻后刷新页面。',
    },
  },
  manifest_owner_mismatch: {
    status: 409,
    message: {
      en: 'The GitHub App was created on a different account than expected. Delete it on GitHub and try again.',
      fr: "L'App GitHub a été créée sur un autre compte que prévu. Supprimez-la sur GitHub et recommencez.",
      de: 'Die GitHub App wurde in einem anderen Konto als erwartet erstellt. Löschen Sie sie auf GitHub und versuchen Sie es erneut.',
      es: 'La GitHub App se creó en una cuenta distinta a la esperada. Elimínala en GitHub e inténtalo de nuevo.',
      'pt-BR': 'O GitHub App foi criado em uma conta diferente da esperada. Exclua-o no GitHub e tente novamente.',
      'zh-CN': 'GitHub App 创建在了与预期不同的账号下。请在 GitHub 上将其删除后重试。',
    },
  },
  repo_private: {
    status: 409,
    message: {
      en: 'Private repositories are not supported. Choose a public repository.',
      fr: 'Les repos privés ne sont pas pris en charge. Choisissez un repo public.',
      de: 'Private Repositorys werden nicht unterstützt. Wählen Sie ein öffentliches Repository.',
      es: 'No se admiten repositorios privados. Elige un repositorio público.',
      'pt-BR': 'Repositórios privados não são suportados. Escolha um repositório público.',
      'zh-CN': '不支持私有仓库。请选择公开仓库。',
    },
  },
  repo_already_project: {
    status: 409,
    message: {
      en: 'A project already follows this repository.',
      fr: 'Un projet suit déjà ce repo.',
      de: 'Ein Projekt verfolgt dieses Repository bereits.',
      es: 'Ya existe un proyecto que sigue este repositorio.',
      'pt-BR': 'Um projeto já acompanha este repositório.',
      'zh-CN': '已有项目跟踪此仓库。',
    },
  },
  repo_no_stargazers: {
    status: 409,
    message: {
      en: 'This repository has no stargazers yet. Choose a repository with at least one stargazer.',
      fr: "Ce repo n'a pas encore de stargazer. Choisissez un repo avec au moins un stargazer.",
      de: 'Dieses Repository hat noch keine Stargazer. Wählen Sie ein Repository mit mindestens einem Stargazer.',
      es: 'Este repositorio aún no tiene stargazers. Elige un repositorio con al menos un stargazer.',
      'pt-BR': 'Este repositório ainda não tem stargazers. Escolha um repositório com pelo menos um stargazer.',
      'zh-CN': '此仓库还没有 stargazer。请选择至少有一位 stargazer 的仓库。',
    },
  },
  compare_repo_already_exists: {
    status: 409,
    message: {
      en: 'This compared repository is already listed for this project.',
      fr: 'Ce repo comparé est déjà listé pour ce projet.',
      de: 'Dieses verglichene Repository ist für dieses Projekt bereits eingetragen.',
      es: 'Este repositorio comparado ya figura en este proyecto.',
      'pt-BR': 'Este repositório comparado já está listado neste projeto.',
      'zh-CN': '此对比仓库已添加到该项目中。',
    },
  },
  mcp_server_name_taken: {
    status: 409,
    message: {
      en: 'Another project already uses this MCP server name.',
      fr: 'Un autre projet utilise déjà ce nom de serveur MCP.',
      de: 'Ein anderes Projekt verwendet diesen MCP-Servernamen bereits.',
      es: 'Otro proyecto ya usa este nombre de servidor MCP.',
      'pt-BR': 'Outro projeto já usa este nome de servidor MCP.',
      'zh-CN': '另一个项目已占用此 MCP 服务器名称。',
    },
  },
  root_member_protected: {
    status: 409,
    message: {
      en: 'The root member (ROOT_EMAIL) cannot be removed or demoted.',
      fr: 'Le membre racine (ROOT_EMAIL) ne peut être ni retiré ni rétrogradé.',
      de: 'Das Root-Mitglied (ROOT_EMAIL) kann weder entfernt noch herabgestuft werden.',
      es: 'El miembro raíz (ROOT_EMAIL) no puede ser eliminado ni degradado.',
      'pt-BR': 'O membro raiz (ROOT_EMAIL) não pode ser removido nem rebaixado.',
      'zh-CN': '不能移除或降级根成员（ROOT_EMAIL）。',
    },
  },
  rate_limited: {
    status: 429,
    message: {
      en: 'Too many requests. Try again later.',
      fr: 'Trop de demandes. Réessayez plus tard.',
      de: 'Zu viele Anfragen. Versuchen Sie es später erneut.',
      es: 'Demasiadas solicitudes. Inténtalo más tarde.',
      'pt-BR': 'Muitas solicitações. Tente novamente mais tarde.',
      'zh-CN': '请求过于频繁，请稍后再试。',
    },
  },
  demo_read_only: {
    status: 403,
    message: {
      en: 'This is a read-only demo: actions are disabled.',
      fr: 'Démo en lecture seule : les actions sont désactivées.',
      de: 'Dies ist eine schreibgeschützte Demo: Aktionen sind deaktiviert.',
      es: 'Esta es una demo de solo lectura: las acciones están desactivadas.',
      'pt-BR': 'Esta é uma demonstração somente leitura: as ações estão desativadas.',
      'zh-CN': '这是只读演示环境：相关操作已禁用。',
    },
  },
  demo_preparing: {
    status: 503,
    message: {
      en: 'The demo is being prepared. Try again in a few minutes.',
      fr: 'La démo se prépare. Réessayez dans quelques minutes.',
      de: 'Die Demo wird vorbereitet. Versuchen Sie es in wenigen Minuten erneut.',
      es: 'La demo se está preparando. Inténtalo de nuevo en unos minutos.',
      'pt-BR': 'A demonstração está sendo preparada. Tente novamente em alguns minutos.',
      'zh-CN': '演示环境正在准备中，请几分钟后重试。',
    },
  },
  entitlement_check_unavailable: {
    status: 503,
    message: {
      en: 'Verification is unavailable right now: the service is not responding. Try again in a moment.',
      fr: 'Vérification impossible pour le moment : le service ne répond pas. Réessayez dans un instant.',
      de: 'Überprüfung derzeit nicht möglich: Der Dienst antwortet nicht. Versuchen Sie es in einem Moment erneut.',
      es: 'No es posible verificar en este momento: el servicio no responde. Inténtalo de nuevo en un instante.',
      'pt-BR': 'Verificação indisponível no momento: o serviço não está respondendo. Tente novamente em instantes.',
      'zh-CN': '暂时无法验证：服务无响应。请稍后再试。',
    },
  },
  instructions_outdated: {
    status: 409,
    message: {
      en: 'The instructions have changed. Call get_instructions again.',
      fr: 'Les instructions ont changé. Rappelez get_instructions.',
      de: 'Die Anweisungen haben sich geändert. Rufen Sie get_instructions erneut auf.',
      es: 'Las instrucciones han cambiado. Vuelve a llamar a get_instructions.',
      'pt-BR': 'As instruções foram alteradas. Chame get_instructions novamente.',
      'zh-CN': '指令已更改。请重新调用 get_instructions。',
    },
  },
  contract_changed: {
    status: 409,
    message: {
      en: 'The GitAudience agent contract has changed. Download the new sub-agent files and restart.',
      fr: "Le contrat de l'agent GitAudience a changé. Téléchargez les nouveaux fichiers des sous-agents et relancez.",
      de: 'Der GitAudience-Agent-Vertrag hat sich geändert. Laden Sie die neuen Sub-Agent-Dateien herunter und starten Sie neu.',
      es: 'El contrato del agente de GitAudience ha cambiado. Descarga los nuevos archivos de subagentes y reinicia.',
      'pt-BR': 'O contrato do agente GitAudience mudou. Baixe os novos arquivos de subagentes e reinicie.',
      'zh-CN': 'GitAudience 代理协议已变更。请下载新的子代理文件并重启。',
    },
  },
  capability_invalid: {
    status: 403,
    message: {
      en: 'This sub-agent is not allowed to act on this lock.',
      fr: "Ce sous-agent n'est pas autorisé à agir sur ce verrou.",
      de: 'Dieser Sub-Agent darf nicht auf diese Sperre zugreifen.',
      es: 'Este subagente no tiene permiso para actuar sobre este bloqueo.',
      'pt-BR': 'Este subagente não tem permissão para agir neste bloqueio.',
      'zh-CN': '此子代理无权操作该锁。',
    },
  },
  dossier_missing: {
    status: 409,
    message: {
      en: 'No crawl dossier was saved for this lock. Check the MCP server name in the sub-agent files.',
      fr: "Aucun dossier n'a été déposé pour ce verrou. Vérifiez le nom du serveur MCP dans les fichiers des sous-agents.",
      de: 'Für diese Sperre wurde kein Recherche-Dossier gespeichert. Prüfen Sie den MCP-Servernamen in den Sub-Agent-Dateien.',
      es: 'No se guardó ningún dosier de investigación para este bloqueo. Comprueba el nombre del servidor MCP en los archivos de los subagentes.',
      'pt-BR':
        'Nenhum dossiê de pesquisa foi salvo para este bloqueio. Verifique o nome do servidor MCP nos arquivos dos subagentes.',
      'zh-CN': '此锁尚未保存调研档案。请检查子代理文件中的 MCP 服务器名称。',
    },
  },
  dossier_already_saved: {
    status: 409,
    message: {
      en: 'A different dossier was already saved for this lock.',
      fr: 'Un autre dossier a déjà été déposé pour ce verrou.',
      de: 'Für diese Sperre wurde bereits ein anderes Dossier gespeichert.',
      es: 'Ya se guardó un dosier distinto para este bloqueo.',
      'pt-BR': 'Um dossiê diferente já foi salvo para este bloqueio.',
      'zh-CN': '此锁已保存了另一份档案。',
    },
  },
  profile_without_facts: {
    status: 409,
    message: {
      en: 'A target profile would have no fact left. Edit or archive it first.',
      fr: "Un profil visé n'aurait plus aucun fait. Modifiez-le ou archivez-le d'abord.",
      de: 'Ein Zielprofil hätte keine Fakten mehr. Bearbeiten oder archivieren Sie es zuerst.',
      es: 'Un perfil objetivo se quedaría sin hechos. Edítalo o archívalo primero.',
      'pt-BR': 'Um perfil-alvo ficaria sem nenhum fato. Edite-o ou arquive-o primeiro.',
      'zh-CN': '某个目标画像将不再包含任何事实。请先编辑或归档该画像。',
    },
  },
  profile_focus_outdated: {
    status: 409,
    message: {
      en: 'This target profile uses a fact that no longer exists. Edit it before reactivating it.',
      fr: "Ce profil visé utilise un fait qui n'existe plus. Modifiez-le avant de le réactiver.",
      de: 'Dieses Zielprofil nutzt einen Fakt, der nicht mehr existiert. Bearbeiten Sie es vor der Reaktivierung.',
      es: 'Este perfil objetivo usa un hecho que ya no existe. Edítalo antes de reactivarlo.',
      'pt-BR': 'Este perfil-alvo usa um fato que não existe mais. Edite-o antes de reativá-lo.',
      'zh-CN': '此目标画像引用了已不存在的事实。请先编辑后再重新启用。',
    },
  },
} as const satisfies Record<string, ErrorEntry>;

export type Locale = MemberLocale;

export interface ErrorEntry {
  status: number;
  message: Record<Locale, string>;
}

export type ErrorCode = keyof typeof errorCatalog;

// Object.keys loses the key type; the catalog is a closed literal object.
export const errorCodes = Object.keys(errorCatalog) as ErrorCode[];

/** Error raised by services; translated to HTTP by a Nest filter and to `isError` by the MCP adapter. */
export class DomainError extends Error {
  readonly code: ErrorCode;
  readonly status: number;
  readonly details: Readonly<Record<string, unknown>> | undefined;

  constructor(code: ErrorCode, details?: Record<string, unknown>) {
    super(errorCatalog[code].message.en);
    this.name = 'DomainError';
    this.code = code;
    this.status = errorCatalog[code].status;
    this.details = details;
  }
}

export function isDomainError(value: unknown): value is DomainError {
  return value instanceof DomainError;
}

/** Body sent by REST and MCP for a DomainError: the same code on both sides. */
export interface ErrorBody {
  code: ErrorCode;
  message: string;
  details?: Readonly<Record<string, unknown>>;
}

export function toErrorBody(error: DomainError): ErrorBody {
  return error.details === undefined
    ? { code: error.code, message: error.message }
    : { code: error.code, message: error.message, details: error.details };
}
