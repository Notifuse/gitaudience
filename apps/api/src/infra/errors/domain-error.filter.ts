import { DomainError, toErrorBody } from '@gitaudience/shared';
import { type ArgumentsHost, Catch, type ExceptionFilter } from '@nestjs/common';
import type { Response } from 'express';

/** Translates a DomainError into its HTTP status and `{ code, message }` (model §4.9). */
@Catch(DomainError)
export class DomainErrorFilter implements ExceptionFilter<DomainError> {
  catch(error: DomainError, host: ArgumentsHost): void {
    const response = host.switchToHttp().getResponse<Response>();
    response.status(error.status).json(toErrorBody(error));
  }
}
