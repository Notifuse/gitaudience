import { searchPeopleInputSchema, searchPeopleOutputSchema } from '@gitaudience/shared';
import { Inject, Injectable } from '@nestjs/common';
import type { McpTool, McpToolProvider } from '../infra/mcp/mcp-tool.js';
import { PeopleService } from './people.service.js';

/**
 * The tool of PeopleModule on /mcp (scope `read`, fiche 19, #96, #106,
 * #107): `search_people`. Its answer is parsed by the schema the service
 * builds against the published configuration (no email field, no
 * `company` fact, no label, note, orgs or dossier), then by the closed
 * output schema, then by the email filter of the MCP adapter (#69).
 */
@Injectable()
export class PeopleTools implements McpToolProvider {
  constructor(@Inject(PeopleService) private readonly people: PeopleService) {}

  tools(): McpTool[] {
    const search: McpTool<typeof searchPeopleInputSchema, typeof searchPeopleOutputSchema> = {
      name: 'search_people',
      description:
        'Searches the stargazers of the audience (suspects, gone accounts and people outside the audience excluded), newest first star first, by pages of `limit` (1 to 50, 20 by default) with `cursor` (the next_cursor of the previous page). `query` searches the login, the name, the bio and the company, never an email. `filter`: `facts` (person facts of the configuration: values, unknown, not_searched), `profiles` (target profile id → minimal level high, medium or low), `country` (ISO-2 or unknown), `recent_alternative_star`. Each person gives its public profile, its employer, the state of each person fact and its scores by target profile; never an email, a company fact, a label, a note or a dossier.',
      scope: 'read',
      inputSchema: searchPeopleInputSchema,
      outputSchema: searchPeopleOutputSchema,
      handler: (input, caller) => this.people.searchPeople(caller, input),
    };
    return [search];
  }
}
