/**
 * Image operation cluster: source-owned page images plus the v0.36 Phase 2
 * search_by_image op and its cluster-local budget/size config readers.
 * Operation constants stay module-private;
 * `imageOperations` below is spliced into the canonical `operations` array
 * in ../operations.ts at the cluster's original position (between the
 * search and tags spreads). Never import from '../operations.ts' here
 * (cycle).
 */

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { createHash, randomBytes } from 'node:crypto';
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import type { BrainEngine } from '../engine.ts';
import { isDurabilityHardened, commitWriteThroughFile } from '../brain-repo-durability.ts';
import { nativeImageResult } from '../native-image-result.ts';
import { isWriteTargetContained } from '../path-confine.ts';
import { resolveExcludePrivatePages, isPrivatePage } from '../search/private-visibility.ts';
import { sniffContentType } from '../search/image-loader.ts';
import { isValidSourceId, ALL_SOURCES } from '../source-id.ts';
import { resolvePageWriteTarget } from '../write-through.ts';
import { OperationError } from './contract.ts';
import type { Operation, OperationContext } from './contract.ts';
import {
  enforceClientSlugFence,
  enforceSubagentSlugFence,
  resolveRequestedScope,
  validateFilename,
  validatePageSlug,
} from './context.ts';

const OWNED_IMAGE_MAX_BYTES = 8 * 1024 * 1024;
const IMAGE_EXTENSIONS: Readonly<Record<string, 'image/png' | 'image/jpeg' | 'image/webp'>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

function imageSourceId(ctx: OperationContext, raw: unknown, mode: 'read' | 'write'): string {
  let sourceId = ctx.sourceId;
  if (raw !== undefined && raw !== null) {
    if (typeof raw !== 'string' || raw === ALL_SOURCES || !isValidSourceId(raw)) {
      throw new OperationError(
        'invalid_params',
        `${mode === 'write' ? 'put_image' : 'get_image'}: source_id must name exactly one registered source`,
      );
    }
    sourceId = raw;
  }

  if (ctx.remote !== false) {
    if (mode === 'write') {
      const authority = ctx.auth?.sourceId ?? ctx.sourceId;
      if (sourceId !== authority) {
        throw new OperationError('permission_denied', `source '${sourceId}' is outside your write authority`);
      }
    } else {
      const allowed = ctx.auth?.allowedSources;
      const scalar = ctx.auth?.sourceId ?? ctx.sourceId;
      if (allowed && allowed.length > 0 ? !allowed.includes(sourceId) : sourceId !== scalar) {
        throw new OperationError('permission_denied', `source '${sourceId}' is outside your read authority`);
      }
    }
  }
  return sourceId;
}

function strictBase64Image(
  encoded: string,
  declaredMime: string,
  filename: string,
): { bytes: Buffer; mimeType: 'image/png' | 'image/jpeg' | 'image/webp' } {
  if (encoded.length === 0 || encoded.length > Math.ceil(OWNED_IMAGE_MAX_BYTES / 3) * 4 + 4) {
    throw new OperationError('invalid_params', `Image exceeds the ${OWNED_IMAGE_MAX_BYTES}-byte limit`);
  }
  if (encoded.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) {
    throw new OperationError('invalid_params', 'content_base64 is not strict RFC 4648 base64');
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length === 0 || bytes.length > OWNED_IMAGE_MAX_BYTES || bytes.toString('base64') !== encoded) {
    throw new OperationError('invalid_params', 'content_base64 is malformed or exceeds the image limit');
  }

  let mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
  try {
    mimeType = sniffContentType(bytes);
  } catch (err) {
    throw new OperationError('invalid_params', err instanceof Error ? err.message : String(err));
  }
  const expected = IMAGE_EXTENSIONS[extname(filename).toLowerCase()];
  if (!expected) {
    throw new OperationError('invalid_params', 'filename extension must be .png, .jpg, .jpeg, or .webp');
  }
  if (declaredMime !== mimeType || expected !== mimeType) {
    throw new OperationError(
      'invalid_params',
      `Image signature is ${mimeType}, but mime_type/filename declare ${declaredMime}/${expected}`,
    );
  }
  return { bytes, mimeType };
}

function toPosix(path: string): string {
  return sep === '/' ? path : path.split(sep).join('/');
}

function relativeImageMetadata(
  pageFile: string,
  sourceRoot: string,
  imagePath: string,
): { image_ref: string; path: string } {
  const relToPage = toPosix(relative(dirname(pageFile), imagePath));
  return {
    image_ref: relToPage.startsWith('.') ? relToPage : `./${relToPage}`,
    path: toPosix(relative(sourceRoot, imagePath)),
  };
}

async function pageTargetOrThrow(ctx: OperationContext, pageSlug: string, sourceId: string) {
  const page = await ctx.engine.getPage(pageSlug, { sourceId });
  if (!page) {
    throw new OperationError('page_not_found', `Page not found in source '${sourceId}': ${pageSlug}`);
  }
  const target = await resolvePageWriteTarget(ctx.engine, pageSlug, sourceId);
  if (!target.ok) {
    throw new OperationError(
      'storage_error',
      `Source '${sourceId}' has no usable Forgejo working tree (${target.skipped})`,
      'Configure or restore the source local_path, then retry.',
    );
  }
  return { page, target };
}

function resolveOwnedImageRef(imageRef: string, pageFile: string, sourceRoot: string): string {
  if (
    imageRef.length === 0 || imageRef.length > 2048 || imageRef.includes('\0') ||
    imageRef.includes('\\') || imageRef.includes('?') || imageRef.includes('#') ||
    isAbsolute(imageRef) || /^[a-z][a-z0-9+.-]*:/i.test(imageRef) ||
    /%(?:2e|2f|5c)/i.test(imageRef)
  ) {
    throw new OperationError('invalid_params', 'image_ref must be a plain path relative to the page');
  }
  // `..` is intentionally allowed here because Markdown references are
  // page-relative (including the production fixture in this feature). The
  // realpath-aware confinement check below is authoritative and prevents an
  // escape from the owning source, including through symlinked ancestors.
  const imagePath = resolve(dirname(pageFile), imageRef);
  if (!isWriteTargetContained(imagePath, sourceRoot)) {
    throw new OperationError('permission_denied', 'image_ref escapes the owning source');
  }
  return imagePath;
}

const put_image: Operation = {
  name: 'put_image',
  description: 'Store a PNG, JPEG, or WebP image in the owning source repository beside the canonical page namespace. Returns a page-relative Markdown reference and content metadata; identical retries are no-ops.',
  params: {
    page_slug: { type: 'string', required: true, description: 'Canonical page slug that owns the image.' },
    filename: { type: 'string', required: true, description: 'Image filename (.png, .jpg, .jpeg, or .webp); no path components.' },
    content_base64: { type: 'string', required: true, description: 'Strict base64 image bytes. Maximum decoded size: 8 MiB.' },
    mime_type: { type: 'string', required: true, enum: ['image/png', 'image/jpeg', 'image/webp'], description: 'Declared MIME type; must match both file extension and magic bytes.' },
    alt_text: { type: 'string', description: 'Optional Markdown alternative text (maximum 500 characters).' },
    source_id: { type: 'string', description: 'Single source that owns the page. Defaults to the caller write source.' },
  },
  mutating: true,
  scope: 'write',
  handler: async (ctx, p) => {
    const pageSlug = p.page_slug as string;
    const filename = p.filename as string;
    const declaredMime = p.mime_type as string;
    const altText = p.alt_text === undefined ? filename : p.alt_text;
    if (typeof altText !== 'string' || altText.length > 500 || /[\r\n\[\]]/.test(altText)) {
      throw new OperationError('invalid_params', 'alt_text must be a single Markdown-safe line of at most 500 characters');
    }
    validatePageSlug(pageSlug);
    validateFilename(filename);
    if (filename.includes('/') || filename.includes('\\')) {
      throw new OperationError('invalid_params', 'filename must not contain path components');
    }
    enforceSubagentSlugFence(ctx, pageSlug, 'put_image');
    enforceClientSlugFence(ctx, pageSlug, 'put_image');
    const sourceId = imageSourceId(ctx, p.source_id, 'write');
    const { bytes, mimeType } = strictBase64Image(p.content_base64 as string, declaredMime, filename);
    const { target } = await pageTargetOrThrow(ctx, pageSlug, sourceId);
    const imagePath = join(target.sourceRoot, 'media', ...pageSlug.split('/'), 'attachments', filename);
    if (!isWriteTargetContained(imagePath, target.sourceRoot)) {
      throw new OperationError('permission_denied', 'Image target escapes the owning source');
    }

    const sha256 = createHash('sha256').update(bytes).digest('hex');
    let status: 'created' | 'updated' | 'unchanged' = 'created';
    if (existsSync(imagePath)) {
      if (lstatSync(imagePath).isSymbolicLink() || !statSync(imagePath).isFile()) {
        throw new OperationError('permission_denied', 'Image target is not a regular file');
      }
      const previous = readFileSync(imagePath);
      status = createHash('sha256').update(previous).digest('hex') === sha256 ? 'unchanged' : 'updated';
    }

    if (!ctx.dryRun && status !== 'unchanged') {
      const dir = dirname(imagePath);
      if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
      if (!isWriteTargetContained(imagePath, target.sourceRoot)) {
        throw new OperationError('permission_denied', 'Image target escaped through a symlinked directory');
      }
      const tmp = `${imagePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
      try {
        writeFileSync(tmp, bytes);
        renameSync(tmp, imagePath);
      } catch (err) {
        try { if (existsSync(tmp)) unlinkSync(tmp); } catch { /* best effort */ }
        throw err;
      }
      try {
        if (isDurabilityHardened(target.writeRoot)) {
          commitWriteThroughFile(target.writeRoot, imagePath, `${pageSlug} image ${filename}`);
        }
      } catch { /* same best-effort commit posture as put_page */ }
    }

    const refs = relativeImageMetadata(target.filePath, target.sourceRoot, imagePath);
    return {
      status: ctx.dryRun ? 'dry_run' : status,
      source_id: sourceId,
      page_slug: pageSlug,
      filename,
      ...refs,
      alt_text: altText,
      markdown_reference: `![${altText}](${refs.image_ref})`,
      mime_type: mimeType,
      size_bytes: bytes.length,
      sha256,
    };
  },
};

const get_image: Operation = {
  name: 'get_image',
  description: 'Resolve an image reference relative to its canonical page and return the real pixels as an MCP image content block plus small text metadata. The resolved file must remain inside the same source repository.',
  params: {
    page_slug: { type: 'string', required: true, description: 'Canonical page slug that owns or references the image.' },
    image_ref: { type: 'string', required: true, description: 'Markdown image path relative to the canonical page file. Bounded parent segments are allowed; source escape is refused.' },
    source_id: { type: 'string', description: 'Single source that owns the page. Defaults to the caller read source.' },
  },
  scope: 'read',
  handler: async (ctx, p) => {
    const pageSlug = p.page_slug as string;
    const imageRef = p.image_ref as string;
    validatePageSlug(pageSlug);
    const sourceId = imageSourceId(ctx, p.source_id, 'read');
    const { page, target } = await pageTargetOrThrow(ctx, pageSlug, sourceId);
    const excludePrivate = await resolveExcludePrivatePages(ctx.engine, ctx.remote);
    if (excludePrivate && isPrivatePage(page.frontmatter)) {
      throw new OperationError('page_not_found', `Page not found in source '${sourceId}': ${pageSlug}`);
    }
    const imagePath = resolveOwnedImageRef(imageRef, target.filePath, target.sourceRoot);
    if (!existsSync(imagePath) || lstatSync(imagePath).isSymbolicLink() || !statSync(imagePath).isFile()) {
      throw new OperationError('not_found', 'Image not found in the owning source');
    }
    const stat = statSync(imagePath);
    if (stat.size > OWNED_IMAGE_MAX_BYTES) {
      throw new OperationError('invalid_params', `Image exceeds the ${OWNED_IMAGE_MAX_BYTES}-byte read limit`);
    }
    const bytes = readFileSync(imagePath);
    if (bytes.length > OWNED_IMAGE_MAX_BYTES) {
      throw new OperationError('invalid_params', `Image exceeds the ${OWNED_IMAGE_MAX_BYTES}-byte read limit`);
    }
    let mimeType: 'image/png' | 'image/jpeg' | 'image/webp';
    try {
      mimeType = sniffContentType(bytes);
    } catch (err) {
      throw new OperationError('invalid_params', err instanceof Error ? err.message : String(err));
    }
    const expected = IMAGE_EXTENSIONS[extname(imagePath).toLowerCase()];
    if (expected !== mimeType) {
      throw new OperationError('invalid_params', 'Image extension does not match its actual signature');
    }
    const refs = relativeImageMetadata(target.filePath, target.sourceRoot, imagePath);
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return nativeImageResult({
      source_id: sourceId,
      page_slug: pageSlug,
      ...refs,
      mime_type: mimeType,
      size_bytes: bytes.length,
      sha256,
    }, { bytes, mimeType });
  },
};

// --- v0.36 Phase 2: search_by_image (image-as-query) ---

const search_by_image: Operation = {
  name: 'search_by_image',
  description:
    'v0.36 cross-modal Phase 2: image-as-query retrieval. Accepts a local path (CLI), data: URI, or http(s):// URL ' +
    '(SSRF-defended). Returns visually-similar image chunks plus any OCR text they carry. Optional `query` text ' +
    'refinement merges via weighted RRF (D13 hybrid intersect). True image→full-text-knowledge requires Phase 3 ' +
    '(`gbrain reindex --multimodal` + `search.unified_multimodal: true`).',
  params: {
    image_path: { type: 'string', description: 'Absolute path to image (local CLI callers only — rejected for remote MCP per D18).' },
    image_url: { type: 'string', description: 'http(s):// URL to image. SSRF-defended; max 3 redirect hops; 10MB cap.' },
    image_data: { type: 'string', description: 'Base64-encoded image bytes (preferred for remote MCP callers). PNG/JPEG/WebP only.' },
    image_mime: { type: 'string', description: 'Optional MIME hint when ambiguous. Magic-byte sniff is authoritative.' },
    query: { type: 'string', description: 'Optional text refinement; runs hybrid intersect via D13 weighted RRF.' },
    limit: { type: 'number', description: 'Max results (default 20)' },
    offset: { type: 'number', description: 'Skip first N results (for pagination)' },
    source_id: { type: 'string', description: "Scope to a single source. Defaults to ctx.sourceId. '__all__' spans every source for trusted local callers, your granted sources for remote callers." },
  },
  scope: 'read',
  // NOT localOnly: remote MCP callers can pass image_url or image_data
  // (subject to D18 image_path ban + D12 size cap + D23-#6 spend cap).
  handler: async (ctx, p) => {
    const imagePath = p.image_path as string | undefined;
    const imageUrl = p.image_url as string | undefined;
    const imageData = p.image_data as string | undefined;
    const imageMime = (p.image_mime as string) || undefined;
    const queryRefinement = p.query as string | undefined;
    const sourceIdParam = typeof p.source_id === 'string' ? p.source_id : undefined;

    // D18 P0 — remote callers cannot pass image_path. Rejecting at handler
    // entry, before any file I/O fires. validateParams catches it too at the
    // dispatch layer; this is defense-in-depth.
    if (ctx.remote === true && imagePath) {
      throw new Error(
        'permission_denied: image_path is not permitted for remote callers (D18). ' +
        'Use image_url or image_data instead.',
      );
    }

    if (!imagePath && !imageUrl && !imageData) {
      throw new Error('search_by_image requires one of: image_path, image_url, image_data');
    }
    if ([imagePath, imageUrl, imageData].filter(Boolean).length > 1) {
      throw new Error('search_by_image accepts only one of: image_path, image_url, image_data');
    }

    // D23-#6 — remote OAuth clients are charged through the durable
    // reserve-then-settle ledger below. Local CLI callers bypass the cap
    // (clientId="") because they use their own provider credentials.
    const clientId = (ctx.remote === true ? (ctx.auth?.clientId ?? '') : '');

    // Resolve image bytes via the SSRF-defended loader. For remote callers,
    // tighter byte cap.
    const remoteCap = await getRemoteMaxBytes(ctx.engine);
    const localCap = await getLocalMaxBytes(ctx.engine);
    const cap = ctx.remote === true ? remoteCap : localCap;
    const { loadImageInput } = await import('../search/image-loader.ts');
    const loaded = await loadImageInput(
      (imagePath ?? imageUrl ?? `data:${imageMime ?? 'image/png'};base64,${imageData}`)!,
      { maxBytes: cap },
    );

    // Resolve source-scope through the single trust+grant resolver. Pre-fix
    // this branch computed resolvedSourceId then spread sourceScopeOpts(ctx)
    // after it (double-application: the spread silently won, and `__all__`
    // didn't opt out for local callers with ctx.sourceId set). One resolver,
    // one spread — `__all__` spans the brain only for trusted local callers.
    const imageSourceScope = resolveRequestedScope(ctx, sourceIdParam);

    // Reserve immediately before entering the paid search routine. Validation,
    // image loading, and scope resolution happen first so known no-charge
    // failures do not strand reservations. An ambiguous provider failure is
    // settled at this operation's fixed-price upper bound below; pessimistic
    // accounting is safer than reopening daily headroom after the TTL.
    let spendReservationId: string | null = null;
    let estimatedSpendCents = 0;
    if (clientId) {
      const { VOYAGE_MULTIMODAL_3_PER_IMAGE_CENTS } = await import('../spend-log.ts');
      const { reserve } = await import('../minions/budget-meter.ts');
      const calls = 1 + (queryRefinement ? 1 : 0);
      estimatedSpendCents = VOYAGE_MULTIMODAL_3_PER_IMAGE_CENTS * calls;
      const budgetUsd = await getDailyImageBudgetUsd(ctx.engine);
      const reservation = await reserve(ctx.engine, {
        clientId,
        estimatedCents: estimatedSpendCents,
        capCents: budgetUsd * 100,
        provider: 'voyage',
        model: 'voyage-multimodal-3',
      });
      spendReservationId = reservation.reservationId;
    }

    const { searchByImage } = await import('../search/by-image.ts');
    let results: Awaited<ReturnType<typeof searchByImage>>;
    try {
      results = await searchByImage(
        ctx.engine,
        { base64: loaded.base64, mime: loaded.contentType },
        {
          limit: (p.limit as number) || 20,
          offset: (p.offset as number) || 0,
          query: queryRefinement,
          ...imageSourceScope,
        },
      );
    } catch (providerError) {
      if (spendReservationId) {
        const { settle } = await import('../minions/budget-meter.ts');
        try {
          await settle(
            ctx.engine,
            spendReservationId,
            estimatedSpendCents,
            'search_by_image_error_pessimistic',
            ctx.auth?.clientName ?? null,
          );
        } catch (accountingError) {
          throw new AggregateError(
            [providerError, accountingError],
            'search_by_image provider call failed and its spend reservation could not be settled',
          );
        }
      }
      throw providerError;
    }

    // Settlement and the spend-log mirror commit in one transaction. A
    // database/accounting failure blocks the response and leaves the pending
    // reservation holding headroom rather than returning an unmetered success.
    if (spendReservationId) {
      const { settle } = await import('../minions/budget-meter.ts');
      await settle(
        ctx.engine,
        spendReservationId,
        estimatedSpendCents,
        'search_by_image',
        ctx.auth?.clientName ?? null,
      );
    }

    return results;
  },
  cliHints: { name: 'search-by-image' },
};

async function getDailyImageBudgetUsd(engine: BrainEngine): Promise<number> {
  try {
    const v = await engine.getConfig('search.image_query.daily_budget_usd_per_client');
    if (v == null) return 5; // default $5
    const n = parseFloat(v);
    return Number.isFinite(n) && n > 0 ? n : 5;
  } catch {
    return 5;
  }
}

async function getLocalMaxBytes(engine: BrainEngine): Promise<number> {
  try {
    const v = await engine.getConfig('search.image_query.max_bytes');
    if (v == null) return 10 * 1024 * 1024;
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? n : 10 * 1024 * 1024;
  } catch {
    return 10 * 1024 * 1024;
  }
}

async function getRemoteMaxBytes(engine: BrainEngine): Promise<number> {
  try {
    const v = await engine.getConfig('search.image_query.remote_max_bytes');
    if (v == null) return 2 * 1024 * 1024;
    const n = parseInt(v, 10);
    return Number.isFinite(n) && n > 0 ? n : 2 * 1024 * 1024;
  } catch {
    return 2 * 1024 * 1024;
  }
}

export const imageOperations: Operation[] = [put_image, get_image, search_by_image];
