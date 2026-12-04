import { Module } from '@nestjs/common';
import { ProjectsCoreModule } from '../projects/projects-core.module.js';
import { PeopleController } from './people.controller.js';
import { PeopleService } from './people.service.js';
import { PeopleTools } from './people.tools.js';
import { PersonController } from './person.controller.js';
import { PersonService } from './person.service.js';

/**
 * PeopleModule (fiche 01, fiche 19), api part: the list of the stargazers,
 * the labels, the saved filters, the actions in bulk and the tool
 * `search_people` (`PeopleTools`, given to McpModule). Writes through
 * `people`, `lifecycle` and `runs` only (model §2.6). Its job part
 * (`people.bulk`) is `PeopleJobsModule`, in the worker. The fiche of a
 * person (fiche 20): `PersonController`, after `PeopleController` so that
 * `/api/people/labels` and `/api/people/bulk/…` are matched first.
 */
@Module({
  imports: [ProjectsCoreModule],
  controllers: [PeopleController, PersonController],
  providers: [PeopleService, PersonService, PeopleTools],
  exports: [PeopleService, PeopleTools],
})
export class PeopleModule {}
