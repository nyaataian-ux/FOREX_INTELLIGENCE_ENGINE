import crypto from 'node:crypto';
import type express from 'express';
import type { FieDatabase } from './db.ts';
import type { AuthStatus } from '../src/types/engine.ts';

const SESSION_SECRET =
  process.env.FIE_SESSION_SECRET?.trim() || crypto.randomBytes(32).toString('hex');

const TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

function hashPasscode(passcode: string, salt?: string): string {
  const usedSalt = salt ?? crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(passcode, usedSalt, 32).toString('hex');
  return `${usedSalt}:${derived}`;
}

function verifyPasscodeHash(passcode: string, stored: string): boolean {
  const [salt, expectedHex] = stored.split(':');
  if (!salt || !expectedHex) return false;
  const derived = crypto.scryptSync(passcode, salt, 32);
  const expected = Buffer.from(expectedHex, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function timingSafeTextMatch(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a).digest();
  const hashB = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

export interface SessionClaims {
  sub: string;
  exp: number;
}

export class OperatorAuth {
  private readonly db: FieDatabase;

  constructor(db: FieDatabase) {
    this.db = db;
  }

  public isSetupRequired(): boolean {
    const envPasscode = process.env.FIE_APPROVAL_PASSCODE?.trim();
    if (envPasscode) return false;
    return this.db.getOperatorPasscodeHash() === null;
  }

  public claimFirstRunPasscode(passcode: string, operatorLabel = 'Primary Operator'): string {
    if (!this.isSetupRequired()) {
      throw new Error('Operator passcode already configured');
    }
    if (!passcode || passcode.trim().length < 6) {
      throw new Error('Passcode must be at least 6 characters');
    }
    const storedHash = hashPasscode(passcode.trim());
    const saved = this.db.saveOperatorPasscodeHash(storedHash, operatorLabel.trim() || 'Primary Operator');
    if (!saved) {
      throw new Error('Operator passcode already claimed');
    }
    return this.issueToken(operatorLabel.trim() || 'Primary Operator');
  }

  public verifyAndIssueToken(passcode: string): string | null {
    const envPasscode = process.env.FIE_APPROVAL_PASSCODE?.trim();
    if (envPasscode) {
      if (!timingSafeTextMatch(passcode, envPasscode)) {
        return null;
      }
      return this.issueToken('Env-Authenticated Operator');
    }

    const stored = this.db.getOperatorPasscodeHash();
    if (!stored) return null;
    if (!verifyPasscodeHash(passcode, stored.passcodeHash)) {
      return null;
    }
    return this.issueToken(stored.operatorLabel);
  }

  public issueToken(operatorLabel: string): string {
    const payload: SessionClaims = {
      sub: operatorLabel,
      exp: Date.now() + TOKEN_TTL_MS,
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', SESSION_SECRET).update(encoded).digest('base64url');
    return `${encoded}.${sig}`;
  }

  public verifyToken(token: string | undefined): SessionClaims | null {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', SESSION_SECRET)
      .update(encoded)
      .digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return null;
    }
    try {
      const claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SessionClaims;
      if (!claims.sub || typeof claims.exp !== 'number' || claims.exp < Date.now()) {
        return null;
      }
      return claims;
    } catch {
      return null;
    }
  }

  public extractBearer(req: express.Request): SessionClaims | null {
    const header = req.headers.authorization;
    if (!header || !header.startsWith('Bearer ')) return null;
    return this.verifyToken(header.slice(7).trim());
  }

  public getAuthStatus(req: express.Request): AuthStatus {
    const claims = this.extractBearer(req);
    return {
      authenticated: Boolean(claims),
      setupRequired: this.isSetupRequired(),
      operatorLabel: claims?.sub ?? null,
    };
  }
}
