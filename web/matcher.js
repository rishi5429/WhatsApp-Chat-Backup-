/**
 * Attachment matching engine scoped strictly to the active chat.
 * Pure ES module compatible with browsers and Node.js.
 */

import { sanitizeDisplayFilename } from "./parser.js";

/**
 * Extract a sanitized basename from a File-like object.
 */
export function getSafeBasename(name) {
  return sanitizeDisplayFilename(name || "");
}

/**
 * Normalize a filename for fuzzy proposal matching ONLY (never silently auto-linked).
 * Strips leading WhatsApp 8-digit sequence prefixes, NFC-normalizes, lowercases,
 * and collapses spaces/underscores/hyphens.
 */
export function normalizeFilenameForMatch(rawName) {
  const base = getSafeBasename(rawName);
  if (!base) return "";
  const nfc = base.normalize("NFC");
  const stripped = nfc.replace(/^\d{6,10}[-_\s]+/, "");
  const dotIdx = stripped.lastIndexOf(".");
  if (dotIdx > 0) {
    const stem = stripped
      .slice(0, dotIdx)
      .toLowerCase()
      .replace(/[\s_\-]+/g, " ")
      .trim();
    const ext = stripped.slice(dotIdx).toLowerCase();
    return `${stem}${ext}`;
  }
  return stripped.toLowerCase().replace(/[\s_\-]+/g, " ").trim();
}

/**
 * Check a single user-selected file against a single attachment reference.
 */
export function checkSingleFileMatch(ref, fileMeta) {
  const chosenBase = getSafeBasename(fileMeta?.name || "");
  if (!ref || !chosenBase) {
    return { exact: false, needsConfirm: true, reason: "missing_info" };
  }
  if (ref.kind === "omitted") {
    return { exact: false, needsConfirm: true, reason: "omitted_media" };
  }
  const expectedBase = getSafeBasename(ref.filename || "");
  if (chosenBase === expectedBase) {
    return { exact: true, needsConfirm: false, reason: "exact_basename" };
  }
  if (normalizeFilenameForMatch(chosenBase) === normalizeFilenameForMatch(expectedBase)) {
    return { exact: false, needsConfirm: true, reason: "normalized_name_mismatch" };
  }
  return { exact: false, needsConfirm: true, reason: "different_name" };
}

/**
 * Build a non-mutating batch match plan for the active chat's attachment references
 * against a batch of user-selected local files.
 *
 * Rules:
 * - Already linked references are preserved unless includeAlreadyLinked is true.
 * - Omitted media references are never auto-matched (manual confirmation only).
 * - Unique literal basename matches (1 ref <-> 1 file) go to exactMatches.
 * - Duplicate candidate filenames OR multiple refs sharing the same filename go to reviewGroups.
 * - Unique normalized matches (after literal pass) go to normalizedProposals (require confirmation).
 */
export function planBatchMatches(references, files, options = {}) {
  const includeAlreadyLinked = Boolean(options.includeAlreadyLinked);

  const normalizedFiles = (files || []).map((f, idx) => ({
    key: f.key !== undefined ? String(f.key) : `f-${idx}`,
    name: getSafeBasename(f.name),
    size: Number.isFinite(f.size) ? f.size : 0,
    relativePath: typeof f.relativePath === "string" ? f.relativePath : "",
    file: f.file || null,
  }));

  const preservedLinked = [];
  const omittedRefs = [];
  const eligibleNamedRefs = [];

  for (const ref of references || []) {
    if (ref.kind === "omitted") {
      if (ref.status === "linked" && !includeAlreadyLinked) {
        preservedLinked.push(ref);
      } else {
        omittedRefs.push(ref);
      }
      continue;
    }
    if (ref.status === "linked" && !includeAlreadyLinked) {
      preservedLinked.push(ref);
      continue;
    }
    eligibleNamedRefs.push({
      ...ref,
      safeName: getSafeBasename(ref.filename || ""),
    });
  }

  const usedFileKeys = new Set();
  const resolvedRefIds = new Set();
  const exactMatches = [];
  const normalizedProposals = [];
  const reviewGroups = [];

  // Pass 1: Group eligible named refs and files by literal basename.
  const refsByLiteral = new Map();
  for (const ref of eligibleNamedRefs) {
    if (!ref.safeName) continue;
    if (!refsByLiteral.has(ref.safeName)) refsByLiteral.set(ref.safeName, []);
    refsByLiteral.get(ref.safeName).push(ref);
  }

  const filesByLiteral = new Map();
  for (const fileItem of normalizedFiles) {
    if (!fileItem.name) continue;
    if (!filesByLiteral.has(fileItem.name)) filesByLiteral.set(fileItem.name, []);
    filesByLiteral.get(fileItem.name).push(fileItem);
  }

  for (const [literalName, refGroup] of refsByLiteral.entries()) {
    const candidateFiles = filesByLiteral.get(literalName) || [];
    if (candidateFiles.length === 0) continue;

    if (refGroup.length === 1 && candidateFiles.length === 1) {
      const ref = refGroup[0];
      const fileItem = candidateFiles[0];
      exactMatches.push({
        refId: ref.id,
        ref,
        fileItem,
        reason: "exact_basename",
      });
      usedFileKeys.add(fileItem.key);
      resolvedRefIds.add(ref.id);
    } else {
      // Duplicate filename candidates or repeated filename references require review.
      const reason =
        candidateFiles.length > 1 && refGroup.length > 1
          ? "duplicate_files_and_refs"
          : candidateFiles.length > 1
            ? "duplicate_filename_candidates"
            : "repeated_reference_filename";
      reviewGroups.push({
        groupKey: `lit:${literalName}`,
        filename: literalName,
        reason,
        refs: refGroup,
        candidates: candidateFiles,
      });
      for (const ref of refGroup) resolvedRefIds.add(ref.id);
      for (const f of candidateFiles) usedFileKeys.add(f.key);
    }
  }

  // Pass 2: Remaining named refs and remaining files checked by normalized basename.
  const remainingRefs = eligibleNamedRefs.filter((r) => !resolvedRefIds.has(r.id));
  const remainingFiles = normalizedFiles.filter((f) => !usedFileKeys.has(f.key));

  const refsByNorm = new Map();
  for (const ref of remainingRefs) {
    const norm = normalizeFilenameForMatch(ref.safeName);
    if (!norm) continue;
    if (!refsByNorm.has(norm)) refsByNorm.set(norm, []);
    refsByNorm.get(norm).push(ref);
  }

  const filesByNorm = new Map();
  for (const fileItem of remainingFiles) {
    const norm = normalizeFilenameForMatch(fileItem.name);
    if (!norm) continue;
    if (!filesByNorm.has(norm)) filesByNorm.set(norm, []);
    filesByNorm.get(norm).push(fileItem);
  }

  for (const [normKey, refGroup] of refsByNorm.entries()) {
    const candidateFiles = filesByNorm.get(normKey) || [];
    if (candidateFiles.length === 0) continue;

    if (refGroup.length === 1 && candidateFiles.length === 1) {
      const ref = refGroup[0];
      const fileItem = candidateFiles[0];
      normalizedProposals.push({
        refId: ref.id,
        ref,
        fileItem,
        reason: "normalized_basename",
      });
      usedFileKeys.add(fileItem.key);
      resolvedRefIds.add(ref.id);
    } else {
      reviewGroups.push({
        groupKey: `norm:${normKey}`,
        filename: refGroup[0].safeName,
        reason: "ambiguous_normalized_match",
        refs: refGroup,
        candidates: candidateFiles,
      });
      for (const ref of refGroup) resolvedRefIds.add(ref.id);
      for (const f of candidateFiles) usedFileKeys.add(f.key);
    }
  }

  const unmatchedFiles = normalizedFiles.filter((f) => !usedFileKeys.has(f.key));
  const unmatchedRefs = eligibleNamedRefs.filter((r) => !resolvedRefIds.has(r.id));

  const ambiguousRefCount = reviewGroups.reduce((sum, g) => sum + g.refs.length, 0);

  return {
    exactMatches,
    normalizedProposals,
    reviewGroups,
    preservedLinked,
    omittedRefs,
    unmatchedFiles,
    unmatchedRefs,
    counts: {
      exact: exactMatches.length,
      proposed: normalizedProposals.length,
      matched: exactMatches.length + normalizedProposals.length,
      ambiguous: ambiguousRefCount,
      unmatchedFiles: unmatchedFiles.length,
      unmatchedRefs: unmatchedRefs.length,
      preserved: preservedLinked.length,
    },
  };
}
