import { Popover } from 'antd';

export interface CompetingRepoDotItem {
  id: number;
  name: string;
  color: string;
}

/**
 * Colored bullets for the “Competing repos” table column (Stargazers, Overlap drawer,
 * ProfilePage shortlist, Companies), opening a Popover that lists every matching repository
 * alongside its matching colored bullet.
 */
export function CompetingRepoDots({ items }: { items: readonly CompetingRepoDotItem[] }) {
  if (items.length === 0) return null;
  return (
    <Popover
      trigger={['hover', 'focus']}
      placement="bottom"
      content={
        <ul className="m-0 flex list-none flex-col gap-1.5 p-0 text-caption text-base-content">
          {items.map((item) => (
            <li key={item.id} className="flex items-center gap-2 whitespace-nowrap">
              <span
                aria-hidden="true"
                className="inline-block h-2 w-2 shrink-0 rounded-full"
                style={{ background: item.color }}
              />
              <span>{item.name}</span>
            </li>
          ))}
        </ul>
      }
    >
      <span
        role="img"
        aria-label={items.map((item) => item.name).join(', ')}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard trigger for the competing repositories Popover
        tabIndex={0}
        className="inline-flex cursor-help items-center gap-1 rounded-xs py-0.5 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-text"
      >
        {items.map((item) => (
          <span
            key={item.id}
            aria-hidden="true"
            className="inline-block h-2 w-2 shrink-0 rounded-full"
            style={{ background: item.color }}
          />
        ))}
      </span>
    </Popover>
  );
}
