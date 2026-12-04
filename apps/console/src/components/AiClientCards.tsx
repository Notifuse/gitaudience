import { AGENT_CLIENT_CATALOG, type AgentClient, agentClients } from '@gitaudience/shared';
import { Trans, useLingui } from '@lingui/react/macro';
import { boxBorder, choiceCard, choiceCardSelected, errorText, h2, muted, mutedSoft, small } from './ui.js';

const box = `flex flex-col gap-2.5 rounded-box ${boxBorder} bg-base-100 px-4 py-3.5`;

export interface AiClientCardsProps {
  value: AgentClient;
  disabled?: boolean;
  error?: string | null;
  onSelect: (client: AgentClient) => void;
}

/**
 * Bloc 1 de l'étape 2 (`1. Which AI tool do you use?`, fiche 21, #125, spec §4.5) :
 * trois cartes à choix (`base-200` au repos, `primary-soft` choisie, bordure 0,5 px `btn-border`,
 * bouton radio natif visible).
 */
export function AiClientCards({ value, disabled = false, error = null, onSelect }: AiClientCardsProps) {
  const { t } = useLingui();

  const descriptions: Record<AgentClient, string> = {
    claude: t`Isolated sub-agents with strict tool permissions.`,
    codex: t`Custom sub-agents and project skill, without strict tool isolation.`,
    agy: t`Custom sub-agents and project skill, without strict tool isolation.`,
  };

  return (
    <section className={`${box} gap-4`} data-testid="ai-client-step2">
      <div className="flex flex-col gap-0.5">
        <h2 className={h2}>
          <Trans>1. Which AI tool do you use?</Trans>
        </h2>
        <span className={`${small} ${muted}`}>
          <Trans>
            Sets the default sub-agent models and setup instructions for this project. You can change it later.
          </Trans>
        </span>
      </div>
      <fieldset
        aria-label={t`AI tool`}
        disabled={disabled}
        className="m-0 grid grid-cols-1 gap-2 border-0 p-0 sm:grid-cols-3"
      >
        {agentClients.map((clientId) => {
          const spec = AGENT_CLIENT_CATALOG[clientId];
          const selected = value === clientId;
          return (
            <label
              key={clientId}
              className={`flex cursor-pointer items-start gap-2.5 p-3 text-left transition-colors has-[:disabled]:cursor-wait has-[:disabled]:opacity-75 has-[:focus-visible]:outline-2 has-[:focus-visible]:outline-primary-text ${
                selected ? choiceCardSelected : choiceCard
              }`}
            >
              <input
                type="radio"
                name="project-agent-client"
                value={clientId}
                checked={selected}
                onChange={() => {
                  if (!selected) onSelect(clientId);
                }}
                className="m-0 mt-1 shrink-0"
              />
              <span className="flex min-w-0 flex-col gap-0.5">
                <span className={`font-semibold ${selected ? 'text-primary-text' : 'text-base-content'}`}>
                  {spec.label}
                </span>
                <span className={`${small} ${selected ? mutedSoft : muted}`}>{descriptions[clientId]}</span>
              </span>
            </label>
          );
        })}
      </fieldset>
      {error !== null ? (
        <span role="alert" className={errorText}>
          {error}
        </span>
      ) : null}
    </section>
  );
}
