// T01.8: a page of the console in TSX (types, generics, enum, satisfies, JSX) that imports packages/db.
import { db } from '../../../packages/db/src/index.js';

enum Mode {
  Read = 'read',
}

interface PageProps<T extends object> {
  value: T;
  title: string;
}

export function Page<T extends object>({ value, title }: PageProps<T>) {
  const sizes = { small: 1 } satisfies Record<string, number>;
  return (
    <section data-mode={Mode.Read} data-size={sizes.small}>
      {title}
      {String(value)}
      {String(db)}
    </section>
  );
}
