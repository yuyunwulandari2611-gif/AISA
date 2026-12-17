import express, { type NextFunction, type Request, type Response } from 'express';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  addStudent,
  appendAntiCheatLog,
  authenticateStudent,
  DEFAULT_SITE_SETTINGS,
  deleteAssessmentById,
  deleteExamDraft,
  deleteQuestionById,
  deleteQuestionsByAssessmentId,
  deleteStaffById,
  deleteStudentById,
  deleteSubmissionById,
  getDetailedIntegrationStatus,
  getExamDraft,
  getGasConfig,
  getIntegrationStatus,
  getSiteSettings,
  getSubmissionById,
  hasAnyAdminAccount,
  invalidateDbCache,
  loadDb,
  markSubmissionsBackedUpBatch,
  removeDriveAsset,
  saveDriveAsset,
  saveGasConfig,
  saveSiteSettings,
  saveSubmission,
  testSupabaseConnection,
  upsertAssessment,
  upsertExamDraft,
  upsertQuestion,
  upsertQuestionsBatch,
  upsertStaff,
  verifyPassword,
} from './db.ts';
import {
  computeDomainBreakdown,
  computePredicate,
  extractRawAnswerFromGradedItem,
  gradeQuestion,
  hasQuestionScoringChanged,
  regradeSubmissionRecord,
} from './grading.ts';
import {
  buildCsvTemplateString,
  buildExcelTemplateBuffer,
  buildQuestionsExport,
  buildTextTemplateString,
  convertDraftToQuestion,
  parseQuestionsDocument,
  parseStructuredText,
  summarizeParsedDrafts,
  type ParsedQuestionDraft,
  type QuestionExportFormat,
} from './documentParser.ts';
import {
  GOOGLE_APPS_SCRIPT_CODE,
  SUPABASE_SQL_SCHEMA,
} from './templates.ts';
import type {
  AntiCheatLog,
  Assessment,
  DriveAsset,
  ExamDraft,
  GasTestResult,
  Question,
  SafeQuestion,
  SessionUser,
  SiteSettings,
  StudentAnswerPayload,
  SubmissionRecord,
  UserRole,
} from '../types/cbt.ts';

const IS_SERVERLESS = Boolean(process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME);
export const UPLOADS_DIR = IS_SERVERLESS
  ? path.join('/tmp', 'aisa-cbt-uploads')
  : path.resolve(process.cwd(), 'public', 'uploads');

// Signed Bearer token helper (HMAC-SHA256)
// Uses SESSION_SECRET, or deterministically derives from server secret env vars so
// multi-instance serverless deployments (e.g. Vercel) validate tokens consistently.
function resolveSessionSigningKey(): string {
  const explicit = (process.env.SESSION_SECRET || '').trim();
  if (explicit) return explicit;
  const fallbackSeed = (
    process.env.SUPABASE_SECRET_KEY ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.GAS_API_SECRET ||
    process.env.ADMIN_PASSCODE ||
    ''
  ).trim();
  if (fallbackSeed) {
    return crypto
      .createHmac('sha256', 'aisa-cbt-session-key-v1')
      .update(fallbackSeed)
      .digest('hex');
  }
  return crypto.randomBytes(32).toString('hex');
}

const SESSION_SIGNING_KEY = resolveSessionSigningKey();
const TOKEN_TTL_MS = 24 * 60 * 60 * 1000;
const SESSION_COOKIE_NAME = 'tuntas_session';

interface AuthedRequest extends Request {
  authUser?: SessionUser;
}

function parseCookies(cookieHeader?: string): Record<string, string> {
  const result: Record<string, string> = {};
  if (!cookieHeader) return result;
  for (const part of cookieHeader.split(';')) {
    const eqIdx = part.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = part.slice(0, eqIdx).trim();
    const rawVal = part.slice(eqIdx + 1).trim();
    if (!key) continue;
    try {
      result[key] = decodeURIComponent(rawVal);
    } catch {
      result[key] = rawVal;
    }
  }
  return result;
}

function isHttpsRequest(req: Request): boolean {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  return Boolean(req.secure || forwardedProto === 'https');
}

function setSessionCookie(req: Request, res: Response, token: string) {
  const maxAgeSec = Math.floor(TOKEN_TTL_MS / 1000);
  const encoded = encodeURIComponent(token);
  const attrs = isHttpsRequest(req)
    ? `HttpOnly; Path=/; Max-Age=${maxAgeSec}; SameSite=None; Secure; Partitioned`
    : `HttpOnly; Path=/; Max-Age=${maxAgeSec}; SameSite=Lax`;
  res.append('Set-Cookie', `${SESSION_COOKIE_NAME}=${encoded}; ${attrs}`);
}

function clearSessionCookie(req: Request, res: Response) {
  const attrs = isHttpsRequest(req)
    ? 'HttpOnly; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=None; Secure; Partitioned'
    : 'HttpOnly; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; SameSite=Lax';
  res.append('Set-Cookie', `${SESSION_COOKIE_NAME}=; ${attrs}`);
}

function verifyCookieMutationOrigin(req: Request): boolean {
  if (req.headers['x-requested-with']) return true;
  const expectedHost = String(req.headers['x-forwarded-host'] || req.headers.host || '')
    .split(',')[0]
    .trim()
    .toLowerCase();
  if (!expectedHost) return false;

  const origin = String(req.headers.origin || '').trim();
  if (origin) {
    try {
      return new URL(origin).host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  const referer = String(req.headers.referer || '').trim();
  if (referer) {
    try {
      return new URL(referer).host.toLowerCase() === expectedHost;
    } catch {
      return false;
    }
  }

  return false;
}

function extractRequestToken(req: Request): {
  token: string;
  source: 'bearer' | 'cookie' | null;
} {
  const authHeader = String(req.headers.authorization || '');
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return { token: bearer, source: 'bearer' };
  }
  const cookies = parseCookies(req.headers.cookie);
  const cookieToken = cookies[SESSION_COOKIE_NAME]?.trim();
  if (cookieToken) {
    return { token: cookieToken, source: 'cookie' };
  }
  return { token: '', source: null };
}

function signSessionToken(user: SessionUser): string {
  const payload = {
    user,
    exp: Date.now() + TOKEN_TTL_MS,
  };
  const encoded = Buffer.from(JSON.stringify(payload), 'utf-8').toString('base64url');
  const sig = crypto
    .createHmac('sha256', SESSION_SIGNING_KEY)
    .update(encoded)
    .digest('base64url');
  return `${encoded}.${sig}`;
}

function verifySessionToken(token: string): SessionUser | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [encoded, sig] = parts;
    const expectedSig = crypto
      .createHmac('sha256', SESSION_SIGNING_KEY)
      .update(encoded)
      .digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expectedSig);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf-8')) as {
      user?: SessionUser;
      exp?: number;
    };
    if (!parsed.user || !parsed.exp || parsed.exp < Date.now()) return null;
    return parsed.user;
  } catch {
    return null;
  }
}

async function resolveLiveSessionUser(session: SessionUser): Promise<SessionUser | null> {
  if (session.id === 'adm-env' && session.role === 'admin') {
    const envAdminPasscode = (process.env.ADMIN_PASSCODE || '').trim();
    return envAdminPasscode ? session : null;
  }

  const db = await loadDb();
  if (session.role === 'student') {
    const student = db.students.find((s) => s.id === session.id);
    if (!student) return null;
    return {
      id: student.id,
      role: 'student',
      identifier: student.nisn,
      name: student.name,
      className: student.className,
    };
  }

  if (session.role === 'admin' || session.role === 'guru') {
    const staff = db.admins.find((a) => a.id === session.id);
    if (!staff) return null;
    return {
      id: staff.id,
      role: staff.role,
      identifier: staff.username,
      name: staff.name,
      title: staff.title,
      subjectArea: staff.subjectArea,
    };
  }

  return null;
}

function requireAuth(req: AuthedRequest, res: Response, next: NextFunction) {
  const { token, source } = extractRequestToken(req);
  if (!token) {
    return res.status(401).json({ error: 'Sesi login diperlukan. Silakan masuk kembali.' });
  }
  const isMutating = !['GET', 'HEAD', 'OPTIONS'].includes(req.method.toUpperCase());
  if (source === 'cookie' && isMutating && !verifyCookieMutationOrigin(req)) {
    return res.status(403).json({ error: 'Permintaan lintas-sumber ditolak untuk keamanan sesi.' });
  }
  const user = verifySessionToken(token);
  if (!user) {
    return res.status(401).json({ error: 'Sesi login tidak valid atau telah berakhir.' });
  }
  req.authUser = user;
  next();
}

function requireRoles(...roles: UserRole[]) {
  return (req: AuthedRequest, res: Response, next: NextFunction) => {
    requireAuth(req, res, () => {
      if (!req.authUser || !roles.includes(req.authUser.role)) {
        return res.status(403).json({ error: 'Akses ditolak untuk peran akun Anda.' });
      }
      next();
    });
  };
}

export function ensureUploadsDir() {
  try {
    if (!fs.existsSync(UPLOADS_DIR)) {
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    }
  } catch (err) {
    console.warn('Uploads dir init skipped:', err);
  }
}

function sanitizeFilename(name: string): string {
  const base = path.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
  return base || `file_${Date.now()}`;
}

async function safeParseJson<T>(response: globalThis.Response): Promise<T | null> {
  const text = await response.text();
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

function isSafeHttpOrRelativeUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('/')) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function guessMimeTypeFromFilename(fileName: string): string {
  const ext = path.extname(fileName).toLowerCase();
  switch (ext) {
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.webp':
      return 'image/webp';
    case '.gif':
      return 'image/gif';
    case '.mp4':
      return 'video/mp4';
    case '.webm':
      return 'video/webm';
    case '.csv':
      return 'text/csv; charset=utf-8';
    default:
      return 'application/octet-stream';
  }
}

function isSafeDriveFetchUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'drive.google.com' ||
      host === 'lh3.googleusercontent.com' ||
      host === 'drive.usercontent.google.com' ||
      host.endsWith('.googleusercontent.com')
    );
  } catch {
    return false;
  }
}

function isSafeHttpsUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).protocol === 'https:';
  } catch {
    return false;
  }
}

const DRIVE_FILE_ID_RE = /^[a-zA-Z0-9_-]{10,120}$/;

function isValidDriveFileId(fileId: string): boolean {
  return DRIVE_FILE_ID_RE.test(fileId);
}

function toProxyDriveUrl(fileId: string): string {
  return `/api/media/gdrive/${encodeURIComponent(fileId)}`;
}

function extractGoogleDriveFileId(rawUrl: string): string | null {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) return null;

  const proxyMatch = trimmed.match(/^\/api\/media\/gdrive\/([a-zA-Z0-9_-]{10,120})(?:[/?#]|$)/);
  if (proxyMatch && isValidDriveFileId(proxyMatch[1])) {
    return proxyMatch[1];
  }

  try {
    const parsed = new URL(trimmed);
    const host = parsed.hostname.toLowerCase();
    if (
      host === 'lh3.googleusercontent.com' ||
      host.endsWith('.googleusercontent.com')
    ) {
      const m = parsed.pathname.match(/\/d\/([a-zA-Z0-9_-]{10,120})(?:=|[/?#]|$)/);
      if (m && isValidDriveFileId(m[1])) return m[1];
    }
    if (host === 'drive.google.com' || host === 'drive.usercontent.google.com') {
      const pathMatch = parsed.pathname.match(/\/d\/([a-zA-Z0-9_-]{10,120})(?:[/?#]|$)/);
      if (pathMatch && isValidDriveFileId(pathMatch[1])) return pathMatch[1];
      const queryId = parsed.searchParams.get('id')?.trim() || '';
      if (queryId && isValidDriveFileId(queryId)) return queryId;
    }
  } catch {
    return null;
  }
  return null;
}

function toServedMediaUrl(rawUrl: string | undefined): string | undefined {
  if (!rawUrl) return rawUrl;
  const driveId = extractGoogleDriveFileId(rawUrl);
  if (driveId) return toProxyDriveUrl(driveId);
  return rawUrl;
}

function getDriveCachePaths(fileId: string): { binPath: string; mimePath: string } | null {
  if (!isValidDriveFileId(fileId)) return null;
  ensureUploadsDir();
  const binPath = path.resolve(UPLOADS_DIR, `gdrive_${fileId}.bin`);
  const mimePath = path.resolve(UPLOADS_DIR, `gdrive_${fileId}.mime`);
  if (
    !binPath.startsWith(UPLOADS_DIR + path.sep) ||
    !mimePath.startsWith(UPLOADS_DIR + path.sep)
  ) {
    return null;
  }
  return { binPath, mimePath };
}

function writeDriveCache(fileId: string, buffer: Buffer, mimeType: string) {
  const paths = getDriveCachePaths(fileId);
  if (!paths || buffer.byteLength === 0) return;
  try {
    fs.writeFileSync(paths.binPath, buffer);
    fs.writeFileSync(paths.mimePath, mimeType || 'application/octet-stream', 'utf-8');
  } catch {
    // Ignore cache write errors on read-only filesystems
  }
}

function readDriveCache(fileId: string): { buffer: Buffer; mimeType: string } | null {
  const paths = getDriveCachePaths(fileId);
  if (!paths || !fs.existsSync(paths.binPath)) return null;
  try {
    const buffer = fs.readFileSync(paths.binPath);
    if (buffer.byteLength === 0) return null;
    const mimeType = fs.existsSync(paths.mimePath)
      ? fs.readFileSync(paths.mimePath, 'utf-8').trim() || 'image/jpeg'
      : 'image/jpeg';
    return { buffer, mimeType };
  } catch {
    return null;
  }
}

async function fetchDriveFileBuffer(
  fileId: string,
  preferredDriveUrl?: string
): Promise<{ buffer: Buffer; mimeType: string } | null> {
  if (!isValidDriveFileId(fileId)) return null;

  const cached = readDriveCache(fileId);
  if (cached) return cached;

  const candidateUrls: string[] = [];
  if (preferredDriveUrl && isSafeDriveFetchUrl(preferredDriveUrl)) {
    candidateUrls.push(preferredDriveUrl);
  }
  const encodedId = encodeURIComponent(fileId);
  candidateUrls.push(
    `https://lh3.googleusercontent.com/d/${encodedId}`,
    `https://drive.google.com/uc?export=download&id=${encodedId}`
  );

  const tried = new Set<string>();
  for (const candidate of candidateUrls) {
    if (tried.has(candidate) || !isSafeDriveFetchUrl(candidate)) continue;
    tried.add(candidate);
    try {
      const upstream = await fetch(candidate, { redirect: 'follow' });
      const contentType = (upstream.headers.get('content-type') || '').toLowerCase();
      if (upstream.ok && !contentType.includes('text/html')) {
        const buffer = Buffer.from(await upstream.arrayBuffer());
        if (buffer.byteLength > 0) {
          const mimeType = contentType || 'image/jpeg';
          writeDriveCache(fileId, buffer, mimeType);
          return { buffer, mimeType };
        }
      }
    } catch {
      // Continue to next Drive CDN candidate or GAS owner proxy
    }
  }

  // Fallback via owner-authenticated Google Apps Script WebApp ("Execute as: Me")
  // so devices without Gmail login can always read Drive files.
  const gasCfg = await getGasConfig();
  if (gasCfg.webappUrl && isSafeHttpsUrl(gasCfg.webappUrl)) {
    try {
      const gasUrl = new URL(gasCfg.webappUrl);
      gasUrl.searchParams.set('action', 'file');
      gasUrl.searchParams.set('fileId', fileId);
      if (gasCfg.secret) gasUrl.searchParams.set('secret', gasCfg.secret);

      const gasRes = await fetch(gasUrl.toString(), { redirect: 'follow' });
      if (gasRes.ok) {
        const json = await safeParseJson<{
          ok?: boolean;
          mimeType?: string;
          base64Data?: string;
        }>(gasRes);
        if (json?.ok && typeof json.base64Data === 'string' && json.base64Data.length > 0) {
          const buffer = Buffer.from(json.base64Data, 'base64');
          if (buffer.byteLength > 0) {
            const mimeType = json.mimeType || 'image/jpeg';
            writeDriveCache(fileId, buffer, mimeType);
            return { buffer, mimeType };
          }
        }
      }
    } catch (gasErr) {
      console.warn('GAS file proxy fetch warning:', gasErr);
    }
  }

  return null;
}

function formatGasFailureMessage(rawError?: string | null): string {
  const err = (rawError || '').trim();
  if (!err) {
    return 'Google Apps Script gagal merespons. Periksa URL /exec dan status deployment WebApp GAS.';
  }
  if (err === 'Unauthorized secret') {
    return 'GAS API Secret tidak cocok dengan SHARED_SECRET pada skrip Code.gs.';
  }
  if (/permission|access|folder|getfolderbyid|no item with the given id/i.test(err)) {
    return `Folder Google Drive tidak dapat diakses akun pemilik GAS (${err}). Pastikan Folder ID milik akun pemilik atau sudah dibagikan akses Editor.`;
  }
  return err;
}

interface GasFetchOutcome<T> {
  ok: boolean;
  status: number;
  finalUrl: string;
  json: T | null;
  nonJsonError?: string;
}

function describeGasNonJsonResponse(
  status: number,
  finalUrl: string,
  rawText: string,
  redirectedToGoogleLogin: boolean
): string {
  const cleanUrlLower = (finalUrl || '').toLowerCase();
  if (
    redirectedToGoogleLogin ||
    cleanUrlLower.includes('accounts.google.com') ||
    /ServiceLogin|Sign in - Google Accounts|accounts\.google\.com/i.test(rawText)
  ) {
    return 'WebApp GAS dialihkan ke layar login Google (accounts.google.com). Di script.google.com -> Deploy -> Manage deployments -> Edit, pastikan Execute as: Me dan Who has access: Anyone (bukan Only myself / Anyone with Google account).';
  }
  if (/Authorization is required to perform that action/i.test(rawText)) {
    return 'Skrip GAS belum diberi izin akses Google Drive oleh pemilik akun. Buka script.google.com -> jalankan fungsi (Run) atau Deploy ulang -> klik Review permissions & Allow.';
  }
  const missingFnMatch = rawText.match(/Script function not found:\s*(doPost|doGet)/i);
  if (missingFnMatch) {
    return `Fungsi ${missingFnMatch[1]} belum aktif pada versi deployment GAS saat ini. Tempel ulang seluruh Code.gs lalu klik Deploy -> Manage deployments -> Edit -> pilih New version.`;
  }
  if (/Sorry, unable to open the file at this time|Page Not Found/i.test(rawText)) {
    return 'URL WebApp GAS tidak ditemukan atau tidak aktif di Google. Salin ulang URL /exec terbaru dari Deploy -> Manage deployments.';
  }

  const titleMatch = rawText.match(/<title[^>]*>([^<]{1,120})<\/title>/i);
  const stripped = rawText
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const detail = (titleMatch?.[1]?.trim() || stripped).slice(0, 180);
  if (detail) {
    return `Respons GAS bukan JSON (HTTP ${status}): ${detail}`;
  }
  return `Respons GAS bukan JSON (HTTP ${status}). Pastikan URL berakhiran /exec serta Deploy GAS diatur "Execute as: Me" dan "Who has access: Anyone".`;
}

async function fetchGasWithDiagnostics<T>(
  targetUrl: string,
  options?: { method?: 'GET' | 'POST'; body?: string }
): Promise<GasFetchOutcome<T>> {
  const initialMethod = options?.method || 'GET';
  let currentUrl = targetUrl;
  let currentMethod: 'GET' | 'POST' = initialMethod;
  let currentBody = options?.body;

  const execOnce = async (
    url: string,
    method: 'GET' | 'POST',
    body?: string
  ): Promise<globalThis.Response> =>
    fetch(url, {
      method,
      headers: method === 'POST' ? { 'Content-Type': 'application/json' } : undefined,
      body: method === 'POST' ? body : undefined,
      redirect: 'manual',
    });

  let res = await execOnce(currentUrl, currentMethod, currentBody);
  for (let hop = 0; hop < 5 && res.status >= 300 && res.status < 400; hop++) {
    const location = res.headers.get('location');
    if (!location) break;
    const nextUrl = new URL(location, currentUrl);
    if (
      nextUrl.hostname === 'accounts.google.com' ||
      nextUrl.hostname.endsWith('.accounts.google.com')
    ) {
      return {
        ok: false,
        status: res.status,
        finalUrl: nextUrl.toString(),
        json: null,
        nonJsonError: describeGasNonJsonResponse(res.status, nextUrl.toString(), '', true),
      };
    }
    if (res.status !== 307 && res.status !== 308) {
      currentMethod = 'GET';
      currentBody = undefined;
    }
    currentUrl = nextUrl.toString();
    res = await execOnce(currentUrl, currentMethod, currentBody);
  }

  const rawText = await res.text();
  try {
    const parsed = JSON.parse(rawText) as T;
    return {
      ok: res.ok,
      status: res.status,
      finalUrl: currentUrl,
      json: parsed,
    };
  } catch {
    return {
      ok: false,
      status: res.status,
      finalUrl: currentUrl,
      json: null,
      nonJsonError: describeGasNonJsonResponse(res.status, currentUrl, rawText, false),
    };
  }
}

async function uploadBufferToGasDrive(params: {
  fileName: string;
  mimeType: string;
  base64Data: string;
  uploadedBy: string;
  buffer?: Buffer;
}): Promise<{
  gasConfigured: boolean;
  gasSynced: boolean;
  gasFile: DriveAsset | null;
  driveFileId?: string;
  driveUrl?: string;
  proxyUrl?: string;
  gasError?: string;
}> {
  const gasCfg = await getGasConfig({ forceFresh: true });
  const gasUrl = gasCfg.webappUrl;
  const gasSecret = gasCfg.secret;
  if (!gasUrl) {
    return {
      gasConfigured: false,
      gasSynced: false,
      gasFile: null,
      gasError:
        'URL WebApp Google Apps Script belum disetel di menu Admin -> Supabase & GAS.',
    };
  }
  if (!isSafeHttpsUrl(gasUrl)) {
    return {
      gasConfigured: true,
      gasSynced: false,
      gasFile: null,
      gasError: 'URL WebApp Google Apps Script harus berupa alamat https:// yang valid.',
    };
  }
  try {
    const parsedGasUrl = new URL(gasUrl);
    if (parsedGasUrl.pathname.endsWith('/dev')) {
      return {
        gasConfigured: true,
        gasSynced: false,
        gasFile: null,
        gasError:
          'URL WebApp berakhiran /dev hanya aktif untuk pemilik di browser sendiri. Ganti dengan URL Deploy produksi berakhiran /exec di menu Admin -> Supabase & GAS.',
      };
    }
  } catch {
    return {
      gasConfigured: true,
      gasSynced: false,
      gasFile: null,
      gasError: 'Format URL WebApp Google Apps Script tidak valid.',
    };
  }

  const payloadBody = JSON.stringify({
    action: 'uploadMedia',
    secret: gasSecret,
    folderId: gasCfg.folderId || undefined,
    fileName: params.fileName,
    mimeType: params.mimeType,
    base64Data: params.base64Data,
    uploadedBy: params.uploadedBy || 'Guru/Admin',
  });

  const attemptPost = () =>
    fetchGasWithDiagnostics<{
      ok?: boolean;
      file?: DriveAsset;
      error?: string;
    }>(gasUrl, {
      method: 'POST',
      body: payloadBody,
    });

  try {
    let outcome = await attemptPost();
    if (!outcome.json && outcome.status >= 500) {
      await new Promise((r) => setTimeout(r, 500));
      outcome = await attemptPost();
    }
    if (!outcome.json) {
      return {
        gasConfigured: true,
        gasSynced: false,
        gasFile: null,
        gasError:
          outcome.nonJsonError ||
          `Server GAS mengembalikan HTTP ${outcome.status}. Pastikan WebApp di-deploy dengan "Execute as: Me" dan "Who has access: Anyone".`,
      };
    }
    const json = outcome.json;
    if (json.ok && json.file) {
      const driveFileId =
        json.file.driveFileId || extractGoogleDriveFileId(json.file.url || '') || undefined;
      const driveUrl = json.file.url || undefined;
      const proxyUrl = driveFileId ? toProxyDriveUrl(driveFileId) : driveUrl;
      if (driveFileId && params.buffer) {
        writeDriveCache(driveFileId, params.buffer, params.mimeType);
      }
      return {
        gasConfigured: true,
        gasSynced: true,
        gasFile: json.file,
        driveFileId,
        driveUrl,
        proxyUrl,
      };
    }
    return {
      gasConfigured: true,
      gasSynced: false,
      gasFile: null,
      gasError: formatGasFailureMessage(json.error),
    };
  } catch (gasErr) {
    console.warn('GAS upload fallback to local:', gasErr);
    return {
      gasConfigured: true,
      gasSynced: false,
      gasFile: null,
      gasError:
        gasErr instanceof Error
          ? `Gagal menghubungi WebApp GAS: ${gasErr.message}`
          : 'Gagal menghubungi WebApp Google Apps Script.',
    };
  }
}

async function uploadMediaToDriveAndLocal(params: {
  fileName: string;
  mimeType: string;
  base64Data: string;
  uploadedBy: string;
  idPrefix?: string;
}): Promise<{
  asset: DriveAsset;
  gasSynced: boolean;
  gasConfigured: boolean;
  gasError?: string;
}> {
  const cleanBase64 = (
    params.base64Data.includes(',') ? params.base64Data.split(',')[1] : params.base64Data
  ).replace(/\s+/g, '');
  const buffer = Buffer.from(cleanBase64, 'base64');
  const safeName = `${Date.now()}_${sanitizeFilename(params.fileName)}`;
  ensureUploadsDir();
  const destPath = path.resolve(UPLOADS_DIR, safeName);
  if (!destPath.startsWith(UPLOADS_DIR + path.sep)) {
    throw new Error('Nama berkas tidak valid.');
  }
  try {
    fs.writeFileSync(destPath, buffer);
  } catch (err) {
    console.warn('Local upload write skipped:', err);
  }
  const localUrl = `/uploads/${safeName}`;

  const mediaKind: DriveAsset['mediaKind'] = params.mimeType.startsWith('image/')
    ? 'image'
    : params.mimeType.startsWith('video/')
      ? 'video'
      : 'document';

  const gasUpload = await uploadBufferToGasDrive({
    fileName: params.fileName,
    mimeType: params.mimeType,
    base64Data: cleanBase64,
    uploadedBy: params.uploadedBy || 'Guru/Admin',
    buffer,
  });

  const resolvedUrl = gasUpload.proxyUrl || localUrl;
  const resolvedSource: DriveAsset['source'] = gasUpload.gasSynced
    ? 'google_drive_gas'
    : 'local_madrasah';

  const asset: DriveAsset = {
    id:
      gasUpload.gasFile?.id ||
      `${params.idPrefix || 'drv'}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    name: params.fileName,
    mimeType: params.mimeType,
    mediaKind,
    sizeBytes: buffer.byteLength,
    url: resolvedUrl,
    driveFileId: gasUpload.driveFileId,
    driveUrl: gasUpload.driveUrl,
    source: resolvedSource,
    uploadedBy: params.uploadedBy || 'Guru/Admin',
    createdAt: gasUpload.gasFile?.createdAt || new Date().toISOString(),
  };

  await saveDriveAsset(asset);
  invalidateGasListCache();
  return {
    asset,
    gasSynced: gasUpload.gasSynced,
    gasConfigured: gasUpload.gasConfigured,
    gasError: gasUpload.gasError,
  };
}

async function promoteLocalUploadToDrive(
  localUploadUrl: string,
  uploadedBy: string
): Promise<string> {
  const relName = path.basename(localUploadUrl.replace(/^\/uploads\//, ''));
  if (!relName) return localUploadUrl;

  const db = await loadDb();
  const existingAsset = db.driveAssets.find(
    (a) =>
      (a.url === localUploadUrl || a.name === relName) &&
      (a.driveFileId || extractGoogleDriveFileId(a.driveUrl || a.url))
  );
  const existingDriveId =
    existingAsset?.driveFileId ||
    extractGoogleDriveFileId(existingAsset?.driveUrl || existingAsset?.url || '');
  if (existingDriveId) {
    return toProxyDriveUrl(existingDriveId);
  }

  const absPath = path.resolve(UPLOADS_DIR, relName);
  if (!absPath.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(absPath)) {
    return localUploadUrl;
  }

  const gasCfg = await getGasConfig({ forceFresh: true });
  if (!gasCfg.webappUrl) {
    return localUploadUrl;
  }

  try {
    const buffer = fs.readFileSync(absPath);
    const mimeType = guessMimeTypeFromFilename(relName);
    const gasUpload = await uploadBufferToGasDrive({
      fileName: relName,
      mimeType,
      base64Data: buffer.toString('base64'),
      uploadedBy,
      buffer,
    });
    if (gasUpload.gasSynced && gasUpload.proxyUrl) {
      const localEntry = db.driveAssets.find(
        (a) => a.url === localUploadUrl || a.name === relName
      );
      if (localEntry) {
        await saveDriveAsset({
          ...localEntry,
          url: gasUpload.proxyUrl,
          driveFileId: gasUpload.driveFileId,
          driveUrl: gasUpload.driveUrl,
          source: 'google_drive_gas',
        });
      } else {
        await saveDriveAsset({
          id: gasUpload.gasFile?.id || `drv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
          name: relName,
          mimeType,
          mediaKind: mimeType.startsWith('image/')
            ? 'image'
            : mimeType.startsWith('video/')
              ? 'video'
              : 'document',
          sizeBytes: buffer.byteLength,
          url: gasUpload.proxyUrl,
          driveFileId: gasUpload.driveFileId,
          driveUrl: gasUpload.driveUrl,
          source: 'google_drive_gas',
          uploadedBy,
          createdAt: gasUpload.gasFile?.createdAt || new Date().toISOString(),
        });
      }
      invalidateGasListCache();
      return gasUpload.proxyUrl;
    }
  } catch (err) {
    console.warn('Promote local upload to Drive skipped:', err);
  }
  return localUploadUrl;
}

async function normalizeMediaUrl(
  rawUrl: string | undefined,
  uploadedBy: string,
  namePrefix: string
): Promise<string | undefined> {
  if (!rawUrl) return rawUrl;
  const trimmed = rawUrl.trim();
  const match = trimmed.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,(.+)$/s);
  if (!match) {
    const driveId = extractGoogleDriveFileId(trimmed);
    if (driveId) {
      return toProxyDriveUrl(driveId);
    }
    if (trimmed.startsWith('/uploads/')) {
      return promoteLocalUploadToDrive(trimmed, uploadedBy);
    }
    return isSafeHttpOrRelativeUrl(trimmed) ? trimmed : undefined;
  }
  const mimeType = match[1].toLowerCase();
  if (!['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif'].includes(mimeType)) {
    return undefined;
  }
  const ext = mimeType.includes('png')
    ? 'png'
    : mimeType.includes('webp')
      ? 'webp'
      : mimeType.includes('gif')
        ? 'gif'
        : 'jpg';
  const fileName = `${namePrefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
  const { asset } = await uploadMediaToDriveAndLocal({
    fileName,
    mimeType,
    base64Data: trimmed,
    uploadedBy,
    idPrefix: 'drv-auto',
  });
  return asset.url;
}

const GAS_LIST_CACHE_TTL_MS = 60 * 1000;
let cachedGasFiles: { files: DriveAsset[]; gasReachable: boolean; fetchedAt: number } | null = null;
function invalidateGasListCache() {
  cachedGasFiles = null;
}

let autoSyncInFlight: Promise<{
  syncedCount: number;
  migratedQuestionsCount: number;
  warning?: string;
}> | null = null;
let lastAutoSyncAttemptAt = 0;
const AUTO_SYNC_COOLDOWN_MS = 60 * 1000;

async function syncAllLocalMediaToDrive(actorName: string): Promise<{
  syncedCount: number;
  migratedQuestionsCount: number;
  warning?: string;
}> {
  if (autoSyncInFlight) {
    return autoSyncInFlight;
  }

  autoSyncInFlight = (async () => {
    const db = await loadDb({ forceFresh: true });
    let syncedCount = 0;
    let firstGasError: string | undefined;
    const migratedUrlMap = new Map<string, string>();

    for (const item of db.driveAssets) {
      const existingDriveId =
        item.driveFileId || extractGoogleDriveFileId(item.driveUrl || item.url);
      if (item.url.startsWith('/uploads/')) {
        if (existingDriveId) {
          const proxyUrl = toProxyDriveUrl(existingDriveId);
          migratedUrlMap.set(item.url, proxyUrl);
          await saveDriveAsset({
            ...item,
            url: proxyUrl,
            driveFileId: existingDriveId,
            source: 'google_drive_gas',
          });
          syncedCount += 1;
          continue;
        }

        const relPath = path.basename(item.url.replace(/^\/uploads\//, ''));
        const absPath = path.resolve(UPLOADS_DIR, relPath);
        if (!absPath.startsWith(UPLOADS_DIR + path.sep) || !fs.existsSync(absPath)) continue;
        const buffer = fs.readFileSync(absPath);
        const gasUpload = await uploadBufferToGasDrive({
          fileName: item.name || relPath,
          mimeType: item.mimeType || guessMimeTypeFromFilename(relPath),
          base64Data: buffer.toString('base64'),
          uploadedBy: item.uploadedBy || actorName,
          buffer,
        });
        if (gasUpload.gasSynced && gasUpload.proxyUrl) {
          migratedUrlMap.set(item.url, gasUpload.proxyUrl);
          await saveDriveAsset({
            ...item,
            url: gasUpload.proxyUrl,
            driveFileId: gasUpload.driveFileId,
            driveUrl: gasUpload.driveUrl,
            source: 'google_drive_gas',
          });
          syncedCount += 1;
        } else if (!firstGasError && gasUpload.gasError) {
          firstGasError = gasUpload.gasError;
        }
      } else if (existingDriveId) {
        const proxyUrl = toProxyDriveUrl(existingDriveId);
        if (item.url !== proxyUrl || item.source !== 'google_drive_gas') {
          migratedUrlMap.set(item.url, proxyUrl);
          await saveDriveAsset({
            ...item,
            url: proxyUrl,
            driveFileId: existingDriveId,
            driveUrl: item.driveUrl || item.url,
            source: 'google_drive_gas',
          });
          syncedCount += 1;
        }
      }
    }

    const migrateAnyUrl = async (rawUrl: string | undefined): Promise<string | undefined> => {
      if (!rawUrl) return rawUrl;
      const driveId = extractGoogleDriveFileId(rawUrl);
      if (driveId) {
        const proxy = toProxyDriveUrl(driveId);
        return proxy !== rawUrl ? proxy : rawUrl;
      }
      if (rawUrl.startsWith('/uploads/')) {
        const promoted =
          migratedUrlMap.get(rawUrl) || (await promoteLocalUploadToDrive(rawUrl, actorName));
        if (promoted !== rawUrl) {
          migratedUrlMap.set(rawUrl, promoted);
        }
        return promoted;
      }
      return rawUrl;
    };

    const updatedQuestions: Question[] = [];
    for (const q of db.questions) {
      let changed = false;
      const nextImageUrl = await migrateAnyUrl(q.imageUrl);
      if (nextImageUrl !== q.imageUrl) changed = true;

      const nextVideoUrl = await migrateAnyUrl(q.videoUrl);
      if (nextVideoUrl !== q.videoUrl) changed = true;

      const nextOptions = await Promise.all(
        (q.options || []).map(async (opt) => {
          if (!opt.imageUrl) return opt;
          const nextOptImg = await migrateAnyUrl(opt.imageUrl);
          if (nextOptImg !== opt.imageUrl) {
            changed = true;
            return { ...opt, imageUrl: nextOptImg };
          }
          return opt;
        })
      );
      if (changed) {
        updatedQuestions.push({
          ...q,
          imageUrl: nextImageUrl,
          videoUrl: nextVideoUrl,
          options: nextOptions,
        });
      }
    }
    if (updatedQuestions.length > 0) {
      await upsertQuestionsBatch(updatedQuestions);
    }

    const currentSettings = await getSiteSettings();
    const nextLogo = (await migrateAnyUrl(currentSettings.logoUrl)) ?? currentSettings.logoUrl;
    const nextBg =
      (await migrateAnyUrl(currentSettings.backgroundImageUrl)) ??
      currentSettings.backgroundImageUrl;
    if (nextLogo !== currentSettings.logoUrl || nextBg !== currentSettings.backgroundImageUrl) {
      await saveSiteSettings({
        ...currentSettings,
        logoUrl: nextLogo,
        backgroundImageUrl: nextBg,
        updatedAt: new Date().toISOString(),
      });
    }

    if (syncedCount > 0 || updatedQuestions.length > 0) {
      invalidateGasListCache();
    }
    return {
      syncedCount,
      migratedQuestionsCount: updatedQuestions.length,
      warning: firstGasError,
    };
  })();

  try {
    return await autoSyncInFlight;
  } finally {
    autoSyncInFlight = null;
  }
}

async function maybeAutoSyncPendingMedia(
  actorName: string,
  options?: { force?: boolean }
): Promise<{
  syncedCount: number;
  migratedQuestionsCount: number;
  warning?: string;
}> {
  const gasCfg = await getGasConfig({ forceFresh: Boolean(options?.force) });
  if (!gasCfg.webappUrl || !isSafeHttpsUrl(gasCfg.webappUrl)) {
    return { syncedCount: 0, migratedQuestionsCount: 0 };
  }
  try {
    if (new URL(gasCfg.webappUrl).pathname.endsWith('/dev')) {
      return { syncedCount: 0, migratedQuestionsCount: 0 };
    }
  } catch {
    return { syncedCount: 0, migratedQuestionsCount: 0 };
  }

  if (!options?.force && Date.now() - lastAutoSyncAttemptAt < AUTO_SYNC_COOLDOWN_MS) {
    return { syncedCount: 0, migratedQuestionsCount: 0 };
  }

  const db = await loadDb();
  const hasPendingAsset = db.driveAssets.some((a) => {
    if (a.url.startsWith('/uploads/')) return true;
    const dId = a.driveFileId || extractGoogleDriveFileId(a.driveUrl || a.url);
    return Boolean(dId && (a.url !== toProxyDriveUrl(dId) || a.source !== 'google_drive_gas'));
  });
  const hasPendingQuestionUrl = db.questions.some(
    (q) =>
      q.imageUrl?.startsWith('/uploads/') ||
      q.videoUrl?.startsWith('/uploads/') ||
      q.options?.some((o) => o.imageUrl?.startsWith('/uploads/'))
  );

  if (!hasPendingAsset && !hasPendingQuestionUrl) {
    return { syncedCount: 0, migratedQuestionsCount: 0 };
  }

  lastAutoSyncAttemptAt = Date.now();
  return syncAllLocalMediaToDrive(actorName);
}

function shuffleArray<T>(items: T[]): T[] {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function redactSubmissionForStudent(s: SubmissionRecord): SubmissionRecord {
  return {
    ...s,
    totalPointsEarned: 0,
    totalPointsMax: 0,
    finalScore: 0,
    predicate: 'Cukup',
    domainBreakdown: [],
    gradedItems: [],
  };
}

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function sanitizeAnswersMap(raw: unknown): Record<string, StudentAnswerPayload> {
  const result: Record<string, StudentAnswerPayload> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || UNSAFE_KEYS.has(key) || !val || typeof val !== 'object' || Array.isArray(val)) {
      continue;
    }
    const obj = val as Record<string, unknown>;
    const clean: StudentAnswerPayload = { questionId: key };
    if (typeof obj.selectedOptionId === 'string') {
      clean.selectedOptionId = obj.selectedOptionId;
    }
    if (Array.isArray(obj.selectedOptionIds)) {
      clean.selectedOptionIds = obj.selectedOptionIds.filter(
        (id): id is string => typeof id === 'string'
      );
    }
    if (obj.categoryAnswers && typeof obj.categoryAnswers === 'object' && !Array.isArray(obj.categoryAnswers)) {
      const cat: Record<string, 'A' | 'B'> = {};
      for (const [optId, side] of Object.entries(obj.categoryAnswers as Record<string, unknown>)) {
        if (!UNSAFE_KEYS.has(optId) && (side === 'A' || side === 'B')) {
          cat[optId] = side;
        }
      }
      clean.categoryAnswers = cat;
    }
    if (typeof obj.shortAnswerText === 'string') {
      clean.shortAnswerText = obj.shortAnswerText.slice(0, 1000);
    }
    if (typeof obj.essayText === 'string') {
      clean.essayText = obj.essayText.slice(0, 20000);
    }
    result[key] = clean;
  }
  return result;
}

function sanitizeFlaggedMap(raw: unknown): Record<string, boolean> {
  const result: Record<string, boolean> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return result;
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!key || UNSAFE_KEYS.has(key)) continue;
    if (val === true) result[key] = true;
  }
  return result;
}

function countAnsweredQuestions(answers: Record<string, StudentAnswerPayload> | undefined): number {
  if (!answers) return 0;
  let count = 0;
  for (const ans of Object.values(answers)) {
    if (!ans) continue;
    const hasPg = Boolean(ans.selectedOptionId);
    const hasPgk = Array.isArray(ans.selectedOptionIds) && ans.selectedOptionIds.length > 0;
    const hasKat =
      ans.categoryAnswers &&
      Object.values(ans.categoryAnswers).some((v) => v === 'A' || v === 'B');
    const hasIsian = Boolean(ans.shortAnswerText && ans.shortAnswerText.trim().length > 0);
    const hasEssay = Boolean(ans.essayText && ans.essayText.trim().length > 0);
    if (hasPg || hasPgk || hasKat || hasIsian || hasEssay) {
      count += 1;
    }
  }
  return count;
}

function toSafeQuestion(
  q: Question,
  orderedOptions: Question['options']
): SafeQuestion {
  return {
    id: q.id,
    assessmentId: q.assessmentId,
    orderNumber: q.orderNumber,
    type: q.type,
    domain: q.domain,
    cognitiveLevel: q.cognitiveLevel,
    stimulusTitle: q.stimulusTitle,
    stimulusPassage: q.stimulusPassage,
    imageUrl: toServedMediaUrl(q.imageUrl),
    imageCaption: q.imageCaption,
    videoUrl: toServedMediaUrl(q.videoUrl),
    videoCaption: q.videoCaption,
    prompt: q.prompt,
    options: (orderedOptions || []).map((opt) =>
      opt.imageUrl ? { ...opt, imageUrl: toServedMediaUrl(opt.imageUrl) } : opt
    ),
    categoryLabels:
      q.type === 'pgk_kategori'
        ? q.categoryLabels ||
          q.options?.find((o) => Array.isArray(o.categoryPair))?.categoryPair || [
            'Sesuai',
            'Tidak Sesuai',
          ]
        : undefined,
    maxPoints: q.maxPoints,
  };
}

async function prepareSessionQuestionsAndDraft(params: {
  assessment: Assessment;
  rawQuestions: Question[];
  student: SessionUser;
  existingDraft: ExamDraft | null;
}): Promise<{ safeQuestions: SafeQuestion[]; draft: ExamDraft }> {
  const { assessment, rawQuestions, student, existingDraft } = params;
  const sortedBase = [...rawQuestions].sort((a, b) => a.orderNumber - b.orderNumber);
  const qById = new Map(sortedBase.map((q) => [q.id, q]));

  let orderedQuestions: Question[];
  const optionOrders: Record<string, string[]> = { ...(existingDraft?.optionOrders || {}) };

  if (existingDraft && Array.isArray(existingDraft.questionOrder) && existingDraft.questionOrder.length > 0) {
    const seen = new Set<string>();
    orderedQuestions = [];
    for (const qId of existingDraft.questionOrder) {
      const found = qById.get(qId);
      if (found && !seen.has(found.id)) {
        seen.add(found.id);
        orderedQuestions.push(found);
      }
    }
    for (const q of sortedBase) {
      if (!seen.has(q.id)) {
        orderedQuestions.push(q);
      }
    }
  } else {
    orderedQuestions = assessment.shuffleQuestions ? shuffleArray(sortedBase) : sortedBase;
  }

  const safeQuestions: SafeQuestion[] = orderedQuestions.map((q) => {
    let opts = q.options || [];
    const savedOptIds = optionOrders[q.id];
    if (Array.isArray(savedOptIds) && savedOptIds.length > 0) {
      const optMap = new Map(opts.map((o) => [o.id, o]));
      const seenOpt = new Set<string>();
      const reordered: Question['options'] = [];
      for (const oid of savedOptIds) {
        const found = optMap.get(oid);
        if (found && !seenOpt.has(found.id)) {
          seenOpt.add(found.id);
          reordered.push(found);
        }
      }
      for (const o of opts) {
        if (!seenOpt.has(o.id)) reordered.push(o);
      }
      opts = reordered;
    } else if (assessment.shuffleQuestions && q.type === 'pg' && opts.length > 1) {
      opts = shuffleArray(opts);
      optionOrders[q.id] = opts.map((o) => o.id);
    }
    return toSafeQuestion(q, opts);
  });

  if (existingDraft) {
    const needsOrderSync =
      existingDraft.questionOrder.length === 0 && orderedQuestions.length > 0;
    if (needsOrderSync) {
      const updated = await upsertExamDraft({
        ...existingDraft,
        questionOrder: orderedQuestions.map((q) => q.id),
        optionOrders,
        updatedAt: new Date().toISOString(),
      });
      return { safeQuestions, draft: updated };
    }
    return { safeQuestions, draft: existingDraft };
  }

  const nowIso = new Date().toISOString();
  const initialDurationSec = Math.max(1, Number(assessment.durationMinutes) || 45) * 60;
  const freshDraft: ExamDraft = {
    id: `${assessment.id}__${student.identifier}`,
    assessmentId: assessment.id,
    studentId: student.id,
    studentNisn: student.identifier,
    startedAt: nowIso,
    updatedAt: nowIso,
    questionOrder: orderedQuestions.map((q) => q.id),
    optionOrders,
    currentIndex: 0,
    remainingSeconds: initialDurationSec,
    violationCount: 0,
    answers: {},
    flagged: {},
  };
  await upsertExamDraft(freshDraft);
  return { safeQuestions, draft: freshDraft };
}

export function createApiApp(): express.Express {
  ensureUploadsDir();
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '60mb' }));

  // Lightweight gzip compression for JSON API payloads >= 1 KB
  app.use('/api', (req, res, next) => {
    const acceptEncoding = String(req.headers['accept-encoding'] || '');
    if (!acceptEncoding.includes('gzip')) {
      return next();
    }
    const origJson = res.json.bind(res);
    res.json = ((body: unknown) => {
      const jsonStr = JSON.stringify(body);
      if (jsonStr.length < 1024) {
        return origJson(body);
      }
      zlib.gzip(Buffer.from(jsonStr, 'utf-8'), (err, compressed) => {
        if (err || res.headersSent) {
          return origJson(body);
        }
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Encoding', 'gzip');
        res.setHeader('Vary', 'Accept-Encoding');
        res.send(compressed);
      });
      return res;
    }) as typeof res.json;
    next();
  });

  app.use(
    '/media',
    express.static(path.resolve(process.cwd(), 'public', 'media'), {
      maxAge: '7d',
      etag: true,
    })
  );

  // Public same-origin Google Drive media proxy so all student/teacher devices
  // can load Drive-hosted images/videos seamlessly without Gmail login.
  app.get('/api/media/gdrive/:fileId', async (req, res) => {
    try {
      const fileId = String(req.params.fileId || '').trim();
      if (!isValidDriveFileId(fileId)) {
        return res.status(400).json({ error: 'ID berkas Google Drive tidak valid.' });
      }
      const media = await fetchDriveFileBuffer(fileId);
      if (!media) {
        return res.status(404).json({ error: 'Berkas media Google Drive tidak ditemukan.' });
      }
      res.setHeader('Content-Type', media.mimeType || 'application/octet-stream');
      res.setHeader('Cache-Control', 'public, max-age=604800');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      return res.send(media.buffer);
    } catch {
      return res.status(404).json({ error: 'Berkas media Google Drive tidak ditemukan.' });
    }
  });

  // Resilient multi-device /uploads handler: serve local disk if present, otherwise
  // recover from Google Drive (via Drive CDN or GAS owner proxy) and cache locally.
  app.get('/uploads/:filename', async (req, res, next) => {
    try {
      const safeFile = path.basename(String(req.params.filename || ''));
      if (!safeFile) {
        return res.status(404).json({ error: 'Berkas media tidak ditemukan.' });
      }
      ensureUploadsDir();
      const destPath = path.resolve(UPLOADS_DIR, safeFile);
      if (!destPath.startsWith(UPLOADS_DIR + path.sep)) {
        return res.status(400).json({ error: 'Nama berkas tidak valid.' });
      }
      if (fs.existsSync(destPath)) {
        return next();
      }

      const db = await loadDb();
      const asset = db.driveAssets.find(
        (d) => d.url === `/uploads/${safeFile}` || d.name === safeFile
      );
      const driveId =
        asset?.driveFileId || extractGoogleDriveFileId(asset?.driveUrl || asset?.url || '');
      if (driveId) {
        const media = await fetchDriveFileBuffer(driveId, asset?.driveUrl);
        if (media) {
          try {
            fs.writeFileSync(destPath, media.buffer);
          } catch {
            // Ignore cache write errors
          }
          res.setHeader(
            'Content-Type',
            media.mimeType || asset?.mimeType || guessMimeTypeFromFilename(safeFile)
          );
          res.setHeader('Cache-Control', 'public, max-age=604800');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          return res.send(media.buffer);
        }
      }

      return res.status(404).json({ error: 'Berkas media tidak ditemukan.' });
    } catch {
      return res.status(404).json({ error: 'Berkas media tidak ditemukan.' });
    }
  });

  app.use(
    '/uploads',
    express.static(UPLOADS_DIR, {
      maxAge: '7d',
      etag: true,
    })
  );
  app.use(
    '/src/assets',
    express.static(path.resolve(process.cwd(), 'src', 'assets'), {
      maxAge: '7d',
      etag: true,
    })
  );

  app.get('/api/health', (_req, res) => {
    res.json({ ok: true, service: 'cbt-mi-maarif-al-ihsan-soborejo' });
  });

  app.post('/api/cache/refresh', requireRoles('admin', 'guru'), async (_req, res) => {
    invalidateDbCache();
    invalidateGasListCache();
    await loadDb({ forceFresh: true });
    res.json({ ok: true });
  });

  app.get('/api/integrations/status', requireRoles('admin'), async (_req, res) => {
    try {
      const status = await getDetailedIntegrationStatus();
      res.json({
        status,
        supabaseSql: SUPABASE_SQL_SCHEMA,
        gasCode: GOOGLE_APPS_SCRIPT_CODE,
      });
    } catch {
      res.json({
        status: getIntegrationStatus(),
        supabaseSql: SUPABASE_SQL_SCHEMA,
        gasCode: GOOGLE_APPS_SCRIPT_CODE,
      });
    }
  });

  app.put('/api/integrations/gas', requireRoles('admin'), async (req, res) => {
    try {
      const { webappUrl, folderId, secret, clearSecret, resetToEnv } = req.body as {
        webappUrl?: string;
        folderId?: string;
        secret?: string;
        clearSecret?: boolean;
        resetToEnv?: boolean;
      };

      const trimmedUrl = typeof webappUrl === 'string' ? webappUrl.trim() : undefined;
      if (trimmedUrl) {
        let validHttps = false;
        let isDevUrl = false;
        try {
          const parsed = new URL(trimmedUrl);
          validHttps = parsed.protocol === 'https:';
          isDevUrl = parsed.pathname.endsWith('/dev');
        } catch {
          validHttps = false;
        }
        if (!validHttps) {
          return res.status(400).json({
            error: 'URL WebApp Google Apps Script harus berupa alamat https:// yang valid (biasanya berakhiran /exec).',
          });
        }
        if (isDevUrl) {
          return res.status(400).json({
            error:
              'URL WebApp berakhiran /dev adalah URL uji coba pribadi dan tidak dapat dipakai oleh akun/perangkat lain. Gunakan URL Deploy produksi yang berakhiran /exec.',
          });
        }
      }

      const saved = await saveGasConfig({
        webappUrl: trimmedUrl,
        folderId: typeof folderId === 'string' ? folderId.trim() : undefined,
        secret: typeof secret === 'string' ? secret.trim() : undefined,
        clearSecret: Boolean(clearSecret),
        resetToEnv: Boolean(resetToEnv),
      });
      invalidateGasListCache();
      lastAutoSyncAttemptAt = 0;

      // Auto-sync any pending local /uploads/... media as soon as Admin connects GAS
      let autoSyncedCount = 0;
      let migratedQuestionsCount = 0;
      let autoSyncWarning: string | undefined;
      if (!resetToEnv && saved.config.webappUrl) {
        const autoSync = await maybeAutoSyncPendingMedia('Auto-Sync GAS', { force: true });
        autoSyncedCount = autoSync.syncedCount;
        migratedQuestionsCount = autoSync.migratedQuestionsCount;
        autoSyncWarning = autoSync.warning;
      }

      const status = await getDetailedIntegrationStatus();
      res.json({
        ok: true,
        status,
        savedToSupabase: saved.savedToSupabase,
        warning: saved.warning || autoSyncWarning || null,
        autoSyncedCount,
        migratedQuestionsCount,
      });
    } catch (err) {
      console.error('Save GAS config error:', err);
      res.status(500).json({ error: 'Gagal menyimpan pengaturan Google Apps Script.' });
    }
  });

  app.post('/api/integrations/test-supabase', requireRoles('admin'), async (_req, res) => {
    try {
      const result = await testSupabaseConnection();
      const status = await getDetailedIntegrationStatus();
      res.json({ result, status });
    } catch {
      res.status(500).json({ error: 'Gagal menguji koneksi Supabase.' });
    }
  });

  const runGasCheck = async (override?: {
    webappUrl?: string;
    folderId?: string;
    secret?: string;
  }): Promise<GasTestResult> => {
    const started = Date.now();
    const cfg = await getGasConfig({ forceFresh: true });
    const gasUrl = (override?.webappUrl !== undefined ? override.webappUrl : cfg.webappUrl).trim();
    const gasFolderId = (
      override?.folderId !== undefined ? override.folderId : cfg.folderId
    ).trim();
    const gasSecret = (
      override?.secret !== undefined && override.secret.trim().length > 0
        ? override.secret
        : cfg.secret
    ).trim();

    if (!gasUrl) {
      return {
        configured: false,
        reachable: false,
        latencyMs: Date.now() - started,
        webappUrl: null,
        folderId: gasFolderId || null,
        fileCount: null,
        error: 'URL WebApp Google Apps Script belum diisi.',
      };
    }

    try {
      const url = new URL(gasUrl);
      if (url.protocol !== 'https:') {
        return {
          configured: true,
          reachable: false,
          latencyMs: Date.now() - started,
          webappUrl: gasUrl,
          folderId: gasFolderId || null,
          fileCount: null,
          error: 'URL WebApp GAS wajib menggunakan protokol https://.',
        };
      }
      if (url.pathname.endsWith('/dev')) {
        return {
          configured: true,
          reachable: false,
          latencyMs: Date.now() - started,
          webappUrl: gasUrl,
          folderId: gasFolderId || null,
          fileCount: null,
          error:
            'URL GAS berakhiran /dev hanya aktif di browser pemilik dan akan gagal di akun/perangkat lain. Ganti dengan URL Deploy produksi berakhiran /exec.',
        };
      }
      url.searchParams.set('action', 'list');
      if (gasFolderId) url.searchParams.set('folderId', gasFolderId);
      if (gasSecret) url.searchParams.set('secret', gasSecret);
      const getOutcome = await fetchGasWithDiagnostics<{
        ok?: boolean;
        folderId?: string;
        files?: DriveAsset[];
        error?: string;
      }>(url.toString(), { method: 'GET' });
      const latencyMs = Date.now() - started;

      if (!getOutcome.json) {
        return {
          configured: true,
          reachable: false,
          latencyMs,
          webappUrl: gasUrl,
          folderId: gasFolderId || null,
          fileCount: null,
          error:
            getOutcome.nonJsonError ||
            `HTTP ${getOutcome.status} dari server Google Apps Script.`,
        };
      }

      const json = getOutcome.json;
      if (!json.ok) {
        return {
          configured: true,
          reachable: false,
          latencyMs,
          webappUrl: gasUrl,
          folderId: gasFolderId || null,
          fileCount: null,
          error: formatGasFailureMessage(json.error),
        };
      }

      // Also verify doPost (used for image uploads) without creating a file in Drive
      const postOutcome = await fetchGasWithDiagnostics<{
        ok?: boolean;
        folderId?: string;
        error?: string;
      }>(gasUrl, {
        method: 'POST',
        body: JSON.stringify({
          action: 'ping',
          secret: gasSecret,
          folderId: gasFolderId || undefined,
        }),
      });
      if (!postOutcome.json) {
        return {
          configured: true,
          reachable: false,
          latencyMs: Date.now() - started,
          webappUrl: gasUrl,
          folderId: json.folderId || gasFolderId || null,
          fileCount: Array.isArray(json.files) ? json.files.length : 0,
          error: `Baca daftar Drive berhasil, namun endpoint unggah (doPost) gagal: ${
            postOutcome.nonJsonError || `HTTP ${postOutcome.status}`
          }`,
        };
      }
      if (
        !postOutcome.json.ok &&
        postOutcome.json.error &&
        postOutcome.json.error !== 'Unknown action'
      ) {
        return {
          configured: true,
          reachable: false,
          latencyMs: Date.now() - started,
          webappUrl: gasUrl,
          folderId: json.folderId || gasFolderId || null,
          fileCount: Array.isArray(json.files) ? json.files.length : 0,
          error: `Baca daftar Drive berhasil, namun uji POST unggah ditolak: ${formatGasFailureMessage(
            postOutcome.json.error
          )}`,
        };
      }

      return {
        configured: true,
        reachable: true,
        latencyMs: Date.now() - started,
        webappUrl: gasUrl,
        folderId: json.folderId || postOutcome.json.folderId || gasFolderId || null,
        fileCount: Array.isArray(json.files) ? json.files.length : 0,
        error: null,
      };
    } catch (err) {
      return {
        configured: true,
        reachable: false,
        latencyMs: Date.now() - started,
        webappUrl: gasUrl,
        folderId: gasFolderId || null,
        fileCount: null,
        error: err instanceof Error ? err.message : 'Gagal menghubungi WebApp Google Apps Script.',
      };
    }
  };

  app.post('/api/integrations/test-gas', requireRoles('admin'), async (req, res) => {
    try {
      const body = (req.body || {}) as {
        webappUrl?: string;
        folderId?: string;
        secret?: string;
      };
      const result = await runGasCheck({
        webappUrl: typeof body.webappUrl === 'string' ? body.webappUrl : undefined,
        folderId: typeof body.folderId === 'string' ? body.folderId : undefined,
        secret: typeof body.secret === 'string' ? body.secret : undefined,
      });
      const status = await getDetailedIntegrationStatus();
      res.json({
        result,
        status: {
          ...status,
          gasFolderId: result.folderId || status.gasFolderId,
        },
      });
    } catch {
      res.status(500).json({ error: 'Gagal menguji koneksi Google Apps Script.' });
    }
  });

  app.post('/api/integrations/test', requireRoles('admin'), async (_req, res) => {
    try {
      const [supabaseResult, gasResult] = await Promise.all([
        testSupabaseConnection(),
        runGasCheck(),
      ]);
      const status = await getDetailedIntegrationStatus();
      res.json({
        status: { ...status, gasFolderId: gasResult.folderId || status.gasFolderId },
        supabaseResult,
        gasResult,
        gasReachable: gasResult.reachable,
        gasError: gasResult.error,
      });
    } catch {
      res.status(500).json({ error: 'Gagal menguji koneksi integrasi.' });
    }
  });

  // Site & Landing Page Settings (Public read for LoginPage, Admin-only write)
  app.get('/api/settings', async (_req, res) => {
    try {
      const settings = await getSiteSettings();
      res.json({
        settings: {
          ...settings,
          logoUrl: toServedMediaUrl(settings.logoUrl) ?? '',
          backgroundImageUrl: toServedMediaUrl(settings.backgroundImageUrl) ?? '',
        },
      });
    } catch (err) {
      console.error('Get settings error:', err);
      res.json({ settings: DEFAULT_SITE_SETTINGS });
    }
  });

  app.put('/api/settings', requireRoles('admin'), async (req: AuthedRequest, res) => {
    try {
      const body = req.body as Partial<SiteSettings> & { reset?: boolean };
      if (body.reset) {
        const saved = await saveSiteSettings({ ...DEFAULT_SITE_SETTINGS });
        return res.json({ settings: saved });
      }
      const current = await getSiteSettings();
      const actorName = req.authUser?.name || 'Administrator';
      const safeLogoUrl =
        body.logoUrl !== undefined
          ? (await normalizeMediaUrl(String(body.logoUrl), actorName, 'logo')) ?? ''
          : current.logoUrl;
      const safeBgUrl =
        body.backgroundImageUrl !== undefined
          ? (await normalizeMediaUrl(String(body.backgroundImageUrl), actorName, 'bg')) ?? ''
          : current.backgroundImageUrl;
      const saved = await saveSiteSettings({
        ...current,
        appName:
          body.appName !== undefined
            ? String(body.appName).trim() || DEFAULT_SITE_SETTINGS.appName
            : current.appName,
        schoolName:
          body.schoolName !== undefined
            ? String(body.schoolName).trim() || DEFAULT_SITE_SETTINGS.schoolName
            : current.schoolName,
        tagline: body.tagline !== undefined ? String(body.tagline).trim() : current.tagline,
        eyebrowText:
          body.eyebrowText !== undefined ? String(body.eyebrowText).trim() : current.eyebrowText,
        heroTitle:
          body.heroTitle !== undefined
            ? String(body.heroTitle).trim() || DEFAULT_SITE_SETTINGS.heroTitle
            : current.heroTitle,
        heroSubtitle:
          body.heroSubtitle !== undefined ? String(body.heroSubtitle).trim() : current.heroSubtitle,
        loginHeading:
          body.loginHeading !== undefined
            ? String(body.loginHeading).trim() || DEFAULT_SITE_SETTINGS.loginHeading
            : current.loginHeading,
        logoUrl: safeLogoUrl,
        backgroundImageUrl: safeBgUrl,
        showQuickDemo: false,
        updatedAt: new Date().toISOString(),
      });
      res.json({ settings: saved });
    } catch (err) {
      console.error('Save settings error:', err);
      res.status(500).json({ error: 'Gagal menyimpan pengaturan halaman awal.' });
    }
  });

  // First-run Administrator Bootstrap (self-locking once an admin exists or ADMIN_PASSCODE is configured)
  app.get('/api/auth/bootstrap-status', async (_req, res) => {
    try {
      const hasAdmin = await hasAnyAdminAccount();
      res.json({ needsAdminSetup: !hasAdmin });
    } catch {
      res.json({ needsAdminSetup: false });
    }
  });

  app.post('/api/auth/bootstrap-admin', async (req, res) => {
    try {
      const hasAdmin = await hasAnyAdminAccount();
      if (hasAdmin) {
        return res.status(409).json({
          error: 'Akun Administrator sudah diaktifkan. Silakan masuk melalui formulir login.',
        });
      }

      const { username, name, title, password } = req.body as {
        username?: string;
        name?: string;
        title?: string;
        password?: string;
      };
      const cleanUsername = String(username || '').trim();
      const cleanName = String(name || '').trim();
      const cleanPassword = String(password || '').trim();
      const cleanTitle = String(title || 'Administrator Utama & Kepala Proktor').trim();

      if (!cleanUsername || !cleanName || cleanPassword.length < 6) {
        return res.status(400).json({
          error: 'Username, nama lengkap, dan kata sandi minimal 6 karakter wajib diisi.',
        });
      }

      const created = await upsertStaff({
        id: `adm-${Date.now()}`,
        username: cleanUsername,
        name: cleanName,
        title: cleanTitle,
        role: 'admin',
        subjectArea: 'Manajemen Madrasah',
        password: cleanPassword,
      });

      const session: SessionUser = {
        id: created.id,
        role: 'admin',
        identifier: created.username,
        name: created.name,
        title: created.title,
        subjectArea: created.subjectArea,
      };
      const token = signSessionToken(session);
      setSessionCookie(req, res, token);
      return res.json({ user: session, token });
    } catch (err) {
      console.error('Bootstrap admin error:', err);
      return res.status(500).json({ error: 'Gagal mengaktifkan akun Administrator pertama.' });
    }
  });

  // Restore active browser session from HttpOnly cookie (or Bearer token)
  app.get('/api/auth/session', async (req, res) => {
    try {
      const { token, source } = extractRequestToken(req);
      if (!token) {
        return res.json({ authenticated: false, user: null });
      }
      const verified = verifySessionToken(token);
      if (!verified) {
        if (source === 'cookie') clearSessionCookie(req, res);
        return res.json({ authenticated: false, user: null });
      }
      const liveUser = await resolveLiveSessionUser(verified);
      if (!liveUser) {
        if (source === 'cookie') clearSessionCookie(req, res);
        return res.json({ authenticated: false, user: null });
      }
      const freshToken = signSessionToken(liveUser);
      setSessionCookie(req, res, freshToken);
      return res.json({ authenticated: true, user: liveUser, token: freshToken });
    } catch (err) {
      console.error('Restore session error:', err);
      return res.json({ authenticated: false, user: null });
    }
  });

  app.post('/api/auth/logout', (req, res) => {
    const { source } = extractRequestToken(req);
    if (source === 'cookie' && !verifyCookieMutationOrigin(req)) {
      return res.status(403).json({ error: 'Permintaan lintas-sumber ditolak untuk keamanan sesi.' });
    }
    clearSessionCookie(req, res);
    return res.json({ ok: true });
  });

  // Authentication for 3 roles: student, guru, admin (auto-detect + env passcode override)
  app.post('/api/auth/login', async (req, res) => {
    try {
      const { role, identifier, secret } = req.body as {
        role?: 'student' | 'guru' | 'admin' | 'auto';
        identifier: string;
        secret: string;
      };
      const cleanId = (identifier || '').trim();
      const cleanSecret = (secret || '').trim();

      if (!cleanId || !cleanSecret) {
        return res.status(400).json({ error: 'Identitas dan kata sandi/PIN wajib diisi.' });
      }

      const envAdminPasscode = (process.env.ADMIN_PASSCODE || '').trim();
      const envAdminUsername = (process.env.ADMIN_USERNAME || 'admin').trim();

      const respondWithSession = (session: SessionUser) => {
        const token = signSessionToken(session);
        setSessionCookie(req, res, token);
        return res.json({ user: session, token });
      };

      if (
        envAdminPasscode &&
        (!role || role === 'auto' || role === 'admin') &&
        cleanId.toLowerCase() === envAdminUsername.toLowerCase() &&
        verifyPassword(cleanSecret, envAdminPasscode)
      ) {
        const session: SessionUser = {
          id: 'adm-env',
          role: 'admin',
          identifier: envAdminUsername,
          name: 'Administrator Madrasah',
          title: 'Administrator Utama',
          subjectArea: 'Manajemen Madrasah',
        };
        return respondWithSession(session);
      }

      if (role === 'student') {
        const student = await authenticateStudent(cleanId, cleanSecret);
        if (!student) {
          return res.status(401).json({
            error: 'NISN atau PIN peserta tidak sesuai. Periksa kembali kartu peserta ujian Anda.',
          });
        }
        const session: SessionUser = {
          id: student.id,
          role: 'student',
          identifier: student.nisn,
          name: student.name,
          className: student.className,
        };
        return respondWithSession(session);
      }

      const db = await loadDb();

      if (!role || role === 'auto') {
        const student = await authenticateStudent(cleanId, cleanSecret);
        if (student) {
          const session: SessionUser = {
            id: student.id,
            role: 'student',
            identifier: student.nisn,
            name: student.name,
            className: student.className,
          };
          return respondWithSession(session);
        }

        const staff = db.admins.find(
          (a) =>
            a.username.toLowerCase() === cleanId.toLowerCase() &&
            verifyPassword(cleanSecret, a.password)
        );
        if (staff) {
          const session: SessionUser = {
            id: staff.id,
            role: staff.role,
            identifier: staff.username,
            name: staff.name,
            title: staff.title,
            subjectArea: staff.subjectArea,
          };
          return respondWithSession(session);
        }

        return res.status(401).json({
          error: 'NISN/Username atau PIN/Kata Sandi tidak sesuai. Periksa kembali akun Anda.',
        });
      }

      if (role === 'guru' || role === 'admin') {
        const staff = db.admins.find(
          (a) =>
            a.username.toLowerCase() === cleanId.toLowerCase() &&
            verifyPassword(cleanSecret, a.password) &&
            a.role === role
        );
        if (!staff) {
          return res.status(401).json({
            error:
              role === 'admin'
                ? 'Username atau kata sandi Administrator tidak valid.'
                : 'Username atau kata sandi Guru Pengampu tidak valid.',
          });
        }
        const session: SessionUser = {
          id: staff.id,
          role: staff.role,
          identifier: staff.username,
          name: staff.name,
          title: staff.title,
          subjectArea: staff.subjectArea,
        };
        return respondWithSession(session);
      }

      return res.status(400).json({ error: 'Peran login tidak dikenali.' });
    } catch (err) {
      console.error('Login error:', err);
      return res.status(500).json({ error: 'Gagal memproses login.' });
    }
  });

  // Assessments listing (scoped strictly by verified session user)
  app.get('/api/assessments', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const authUser = req.authUser!;
      const db = await loadDb({ forceFresh: true });

      let assessments = db.assessments;
      if (authUser.role === 'student') {
        const studentRecord = db.students.find((s) => s.nisn === authUser.identifier);
        const studentClass = studentRecord?.className || authUser.className || '';
        const gradeMatch = studentClass.match(/Kelas\s*(\d+)/i);
        const studentGradeToken = gradeMatch ? `Kelas ${gradeMatch[1]}` : '';
        assessments = db.assessments.filter((a) => {
          if (a.status !== 'active') return false;
          if (!studentGradeToken || a.gradeLevel === 'Semua Kelas') return true;
          return a.gradeLevel.toLowerCase().includes(studentGradeToken.toLowerCase());
        });
      } else if (authUser.role === 'guru') {
        assessments = db.assessments.filter((a) => a.assignedTeacherId === authUser.id);
      }

      const enriched = assessments.map((a) => {
        const qList = db.questions.filter((q) => q.assessmentId === a.id);
        const subs = db.submissions.filter((s) => s.assessmentId === a.id);
        const mySubmission =
          authUser.role === 'student'
            ? subs.find((s) => s.studentNisn === authUser.identifier)
            : undefined;
        const myDraft =
          authUser.role === 'student' && !mySubmission
            ? db.examDrafts.find(
                (d) => d.assessmentId === a.id && d.studentNisn === authUser.identifier
              )
            : undefined;
        const { token: _t, ...safeAssessment } = a;
        return {
          ...(authUser.role === 'student' ? safeAssessment : a),
          questionCount: qList.length,
          submissionCount: subs.length,
          mySubmission: mySubmission ? redactSubmissionForStudent(mySubmission) : null,
          hasDraft: Boolean(myDraft),
          draftAnsweredCount: myDraft ? countAnsweredQuestions(myDraft.answers) : 0,
          draftRemainingSeconds: myDraft ? myDraft.remainingSeconds : null,
          draftUpdatedAt: myDraft ? myDraft.updatedAt : null,
        };
      });

      res.json({ assessments: enriched });
    } catch (err) {
      console.error('Get assessments error:', err);
      res.status(500).json({ error: 'Gagal memuat daftar asesmen.' });
    }
  });

  app.post('/api/assessments', requireRoles('admin'), async (req, res) => {
    try {
      const payload = req.body as Assessment;
      if (!payload.title || !payload.token || !payload.assignedTeacherId) {
        return res.status(400).json({
          error: 'Judul asesmen, token sesi, dan guru pengampu yang ditugaskan wajib diisi.',
        });
      }
      const db = await loadDb({ forceFresh: true });
      const teacher = db.admins.find(
        (a) => a.id === payload.assignedTeacherId && a.role === 'guru'
      );
      const result = await upsertAssessment({
        ...payload,
        id: payload.id || `asm-${Date.now()}`,
        token: payload.token.trim().toUpperCase(),
        assignedTeacherName: teacher?.name || payload.assignedTeacherName || 'Guru Pengampu',
        createdAt: payload.createdAt || new Date().toISOString(),
      });
      res.json(result);
    } catch (err) {
      console.error('Save assessment error:', err);
      res.status(500).json({ error: 'Gagal menyimpan jadwal penugasan asesmen.' });
    }
  });

  app.patch('/api/assessments/:id/status', requireRoles('admin'), async (req, res) => {
    try {
      const { status } = req.body as { status?: Assessment['status'] };
      if (status !== 'active' && status !== 'draft' && status !== 'archived') {
        return res.status(400).json({
          error: 'Status asesmen harus berupa "active", "draft", atau "archived".',
        });
      }

      const db = await loadDb({ forceFresh: true });
      const existing = db.assessments.find((a) => a.id === req.params.id);
      if (!existing) {
        return res.status(404).json({ error: 'Jadwal asesmen tidak ditemukan.' });
      }

      const result = await upsertAssessment({
        ...existing,
        status,
      });
      res.json(result);
    } catch (err) {
      console.error('Toggle assessment status error:', err);
      res.status(500).json({ error: 'Gagal memperbarui status aktif asesmen.' });
    }
  });

  app.delete('/api/assessments/:id', requireRoles('admin'), async (req, res) => {
    try {
      await deleteAssessmentById(String(req.params.id));
      res.json({ ok: true });
    } catch (err) {
      console.error('Delete assessment error:', err);
      res.status(500).json({ error: 'Gagal menghapus asesmen.' });
    }
  });

  // Verify exam token & serve safe questions (no answer keys!)
  app.post(
    '/api/assessments/:id/verify-token',
    requireRoles('student'),
    async (req: AuthedRequest, res) => {
      try {
        const { token } = req.body as { token: string };
        const studentNisn = req.authUser!.identifier;
        const db = await loadDb({ forceFresh: true });
        const assessment = db.assessments.find((a) => a.id === req.params.id);
        if (!assessment) {
          return res.status(404).json({ error: 'Asesmen tidak ditemukan.' });
        }
        if (assessment.status !== 'active') {
          return res.status(403).json({ error: 'Asesmen ini belum diaktifkan oleh proktor.' });
        }
        if (assessment.token.toUpperCase() !== (token || '').trim().toUpperCase()) {
          return res
            .status(401)
            .json({ error: 'Token sesi ujian salah. Silakan cek papan pengumuman proktor.' });
        }

        const existingSub = db.submissions.find(
          (s) => s.assessmentId === assessment.id && s.studentNisn === studentNisn
        );
        if (existingSub && existingSub.isLocked) {
          return res.status(423).json({
            error:
              'Sesi ujian Anda dikunci karena pelanggaran keamanan anti-kecurangan. Hubungi Guru atau Proktor untuk membuka kunci.',
          });
        }
        if (existingSub) {
          return res.status(409).json({
            error: 'Anda sudah menyelesaikan asesmen ini.',
            submission: redactSubmissionForStudent(existingSub),
          });
        }

        const existingDraft = await getExamDraft(assessment.id, studentNisn);
        const rawQuestions = db.questions.filter((q) => q.assessmentId === assessment.id);
        const { safeQuestions, draft } = await prepareSessionQuestionsAndDraft({
          assessment,
          rawQuestions,
          student: req.authUser!,
          existingDraft,
        });

        res.json({
          assessment,
          questions: safeQuestions,
          startedAt: draft.startedAt,
          draft,
        });
      } catch (err) {
        console.error('Verify token error:', err);
        res.status(500).json({ error: 'Gagal memverifikasi token asesmen.' });
      }
    }
  );

  // Resume an already-verified in-progress exam session without resetting progress
  app.post(
    '/api/assessments/:id/resume',
    requireRoles('student'),
    async (req: AuthedRequest, res) => {
      try {
        const studentNisn = req.authUser!.identifier;
        const db = await loadDb({ forceFresh: true });
        const assessment = db.assessments.find((a) => a.id === req.params.id);
        if (!assessment) {
          return res.status(404).json({ error: 'Asesmen tidak ditemukan.' });
        }
        if (assessment.status !== 'active') {
          return res.status(403).json({ error: 'Asesmen ini sedang tidak aktif.' });
        }

        const existingSub = db.submissions.find(
          (s) => s.assessmentId === assessment.id && s.studentNisn === studentNisn
        );
        if (existingSub && existingSub.isLocked) {
          return res.status(423).json({
            error:
              'Sesi ujian Anda dikunci karena pelanggaran keamanan anti-kecurangan. Hubungi Guru atau Proktor untuk membuka kunci.',
          });
        }
        if (existingSub) {
          return res.status(409).json({
            error: 'Anda sudah menyelesaikan asesmen ini.',
            submission: redactSubmissionForStudent(existingSub),
          });
        }

        const existingDraft = await getExamDraft(assessment.id, studentNisn);
        if (!existingDraft) {
          return res.status(404).json({
            error: 'Sesi ujian sebelumnya tidak ditemukan di server. Silakan masukkan token ujian dari pengawas.',
          });
        }

        const rawQuestions = db.questions.filter((q) => q.assessmentId === assessment.id);
        const { safeQuestions, draft } = await prepareSessionQuestionsAndDraft({
          assessment,
          rawQuestions,
          student: req.authUser!,
          existingDraft,
        });

        const { token: _t, ...safeAssessment } = assessment;
        res.json({
          assessment: safeAssessment,
          questions: safeQuestions,
          startedAt: draft.startedAt,
          draft,
        });
      } catch (err) {
        console.error('Resume exam error:', err);
        res.status(500).json({ error: 'Gagal melanjutkan sesi asesmen.' });
      }
    }
  );

  // Autosave student exam progress (answers, flagged questions, timer, position)
  app.put('/api/exam/draft', requireRoles('student'), async (req: AuthedRequest, res) => {
    try {
      const authUser = req.authUser!;
      const body = (req.body || {}) as {
        assessmentId?: unknown;
        startedAt?: unknown;
        currentIndex?: unknown;
        remainingSeconds?: unknown;
        violationCount?: unknown;
        answers?: unknown;
        flagged?: unknown;
      };

      const assessmentId = typeof body.assessmentId === 'string' ? body.assessmentId.trim() : '';
      if (!assessmentId) {
        return res.status(400).json({ error: 'ID asesmen wajib diisi.' });
      }

      let db = await loadDb();
      let assessment = db.assessments.find((a) => a.id === assessmentId);
      if (!assessment) {
        db = await loadDb({ forceFresh: true });
        assessment = db.assessments.find((a) => a.id === assessmentId);
      }
      if (!assessment) {
        return res.status(404).json({ error: 'Asesmen tidak ditemukan.' });
      }

      const existingSub = db.submissions.find(
        (s) => s.assessmentId === assessmentId && s.studentNisn === authUser.identifier
      );
      if (existingSub) {
        return res.status(409).json({ error: 'Asesmen ini sudah dikumpulkan.' });
      }

      const existingDraft = await getExamDraft(assessmentId, authUser.identifier);
      const maxDurationSec = Math.max(1, Number(assessment.durationMinutes) || 45) * 60;
      const rawRemaining = Number(body.remainingSeconds);
      const clampedRemaining = Number.isFinite(rawRemaining)
        ? Math.min(maxDurationSec, Math.max(0, Math.round(rawRemaining)))
        : existingDraft?.remainingSeconds ?? maxDurationSec;

      const rawIndex = Number(body.currentIndex);
      const questionCount = db.questions.filter((q) => q.assessmentId === assessmentId).length;
      const maxIndex = Math.max(0, questionCount - 1);
      const clampedIndex = Number.isFinite(rawIndex)
        ? Math.min(maxIndex, Math.max(0, Math.round(rawIndex)))
        : existingDraft?.currentIndex ?? 0;

      const incomingViolations = Number.isFinite(Number(body.violationCount))
        ? Math.max(0, Math.round(Number(body.violationCount)))
        : 0;
      const violationCount = Math.max(existingDraft?.violationCount || 0, incomingViolations);

      const cleanAnswers = sanitizeAnswersMap(body.answers);
      const cleanFlagged = sanitizeFlaggedMap(body.flagged);
      const nowIso = new Date().toISOString();

      const nextDraft: ExamDraft = {
        id: `${assessmentId}__${authUser.identifier}`,
        assessmentId,
        studentId: authUser.id,
        studentNisn: authUser.identifier,
        startedAt:
          existingDraft?.startedAt ||
          (typeof body.startedAt === 'string' && body.startedAt ? body.startedAt : nowIso),
        updatedAt: nowIso,
        questionOrder: existingDraft?.questionOrder || [],
        optionOrders: existingDraft?.optionOrders,
        currentIndex: clampedIndex,
        remainingSeconds: clampedRemaining,
        violationCount,
        answers: cleanAnswers,
        flagged: cleanFlagged,
      };

      await upsertExamDraft(nextDraft);
      res.json({ ok: true, updatedAt: nextDraft.updatedAt });
    } catch (err) {
      console.error('Autosave draft error:', err);
      res.status(500).json({ error: 'Gagal menyimpan progres jawaban.' });
    }
  });

  // Structural format template downloads (zero dummy student/exam state, pure format guide)
  app.get('/api/questions/import-template', (req, res) => {
    try {
      const format = String(req.query.format || 'xlsx').toLowerCase();
      if (format === 'csv') {
        const csv = buildCsvTemplateString();
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          'attachment; filename="Template_Bank_Soal_TUNTAS.csv"'
        );
        return res.send(csv);
      }
      if (format === 'txt') {
        const txt = buildTextTemplateString();
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader(
          'Content-Disposition',
          'attachment; filename="Template_Bank_Soal_TUNTAS.txt"'
        );
        return res.send(txt);
      }
      const buf = buildExcelTemplateBuffer();
      res.setHeader(
        'Content-Type',
        'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      );
      res.setHeader(
        'Content-Disposition',
        'attachment; filename="Template_Bank_Soal_TUNTAS.xlsx"'
      );
      return res.send(buf);
    } catch (err) {
      console.error('Template download error:', err);
      return res.status(500).json({ error: 'Gagal membuat template dokumen soal.' });
    }
  });

  app.post(
    '/api/questions/parse-document',
    requireRoles('guru'),
    async (req: AuthedRequest, res) => {
      try {
        const actorId = req.authUser!.id;
        const { assessmentId, fileName, base64Data, rawText } = req.body as {
          assessmentId: string;
          fileName?: string;
          base64Data?: string;
          rawText?: string;
        };

        if (!assessmentId) {
          return res.status(400).json({ error: 'ID asesmen tujuan wajib dipilih.' });
        }

        const db = await loadDb();
        const targetAsm = db.assessments.find((a) => a.id === assessmentId);
        if (!targetAsm) {
          return res.status(404).json({ error: 'Jadwal asesmen tidak ditemukan.' });
        }
        if (targetAsm.assignedTeacherId && targetAsm.assignedTeacherId !== actorId) {
          return res.status(403).json({
            error: `Akses ditolak: jadwal mapel ini ditugaskan kepada ${targetAsm.assignedTeacherName || 'guru lain'}.`,
          });
        }

        const existingCount = db.questions.filter((q) => q.assessmentId === assessmentId).length;
        const uploadedAssets: DriveAsset[] = [];

        if (rawText && rawText.trim().length > 0) {
          const drafts = parseStructuredText(rawText, existingCount + 1);
          return res.json({
            result: {
              format: 'TEKS',
              questions: drafts,
              embeddedImagesCount: 0,
              summary: summarizeParsedDrafts(drafts),
            },
            uploadedAssets,
          });
        }

        if (!fileName || !base64Data) {
          return res.status(400).json({ error: 'Berkas dokumen atau teks soal wajib disediakan.' });
        }

        const cleanBase64 = base64Data.includes(',') ? base64Data.split(',')[1] : base64Data;
        const buffer = Buffer.from(cleanBase64, 'base64');

        const embeddedGasErrors: string[] = [];
        const result = await parseQuestionsDocument({
          fileName,
          buffer,
          startingOrderNumber: existingCount + 1,
          onSaveEmbeddedImage: async (imgBase64, mimeType) => {
            const ext = mimeType.includes('png')
              ? 'png'
              : mimeType.includes('webp')
                ? 'webp'
                : mimeType.includes('gif')
                  ? 'gif'
                  : 'jpg';
            const imgName = `docx_img_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.${ext}`;
            const { asset, gasSynced, gasError } = await uploadMediaToDriveAndLocal({
              fileName: imgName,
              mimeType,
              base64Data: imgBase64,
              uploadedBy: req.authUser!.name,
              idPrefix: 'drv-imp',
            });
            if (!gasSynced && gasError && !embeddedGasErrors.includes(gasError)) {
              embeddedGasErrors.push(gasError);
            }
            uploadedAssets.push(asset);
            return asset.url;
          },
        });

        return res.json({
          result,
          uploadedAssets,
          gasSyncWarning:
            embeddedGasErrors.length > 0 ? embeddedGasErrors[0] : undefined,
        });
      } catch (err) {
        console.error('Parse document error:', err);
        return res.status(500).json({
          error:
            'Gagal membaca dokumen soal. Pastikan format file (.docx, .xlsx, .csv, .txt, .json) tidak rusak.',
        });
      }
    }
  );

  app.post('/api/questions/bulk', requireRoles('guru'), async (req: AuthedRequest, res) => {
    try {
      const actorId = req.authUser!.id;
      const { assessmentId, drafts, mode } = req.body as {
        assessmentId: string;
        drafts: ParsedQuestionDraft[];
        mode?: 'append' | 'replace';
      };

      if (!assessmentId || !Array.isArray(drafts) || drafts.length === 0) {
        return res.status(400).json({ error: 'Daftar butir soal hasil impor tidak boleh kosong.' });
      }

      const db = await loadDb();
      const targetAsm = db.assessments.find((a) => a.id === assessmentId);
      if (!targetAsm) {
        return res.status(404).json({ error: 'Jadwal asesmen tidak ditemukan.' });
      }
      if (targetAsm.assignedTeacherId && targetAsm.assignedTeacherId !== actorId) {
        return res.status(403).json({
          error: `Akses ditolak: jadwal mapel ini ditugaskan kepada ${targetAsm.assignedTeacherName || 'guru lain'}.`,
        });
      }

      if (mode === 'replace') {
        await deleteQuestionsByAssessmentId(assessmentId);
      }

      const authorName = req.authUser!.name || targetAsm.assignedTeacherName || 'Guru Pengampu';
      const preparedQuestions: Question[] = [];

      for (let i = 0; i < drafts.length; i++) {
        const q = convertDraftToQuestion(
          drafts[i],
          {
            assessmentId,
            authorId: actorId,
            authorName,
          },
          i
        );
        if (q.imageUrl) {
          q.imageUrl = await normalizeMediaUrl(q.imageUrl, authorName, 'q_imp');
        }
        if (q.videoUrl) {
          q.videoUrl = await normalizeMediaUrl(q.videoUrl, authorName, 'v_imp');
        }
        if (Array.isArray(q.options) && q.options.length > 0) {
          q.options = await Promise.all(
            q.options.map(async (opt) =>
              opt.imageUrl
                ? {
                    ...opt,
                    imageUrl: await normalizeMediaUrl(
                      opt.imageUrl,
                      authorName,
                      `opt_${opt.label || 'x'}`
                    ),
                  }
                : opt
            )
          );
        }
        preparedQuestions.push(q);
      }

      await upsertQuestionsBatch(preparedQuestions);

      const refreshedDb = await loadDb({ forceFresh: true });
      const allForAsm = refreshedDb.questions
        .filter((q) => q.assessmentId === assessmentId)
        .sort((a, b) => a.orderNumber - b.orderNumber);

      const regradedCount = await regradeSubmissionsForAssessment(assessmentId, {
        changedQuestionIds: new Set(preparedQuestions.map((q) => q.id)),
      });

      return res.json({ count: preparedQuestions.length, questions: allForAsm, regradedCount });
    } catch (err) {
      console.error('Bulk import questions error:', err);
      return res.status(500).json({ error: 'Gagal menyimpan soal hasil impor dokumen.' });
    }
  });

  async function regradeSubmissionsForAssessment(
    assessmentId: string,
    options?: { changedQuestionIds?: Set<string>; forceAll?: boolean }
  ): Promise<number> {
    const freshDb = await loadDb({ forceFresh: true });
    const assessmentQuestions = freshDb.questions
      .filter((q) => q.assessmentId === assessmentId)
      .sort((a, b) => a.orderNumber - b.orderNumber);
    const targetSubs = freshDb.submissions.filter((s) => s.assessmentId === assessmentId);
    if (targetSubs.length === 0) return 0;

    let updatedCount = 0;
    for (const subSummary of targetSubs) {
      const fullSub = (await getSubmissionById(subSummary.id)) || subSummary;
      const regraded = regradeSubmissionRecord(fullSub, assessmentQuestions, options);
      await saveSubmission(regraded);
      updatedCount += 1;
    }
    return updatedCount;
  }

  app.get(
    '/api/questions/:assessmentId',
    requireRoles('admin', 'guru'),
    async (req: AuthedRequest, res) => {
      try {
        const authUser = req.authUser!;
        const db = await loadDb({ forceFresh: true });
        if (authUser.role === 'guru') {
          const targetAsm = db.assessments.find((a) => a.id === req.params.assessmentId);
          if (!targetAsm || targetAsm.assignedTeacherId !== authUser.id) {
            return res.status(403).json({
              error: 'Akses ditolak: Anda hanya dapat melihat soal pada jadwal penugasan Anda sendiri.',
            });
          }
        }
        const questions = db.questions
          .filter((q) => q.assessmentId === req.params.assessmentId)
          .sort((a, b) => a.orderNumber - b.orderNumber)
          .map((q) => ({
            ...q,
            imageUrl: toServedMediaUrl(q.imageUrl),
            videoUrl: toServedMediaUrl(q.videoUrl),
            options: (q.options || []).map((opt) =>
              opt.imageUrl ? { ...opt, imageUrl: toServedMediaUrl(opt.imageUrl) } : opt
            ),
          }));
        res.json({ questions });
      } catch {
        res.status(500).json({ error: 'Gagal memuat bank soal.' });
      }
    }
  );

  app.post('/api/questions', requireRoles('guru'), async (req: AuthedRequest, res) => {
    try {
      const actorId = req.authUser!.id;
      const payload = req.body as Question;
      const cleanPrompt = (payload.prompt || '').trim();
      const hasImage = Boolean(payload.imageUrl && payload.imageUrl.trim());
      if (!payload.assessmentId || (!cleanPrompt && !hasImage)) {
        return res
          .status(400)
          .json({ error: 'Asesmen dan pertanyaan atau gambar soal wajib diisi.' });
      }
      const db = await loadDb({ forceFresh: true });
      const targetAsm = db.assessments.find((a) => a.id === payload.assessmentId);
      if (!targetAsm) {
        return res.status(404).json({ error: 'Jadwal asesmen tidak ditemukan.' });
      }
      if (targetAsm.assignedTeacherId && targetAsm.assignedTeacherId !== actorId) {
        return res.status(403).json({
          error: `Akses ditolak: jadwal mapel ini ditugaskan kepada ${targetAsm.assignedTeacherName || 'guru lain'}. Anda hanya dapat membuat soal sesuai jadwal penugasan Anda.`,
        });
      }
      const prevQuestion = payload.id
        ? db.questions.find((q) => q.id === payload.id)
        : undefined;
      const teacherName = req.authUser!.name || targetAsm.assignedTeacherName || 'Guru Pengampu';
      const safeQuestionImage = await normalizeMediaUrl(payload.imageUrl, teacherName, 'q_img');
      const isTextAnswer = payload.type === 'essay' || payload.type === 'isian';
      const safeOptions = isTextAnswer
        ? []
        : await Promise.all(
            (payload.options || []).map(async (opt) => ({
              ...opt,
              imageUrl: opt.imageUrl
                ? await normalizeMediaUrl(opt.imageUrl, teacherName, `opt_${opt.label || 'x'}`)
                : undefined,
            }))
          );
      const saved = await upsertQuestion({
        ...payload,
        imageUrl: safeQuestionImage,
        options: safeOptions,
        categoryLabels:
          payload.type === 'pgk_kategori'
            ? payload.categoryLabels && payload.categoryLabels.length === 2
              ? payload.categoryLabels
              : ['Sesuai', 'Tidak Sesuai']
            : undefined,
        prompt: cleanPrompt || 'Perhatikan gambar soal berikut dengan saksama.',
        id: payload.id || `q-${Date.now()}`,
        authorId: actorId,
        authorName: teacherName,
        maxPoints: Number(payload.maxPoints || 10),
        orderNumber: Number(payload.orderNumber || 1),
      });

      const scoringChanged = hasQuestionScoringChanged(prevQuestion, saved);
      const regradedCount = await regradeSubmissionsForAssessment(saved.assessmentId, {
        changedQuestionIds: scoringChanged ? new Set([saved.id]) : new Set(),
      });

      res.json({ question: saved, regradedCount, scoringChanged });
    } catch {
      res.status(500).json({ error: 'Gagal menyimpan butir soal.' });
    }
  });

  app.delete('/api/questions/:id', requireRoles('guru'), async (req: AuthedRequest, res) => {
    try {
      const actorId = req.authUser!.id;
      const db = await loadDb({ forceFresh: true });
      const targetQ = db.questions.find((q) => q.id === req.params.id);
      if (targetQ) {
        const targetAsm = db.assessments.find((a) => a.id === targetQ.assessmentId);
        if (targetAsm?.assignedTeacherId && targetAsm.assignedTeacherId !== actorId) {
          return res.status(403).json({
            error: 'Akses ditolak: Anda hanya dapat menghapus soal pada jadwal penugasan Anda sendiri.',
          });
        }
      }
      await deleteQuestionById(String(req.params.id));
      const regradedCount = targetQ
        ? await regradeSubmissionsForAssessment(targetQ.assessmentId)
        : 0;
      res.json({ ok: true, regradedCount });
    } catch {
      res.status(500).json({ error: 'Gagal menghapus soal.' });
    }
  });

  app.get(
    '/api/assessments/:assessmentId/questions/export',
    requireRoles('admin', 'guru'),
    async (req: AuthedRequest, res) => {
      try {
        const authUser = req.authUser!;
        const assessmentId = String(req.params.assessmentId || '').trim();
        if (!assessmentId) {
          return res.status(400).json({ error: 'ID asesmen tidak valid.' });
        }

        const rawFormat = String(req.query.format || 'xlsx')
          .trim()
          .toLowerCase();
        const allowedFormats: QuestionExportFormat[] = ['xlsx', 'doc', 'txt', 'csv', 'json'];
        if (!allowedFormats.includes(rawFormat as QuestionExportFormat)) {
          return res.status(400).json({
            error: 'Format unduhan tidak valid. Gunakan xlsx, doc, txt, csv, atau json.',
          });
        }
        const format = rawFormat as QuestionExportFormat;

        const db = await loadDb({ forceFresh: true });
        const isAllScope = assessmentId.toLowerCase() === 'all';
        let targetAssessments: Assessment[] = [];

        if (isAllScope) {
          targetAssessments =
            authUser.role === 'guru'
              ? db.assessments.filter((a) => a.assignedTeacherId === authUser.id)
              : [...db.assessments];
          if (targetAssessments.length === 0) {
            return res.status(404).json({
              error: 'Belum ada jadwal asesmen yang tersedia untuk diunduh.',
            });
          }
        } else {
          const targetAsm = db.assessments.find((a) => a.id === assessmentId);
          if (!targetAsm) {
            return res.status(404).json({ error: 'Jadwal asesmen tidak ditemukan.' });
          }
          if (authUser.role === 'guru' && targetAsm.assignedTeacherId !== authUser.id) {
            return res.status(403).json({
              error:
                'Akses ditolak: Anda hanya dapat mengunduh soal pada jadwal penugasan Anda sendiri.',
            });
          }
          targetAssessments = [targetAsm];
        }

        const allowedAsmIds = new Set(targetAssessments.map((a) => a.id));
        const matchedQuestions = db.questions
          .filter((q) => allowedAsmIds.has(q.assessmentId))
          .map((q) => ({
            ...q,
            imageUrl: toServedMediaUrl(q.imageUrl),
            videoUrl: toServedMediaUrl(q.videoUrl),
            options: (q.options || []).map((opt) =>
              opt.imageUrl ? { ...opt, imageUrl: toServedMediaUrl(opt.imageUrl) } : opt
            ),
          }));

        if (matchedQuestions.length === 0) {
          return res.status(404).json({
            error: 'Belum ada butir soal yang diupload untuk diunduh.',
          });
        }

        const forwardedProto = String(req.headers['x-forwarded-proto'] || '')
          .split(',')[0]
          .trim()
          .toLowerCase();
        const safeProto =
          forwardedProto === 'https' || forwardedProto === 'http'
            ? forwardedProto
            : req.protocol === 'https'
              ? 'https'
              : 'http';
        const rawHost = String(req.get('host') || '').trim();
        const originUrl =
          rawHost && /^[a-zA-Z0-9.-]+(?::\d{1,5})?$/.test(rawHost)
            ? `${safeProto}://${rawHost}`
            : undefined;

        const schoolName = db.siteSettings?.schoolName || DEFAULT_SITE_SETTINGS.schoolName;
        const singleAsm = !isAllScope ? targetAssessments[0] : undefined;
        const scopeTitle = singleAsm
          ? `${singleAsm.title} (${singleAsm.gradeLevel})`
          : authUser.role === 'guru'
            ? `Semua Bank Soal Penugasan — ${authUser.name}`
            : 'Semua Bank Soal Madrasah';

        const built = buildQuestionsExport({
          format,
          scopeTitle,
          schoolName,
          isAllScope,
          assessments: targetAssessments.map((a) => ({
            id: a.id,
            title: a.title,
            subject: a.subject,
            gradeLevel: a.gradeLevel,
            category: a.category,
            token: a.token,
            durationMinutes: a.durationMinutes,
            scheduledDate: a.scheduledDate,
            scheduleWindow: a.scheduleWindow,
            assignedTeacherName: a.assignedTeacherName,
            status: a.status,
          })),
          questions: matchedQuestions,
          originUrl,
        });

        const rawSlug = singleAsm
          ? `${singleAsm.subject}_${singleAsm.gradeLevel}`
          : authUser.role === 'guru'
            ? `Semua_Soal_${authUser.name}`
            : 'Semua_Bank_Soal';
        const safeSlug =
          rawSlug
            .replace(/[^a-zA-Z0-9_-]+/g, '_')
            .replace(/^_+|_+$/g, '')
            .slice(0, 64) || 'Bank_Soal';
        const dateStamp = new Date().toISOString().slice(0, 10);
        const filename = `Bank_Soal_${safeSlug}_${dateStamp}.${built.extension}`;

        res.setHeader('Content-Type', built.mimeType);
        res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cache-Control', 'no-store');
        return res.send(built.buffer);
      } catch (err) {
        console.error('Export questions error:', err);
        return res.status(500).json({ error: 'Gagal menyiapkan unduhan bank soal.' });
      }
    }
  );

  app.delete(
    '/api/assessments/:assessmentId/questions',
    requireRoles('guru'),
    async (req: AuthedRequest, res) => {
      try {
        const actorId = req.authUser!.id;
        const assessmentId = String(req.params.assessmentId || '').trim();
        if (!assessmentId) {
          return res.status(400).json({ error: 'ID asesmen tidak valid.' });
        }

        const db = await loadDb({ forceFresh: true });
        const targetAsm = db.assessments.find((a) => a.id === assessmentId);
        if (!targetAsm) {
          return res.status(404).json({ error: 'Jadwal asesmen tidak ditemukan.' });
        }
        if (!targetAsm.assignedTeacherId || targetAsm.assignedTeacherId !== actorId) {
          return res.status(403).json({
            error:
              'Akses ditolak: Anda hanya dapat menghapus semua soal pada jadwal penugasan Anda sendiri.',
          });
        }

        const deletedCount = db.questions.filter((q) => q.assessmentId === assessmentId).length;
        if (deletedCount > 0) {
          await deleteQuestionsByAssessmentId(assessmentId);
        }
        const regradedCount =
          deletedCount > 0 ? await regradeSubmissionsForAssessment(assessmentId) : 0;

        res.json({ ok: true, deletedCount, regradedCount });
      } catch (err) {
        console.error('Delete all questions error:', err);
        res.status(500).json({ error: 'Gagal menghapus semua butir soal.' });
      }
    }
  );

  // Manual recalculation trigger for an assessment (or all accessible assessments)
  app.post(
    '/api/submissions/regrade',
    requireRoles('admin', 'guru'),
    async (req: AuthedRequest, res) => {
      try {
        const authUser = req.authUser!;
        const { assessmentId, includeManualAdjusted } = (req.body || {}) as {
          assessmentId?: string;
          includeManualAdjusted?: boolean;
        };
        const db = await loadDb({ forceFresh: true });
        let targetAssessments = db.assessments;

        if (authUser.role === 'guru') {
          targetAssessments = targetAssessments.filter(
            (a) => a.assignedTeacherId === authUser.id
          );
        }
        if (assessmentId && assessmentId !== 'all') {
          const found = targetAssessments.find((a) => a.id === assessmentId);
          if (!found) {
            return res.status(403).json({
              error: 'Asesmen tidak ditemukan atau bukan bagian dari penugasan Anda.',
            });
          }
          targetAssessments = [found];
        }

        let regradedCount = 0;
        for (const asm of targetAssessments) {
          regradedCount += await regradeSubmissionsForAssessment(asm.id, {
            forceAll: Boolean(includeManualAdjusted),
          });
        }

        res.json({ ok: true, regradedCount });
      } catch (err) {
        console.error('Manual regrade error:', err);
        res.status(500).json({ error: 'Gagal menghitung ulang skor jawaban siswa.' });
      }
    }
  );

  // Automated Grading & Instant Gradebook Submission
  app.post('/api/exam/submit', requireRoles('student'), async (req: AuthedRequest, res) => {
    try {
      const authUser = req.authUser!;
      const {
        assessmentId,
        startedAt,
        durationSeconds,
        violationCount,
        autoSubmittedBySecurity,
        answers,
      } = req.body as {
        assessmentId: string;
        startedAt: string;
        durationSeconds: number;
        violationCount: number;
        autoSubmittedBySecurity: boolean;
        answers: StudentAnswerPayload[];
      };

      let db = await loadDb();
      let assessment = db.assessments.find((a) => a.id === assessmentId);
      if (!assessment) {
        db = await loadDb({ forceFresh: true });
        assessment = db.assessments.find((a) => a.id === assessmentId);
      }
      if (!assessment) {
        return res.status(404).json({ error: 'Asesmen tidak ditemukan.' });
      }

      let questions = db.questions
        .filter((q) => q.assessmentId === assessmentId)
        .sort((a, b) => a.orderNumber - b.orderNumber);
      if (questions.length === 0) {
        db = await loadDb({ forceFresh: true });
        questions = db.questions
          .filter((q) => q.assessmentId === assessmentId)
          .sort((a, b) => a.orderNumber - b.orderNumber);
      }

      const existingSub = db.submissions.find(
        (s) => s.assessmentId === assessment.id && s.studentNisn === authUser.identifier
      );
      if (existingSub) {
        await deleteExamDraft(assessment.id, authUser.identifier);
        return res.json({ submission: redactSubmissionForStudent(existingSub) });
      }

      const existingDraft = await getExamDraft(assessment.id, authUser.identifier);
      const answerMap = new Map<string, StudentAnswerPayload>();
      if (existingDraft?.answers) {
        for (const [qId, ans] of Object.entries(existingDraft.answers)) {
          answerMap.set(qId, ans);
        }
      }
      for (const ans of answers || []) {
        answerMap.set(ans.questionId, ans);
      }

      const gradedItems = questions.map((q) => gradeQuestion(q, answerMap.get(q.id)));
      const totalPointsEarned =
        Math.round(gradedItems.reduce((acc, i) => acc + i.earnedPoints, 0) * 100) / 100;
      const totalPointsMax = gradedItems.reduce((acc, i) => acc + i.maxPoints, 0);
      const finalScore =
        totalPointsMax > 0
          ? Math.round((totalPointsEarned / totalPointsMax) * 1000) / 10
          : 0;

      const status = getIntegrationStatus();
      const record: SubmissionRecord = {
        id: `sub-${Date.now()}-${authUser.identifier}`,
        assessmentId: assessment.id,
        assessmentTitle: assessment.title,
        studentId: authUser.id,
        studentNisn: authUser.identifier,
        studentName: authUser.name,
        className: authUser.className || '-',
        startedAt: existingDraft?.startedAt || startedAt || new Date().toISOString(),
        submittedAt: new Date().toISOString(),
        durationSeconds: Number(durationSeconds || 0),
        violationCount: Math.max(Number(violationCount || 0), existingDraft?.violationCount || 0),
        autoSubmittedBySecurity: Boolean(autoSubmittedBySecurity),
        isLocked: Boolean(autoSubmittedBySecurity),
        totalPointsEarned,
        totalPointsMax,
        finalScore,
        predicate: computePredicate(finalScore),
        domainBreakdown: computeDomainBreakdown(gradedItems),
        gradedItems,
        syncedToSupabase: status.supabaseConfigured,
        backedUpToDrive: false,
      };

      await saveSubmission(record);
      await deleteExamDraft(assessment.id, authUser.identifier);
      res.json({ submission: redactSubmissionForStudent(record) });
    } catch (err) {
      console.error('Submit exam error:', err);
      res.status(500).json({ error: 'Gagal menilai dan menyimpan hasil ujian.' });
    }
  });

  // Submissions / Instant Gradebook
  app.get('/api/submissions', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const authUser = req.authUser!;
      const db = await loadDb({ forceFresh: true });
      let list = db.submissions;

      if (authUser.role === 'student') {
        list = list
          .filter((s) => s.studentNisn === authUser.identifier)
          .map(redactSubmissionForStudent);
      } else if (authUser.role === 'guru') {
        const assignedIds = new Set(
          db.assessments
            .filter((a) => a.assignedTeacherId === authUser.id)
            .map((a) => a.id)
        );
        list = list.filter((s) => assignedIds.has(s.assessmentId));
      }
      res.json({ submissions: list });
    } catch {
      res.status(500).json({ error: 'Gagal memuat database nilai.' });
    }
  });

  app.get('/api/submissions/:id', requireAuth, async (req: AuthedRequest, res) => {
    try {
      const authUser = req.authUser!;
      const submission = await getSubmissionById(String(req.params.id));
      if (!submission) {
        return res.status(404).json({ error: 'Data nilai siswa tidak ditemukan.' });
      }

      if (authUser.role === 'student' && submission.studentNisn !== authUser.identifier) {
        return res.status(403).json({ error: 'Akses ditolak.' });
      }
      if (authUser.role === 'guru') {
        const db = await loadDb();
        const asm = db.assessments.find((a) => a.id === submission.assessmentId);
        if (!asm || asm.assignedTeacherId !== authUser.id) {
          return res.status(403).json({ error: 'Akses ditolak.' });
        }
      }

      res.json({
        submission:
          authUser.role === 'student' ? redactSubmissionForStudent(submission) : submission,
      });
    } catch {
      res.status(500).json({ error: 'Gagal memuat rincian nilai.' });
    }
  });

  app.patch(
    '/api/submissions/:id/calibrate',
    requireRoles('admin', 'guru'),
    async (req: AuthedRequest, res) => {
      try {
        const authUser = req.authUser!;
        const { gradedItems, unlockSession } = req.body as {
          gradedItems?: SubmissionRecord['gradedItems'];
          unlockSession?: boolean;
        };
        const existing = await getSubmissionById(String(req.params.id));
        if (!existing) {
          return res.status(404).json({ error: 'Data nilai siswa tidak ditemukan.' });
        }

        if (authUser.role === 'guru') {
          const db = await loadDb();
          const asm = db.assessments.find((a) => a.id === existing.assessmentId);
          if (!asm || asm.assignedTeacherId !== authUser.id) {
            return res.status(403).json({ error: 'Akses ditolak.' });
          }
        }

        const nextItems = gradedItems || existing.gradedItems;
        const totalEarned =
          Math.round(nextItems.reduce((acc, i) => acc + Number(i.earnedPoints || 0), 0) * 100) /
          100;
        const totalMax =
          nextItems.reduce((acc, i) => acc + Number(i.maxPoints || 0), 0) ||
          existing.totalPointsMax;
        const finalScore =
          totalMax > 0 ? Math.round((totalEarned / totalMax) * 1000) / 10 : existing.finalScore;

        const updated: SubmissionRecord = {
          ...existing,
          gradedItems: nextItems,
          totalPointsEarned: totalEarned,
          totalPointsMax: totalMax,
          finalScore,
          predicate: computePredicate(finalScore),
          domainBreakdown:
            nextItems.length > 0 ? computeDomainBreakdown(nextItems) : existing.domainBreakdown,
          isLocked: unlockSession ? false : existing.isLocked,
        };

        await saveSubmission(updated);
        res.json({ submission: updated });
      } catch {
        res.status(500).json({ error: 'Gagal memperbarui nilai.' });
      }
    }
  );

  app.post(
    '/api/submissions/:id/unlock',
    requireRoles('admin', 'guru'),
    async (req: AuthedRequest, res) => {
      try {
        const authUser = req.authUser!;
        const submissionId = String(req.params.id || '').trim();
        if (!submissionId) {
          return res.status(400).json({ error: 'ID sesi peserta tidak valid.' });
        }

        const existing = await getSubmissionById(submissionId);
        if (!existing) {
          return res.status(404).json({ error: 'Data pengerjaan siswa tidak ditemukan.' });
        }

        const db = await loadDb({ forceFresh: true });
        const assessment = db.assessments.find((a) => a.id === existing.assessmentId);
        if (!assessment) {
          return res.status(404).json({ error: 'Jadwal asesmen tidak ditemukan.' });
        }

        if (authUser.role === 'guru' && assessment.assignedTeacherId !== authUser.id) {
          return res.status(403).json({
            error: 'Anda hanya dapat membuka kunci peserta pada jadwal asesmen yang ditugaskan kepada Anda.',
          });
        }

        if (!existing.isLocked && !existing.autoSubmittedBySecurity) {
          return res.status(400).json({
            error: 'Sesi pengerjaan peserta ini tidak sedang terkunci.',
          });
        }

        const assessmentQuestions = db.questions
          .filter((q) => q.assessmentId === existing.assessmentId)
          .sort((a, b) => a.orderNumber - b.orderNumber);
        const qMap = new Map(assessmentQuestions.map((q) => [q.id, q]));

        const restoredAnswers: Record<string, StudentAnswerPayload> = {};
        for (const item of existing.gradedItems || []) {
          const question = qMap.get(item.questionId);
          const raw = question
            ? extractRawAnswerFromGradedItem(item, question)
            : item.rawAnswer;
          if (!raw) continue;
          const hasValue = Boolean(
            raw.selectedOptionId ||
              (raw.selectedOptionIds && raw.selectedOptionIds.length > 0) ||
              (raw.categoryAnswers && Object.keys(raw.categoryAnswers).length > 0) ||
              (raw.shortAnswerText && raw.shortAnswerText.trim().length > 0) ||
              (raw.essayText && raw.essayText.trim().length > 0)
          );
          if (hasValue) {
            restoredAnswers[item.questionId] = raw;
          }
        }

        const maxDurationSec = Math.max(1, Number(assessment.durationMinutes) || 45) * 60;
        const elapsedSec = Math.max(0, Number(existing.durationSeconds) || 0);
        const minResumeSec = Math.min(maxDurationSec, 300);
        const remainingSeconds = Math.min(
          maxDurationSec,
          Math.max(minResumeSec, maxDurationSec - elapsedSec)
        );

        const existingDraft = await getExamDraft(existing.assessmentId, existing.studentNisn);
        const firstUnansweredIndex = assessment.shuffleQuestions
          ? 0
          : Math.max(
              0,
              assessmentQuestions.findIndex((q) => !restoredAnswers[q.id])
            );

        const restoredDraft: ExamDraft = {
          id: `${existing.assessmentId}__${existing.studentNisn}`,
          assessmentId: existing.assessmentId,
          studentId: existing.studentId,
          studentNisn: existing.studentNisn,
          startedAt: existing.startedAt || new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          questionOrder: existingDraft?.questionOrder || [],
          optionOrders: existingDraft?.optionOrders,
          currentIndex: firstUnansweredIndex,
          remainingSeconds,
          violationCount: 0,
          answers: restoredAnswers,
          flagged: {},
        };

        await upsertExamDraft(restoredDraft);
        const deleteResult = await deleteSubmissionById(existing.id);

        res.json({
          ok: true,
          unlockedSubmissionId: existing.id,
          studentName: existing.studentName,
          studentNisn: existing.studentNisn,
          assessmentTitle: existing.assessmentTitle,
          restoredAnsweredCount: Object.keys(restoredAnswers).length,
          remainingSeconds: restoredDraft.remainingSeconds,
          ...deleteResult,
        });
      } catch (err) {
        console.error('Unlock submission error:', err);
        res.status(500).json({ error: 'Gagal membuka kunci sesi ujian peserta.' });
      }
    }
  );

  app.post(
    '/api/submissions/:id/reset',
    requireRoles('admin', 'guru'),
    async (req: AuthedRequest, res) => {
      try {
        const authUser = req.authUser!;
        const submissionId = String(req.params.id);
        const db = await loadDb({ forceFresh: true });
        const existing = db.submissions.find((s) => s.id === submissionId);
        if (!existing) {
          return res.status(404).json({ error: 'Data pengerjaan siswa tidak ditemukan.' });
        }

        if (authUser.role === 'guru') {
          const asm = db.assessments.find((a) => a.id === existing.assessmentId);
          if (!asm || asm.assignedTeacherId !== authUser.id) {
            return res.status(403).json({
              error: 'Anda hanya dapat mereset peserta pada jadwal asesmen yang ditugaskan kepada Anda.',
            });
          }
        }

        const result = await deleteSubmissionById(existing.id);
        await deleteExamDraft(existing.assessmentId, existing.studentNisn);
        res.json({
          ok: true,
          resetSubmissionId: existing.id,
          studentName: existing.studentName,
          assessmentTitle: existing.assessmentTitle,
          ...result,
        });
      } catch (err) {
        console.error('Reset submission error:', err);
        res.status(500).json({ error: 'Gagal mereset data ujian peserta.' });
      }
    }
  );

  // Anti-cheat violation logging
  app.post('/api/anti-cheat/log', requireRoles('student'), async (req: AuthedRequest, res) => {
    try {
      const authUser = req.authUser!;
      const payload = req.body as Omit<AntiCheatLog, 'id' | 'timestamp'>;
      const log: AntiCheatLog = {
        ...payload,
        studentId: authUser.id,
        studentNisn: authUser.identifier,
        studentName: authUser.name,
        className: authUser.className || '-',
        id: `log-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        timestamp: new Date().toISOString(),
      };
      await appendAntiCheatLog(log);
      res.json({ log });
    } catch {
      res.status(500).json({ error: 'Gagal mencatat log keamanan.' });
    }
  });

  app.get('/api/anti-cheat/logs', requireRoles('admin', 'guru'), async (req: AuthedRequest, res) => {
    try {
      const authUser = req.authUser!;
      const db = await loadDb();
      let logs = db.antiCheatLogs;
      if (authUser.role === 'guru') {
        const assignedIds = new Set(
          db.assessments
            .filter((a) => a.assignedTeacherId === authUser.id)
            .map((a) => a.id)
        );
        logs = logs.filter((l) => assignedIds.has(l.assessmentId));
      }
      res.json({ logs });
    } catch {
      res.status(500).json({ error: 'Gagal memuat log pengawas.' });
    }
  });

  // Role & User Account Management (Admin only)
  app.get('/api/users', requireRoles('admin'), async (_req, res) => {
    try {
      const db = await loadDb({ forceFresh: true });
      res.json({
        students: db.students,
        staff: db.admins.map(({ password: _p, ...rest }) => rest),
      });
    } catch {
      res.status(500).json({ error: 'Gagal memuat daftar akun.' });
    }
  });

  app.post('/api/users/student', requireRoles('admin'), async (req, res) => {
    try {
      const { id, nisn, name, className, pin } = req.body;
      if (!nisn || !name || !className || !pin) {
        return res.status(400).json({ error: 'NISN, nama lengkap, kelas, dan PIN wajib diisi.' });
      }
      const result = await addStudent({
        id: id || `stu-${Date.now()}`,
        nisn: String(nisn).trim(),
        name: String(name).trim(),
        className: String(className).trim(),
        pin: String(pin).trim(),
      });
      res.json(result);
    } catch (err) {
      console.error('Save student error:', err);
      res.status(500).json({
        error:
          err instanceof Error
            ? err.message
            : 'Gagal menyimpan akun peserta ujian.',
      });
    }
  });

  app.delete('/api/users/student/:id', requireRoles('admin'), async (req, res) => {
    try {
      await deleteStudentById(String(req.params.id));
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Gagal menghapus akun peserta.' });
    }
  });

  app.post('/api/users/staff', requireRoles('admin'), async (req, res) => {
    try {
      const { id, username, name, title, role, subjectArea, password } = req.body;
      if (!username || !name || !role) {
        return res.status(400).json({ error: 'Username, nama lengkap, dan peran wajib diisi.' });
      }
      const cleanPassword = String(password || '').trim();
      const db = await loadDb();
      const existing = id ? db.admins.find((a) => a.id === id) : undefined;
      if (!existing && !cleanPassword) {
        return res.status(400).json({ error: 'Kata sandi wajib diisi untuk akun baru.' });
      }
      const saved = await upsertStaff({
        id: id || `${role}-${Date.now()}`,
        username: String(username).trim(),
        name: String(name).trim(),
        title: String(title || (role === 'admin' ? 'Administrator CBT' : 'Guru Pengampu')).trim(),
        role: role === 'admin' ? 'admin' : 'guru',
        subjectArea: subjectArea ? String(subjectArea).trim() : undefined,
        password: cleanPassword || existing!.password,
      });
      const { password: _p, ...safeStaff } = saved;
      res.json({ staff: safeStaff });
    } catch {
      res.status(500).json({ error: 'Gagal menyimpan akun guru/admin.' });
    }
  });

  app.delete('/api/users/staff/:id', requireRoles('admin'), async (req: AuthedRequest, res) => {
    try {
      if (req.params.id === req.authUser?.id) {
        return res.status(400).json({ error: 'Anda tidak dapat menghapus akun Anda sendiri.' });
      }
      await deleteStaffById(String(req.params.id));
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Gagal menghapus akun staf.' });
    }
  });

  // Google Drive via Google Apps Script Proxy + Local Madrasah Media Gallery
  app.get('/api/drive/files', requireRoles('admin', 'guru'), async (req, res) => {
    try {
      const forceFresh = req.query.fresh === '1';
      let db = await loadDb({ forceFresh: true });
      const gasCfg = await getGasConfig({ forceFresh });
      const gasUrl = gasCfg.webappUrl;
      const gasSecret = gasCfg.secret;

      let remoteFiles: DriveAsset[] = [];
      let gasReachable = false;

      if (
        !forceFresh &&
        cachedGasFiles &&
        Date.now() - cachedGasFiles.fetchedAt < GAS_LIST_CACHE_TTL_MS
      ) {
        remoteFiles = cachedGasFiles.files;
        gasReachable = cachedGasFiles.gasReachable;
      } else if (gasUrl && isSafeHttpsUrl(gasUrl)) {
        try {
          const url = new URL(gasUrl);
          url.searchParams.set('action', 'list');
          if (gasCfg.folderId) url.searchParams.set('folderId', gasCfg.folderId);
          if (gasSecret) url.searchParams.set('secret', gasSecret);
          const response = await fetch(url.toString());
          if (response.ok) {
            const json = await safeParseJson<{ ok?: boolean; files?: DriveAsset[] }>(response);
            if (json?.ok && Array.isArray(json.files)) {
              remoteFiles = json.files;
              gasReachable = true;
            }
          }
        } catch (gasErr) {
          console.warn('GAS Drive list fallback:', gasErr);
        }
        cachedGasFiles = { files: remoteFiles, gasReachable, fetchedAt: Date.now() };
      }

      // Automatically promote any leftover /uploads/... media when GAS is reachable
      if (gasReachable) {
        const autoSync = await maybeAutoSyncPendingMedia('Auto-Sync Galeri', {
          force: forceFresh,
        });
        if (autoSync.syncedCount > 0 || autoSync.migratedQuestionsCount > 0) {
          db = await loadDb({ forceFresh: true });
        }
      }

      const normalizeAssetForClient = (item: DriveAsset): DriveAsset => {
        const driveId = item.driveFileId || extractGoogleDriveFileId(item.driveUrl || item.url);
        if (!driveId) return item;
        const originalDriveUrl =
          item.driveUrl ||
          (item.url && !item.url.startsWith('/') ? item.url : undefined) ||
          (item.mediaKind === 'image'
            ? `https://lh3.googleusercontent.com/d/${driveId}`
            : `https://drive.google.com/file/d/${driveId}/view`);
        return {
          ...item,
          driveFileId: driveId,
          driveUrl: originalDriveUrl,
          url: toProxyDriveUrl(driveId),
          source: 'google_drive_gas',
        };
      };

      const seenDriveIds = new Set<string>();
      const normalizedDbAssets = db.driveAssets.map((a) => {
        const norm = normalizeAssetForClient(a);
        if (norm.driveFileId) seenDriveIds.add(norm.driveFileId);
        return norm;
      });
      const dedupedRemoteAssets = remoteFiles
        .map(normalizeAssetForClient)
        .filter((item) => {
          if (!item.driveFileId) return true;
          if (seenDriveIds.has(item.driveFileId)) return false;
          seenDriveIds.add(item.driveFileId);
          return true;
        });

      const merged = [...normalizedDbAssets, ...dedupedRemoteAssets].sort((a, b) =>
        String(b.createdAt || '').localeCompare(String(a.createdAt || ''))
      );

      res.json({
        files: merged,
        gasReachable,
      });
    } catch {
      res.status(500).json({ error: 'Gagal memuat file media Google Drive.' });
    }
  });

  app.post('/api/drive/upload', requireRoles('admin', 'guru'), async (req: AuthedRequest, res) => {
    try {
      const { fileName, mimeType, base64Data } = req.body as {
        fileName: string;
        mimeType: string;
        base64Data: string;
      };

      if (!fileName || !mimeType || !base64Data) {
        return res.status(400).json({ error: 'File tidak lengkap untuk diunggah.' });
      }

      const { asset, gasSynced, gasConfigured, gasError } = await uploadMediaToDriveAndLocal({
        fileName,
        mimeType,
        base64Data,
        uploadedBy: req.authUser!.name || 'Guru/Admin',
      });

      if (gasSynced) {
        void maybeAutoSyncPendingMedia(req.authUser!.name || 'Auto-Sync Upload').catch(() => {});
      }

      res.json({ asset, gasSynced, gasConfigured, gasError });
    } catch (err) {
      console.error('Upload media error:', err);
      res.status(500).json({ error: 'Gagal mengunggah media.' });
    }
  });

  app.post('/api/drive/sync-all', requireRoles('admin', 'guru'), async (req: AuthedRequest, res) => {
    try {
      const gasCfg = await getGasConfig({ forceFresh: true });
      const gasUrl = gasCfg.webappUrl;
      if (!gasUrl || !isSafeHttpsUrl(gasUrl)) {
        return res.status(400).json({
          error:
            'URL WebApp Google Apps Script belum aktif. Isi & simpan di menu Admin -> Supabase & GAS agar seluruh gambar tersimpan di Google Drive.',
        });
      }

      const actorName = req.authUser?.name || 'Sync Google Drive';
      const result = await syncAllLocalMediaToDrive(actorName);
      invalidateGasListCache();
      res.json({
        ok: true,
        syncedCount: result.syncedCount,
        migratedQuestionsCount: result.migratedQuestionsCount,
        warning: result.warning,
      });
    } catch (err) {
      console.error('Sync all drive error:', err);
      res.status(500).json({ error: 'Gagal menyinkronkan media ke Google Drive.' });
    }
  });

  app.post(
    '/api/drive/backup-scores',
    requireRoles('admin', 'guru'),
    async (req: AuthedRequest, res) => {
      try {
        const { assessmentId } = req.body as { assessmentId?: string };
        const authUser = req.authUser!;
        const db = await loadDb();
        let scopedSubmissions = db.submissions;
        if (authUser.role === 'guru') {
          const assignedIds = new Set(
            db.assessments
              .filter((a) => a.assignedTeacherId === authUser.id)
              .map((a) => a.id)
          );
          scopedSubmissions = scopedSubmissions.filter((s) => assignedIds.has(s.assessmentId));
        }
        const targetSubs =
          assessmentId && assessmentId !== 'all'
            ? scopedSubmissions.filter((s) => s.assessmentId === assessmentId)
            : scopedSubmissions;

        const header = [
          'NISN',
          'Nama Peserta',
          'Kelas',
          'Asesmen',
          'Nilai Akhir',
          'Predikat',
          'Pelanggaran',
          'Status Keamanan',
          'Waktu Kumpul',
        ].join(',');

        const rows = targetSubs.map((s) =>
          [
            `"${s.studentNisn}"`,
            `"${s.studentName.replace(/"/g, '""')}"`,
            `"${s.className}"`,
            `"${s.assessmentTitle.replace(/"/g, '""')}"`,
            s.finalScore,
            `"${s.predicate}"`,
            s.violationCount,
            `"${s.autoSubmittedBySecurity ? 'Terkunci Otomatis' : s.violationCount > 0 ? 'Peringatan' : 'Bersih'}"`,
            `"${s.submittedAt}"`,
          ].join(',')
        );

        const csvContent = [header, ...rows].join('\n');
        const fileName = `Rekap_Nilai_CBT_TUNTAS_${new Date().toISOString().slice(0, 10)}.csv`;

        const gasCfg = await getGasConfig();
        const gasUrl = gasCfg.webappUrl;
        const gasSecret = gasCfg.secret;
        let driveResult: { ok: boolean; driveFileId?: string; url?: string } = { ok: false };

        if (gasUrl) {
          try {
            const gasRes = await fetch(gasUrl, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                action: 'backupScoresCsv',
                secret: gasSecret,
                folderId: gasCfg.folderId || undefined,
                fileName,
                csvContent,
              }),
            });
            if (gasRes.ok) {
              const parsed = await safeParseJson<{
                ok: boolean;
                driveFileId?: string;
                url?: string;
              }>(gasRes);
              if (parsed) driveResult = parsed;
            }
          } catch (gasErr) {
            console.warn('GAS score backup fallback:', gasErr);
          }
        }

        ensureUploadsDir();
        const backupFileName = `${Date.now()}_${sanitizeFilename(fileName)}`;
        try {
          fs.writeFileSync(path.join(UPLOADS_DIR, backupFileName), csvContent, 'utf-8');
        } catch (err) {
          console.warn('Local backup CSV write skipped:', err);
        }

        await saveDriveAsset({
          id: `drv-csv-${Date.now()}`,
          name: fileName,
          mimeType: 'text/csv',
          mediaKind: 'spreadsheet',
          sizeBytes: Buffer.byteLength(csvContent, 'utf-8'),
          url: driveResult.url || `/uploads/${backupFileName}`,
          driveFileId: driveResult.driveFileId,
          source: driveResult.ok ? 'google_drive_gas' : 'local_madrasah',
          uploadedBy: 'Backup Otomatis Nilai',
          createdAt: new Date().toISOString(),
        });

        await markSubmissionsBackedUpBatch(targetSubs.map((s) => s.id));
        invalidateGasListCache();

        res.json({
          ok: true,
          syncedToGas: driveResult.ok,
          fileName,
          count: targetSubs.length,
          downloadUrl: driveResult.url || `/uploads/${backupFileName}`,
        });
      } catch (err) {
        console.error('Backup scores error:', err);
        res.status(500).json({ error: 'Gagal mencadangkan nilai ke Google Drive.' });
      }
    }
  );

  app.delete('/api/drive/files/:id', requireRoles('admin', 'guru'), async (req, res) => {
    try {
      const db = await loadDb();
      const target = db.driveAssets.find((d) => d.id === req.params.id);
      const gasCfg = await getGasConfig();
      const gasUrl = gasCfg.webappUrl;
      const gasSecret = gasCfg.secret;

      if (gasUrl && target?.driveFileId) {
        try {
          await fetch(gasUrl, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              action: 'deleteFile',
              secret: gasSecret,
              driveFileId: target.driveFileId,
            }),
          });
        } catch (gasErr) {
          console.warn('GAS delete warning:', gasErr);
        }
      }

      await removeDriveAsset(String(req.params.id));
      invalidateGasListCache();
      res.json({ ok: true });
    } catch {
      res.status(500).json({ error: 'Gagal menghapus file.' });
    }
  });

  return app;
}
