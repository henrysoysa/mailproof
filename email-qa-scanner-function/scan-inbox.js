#!/usr/bin/env node

/**
 * Email QA Scanner
 * ────────────────
 * Connects to Gmail via IMAP, scans for Braze test emails,
 * extracts translated content, evaluates accuracy against a
 * reference CSV, and checks all links are functional.
 *
 * Usage:
 *   cp .env.example .env   # fill in your credentials
 *   npm install
 *   npm run scan
 */

import "dotenv/config";
import { ImapFlow } from "imapflow";
import { simpleParser } from "mailparser";
import * as cheerio from "cheerio";
import { parse } from "csv-parse/sync";
import stringSimilarity from "string-similarity";
import chalk from "chalk";
import fs from "fs";
import path from "path";

// ─── CONFIG ─────────────────────────────────────────────────────────────────

const CONFIG = {
  gmail: {
    user: process.env.GMAIL_USER || "henry.soysa@gmail.com",
    appPassword: process.env.GMAIL_APP_PASSWORD || "",
  },
  senderFilter: process.env.SENDER_FILTER || "",
  scanWindowHours: parseInt(process.env.SCAN_WINDOW_HOURS || "24", 10),
  maxEmails: parseInt(process.env.MAX_EMAILS || "20", 10),
  referenceCsv: process.env.REFERENCE_CSV || "./expected-translations.csv",
  similarityThreshold: parseFloat(process.env.SIMILARITY_THRESHOLD || "0.85"),
  linkCheckTimeout: parseInt(process.env.LINK_CHECK_TIMEOUT || "5000", 10),
  dryRun: process.env.DRY_RUN === "true",
  skipContentEval: process.env.SKIP_CONTENT_EVAL === "true",
};

// ─── LANGUAGE DETECTION (simple heuristic) ──────────────────────────────────

// Maps base language → keyword markers for detection.
// Locale variants (fr_CA, es_US, en_CA, en_US) resolve to base language first,
// then we try to match a specific locale via the reference CSV.
const LANG_MARKERS = {
  es: ["viaje", "partidos", "reserva", "enfócate", "juego", "llevamos", "aeropuerto", "ciudad", "fútbol", "torneo", "mundial"],
  fr: ["trajet", "matchs", "réserve", "profitez", "rencontre", "aéroport", "ville", "coup", "d'envoi", "football", "compétition"],
  it: ["scopri", "acquista", "offerta", "spedizione", "gratuita", "iscritto", "ultime", "ordini", "viaggio", "partita"],
  pt: ["descubra", "comprar", "oferta", "envio", "gratuito", "inscrito", "últimas", "encomendas", "viagem", "jogo"],
  en: ["ride", "matches", "book", "focus", "game", "journey", "airport", "city", "tournament", "soccer", "ready"],
};

function detectLanguage(text, subject, referenceLocales) {
  const lower = text.toLowerCase();
  const scores = {};

  // Step 1: detect base language from markers
  for (const [lang, markers] of Object.entries(LANG_MARKERS)) {
    scores[lang] = markers.filter((m) => lower.includes(m)).length / markers.length;
  }

  const sorted = Object.entries(scores).sort((a, b) => b[1] - a[1]);
  const baseLang = sorted[0][0];
  const baseConfidence = sorted[0][1];

  // Step 2: try to resolve to a specific locale by matching subject against reference
  // e.g., if baseLang is "fr", check fr_CA subject_line in reference
  let bestLocale = baseLang;
  let bestLocaleSim = 0;

  if (referenceLocales && subject) {
    for (const locale of referenceLocales) {
      // Only check locales that match the detected base language
      if (!locale.startsWith(baseLang)) continue;

      const refSubject = locale; // we'll check all matching locales
      // The caller will pass in the reference object so we can check subject_line
    }

    // Simpler approach: check which locale's subject_line best matches this email's subject
    for (const locale of referenceLocales) {
      if (!locale.startsWith(baseLang) && !locale.startsWith(baseLang + "_")) continue;
      bestLocale = locale; // if only one locale for this language, use it
      bestLocaleSim = baseConfidence;
    }
  }

  return {
    baseLang,
    detected: bestLocale,
    confidence: baseConfidence,
    scores,
  };
}

// Resolves a detected base language to the best matching locale in the reference
function resolveLocale(baseLang, subject, reference) {
  const matchingLocales = Object.keys(reference).filter(
    (loc) => loc === baseLang || loc.startsWith(baseLang + "_")
  );

  if (matchingLocales.length === 0) return baseLang;
  if (matchingLocales.length === 1) return matchingLocales[0];

  // Multiple locales for this base language — match by subject_line similarity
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

// ─── REFERENCE CSV LOADER ───────────────────────────────────────────────────

function loadReference(csvPath) {
  const resolved = path.resolve(csvPath);
  if (!fs.existsSync(resolved)) {
    console.error(chalk.red(`Reference CSV not found: ${resolved}`));
    process.exit(1);
  }

  const raw = fs.readFileSync(resolved, "utf-8");
  const records = parse(raw, { columns: true, skip_empty_lines: true, trim: true });

  // Group by language: { es: { subject_line: "...", ... }, fr: { ... } }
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

// ─── HTML CONTENT EXTRACTOR ─────────────────────────────────────────────────

function extractContentFromHtml(html) {
  const $ = cheerio.load(html);

  // Remove tracking pixels, style tags, script tags
  $("img[width='1'][height='1']").remove();
  $("style, script, head").remove();

  // Extract structured content — keys match the FlixBus/Braze campaign format
  const content = {
    h1_text: "",
    heroimg_alt: "",
    heroimg_src: "",
    cta_primary_label: "",
    paragraph_text1: "",
    // Legacy keys for fallback
    headline: "",
    body_copy: "",
    cta_text: "",
    footer_text: "",
    all_text: "",
    all_links: [],
  };

  // ── Marker-based extraction (if markers exist) ──
  // Look for <!-- content:key --> markers
  const markerRegex = /<!--\s*content:(\w+)\s*-->([\s\S]*?)<!--\s*\/content:\1\s*-->/g;
  let match;
  let hasMarkers = false;
  while ((match = markerRegex.exec(html)) !== null) {
    hasMarkers = true;
    const key = match[1];
    const value = cheerio.load(match[2]).text().trim();
    content[key] = value;
  }

  // ── Structural extraction (fallback) ──
  if (!hasMarkers) {
    // H1 text: primary headline
    const headlines = [];
    $("h1, h2, [style*='font-size']").each((_, el) => {
      const text = $(el).text().trim();
      const style = $(el).attr("style") || "";
      const fontSize = parseInt(style.match(/font-size:\s*(\d+)/)?.[1] || "0");
      if (text && (el.tagName === "h1" || el.tagName === "h2" || fontSize >= 20)) {
        headlines.push(text);
      }
    });
    content.h1_text = headlines[0] || "";
    content.headline = content.h1_text; // legacy alias

    // Hero image: look for the main/largest image (often a gif or hero)
    $("img").each((_, el) => {
      const src = $(el).attr("src") || "";
      const alt = $(el).attr("alt") || "";
      const width = parseInt($(el).attr("width") || "0");
      // Hero images are usually wide (>300px) or the first significant image
      if ((width > 300 || src.includes("gif") || src.includes("hero")) && !content.heroimg_src) {
        content.heroimg_src = src;
        content.heroimg_alt = alt;
      }
    });

    // CTA: collect ALL button-styled links, use the first as primary
    const allCtas = [];
    $("a").each((_, el) => {
      const style = $(el).attr("style") || "";
      const text = $(el).text().trim();
      const href = $(el).attr("href") || "";
      const isButton =
        style.includes("background-color") ||
        style.includes("border-radius") ||
        $(el).hasClass("button") ||
        $(el).hasClass("btn") ||
        $(el).closest("[class*='button'], [class*='btn'], [class*='cta']").length > 0;
      if (isButton && text && text.length < 40) {
        allCtas.push({ text, href, position: allCtas.length });
      }
    });

    // Primary CTA = first button in the email (closest to hero/headline)
    if (allCtas.length > 0) {
      content.cta_primary_label = allCtas[0].text;
      content.cta_text = allCtas[0].text; // legacy alias
    }
    // Store all CTAs for visibility in the report
    content.all_ctas = allCtas;

    // Paragraph text: the main body copy (longest substantial text block)
    const textBlocks = [];
    $("td, div, p").each((_, el) => {
      const text = $(el)
        .clone()
        .children("table, div, td")
        .remove()
        .end()
        .text()
        .trim();
      if (text.length > 40) {
        textBlocks.push(text);
      }
    });
    textBlocks.sort((a, b) => b.length - a.length);
    content.paragraph_text1 = textBlocks[0] || "";
    content.body_copy = content.paragraph_text1; // legacy alias

    // Footer
    const allTds = $("td, div, p").toArray();
    for (let i = allTds.length - 1; i >= Math.max(0, allTds.length - 5); i--) {
      const text = $(allTds[i]).text().trim();
      if (text.length > 20 && text.length < 200) {
        content.footer_text = text;
        break;
      }
    }
  }

  // ── Extract all text (for language detection) ──
  content.all_text = $("body").text().replace(/\s+/g, " ").trim();

  // ── Extract all links ──
  $("a[href]").each((_, el) => {
    const href = $(el).attr("href");
    const text = $(el).text().trim();
    if (href && !href.startsWith("mailto:") && !href.startsWith("#")) {
      content.all_links.push({ href, text });
    }
  });

  return content;
}

// ─── LINK CHECKER ───────────────────────────────────────────────────────────

async function checkLinks(links, timeout) {
  const results = [];

  // Deduplicate by URL but preserve link text for reporting
  const urlMap = new Map();
  for (const l of links) {
    if (!urlMap.has(l.href)) {
      urlMap.set(l.href, l.text || "");
    }
  }

  console.log(chalk.dim(`  Checking ${urlMap.size} unique links...`));

  for (const [url, linkText] of urlMap) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeout);

      const response = await fetch(url, {
        method: "HEAD",
        signal: controller.signal,
        redirect: "follow",
        headers: { "User-Agent": "EmailQA-LinkChecker/1.0" },
      });

      clearTimeout(timer);

      results.push({
        url,
        linkText,
        status: response.status,
        ok: response.status >= 200 && response.status < 400,
        redirected: response.redirected,
        finalUrl: response.url,
      });
    } catch (err) {
      // Retry with GET if HEAD fails (some servers block HEAD)
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), timeout);

        const response = await fetch(url, {
          method: "GET",
          signal: controller.signal,
          redirect: "follow",
          headers: { "User-Agent": "EmailQA-LinkChecker/1.0" },
        });

        clearTimeout(timer);

        results.push({
          url,
          status: response.status,
          ok: response.status >= 200 && response.status < 400,
          redirected: response.redirected,
          finalUrl: response.url,
          note: "HEAD failed, fell back to GET",
        });
      } catch (retryErr) {
        results.push({
          url,
          linkText,
          status: 0,
          ok: false,
          error: retryErr.name === "AbortError" ? "Timeout" : retryErr.message,
        });
      }
    }
  }

  return results;
}

// ─── CONTENT EVALUATOR ──────────────────────────────────────────────────────

// Keys that only exist in push notifications, not in email HTML
const PUSH_ONLY_KEYS = ["push_title", "push_text"];

// Keys that are very hard to reliably extract from email HTML
const SOFT_MATCH_KEYS = ["preheader", "heroimg_alt"];

function evaluateContent(extracted, reference, lang, threshold) {
  const results = [];
  const refForLang = reference[lang];

  if (!refForLang) {
    return [
      {
        key: "*",
        status: "skip",
        reason: `No reference data for language: ${lang}`,
        similarity: 0,
      },
    ];
  }

  for (const [key, expectedText] of Object.entries(refForLang)) {
    // Skip push-only keys when evaluating email content
    if (PUSH_ONLY_KEYS.includes(key)) {
      results.push({
        key,
        status: "skip",
        reason: "Push notification field — not present in email",
        similarity: 0,
      });
      continue;
    }
    const extractedText = extracted[key] || "";

    if (!extractedText) {
      const isSoft = SOFT_MATCH_KEYS.includes(key);
      results.push({
        key,
        status: isSoft ? "skip" : "missing",
        reason: isSoft ? "Hard to extract reliably from HTML — verify manually" : undefined,
        expected: expectedText.substring(0, 80),
        extracted: "",
        similarity: 0,
      });
      continue;
    }

    // Normalise whitespace for comparison
    const normExpected = expectedText.replace(/\s+/g, " ").trim().toLowerCase();
    const normExtracted = extractedText.replace(/\s+/g, " ").trim().toLowerCase();

    const similarity = stringSimilarity.compareTwoStrings(normExpected, normExtracted);

    results.push({
      key,
      status: similarity >= threshold ? "pass" : "fail",
      expected: expectedText.substring(0, 80),
      extracted: extractedText.substring(0, 80),
      similarity: Math.round(similarity * 1000) / 1000,
    });
  }

  return results;
}

// ─── REPORT PRINTER ─────────────────────────────────────────────────────────

function printReport(report) {
  console.log("\n" + chalk.bold.underline("═══ EMAIL QA REPORT ═══") + "\n");

  for (const email of report) {
    const langInfo = email.language;
    const langTag = langInfo.detected.toUpperCase();
    const confPct = Math.round(langInfo.confidence * 100);

    console.log(
      chalk.bold.cyan(`┌─── Email: `) +
        chalk.white(email.subject) +
        chalk.dim(` (${email.date})`)
    );
    console.log(
      chalk.cyan(`│ `) +
        `From: ${chalk.yellow(email.from)} → Language: ${chalk.bold(langTag)} (${confPct}% confidence)`
    );

    // Content evaluation
    if (email.contentEval.length > 0) {
      console.log(chalk.cyan(`│`));
      console.log(chalk.cyan(`│ `) + chalk.bold("Content Accuracy:"));

      for (const result of email.contentEval) {
        const icon =
          result.status === "pass"
            ? chalk.green("✓")
            : result.status === "missing"
            ? chalk.yellow("?")
            : result.status === "skip"
            ? chalk.dim("○")
            : chalk.red("✗");

        const simLabel =
          result.similarity > 0
            ? chalk.dim(` (${Math.round(result.similarity * 100)}%)`)
            : "";

        console.log(chalk.cyan(`│  `) + `${icon} ${chalk.bold(result.key)}${simLabel}`);

        if (result.status === "fail") {
          console.log(chalk.cyan(`│    `) + chalk.dim(`Expected: "${result.expected}"`));
          console.log(chalk.cyan(`│    `) + chalk.dim(`Got:      "${result.extracted}"`));
        }
        if (result.reason) {
          console.log(chalk.cyan(`│    `) + chalk.dim(result.reason));
        }
      }
    }

    // All CTAs detected
    if (email.allCtas && email.allCtas.length > 0) {
      console.log(chalk.cyan(`│`));
      console.log(chalk.cyan(`│ `) + chalk.bold(`CTAs Detected (${email.allCtas.length}):`));
      email.allCtas.forEach((cta, i) => {
        const marker = i === 0 ? chalk.green("★ PRIMARY") : chalk.dim(`  #${i + 1}`);
        console.log(chalk.cyan(`│  `) + `${marker} "${chalk.white(cta.text)}"`);
      });
    }

    // Link check results
    if (email.linkResults.length > 0) {
      console.log(chalk.cyan(`│`));
      console.log(chalk.cyan(`│ `) + chalk.bold(`Links (${email.linkResults.length}):`));

      for (const link of email.linkResults) {
        const icon = link.ok ? chalk.green("✓") : chalk.red("✗");
        const statusLabel = link.ok
          ? chalk.green(link.status)
          : link.error
          ? chalk.red(link.error)
          : chalk.red(link.status);

        // Show full URL for broken links, truncate for passing ones
        const urlDisplay = link.ok
          ? (link.url.length > 70 ? link.url.substring(0, 67) + "..." : link.url)
          : link.url;

        console.log(chalk.cyan(`│  `) + `${icon} [${statusLabel}] ${chalk.dim(urlDisplay)}`);

        // For broken links, show the link text so user can find it in the email
        if (!link.ok && link.linkText) {
          console.log(chalk.cyan(`│    `) + chalk.yellow(`Link text: "${link.linkText}"`));
        }
        if (!link.ok && link.finalUrl && link.finalUrl !== link.url) {
          console.log(chalk.cyan(`│    `) + chalk.dim(`Redirected to: ${link.finalUrl}`));
        }
        if (link.note) {
          console.log(chalk.cyan(`│    `) + chalk.dim(link.note));
        }
      }
    }

    // Summary
    const contentPassing = email.contentEval.filter((r) => r.status === "pass").length;
    const contentSkipped = email.contentEval.filter((r) => r.status === "skip").length;
    const contentTotal = email.contentEval.length - contentSkipped;
    const linksPassing = email.linkResults.filter((r) => r.ok).length;
    const linksTotal = email.linkResults.length;

    const overallPass = contentPassing === contentTotal && linksPassing === linksTotal;

    console.log(chalk.cyan(`│`));
    console.log(
      chalk.cyan(`│ `) +
        chalk.bold("Result: ") +
        (overallPass ? chalk.bold.green("PASS ✓") : chalk.bold.red("NEEDS ATTENTION ✗")) +
        chalk.dim(
          ` — Content: ${contentPassing}/${contentTotal}, Links: ${linksPassing}/${linksTotal}`
        )
    );
    console.log(chalk.cyan(`└${"─".repeat(60)}`));
    console.log();
  }

  // Overall summary
  const totalEmails = report.length;
  const passingEmails = report.filter((e) => {
    const cp = e.contentEval.filter((r) => r.status === "pass").length;
    const ct = e.contentEval.filter((r) => r.status !== "skip").length;
    const lp = e.linkResults.filter((r) => r.ok).length;
    const lt = e.linkResults.length;
    return cp === ct && lp === lt;
  }).length;

  console.log(chalk.bold("═══ SUMMARY ═══"));
  console.log(
    `Emails scanned: ${totalEmails} | ` +
      chalk.green(`Passing: ${passingEmails}`) +
      ` | ` +
      chalk.red(`Needs attention: ${totalEmails - passingEmails}`)
  );
  console.log();
}

// ─── SAVE JSON REPORT ───────────────────────────────────────────────────────

function saveReport(report) {
  const timestamp = new Date().toISOString().replace(/[:.]/g, "-").substring(0, 19);
  const filename = `qa-report-${timestamp}.json`;

  const jsonReport = {
    timestamp: new Date().toISOString(),
    config: {
      sender: CONFIG.senderFilter,
      scanWindowHours: CONFIG.scanWindowHours,
      similarityThreshold: CONFIG.similarityThreshold,
    },
    summary: {
      totalEmails: report.length,
      passing: report.filter((e) => {
        const cp = e.contentEval.filter((r) => r.status === "pass").length;
        const ct = e.contentEval.filter((r) => r.status !== "skip").length;
        const lp = e.linkResults.filter((r) => r.ok).length;
        return cp === ct && lp === e.linkResults.length;
      }).length,
    },
    emails: report,
  };

  fs.writeFileSync(filename, JSON.stringify(jsonReport, null, 2));
  console.log(chalk.dim(`Report saved to ${filename}`));
  return filename;
}

// ─── MAIN ───────────────────────────────────────────────────────────────────

async function main() {
  console.log(chalk.bold.cyan("\n🔍 Email QA Scanner\n"));

  // Validate config
  if (!CONFIG.gmail.appPassword && !CONFIG.dryRun) {
    console.error(chalk.red("Error: GMAIL_APP_PASSWORD is not set."));
    console.error(chalk.dim("Copy .env.example to .env and fill in your Gmail App Password."));
    console.error(
      chalk.dim(
        "Generate one at: https://myaccount.google.com/apppasswords"
      )
    );
    process.exit(1);
  }

  // Load reference translations
  console.log(chalk.dim("Loading reference translations..."));
  const reference = loadReference(CONFIG.referenceCsv);
  const refLangs = Object.keys(reference);
  console.log(
    chalk.dim(
      `  Loaded ${refLangs.length} languages: ${refLangs.join(", ")} ` +
        `(${Object.values(reference).reduce((a, l) => a + Object.keys(l).length, 0)} total keys)`
    )
  );

  // ── DRY RUN MODE ──
  if (CONFIG.dryRun) {
    console.log(chalk.yellow("\n⚠ DRY RUN MODE — using mock email data\n"));

    const mockReport = [
      {
        subject: "Un solo viaje, todos los partidos ⚽",
        from: "noreply@mail.flixbus.com",
        date: new Date().toISOString(),
        language: { baseLang: "es", detected: "es_US", confidence: 0.82, scores: {} },
        contentEval: evaluateContent(
          {
            subject_line: "Un solo viaje, todos los partidos ⚽",
            h1_text: "Un solo viaje, todos los partidos ⚽",
            heroimg_alt: "Gif de mapa de Norteamérica con un FlixBus recorriendo la ruta de costa a costa, con todas las sedes del mundial resaltadas",
            cta_primary_label: "Reserva ahora",
            paragraph_text1:
              "¿Estás listo para la fiesta más grande del fútbol? ⚽ Sigue cada partido: sáltate las filas del aeropuerto, evita el estrés de manejar y llega directo al centro de la ciudad. Tú enfócate en el juego, nosotros te llevamos por EE. UU., Canadá y México.",
          },
          reference,
          "es_US",
          CONFIG.similarityThreshold
        ),
        linkResults: [
          { url: "https://www.flixbus.com/book", status: 200, ok: true },
          { url: "https://cdn.braze.eu/appboy/communication/assets/image_assets/images/6968faf2c80a281106da9971/original.gif?1768487666", status: 200, ok: true },
        ],
      },
      {
        subject: "Un trajet, tous les matchs ⚽",
        from: "noreply@mail.flixbus.com",
        date: new Date().toISOString(),
        language: { baseLang: "fr", detected: "fr_CA", confidence: 0.78, scores: {} },
        contentEval: evaluateContent(
          {
            subject_line: "Un trajet, tous les matchs ⚽",
            h1_text: "Un trajet, tous les matchs ⚽",
            heroimg_alt: "Gif montrant une carte d'Amérique du Nord avec un FlixBus allant de la côte Ouest à la côte Est",
            cta_primary_label: "Je réserve",
            paragraph_text1:
              "Le coup d'envoi approche! Oubliez le stress de l'aéroport et de la route : assistez à chaque rencontre.",
          },
          reference,
          "fr_CA",
          CONFIG.similarityThreshold
        ),
        linkResults: [
          { url: "https://www.flixbus.com/book", status: 200, ok: true },
          { url: "https://www.flixbus.com/broken-tracking-link", status: 404, ok: false },
        ],
      },
      {
        subject: "One ride, all the matches ⚽",
        from: "noreply@mail.flixbus.com",
        date: new Date().toISOString(),
        language: { baseLang: "en", detected: "en_US", confidence: 0.91, scores: {} },
        contentEval: evaluateContent(
          {
            subject_line: "One ride, all the matches ⚽",
            h1_text: "One ride, all the matches ⚽",
            heroimg_alt: "Gif showing a map of North America with a FlixBus driving from West Coast to East Coast highlighting all the stops for the world cup",
            cta_primary_label: "Book now",
            paragraph_text1:
              "Are you ready for the games? Follow every match but skip airport security lines, avoid stressful drives, and arrive directly in the city center. You focus on the game, we'll handle the journey across the U.S., Canada, and Mexico.",
          },
          reference,
          "en_US",
          CONFIG.similarityThreshold
        ),
        linkResults: [
          { url: "https://www.flixbus.com/book", status: 200, ok: true },
          { url: "https://cdn.braze.eu/appboy/communication/assets/image_assets/images/6968faf2c80a281106da9971/original.gif?1768487666", status: 200, ok: true },
        ],
      },
    ];

    printReport(mockReport);
    saveReport(mockReport);
    return;
  }

  // ── CONNECT TO GMAIL ──
  console.log(chalk.dim(`Connecting to Gmail as ${CONFIG.gmail.user}...`));

  const client = new ImapFlow({
    host: "imap.gmail.com",
    port: 993,
    secure: true,
    auth: {
      user: CONFIG.gmail.user,
      pass: CONFIG.gmail.appPassword,
    },
    logger: false,
  });

  try {
    await client.connect();
    console.log(chalk.green("  Connected ✓"));

    // Open inbox
    const mailbox = await client.mailboxOpen("INBOX");
    console.log(chalk.dim(`  Inbox has ${mailbox.exists} messages`));

    // Build search criteria
    const sinceDate = new Date();
    sinceDate.setHours(sinceDate.getHours() - CONFIG.scanWindowHours);

    const searchCriteria = { since: sinceDate };

    // Add sender filter if configured
    if (CONFIG.senderFilter) {
      searchCriteria.from = CONFIG.senderFilter;
      console.log(chalk.dim(`  Filtering by sender: ${CONFIG.senderFilter}`));
    }

    console.log(
      chalk.dim(`  Scanning for emails since: ${sinceDate.toISOString()}`)
    );

    // Search for matching messages
    const messages = [];
    let count = 0;

    for await (const message of client.fetch(
      { ...searchCriteria },
      {
        source: true,
        envelope: true,
        uid: true,
      },
      { uid: true }
    )) {
      if (count >= CONFIG.maxEmails) break;
      messages.push(message);
      count++;
    }

    if (messages.length === 0) {
      // Fallback: search without sender filter to see if there are any emails
      console.log(chalk.yellow(`\n  No emails found matching criteria.`));

      if (CONFIG.senderFilter) {
        console.log(chalk.dim(`  Try adjusting SENDER_FILTER or SCAN_WINDOW_HOURS in .env`));

        // Show recent senders to help debug
        console.log(chalk.dim(`\n  Recent senders in inbox:`));
        let recentCount = 0;
        for await (const msg of client.fetch("1:10", { envelope: true }, { uid: false })) {
          if (recentCount >= 10) break;
          const from = msg.envelope?.from?.[0];
          if (from) {
            console.log(chalk.dim(`    - ${from.address} (${msg.envelope.subject?.substring(0, 50)})`));
          }
          recentCount++;
        }
      }

      await client.logout();
      return;
    }

    console.log(chalk.green(`  Found ${messages.length} matching email(s)\n`));

    // ── PROCESS EACH EMAIL ──
    const report = [];

    for (const message of messages) {
      const parsed = await simpleParser(message.source);
      const subject = parsed.subject || "(no subject)";
      const from = parsed.from?.value?.[0]?.address || "unknown";
      const date = parsed.date?.toISOString() || "unknown";
      const html = parsed.html || parsed.textAsHtml || "";

      console.log(
        chalk.bold(`Processing: `) + chalk.white(subject) + chalk.dim(` from ${from}`)
      );

      // Extract content from HTML
      const extracted = extractContentFromHtml(html);

      // Add subject line as extracted content
      extracted.subject_line = subject;

      // Detect base language then resolve to specific locale
      const langDetection = detectLanguage(extracted.all_text || subject);
      const locale = resolveLocale(langDetection.baseLang, subject, reference);
      const language = { ...langDetection, detected: locale };

      console.log(
        chalk.dim(
          `  Language: ${language.baseLang.toUpperCase()} → Locale: ${chalk.bold(locale.toUpperCase())} (${Math.round(language.confidence * 100)}%)`
        )
      );

      // Evaluate content against reference (skip if no reference or flag set)
      const refForLocale = reference[locale];
      const contentEval = (CONFIG.skipContentEval || !refForLocale)
        ? []
        : evaluateContent(extracted, reference, locale, CONFIG.similarityThreshold);

      // Check links
      const linkResults = await checkLinks(extracted.all_links, CONFIG.linkCheckTimeout);

      report.push({
        subject,
        from,
        date,
        language,
        contentEval,
        linkResults,
        rawHtml: html,
        allCtas: extracted.all_ctas || [],
        extractedContent: {
          h1_text: extracted.h1_text,
          cta_primary_label: extracted.cta_primary_label,
          paragraph_text1: extracted.paragraph_text1?.substring(0, 200),
          heroimg_alt: extracted.heroimg_alt?.substring(0, 100),
          footer_text: extracted.footer_text?.substring(0, 200),
        },
      });
    }

    // Print and save report
    printReport(report);
    saveReport(report);

    await client.logout();
    console.log(chalk.dim("Disconnected from Gmail."));
  } catch (err) {
    console.error(chalk.red(`\nError: ${err.message}`));

    if (err.message.includes("Invalid credentials")) {
      console.error(chalk.dim("Check your GMAIL_APP_PASSWORD in .env"));
      console.error(
        chalk.dim(
          "Make sure you're using an App Password, not your regular Gmail password."
        )
      );
    }

    if (err.authenticationFailed) {
      console.error(
        chalk.dim(
          "\nTo generate an App Password:\n" +
            "1. Go to https://myaccount.google.com/apppasswords\n" +
            "2. You must have 2-Step Verification enabled\n" +
            "3. Create a new App Password for 'Mail'\n" +
            "4. Copy the 16-character password into your .env file"
        )
      );
    }

    try {
      await client.logout();
    } catch (_) {}

    process.exit(1);
  }
}

main();
