// Korvaa kasetin pyynto-osoitteiden palvelinosan paikkamerkilla ja laskee avaimet uudelleen,
// jotta julkiseen repoon ei joudu oikeaa LiteLLM-osoitetta (esim. tailnetin nimea).
// Kaytto: node scripts/anonymize-cassette.mjs <kasetti.json> [paikkamerkki-base-url]
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { requestKey } from "llm-cassette";

export const DEFAULT_PLACEHOLDER = "https://litellm.example/v1";

// Epailyttavat merkkijonot: nimi kertoo syyn, itse osumaa ei tulosteta (se voi olla salaisuus).
const SUSPICIOUS = [
  ["ts.net / tailscale", /ts\.net|tailscale/i],
  ["bearer / api key", /bearer|api[_-]?key/i],
  ["sk-alkuinen avain", /\bsk-[A-Za-z0-9_-]{16,}/],
  [
    "yksityinen IPv4-osoite",
    // 10/8, 172.16/12, 192.168/16, 100.64/10 (tailnet/CGNAT), 127/8, 169.254/16
    /(?<![\d.])(?:10\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])|192\.168|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])|127\.\d{1,3}|169\.254)\.\d{1,3}\.\d{1,3}(?![\d.]*\d)/,
  ],
];

export class AnonymizeError extends Error {
  constructor(message, exitCode = 1) {
    super(message);
    this.exitCode = exitCode;
  }
}

/**
 * Anonymisoi kasetin muistissa. Palauttaa { text, models, count } tai heittaa AnonymizeErrorin.
 * Ei kirjoita mitaan: kutsuja paattaa, tallennetaanko teksti.
 */
export function anonymizeCassette(data, placeholder = DEFAULT_PLACEHOLDER) {
  if (!data || data.version !== 1 || !Array.isArray(data.entries)) {
    throw new AnonymizeError("Tuntematon kasettimuoto", 2);
  }
  const base = placeholder.replace(/\/+$/, "");
  const placeholderHost = new URL(base).host;
  const originalHosts = new Set();
  const models = new Set();
  for (const e of data.entries) {
    const m = /^.*?(\/chat\/completions)$/.exec(e.request.url);
    if (!m) {
      throw new AnonymizeError(`Odottamaton osoite (ei paattyy /chat/completions): ${e.request.url}`);
    }
    try {
      const host = new URL(e.request.url).host;
      if (host && host !== placeholderHost) originalHosts.add(host);
    } catch {
      /* ei kelvollinen URL: palvelinosaa ei voi vuotaa muualle tunnistettavana */
    }
    e.request.url = base + m[1];
    e.key = requestKey(e.request.method, e.request.url, e.request.body);
    try {
      const model = JSON.parse(e.request.body ?? "{}").model;
      if (typeof model === "string") models.add(model);
    } catch {
      /* ei JSON-runkoa */
    }
  }

  const text = JSON.stringify(data, null, 2) + "\n";
  const reasons = SUSPICIOUS.filter(([, re]) => re.test(text)).map(([name]) => name);
  // Alkuperainen palvelin voi jaada vastausten runkoon (esim. LiteLLM:n virheviestiin).
  const lower = text.toLowerCase();
  for (const host of originalHosts) {
    if (lower.includes(host.toLowerCase())) reasons.push("alkuperainen palvelinosoite jai tekstiin");
  }
  if (reasons.length > 0) {
    throw new AnonymizeError(
      `VAROITUS: kasetti sisaltaa epailyttavan merkkijonon (${[...new Set(reasons)].join("; ")}). Tiedostoa ei kirjoitettu.`,
    );
  }
  return { text, models: [...models], count: data.entries.length };
}

function main(argv) {
  const [file, placeholder = DEFAULT_PLACEHOLDER] = argv;
  if (!file) {
    console.error("Kaytto: node scripts/anonymize-cassette.mjs <kasetti.json> [base-url]");
    return 2;
  }
  try {
    const data = JSON.parse(readFileSync(file, "utf8"));
    const { text, models, count } = anonymizeCassette(data, placeholder);
    writeFileSync(file, text, "utf8");
    console.log(`Kasetti anonymisoitu: ${count} merkintaa, osoite ${placeholder}`);
    console.log(`Mallit: ${models.join(",")}`);
    return 0;
  } catch (err) {
    if (err instanceof AnonymizeError) {
      console.error(err.message);
      return err.exitCode;
    }
    throw err;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main(process.argv.slice(2));
}
