import prisma from '../../lib/prisma.js';
import { DEFAULT_TENANT_SLUG, runWithTenantContext } from '../../lib/tenantContext.js';
import { createModuleLogger } from '../../config/logger.js';

const log = createModuleLogger('tenant');

// Upper bounds on caller-supplied selectors so oversized or malformed input is
// rejected before it reaches the database.
export const MAX_TENANT_SELECTOR_LENGTH = 128;
const TENANT_SELECTOR_PATTERN = /^[A-Za-z0-9._-]+$/;

export function validateTenantSelectors(req) {
  for (const header of ['x-tenant-id', 'x-tenant-slug']) {
    const value = req.headers[header];
    if (value === undefined) continue;
    if (typeof value !== 'string') return `${header} must be a single value`;
    const trimmed = value.trim();
    if (trimmed.length > MAX_TENANT_SELECTOR_LENGTH) {
      return `${header} exceeds ${MAX_TENANT_SELECTOR_LENGTH} characters`;
    }
    if (trimmed && !TENANT_SELECTOR_PATTERN.test(trimmed)) return `${header} is malformed`;
  }
  return null;
}


// A precedence list must include each supported selector once. If more than one
// header is supplied, one deterministic order is used instead of a database OR.
export function validateTenantResolutionConfiguration(env = process.env) {
  const raw = env.TENANT_RESOLUTION_PRECEDENCE ?? 'id,slug,host';
  const precedence = raw.split(',').map((part) => part.trim());
  if (precedence.length !== 3 || new Set(precedence).size !== 3 ||
      precedence.some((key) => !['id', 'slug', 'host'].includes(key))) {
    throw new Error('TENANT_RESOLUTION_PRECEDENCE must contain id,slug,host exactly once each');
  }
  const fallback = env.ALLOW_DEFAULT_TENANT_FALLBACK;
  if (fallback !== undefined && !['true', 'false'].includes(fallback)) {
    throw new Error('ALLOW_DEFAULT_TENANT_FALLBACK must be true or false');
  }
  return { precedence };
}

export function isDefaultTenantFallbackAllowed() {
  validateTenantResolutionConfiguration();
  if (process.env.ALLOW_DEFAULT_TENANT_FALLBACK !== undefined) {
    return process.env.ALLOW_DEFAULT_TENANT_FALLBACK === 'true';
  }
  return process.env.NODE_ENV !== 'production';
}

function extractHostname(req) {
  const forwardedHost = req.headers['x-forwarded-host'];
  const rawHost = Array.isArray(forwardedHost)
    ? forwardedHost[0]
    : forwardedHost || req.headers.host;

  if (!rawHost) return null;

  return rawHost.split(',')[0].trim().split(':')[0].toLowerCase();
}

async function findTenant(req) {
  const { precedence } = validateTenantResolutionConfiguration();
  const tenantId = req.headers['x-tenant-id'];
  const tenantSlug = req.headers['x-tenant-slug'];
  const hostname = extractHostname(req);
  const candidates = {
    id: typeof tenantId === 'string' && tenantId.trim() ? { id: tenantId.trim() } : null,
    slug: typeof tenantSlug === 'string' && tenantSlug.trim()
      ? { slug: tenantSlug.trim().toLowerCase() } : null,
    host: hostname && hostname !== 'localhost' && hostname !== '127.0.0.1'
      ? { domains: { has: hostname } } : null,
  };
  const select = {
    id: true, slug: true, name: true, status: true, domains: true,
    branding: true, configuration: true, metadata: true,
    createdAt: true, updatedAt: true,
  };
  for (const source of precedence) {
    if (!candidates[source]) continue;
    // An explicit higher-priority selector must not silently degrade to a lower one.
    return prisma.tenant.findFirst({ where: candidates[source], select });
  }
  if (!isDefaultTenantFallbackAllowed()) return undefined;
  return prisma.tenant.findFirst({
    where: { slug: DEFAULT_TENANT_SLUG }, select,
  });
}

export default async function tenantMiddleware(req, res, next) {
  const invalid = validateTenantSelectors(req);
  if (invalid) {
    log.warn({ message: 'tenant_selector_invalid', reason: invalid, path: req.path });
    return res.status(400).json({ error: invalid, code: 'TENANT_SELECTOR_INVALID' });
  }
  try {
    const tenant = await findTenant(req);

    if (tenant === undefined) {
      return res.status(400).json({ error: 'Tenant identifier required', code: 'TENANT_REQUIRED' });
    }

    if (!tenant) {
      return res.status(404).json({ error: 'Tenant not found', code: 'TENANT_NOT_FOUND' });
    }

    if (tenant.status !== 'active') {
      return res.status(403).json({ error: 'Tenant is not active', code: 'TENANT_INACTIVE' });
    }

    req.tenant = tenant;
    res.locals.tenant = tenant;
    res.setHeader('X-Tenant-Slug', tenant.slug);

    return runWithTenantContext(tenant, () => next());
  } catch (err) {
    // Failure telemetry: keep tenant selectors with the error so the lookup can be reconciled.
    log.error({
      message: 'tenant_resolution_failed',
      tenantId: req.headers['x-tenant-id'],
      tenantSlug: req.headers['x-tenant-slug'],
      path: req.path,
      error: err?.message,
    });
    return next(err);
  }
}
