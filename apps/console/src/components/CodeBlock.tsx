import { CheckOutlined, CopyOutlined } from '@ant-design/icons';
import { Trans } from '@lingui/react/macro';
import { Fragment, type ReactNode, useState } from 'react';

/** Dark block: `base-content` background, no border, corners of a box (« terminal sombre »). */
const shell = 'overflow-hidden rounded-box bg-code-bg';
const header = 'flex items-center justify-between gap-2 border-0 border-b border-solid border-code-rule px-3 py-2';
const headerLabel = 'min-w-0 truncate text-caption text-code-muted';
const copyButton =
  'inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-field border border-solid border-code-edge bg-transparent px-2.5 font-[inherit] text-caption text-code-ink transition-colors hover:border-code-muted disabled:cursor-not-allowed disabled:opacity-50 disabled:hover:border-code-edge';
const pre =
  'm-0 overflow-x-auto whitespace-pre-wrap px-4 py-3.5 font-mono text-caption leading-[1.6] text-code-ink [overflow-wrap:anywhere]';
/** The `$` of a command: a pseudo-element, so it is neither selectable nor in the text copied or read by tests. */
export const shellPromptMark = "before:content-['$_'] before:select-none before:text-accent";

/**
 * Lines of a shell script that start a command (and get a `$`): not a line continued by a trailing `\`,
 * not a line inside a heredoc (`<<'EOF'` … `EOF`), not a blank line.
 */
export function shellCommandStarts(code: string): boolean[] {
  let continued = false;
  let heredoc: string | null = null;
  return code.split('\n').map((line) => {
    if (heredoc !== null) {
      if (line.trim() === heredoc) heredoc = null;
      return false;
    }
    const start = !continued && line.trim() !== '';
    const opening = /<<-?\s*(['"]?)([A-Za-z_][A-Za-z0-9_]*)\1/.exec(line);
    if (opening?.[2] !== undefined) heredoc = opening[2];
    continued = line.endsWith('\\');
    return start;
  });
}

export interface CodeBlockProps {
  /** The text shown, and copied as is (never the `$` marks). */
  code: string;
  /** What is copied, in the header on the left (« Terminal », « Prompt to paste into Claude Code », « Markdown »…). */
  label?: ReactNode;
  /** Text of the copy button (« Copy command »…); without it, the block has no header. */
  copyLabel?: ReactNode;
  copiedLabel?: ReactNode;
  copyDisabled?: boolean;
  /** Terminal commands: an `accent` `$` before each command. */
  shell?: boolean;
  testId?: string;
  className?: string;
  /** Extra classes of the `<pre>` (maximum height of a long block). */
  preClassName?: string;
}

/**
 * Command and prompt blocks of the console (« terminal sombre », piste A): dark box, header with the label of what
 * is copied and the copy button, light monospace text; a block that is not copied here has no header.
 */
export function CodeBlock({
  code,
  label,
  copyLabel,
  copiedLabel,
  copyDisabled = false,
  shell: isShell = false,
  testId,
  className = '',
  preClassName = '',
}: CodeBlockProps) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard
      .writeText(code)
      .then(() => {
        setCopied(true);
        setTimeout(() => setCopied(false), 2_000);
      })
      .catch(() => setCopied(false));
  };

  let body: ReactNode = code;
  if (isShell) {
    const starts = shellCommandStarts(code);
    // The line break stays outside the line, so that the `$` opens the line and does not close the previous one.
    body = code.split('\n').map((line, index) => (
      // biome-ignore lint/suspicious/noArrayIndexKey: the lines of a fixed text, never reordered
      <Fragment key={index}>
        {index === 0 ? null : '\n'}
        <span className={starts[index] === true ? shellPromptMark : undefined}>{line}</span>
      </Fragment>
    ));
  }

  return (
    <div data-code-block="" className={`${shell} ${className}`.trim()}>
      {copyLabel === undefined ? null : (
        <div className={header}>
          <span className={headerLabel}>{label}</span>
          <button type="button" className={copyButton} disabled={copyDisabled} onClick={copy}>
            {copied ? <CheckOutlined aria-hidden="true" /> : <CopyOutlined aria-hidden="true" />}
            {copied ? (copiedLabel ?? <Trans>Copied</Trans>) : copyLabel}
          </button>
        </div>
      )}
      <pre data-testid={testId} className={`${pre} ${preClassName}`.trim()}>
        {body}
      </pre>
    </div>
  );
}
