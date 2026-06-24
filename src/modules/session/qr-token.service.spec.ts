import { UnauthorizedException } from '@nestjs/common';
import { QrTokenService } from './qr-token.service';

describe('QrTokenService', () => {
  const SID = 'sess-123';

  beforeAll(() => {
    process.env.QR_TOKEN_SECRET = 'unit-test-secret';
  });

  afterAll(() => {
    delete process.env.QR_TOKEN_SECRET;
    delete process.env.QR_TOKEN_TTL_MS;
  });

  // Build a fresh service; the secret/ttl are read from env in the constructor.
  function make(ttlMs?: string): QrTokenService {
    if (ttlMs === undefined) delete process.env.QR_TOKEN_TTL_MS;
    else process.env.QR_TOKEN_TTL_MS = ttlMs;
    return new QrTokenService();
  }

  it('issues a token that verifies for the same session', () => {
    const svc = make();
    const { token, expiresAt } = svc.issue(SID);
    expect(token).toMatch(/^\d+\.[a-f0-9]{64}$/);
    expect(expiresAt.getTime()).toBeGreaterThan(Date.now());
    expect(() => svc.verify(SID, token)).not.toThrow();
  });

  it('rejects a missing token', () => {
    expect(() => make().verify(SID, undefined)).toThrow(UnauthorizedException);
  });

  it('rejects a malformed token', () => {
    expect(() => make().verify(SID, 'not-a-token')).toThrow(UnauthorizedException);
  });

  it('rejects a token issued for a different session', () => {
    const svc = make();
    const { token } = svc.issue(SID);
    expect(() => svc.verify('other-session', token)).toThrow(UnauthorizedException);
  });

  it('rejects a tampered signature', () => {
    const svc = make();
    const { token } = svc.issue(SID);
    const tampered = token.slice(0, -1) + (token.endsWith('a') ? 'b' : 'a');
    expect(() => svc.verify(SID, tampered)).toThrow(UnauthorizedException);
  });

  it('rejects an expired token', () => {
    const svc = make('-1000'); // ttl in the past → token is already expired
    const { token } = svc.issue(SID);
    expect(() => svc.verify(SID, token)).toThrow('expired');
  });
});
