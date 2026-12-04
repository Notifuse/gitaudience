import {
  type JobSink,
  jobDataSchemas,
  type QueueName,
  type QueueSendDefaults,
  queueSendOptions,
} from '@gitaudience/shared';

export interface RecordedJob {
  name: QueueName;
  data: unknown;
  options: QueueSendDefaults;
}

/**
 * The recording sender of the generator (fiche 23): the jobs the write
 * functions send go here, never into pg-boss. The generator runs their
 * effect itself (steps 5 and 9); the list serves the tests (T23.6). Data is
 * validated by the schema of the queue, as the UnitOfWork does.
 */
export class RecordingJobSink implements JobSink {
  readonly sent: RecordedJob[] = [];

  async send<Q extends QueueName>(name: Q, data: unknown): Promise<string> {
    const parsed: unknown = jobDataSchemas[name].parse(data);
    this.sent.push({ name, data: parsed, options: queueSendOptions(name, parsed) });
    return `recorded-${this.sent.length}`;
  }
}
