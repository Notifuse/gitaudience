import type { ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';

vi.mock('@lingui/react/macro', () => ({
  Trans: ({ children }: { children?: ReactNode }) => children,
}));

import { CodeBlock, shellCommandStarts, shellPromptMark } from './CodeBlock.js';

/** The lines of the `<pre>`, each with the `$` mark or not. */
function lines(html: string): { text: string; marked: boolean }[] {
  const pre = /<pre[^>]*>([\s\S]*)<\/pre>/.exec(html)?.[1] ?? '';
  return [...pre.matchAll(/<span(?: class="([^"]*)")?>([^<]*)<\/span>/g)].map((match) => ({
    text: match[2] ?? '',
    // React escapes the quotes of the class attribute.
    marked: match[1]?.replaceAll('&#x27;', "'") === shellPromptMark,
  }));
}

describe('CodeBlock (dark command and prompt blocks, « terminal sombre »)', () => {
  it('marks only the lines that start a command: not a continued line, not a heredoc body, not a blank line', () => {
    expect(
      shellCommandStarts('claude mcp add -s user x https://a.example/mcp \\\n  --header "Authorization: Bearer t"'),
    ).toEqual([true, false]);
    expect(shellCommandStarts('export T="x"\ncodex mcp add x --url u --bearer-token-env-var T')).toEqual([true, true]);
    expect(
      shellCommandStarts(
        [
          'mkdir -p ~/.claude/agents',
          '',
          "cat <<'GITAUDIENCE_EOF' > ~/.claude/agents/a.md",
          '---',
          'name: a',
          'GITAUDIENCE_EOF',
          '',
          'cat <<GITAUDIENCE_EOF > ~/.claude/agents/b.md',
          'body \\',
          'still body',
          'GITAUDIENCE_EOF',
        ].join('\n'),
      ),
    ).toEqual([true, false, true, false, false, false, false, true, false, false, false]);
  });

  it('heads a copyable block with its label and a light copy button (icon hidden from the accessible name), on code-bg without border', () => {
    const html = renderToStaticMarkup(
      <CodeBlock
        code="Enrich my stargazers."
        testId="p"
        label="Prompt to paste into Claude Code"
        copyLabel="Copy prompt"
      />,
    );
    const outer = /<div data-code-block="" class="([^"]*)">/.exec(html)?.[1]?.split(' ') ?? [];
    expect(outer).toEqual(expect.arrayContaining(['rounded-box', 'bg-code-bg', 'overflow-hidden']));
    expect(outer.some((name) => name.startsWith('border'))).toBe(false);
    const header = /<div data-code-block="[^"]*" class="[^"]*"><div class="([^"]*)">/.exec(html)?.[1]?.split(' ') ?? [];
    expect(header).toEqual(expect.arrayContaining(['border-b', 'border-code-rule']));
    expect(html).toMatch(/<span class="[^"]*text-code-muted[^"]*">Prompt to paste into Claude Code<\/span>/);
    const button = /<button type="button" class="([^"]*)">([\s\S]*?)<\/button>/.exec(html);
    expect(button?.[1]?.split(' ')).toEqual(
      expect.arrayContaining(['border-code-edge', 'text-code-ink', 'bg-transparent', 'rounded-field']),
    );
    expect(button?.[2]).toMatch(/^<span role="img"[^>]* aria-hidden="true"[\s\S]*<\/span>Copy prompt$/);
    // A prompt keeps its text as is, without `$`.
    expect(html).toContain('<pre data-testid="p" class="');
    expect(html).toContain('>Enrich my stargazers.</pre>');
    expect(html).not.toContain('before:');
    expect(/<pre[^>]*class="([^"]*)"/.exec(html)?.[1]?.split(' ')).toEqual(
      expect.arrayContaining(['font-mono', 'text-code-ink', 'whitespace-pre-wrap']),
    );
  });

  it('puts an accent `$` pseudo-element before each terminal command, outside the text (never copied), the line breaks kept', () => {
    const code = 'claude mcp add -s user x https://a.example/mcp \\\n  --header "Authorization: Bearer t"';
    const html = renderToStaticMarkup(<CodeBlock code={code} shell label="Terminal" copyLabel="Copy command" />);
    expect(shellPromptMark).toBe("before:content-['$_'] before:select-none before:text-accent");
    expect(lines(html)).toEqual([
      { text: 'claude mcp add -s user x https://a.example/mcp \\', marked: true },
      { text: '  --header &quot;Authorization: Bearer t&quot;', marked: false },
    ]);
    // The line break sits between the lines, so the `$` opens its own line.
    expect(html).toContain('\\</span>\n<span>  --header');
    expect(html).not.toContain('$ ');
  });

  it('draws a block that is not copied here (versions drawer, inspected install command) dark without header', () => {
    const html = renderToStaticMarkup(<CodeBlock code="Score by role." preClassName="max-h-[260px] overflow-y-auto" />);
    expect(html).toContain('bg-code-bg');
    expect(html).not.toContain('<button');
    expect(html).not.toContain('border-code-rule');
    expect(/<pre[^>]*class="([^"]*)"/.exec(html)?.[1]?.split(' ')).toEqual(
      expect.arrayContaining(['max-h-[260px]', 'overflow-y-auto']),
    );
  });

  it('keeps the copy button disabled when asked (invalid MCP server name, no goal chosen)', () => {
    const html = renderToStaticMarkup(<CodeBlock code="x" label="Terminal" copyLabel="Copy command" copyDisabled />);
    expect(html).toMatch(/<button type="button" class="[^"]*" disabled="">/);
  });
});
