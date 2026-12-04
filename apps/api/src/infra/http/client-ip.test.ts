import { describe, expect, it } from 'vitest';
import { clientIp } from './client-ip.js';

describe('client address for the limits by IP (P29)', () => {
  it('ignores X-Forwarded-For without a trusted proxy', () => {
    expect(clientIp('10.0.0.5', '203.0.113.9', 0)).toBe('10.0.0.5');
  });

  it('reads the last hop of X-Forwarded-For with TRUST_PROXY = 1', () => {
    expect(clientIp('10.0.0.5', '198.51.100.1, 203.0.113.9', 1)).toBe('203.0.113.9');
    expect(clientIp('10.0.0.5', ['198.51.100.1', '203.0.113.9'], 1)).toBe('203.0.113.9');
  });

  it('walks n hops from the right with TRUST_PROXY = n, never past the first', () => {
    expect(clientIp('10.0.0.5', '198.51.100.1, 203.0.113.9', 2)).toBe('198.51.100.1');
    expect(clientIp('10.0.0.5', '198.51.100.1', 5)).toBe('198.51.100.1');
  });

  it('uses the connection without the header, and reads an IPv4-mapped address as IPv4', () => {
    expect(clientIp('::ffff:127.0.0.1', undefined, 1)).toBe('127.0.0.1');
    expect(clientIp(undefined, undefined, 0)).toBe('unknown');
  });
});
