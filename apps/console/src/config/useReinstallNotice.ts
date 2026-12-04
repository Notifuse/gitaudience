import type { AgentClient, ConfigVersionView } from '@gitaudience/shared';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { configVersionQuery } from '../projects/queries.js';
import { dismissReinstall, reinstallDismissed, subagentsNotices } from './reinstall.js';

/**
 * Whether the published version changed a model or an effort of the sub-agents against the version before it
 * (read with `GET …/config/versions/:version`), and « Done » not clicked yet for that version in this browser.
 */
export function useReinstallNotice(
  slug: string,
  published: ConfigVersionView | null,
  client: AgentClient,
): { show: boolean; version: number; done: () => void } {
  const version = published?.version ?? 0;
  const previousVersion = version > 1 ? version - 1 : null;
  const previous = useQuery({ ...configVersionQuery(slug, previousVersion ?? 0), enabled: previousVersion !== null });
  const [dismissed, setDismissed] = useState(() => reinstallDismissed(slug, version));
  useEffect(() => setDismissed(reinstallDismissed(slug, version)), [slug, version]);
  const { reinstall } = subagentsNotices({
    published: published === null ? null : { version, subagents: published.config.subagents },
    previous: previousVersion === null ? null : (previous.data?.config.subagents ?? null),
    edited: null,
    dismissed,
    client,
  });
  return {
    show: reinstall,
    version,
    done: () => {
      dismissReinstall(slug, version);
      setDismissed(true);
    },
  };
}
