/**
 * Native owned-image contract: source-confined Forgejo persistence and MCP
 * image content without base64 leakage into the text metadata block.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { PGLiteEngine } from '../src/core/pglite-engine.ts';
import { importFromContent } from '../src/core/import-file.ts';
import { operations } from '../src/core/operations.ts';
import { hasScope } from '../src/core/scope.ts';
import { dispatchToolCall } from '../src/mcp/dispatch.ts';
import { resetPgliteState } from './helpers/reset-pglite.ts';

const PAGE = 'produit/espace-client/references-visuelles';
const PAGE_PATH = `${PAGE}.md`;
const PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl2xQAAAABJRU5ErkJggg==';
const PNG_BYTES = Buffer.from(PNG_BASE64, 'base64');

let engine: PGLiteEngine;
let root: string;
let katezoRoot: string;
let otherRoot: string;

const AUTH = {
  token: 'redacted-test-token',
  clientId: 'katezo-agent',
  scopes: ['read', 'write'],
  sourceId: 'katezo',
  allowedSources: ['katezo'],
};
const DISPATCH = {
  remote: true,
  transport: 'stdio' as const,
  sourceId: 'katezo',
  auth: AUTH,
};

function textJson(result: Awaited<ReturnType<typeof dispatchToolCall>>): Record<string, unknown> {
  const first = result.content[0];
  if (!first || first.type !== 'text') throw new Error('expected metadata text block first');
  return JSON.parse(first.text) as Record<string, unknown>;
}

async function seedSource(id: string, localPath: string): Promise<void> {
  await engine.executeRaw(
    `INSERT INTO sources (id, name, local_path, config)
     VALUES ($1, $1, $2, '{}'::jsonb)
     ON CONFLICT (id) DO UPDATE SET local_path = EXCLUDED.local_path`,
    [id, localPath],
  );
  await importFromContent(
    engine,
    PAGE,
    '---\ntitle: Références visuelles\ntype: note\n---\n\n# Références visuelles\n',
    { noEmbed: true, sourceId: id, sourcePath: PAGE_PATH },
  );
}

beforeAll(async () => {
  engine = new PGLiteEngine();
  await engine.connect({});
  await engine.initSchema();
});

afterAll(async () => {
  await engine.disconnect();
});

beforeEach(async () => {
  await resetPgliteState(engine);
  root = mkdtempSync(join(tmpdir(), 'gbrain-owned-images-'));
  katezoRoot = join(root, 'katezo');
  otherRoot = join(root, 'other');
  mkdirSync(katezoRoot, { recursive: true });
  mkdirSync(otherRoot, { recursive: true });
  await seedSource('katezo', katezoRoot);
  await seedSource('other', otherRoot);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('put_image', () => {
  test('stores under the owning source, returns a page-relative Markdown ref, and retries idempotently', async () => {
    const args = {
      page_slug: PAGE,
      filename: 'desktop.png',
      content_base64: PNG_BASE64,
      mime_type: 'image/png',
      alt_text: 'Fiche de traitement',
    };
    const first = await dispatchToolCall(engine, 'put_image', args, DISPATCH);
    expect(first.isError).toBeUndefined();
    expect(first.content).toHaveLength(1);
    const meta = textJson(first);
    expect(meta.status).toBe('created');
    expect(meta.path).toBe(`media/${PAGE}/attachments/desktop.png`);
    expect(meta.image_ref).toBe('../../media/produit/espace-client/references-visuelles/attachments/desktop.png');
    expect(meta.alt_text).toBe('Fiche de traitement');
    expect(meta.markdown_reference).toBe('![Fiche de traitement](../../media/produit/espace-client/references-visuelles/attachments/desktop.png)');
    expect(meta.mime_type).toBe('image/png');
    expect(meta.size_bytes).toBe(PNG_BYTES.length);
    expect(typeof meta.sha256).toBe('string');
    expect((first.content[0] as { text: string }).text).not.toContain(PNG_BASE64);

    const second = await dispatchToolCall(engine, 'put_image', args, DISPATCH);
    expect(textJson(second).status).toBe('unchanged');
  });

  test('rejects malformed base64, oversize payloads, MIME/signature mismatches, and missing pages', async () => {
    const malformed = await dispatchToolCall(engine, 'put_image', {
      page_slug: PAGE, filename: 'x.png', content_base64: '%%%=', mime_type: 'image/png',
    }, DISPATCH);
    expect(textJson(malformed).error).toBe('invalid_params');

    const oversized = await dispatchToolCall(engine, 'put_image', {
      page_slug: PAGE,
      filename: 'huge.png',
      content_base64: 'A'.repeat(Math.ceil((8 * 1024 * 1024) / 3) * 4 + 8),
      mime_type: 'image/png',
    }, DISPATCH);
    expect(textJson(oversized).error).toBe('invalid_params');

    const mismatch = await dispatchToolCall(engine, 'put_image', {
      page_slug: PAGE, filename: 'x.jpg', content_base64: PNG_BASE64, mime_type: 'image/jpeg',
    }, DISPATCH);
    expect(textJson(mismatch).error).toBe('invalid_params');

    const missing = await dispatchToolCall(engine, 'put_image', {
      page_slug: 'produit/inexistant', filename: 'x.png', content_base64: PNG_BASE64, mime_type: 'image/png',
    }, DISPATCH);
    expect(textJson(missing).error).toBe('page_not_found');

    const unsafeAlt = await dispatchToolCall(engine, 'put_image', {
      page_slug: PAGE, filename: 'x.png', content_base64: PNG_BASE64, mime_type: 'image/png', alt_text: 'bad\nalt',
    }, DISPATCH);
    expect(textJson(unsafeAlt).error).toBe('invalid_params');
  });

  test('enforces the caller source and slug fences before writing', async () => {
    const crossSource = await dispatchToolCall(engine, 'put_image', {
      source_id: 'other', page_slug: PAGE, filename: 'x.png', content_base64: PNG_BASE64, mime_type: 'image/png',
    }, DISPATCH);
    expect(textJson(crossSource).error).toBe('permission_denied');

    const fenced = await dispatchToolCall(engine, 'put_image', {
      page_slug: PAGE, filename: 'x.png', content_base64: PNG_BASE64, mime_type: 'image/png',
    }, {
      ...DISPATCH,
      auth: { ...AUTH, boundSlugPrefixes: ['wiki/agents/alice/'] },
    });
    expect(textJson(fenced).error).toBe('permission_denied');

    const operation = operations.find((candidate) => candidate.name === 'put_image');
    expect(operation?.scope).toBe('write');
    expect(hasScope(['read'], operation?.scope ?? 'read')).toBe(false);
  });

  test('rejects a symlinked media ancestor before writing', async () => {
    const outside = join(root, 'outside-put');
    mkdirSync(outside, { recursive: true });
    symlinkSync(outside, join(katezoRoot, 'media'));
    const result = await dispatchToolCall(engine, 'put_image', {
      page_slug: PAGE, filename: 'x.png', content_base64: PNG_BASE64, mime_type: 'image/png',
    }, DISPATCH);
    expect(textJson(result).error).toBe('permission_denied');
  });
});

describe('get_image', () => {
  test('returns the requested real-world bounded parent ref as native MCP pixels', async () => {
    const realRef = '../../media/nextcloud/docs/produit/espace-client/attachments/espace-client-fiche-traitement-canonique-desktop.png';
    const path = join(
      katezoRoot,
      'media/nextcloud/docs/produit/espace-client/attachments/espace-client-fiche-traitement-canonique-desktop.png',
    );
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, PNG_BYTES);

    const result = await dispatchToolCall(engine, 'get_image', {
      page_slug: PAGE,
      image_ref: realRef,
    }, DISPATCH);
    expect(result.isError).toBeUndefined();
    expect(result.content).toHaveLength(2);
    expect(result.content[0]?.type).toBe('text');
    expect(result.content[1] as unknown).toEqual({ type: 'image', data: PNG_BASE64, mimeType: 'image/png' });
    const meta = textJson(result);
    expect(meta.image_ref).toBe(realRef);
    expect(meta.path).toBe('media/nextcloud/docs/produit/espace-client/attachments/espace-client-fiche-traitement-canonique-desktop.png');
    expect(meta.mime_type).toBe('image/png');
    expect((result.content[0] as { text: string }).text).not.toContain(PNG_BASE64);
  });

  test.each([
    ['photo.jpg', Buffer.from([0xff, 0xd8, 0xff, 0xdb, 0x00]), 'image/jpeg'],
    ['photo.webp', Buffer.from('RIFF0000WEBPVP8 '), 'image/webp'],
  ])('returns %s with its sniffed native MIME', async (name, bytes, mime) => {
    const path = join(katezoRoot, 'media', name);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, bytes);
    const result = await dispatchToolCall(engine, 'get_image', {
      page_slug: PAGE,
      image_ref: `../../media/${name}`,
    }, DISPATCH);
    expect(result.content[1] as unknown).toEqual({ type: 'image', data: bytes.toString('base64'), mimeType: mime });
  });

  test('rejects absolute paths, source escapes, symlink escapes, wrong-source reads, and missing files', async () => {
    const absolute = await dispatchToolCall(engine, 'get_image', {
      page_slug: PAGE, image_ref: '/etc/passwd',
    }, DISPATCH);
    expect(textJson(absolute).error).toBe('invalid_params');

    const traversal = await dispatchToolCall(engine, 'get_image', {
      page_slug: PAGE, image_ref: '../../../../outside.png',
    }, DISPATCH);
    expect(textJson(traversal).error).toBe('permission_denied');

    const outside = join(root, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.png'), PNG_BYTES);
    symlinkSync(outside, join(katezoRoot, 'escape'));
    const symlink = await dispatchToolCall(engine, 'get_image', {
      page_slug: PAGE, image_ref: '../../escape/secret.png',
    }, DISPATCH);
    expect(textJson(symlink).error).toBe('permission_denied');

    const wrongSource = await dispatchToolCall(engine, 'get_image', {
      source_id: 'other', page_slug: PAGE, image_ref: '../../media/x.png',
    }, DISPATCH);
    expect(textJson(wrongSource).error).toBe('permission_denied');

    const missing = await dispatchToolCall(engine, 'get_image', {
      page_slug: PAGE, image_ref: '../../media/missing.png',
    }, DISPATCH);
    expect(textJson(missing).error).toBe('not_found');
  });

  test('rejects oversized and mislabeled stored files', async () => {
    const huge = join(katezoRoot, 'media', 'huge.png');
    mkdirSync(dirname(huge), { recursive: true });
    writeFileSync(huge, Buffer.alloc(8 * 1024 * 1024 + 1, 0x89));
    const oversized = await dispatchToolCall(engine, 'get_image', {
      page_slug: PAGE, image_ref: '../../media/huge.png',
    }, DISPATCH);
    expect(textJson(oversized).error).toBe('invalid_params');

    const mislabeled = join(katezoRoot, 'media', 'wrong.jpg');
    writeFileSync(mislabeled, PNG_BYTES);
    const mismatch = await dispatchToolCall(engine, 'get_image', {
      page_slug: PAGE, image_ref: '../../media/wrong.jpg',
    }, DISPATCH);
    expect(textJson(mismatch).error).toBe('invalid_params');
  });
});
