#!/usr/bin/env node
/**
 * Email QA UI — Server
 * ────────────────────
 * Express server that accepts HTML template + reference CSV uploads,
 * runs content extraction, locale detection, translation matching,
 * and link checking, then returns structured JSON results.
 *
 * Usage:
 *   npm install
 *   npm start        → http://localhost:3000
 *   npm run dev      → auto-restarts on file changes
 */

import express from 'express';
import multer from 'multer';
import * as cheerio from 'cheerio';
import { parse as csvParse } from 'csv-parse/sync';
import stringSimilarity from 'string-similarity';
import path from 'path';
import { fileURLToPath } from 'url';
import fs from 'fs';
import puppeteer from 'puppeteer';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3000;

// ─── MULTER (memory storage — no temp files) ─────────────────────────────────
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 }, // 15 MB per file
});

app.use(express.static(path.join(__dirname, 'public')));
app.use(express.json());

// ─── LANGUAGE DETECTION ──────────────────────────────────────────────────────

const LANG_MARKERS = {
  es: [
    'viaje', 'partidos', 'reserva', 'enfócate', 'juego', 'llevamos',
    'aeropuerto', 'ciudad', 'fútbol', 'torneo', 'mundial', 'maneja',
    'sáltate', 'llegamos', 'estás', 'listo',
  ],
  fr: [
    'trajet', 'matchs', 'réserve', 'profitez', 'rencontre', 'aéroport',
    'ville', 'coup', "d'envoi", 'football', 'compétition', 'oubliez',
    'assistez', 'stress',
  ],
  it: [
    'scopri', 'acquista', 'offerta', 'spedizione', 'gratuita', 'iscritto',
    'ultime', 'ordini', 'viaggio', 'partita', 'prenotare', 'biglietto',
  ],
  pt: [
    'descubra', 'comprar', 'oferta', 'envio', 'gratuito', 'inscrito',
    'últimas', 'encomendas', 'viagem', 'jogo', 'reservar', 'chegue',
  ],
  en: [
    'ride', 'matches', 'book', 'focus', 'game', 'journey', 'airport',
    'city', 'tournament', 'soccer', 'ready', 'skip', 'handle', 'arrive',
  ],
};

function detectLanguage(text = '', subject = '') {
  const lower = (text + ' ' + subject).toLowerCase();
  const scores = {};
  for (const [lang, markers] of Object.entries(LANG_MARKERS)) {
    scores[lang] = markers.filter((m) => lower.includes(m)).length / markers.length;
  }
  const sorted = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  return {
    baseLang: sorted[0][0],
    confidence: sorted[0][1],
    scores: Object.fromEntries(sorted),
  };
}

function resolveLocale(baseLang, subject, reference) {
  const matchingLocales = Object.keys(reference).filter(
    (loc) => loc === baseLang || loc.startsWith(baseLang + '_')
  );
  if (matchingLocales.length === 0) return baseLang;
  if (matchingLocales.length === 1) return matchingLocales[0];

  // Multiple locales for same base language — pick best subject match
  let bestLocale = matchingLocales[0];
  let bestSim = 0;
  for (const locale of matchingLocales) {
    const refSubject = reference[locale]?.subject_line;
    if (!refSubject || !subject) continue;
    const sim = stringSimilarity.compareTwoStrings(
      subject.toLowerCase().trim(),
      refSubject.toLowerCase().trim()
    );
    if (sim > bestSim) {
      bestSim = sim;
      bestLocale = locale;
    }
  }
  return bestLocale;
}

// ─── REFERENCE CSV LOADER ────────────────────────────────────────────────────

function loadReference(csvContent) {
  const records = csvParse(csvContent, {
    columns: true,
    skip_empty_lines: true,
    trim: true,
  });
  const ref = {};
  for (const row of records) {
    const lang = row.lang?.trim();
    const key = row.content_key?.trim();
    const text = row.expected_text?.trim();
    if (!lang || !key || !text) continue;
    if (!ref[lang]) ref[lang] = {};
    ref[lang][key] = text;
  }
  return ref;
}

// ─── HTML CONTENT EXTRACTOR ──────────────────────────────────────────────────

function extractContentFromHtml(html) {
  const $ = cheerio.load(html);

  // Remove noise
  $("img[width='1'][height='1']").remove();
  $('style, script').remove();

  const content = {
    subject_line: '',
    h1_text: '',
    heroimg_alt: '',
    heroimg_src: '',
    cta_primary_label: '',
    paragraph_text1: '',
    footer_text: '',
    all_text: '',
    all_links: [],
    all_ctas: [],
    title: $('title').text().trim(),
  };

  // ── Marker-based extraction (if template uses <!-- content:key --> ──
  const markerRegex =
    /<!--\s*content:(\w+)\s*-->([\s\S]*?)<!--\s*\/content:\1\s*-->/g;
  let match;
  let hasMarkers = false;
  while ((match = markerRegex.exec(html)) !== null) {
    hasMarkers = true;
    content[match[1]] = cheerio.load(match[2]).text().trim();
  }

  // ── Structural extraction (fallback when no markers) ──
  if (!hasMarkers) {
    // H1 / headline
    const headlines = [];
    $('h1, h2, [style*="font-size"]').each((_, el) => {
      const text = $(el).text().trim();
      const style = $(el).attr('style') || '';
      const fontSize = parseInt(style.match(/font-size:\s*(\d+)/)?.[1] || '0');
      if (text && (el.tagName === 'h1' || el.tagName === 'h2' || fontSize >= 20)) {
        headlines.push(text);
      }
    });
    content.h1_text = headlines[0] || '';

    // Hero image (first wide/gif image)
    $('img').each((_, el) => {
      const src = $(el).attr('src') || '';
      const alt = $(el).attr('alt') || '';
      const width = parseInt($(el).attr('width') || '0');
      if (
        (width > 300 || src.includes('gif') || src.includes('hero')) &&
        !content.heroimg_src
      ) {
        content.heroimg_src = src;
        content.heroimg_alt = alt;
      }
    });

    // CTA buttons
    const allCtas = [];
    $('a').each((_, el) => {
      const style = $(el).attr('style') || '';
      const text = $(el).text().trim();
      const href = $(el).attr('href') || '';
      const isButton =
        style.includes('background-color') ||
        style.includes('border-radius') ||
        $(el).hasClass('button') ||
        $(el).hasClass('btn') ||
        $(el).closest('[class*="button"], [class*="btn"], [class*="cta"]').length > 0;
      if (isButton && text && text.length < 60) {
        allCtas.push({ text, href, position: allCtas.length });
      }
    });
    content.all_ctas = allCtas;
    content.cta_primary_label = allCtas[0]?.text || '';

    // Paragraph text (longest substantial block)
    const textBlocks = [];
    $('td, div, p').each((_, el) => {
      const text = $(el)
        .clone()
        .children('table, div, td')
        .remove()
        .end()
        .text()
        .trim();
      if (text.length > 40) textBlocks.push(text);
    });
    textBlocks.sort((a, b) => b.length - a.length);
    content.paragraph_text1 = textBlocks[0] || '';

    // Footer (last short meaningful block)
    const allTds = $('td, div, p').toArray();
    for (let i = allTds.length - 1; i >= Math.max(0, allTds.length - 5); i--) {
      const text = $(allTds[i]).text().trim();
      if (text.length > 20 && text.length < 200) {
        content.footer_text = text;
        break;
      }
    }
  }

  // All text (for language detection)
  content.all_text = $('body').text().replace(/\s+/g, ' ').trim();

  // All links
  $('a[href]').each((_, el) => {
    const href = $(el).attr('href');
    const text = $(el).text().trim();
    if (href && !href.startsWith('mailto:') && !href.startsWith('#')) {
      content.all_links.push({ href, text });
    }
  });

  return content;
}

// ─── CONTENT EVALUATOR ───────────────────────────────────────────────────────

const PUSH_ONLY_KEYS = ['push_title', 'push_text'];
const SOFT_MATCH_KEYS = ['preheader', 'heroimg_alt'];

function evaluateContent(extracted, reference, lang, threshold) {
  const refForLang = reference[lang];
  if (!refForLang) {
    return [
      {
        key: '*',
        status: 'skip',
        reason: `No reference data found for locale: ${lang}`,
        similarity: 0,
      },
    ];
  }

  return Object.entries(refForLang).map(([key, expectedText]) => {
    // Push-only fields are never in email HTML
    if (PUSH_ONLY_KEYS.includes(key)) {
      return {
        key,
        status: 'skip',
        reason: 'Push notification field — not present in email HTML',
        similarity: 0,
      };
    }

    const extractedText = extracted[key] || '';

    if (!extractedText) {
      return {
        key,
        status: SOFT_MATCH_KEYS.includes(key) ? 'skip' : 'missing',
        reason: SOFT_MATCH_KEYS.includes(key)
          ? 'Hard to extract reliably from HTML — verify manually'
          : 'Field not found in extracted content',
        expected: expectedText,
        extracted: '',
        similarity: 0,
      };
    }

    const normExpected = expectedText.replace(/\s+/g, ' ').trim().toLowerCase();
    const normExtracted = extractedText.replace(/\s+/g, ' ').trim().toLowerCase();
    const similarity = stringSimilarity.compareTwoStrings(normExpected, normExtracted);

    return {
      key,
      status: similarity >= threshold ? 'pass' : 'fail',
      expected: expectedText,
      extracted: extractedText,
      similarity: Math.round(similarity * 1000) / 1000,
    };
  });
}

// ─── LINK CHECKER ────────────────────────────────────────────────────────────

async function checkLinks(links, timeout = 8000) {
  // Deduplicate URLs
  const urlMap = new Map();
  for (const l of links) {
    if (!urlMap.has(l.href)) urlMap.set(l.href, l.text || '');
  }

  const checkOne = async ([url, linkText]) => {
    const tryFetch = async (method) => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);
      try {
        const res = await fetch(url, {
          method,
          signal: controller.signal,
          redirect: 'follow',
          headers: { 'User-Agent': 'EmailQA-LinkChecker/1.0' },
        });
        clearTimeout(timer);
        return res;
      } catch (e) {
        clearTimeout(timer);
        throw e;
      }
    };

    try {
      const res = await tryFetch('HEAD');
      return {
        url,
        linkText,
        status: res.status,
        ok: res.status >= 200 && res.status < 400,
        redirected: res.redirected,
        finalUrl: res.url !== url ? res.url : undefined,
      };
    } catch {
      try {
        const res = await tryFetch('GET');
        return {
          url,
          linkText,
          status: res.status,
          ok: res.status >= 200 && res.status < 400,
          note: 'HEAD failed, used GET',
        };
      } catch (e) {
        return {
          url,
          linkText,
          status: 0,
          ok: false,
          error: e.name === 'AbortError' ? 'Timeout' : e.message,
        };
      }
    }
  };

  // Run all checks in parallel
  return Promise.all(Array.from(urlMap.entries()).map(checkOne));
}

// ─── HELPERS ─────────────────────────────────────────────────────────────────

function defaultCsvPath() {
  return path.join(
    __dirname,
    '..',
    'email-qa-scanner-function',
    'expected-translations.csv'
  );
}

function computeSummary(contentEval, linkResults, skipLinks) {
  const contentPass = contentEval.filter((r) => r.status === 'pass').length;
  const contentTotal = contentEval.filter((r) => r.status !== 'skip').length;
  const linkPass = linkResults.filter((r) => r.ok).length;
  const linkTotal = linkResults.length;
  const overall =
    contentPass === contentTotal && (skipLinks || linkPass === linkTotal)
      ? 'pass'
      : 'fail';
  return { contentPass, contentTotal, linkPass, linkTotal, overall };
}

// ─── API: REFERENCE LOCALES ──────────────────────────────────────────────────

app.get('/api/reference-locales', (req, res) => {
  const p = defaultCsvPath();
  if (fs.existsSync(p)) {
    try {
      const ref = loadReference(fs.readFileSync(p, 'utf-8'));
      return res.json({ locales: Object.keys(ref), hasDefault: true });
    } catch {
      /* fall through */
    }
  }
  res.json({ locales: [], hasDefault: false });
});

import { exec } from 'child_process';
import { promisify } from 'util';

const execPromise = promisify(exec);

// ... existing code (keep imports and constants) ...

// ─── API: SCAN INBOX (Integration with scanner-function) ─────────────────────

app.post('/api/scan-inbox', async (req, res) => {
  try {
    const scannerPath = path.join(__dirname, '..', 'email-qa-scanner-function', 'scan-inbox.js');
    const scannerDir = path.dirname(scannerPath);

    // Check if scanner script exists
    if (!fs.existsSync(scannerPath)) {
      throw new Error('Scanner script not found at ' + scannerPath);
    }

    const { sender, subject, since, skipContentEval, maxEmails } = req.body || {};
    console.log('🚀  Running IMAP scanner...', sender ? `(sender: ${sender})` : '');

    // Calculate SCAN_WINDOW_HOURS from the `since` date if provided
    let scanWindowHours = '48';
    if (since) {
      const sinceMs = Date.now() - new Date(since).getTime();
      scanWindowHours = String(Math.ceil(sinceMs / (1000 * 60 * 60)));
    }

    // Execute the scanner script. It writes reports to its own directory.
    // We'll use the latest JSON report generated.
    const { stdout, stderr } = await execPromise(`node "${scannerPath}"`, {
      cwd: scannerDir,
      env: {
        ...process.env,
        SCAN_WINDOW_HOURS: scanWindowHours,
        MAX_EMAILS: String(maxEmails && maxEmails > 0 ? maxEmails : 10),
        ...(sender && { SENDER_FILTER: sender }),
        ...(subject && { SUBJECT_FILTER: subject }),
        ...(skipContentEval && { SKIP_CONTENT_EVAL: 'true' }),
      }
    });

    if (stderr && stderr.includes('Error')) {
      console.error('[Scanner Stderr]', stderr);
    }

    // Find the latest qa-report-*.json in the scanner directory
    const files = fs.readdirSync(scannerDir)
      .filter(f => f.startsWith('qa-report-') && f.endsWith('.json'))
      .sort((a, b) => fs.statSync(path.join(scannerDir, b)).mtimeMs - fs.statSync(path.join(scannerDir, a)).mtimeMs);

    if (files.length === 0) {
      return res.status(404).json({ error: 'Scanner finished but no report was generated. Check your Gmail credentials and sender filter.' });
    }

    const latestReportPath = path.join(scannerDir, files[0]);
    const reportData = JSON.parse(fs.readFileSync(latestReportPath, 'utf-8'));

    res.json({ success: true, ...reportData });
  } catch (err) {
    console.error('[Scan Error]', err);
    res.status(500).json({ error: err.message });
  }
});

// ─── API: RUN QA ─────────────────────────────────────────────────────────────

app.post(
  '/api/run-qa',
  upload.fields([
    { name: 'emailHtml', maxCount: 20 },
    { name: 'referenceCsv', maxCount: 1 },
  ]),
  async (req, res) => {
    try {
      const htmlFiles = req.files?.emailHtml || [];
      const csvFile = req.files?.referenceCsv?.[0];

      // ── Load reference CSV ──
      let reference = {};
      if (csvFile) {
        reference = loadReference(csvFile.buffer.toString('utf-8'));
      } else {
        const p = defaultCsvPath();
        if (fs.existsSync(p)) {
          reference = loadReference(fs.readFileSync(p, 'utf-8'));
        }
      }

      const hasReference = Object.keys(reference).length > 0;

      // If no HTML files, provide a CSV analysis summary
      if (htmlFiles.length === 0) {
        if (!hasReference) {
          return res.status(400).json({ error: 'No HTML files or reference CSV provided.' });
        }
        
        // CSV-only summary
        const locales = Object.keys(reference);
        const allKeys = new Set();
        locales.forEach(loc => Object.keys(reference[loc]).forEach(k => allKeys.add(k)));

        return res.json({ 
          success: true, 
          csvOnly: true,
          summary: {
            totalFiles: 0,
            locales,
            referenceLoaded: true,
            referenceLocales: locales,
            keysFound: Array.from(allKeys)
          },
          results: [] 
        });
      }

      // ── Request params ──
      const subjectLine = req.body?.subjectLine || '';
      const localeOverride = req.body?.locale || '';
      const threshold = parseFloat(req.body?.threshold) || 0.85;
      const skipLinks = req.body?.skipLinkCheck === 'true' || req.body?.skipLinkCheck === true;

      // ── Process each HTML file (existing logic) ──
      const results = [];

      for (const htmlFile of htmlFiles) {
        const html = htmlFile.buffer.toString('utf-8');
        const extracted = extractContentFromHtml(html);

        // Subject line: explicit input > <title> tag
        extracted.subject_line = subjectLine || extracted.title || '';

        // Locale detection
        const langDetection = detectLanguage(
          extracted.all_text || '',
          extracted.subject_line
        );
        const detectedLocale = localeOverride
          || (hasReference
            ? resolveLocale(langDetection.baseLang, extracted.subject_line, reference)
            : langDetection.baseLang);

        // Content evaluation
        const contentEval = hasReference
          ? evaluateContent(extracted, reference, detectedLocale, threshold)
          : [];

        // Link checking
        const linkResults = skipLinks
          ? []
          : await checkLinks(extracted.all_links, 8000);

        const summary = computeSummary(contentEval, linkResults, skipLinks);

        results.push({
          filename: htmlFile.originalname,
          subject: extracted.subject_line,
          language: { ...langDetection, detected: detectedLocale },
          extractedContent: {
            subject_line: extracted.subject_line,
            h1_text: extracted.h1_text,
            cta_primary_label: extracted.cta_primary_label,
            heroimg_alt: extracted.heroimg_alt,
            heroimg_src: extracted.heroimg_src,
            paragraph_text1: extracted.paragraph_text1?.substring(0, 600),
            footer_text: extracted.footer_text?.substring(0, 300),
          },
          allCtas: extracted.all_ctas || [],
          contentEval,
          linkResults,
          summary,
        });
      }

      const overallSummary = {
        totalFiles: results.length,
        passing: results.filter((r) => r.summary.overall === 'pass').length,
        locales: results.map((r) => r.language.detected),
        referenceLoaded: hasReference,
        referenceLocales: Object.keys(reference),
        threshold,
        skipLinks,
      };

      res.json({ success: true, summary: overallSummary, results });
    } catch (err) {
      console.error('[QA Error]', err);
      res.status(500).json({ error: err.message });
    }
  }
);

// ─── API: SCREENSHOT ─────────────────────────────────────────────────────────
// POST /api/screenshot   body: { html: string, runId: string }
// Returns: { desktop: "/screenshots/<runId>-desktop.png", mobile: "...", dark: "..." }

const SCREENSHOTS_DIR = path.join(__dirname, 'public', 'screenshots');
if (!fs.existsSync(SCREENSHOTS_DIR)) fs.mkdirSync(SCREENSHOTS_DIR, { recursive: true });

const VIEWPORTS = [
  { name: 'desktop', width: 1024, height: 768, dark: false },
  { name: 'mobile',  width: 375,  height: 812, dark: false },
  { name: 'dark',    width: 375,  height: 812, dark: true  },
];

app.post('/api/screenshot', express.json({ limit: '10mb' }), async (req, res) => {
  const { html, runId } = req.body || {};
  if (!html || !runId) return res.status(400).json({ error: 'html and runId are required' });

  let browser;
  try {
    browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--disable-setuid-sandbox'] });
    const results = {};

    for (const vp of VIEWPORTS) {
      const page = await browser.newPage();
      await page.setViewport({ width: vp.width, height: vp.height, deviceScaleFactor: 2 });

      if (vp.dark) {
        await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value: 'dark' }]);
      }

      // Wrap bare HTML in a minimal shell if it lacks <html>
      const fullHtml = html.trimStart().startsWith('<!') || html.trimStart().startsWith('<html')
        ? html
        : `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>body{margin:0;background:#fff}</style></head><body>${html}</body></html>`;

      await page.setContent(fullHtml, { waitUntil: 'networkidle0', timeout: 15000 });

      // Let web fonts settle
      await new Promise(r => setTimeout(r, 400));

      const filename = `${runId}-${vp.name}.png`;
      const filepath = path.join(SCREENSHOTS_DIR, filename);
      await page.screenshot({ path: filepath, fullPage: true });
      await page.close();

      results[vp.name] = `/screenshots/${filename}`;
    }

    console.log(`📸  Screenshots saved for run ${runId}`);
    res.json({ success: true, ...results });
  } catch (err) {
    console.error('[Screenshot Error]', err);
    res.status(500).json({ error: err.message });
  } finally {
    if (browser) await browser.close();
  }
});

// ─── START ───────────────────────────────────────────────────────────────────

app.listen(PORT, () => {
  console.log(`\n✅  Email QA UI → http://localhost:${PORT}\n`);
  const p = defaultCsvPath();
  if (fs.existsSync(p)) {
    const ref = loadReference(fs.readFileSync(p, 'utf-8'));
    console.log(`📋  Default CSV loaded: ${Object.keys(ref).join(', ')}`);
  } else {
    console.log(`⚠️   No default CSV found at ${p}`);
    console.log(`    Upload a CSV in the UI or add one at that path.`);
  }
  console.log();
});
