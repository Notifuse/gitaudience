import { Trans } from '@lingui/react/macro';
import { CodeBlock } from './CodeBlock.js';

/**
 * The copyable prompt block of the console: dark code block (`CodeBlock`) headed by « Prompt to paste into
 * <client> » and « Copy prompt », without `$`. Shared by step 5 « Start the enrichment » of Settings › MCP agent,
 * the read-only token prompt, step 7 « Calibration » of onboarding (fiche 21) and the card « Launch the agent » of
 * the Enrichment screen (fiche 14).
 */
export function LaunchPromptBlock({ prompt, clientLabel }: { prompt: string; clientLabel: string }) {
  return (
    <CodeBlock
      code={prompt}
      testId="mcp-launch-prompt"
      label={<Trans>Prompt to paste into {clientLabel}</Trans>}
      copyLabel={<Trans>Copy prompt</Trans>}
    />
  );
}
