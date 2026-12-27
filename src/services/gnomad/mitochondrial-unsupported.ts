/**
 * @fileoverview Guidance for mitochondrial inputs on nuclear gnomAD lookups.
 * @module services/gnomad/mitochondrial-unsupported
 */
import { type McpError, validationError } from '@cyanheads/mcp-ts-core/errors';

/** A nuclear lookup of a mitochondrial target would report a false absence. */
export function mitochondrialUnsupported(subject: string): McpError {
  return validationError(
    `${subject} is on the mitochondrial chromosome. This lookup serves nuclear chromosomes 1–22, X, and Y only. Use gnomad_get_mitochondrial_variants with a mitochondrial gene or individual variant IDs. Mitochondrial regions and coverage are unavailable here.`,
    { reason: 'mitochondrial_unsupported', retryable: false },
  );
}
