import { describe, it, expect, vi } from 'vitest';

// Beacon attachments accept images, plain-text formats and common office
// documents. Types that a browser can run as a document are refused.

vi.mock('../src/db/index.js', () => ({ db: {} }));
vi.mock('../src/lib/minio.js', () => ({
  uploadFile: vi.fn(),
  deleteFile: vi.fn(),
  getPresignedGetUrl: vi.fn(),
}));
vi.mock('../src/env.js', () => ({ env: { S3_BUCKET: 'bigbluebam-uploads' } }));

import { isAllowedContentType } from '../src/services/attachment.service.js';

describe('Beacon attachment content types', () => {
  for (const type of [
    'text/html',
    'text/xml',
    'application/xhtml+xml',
    'image/svg+xml',
    'image/svg+xml; charset=utf-8',
    'Text/HTML',
    'image/png, image/png',
  ]) {
    it(`refuses ${type}`, () => {
      expect(isAllowedContentType(type)).toBe(false);
    });
  }

  for (const type of ['image/png', 'application/pdf', 'text/plain', 'text/markdown', 'text/csv', 'application/json']) {
    it(`accepts ${type}`, () => {
      expect(isAllowedContentType(type)).toBe(true);
    });
  }
});
