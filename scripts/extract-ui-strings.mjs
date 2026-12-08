import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import { readAsar } from '../patcher/asar-patch.mjs';

const ASAR_TEXT_RE = /['"`]([A-Z][A-Za-z0-9 ,.&'()\/:?!+\-@%]{2,180})['"`]/g;
const ASAR_UI_LABEL_RE = /(?:label|title|message|detail|toolTip|tooltip|placeholder|heading|subtitle|buttonText|confirmLabel|cancelLabel)\s*:\s*["']([^"'\r\n]{2,140})["']/g;
const HTML_TEXT_RE = />([A-Z][^<>{}\r\n]{2,120})</g;

const PROP_KEY = '(?:children|label|title|subtitle|placeholder|aria-label|description|tooltip|heading|text|emptyText|buttonText|shortDescription|longDescription|displayName|confirmLabel|cancelLabel|submitLabel)';
const CLEAN_STR = '["\']([A-Z+][A-Za-z0-9 ,.&\'()\\/:?!+\\-\\u2026\\u203a@%]{1,185})["\']';

const JSX_PROP_RE = new RegExp(`${PROP_KEY}\\s*:\\s*${CLEAN_STR}`, 'g');
const JSX_PROP_TERNARY_RE = new RegExp(`${PROP_KEY}\\s*:\\s*[^,}\\r\\n]{1,60}\\?\\s*${CLEAN_STR}\\s*:\\s*${CLEAN_STR}`, 'g');
const JSX_CHILD_RE = new RegExp(`\\.createElement\\([^,]+,(?:null|\\{[^}]{0,350}\\}),\\s*${CLEAN_STR}`, 'g');
const JSX_CHILD_TERNARY_RE = new RegExp(`\\.createElement\\([^,]+,(?:null|\\{[^}]{0,350}\\}),\\s*[^,)\\r\\n]{1,60}\\?\\s*${CLEAN_STR}\\s*:\\s*${CLEAN_STR}`, 'g');
const QUOTED_UI_RE = /["']([A-Z][a-z]+(?: [A-Za-z0-9,&'()\/+\-%@]{1,28}){0,18}[.?!\u2026:]?)["']/g;

function looksLikeUiLabel(str) {
  if (!str || str.length < 2 || str.length > 185) return false;
  if (!/[A-Za-z]/.test(str)) return false;
  if (/^[A-Z0-9_]+$/.test(str)) return false;
  if (/^[A-Z][a-z]+[A-Z][A-Za-z0-9]*$/.test(str)) return false;
  if (/^(https?|wss?|file|antigravity|plugin|data|node_modules|application\/|text\/|image\/)/i.test(str)) return false;
  if (/[{}[\]$;=<>\\]/.test(str)) return false;
  if (str.includes('  ')) return false;
  // Filter obvious incomplete fragments like "Show more (" or trailing quote/delimiter noise
  const openParens = (str.match(/\(/g) || []).length;
  const closeParens = (str.match(/\)/g) || []).length;
  if (openParens > closeParens && str.endsWith('(')) return false;
  if (/^['":,\s]+$/.test(str) || str.includes("', '") || str.includes("' : '")) return false;
  return true;
}

/**
 * Reads an entry (e.g. 'main.js') from the ZIP archive embedded inside language_server.exe.
 */
export function readEmbeddedZipEntry(exePath, targetName) {
  if (!fs.existsSync(exePath)) return null;
  const buf = fs.readFileSync(exePath);
  const eocdSig = Buffer.from([0x50, 0x4b, 0x05, 0x06]);
  let eocdPos = buf.lastIndexOf(eocdSig);
  while (eocdPos !== -1) {
    if (eocdPos + 22 <= buf.length) {
      const cdSize = buf.readUInt32LE(eocdPos + 12);
      const cdOffsetInZip = buf.readUInt32LE(eocdPos + 16);
      const totalEntries = buf.readUInt16LE(eocdPos + 10);
      const zipBase = eocdPos - cdSize - cdOffsetInZip;
      if (zipBase >= 0 && zipBase + cdOffsetInZip + cdSize === eocdPos && totalEntries > 0) {
        let p = zipBase + cdOffsetInZip;
        for (let i = 0; i < totalEntries && p + 46 <= eocdPos; i += 1) {
          if (buf.readUInt32LE(p) !== 0x02014b50) break;
          const compression = buf.readUInt16LE(p + 10);
          const compSize = buf.readUInt32LE(p + 20);
          const nameLen = buf.readUInt16LE(p + 28);
          const extraLen = buf.readUInt16LE(p + 30);
          const commentLen = buf.readUInt16LE(p + 32);
          const localHeaderOff = zipBase + buf.readUInt32LE(p + 42);
          const fileName = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8');
          if (fileName === targetName) {
            const lfhNameLen = buf.readUInt16LE(localHeaderOff + 26);
            const lfhExtraLen = buf.readUInt16LE(localHeaderOff + 28);
            const dataStart = localHeaderOff + 30 + lfhNameLen + lfhExtraLen;
            const rawSlice = buf.subarray(dataStart, dataStart + compSize);
            if (compression === 0) return rawSlice;
            if (compression === 8) return zlib.inflateRawSync(rawSlice);
            throw new Error(`Unsupported ZIP compression ${compression} for ${targetName}`);
          }
          p += 46 + nameLen + extraLen + commentLen;
        }
      }
    }
    eocdPos = buf.lastIndexOf(eocdSig, eocdPos - 1);
  }
  return null;
}

export function extractCleanFromAsar(asarPath) {
  const results = new Set();
  if (!fs.existsSync(asarPath)) return [];
  const parsed = readAsar(asarPath);
  for (const [relPath, buf] of parsed.files.entries()) {
    if (!relPath.startsWith('dist/')) continue;
    const text = buf.toString('utf8');
    for (const re of [ASAR_UI_LABEL_RE, HTML_TEXT_RE]) {
      re.lastIndex = 0;
      let m;
      while ((m = re.exec(text)) !== null) {
        const s = m[1].trim();
        if (looksLikeUiLabel(s) && !/^[a-z0-9_.-]+$/.test(s)) {
          results.add(s);
        }
      }
    }
  }
  return [...results].sort();
}

export function extractFromAsar(asarPath) {
  const results = new Set(extractCleanFromAsar(asarPath));
  if (!fs.existsSync(asarPath)) return [];
  const parsed = readAsar(asarPath);
  for (const [relPath, buf] of parsed.files.entries()) {
    if (!relPath.startsWith('dist/') || !relPath.endsWith('.js')) continue;
    const text = buf.toString('utf8');
    ASAR_TEXT_RE.lastIndex = 0;
    let m;
    while ((m = ASAR_TEXT_RE.exec(text)) !== null) {
      const s = m[1].trim();
      if (looksLikeUiLabel(s)) results.add(s);
    }
  }
  return [...results].sort();
}

export function extractCleanFromLanguageServer(lsPath) {
  const results = new Set();
  const mainJsBuf = readEmbeddedZipEntry(lsPath, 'main.js');
  if (!mainJsBuf) return [];
  const text = mainJsBuf.toString('utf8');

  for (const re of [JSX_PROP_RE, JSX_CHILD_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const s = m[1].trim();
      if (looksLikeUiLabel(s)) results.add(s);
    }
  }
  for (const re of [JSX_PROP_TERNARY_RE, JSX_CHILD_TERNARY_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(text)) !== null) {
      const s1 = m[1].trim();
      const s2 = m[2].trim();
      if (looksLikeUiLabel(s1)) results.add(s1);
      if (looksLikeUiLabel(s2)) results.add(s2);
    }
  }
  return [...results].sort();
}

export function extractFromLanguageServer(lsPath) {
  const results = new Set(extractCleanFromLanguageServer(lsPath));
  const mainJsBuf = readEmbeddedZipEntry(lsPath, 'main.js');
  if (!mainJsBuf) return [];
  const text = mainJsBuf.toString('utf8');

  QUOTED_UI_RE.lastIndex = 0;
  let m;
  while ((m = QUOTED_UI_RE.exec(text)) !== null) {
    const s = m[1].trim();
    if (looksLikeUiLabel(s)) results.add(s);
  }
  return [...results].sort();
}

export function extractCleanUiStrings(asarPath, lsPath) {
  const asarStrings = extractCleanFromAsar(asarPath);
  const lsStrings = extractCleanFromLanguageServer(lsPath);
  return {
    asar: asarStrings,
    languageServer: lsStrings,
    combined: [...new Set([...asarStrings, ...lsStrings])].sort(),
  };
}

export function extractAllUiStrings(asarPath, lsPath) {
  const asarStrings = extractFromAsar(asarPath);
  const lsStrings = extractFromLanguageServer(lsPath);
  return {
    asar: asarStrings,
    languageServer: lsStrings,
    combined: [...new Set([...asarStrings, ...lsStrings])].sort(),
  };
}

export function resolveLanguageServerPath(resBase) {
  const binDir = path.join(resBase, 'bin');
  const candidates = process.platform === 'win32'
    ? ['language_server.exe']
    : ['language_server', 'language_server_macos_arm64', 'language_server_macos_x64'];
  for (const name of candidates) {
    const candidate = path.join(binDir, name);
    if (fs.existsSync(candidate)) return candidate;
  }
  if (fs.existsSync(binDir)) {
    const match = fs.readdirSync(binDir).find((entry) => entry.startsWith('language_server'));
    if (match) return path.join(binDir, match);
  }
  return path.join(binDir, process.platform === 'win32' ? 'language_server.exe' : 'language_server');
}

export function resolveDefaultResourceBase() {
  if (process.platform === 'darwin') {
    const candidates = [
      '/Applications/Antigravity.app/Contents/Resources',
      path.join(os.homedir(), 'Applications', 'Antigravity.app', 'Contents', 'Resources'),
    ];
    return candidates.find((p) => fs.existsSync(path.join(p, 'app.asar'))) || candidates[0];
  }
  return path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'resources');
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const base = resolveDefaultResourceBase();
  const asarPath = process.argv[2] || path.join(base, 'app.asar');
  const lsPath = process.argv[3] || resolveLanguageServerPath(base);
  const cleanOnly = process.argv.includes('--clean');
  const out = cleanOnly ? extractCleanUiStrings(asarPath, lsPath) : extractAllUiStrings(asarPath, lsPath);
  console.log(JSON.stringify(out, null, 2));
}
