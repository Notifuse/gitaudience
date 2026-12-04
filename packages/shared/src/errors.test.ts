import { describe, expect, it } from 'vitest';
import { memberLocales } from './auth.js';
import { DomainError, errorCatalog, errorCodes, isDomainError } from './errors.js';

type Entry = { status: number; message: { en: string; fr: string } };
const e = (status: number, en: string, fr: string): Entry => ({ status, message: { en, fr } });
const callNextPeople = 'Call next_people to get new people.';
const appelezNextPeople = 'Appelez next_people pour obtenir de nouvelles personnes.';

/** Model §4.9 (v17): the v1 codes already named by the model and the fiches. */
const modelTable: Record<string, Entry> = {
  validation: e(400, 'The data sent is invalid.', 'Les données envoyées ne sont pas valides.'),
  invalid_code: e(401, 'Invalid or expired code.', 'Code invalide ou expiré.'),
  unauthenticated: e(401, 'Authentication required.', 'Authentification requise.'),
  forbidden_role: e(403, 'Your role does not allow this action.', 'Votre rôle ne permet pas cette action.'),
  forbidden_scope: e(
    403,
    "This token's scope does not allow this tool.",
    'Le scope de ce token ne permet pas cet outil.',
  ),
  forbidden_origin: e(403, "This request's origin is not allowed.", "L'origine de cette requête n'est pas autorisée."),
  project_limit_exceeded: e(
    403,
    'This project exceeds the free limit of 500 enriched stargazers. Add the GitAudience badge to your README, become a sponsor, or trim excess enrichments in the console.',
    'Ce projet dépasse la limite gratuite de 500 stargazers enrichis. Ajoutez le badge GitAudience au README, devenez sponsor, ou supprimez les enrichissements en trop dans la console.',
  ),
  not_found: e(404, 'Not found.', 'Introuvable.'),
  lock_not_found: e(404, `Unknown lock. ${callNextPeople}`, `Verrou inconnu. ${appelezNextPeople}`),
  lock_closed: e(409, `This lock is closed. ${callNextPeople}`, `Ce verrou est clos. ${appelezNextPeople}`),
  lock_expired: e(409, `This lock has expired. ${callNextPeople}`, `Ce verrou a expiré. ${appelezNextPeople}`),
  config_outdated: e(
    409,
    'The configuration has changed. Call get_instructions again.',
    'La configuration a changé. Rappelez get_instructions.',
  ),
  no_published_config: e(
    409,
    'The configuration is not published yet: finish step 6 of the project setup in the console (Publish configuration and start sync), wait for the calibration prompt at step 7, then run it again.',
    "La configuration n'est pas encore publiée : terminez l'étape 6 de l'ajout du projet dans la console (Publier la configuration et lancer la sync), attendez le prompt de calibrage à l'étape 7, puis relancez-le.",
  ),
  no_draft: e(409, 'There is no draft to publish.', 'Aucun brouillon à publier.'),
  draft_outdated: e(
    409,
    'The draft was changed elsewhere. Reload the page before publishing.',
    'Le brouillon a été modifié ailleurs. Rechargez la page avant de publier.',
  ),
  invalid_transition: e(
    409,
    "This action is not possible in the person's current state.",
    "Cette action n'est pas possible dans l'état actuel de la personne.",
  ),
  review_outdated: e(409, 'This enrichment is no longer awaiting review.', "Cet enrichissement n'est plus à revoir."),
  sync_running: e(
    409,
    'A sync of this repository is already running.',
    'Une synchronisation de ce repo est déjà en cours.',
  ),
  installation_not_selected: e(
    409,
    'The GitHub App must be installed on selected repositories only.',
    "L'App GitHub doit être installée sur des repos sélectionnés seulement.",
  ),
  github_app_already_connected: e(
    409,
    'A GitHub App is already connected for this account. Disconnect it in Settings › GitHub Apps before creating another one.',
    "Une App GitHub est déjà connectée pour ce compte. Déconnectez-la dans Réglages › Apps GitHub avant d'en créer une autre.",
  ),
  github_app_exchange_in_progress: e(
    409,
    'The GitHub App is being created. Wait a moment, then reload the page.',
    "L'App GitHub est en cours de création. Patientez un instant, puis rechargez la page.",
  ),
  manifest_owner_mismatch: e(
    409,
    'The GitHub App was created on a different account than expected. Delete it on GitHub and try again.',
    "L'App GitHub a été créée sur un autre compte que prévu. Supprimez-la sur GitHub et recommencez.",
  ),
  repo_private: e(
    409,
    'Private repositories are not supported. Choose a public repository.',
    'Les repos privés ne sont pas pris en charge. Choisissez un repo public.',
  ),
  repo_already_project: e(409, 'A project already follows this repository.', 'Un projet suit déjà ce repo.'),
  repo_no_stargazers: e(
    409,
    'This repository has no stargazers yet. Choose a repository with at least one stargazer.',
    "Ce repo n'a pas encore de stargazer. Choisissez un repo avec au moins un stargazer.",
  ),
  compare_repo_already_exists: e(
    409,
    'This compared repository is already listed for this project.',
    'Ce repo comparé est déjà listé pour ce projet.',
  ),
  mcp_server_name_taken: e(
    409,
    'Another project already uses this MCP server name.',
    'Un autre projet utilise déjà ce nom de serveur MCP.',
  ),
  root_member_protected: e(
    409,
    'The root member (ROOT_EMAIL) cannot be removed or demoted.',
    'Le membre racine (ROOT_EMAIL) ne peut être ni retiré ni rétrogradé.',
  ),
  rate_limited: e(429, 'Too many requests. Try again later.', 'Trop de demandes. Réessayez plus tard.'),
  demo_read_only: e(
    403,
    'This is a read-only demo: actions are disabled.',
    'Démo en lecture seule : les actions sont désactivées.',
  ),
  demo_preparing: e(
    503,
    'The demo is being prepared. Try again in a few minutes.',
    'La démo se prépare. Réessayez dans quelques minutes.',
  ),
  entitlement_check_unavailable: e(
    503,
    'Verification is unavailable right now: the service is not responding. Try again in a moment.',
    'Vérification impossible pour le moment : le service ne répond pas. Réessayez dans un instant.',
  ),
  instructions_outdated: e(
    409,
    'The instructions have changed. Call get_instructions again.',
    'Les instructions ont changé. Rappelez get_instructions.',
  ),
  contract_changed: e(
    409,
    'The GitAudience agent contract has changed. Download the new sub-agent files and restart.',
    "Le contrat de l'agent GitAudience a changé. Téléchargez les nouveaux fichiers des sous-agents et relancez.",
  ),
  capability_invalid: e(
    403,
    'This sub-agent is not allowed to act on this lock.',
    "Ce sous-agent n'est pas autorisé à agir sur ce verrou.",
  ),
  dossier_missing: e(
    409,
    'No crawl dossier was saved for this lock. Check the MCP server name in the sub-agent files.',
    "Aucun dossier n'a été déposé pour ce verrou. Vérifiez le nom du serveur MCP dans les fichiers des sous-agents.",
  ),
  dossier_already_saved: e(
    409,
    'A different dossier was already saved for this lock.',
    'Un autre dossier a déjà été déposé pour ce verrou.',
  ),
  profile_without_facts: e(
    409,
    'A target profile would have no fact left. Edit or archive it first.',
    "Un profil visé n'aurait plus aucun fait. Modifiez-le ou archivez-le d'abord.",
  ),
  profile_focus_outdated: e(
    409,
    'This target profile uses a fact that no longer exists. Edit it before reactivating it.',
    "Ce profil visé utilise un fait qui n'existe plus. Modifiez-le avant de le réactiver.",
  ),
};

describe('error catalog', () => {
  it('T01.5 every code has an HTTP status and a non-empty message in all 6 locales', () => {
    expect(errorCodes.length).toBeGreaterThan(0);
    for (const code of errorCodes) {
      const entry = errorCatalog[code];
      expect(Number.isInteger(entry.status), code).toBe(true);
      expect(entry.status, code).toBeGreaterThanOrEqual(400);
      expect(entry.status, code).toBeLessThan(600);
      for (const locale of memberLocales) {
        expect(entry.message[locale].trim(), `${code}.${locale}`).not.toBe('');
      }
    }
  });

  it('T01.5 the catalog is exactly the table of the model §4.9, statuses and en/fr reference messages included', () => {
    const projected = Object.fromEntries(
      errorCodes.map((code) => [
        code,
        {
          status: errorCatalog[code].status,
          message: { en: errorCatalog[code].message.en, fr: errorCatalog[code].message.fr },
        },
      ]),
    );
    expect(projected).toEqual(modelTable);
  });

  it('DomainError carries its code, status and English message', () => {
    const error = new DomainError('sync_running');
    expect(error).toBeInstanceOf(Error);
    expect(isDomainError(error)).toBe(true);
    expect(error.code).toBe('sync_running');
    expect(error.status).toBe(409);
    expect(error.message).toBe('A sync of this repository is already running.');
    expect(isDomainError(new Error('x'))).toBe(false);
  });
});
