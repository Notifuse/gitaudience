import net from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loginCodeEmail } from '../../auth/emails.js';
import { smtpMailer } from './mail.module.js';

/** Minimal local SMTP sink that accepts one DATA payload per connection and records the raw RFC 5322 wire bytes. */
function startSmtpSink(): Promise<{ port: number; received: string[]; close: () => Promise<void> }> {
  const received: string[] = [];
  const server = net.createServer((socket) => {
    let buffer = '';
    let inData = false;
    let dataBuffer = '';

    socket.write('220 localhost ESMTP test\r\n');
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (true) {
        if (inData) {
          const endIdx = buffer.indexOf('\r\n.\r\n');
          if (endIdx === -1) {
            dataBuffer += buffer;
            buffer = '';
            return;
          }
          dataBuffer += buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + 5);
          inData = false;
          received.push(dataBuffer);
          dataBuffer = '';
          socket.write('250 2.0.0 OK\r\n');
          continue;
        }
        const lineEnd = buffer.indexOf('\r\n');
        if (lineEnd === -1) return;
        const line = buffer.slice(0, lineEnd);
        buffer = buffer.slice(lineEnd + 2);
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-localhost\r\n250 OK\r\n');
        } else if (upper.startsWith('MAIL FROM') || upper.startsWith('RCPT TO') || upper.startsWith('RSET')) {
          socket.write('250 OK\r\n');
        } else if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 Bye\r\n');
          socket.end();
        } else {
          socket.write('250 OK\r\n');
        }
      }
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      if (address === null || typeof address === 'string') {
        reject(new Error('unexpected server address'));
        return;
      }
      resolve({
        port: address.port,
        received,
        close: () => new Promise<void>((res, rej) => server.close((err) => (err ? rej(err) : res()))),
      });
    });
  });
}

describe('smtpMailer multipart delivery', () => {
  let sink: Awaited<ReturnType<typeof startSmtpSink>>;

  beforeAll(async () => {
    sink = await startSmtpSink();
  });

  afterAll(async () => {
    await sink.close();
  });

  it('sends a multipart/alternative MIME message with both text/plain and text/html parts', async () => {
    const mailer = smtpMailer({
      SMTP_HOST: '127.0.0.1',
      SMTP_PORT: sink.port,
      SMTP_USERNAME: undefined,
      SMTP_PASSWORD: undefined,
      SMTP_FROM_EMAIL: 'noreply@example.test',
      SMTP_FROM_NAME: 'GitAudience',
      SMTP_USE_TLS: false,
    });

    const message = loginCodeEmail('alice@example.test', '123456', 'en');
    await mailer.send(message);

    expect(sink.received).toHaveLength(1);
    const raw = sink.received[0] ?? '';
    expect(raw).toMatch(/Content-Type:\s*multipart\/alternative;/i);
    expect(raw).toMatch(/Content-Type:\s*text\/plain;\s*charset=utf-8/i);
    expect(raw).toMatch(/Content-Type:\s*text\/html;\s*charset=utf-8/i);
    expect(raw).toContain('Your GitAudience login code: 123456');
    expect(raw).toContain('<!doctype html>');
  });
});
