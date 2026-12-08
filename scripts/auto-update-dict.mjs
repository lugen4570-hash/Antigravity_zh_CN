import fs from 'node:fs';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { readAsar } from '../patcher/asar-patch.mjs';
import { extractCleanUiStrings, resolveDefaultResourceBase, resolveLanguageServerPath } from './extract-ui-strings.mjs';

const require = createRequire(import.meta.url);
const { createTranslator } = require('../runtime/translator.js');

const DEFAULT_CONFIG = {
  enabled: true,
  provider: 'auto',
  maxStringsPerRun: 1500,
  batchSize: 15,
  timeoutMs: 12000,
};

function readJsonSafe(filePath, fallback) {
  try {
    if (!fs.existsSync(filePath)) return fallback;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2) + '\n', 'utf8');
  fs.renameSync(tmpPath, filePath);
}

function appendLog(baseDir, msg) {
  try {
    const logPath = path.join(baseDir, 'logs', 'i18n.log');
    fs.mkdirSync(path.dirname(logPath), { recursive: true });
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    const ts = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
    fs.appendFileSync(logPath, `[${ts}] ${msg}\n`, 'utf8');
  } catch {
    // Non-fatal
  }
}

function getFileStamp(filePath) {
  try {
    const st = fs.statSync(filePath);
    return { size: st.size, mtimeMs: Math.trunc(st.mtimeMs) };
  } catch {
    return null;
  }
}

function readAppVersion(asarPath) {
  try {
    const parsed = readAsar(asarPath);
    const pkgBuf = parsed.files.get('package.json');
    if (!pkgBuf) return '';
    const pkg = JSON.parse(pkgBuf.toString('utf8'));
    return typeof pkg.version === 'string' ? pkg.version : '';
  } catch {
    return '';
  }
}

function httpsJsonIpv4(url, { method = 'GET', headers = {}, body = null, timeoutMs = 12000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.request(url, { method, headers, family: 4, timeout: timeoutMs }, (res) => {
      let raw = '';
      res.on('data', (chunk) => {
        raw += chunk;
      });
      res.on('end', () => {
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const err = new Error(`HTTP ${res.statusCode}`);
          err.statusCode = res.statusCode;
          reject(err);
          return;
        }
        try {
          resolve(JSON.parse(raw));
        } catch (parseErr) {
          reject(parseErr);
        }
      });
    });
    req.on('timeout', () => req.destroy(new Error('Request timeout')));
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

export function shouldAutoTranslateCandidate(str, preserveTerms = []) {
  if (typeof str !== 'string') return false;
  const s = str.trim();
  if (s.length < 2 || s.length > 185) return false;
  if (!/[A-Za-z]/.test(s)) return false;
  if (/[\u4e00-\u9fff]/.test(s)) return false;
  if (/^(?:An|Couldn|This|You|To|From|E\.g\..+|.+[-:])$/.test(s) && s.endsWith('-')) return false;
  if (s === 'An' || s === 'Couldn' || s === 'This' || s === 'You' || s.startsWith('E.g. ')) return false;
  if (Array.isArray(preserveTerms) && preserveTerms.includes(s)) return false;
  if (/^[A-Za-z0-9_.-]+$/.test(s) && (s.includes('_') || s.includes('.') || s.length > 22 || /^[a-z]/.test(s))) {
    return false;
  }
  if (/^(https?|wss?|file|antigravity|plugin|data):/i.test(s)) return false;
  if (/[{}[\]$;=<>\\]/.test(s)) return false;
  if (/\b(?:Error|Client|Service|Options|Protocol)\.[A-Za-z]+/.test(s)) return false;
  if (/^[A-Z]{2,5}$/.test(s)) return false;
  return true;
}

function protectTerms(text, preserveTerms) {
  const slots = [];
  let out = text;

  const patterns = [
    /%[sdif]/g,
    /\{\{?\w+\}?\}/g,
    /\((?:Ctrl|Cmd|Alt|Shift|Esc|Enter|Tab|Backspace|Delete)(?:\+[A-Za-z0-9]+)*\)/g,
  ];
  for (const re of patterns) {
    out = out.replace(re, (m) => {
      const idx = slots.length;
      slots.push(m);
      return `XZQ${idx}K`;
    });
  }

  const sortedTerms = [...preserveTerms].sort((a, b) => b.length - a.length);
  for (const term of sortedTerms) {
    if (!term || term.length < 2 || !out.includes(term)) continue;
    const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const re = new RegExp(`(?<![A-Za-z0-9])${escaped}(?![A-Za-z0-9])`, 'g');
    out = out.replace(re, (m) => {
      const idx = slots.length;
      slots.push(m);
      return `XZQ${idx}K`;
    });
  }
  return { masked: out, slots };
}

function restoreTerms(translated, slots, postReplacements) {
  let out = translated;
  for (let i = 0; i < slots.length; i += 1) {
    const tokenRe = new RegExp(`\\s*XZQ${i}K\\s*`, 'gi');
    const tokenVal = slots[i];
    out = out.replace(tokenRe, (full, offset) => {
      const before = offset > 0 ? out[offset - 1] : '';
      const afterIdx = offset + full.length;
      const after = afterIdx < out.length ? out[afterIdx] : '';
      const needLeadSpace = before && /[\u4e00-\u9fffA-Za-z0-9]/.test(before) && /^[A-Za-z0-9(]/.test(tokenVal);
      const needTrailSpace = after && /[\u4e00-\u9fffA-Za-z0-9]/.test(after) && /[A-Za-z0-9)]$/.test(tokenVal);
      return `${needLeadSpace ? ' ' : ''}${tokenVal}${needTrailSpace ? ' ' : ''}`;
    });
  }
  for (const [from, to] of postReplacements || []) {
    if (from && to && out.includes(from)) {
      out = out.split(from).join(to);
    }
  }
  return out.replace(/\s{2,}/g, ' ').trim();
}

function isValidTranslation(src, dst) {
  if (typeof dst !== 'string') return false;
  const s = dst.trim();
  if (!s) return false;
  if (/XZQ\d+K/i.test(s)) return false;
  if (s === src) return false;
  if (!/[\u4e00-\u9fff]/.test(s)) return false;
  const srcPlaceholders = src.match(/%[sdif]|\{\{?\w+\}?\}/g) || [];
  for (const ph of srcPlaceholders) {
    if (!s.includes(ph)) return false;
  }
  return true;
}

async function translateBatchMyMemory(items, glossary, timeoutMs, email) {
  const preserveTerms = Array.isArray(glossary.preserveTerms) ? glossary.preserveTerms : [];
  const postReplacements = Array.isArray(glossary.postReplacements) ? glossary.postReplacements : [];
  const maskedList = items.map((s) => protectTerms(s.replace(/\r?\n/g, ' '), preserveTerms));

  // MyMemory GET API caps `q` at ~500 bytes/chars; pack into safe sub-chunks <= 380 chars
  const subChunks = [];
  let cur = [];
  let curLen = 0;
  for (let i = 0; i < items.length; i += 1) {
    const m = maskedList[i].masked;
    if (cur.length > 0 && curLen + 1 + m.length > 380) {
      subChunks.push(cur);
      cur = [];
      curLen = 0;
    }
    cur.push(i);
    curLen += (cur.length > 1 ? 1 : 0) + m.length;
  }
  if (cur.length > 0) subChunks.push(cur);

  const results = new Array(items.length).fill(null);
  const deParam = email ? `&de=${encodeURIComponent(email)}` : '';

  for (const idxs of subChunks) {
    const queryText = idxs.map((idx) => maskedList[idx].masked).join('\n');
    const url = `https://api.mymemory.translated.net/get?langpair=en%7Czh-CN${deParam}&q=${encodeURIComponent(queryText)}`;
    const data = await httpsJsonIpv4(url, { timeoutMs });
    if (data?.quotaFinished) {
      const err = new Error('MyMemory daily quota reached');
      err.quotaExhausted = true;
      throw err;
    }
    if (Number(data?.responseStatus) !== 200) {
      throw new Error(`MyMemory status ${data?.responseStatus}: ${data?.responseDetails || ''}`);
    }
    const translated = String(data?.responseData?.translatedText || '');
    const lines = translated.split('\n');

    if (lines.length === idxs.length) {
      for (let k = 0; k < idxs.length; k += 1) {
        const idx = idxs[k];
        const restored = restoreTerms(lines[k], maskedList[idx].slots, postReplacements);
        results[idx] = isValidTranslation(items[idx], restored) ? restored : null;
      }
      continue;
    }

    // Line count mismatch: translate one by one inside this small sub-chunk
    for (const idx of idxs) {
      try {
        const singleUrl = `https://api.mymemory.translated.net/get?langpair=en%7Czh-CN${deParam}&q=${encodeURIComponent(maskedList[idx].masked)}`;
        const d = await httpsJsonIpv4(singleUrl, { timeoutMs });
        if (d?.quotaFinished) break;
        if (Number(d?.responseStatus) === 200) {
          const restored = restoreTerms(String(d?.responseData?.translatedText || ''), maskedList[idx].slots, postReplacements);
          results[idx] = isValidTranslation(items[idx], restored) ? restored : null;
        }
      } catch {
        results[idx] = null;
      }
    }
  }
  return results;
}

async function translateBatchGoogle(items, glossary, timeoutMs) {
  const preserveTerms = Array.isArray(glossary.preserveTerms) ? glossary.preserveTerms : [];
  const postReplacements = Array.isArray(glossary.postReplacements) ? glossary.postReplacements : [];
  const maskedList = items.map((s) => protectTerms(s.replace(/\r?\n/g, ' '), preserveTerms));
  const payloadText = maskedList.map((m) => m.masked).join('\n');

  const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=${encodeURIComponent(payloadText)}`;
  const data = await httpsJsonIpv4(url, { timeoutMs });
  const joined = Array.isArray(data?.[0]) ? data[0].map((seg) => (Array.isArray(seg) ? seg[0] : '')).join('') : '';
  const lines = joined.split('\n');

  if (lines.length === items.length) {
    return items.map((src, i) => {
      const restored = restoreTerms(lines[i], maskedList[i].slots, postReplacements);
      return isValidTranslation(src, restored) ? restored : null;
    });
  }

  const results = [];
  for (let i = 0; i < items.length; i += 1) {
    try {
      const singleUrl = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=en&tl=zh-CN&dt=t&q=${encodeURIComponent(maskedList[i].masked)}`;
      const d = await httpsJsonIpv4(singleUrl, { timeoutMs });
      const t = Array.isArray(d?.[0]) ? d[0].map((seg) => (Array.isArray(seg) ? seg[0] : '')).join('') : '';
      const restored = restoreTerms(t, maskedList[i].slots, postReplacements);
      results.push(isValidTranslation(items[i], restored) ? restored : null);
    } catch {
      results.push(null);
    }
  }
  return results;
}

async function translateBatchOpenAI(items, cfg, timeoutMs) {
  const apiKey = cfg.apiKey || process.env.OPENAI_API_KEY;
  if (!apiKey) return null;
  const baseUrl = (cfg.baseUrl || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, '');
  const model = cfg.model || process.env.OPENAI_MODEL || 'gpt-4o-mini';

  const data = await httpsJsonIpv4(`${baseUrl}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      temperature: 0.1,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: 'Translate the JSON array of Antigravity desktop IDE UI strings from English into concise, natural Simplified Chinese. Preserve technical acronyms (API, MCP, CLI, SSH, WSL, OAuth, SSO, Git, GitHub, VS Code, Antigravity, Gemini, Orchestrator) and placeholders (%s, {0}). Return JSON: {"translations": ["..."]} with the exact same length and order.',
        },
        {
          role: 'user',
          content: JSON.stringify(items),
        },
      ],
    }),
    timeoutMs: timeoutMs * 2,
  });

  const content = data?.choices?.[0]?.message?.content;
  if (!content) return null;
  const parsed = JSON.parse(content);
  if (!Array.isArray(parsed.translations) || parsed.translations.length !== items.length) {
    return null;
  }
  return items.map((src, i) => (isValidTranslation(src, parsed.translations[i]) ? parsed.translations[i].trim() : null));
}

export async function runAutoDictUpdate({
  baseDir = path.join(os.homedir(), '.antigravity-i18n'),
  resourcesDir = resolveDefaultResourceBase(),
  force = false,
  dryRun = false,
  limit,
} = {}) {
  const cfgPath = path.join(baseDir, 'config.json');
  const rootCfg = readJsonSafe(cfgPath, {});
  const autoCfg = { ...DEFAULT_CONFIG, ...(rootCfg.autoUpdateDict || {}) };
  if (autoCfg.enabled === false && !force) {
    return { status: 'disabled', added: 0 };
  }

  const asarPath = path.join(resourcesDir, 'app.asar');
  const lsPath = resolveLanguageServerPath(resourcesDir);
  if (!fs.existsSync(asarPath)) {
    return { status: 'missing-asar', added: 0 };
  }

  const asarStamp = getFileStamp(asarPath);
  const lsStamp = getFileStamp(lsPath);
  const statePath = path.join(baseDir, 'logs', 'dict-sync-state.json');
  const prevState = readJsonSafe(statePath, null);

  if (
    !force &&
    prevState &&
    prevState.asarSize === asarStamp?.size &&
    prevState.asarMtimeMs === asarStamp?.mtimeMs &&
    prevState.lsSize === lsStamp?.size &&
    prevState.lsMtimeMs === lsStamp?.mtimeMs &&
    prevState.remainingUntranslated === 0
  ) {
    return { status: 'up-to-date', added: 0, totalKeys: prevState.totalKeys || 0 };
  }

  const zhPath = path.join(baseDir, 'dict', 'zh-CN.json');
  const patternsPath = path.join(baseDir, 'dict', 'patterns.json');
  const glossaryPath = path.join(baseDir, 'dict', 'glossary.json');

  const exactMap = readJsonSafe(zhPath, {});
  const patterns = readJsonSafe(patternsPath, []);
  const glossary = readJsonSafe(glossaryPath, { preserveTerms: [], postReplacements: [] });
  const translator = createTranslator({ exactMap, patterns });

  const extracted = extractCleanUiStrings(asarPath, lsPath);
  const preserveTerms = Array.isArray(glossary.preserveTerms) ? glossary.preserveTerms : [];
  const candidates = extracted.combined.filter((s) => {
    if (s in exactMap) return false;
    if (!shouldAutoTranslateCandidate(s, preserveTerms)) return false;
    return translator.translate(s, { collect: false }) === s;
  });

  const maxPerRun = Number.isFinite(limit) && limit > 0 ? limit : autoCfg.maxStringsPerRun;
  const toTranslate = candidates.slice(0, maxPerRun);

  let added = 0;
  let failed = 0;
  const newTranslations = {};
  const batchSize = Math.max(1, Math.min(25, autoCfg.batchSize || 15));
  let myMemoryBlocked = false;
  let googleBlocked = false;

  for (let i = 0; i < toTranslate.length; i += batchSize) {
    const chunk = toTranslate.slice(i, i + batchSize);
    let translatedChunk = null;

    if (autoCfg.provider === 'openai' || (autoCfg.provider === 'auto' && (autoCfg.apiKey || process.env.OPENAI_API_KEY))) {
      try {
        translatedChunk = await translateBatchOpenAI(chunk, autoCfg, autoCfg.timeoutMs);
      } catch (err) {
        appendLog(baseDir, `Auto-update OpenAI batch error (${i}/${toTranslate.length}): ${err.message}`);
      }
    }

    if (!translatedChunk && !myMemoryBlocked && (autoCfg.provider === 'auto' || autoCfg.provider === 'mymemory')) {
      try {
        translatedChunk = await translateBatchMyMemory(chunk, glossary, autoCfg.timeoutMs, autoCfg.email);
      } catch (err) {
        if (err.quotaExhausted || err.statusCode === 429) myMemoryBlocked = true;
        appendLog(baseDir, `Auto-update MyMemory batch error (${i}/${toTranslate.length}): ${err.message}`);
      }
    }

    if (!translatedChunk && !googleBlocked && (autoCfg.provider === 'auto' || autoCfg.provider === 'google')) {
      try {
        translatedChunk = await translateBatchGoogle(chunk, glossary, autoCfg.timeoutMs);
      } catch (err) {
        if (err.statusCode === 429) googleBlocked = true;
        appendLog(baseDir, `Auto-update Google batch error (${i}/${toTranslate.length}): ${err.message}`);
      }
    }

    if (!translatedChunk) {
      failed += chunk.length;
      if (myMemoryBlocked && googleBlocked) break;
      continue;
    }

    for (let j = 0; j < chunk.length; j += 1) {
      const key = chunk[j];
      const val = translatedChunk[j];
      if (val && !(key in exactMap)) {
        newTranslations[key] = val;
        added += 1;
      } else if (!val) {
        failed += 1;
      }
    }
  }

  // Re-read latest zh-CN.json before merging so concurrent edits during slow HTTP batches are never clobbered
  const latestMap = readJsonSafe(zhPath, exactMap);
  let mergedNew = 0;
  for (const [k, v] of Object.entries(newTranslations)) {
    if (!(k in latestMap)) {
      latestMap[k] = v;
      mergedNew += 1;
    }
  }

  if (!dryRun && mergedNew > 0) {
    writeJsonAtomic(zhPath, latestMap);
  }

  const latestTranslator = createTranslator({ exactMap: latestMap, patterns });
  const remainingUntranslated = extracted.combined.filter((s) => {
    if (s in latestMap) return false;
    if (!shouldAutoTranslateCandidate(s, preserveTerms)) return false;
    return latestTranslator.translate(s, { collect: false }) === s;
  }).length;
  const nextState = {
    appVersion: readAppVersion(asarPath),
    asarSize: asarStamp?.size || 0,
    asarMtimeMs: asarStamp?.mtimeMs || 0,
    lsSize: lsStamp?.size || 0,
    lsMtimeMs: lsStamp?.mtimeMs || 0,
    lastSyncAt: new Date().toISOString(),
    totalKeys: Object.keys(latestMap).length,
    lastAdded: dryRun ? added : mergedNew,
    lastFailed: failed,
    remainingUntranslated,
  };

  if (!dryRun) {
    writeJsonAtomic(statePath, nextState);
    if (mergedNew > 0 || !prevState || prevState.appVersion !== nextState.appVersion || prevState.remainingUntranslated !== remainingUntranslated) {
      appendLog(
        baseDir,
        `Auto-updated dictionary (v${nextState.appVersion || 'unknown'}): +${mergedNew} entries, ${failed} skipped, total ${nextState.totalKeys}, remaining ${remainingUntranslated}.`
      );
    }
  }

  return {
    status: (dryRun ? added : mergedNew) > 0 ? 'updated' : 'checked',
    appVersion: nextState.appVersion,
    candidates: candidates.length,
    attempted: toTranslate.length,
    added: dryRun ? added : mergedNew,
    failed,
    remainingUntranslated,
    totalKeys: nextState.totalKeys,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const flags = new Set(args.filter((a) => a.startsWith('--')));
  const positional = args.filter((a, i) => !a.startsWith('--') && args[i - 1] !== '--limit');
  const limitIdx = args.indexOf('--limit');
  const limit = limitIdx !== -1 ? Number(args[limitIdx + 1]) : undefined;

  const baseDir = positional[0] || path.join(os.homedir(), '.antigravity-i18n');
  const resourcesDir = positional[1] || resolveDefaultResourceBase();

  runAutoDictUpdate({
    baseDir,
    resourcesDir,
    force: flags.has('--force'),
    dryRun: flags.has('--dry-run'),
    limit,
  })
    .then((res) => {
      console.log(JSON.stringify(res));
    })
    .catch((err) => {
      console.error(err);
      process.exit(1);
    });
}
