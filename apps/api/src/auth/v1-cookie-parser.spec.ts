import { describe, expect, it } from 'vitest';
import { cookieValue } from './v1-cookie-parser';

describe('cookieValue', () => {
  it('returns decoded values without throwing on malformed client encoding', () => {
    expect(cookieValue('wm_session=hello%20world', 'wm_session')).toBe('hello world');
    expect(() => cookieValue('wm_session=%ZZ', 'wm_session')).not.toThrow();
    expect(cookieValue('wm_session=%ZZ', 'wm_session')).toBeUndefined();
  });
});
