/**
 * SERVICIO DE ADMINISTRACIÓN WEB
 * ==============================
 * Ofertas de empleo, revistas, candidaturas, equipo y ajustes del panel
 * interno. Persistencia real en IBM i (esquema JAVIER).
 *
 * Reglas:
 * - Ningún borrado físico: ACTIVE = 0 y DELETED_AT.
 * - Fechas de auditoría: CREATED_AT / UPDATED_AT / DELETED_AT.
 * - Toda mutación deja rastro en ADMIN_ACTIVITY.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const bcrypt = require('bcryptjs');
const { query: rawQuery } = require('../config/odbcConfig');
const logger = require('../utils/logger');
const emailService = require('./emailService');

const SCHEMA = 'JAVIER';
const SESSION_HOURS = 8;
const MAX_FAILED_ATTEMPTS = 5;
const ATTEMPT_WINDOW_MINUTES = 15;
const BCRYPT_ROUNDS = 12;
// Política de candidaturas: una activa por persona y 20 días naturales tras
// un rechazo antes de poder volver a enviar.
const REJECT_COOLDOWN_DAYS = Number(
  process.env.APPLICATION_REJECT_COOLDOWN_DAYS || 20,
);
// Flujo permitido: solo se avanza. Las decisiones finales no se revierten.
const APPLICATION_TRANSITIONS = {
  new: ['review', 'interview', 'rejected', 'hired'],
  review: ['interview', 'rejected', 'hired'],
  interview: ['hired', 'rejected'],
  rejected: [],
  hired: [],
};
// Estados que bloquean nuevas candidaturas mientras el registro siga activo.
const ACTIVE_APPLICATION_STATUSES = ['new', 'review', 'interview', 'hired'];
const applicationLocks = new Map();

const DEFAULT_SETTINGS = {
  rrhh_email: 'cv.rrhh@maripepa.es',
  phone: '968 46 75 14',
  offers_public: '1',
  applications_open: '1',
  internal_note:
    'Responder candidaturas en un máximo de 10 días laborables. Prioridad a perfiles de Lorca.'
};

function table(name) {
  return `${SCHEMA}.${name}`;
}

// Columnas que el panel necesita además del esquema base. Si un despliegue
// llega sin la migración, la primera consulta la aplica sola (aditiva).
const AUTO_COLUMNS = [
  { table: 'ADMIN_JOB_OFFERS', column: 'DETAILS', ddl: 'DETAILS VARCHAR(3000)' },
  { table: 'ADMIN_JOB_OFFERS', column: 'PRIORITY', ddl: 'PRIORITY SMALLINT NOT NULL DEFAULT 0' },
  { table: 'ADMIN_JOB_OFFERS', column: 'VALID_UNTIL', ddl: 'VALID_UNTIL TIMESTAMP' },
  { table: 'ADMIN_MAGAZINES', column: 'PDF_DATA', ddl: 'PDF_DATA BLOB(50M)' },
  { table: 'ADMIN_MAGAZINES', column: 'PRIORITY', ddl: 'PRIORITY SMALLINT NOT NULL DEFAULT 0' },
  { table: 'ADMIN_MAGAZINES', column: 'VALID_UNTIL', ddl: 'VALID_UNTIL TIMESTAMP' },
  { table: 'ADMIN_APPLICATIONS', column: 'STATUS_CHANGED_AT', ddl: 'STATUS_CHANGED_AT TIMESTAMP' },
];
let adminSchemaReady = false;
let adminSchemaPromise = null;
let adminSchemaRetryAt = 0;

async function runSchemaCheck() {
  const rows = await rawQuery(
    `SELECT TABLE_NAME, COLUMN_NAME FROM QSYS2.SYSCOLUMNS
      WHERE TABLE_SCHEMA = '${SCHEMA}'
        AND TABLE_NAME IN ('ADMIN_JOB_OFFERS', 'ADMIN_MAGAZINES', 'ADMIN_APPLICATIONS')`,
  );
  const have = new Set(
    rows.map(
      (row) => `${String(row.TABLE_NAME).trim()}.${String(row.COLUMN_NAME).trim()}`,
    ),
  );
  for (const item of AUTO_COLUMNS) {
    if (have.has(`${item.table}.${item.column}`)) continue;
    await rawQuery(`ALTER TABLE ${table(item.table)} ADD COLUMN ${item.ddl}`);
    logger.warn('Migración automática del panel aplicada', {
      table: item.table,
      column: item.column,
    });
  }
  adminSchemaReady = true;
}

async function ensureAdminSchema() {
  if (adminSchemaReady || Date.now() < adminSchemaRetryAt) return;
  if (adminSchemaPromise) return adminSchemaPromise;
  adminSchemaPromise = runSchemaCheck()
    .catch((error) => {
      // Si la base no responde, no bloquear la operación: se reintenta en 5 min.
      adminSchemaRetryAt = Date.now() + 5 * 60 * 1000;
      logger.warn('No se pudo verificar el esquema del panel', {
        message: error.message,
      });
    })
    .finally(() => {
      adminSchemaPromise = null;
    });
  return adminSchemaPromise;
}

async function adminQuery(sql, params = []) {
  await ensureAdminSchema();
  return rawQuery(sql, params);
}

function iso(value) {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  return String(value).replace(' ', 'T');
}

// JSON válido y dentro del tamaño de la columna: si se recorta a lo bruto se
// parte la cadena y textToList() descarta todos los elementos.
function listToText(items, maxBytes = 8000) {
  const source = Array.isArray(items)
    ? items.filter((item) => typeof item === 'string')
    : [];
  const kept = [];
  let serialized = '[]';
  for (const item of source) {
    const clean = item.slice(0, 400);
    const candidate = [...kept, clean];
    const json = JSON.stringify(candidate);
    if (json.length > maxBytes) break;
    kept.push(clean);
    serialized = json;
  }
  return serialized;
}

function textToList(value) {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function str(value, max) {
  if (value === undefined || value === null) return '';
  return String(value).trim().slice(0, max);
}

function newId(prefix) {
  return `${prefix}-${crypto.randomUUID()}`;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function slugify(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

/* ------------------------------------------- prioridad y fecha de vigencia */

// 0 = normal; cuanto más alto, antes sale en la web pública.
const PRIORITY_MIN = 0;
const PRIORITY_MAX = 9;

function clampPriority(value) {
  const parsed = Number.parseInt(String(value === undefined || value === null ? '' : value).trim(), 10);
  if (!Number.isFinite(parsed)) return PRIORITY_MIN;
  return Math.min(PRIORITY_MAX, Math.max(PRIORITY_MIN, parsed));
}

/**
 * Vigencia de publicación. Acepta `YYYY-MM-DD` o un datetime ISO.
 * - Vacío o inválido → null (sin caducidad).
 * - Solo fecha → 23:59:59 de ese día, para que el último día siga visible.
 * Devuelve un Date validado o null.
 */
function parseValidUntil(value) {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  const match = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2})(?::(\d{2}))?)?/.exec(
    String(value).trim(),
  );
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hasTime = match[4] !== undefined && match[5] !== undefined;
  const hours = hasTime ? Number(match[4]) : 23;
  const minutes = hasTime ? Number(match[5]) : 59;
  const seconds = hasTime ? Number(match[6] || 0) : 59;
  const date = new Date(year, month - 1, day, hours, minutes, seconds, 0);
  // Rechaza fechas imposibles (2026-02-31) sin depender del motor de base de datos.
  if (
    date.getFullYear() !== year ||
    date.getMonth() !== month - 1 ||
    date.getDate() !== day
  ) {
    return null;
  }
  return date;
}

// DB2 for i rechaza `...T...Z` cuando se liga un TIMESTAMP como parametro.
// Se formatea en hora local con el formato que acepta el motor.
function db2Timestamp(date) {
  const pad = (value) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function validUntilParam(value) {
  const date = parseValidUntil(value);
  return date ? db2Timestamp(date) : null;
}

// La caducidad se calcula en la base de datos: VALID_UNTIL < CURRENT DATE.
const EXPIRED_COLUMN = `CASE WHEN VALID_UNTIL IS NOT NULL AND VALID_UNTIL < CURRENT DATE
  THEN 1 ELSE 0 END AS EXPIRED`;

/**
 * Baja lógica: el registro se conserva en la tabla con ACTIVE = 0 y DELETED_AT.
 * Devuelve true solo si la fila existe y quedó realmente inactiva. Sirve para no
 * responder "borrado" cuando el UPDATE no tocó ninguna fila.
 */
async function confirmSoftDeleted(tableName, id) {
  const rows = await adminQuery(
    `SELECT ACTIVE FROM ${table(tableName)} WHERE ID = ?`,
    [id],
  );
  return rows.length > 0 && Number(rows[0].ACTIVE) !== 1;
}

/* ------------------------------------------------------------------ jobs */

function parseDetails(value) {
  const raw = String(value || '').trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .map((item) => ({
        label: str(item && item.label, 80),
        value: str(item && item.value, 400),
      }))
      .filter((item) => item.label || item.value);
  } catch {
    return [];
  }
}

function serializeDetails(value) {
  if (!Array.isArray(value)) return '';
  const clean = value
    .map((item) => ({
      label: str(item && item.label, 80),
      value: str(item && item.value, 400),
    }))
    .filter((item) => item.label || item.value);
  const kept = [];
  let serialized = '';
  for (const item of clean) {
    const candidate = [...kept, item];
    const json = JSON.stringify(candidate);
    if (json.length > 3000) break;
    kept.push(item);
    serialized = json;
  }
  return serialized;
}

function mapJob(row) {
  return {
    id: String(row.ID).trim(),
    slug: String(row.SLUG).trim(),
    title: String(row.TITLE).trim(),
    department: String(row.DEPARTMENT).trim(),
    location: String(row.LOCATION).trim(),
    type: String(row.JOB_TYPE).trim(),
    schedule: String(row.SCHEDULE).trim(),
    description: String(row.DESCRIPTION).trim(),
    responsibilities: textToList(String(row.RESPONSIBILITIES)),
    requirements: textToList(String(row.REQUIREMENTS)),
    offers: textToList(String(row.OFFERS)),
    details: parseDetails(row.DETAILS),
    icon: String(row.ICON).trim(),
    accent: String(row.ACCENT).trim(),
    status: String(row.STATUS).trim(),
    priority: clampPriority(row.PRIORITY),
    validUntil: iso(row.VALID_UNTIL),
    expired: Number(row.EXPIRED || 0) === 1,
    createdAt: iso(row.CREATED_AT),
    updatedAt: iso(row.UPDATED_AT),
    createdBy: String(row.CREATED_BY || '').trim(),
    updatedBy: String(row.UPDATED_BY || '').trim(),
  };
}

const JOB_COLUMNS = `ID, SLUG, TITLE, DEPARTMENT, LOCATION, JOB_TYPE, SCHEDULE, DESCRIPTION,
  RESPONSIBILITIES, REQUIREMENTS, OFFERS, DETAILS, ICON, ACCENT, STATUS,
  PRIORITY, VALID_UNTIL, ${EXPIRED_COLUMN},
  CREATED_AT, UPDATED_AT, CREATED_BY, UPDATED_BY`;

async function listJobs({ includeDeleted = false } = {}) {
  const sql = `SELECT ${JOB_COLUMNS} FROM ${table('ADMIN_JOB_OFFERS')}
    WHERE ${includeDeleted ? '1 = 1' : 'ACTIVE = 1'} ORDER BY UPDATED_AT DESC`;
  const rows = await adminQuery(sql);
  return rows.map(mapJob);
}

async function getJob(id) {
  const rows = await adminQuery(
    `SELECT ${JOB_COLUMNS} FROM ${table('ADMIN_JOB_OFFERS')} WHERE ID = ? AND ACTIVE = 1`,
    [id],
  );
  return rows.length ? mapJob(rows[0]) : null;
}

async function jobSlugTaken(slug, exceptId) {
  const rows = await adminQuery(
    `SELECT ID FROM ${table('ADMIN_JOB_OFFERS')} WHERE SLUG = ? AND ACTIVE = 1`,
    [slug],
  );
  return rows.some((row) => String(row.ID).trim() !== exceptId);
}

async function uniqueJobSlug(base, exceptId) {
  const root = slugify(base) || 'oferta';
  let candidate = root;
  let index = 2;
  while (await jobSlugTaken(candidate, exceptId)) {
    candidate = `${root}-${index}`;
    index += 1;
  }
  return candidate;
}

async function createJob(payload, actor) {
  const now = new Date().toISOString();
  const id = str(payload.id, 64) || newId('job');
  const slug = await uniqueJobSlug(payload.slug || payload.title, id);
  await adminQuery(
    `INSERT INTO ${table('ADMIN_JOB_OFFERS')}
      (ID, SLUG, TITLE, DEPARTMENT, LOCATION, JOB_TYPE, SCHEDULE, DESCRIPTION,
       RESPONSIBILITIES, REQUIREMENTS, OFFERS, DETAILS, ICON, ACCENT, STATUS,
       PRIORITY, VALID_UNTIL, ACTIVE, CREATED_BY, UPDATED_BY)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`,
    [
      id,
      slug,
      str(payload.title, 160),
      str(payload.department, 80),
      str(payload.location, 80),
      str(payload.type, 80),
      str(payload.schedule, 80),
      str(payload.description, 2000),
      listToText(payload.responsibilities),
      listToText(payload.requirements),
      listToText(payload.offers),
      serializeDetails(payload.details),
      str(payload.icon, 24) || 'warehouse',
      str(payload.accent, 24) || '#C24A1F',
      payload.status === 'published' ? 'published' : 'draft',
      clampPriority(payload.priority),
      validUntilParam(payload.validUntil),
      actor,
      actor,
    ],
  );
  await logActivity({
    kind: 'create',
    entity: 'Oferta',
    detail: `${str(payload.title, 160) || 'Oferta'} · creada`,
    actor,
  });
  return getJob(id);
}

async function updateJob(id, payload, actor) {
  const current = await getJob(id);
  if (!current) return null;
  const slug = await uniqueJobSlug(payload.slug || payload.title || current.title, id);
  await adminQuery(
    `UPDATE ${table('ADMIN_JOB_OFFERS')} SET
      SLUG = ?, TITLE = ?, DEPARTMENT = ?, LOCATION = ?, JOB_TYPE = ?, SCHEDULE = ?,
      DESCRIPTION = ?, RESPONSIBILITIES = ?, REQUIREMENTS = ?, OFFERS = ?, DETAILS = ?,
      ICON = ?, ACCENT = ?, STATUS = ?, PRIORITY = ?, VALID_UNTIL = ?,
      UPDATED_AT = CURRENT TIMESTAMP, UPDATED_BY = ?
     WHERE ID = ? AND ACTIVE = 1`,
    [
      slug,
      str(payload.title, 160),
      str(payload.department, 80),
      str(payload.location, 80),
      str(payload.type, 80),
      str(payload.schedule, 80),
      str(payload.description, 2000),
      listToText(payload.responsibilities),
      listToText(payload.requirements),
      listToText(payload.offers),
      serializeDetails(payload.details),
      str(payload.icon, 24) || 'warehouse',
      str(payload.accent, 24) || '#C24A1F',
      payload.status === 'published' ? 'published' : 'draft',
      clampPriority(payload.priority),
      validUntilParam(payload.validUntil),
      actor,
      id,
    ],
  );
  await logActivity({
    kind: 'update',
    entity: 'Oferta',
    detail: `${str(payload.title, 160) || current.title} · actualizada`,
    actor,
  });
  return getJob(id);
}

async function setJobStatus(id, status, actor) {
  const current = await getJob(id);
  if (!current) return null;
  const next = status === 'published' ? 'published' : 'draft';
  await adminQuery(
    `UPDATE ${table('ADMIN_JOB_OFFERS')}
       SET STATUS = ?, UPDATED_AT = CURRENT TIMESTAMP, UPDATED_BY = ?
     WHERE ID = ? AND ACTIVE = 1`,
    [next, actor, id],
  );
  await logActivity({
    kind: next === 'published' ? 'publish' : 'status',
    entity: 'Oferta',
    detail:
      next === 'published'
        ? `${current.title} · publicada`
        : `${current.title} · pasada a borrador`,
    actor,
  });
  return getJob(id);
}

async function deleteJob(id, actor) {
  const current = await getJob(id);
  if (!current) return false;
  await adminQuery(
    `UPDATE ${table('ADMIN_JOB_OFFERS')}
       SET ACTIVE = 0, DELETED_AT = CURRENT TIMESTAMP, UPDATED_AT = CURRENT TIMESTAMP, UPDATED_BY = ?
     WHERE ID = ? AND ACTIVE = 1`,
    [actor, id],
  );
  // Nada se borra físicamente: se confirma que la baja lógica se aplicó de verdad.
  if (!(await confirmSoftDeleted('ADMIN_JOB_OFFERS', id))) return false;
  await logActivity({
    kind: 'delete',
    entity: 'Oferta',
    detail: `${current.title} · eliminada`,
    actor,
  });
  return true;
}

async function duplicateJob(id, actor) {
  const current = await getJob(id);
  if (!current) return null;
  return createJob(
    {
      ...current,
      id: newId('job'),
      slug: `${current.slug}-copia`,
      title: `${current.title} (copia)`,
      status: 'draft',
    },
    actor,
  );
}

/* ------------------------------------------------------------- magazines */

function mapMagazine(row) {
  return {
    id: String(row.ID).trim(),
    title: String(row.TITLE).trim(),
    edition: String(row.EDITION).trim(),
    date: row.PUB_DATE ? String(row.PUB_DATE).slice(0, 10) : '',
    description: String(row.DESCRIPTION).trim(),
    pdfUrl: String(row.PDF_URL || '').trim(),
    pdfName: String(row.PDF_NAME || '').trim(),
    coverUrl: String(row.COVER_URL || '').trim(),
    status: String(row.STATUS).trim(),
    priority: clampPriority(row.PRIORITY),
    validUntil: iso(row.VALID_UNTIL),
    expired: Number(row.EXPIRED || 0) === 1,
    createdAt: iso(row.CREATED_AT),
    updatedAt: iso(row.UPDATED_AT),
    createdBy: String(row.CREATED_BY || '').trim(),
    updatedBy: String(row.UPDATED_BY || '').trim(),
  };
}

const MAGAZINE_COLUMNS = `ID, TITLE, EDITION, PUB_DATE, DESCRIPTION, PDF_URL, PDF_NAME,
  COVER_URL, STATUS, PRIORITY, VALID_UNTIL, ${EXPIRED_COLUMN},
  CREATED_AT, UPDATED_AT, CREATED_BY, UPDATED_BY`;

const ADMIN_UPLOAD_DIR = path.join(__dirname, '..', '..', 'uploads', 'admin');

function readUploadedPdf(pdfUrl) {
  const match = /^\/uploads\/admin\/([A-Za-z0-9._-]+\.pdf)$/.exec(String(pdfUrl || ''));
  if (!match) return null;
  try {
    return fs.readFileSync(path.join(ADMIN_UPLOAD_DIR, match[1]));
  } catch {
    return null;
  }
}

async function listMagazines() {
  const rows = await adminQuery(
    `SELECT ${MAGAZINE_COLUMNS} FROM ${table('ADMIN_MAGAZINES')}
      WHERE ACTIVE = 1 ORDER BY PUB_DATE DESC, UPDATED_AT DESC`,
  );
  return rows.map(mapMagazine);
}

async function getMagazine(id) {
  const rows = await adminQuery(
    `SELECT ${MAGAZINE_COLUMNS} FROM ${table('ADMIN_MAGAZINES')} WHERE ID = ? AND ACTIVE = 1`,
    [id],
  );
  return rows.length ? mapMagazine(rows[0]) : null;
}

async function createMagazine(payload, actor) {
  const id = str(payload.id, 64) || newId('mag');
  const pdfData = readUploadedPdf(payload.pdfUrl);
  await adminQuery(
    `INSERT INTO ${table('ADMIN_MAGAZINES')}
      (ID, TITLE, EDITION, PUB_DATE, DESCRIPTION, PDF_URL, PDF_NAME, COVER_URL,
       STATUS, PRIORITY, VALID_UNTIL, PDF_DATA, ACTIVE, CREATED_BY, UPDATED_BY)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,1,?,?)`,
    [
      id,
      str(payload.title, 160),
      str(payload.edition, 80),
      str(payload.date, 10) || null,
      str(payload.description, 2000),
      str(payload.pdfUrl, 500),
      str(payload.pdfName, 255),
      str(payload.coverUrl, 500),
      payload.status === 'published' ? 'published' : 'draft',
      clampPriority(payload.priority),
      validUntilParam(payload.validUntil),
      pdfData,
      actor,
      actor,
    ],
  );
  await logActivity({
    kind: 'create',
    entity: 'Revista',
    detail: `${str(payload.title, 160) || 'Revista'} · ${str(payload.edition, 80)} añadida`,
    actor,
  });
  return getMagazine(id);
}

async function updateMagazine(id, payload, actor) {
  const current = await getMagazine(id);
  if (!current) return null;
  const pdfData = readUploadedPdf(payload.pdfUrl);
  if (pdfData) {
    await adminQuery(
      `UPDATE ${table('ADMIN_MAGAZINES')} SET
        TITLE = ?, EDITION = ?, PUB_DATE = ?, DESCRIPTION = ?, PDF_URL = ?, PDF_NAME = ?,
        COVER_URL = ?, STATUS = ?, PRIORITY = ?, VALID_UNTIL = ?, PDF_DATA = ?,
        UPDATED_AT = CURRENT TIMESTAMP, UPDATED_BY = ?
       WHERE ID = ? AND ACTIVE = 1`,
      [
        str(payload.title, 160),
        str(payload.edition, 80),
        str(payload.date, 10) || null,
        str(payload.description, 2000),
        str(payload.pdfUrl, 500),
        str(payload.pdfName, 255),
        str(payload.coverUrl, 500),
        payload.status === 'published' ? 'published' : 'draft',
        clampPriority(payload.priority),
        validUntilParam(payload.validUntil),
        pdfData,
        actor,
        id,
      ],
    );
  } else {
    await adminQuery(
      `UPDATE ${table('ADMIN_MAGAZINES')} SET
        TITLE = ?, EDITION = ?, PUB_DATE = ?, DESCRIPTION = ?, PDF_URL = ?, PDF_NAME = ?,
        COVER_URL = ?, STATUS = ?, PRIORITY = ?, VALID_UNTIL = ?,
        UPDATED_AT = CURRENT TIMESTAMP, UPDATED_BY = ?
       WHERE ID = ? AND ACTIVE = 1`,
      [
        str(payload.title, 160),
        str(payload.edition, 80),
        str(payload.date, 10) || null,
        str(payload.description, 2000),
        str(payload.pdfUrl, 500),
        str(payload.pdfName, 255),
        str(payload.coverUrl, 500),
        payload.status === 'published' ? 'published' : 'draft',
        clampPriority(payload.priority),
        validUntilParam(payload.validUntil),
        actor,
        id,
      ],
    );
  }
  await logActivity({
    kind: 'update',
    entity: 'Revista',
    detail: `${str(payload.title, 160) || current.title} · ${str(payload.edition, 80) || current.edition} actualizada`,
    actor,
  });
  return getMagazine(id);
}

async function setMagazineStatus(id, status, actor) {
  const current = await getMagazine(id);
  if (!current) return null;
  const next = status === 'published' ? 'published' : 'draft';
  await adminQuery(
    `UPDATE ${table('ADMIN_MAGAZINES')}
       SET STATUS = ?, UPDATED_AT = CURRENT TIMESTAMP, UPDATED_BY = ?
     WHERE ID = ? AND ACTIVE = 1`,
    [next, actor, id],
  );
  await logActivity({
    kind: next === 'published' ? 'publish' : 'status',
    entity: 'Revista',
    detail: `${current.title} · ${next === 'published' ? 'publicada' : 'pasada a borrador'}`,
    actor,
  });
  return getMagazine(id);
}

async function deleteMagazine(id, actor) {
  const current = await getMagazine(id);
  if (!current) return false;
  await adminQuery(
    `UPDATE ${table('ADMIN_MAGAZINES')}
       SET ACTIVE = 0, DELETED_AT = CURRENT TIMESTAMP, UPDATED_AT = CURRENT TIMESTAMP, UPDATED_BY = ?
     WHERE ID = ? AND ACTIVE = 1`,
    [actor, id],
  );
  // La revista se conserva en la tabla; solo deja de listarse y de publicarse.
  if (!(await confirmSoftDeleted('ADMIN_MAGAZINES', id))) return false;
  await logActivity({
    kind: 'delete',
    entity: 'Revista',
    detail: `${current.title} · ${current.edition} eliminada`,
    actor,
  });
  return true;
}

/* ---------------------------------------------------------- applications */

function mapApplication(row) {
  return {
    id: String(row.ID).trim(),
    jobId: String(row.JOB_ID || '').trim(),
    jobTitle: String(row.JOB_TITLE || '').trim(),
    name: String(row.NAME).trim(),
    email: String(row.EMAIL || '').trim(),
    phone: String(row.PHONE || '').trim(),
    sector: String(row.SECTOR || '').trim(),
    message: String(row.MESSAGE || '').trim(),
    cvName: String(row.CV_NAME || '').trim(),
    cvUrl: String(row.CV_URL || '').trim(),
    status: String(row.STATUS).trim(),
    notes: String(row.NOTES || '').trim(),
    createdAt: iso(row.CREATED_AT),
    updatedAt: iso(row.UPDATED_AT),
  };
}

async function listApplications() {
  const rows = await adminQuery(
    `SELECT ID, JOB_ID, JOB_TITLE, NAME, EMAIL, PHONE, SECTOR, MESSAGE, CV_NAME, CV_URL,
            STATUS, NOTES, CREATED_AT, UPDATED_AT
       FROM ${table('ADMIN_APPLICATIONS')}
      WHERE ACTIVE = 1 ORDER BY CREATED_AT DESC`,
  );
  return rows.map(mapApplication);
}

async function updateApplication(id, payload, actor) {
  const allowed = ['new', 'review', 'interview', 'rejected', 'hired'];
  const rows = await adminQuery(
    `SELECT ID, JOB_ID, JOB_TITLE, NAME, EMAIL, PHONE, SECTOR, MESSAGE,
            CV_NAME, CV_URL, STATUS, NOTES, CREATED_AT, UPDATED_AT, STATUS_CHANGED_AT
       FROM ${table('ADMIN_APPLICATIONS')}
      WHERE ID = ? AND ACTIVE = 1`,
    [id],
  );
  if (!rows.length) return { error: 'missing' };
  const current = rows[0];
  const currentStatus = String(current.STATUS || '').trim();
  const requested =
    payload.status === undefined ? currentStatus : String(payload.status || '').trim();
  if (!allowed.includes(requested)) return { error: 'invalid' };

  if (requested !== currentStatus) {
    const next = APPLICATION_TRANSITIONS[currentStatus] || [];
    if (!next.includes(requested)) {
      return {
        error: 'transition',
        previousStatus: currentStatus,
        nextStatus: requested,
      };
    }
  }

  await adminQuery(
    `UPDATE ${table('ADMIN_APPLICATIONS')}
       SET STATUS = ?, NOTES = ?, UPDATED_AT = CURRENT TIMESTAMP,
           STATUS_CHANGED_AT = CASE WHEN STATUS <> ? THEN CURRENT TIMESTAMP ELSE STATUS_CHANGED_AT END
     WHERE ID = ? AND ACTIVE = 1`,
    [requested, str(payload.notes, 4000), requested, id],
  );
  await logActivity({
    kind: 'status',
    entity: 'Candidatura',
    detail: `${str(payload.name, 160) || 'Candidatura'} · ${requested}`,
    actor,
  });
  return {
    previousStatus: currentStatus,
    statusChanged: currentStatus !== requested,
    application: mapApplication({
      ...current,
      STATUS: requested,
      NOTES: str(payload.notes, 4000),
    }),
  };
}

async function deleteApplication(id, actor) {
  const rows = await adminQuery(
    `SELECT NAME, CV_URL FROM ${table('ADMIN_APPLICATIONS')} WHERE ID = ? AND ACTIVE = 1`,
    [id],
  );
  if (!rows.length) return false;
  await adminQuery(
    `UPDATE ${table('ADMIN_APPLICATIONS')}
       SET ACTIVE = 0, DELETED_AT = CURRENT TIMESTAMP, UPDATED_AT = CURRENT TIMESTAMP
     WHERE ID = ? AND ACTIVE = 1`,
    [id],
  );
  // Nada se borra físicamente: la candidatura y su CV se conservan. Solo salen
  // de la lista del panel y dejan de contar para las reglas de candidatura.
  if (!(await confirmSoftDeleted('ADMIN_APPLICATIONS', id))) return false;
  await logActivity({
    kind: 'delete',
    entity: 'Candidatura',
    detail: `${String(rows[0].NAME).trim()} · eliminada`,
    actor,
  });
  return true;
}

function addCalendarDays(value, days) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  const result = new Date(date);
  result.setDate(result.getDate() + days);
  return result;
}

function applicationDate(row) {
  const raw = row.STATUS_CHANGED_AT || row.UPDATED_AT || row.CREATED_AT;
  const date = new Date(String(raw || '').replace(' ', 'T'));
  return Number.isNaN(date.getTime()) ? null : date;
}

/**
 * Reglas de candidatura:
 * - Una sola candidatura activa por persona.
 * - Tras un rechazo, 20 días naturales de espera.
 */
async function applicationEligibility(email) {
  const normalized = str(email, 160).toLowerCase();
  if (!normalized) {
    return {
      allowed: false,
      code: 'EMAIL_REQUIRED',
      message: 'Necesitamos tu email para comprobar si ya tienes una candidatura.',
    };
  }
  const rows = await adminQuery(
    `SELECT ID, JOB_ID, JOB_TITLE, STATUS, CREATED_AT, UPDATED_AT, STATUS_CHANGED_AT
       FROM ${table('ADMIN_APPLICATIONS')}
      WHERE ACTIVE = 1 AND LOWER(EMAIL) = ?
      ORDER BY CREATED_AT DESC`,
    [normalized],
  );
  const active = rows.find((row) =>
    ACTIVE_APPLICATION_STATUSES.includes(String(row.STATUS || '').trim()),
  );
  if (active) {
    const title = String(active.JOB_TITLE || '').trim();
    return {
      allowed: false,
      code: 'APPLICATION_ACTIVE',
      message: title
        ? `Ya tienes una candidatura activa para ${title}. Cuando el equipo la resuelva podrás enviar otra.`
        : 'Ya tienes una candidatura activa. Cuando el equipo la resuelva podrás enviar otra.',
    };
  }
  const rejected = rows.filter(
    (row) => String(row.STATUS || '').trim() === 'rejected',
  );
  if (rejected.length) {
    const since = applicationDate(rejected[0]);
    const until = since ? addCalendarDays(since, REJECT_COOLDOWN_DAYS) : null;
    if (until && Date.now() < until.getTime()) {
      const formatted = until.toLocaleDateString('es-ES', {
        day: '2-digit',
        month: 'long',
        year: 'numeric',
      });
      return {
        allowed: false,
        code: 'REJECT_COOLDOWN',
        message: `Descartamos tu candidatura hace menos de ${REJECT_COOLDOWN_DAYS} días. Podrás volver a enviarla a partir del ${formatted}.`,
        retryAt: until.toISOString(),
      };
    }
  }
  return { allowed: true };
}

async function withApplicationLock(key, task) {
  while (applicationLocks.has(key)) {
    await applicationLocks.get(key).catch(() => {});
  }
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  applicationLocks.set(key, gate);
  try {
    return await task();
  } finally {
    applicationLocks.delete(key);
    release();
  }
}

async function createApplication(payload, meta = {}) {
  const name = str(payload.name, 160);
  const email = str(payload.email, 160).toLowerCase();
  if (!name) return { blocked: { code: 'NAME_REQUIRED', message: 'El nombre es obligatorio.' } };
  if (!email) return { blocked: { code: 'EMAIL_REQUIRED', message: 'El email es obligatorio.' } };

  return withApplicationLock(email, async () => {
    const eligibility = await applicationEligibility(email);
    if (!eligibility.allowed) return { blocked: eligibility };

    const jobId = str(payload.jobId, 64);
    let jobTitle = str(payload.jobTitle, 160);
    if (jobId) {
      const job = await getPublicJob(jobId);
      if (!job) {
        return {
          blocked: {
            code: 'JOB_UNAVAILABLE',
            message: 'Esta oferta ya no está disponible. Elige otra o envía una candidatura espontánea.',
          },
        };
      }
      jobTitle = job.title;
    }
    const candidateUrl = str(payload.cvUrl, 500);
    const cvUrl = /^\/api\/admin\/cv\/[A-Za-z0-9._-]+\.pdf$/.test(candidateUrl)
      ? candidateUrl
      : '';
    const id = newId('app');
    await adminQuery(
      `INSERT INTO ${table('ADMIN_APPLICATIONS')}
        (ID, JOB_ID, JOB_TITLE, NAME, EMAIL, PHONE, SECTOR, MESSAGE, CV_NAME, CV_URL, STATUS, NOTES, ACTIVE)
       VALUES (?,?,?,?,?,?,?,?,?,?,'new','',1)`,
      [
        id,
        jobId,
        jobTitle,
        name,
        email,
        str(payload.phone, 40),
        str(payload.sector, 80),
        str(payload.message, 4000),
        str(payload.cvName, 255),
        cvUrl,
      ],
    );
    await logActivity({
      kind: 'create',
      entity: 'Candidatura',
      detail: `${name} · candidatura recibida${meta.ip ? ` desde ${meta.ip}` : ''}`,
      actor: name,
    });

    const settings = await getSettings().catch(() => null);
    const inbox = (settings && settings.rrhhEmail) || 'cv.rrhh@maripepa.es';
    emailService
      .sendApplicationNotification(
        {
          name,
          email,
          phone: str(payload.phone, 40),
          sector: str(payload.sector, 80),
          message: str(payload.message, 4000),
          jobTitle,
          cvName: str(payload.cvName, 255),
        },
        inbox,
      )
      .catch((error) => {
        logger.warn('Aviso de candidatura no enviado', { message: error.message });
      });

    return { id, jobTitle, name, email };
  });
}

/* ------------------------------------------------------------ team/users */

function mapUser(row) {
  return {
    id: String(row.ID).trim(),
    name: String(row.NAME || '').trim(),
    email: String(row.EMAIL).trim(),
    username: usernameOf(row),
    role: String(row.ROLE).trim(),
    status: String(row.STATUS).trim(),
    lastAccess: iso(row.LAST_ACCESS),
    createdAt: iso(row.CREATED_AT),
  };
}

async function listUsers() {
  const rows = await adminQuery(
    `SELECT ID, NAME, EMAIL, ROLE, STATUS, LAST_ACCESS, CREATED_AT
       FROM ${table('ADMIN_USERS')} WHERE ACTIVE = 1 ORDER BY CREATED_AT ASC`,
  );
  return rows.map(mapUser);
}

async function findUserByEmail(email) {
  const rows = await adminQuery(
    `SELECT ID, NAME, EMAIL, ROLE, STATUS, PASSWORD_HASH, LAST_ACCESS, CREATED_AT
       FROM ${table('ADMIN_USERS')}
      WHERE LOWER(EMAIL) = ? AND ACTIVE = 1`,
    [String(email || '').trim().toLowerCase()],
  );
  return rows.length ? rows[0] : null;
}

async function inviteUser(payload, actor) {
  const email = str(payload.email, 160).toLowerCase();
  if (!email) return { error: 'email' };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return { error: 'email' };
  const existing = await findUserByEmail(email);
  if (existing) return { error: 'exists' };
  const name =
    str(payload.name, 120) ||
    email
      .split('@')[0]
      .replace(/[._-]+/g, ' ')
      .replace(/\b\w/g, (character) => character.toUpperCase());
  const temporary = str(payload.password, 120);
  if (temporary && temporary.length < 10) return { error: 'weak' };
  const id = newId('team');
  const role = payload.role === 'admin' ? 'admin' : 'editor';

  if (temporary) {
    const hash = await bcrypt.hash(temporary, BCRYPT_ROUNDS);
    await adminQuery(
      `INSERT INTO ${table('ADMIN_USERS')}
        (ID, EMAIL, NAME, ROLE, PASSWORD_HASH, STATUS, ACTIVE)
       VALUES (?,?,?,?,?,'active',1)`,
      [id, email, name, role, hash],
    );
    await logActivity({
      kind: 'create',
      entity: 'Equipo',
      detail: `Acceso creado para ${email}`,
      actor,
    });
    return { ok: true, emailSent: false };
  }

  // Invitación: contraseña temporal nueva enviada por correo. Hasta que el
  // correo sale queda como pendiente para que el panel permita reenviarla.
  const generated = crypto.randomBytes(9).toString('base64url');
  const hash = await bcrypt.hash(generated, BCRYPT_ROUNDS);
  await adminQuery(
    `INSERT INTO ${table('ADMIN_USERS')}
      (ID, EMAIL, NAME, ROLE, PASSWORD_HASH, STATUS, ACTIVE)
     VALUES (?,?,?,?,?,'invited',1)`,
    [id, email, name, role, hash],
  );
  const sent = await emailService.sendTeamInviteEmail({
    to: email,
    name,
    role,
    temporaryPassword: generated,
  });
  const emailSent = Boolean(sent && sent.success);
  if (!emailSent) {
    // Si no sale el correo, no dejar una cuenta pendiente con contraseña
    // desconocida: se da de baja y el admin puede reintentar la invitación.
    await adminQuery(
      `UPDATE ${table('ADMIN_USERS')}
          SET ACTIVE = 0, DELETED_AT = CURRENT TIMESTAMP, UPDATED_AT = CURRENT TIMESTAMP
        WHERE ID = ? AND ACTIVE = 1`,
      [id],
    );
    await logActivity({
      kind: 'invite',
      entity: 'Equipo',
      detail: `Invitación fallida para ${email}`,
      actor,
    });
    return { error: 'email' };
  }
  await adminQuery(
    `UPDATE ${table('ADMIN_USERS')} SET STATUS = 'active', UPDATED_AT = CURRENT TIMESTAMP
      WHERE ID = ? AND ACTIVE = 1`,
    [id],
  );
  await logActivity({
    kind: 'invite',
    entity: 'Equipo',
    detail: `Invitación enviada a ${email}`,
    actor,
  });
  return { ok: true, emailSent: true };
}

async function resendInvite(id, actor) {
  const key = str(id, 64);
  if (!key) return null;
  const rows = await adminQuery(
    `SELECT ID, EMAIL, NAME, ROLE FROM ${table('ADMIN_USERS')}
      WHERE ID = ? AND ACTIVE = 1`,
    [key],
  );
  if (!rows.length) return null;
  const email = String(rows[0].EMAIL).trim();
  const name = String(rows[0].NAME || '').trim();
  const role = String(rows[0].ROLE || '').trim();
  const generated = crypto.randomBytes(9).toString('base64url');
  const hash = await bcrypt.hash(generated, BCRYPT_ROUNDS);
  await adminQuery(
    `UPDATE ${table('ADMIN_USERS')}
        SET PASSWORD_HASH = ?, STATUS = 'invited', UPDATED_AT = CURRENT TIMESTAMP
      WHERE ID = ? AND ACTIVE = 1`,
    [hash, key],
  );
  const sent = await emailService.sendTeamInviteEmail({
    to: email,
    name,
    role,
    temporaryPassword: generated,
  });
  const emailSent = Boolean(sent && sent.success);
  await logActivity({
    kind: 'invite',
    entity: 'Equipo',
    detail: emailSent
      ? `Invitación reenviada a ${email}`
      : `Invitación pendiente para ${email}`,
    actor,
  });
  if (!emailSent) return { error: 'email' };
  await adminQuery(
    `UPDATE ${table('ADMIN_USERS')} SET STATUS = 'active', UPDATED_AT = CURRENT TIMESTAMP
      WHERE ID = ? AND ACTIVE = 1`,
    [key],
  );
  return { ok: true, emailSent: true };
}

async function revokeUser(id, actor) {
  const key = str(id, 64);
  if (!key) return false;
  const rows = await adminQuery(
    `SELECT NAME, EMAIL, ACTIVE FROM ${table('ADMIN_USERS')} WHERE ID = ?`,
    [key],
  );
  // Sin fila o ya dado de baja: no hay nada que revocar y el panel debe saberlo.
  if (!rows.length) return false;
  if (Number(rows[0].ACTIVE) !== 1) return false;
  await adminQuery(
    `UPDATE ${table('ADMIN_USERS')}
       SET ACTIVE = 0, DELETED_AT = CURRENT TIMESTAMP, UPDATED_AT = CURRENT TIMESTAMP
     WHERE ID = ? AND ACTIVE = 1`,
    [key],
  );
  // El UPDATE no informa de filas afectadas: se confirma releyendo el estado real.
  if (!(await confirmSoftDeleted('ADMIN_USERS', key))) return false;
  await adminQuery(
    `UPDATE ${table('ADMIN_SESSIONS')} SET ACTIVE = 0 WHERE USER_ID = ? AND ACTIVE = 1`,
    [key],
  );
  await logActivity({
    kind: 'delete',
    entity: 'Equipo',
    detail: `Acceso revocado a ${String(rows[0].NAME).trim()}`,
    actor,
  });
  return true;
}

/* -------------------------------------------------------------- activity */

async function logActivity({ kind, entity, detail, actor }) {
  try {
    await adminQuery(
      `INSERT INTO ${table('ADMIN_ACTIVITY')}
        (ID, KIND, ENTITY, DETAIL, USER_EMAIL, USER_NAME, ACTIVE)
       VALUES (?,?,?,?,?,?,1)`,
      [
        newId('act'),
        str(kind, 24) || 'update',
        str(entity, 40),
        str(detail, 500),
        str(actor, 160),
        str(actor, 120),
      ],
    );
  } catch (error) {
    logger.warn('No se pudo registrar actividad del panel', { message: error.message });
  }
}

async function listActivity() {
  const rows = await adminQuery(
    `SELECT ID, KIND, ENTITY, DETAIL, USER_EMAIL, USER_NAME, CREATED_AT
       FROM ${table('ADMIN_ACTIVITY')}
      WHERE ACTIVE = 1 ORDER BY CREATED_AT DESC
      FETCH FIRST 80 ROWS ONLY`,
  );
  return rows.map((row) => ({
    id: String(row.ID).trim(),
    kind: String(row.KIND).trim(),
    entity: String(row.ENTITY).trim(),
    detail: String(row.DETAIL).trim(),
    user: String(row.USER_NAME || row.USER_EMAIL || '').trim(),
    at: iso(row.CREATED_AT),
  }));
}

/* -------------------------------------------------------------- settings */

async function getSettings() {
  const rows = await adminQuery(
    `SELECT SETTING_KEY, SETTING_VALUE FROM ${table('ADMIN_SETTINGS')}`,
  );
  const stored = {};
  rows.forEach((row) => {
    stored[String(row.SETTING_KEY).trim()] = String(row.SETTING_VALUE ?? '');
  });
  const merged = { ...DEFAULT_SETTINGS, ...stored };
  return {
    rrhhEmail: merged.rrhh_email,
    phone: merged.phone,
    offersPublic: merged.offers_public === '1',
    applicationsOpen: merged.applications_open === '1',
    internalNote: merged.internal_note,
  };
}

async function saveSettings(settings, actor) {
  const entries = {
    rrhh_email: str(settings.rrhhEmail, 160) || DEFAULT_SETTINGS.rrhh_email,
    phone: str(settings.phone, 40),
    offers_public: settings.offersPublic ? '1' : '0',
    applications_open: settings.applicationsOpen ? '1' : '0',
    internal_note: str(settings.internalNote, 4000),
  };
  for (const [key, value] of Object.entries(entries)) {
    const existing = await adminQuery(
      `SELECT SETTING_KEY FROM ${table('ADMIN_SETTINGS')} WHERE SETTING_KEY = ?`,
      [key],
    );
    if (existing.length) {
      await adminQuery(
        `UPDATE ${table('ADMIN_SETTINGS')}
            SET SETTING_VALUE = ?, UPDATED_AT = CURRENT TIMESTAMP, UPDATED_BY = ?
          WHERE SETTING_KEY = ?`,
        [value, actor, key],
      );
    } else {
      await adminQuery(
        `INSERT INTO ${table('ADMIN_SETTINGS')}
          (SETTING_KEY, SETTING_VALUE, UPDATED_BY) VALUES (?,?,?)`,
        [key, value, actor],
      );
    }
  }
  await logActivity({
    kind: 'settings',
    entity: 'Ajustes',
    detail: 'Configuración de RRHH actualizada',
    actor,
  });
  return getSettings();
}

/* ------------------------------------------------------------------ auth */

async function recordAttempt(email, ip, success) {
  try {
    await adminQuery(
      `INSERT INTO ${table('ADMIN_LOGIN_ATTEMPTS')} (ID, EMAIL, IP, SUCCESS)
       VALUES (?,?,?,?)`,
      [newId('login'), str(email, 160).toLowerCase(), str(ip, 64), success ? 1 : 0],
    );
  } catch (error) {
    logger.warn('No se pudo registrar intento de acceso', { message: error.message });
  }
}

async function failedAttempts(email, ip) {
  const rows = await adminQuery(
    `SELECT COUNT(*) AS N FROM ${table('ADMIN_LOGIN_ATTEMPTS')}
      WHERE (LOWER(EMAIL) = ? OR IP = ?) AND SUCCESS = 0
        AND CREATED_AT > CURRENT TIMESTAMP - ${ATTEMPT_WINDOW_MINUTES} MINUTES`,
    [String(email || '').trim().toLowerCase(), str(ip, 64)],
  );
  return Number(rows[0] ? rows[0].N : 0);
}

async function createSession(user, ip, userAgent) {
  const token = crypto.randomBytes(32).toString('hex');
  const stored = hashToken(token);
  await adminQuery(
    `DELETE FROM ${table('ADMIN_SESSIONS')}
      WHERE EXPIRES_AT <= CURRENT TIMESTAMP OR ACTIVE = 0`,
  );
  await adminQuery(
    `INSERT INTO ${table('ADMIN_SESSIONS')}
      (TOKEN, USER_ID, EMAIL, IP, USER_AGENT, ACTIVE, EXPIRES_AT)
     VALUES (?,?,?,?,?,1,CURRENT TIMESTAMP + ${SESSION_HOURS} HOURS)`,
    [stored, user.id, user.email, str(ip, 64), str(userAgent, 300)],
  );
  await adminQuery(
    `UPDATE ${table('ADMIN_USERS')} SET LAST_ACCESS = CURRENT TIMESTAMP WHERE ID = ?`,
    [user.id],
  );
  return token;
}

async function getSession(token) {
  if (!token) return null;
  const rows = await adminQuery(
    `SELECT S.USER_ID, S.EMAIL, S.EXPIRES_AT, U.NAME, U.ROLE
       FROM ${table('ADMIN_SESSIONS')} S
       JOIN ${table('ADMIN_USERS')} U ON U.ID = S.USER_ID
      WHERE S.TOKEN = ? AND S.ACTIVE = 1 AND U.ACTIVE = 1
        AND S.EXPIRES_AT > CURRENT TIMESTAMP`,
    [hashToken(token)],
  );
  if (!rows.length) return null;
  return {
    id: String(rows[0].USER_ID).trim(),
    email: String(rows[0].EMAIL).trim(),
    name: String(rows[0].NAME).trim(),
    role: String(rows[0].ROLE).trim(),
    expiresAt: iso(rows[0].EXPIRES_AT),
  };
}

async function destroySession(token) {
  if (!token) return;
  await adminQuery(
    `UPDATE ${table('ADMIN_SESSIONS')}
       SET ACTIVE = 0, UPDATED_AT = CURRENT TIMESTAMP
     WHERE TOKEN = ? AND ACTIVE = 1`,
    [hashToken(token)],
  );
}

async function listSessions(currentToken) {
  await adminQuery(
    `DELETE FROM ${table('ADMIN_SESSIONS')}
      WHERE EXPIRES_AT <= CURRENT TIMESTAMP OR ACTIVE = 0`,
  );
  const rows = await adminQuery(
    `SELECT S.TOKEN, S.EMAIL, S.IP, S.USER_AGENT, S.CREATED_AT, S.EXPIRES_AT,
            U.NAME, U.ROLE
       FROM ${table('ADMIN_SESSIONS')} S
       JOIN ${table('ADMIN_USERS')} U ON U.ID = S.USER_ID
      WHERE S.ACTIVE = 1 AND U.ACTIVE = 1 AND S.EXPIRES_AT > CURRENT TIMESTAMP
      ORDER BY S.CREATED_AT DESC`,
  );
  const currentHash = currentToken ? hashToken(currentToken) : '';
  return rows.map((row) => ({
    token: String(row.TOKEN).trim(),
    email: String(row.EMAIL).trim(),
    name: String(row.NAME || '').trim(),
    role: String(row.ROLE || '').trim(),
    ip: String(row.IP || '').trim(),
    userAgent: String(row.USER_AGENT || '').trim(),
    createdAt: iso(row.CREATED_AT),
    expiresAt: iso(row.EXPIRES_AT),
    current: String(row.TOKEN).trim() === currentHash,
  }));
}

async function revokeSession(tokenHash, actor) {
  const rows = await adminQuery(
    `SELECT EMAIL FROM ${table('ADMIN_SESSIONS')} WHERE TOKEN = ? AND ACTIVE = 1`,
    [tokenHash],
  );
  if (!rows.length) return false;
  await adminQuery(
    `UPDATE ${table('ADMIN_SESSIONS')}
        SET ACTIVE = 0, UPDATED_AT = CURRENT TIMESTAMP
      WHERE TOKEN = ? AND ACTIVE = 1`,
    [tokenHash],
  );
  await logActivity({
    kind: 'security',
    entity: 'Sesión',
    detail: `Sesión revocada para ${String(rows[0].EMAIL).trim()}`,
    actor,
  });
  return true;
}

async function revokeOtherSessions(userId, currentToken, actor) {
  const currentHash = currentToken ? hashToken(currentToken) : '';
  await adminQuery(
    `UPDATE ${table('ADMIN_SESSIONS')}
        SET ACTIVE = 0, UPDATED_AT = CURRENT TIMESTAMP
      WHERE ACTIVE = 1 AND USER_ID = ? AND TOKEN <> ?`,
    [String(userId || ''), currentHash],
  );
  await logActivity({
    kind: 'security',
    entity: 'Sesión',
    detail: `Resto de sesiones revocadas (${String(userId || '').slice(0, 64)})`,
    actor,
  });
}

function fold(value) {
  return String(value || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim()
    .toLowerCase();
}

function usernameOf(row) {
  return fold(String(row.NAME || '').split(/\s+/)[0]);
}

/**
 * Acepta usuario o email. El usuario es el nombre de pila del equipo
 * (javier, diego, marirola, martin) sin distinguir mayúsculas ni tildes.
 * Si hay dos personas con el mismo nombre, hay que entrar con el email.
 */
async function resolveLoginUser(identifier) {
  const raw = String(identifier || '').trim();
  if (!raw) return null;
  if (raw.includes('@')) return findUserByEmail(raw.toLowerCase());
  const wanted = fold(raw);
  const rows = await adminQuery(
    `SELECT ID, EMAIL, NAME, ROLE, STATUS, PASSWORD_HASH, LAST_ACCESS, CREATED_AT
       FROM ${table('ADMIN_USERS')} WHERE ACTIVE = 1`,
  );
  const matches = rows.filter(
    (row) =>
      wanted === usernameOf(row) ||
      wanted === fold(String(row.EMAIL).split('@')[0]) ||
      wanted === fold(String(row.NAME)),
  );
  return matches.length === 1 ? matches[0] : null;
}

async function authenticate(identifier, password, ip, userAgent) {
  const address = fold(identifier);
  const attempts = await failedAttempts(address, ip);
  if (attempts >= MAX_FAILED_ATTEMPTS) {
    return { error: 'locked' };
  }
  const user = await resolveLoginUser(identifier);
  if (!user || user.STATUS === 'invited') {
    await recordAttempt(address, ip, false);
    return { error: 'credentials' };
  }
  const valid = await bcrypt.compare(String(password || ''), String(user.PASSWORD_HASH));
  if (!valid) {
    await recordAttempt(address, ip, false);
    return { error: 'credentials' };
  }
  await recordAttempt(address, ip, true);
  await adminQuery(
    `UPDATE ${table('ADMIN_USERS')}
       SET STATUS = 'active', LAST_ACCESS = CURRENT TIMESTAMP
     WHERE ID = ? AND ACTIVE = 1`,
    [String(user.ID).trim()],
  );
  const token = await createSession(
    { id: String(user.ID).trim(), email: String(user.EMAIL).trim() },
    ip,
    userAgent,
  );
  await logActivity({
    kind: 'login',
    entity: 'Acceso',
    detail: `${address} · sesión iniciada`,
    actor: String(user.NAME || address).trim(),
  });
  return {
    token,
    user: {
      id: String(user.ID).trim(),
      email: String(user.EMAIL).trim(),
      name: String(user.NAME).trim(),
      role: String(user.ROLE).trim(),
    },
  };
}

async function changePassword(userId, currentPassword, nextPassword) {
  const rows = await adminQuery(
    `SELECT PASSWORD_HASH FROM ${table('ADMIN_USERS')} WHERE ID = ? AND ACTIVE = 1`,
    [userId],
  );
  if (!rows.length) return { error: 'notfound' };
  const valid = await bcrypt.compare(
    String(currentPassword || ''),
    String(rows[0].PASSWORD_HASH),
  );
  if (!valid) return { error: 'current' };
  if (String(nextPassword || '').length < 10) return { error: 'weak' };
  const hash = await bcrypt.hash(String(nextPassword), BCRYPT_ROUNDS);
  await adminQuery(
    `UPDATE ${table('ADMIN_USERS')}
       SET PASSWORD_HASH = ?, STATUS = 'active', UPDATED_AT = CURRENT TIMESTAMP
     WHERE ID = ?`,
    [hash, userId],
  );
  return { ok: true };
}

/* ---------------------------------------------------------------- public */

async function listPublicJobs() {
  const settings = await getSettings();
  if (!settings.offersPublic) return [];
  const rows = await adminQuery(
    `SELECT ${JOB_COLUMNS} FROM ${table('ADMIN_JOB_OFFERS')}
      WHERE ACTIVE = 1 AND STATUS = 'published'
        AND (VALID_UNTIL IS NULL OR VALID_UNTIL >= CURRENT DATE)
      ORDER BY PRIORITY DESC, CREATED_AT DESC`,
  );
  return rows.map(mapJob);
}

async function getPublicJob(slug) {
  const rows = await adminQuery(
    `SELECT ${JOB_COLUMNS} FROM ${table('ADMIN_JOB_OFFERS')}
      WHERE ACTIVE = 1 AND STATUS = 'published' AND SLUG = ?
        AND (VALID_UNTIL IS NULL OR VALID_UNTIL >= CURRENT DATE)`,
    [slug],
  );
  return rows.length ? mapJob(rows[0]) : null;
}

async function listPublicMagazines() {
  const rows = await adminQuery(
    `SELECT ${MAGAZINE_COLUMNS} FROM ${table('ADMIN_MAGAZINES')}
      WHERE ACTIVE = 1 AND STATUS = 'published'
        AND (VALID_UNTIL IS NULL OR VALID_UNTIL >= CURRENT DATE)
      ORDER BY PRIORITY DESC, PUB_DATE DESC, CREATED_AT DESC`,
  );
  return rows.map(mapMagazine);
}

/* --------------------------------------------------------------- bootstrap */

async function bootstrap(actor) {
  const [jobs, magazines, applications, team, settings, activity] = await Promise.all([
    listJobs(),
    listMagazines(),
    listApplications(),
    listUsers(),
    getSettings(),
    listActivity(),
  ]);
  return {
    jobs,
    magazines,
    applications,
    team,
    settings,
    activity,
    meta: {
      actor,
      schema: SCHEMA,
      sessionHours: SESSION_HOURS,
      generatedAt: new Date().toISOString(),
    },
  };
}

async function ensureSeed(seedPassword) {
  const existing = await findUserByEmail('javier@mari-pepa.com');
  if (existing) return { created: false };
  const hash = await bcrypt.hash(seedPassword, BCRYPT_ROUNDS);
  await adminQuery(
    `INSERT INTO ${table('ADMIN_USERS')}
      (ID, EMAIL, NAME, ROLE, PASSWORD_HASH, STATUS, ACTIVE)
     VALUES (?,?,?,?,?,'active',1)`,
    [newId('team'), 'javier@mari-pepa.com', 'Javier', 'admin', hash],
  );
  return { created: true };
}

module.exports = {
  SCHEMA,
  iso,
  listJobs,
  getJob,
  createJob,
  updateJob,
  setJobStatus,
  deleteJob,
  duplicateJob,
  listMagazines,
  getMagazine,
  createMagazine,
  updateMagazine,
  setMagazineStatus,
  deleteMagazine,
  listApplications,
  updateApplication,
  deleteApplication,
  createApplication,
  applicationEligibility,
  APPLICATION_TRANSITIONS,
  listUsers,
  findUserByEmail,
  inviteUser,
  resendInvite,
  revokeUser,
  listActivity,
  logActivity,
  getSettings,
  saveSettings,
  authenticate,
  createSession,
  getSession,
  destroySession,
  listSessions,
  revokeSession,
  revokeOtherSessions,
  changePassword,
  failedAttempts,
  MAX_FAILED_ATTEMPTS,
  listPublicJobs,
  getPublicJob,
  listPublicMagazines,
  bootstrap,
  ensureSeed,
  slugify,
};
