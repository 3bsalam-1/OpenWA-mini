import { Injectable, UnauthorizedException } from '@nestjs/common';
import { createHmac, randomBytes, timingSafeEqual } from 'crypto';

/**
 * Issues and verifies short-lived, signed tokens that gate browser access to the
 * QR endpoints. The QR is a session-pairing credential, so the `/qr/scan` and
 * `/qr/image` routes are reachable without an API key (browsers can't send the
 * `X-API-Key` header) but require a valid token bound to the session id.
 *
 * Token format: `<expiryMs>.<hmacSHA256(sessionId.expiryMs)>`.
 */
@Injectable()
export class QrTokenService {
  private readonly secret: string;
  private readonly ttlMs: number;

  constructor() {
    // Prefer an explicit secret; fall back to the API key, then a per-process
    // random secret (fine for a single container — tokens are short-lived and
    // re-minted on demand via /qr/link).
    this.secret = process.env.QR_TOKEN_SECRET?.trim() || process.env.API_KEY?.trim() || randomBytes(32).toString('hex');
    this.ttlMs = parseInt(process.env.QR_TOKEN_TTL_MS || '600000', 10); // 10 minutes
  }

  /** Mint a token bound to a session id. */
  issue(sessionId: string): { token: string; expiresAt: Date } {
    const exp = Date.now() + this.ttlMs;
    return { token: `${exp}.${this.sign(sessionId, exp)}`, expiresAt: new Date(exp) };
  }

  /** Throws UnauthorizedException if the token is missing, malformed, expired, or forged. */
  verify(sessionId: string, token?: string): void {
    if (!token) {
      throw new UnauthorizedException('Missing QR token');
    }

    const sep = token.indexOf('.');
    const expStr = sep === -1 ? '' : token.slice(0, sep);
    const sig = sep === -1 ? '' : token.slice(sep + 1);
    const exp = Number(expStr);

    if (!expStr || !sig || !Number.isFinite(exp)) {
      throw new UnauthorizedException('Malformed QR token');
    }
    if (exp < Date.now()) {
      throw new UnauthorizedException('QR token expired');
    }

    const expected = this.sign(sessionId, exp);
    const provided = Buffer.from(sig);
    const valid = Buffer.from(expected);
    if (provided.length !== valid.length || !timingSafeEqual(provided, valid)) {
      throw new UnauthorizedException('Invalid QR token');
    }
  }

  private sign(sessionId: string, exp: number): string {
    return createHmac('sha256', this.secret).update(`${sessionId}.${exp}`).digest('hex');
  }
}
