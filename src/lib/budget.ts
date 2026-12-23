import { Db } from "./db.js";
import { DAILY_TOKEN_BUDGET, budgetDay } from "./limits.js";
import { varoita } from "./safeLog.js";

export interface Reservation {
  /**
   * Korjaa varauksen toteutuneeseen käyttöön. Jos käyttöä ei tiedetä
   * (usage puuttuu) tai korjauksen kirjaus epäonnistuu, varaus jää voimaan
   * (fail closed). Ei koskaan heitä.
   */
  settle(actualTokens: number | undefined): void;
}

export interface TokenBudget {
  /** Varaa tokeneita ENNEN kutsua. Heittää LimitExceededErrorin, jos päiväraja ylittyisi. */
  reserve(tokens: number): Reservation;
}

export function createTokenBudget(db: Db): TokenBudget {
  return {
    reserve(tokens: number): Reservation {
      const day = budgetDay(new Date());
      db.reserveTokens(day, tokens, DAILY_TOKEN_BUDGET);
      return {
        settle(actual) {
          if (actual === undefined || !Number.isFinite(actual) || actual < 0) return;
          // Korjaus tehdään vasta, kun maksullinen kutsu on jo onnistunut. Sen virhe (SQLITE_BUSY,
          // vain luku -kanta) ei saa kaataa kutsua: muuten reititin tulkitsisi sen päämallin
          // virheeksi ja kutsuisi varamallia turhaan. Varaus jää voimaan (fail closed).
          try {
            db.adjustReservedTokens(day, Math.ceil(actual) - tokens);
          } catch (err) {
            varoita("budget settle", err);
          }
        },
      };
    },
  };
}

let processBudgetDb: Db | undefined;

/**
 * Palauttaa budjetin annetulle tietokannalle. Jos kantaa ei ole annettu,
 * käytetään prosessin sisäistä muistikantaa - raja on silti voimassa eikä
 * sitä voi ohittaa jättämällä db pois.
 */
export function budgetFor(db?: Db): TokenBudget {
  if (db) return createTokenBudget(db);
  processBudgetDb ??= new Db(":memory:");
  return createTokenBudget(processBudgetDb);
}

/**
 * Arvio yhden tekstin tokeneista. ASCII-merkit: 3 merkkiä per token (englanti ja
 * koodi). Muut merkit: yksi token per UTF-8-tavu, koska tavutason BPE (GPT, Llama,
 * DeepSeek, Qwen) tuottaa enintään yhden tokenin tavua kohden. Pelkkä
 * merkkimäärä / 3 aliarvioi CJK-tekstin ja emojit 3–6-kertaisesti, jolloin
 * päiväraja ei pysäytä kutsua ennen kuin se on jo ylitetty.
 */
function estimateTextTokens(text: string): number {
  let ascii = 0;
  let otherBytes = 0;
  for (const ch of text) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x80) ascii += 1;
    else if (cp < 0x800) otherBytes += 2;
    else if (cp < 0x10000) otherBytes += 3; // myös yksinäinen surrogaatti (koodataan U+FFFD:ksi, 3 tavua)
    else otherBytes += 4;
  }
  return Math.ceil(ascii / 3) + otherBytes;
}

/** Varovainen arvio syötteen tokeneista (ylimitoitus on turvallista: varaus korjataan kutsun jälkeen). */
export function estimateInputTokens(messages: Array<{ content: string }>): number {
  return messages.reduce((sum, m) => sum + estimateTextTokens(m.content) + 4, 0);
}
