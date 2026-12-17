import { Request, Response, NextFunction } from 'express';
import { createRemoteJWKSet, jwtVerify, JWTPayload } from 'jose';

const ISSUER_URL = process.env.OIDC_ISSUER_URL!;
const CLIENT_ID = process.env.OIDC_CLIENT_ID!;
const CLIENT_SECRET = process.env.OIDC_CLIENT_SECRET!;
const GROUPS_CLAIM = process.env.OIDC_GROUPS_CLAIM || 'groups';
const ADMIN_GROUP = process.env.OIDC_ADMIN_GROUP!;
const COOKIE_NAME = process.env.COOKIE_NAME || 'static_oidc_session';
// Only set Secure flag when deployed over HTTPS — allows local HTTP dev to work
const COOKIE_SECURE = process.env.APP_URL?.startsWith('https://') ?? true;

// Cache the JWKS — jose handles in-memory caching and automatic key rotation
const getJWKS = (() => {
  let jwks: ReturnType<typeof createRemoteJWKSet> | null = null;
  return () => {
    if (!jwks) {
      jwks = createRemoteJWKSet(
        new URL(`${ISSUER_URL}/.well-known/jwks.json`)
      );
    }
    return jwks;
  };
})();

// Cache the token endpoint URL — fetched once from OIDC discovery, never changes at runtime
let tokenEndpointCache: string | null = null;
async function getTokenEndpoint(): Promise<string> {
  if (!tokenEndpointCache) {
    const res = await fetch(`${ISSUER_URL}/.well-known/openid-configuration`);
    const discovery = await res.json() as { token_endpoint: string };
    tokenEndpointCache = discovery.token_endpoint;
  }
  return tokenEndpointCache;
}

export interface AuthenticatedRequest extends Request {
  user?: JWTPayload;
  displayName?: string;
  userEmail?: string;
}

interface CookiePayload {
  accessToken: string;
  refreshToken: string;
  displayName?: string;
  email?: string;
}

async function verifyAccessToken(token: string): Promise<JWTPayload> {
  // Verify signature and issuer. Skip built-in audience check because some
  // providers (e.g. AWS Cognito) use a 'client_id' claim instead of 'aud'.
  const { payload } = await jwtVerify(token, getJWKS(), {
    issuer: ISSUER_URL,
  });

  // Manually verify client identity: standard OIDC uses 'aud', Cognito uses 'client_id'
  const aud = payload.aud;
  const clientIdClaim = payload['client_id'] as string | undefined;
  const audMatch = aud === CLIENT_ID || (Array.isArray(aud) && aud.includes(CLIENT_ID));
  const clientIdMatch = clientIdClaim === CLIENT_ID;

  if (!audMatch && !clientIdMatch) {
    throw new Error(`Token client mismatch: aud=${JSON.stringify(aud)}, client_id=${clientIdClaim}`);
  }

  return payload;
}

async function refreshTokens(refreshToken: string): Promise<{ accessToken: string; refreshToken: string } | null> {
  try {
    const tokenEndpoint = await getTokenEndpoint();

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
      client_secret: CLIENT_SECRET,
    });

    const res = await fetch(tokenEndpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    if (!res.ok) return null;

    const data = await res.json() as { access_token: string; refresh_token?: string };
    return {
      accessToken: data.access_token,
      refreshToken: data.refresh_token || refreshToken, // use new refresh token if rotated
    };
  } catch {
    return null;
  }
}

// Browsers silently drop any cookie whose name + value exceeds 4096 chars.
// IdP tokens (e.g. Cognito with acr/amr claims) can push the session past that,
// so the session is split across numbered chunk cookies: <name>.0, <name>.1, ...
const CHUNK_SIZE = 3800;
const COOKIE_OPTIONS = {
  httpOnly: true,
  secure: COOKIE_SECURE,
  sameSite: 'strict' as const,
  path: '/',
  // No explicit maxAge — session cookie, cleared when browser closes
  // unless refreshed by silent renewal
};

function chunkName(i: number): string {
  return `${COOKIE_NAME}.${i}`;
}

function parseCookie(cookieValue: string): CookiePayload | null {
  try {
    // Node's base64 decoder accepts both base64url and legacy standard base64
    return JSON.parse(Buffer.from(cookieValue, 'base64').toString('utf-8'));
  } catch {
    return null;
  }
}

// base64url avoids '+', '/' and '=', which would be percent-encoded (tripling their size)
function serializeCookie(data: CookiePayload): string {
  return Buffer.from(JSON.stringify(data)).toString('base64url');
}

// Reassemble the session from chunk cookies; falls back to the legacy single cookie
function readSessionCookie(req: Request): string | undefined {
  const cookies: Record<string, string> = req.cookies ?? {};
  if (cookies[chunkName(0)] === undefined) return cookies[COOKIE_NAME];
  let value = '';
  for (let i = 0; cookies[chunkName(i)] !== undefined; i++) value += cookies[chunkName(i)];
  return value;
}

// Clear every session cookie the browser sent us, starting at chunk index `from`
function clearStaleChunks(res: Response, from: number): void {
  const cookies: Record<string, string> = res.req?.cookies ?? {};
  for (let i = from; cookies[chunkName(i)] !== undefined; i++) {
    res.clearCookie(chunkName(i), COOKIE_OPTIONS);
  }
  if (cookies[COOKIE_NAME] !== undefined) res.clearCookie(COOKIE_NAME, COOKIE_OPTIONS);
}

export function setCookieOnResponse(res: Response, data: CookiePayload): void {
  const value = serializeCookie(data);
  const count = Math.ceil(value.length / CHUNK_SIZE);
  for (let i = 0; i < count; i++) {
    res.cookie(chunkName(i), value.slice(i * CHUNK_SIZE, (i + 1) * CHUNK_SIZE), COOKIE_OPTIONS);
  }
  // A previous, larger session may have left extra chunks behind
  clearStaleChunks(res, count);
}

export function clearCookieOnResponse(res: Response): void {
  clearStaleChunks(res, 0);
}

function hasAdminGroup(payload: JWTPayload): boolean {
  const groups = payload[GROUPS_CLAIM];
  if (!Array.isArray(groups)) return false;
  return groups.includes(ADMIN_GROUP);
}

// Shared logic: verify cookie, refresh if needed, attach payload to req.
// Returns true if successful, false if a response was already sent.
async function resolveToken(
  req: AuthenticatedRequest,
  res: Response
): Promise<boolean> {
  const cookieValue = readSessionCookie(req);

  if (!cookieValue) {
    res.status(401).json({ error: 'Unauthenticated' });
    return false;
  }

  const parsed = parseCookie(cookieValue);
  if (!parsed) {
    clearCookieOnResponse(res);
    res.status(401).json({ error: 'Invalid session' });
    return false;
  }

  let payload: JWTPayload;

  try {
    payload = await verifyAccessToken(parsed.accessToken);
  } catch (err: unknown) {
    const isExpired =
      err instanceof Error && err.message.toLowerCase().includes('expired');

    if (!isExpired) {
      console.error('Token verification failed:', err instanceof Error ? err.message : err);
      clearCookieOnResponse(res);
      res.status(401).json({ error: 'Invalid token' });
      return false;
    }

    const refreshed = await refreshTokens(parsed.refreshToken);
    if (!refreshed) {
      clearCookieOnResponse(res);
      res.status(401).json({ error: 'Session expired' });
      return false;
    }

    try {
      payload = await verifyAccessToken(refreshed.accessToken);
    } catch {
      clearCookieOnResponse(res);
      res.status(401).json({ error: 'Invalid refreshed token' });
      return false;
    }

    // Preserve displayName/email from original cookie — they don't change on refresh
    setCookieOnResponse(res, {
      accessToken: refreshed.accessToken,
      refreshToken: refreshed.refreshToken,
      displayName: parsed.displayName,
      email: parsed.email,
    });
  }

  req.user = payload;
  req.displayName = parsed.displayName;
  req.userEmail = parsed.email;
  return true;
}

// Verifies the session token — for auth-only routes (no admin check).
export async function verifyTokenOnly(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  if (await resolveToken(req, res)) next();
}

// Verifies the session token AND requires admin group membership — for admin routes.
export async function verifyToken(
  req: AuthenticatedRequest,
  res: Response,
  next: NextFunction
): Promise<void> {
  if (!await resolveToken(req, res)) return;

  if (!hasAdminGroup(req.user!)) {
    res.status(403).json({ error: 'Forbidden — not in admin group' });
    return;
  }

  next();
}
