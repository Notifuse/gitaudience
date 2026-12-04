import { DownOutlined } from '@ant-design/icons';
import { Trans } from '@lingui/react/macro';
import { Button, Dropdown } from 'antd';

/**
 * « Download files ▾ » (maquette « Sous-agents »): one menu with a download link per generated file of the MCP
 * client (2 sub-agent files, plus `SKILL.md` for Codex and Antigravity), beside « Copy install command ».
 */
export function AgentFilesMenu({
  files,
  disabled = false,
}: {
  files: readonly { name: string; url: string | undefined }[];
  disabled?: boolean;
}) {
  const links = files.flatMap((file) => (file.url === undefined ? [] : [{ name: file.name, url: file.url }]));
  const off = disabled || links.length === 0;
  return (
    <Dropdown
      trigger={['click']}
      disabled={off}
      menu={{
        items: links.map((file) => ({
          key: file.name,
          label: (
            <a href={file.url} download={file.name} className="font-mono no-underline hover:no-underline">
              {file.name}
            </a>
          ),
        })),
      }}
    >
      <Button disabled={off}>
        <Trans>Download files</Trans>
        <DownOutlined aria-hidden="true" />
      </Button>
    </Dropdown>
  );
}
