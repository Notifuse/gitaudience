import { RecordingMailer, startTestApi } from '@test/support/api.js';
import { createTestDatabase } from '@test/support/postgres/database.js';
import { describe, expect, it } from 'vitest';

// Alone in its file: Nest's logger is static, and the logs read here must be those of this api.
describe('emails of the login (fiche 10, model §5)', () => {
  it('sends the email after the response, twice at most, and logs neither the address nor the error text', async () => {
    const db = await createTestDatabase();
    const mailer = new RecordingMailer();
    mailer.failures = 2;
    const lines: string[] = [];
    const api = await startTestApi(db, {
      mailer,
      env: { LOG_LEVEL: 'info' },
      logDestination: { write: (line: string) => void lines.push(line) },
    });
    try {
      const email = 'retry@example.test';
      await db.pool('migrate').query(`INSERT INTO members (email, role) VALUES ($1, 'member')`, [email]);
      expect((await api.request('POST', '/api/auth/code', { body: { email } })).status).toBe(202);
      await api.mailsSent();
      expect(mailer.attempts).toBe(2);
      expect(mailer.sent).toEqual([]);
      const logs = lines.join('');
      expect(logs.match(/email not sent/g)).toHaveLength(2);
      expect(logs).not.toContain(email);
      expect(logs).not.toContain('mailbox unavailable');
    } finally {
      await api.close();
      await db.drop();
    }
  });
});
