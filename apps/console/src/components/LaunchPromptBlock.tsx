import { AGENT_CLIENT_CATALOG, type AgentClient } from '@gitaudience/shared';
import { Trans } from '@lingui/react/macro';
import { CodeBlock } from './CodeBlock.js';
import { muted, small } from './ui.js';

export function AntigravityEffortHint() {
  return (
    <span className={`${small} ${muted}`}>
      <Trans>
        Start Antigravity with <code className="font-mono">agy --effort medium</code> to use medium reasoning for the
        session.
      </Trans>
    </span>
  );
}

/**
 * The copyable prompt block of the console: dark code block (`CodeBlock`) headed by « Prompt to paste into
 * <client> » and « Copy prompt », without `$`. Shared by step 5 « Start the enrichment » of Settings › MCP agent,
 * the read-only token prompt, step 7 « Calibration » of onboarding (fiche 21) and the card « Launch the agent » of
 * the Enrichment screen (fiche 14).
 */
export function LaunchPromptBlock({
  prompt,
  client,
  readOnly = false,
}: {
  prompt: string;
  client: AgentClient;
  readOnly?: boolean;
}) {
  const clientLabel = AGENT_CLIENT_CATALOG[client].label;
  return (
    <>
      {client === 'agy' && !readOnly ? <AntigravityEffortHint /> : null}
      <CodeBlock
        code={prompt}
        testId="mcp-launch-prompt"
        label={<Trans>Prompt to paste into {clientLabel}</Trans>}
        copyLabel={<Trans>Copy prompt</Trans>}
      />
    </>
  );
}
