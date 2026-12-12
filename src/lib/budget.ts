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

/** Karkea, varovainen arvio syötteen tokeneista (ylimitoitus on turvallista: varaus korjataan kutsun jälkeen). */
export function estimateInputTokens(messages: Array<{ content: string }>): number {
  return messages.reduce((sum, m) => sum + Math.ceil(m.content.length / 3) + 4, 0);
}
