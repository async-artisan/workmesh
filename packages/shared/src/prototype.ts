import { sha256Bytes } from './bytes';
import { parseJsonStrict } from './strict-json';

export const PROTOTYPE_MEDIA_TYPE = 'application/vnd.workmesh.prototype+json';
export const MAX_PROTOTYPE_BYTES = 2 * 1024 * 1024;
const MAX_BASE64_LENGTH = Math.ceil(MAX_PROTOTYPE_BYTES / 3) * 4;
export const MAX_PROTOTYPE_BUNDLE_BYTES = MAX_BASE64_LENGTH + 1024;

export type PrototypeBasis = { snapshotId: string; prdRevisionId: string; prdSha256: string };
export type PrototypeEvidence = PrototypeBasis & { prototypeSha256: string; byteLength: number };
export type PrototypeArchive = PrototypeEvidence & {
  artifactId: string;
  prdDocumentId: string;
  prdAcceptance: Array<{
    key: string;
    text: string;
    verification: 'TEST' | 'INSPECTION' | 'DEMO';
  }> | null;
  applicability: 'CURRENT' | 'HISTORICAL';
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{64}$/;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function validBasis(
  snapshotId: unknown,
  revisionId: unknown,
  digest: unknown,
): PrototypeBasis | null {
  return typeof snapshotId === 'string' &&
    uuid.test(snapshotId) &&
    typeof revisionId === 'string' &&
    uuid.test(revisionId) &&
    typeof digest === 'string' &&
    sha.test(digest)
    ? { snapshotId, prdRevisionId: revisionId, prdSha256: digest }
    : null;
}

export function prototypeBasisOf(snapshotId: string, value: unknown): PrototypeBasis | null {
  const manifest = record(value);
  if (manifest?.baselinePolicy !== 'PUBLISHED_PRD' || !Array.isArray(manifest.resources))
    return null;
  const baseline = record(manifest.productBaseline);
  const basis = validBasis(snapshotId, baseline?.prdRevisionId, baseline?.prdSha256);
  const refs = manifest.resources.map(record).filter((entry) => entry?.refId === 'prd');
  const prd = refs[0];
  return basis &&
    refs.length === 1 &&
    prd?.kind === 'DOCUMENT_REVISION' &&
    prd.authority === 'PUBLISHED' &&
    prd.targetId === basis.prdRevisionId &&
    prd.sha256 === basis.prdSha256
    ? basis
    : null;
}

export function matchesPrototypeBasis(
  evidence: PrototypeBasis,
  basis: PrototypeBasis | null,
): boolean {
  return (
    !!basis &&
    evidence.snapshotId === basis.snapshotId &&
    evidence.prdRevisionId === basis.prdRevisionId &&
    evidence.prdSha256 === basis.prdSha256
  );
}

/** Static byte verification only. Never executes the HTML or attests to its behavior. */
export async function verifyPrototypeBundle(
  input: string | Uint8Array,
): Promise<(PrototypeEvidence & { bytes: Uint8Array }) | null> {
  if (input.length > MAX_PROTOTYPE_BUNDLE_BYTES) return null;
  try {
    const body = record(parseJsonStrict(input));
    const fields = [
      'schemaVersion',
      'snapshotId',
      'prdRevisionId',
      'prdSha256',
      'prototypeSha256',
      'htmlBase64',
    ];
    if (
      !body ||
      body.schemaVersion !== '1.0' ||
      Object.keys(body).length !== fields.length ||
      !fields.every((key) => Object.hasOwn(body, key))
    )
      return null;
    const basis = validBasis(body.snapshotId, body.prdRevisionId, body.prdSha256);
    const { prototypeSha256, htmlBase64 } = body;
    if (
      !basis ||
      typeof prototypeSha256 !== 'string' ||
      !sha.test(prototypeSha256) ||
      typeof htmlBase64 !== 'string' ||
      htmlBase64.length === 0 ||
      htmlBase64.length > MAX_BASE64_LENGTH ||
      htmlBase64.length % 4 !== 0 ||
      !/^[a-zA-Z0-9+/]+={0,2}$/.test(htmlBase64)
    )
      return null;
    const decoded = atob(htmlBase64);
    if (decoded.length > MAX_PROTOTYPE_BYTES || btoa(decoded) !== htmlBase64) return null;
    const bytes = Uint8Array.from(decoded, (char) => char.charCodeAt(0));
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    if (
      !/^\s*<!doctype html>\s*<html(?:\s|>)/i.test(text) ||
      text.includes('\0') ||
      (await sha256Bytes(bytes)) !== prototypeSha256
    )
      return null;
    return { ...basis, prototypeSha256, byteLength: bytes.length, bytes };
  } catch {
    return null;
  }
}
