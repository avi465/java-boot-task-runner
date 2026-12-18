import * as fs from 'fs';
import * as path from 'path';
import {
  ConfigPropertyEntry,
  ConfigPropertyFile,
  PropertyFileUpdate,
} from './types';

const CONFIG_FILE_RE =
  /^(application|bootstrap)(?:-([A-Za-z0-9_.-]+))?\.(properties|ya?ml)$/i;

const CANDIDATE_SUBDIRS = [
  path.join('src', 'main', 'resources'),
  path.join('src', 'main', 'resources', 'config'),
  'config',
  '',
];

function detectLineEnding(content: string): '\r\n' | '\n' {
  return content.includes('\r\n') ? '\r\n' : '\n';
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    const inner = trimmed.slice(1, -1);
    if (trimmed.startsWith('"')) {
      return inner
        .replace(/\\n/g, '\n')
        .replace(/\\t/g, '\t')
        .replace(/\\"/g, '"')
        .replace(/\\\\/g, '\\');
    }
    return inner.replace(/''/g, "'");
  }
  return trimmed;
}

function splitYamlInlineComment(raw: string): { value: string; comment?: string } {
  let inSingle = false;
  let inDouble = false;
  let escape = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (inDouble) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inDouble = false;
      }
      continue;
    }
    if (inSingle) {
      if (ch === "'" && raw[i + 1] === "'") {
        i++;
      } else if (ch === "'") {
        inSingle = false;
      }
      continue;
    }
    if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))) {
      return {
        value: raw.slice(0, i).trimEnd(),
        comment: raw.slice(i).trim(),
      };
    }
  }
  return { value: raw.trimEnd() };
}

function formatYamlScalar(value: string, originalRaw?: string): string {
  if (value === '') {
    return '""';
  }

  // Preserve original quote style when still appropriate
  if (originalRaw) {
    const trimmed = originalRaw.trim();
    if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
      const escaped = value
        .replace(/\\/g, '\\\\')
        .replace(/"/g, '\\"')
        .replace(/\n/g, '\\n')
        .replace(/\t/g, '\\t');
      return `"${escaped}"`;
    }
    if (trimmed.startsWith("'") && trimmed.endsWith("'")) {
      return `'${value.replace(/'/g, "''")}'`;
    }
  }

  // Keep flow sequences/maps as-is if user typed them intentionally
  if (
    (value.startsWith('[') && value.endsWith(']')) ||
    (value.startsWith('{') && value.endsWith('}'))
  ) {
    return value;
  }

  // Quote values containing YAML-significant characters or leading/trailing whitespace
  const needsQuotes =
    /^\s|\s$/.test(value) ||
    /[:#{}[\],&*?|>!%@`]|^['"]/.test(value) ||
    /\n/.test(value);

  if (needsQuotes) {
    const escaped = value
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"')
      .replace(/\n/g, '\\n')
      .replace(/\t/g, '\\t');
    return `"${escaped}"`;
  }

  return value;
}

function splitPropertyLine(line: string): {
  key: string;
  separator: string;
  value: string;
  leading: string;
} | undefined {
  const leadingMatch = line.match(/^(\s*)/);
  const leading = leadingMatch ? leadingMatch[1] : '';
  const body = line.slice(leading.length);
  if (!body || body.startsWith('#') || body.startsWith('!')) {
    return undefined;
  }

  let escaped = false;
  let sepIdx = -1;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (ch === '=' || ch === ':') {
      sepIdx = i;
      break;
    }
  }

  if (sepIdx === -1) {
    const wsIdx = body.search(/\s/);
    if (wsIdx === -1) {
      return { key: body.trim(), separator: '=', value: '', leading };
    }
    return {
      key: body.slice(0, wsIdx).trim(),
      separator: ' ',
      value: body.slice(wsIdx).trimStart(),
      leading,
    };
  }

  const keyPart = body.slice(0, sepIdx);
  const sepChar = body[sepIdx];
  const afterSep = body.slice(sepIdx + 1);
  const afterLeadingWs = afterSep.match(/^(\s*)/)?.[1] ?? '';
  const beforeTrailingWs = keyPart.match(/(\s*)$/)?.[1] ?? '';

  return {
    key: keyPart.trim(),
    separator: `${beforeTrailingWs}${sepChar}${afterLeadingWs}`,
    value: afterSep.slice(afterLeadingWs.length),
    leading,
  };
}

export function parsePropertiesEntries(content: string): ConfigPropertyEntry[] {
  const entries: ConfigPropertyEntry[] = [];
  const lines = content.split(/\r?\n/);
  let pendingComment: string[] = [];

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      pendingComment = [];
      continue;
    }
    if (trimmed.startsWith('#') || trimmed.startsWith('!')) {
      pendingComment.push(trimmed.replace(/^[#!]\s?/, '').trim());
      continue;
    }

    const parsed = splitPropertyLine(rawLine);
    if (!parsed || !parsed.key) {
      pendingComment = [];
      continue;
    }

    entries.push({
      key: parsed.key,
      value: parsed.value,
      ...(pendingComment.length > 0 ? { comment: pendingComment.join(' ') } : {}),
    });
    pendingComment = [];
  }

  return entries;
}

interface ParsedYamlLineInfo {
  lineIndex: number;
  indent: number;
  key: string;
  fullKey: string;
  docIndex: number;
  rawValue: string;
  comment?: string;
  isListParent?: boolean;
  listEndLineIndex?: number;
}

function parseYamlStructure(content: string): {
  entries: ConfigPropertyEntry[];
  keyLines: Map<string, ParsedYamlLineInfo>;
  lines: string[];
  lineEnding: '\r\n' | '\n';
} {
  const lineEnding = detectLineEnding(content);
  const lines = content.split(/\r?\n/);
  const entries: ConfigPropertyEntry[] = [];
  const keyLines = new Map<string, ParsedYamlLineInfo>();

  const stack: Array<{ indent: number; key: string }> = [];
  let docIndex = 0;
  let pendingComment: string[] = [];

  const getMapKey = (dIdx: number, k: string) => `${dIdx}::${k}`;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();

    if (!trimmed) {
      pendingComment = [];
      continue;
    }

    if (trimmed.startsWith('#')) {
      pendingComment.push(trimmed.replace(/^#\s?/, '').trim());
      continue;
    }

    if (trimmed === '---') {
      if (stack.length > 0 || entries.length > 0 || i > 0) {
        // Only bump doc index when we already saw content in the current doc
        const hasPrevDocContent = entries.some((e) => (e.docIndex ?? 0) === docIndex);
        if (hasPrevDocContent) {
          docIndex++;
        }
      }
      stack.length = 0;
      pendingComment = [];
      continue;
    }

    if (trimmed === '...') {
      stack.length = 0;
      pendingComment = [];
      continue;
    }

    const kvMatch = rawLine.match(/^(\s*)([A-Za-z0-9_.\-\[\]]+|"[^"]+"|'[^']+')\s*:\s*(.*)$/);
    if (!kvMatch) {
      pendingComment = [];
      continue;
    }

    const indent = kvMatch[1].length;
    const rawKey = kvMatch[2].replace(/^['"]|['"]$/g, '');
    const rest = kvMatch[3];
    const { value: rawValue, comment: inlineComment } = splitYamlInlineComment(rest);

    while (stack.length > 0 && stack[stack.length - 1].indent >= indent) {
      stack.pop();
    }
    stack.push({ indent, key: rawKey });
    const fullKey = stack.map((s) => s.key).join('.');

    // Peek next non-empty, non-comment line to determine if this is a mapping parent or list parent
    let nextIdx = i + 1;
    while (nextIdx < lines.length) {
      const nt = lines[nextIdx].trim();
      if (!nt || nt.startsWith('#')) {
        nextIdx++;
        continue;
      }
      break;
    }

    if (rawValue === '') {
      if (nextIdx < lines.length) {
        const nextLine = lines[nextIdx];
        const nextIndent = (nextLine.match(/^(\s*)/)?.[1] ?? '').length;
        const nextTrim = nextLine.trim();

        // YAML block sequence (`- item`)
        if (nextTrim.startsWith('- ') && nextIndent >= indent) {
          const items: string[] = [];
          let endIdx = nextIdx;
          for (let j = nextIdx; j < lines.length; j++) {
            const lt = lines[j].trim();
            if (!lt || lt.startsWith('#')) {
              continue;
            }
            const li = (lines[j].match(/^(\s*)/)?.[1] ?? '').length;
            if (lt.startsWith('- ') && li === nextIndent) {
              const { value: itemVal } = splitYamlInlineComment(lt.slice(2));
              items.push(unquoteYamlScalar(itemVal));
              endIdx = j;
            } else {
              break;
            }
          }

          const comment = inlineComment
            ? inlineComment.replace(/^#\s?/, '').trim()
            : pendingComment.length > 0
              ? pendingComment.join(' ')
              : undefined;

          entries.push({
            key: fullKey,
            value: items.join(', '),
            docIndex,
            ...(comment ? { comment } : {}),
          });
          keyLines.set(getMapKey(docIndex, fullKey), {
            lineIndex: i,
            indent,
            key: rawKey,
            fullKey,
            docIndex,
            rawValue: '',
            comment: inlineComment,
            isListParent: true,
            listEndLineIndex: endIdx,
          });
          pendingComment = [];
          i = endIdx;
          continue;
        }

        // Nested mapping parent — don't emit as leaf entry
        if (nextIndent > indent && nextTrim !== '---') {
          pendingComment = [];
          continue;
        }
      }

      // Empty leaf value (e.g. `foo:`)
      const comment = inlineComment
        ? inlineComment.replace(/^#\s?/, '').trim()
        : pendingComment.length > 0
          ? pendingComment.join(' ')
          : undefined;
      entries.push({
        key: fullKey,
        value: '',
        docIndex,
        ...(comment ? { comment } : {}),
      });
      keyLines.set(getMapKey(docIndex, fullKey), {
        lineIndex: i,
        indent,
        key: rawKey,
        fullKey,
        docIndex,
        rawValue: '',
        comment: inlineComment,
      });
      pendingComment = [];
      continue;
    }

    // Scalar or flow collection leaf value
    const cleanVal = unquoteYamlScalar(rawValue);
    const comment = inlineComment
      ? inlineComment.replace(/^#\s?/, '').trim()
      : pendingComment.length > 0
        ? pendingComment.join(' ')
        : undefined;

    entries.push({
      key: fullKey,
      value: cleanVal,
      docIndex,
      ...(comment ? { comment } : {}),
    });
    keyLines.set(getMapKey(docIndex, fullKey), {
      lineIndex: i,
      indent,
      key: rawKey,
      fullKey,
      docIndex,
      rawValue,
      comment: inlineComment,
    });
    pendingComment = [];
  }

  return { entries, keyLines, lines, lineEnding };
}

export function parseYamlEntries(content: string): ConfigPropertyEntry[] {
  return parseYamlStructure(content).entries;
}

export function updatePropertiesContent(
  existingContent: string,
  nextEntries: Array<{ key: string; value: string }>
): string {
  const lineEnding = detectLineEnding(existingContent);
  const hadTrailingNewline = existingContent.endsWith('\n') || existingContent === '';
  const lines = existingContent === '' ? [] : existingContent.split(/\r?\n/);

  const desired = new Map<string, string>();
  const orderedDesiredKeys: string[] = [];
  for (const entry of nextEntries) {
    const key = entry.key.trim();
    if (!key) continue;
    if (!desired.has(key)) {
      orderedDesiredKeys.push(key);
    }
    desired.set(key, entry.value);
  }

  const seen = new Set<string>();
  const outputLines: string[] = [];

  for (const rawLine of lines) {
    const parsed = splitPropertyLine(rawLine);
    if (!parsed || !parsed.key) {
      outputLines.push(rawLine);
      continue;
    }

    if (!desired.has(parsed.key)) {
      // Removed by user
      continue;
    }

    if (seen.has(parsed.key)) {
      // Deduplicate only if key is explicitly managed
      continue;
    }

    seen.add(parsed.key);
    const nextVal = desired.get(parsed.key) ?? '';
    outputLines.push(`${parsed.leading}${parsed.key}${parsed.separator}${nextVal}`);
  }

  // Append newly added properties
  const toAppend = orderedDesiredKeys.filter((k) => !seen.has(k));
  if (toAppend.length > 0) {
    if (outputLines.length > 0 && outputLines[outputLines.length - 1].trim() !== '') {
      outputLines.push('');
    }
    for (const k of toAppend) {
      outputLines.push(`${k}=${desired.get(k) ?? ''}`);
    }
  }

  // Avoid extra blank trailing line if original had trailing newline
  while (
    hadTrailingNewline &&
    outputLines.length > 0 &&
    outputLines[outputLines.length - 1] === ''
  ) {
    outputLines.pop();
  }

  const joined = outputLines.join(lineEnding);
  return joined ? `${joined}${hadTrailingNewline ? lineEnding : ''}` : '';
}

function buildNestedYamlLines(
  segments: string[],
  value: string,
  baseIndent: number
): string[] {
  const result: string[] = [];
  for (let i = 0; i < segments.length; i++) {
    const spaces = ' '.repeat(baseIndent + i * 2);
    if (i === segments.length - 1) {
      result.push(`${spaces}${segments[i]}: ${formatYamlScalar(value)}`);
    } else {
      result.push(`${spaces}${segments[i]}:`);
    }
  }
  return result;
}

export function updateYamlContent(
  existingContent: string,
  nextEntries: Array<{ key: string; value: string; docIndex?: number }>
): string {
  const { keyLines, lines, lineEnding } = parseYamlStructure(existingContent);
  const hadTrailingNewline = existingContent.endsWith('\n') || existingContent === '';
  const mutableLines = [...lines];

  const desired = new Map<string, { key: string; value: string; docIndex: number }>();
  const orderedDesiredKeys: string[] = [];

  for (const entry of nextEntries) {
    const key = entry.key.trim();
    if (!key) continue;
    const dIdx = entry.docIndex ?? 0;
    const mapKey = `${dIdx}::${key}`;
    if (!desired.has(mapKey)) {
      orderedDesiredKeys.push(mapKey);
    }
    desired.set(mapKey, { key, value: entry.value, docIndex: dIdx });
  }

  const linesToRemove = new Set<number>();

  // Update or mark deletions for existing keys
  for (const [mapKey, info] of keyLines.entries()) {
    const next = desired.get(mapKey);
    if (!next) {
      linesToRemove.add(info.lineIndex);
      if (info.isListParent && info.listEndLineIndex !== undefined) {
        for (let j = info.lineIndex + 1; j <= info.listEndLineIndex; j++) {
          linesToRemove.add(j);
        }
      }
      continue;
    }

    const existingClean = info.isListParent
      ? undefined
      : unquoteYamlScalar(info.rawValue);

    // Leave untouched if value did not change
    if (existingClean !== undefined && existingClean === next.value) {
      continue;
    }

    const spaces = ' '.repeat(info.indent);
    const commentSuffix = info.comment ? ` ${info.comment}` : '';

    if (info.isListParent && info.listEndLineIndex !== undefined) {
      // Check if list content actually changed
      const existingItems: string[] = [];
      for (let j = info.lineIndex + 1; j <= info.listEndLineIndex; j++) {
        const lt = lines[j].trim();
        if (lt.startsWith('- ')) {
          existingItems.push(unquoteYamlScalar(splitYamlInlineComment(lt.slice(2)).value));
        }
      }
      if (existingItems.join(', ') === next.value) {
        continue;
      }

      const newItems = next.value
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      const listIndent = ' '.repeat(info.indent + 2);
      // Replace line with inline empty/list items
      mutableLines[info.lineIndex] = `${spaces}${info.key}:${commentSuffix}${
        newItems.length === 0 ? ' []' : ''
      }`;
      for (let j = info.lineIndex + 1; j <= info.listEndLineIndex; j++) {
        linesToRemove.add(j);
      }
      if (newItems.length > 0) {
        const itemLines = newItems.map((it) => `${listIndent}- ${formatYamlScalar(it)}`);
        mutableLines[info.lineIndex] = [
          mutableLines[info.lineIndex],
          ...itemLines,
        ].join(lineEnding);
      }
      continue;
    }

    const formatted = formatYamlScalar(next.value, info.rawValue);
    mutableLines[info.lineIndex] = `${spaces}${info.key}: ${formatted}${commentSuffix}`;
  }

  // Filter removed lines
  const filteredLines = mutableLines.filter((_, idx) => !linesToRemove.has(idx));

  // Append newly added keys
  const newEntries = orderedDesiredKeys
    .filter((mapKey) => !keyLines.has(mapKey))
    .map((mapKey) => desired.get(mapKey)!);

  if (newEntries.length > 0) {
    // Re-normalize to flat lines array first (in case list expansion joined lines)
    let workLines = filteredLines.join(lineEnding).split(lineEnding);
    while (workLines.length > 0 && workLines[workLines.length - 1] === '') {
      workLines.pop();
    }

    // Track doc-0 top-level indent blocks to nest nicely when appending
    for (const item of newEntries) {
      const segments = item.key.split('.').filter(Boolean);
      if (segments.length === 0) continue;

      if (workLines.length > 0 && item.docIndex > 0) {
        workLines.push('---');
      }

      // Find longest matching parent prefix in workLines for doc 0
      let inserted = false;
      if (item.docIndex === 0 && segments.length > 1) {
        const temp = parseYamlStructure(workLines.join(lineEnding));
        for (let prefixLen = segments.length - 1; prefixLen >= 1; prefixLen--) {
          const prefix = segments.slice(0, prefixLen).join('.');
          // Look for any existing leaf or parent starting with `${prefix}.`
          let lastMatchLine = -1;
          let parentIndent = 0;
          const prefixStack: Array<{ indent: number; key: string }> = [];
          for (let i = 0; i < temp.lines.length; i++) {
            const rl = temp.lines[i];
            const rt = rl.trim();
            if (!rt || rt.startsWith('#')) continue;
            if (rt === '---') break;
            const m = rl.match(/^(\s*)([A-Za-z0-9_.\-\[\]]+|"[^"]+"|'[^']+')\s*:/);
            if (!m) continue;
            const ind = m[1].length;
            const k = m[2].replace(/^['"]|['"]$/g, '');
            while (prefixStack.length > 0 && prefixStack[prefixStack.length - 1].indent >= ind) {
              prefixStack.pop();
            }
            prefixStack.push({ indent: ind, key: k });
            const fk = prefixStack.map((s) => s.key).join('.');
            if (fk === prefix) {
              parentIndent = ind;
              lastMatchLine = i;
            } else if (fk.startsWith(`${prefix}.`) && lastMatchLine >= 0) {
              lastMatchLine = i;
            }
          }

          if (lastMatchLine >= 0) {
            const insertLines = buildNestedYamlLines(
              segments.slice(prefixLen),
              item.value,
              parentIndent + 2
            );
            workLines.splice(lastMatchLine + 1, 0, ...insertLines);
            inserted = true;
            break;
          }
        }
      }

      if (!inserted) {
        const newBlock = buildNestedYamlLines(segments, item.value, 0);
        if (workLines.length > 0 && workLines[workLines.length - 1].trim() !== '') {
          workLines.push('');
        }
        workLines.push(...newBlock);
      }
    }

    const joined = workLines.join(lineEnding);
    return joined ? `${joined}${hadTrailingNewline ? lineEnding : ''}` : '';
  }

  const finalLines = filteredLines.join(lineEnding).split(lineEnding);
  while (hadTrailingNewline && finalLines.length > 0 && finalLines[finalLines.length - 1] === '') {
    finalLines.pop();
  }
  const joined = finalLines.join(lineEnding);
  return joined ? `${joined}${hadTrailingNewline ? lineEnding : ''}` : '';
}

export function discoverModulePropertyFiles(
  moduleDir: string,
  workspaceRoot: string
): ConfigPropertyFile[] {
  const seenPaths = new Set<string>();
  const files: ConfigPropertyFile[] = [];

  for (const relDir of CANDIDATE_SUBDIRS) {
    const dir = relDir ? path.join(moduleDir, relDir) : moduleDir;
    if (!fs.existsSync(dir)) continue;

    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!entry.isFile()) continue;
      const match = entry.name.match(CONFIG_FILE_RE);
      if (!match) continue;

      const fullPath = path.resolve(path.join(dir, entry.name));
      const dedupeKey = process.platform === 'win32' ? fullPath.toLowerCase() : fullPath;
      if (seenPaths.has(dedupeKey)) continue;
      seenPaths.add(dedupeKey);

      let content = '';
      try {
        content = fs.readFileSync(fullPath, 'utf8');
      } catch {
        continue;
      }

      const ext = match[3].toLowerCase();
      const format: 'properties' | 'yaml' = ext === 'properties' ? 'properties' : 'yaml';
      const profile = match[2] || undefined;
      const parsedEntries =
        format === 'properties'
          ? parsePropertiesEntries(content)
          : parseYamlEntries(content);

      const relToRoot = path.relative(workspaceRoot, fullPath);
      const relativePath =
        relToRoot && !relToRoot.startsWith('..') && !path.isAbsolute(relToRoot)
          ? relToRoot.replace(/\\/g, '/')
          : fullPath;

      files.push({
        id: fullPath,
        filePath: fullPath,
        relativePath,
        fileName: entry.name,
        format,
        profile,
        moduleDir,
        entries: parsedEntries,
      });
    }
  }

  // Sort base application.* first, then profile files alphabetically, then bootstrap.*
  files.sort((a, b) => {
    const aBoot = a.fileName.toLowerCase().startsWith('bootstrap') ? 1 : 0;
    const bBoot = b.fileName.toLowerCase().startsWith('bootstrap') ? 1 : 0;
    if (aBoot !== bBoot) return aBoot - bBoot;

    const aBase = a.profile ? 1 : 0;
    const bBase = b.profile ? 1 : 0;
    if (aBase !== bBase) return aBase - bBase;

    return a.relativePath.localeCompare(b.relativePath);
  });

  return files;
}

export function applyPropertyFileUpdate(update: PropertyFileUpdate): void {
  const existing = fs.existsSync(update.filePath)
    ? fs.readFileSync(update.filePath, 'utf8')
    : '';

  const nextContent =
    update.format === 'properties'
      ? updatePropertiesContent(existing, update.entries)
      : updateYamlContent(existing, update.entries);

  fs.mkdirSync(path.dirname(update.filePath), { recursive: true });
  fs.writeFileSync(update.filePath, nextContent, 'utf8');
}
