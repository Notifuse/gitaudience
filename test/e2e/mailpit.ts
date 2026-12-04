/** The API of Mailpit, the SMTP of the e2e stack (stack.md). */

const MAILPIT_URL = process.env.E2E_MAILPIT_URL ?? 'http://localhost:57381';

interface Summary {
  ID: string;
  To: { Address: string }[];
}

async function summaries(): Promise<Summary[]> {
  const response = await fetch(`${MAILPIT_URL}/api/v1/messages?limit=200`);
  if (!response.ok) throw new Error(`Mailpit answered ${response.status}`);
  const body = (await response.json()) as { messages: Summary[] }; // the shape of the Mailpit API
  return body.messages;
}

export const mailpit = {
  async count(): Promise<number> {
    return (await summaries()).length;
  },
  async addressees(): Promise<string[]> {
    return (await summaries()).flatMap((message) => message.To.map((to) => to.Address.toLowerCase()));
  },
};

/** Waits for a new email to an address (beyond `after` messages in the box) and returns its text. */
export async function latestMessageTo(address: string, after: number, timeoutMs = 15_000): Promise<{ text: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const messages = await summaries();
    if (messages.length > after) {
      // Mailpit lists the newest first.
      const found = messages.find((message) => message.To.some((to) => to.Address.toLowerCase() === address));
      if (found !== undefined) {
        const response = await fetch(`${MAILPIT_URL}/api/v1/message/${found.ID}`);
        const body = (await response.json()) as { Text: string }; // the shape of the Mailpit API
        return { text: body.Text };
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`no email to ${address} within ${timeoutMs} ms`);
}
