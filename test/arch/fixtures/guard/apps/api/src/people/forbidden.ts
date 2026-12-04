// T01.8: a module of the api with a decorator and generics that imports a write.ts outside the ownership table.
import type { Row } from '../../../../packages/db/src/github/write.js';
import { githubWrite } from '../../../../packages/db/src/github/write.js';

function Injectable(): ClassDecorator {
  return () => undefined;
}

@Injectable()
export class PeopleService {
  constructor(private readonly limit: number) {}

  run<T extends Row>(row: T): T {
    return githubWrite(row, this.limit);
  }
}
