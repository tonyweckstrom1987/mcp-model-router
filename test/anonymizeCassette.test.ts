import { describe, it, expect } from "vitest";
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { requestKey } from "llm-cassette";
// @ts-expect-error -- plain .mjs script without type declarations
import { anonymizeCassette, AnonymizeError } from "../scripts/anonymize-cassette.mjs";

const SCRIPT = join(__dirname, "..", "scripts", "anonymize-cassette.mjs");

function cassette(url: string, responseBody = '{"choices":[{"message":{"content":"Mars"}}]}') {
  const body = JSON.stringify({ model: "deepseek-flash", messages: [{ role: "user", content: "Hei" }] });
  return {
    version: 1,
    entries: [
      {
        key: "vanha",
        request: { method: "POST", url, body },
        response: { status: 200, statusText: "OK", contentType: "application/json", body: responseBody },
      },
    ],
  };
}

function refusal(data: unknown): string {
  try {
    anonymizeCassette(data);
  } catch (err) {
    expect(err).toBeInstanceOf(AnonymizeError);
    return (err as Error).message;
  }
  throw new Error("odotettiin kieltäytymistä");
}

describe("anonymizeCassette", () => {
  it("vaihtaa palvelinosan paikkamerkkiin ja laskee avaimen uudelleen", () => {
    const data = cassette("http://litellm.sisainen:4000/v1/chat/completions");
    const { text, models, count } = anonymizeCassette(data, "https://litellm.example/v1/");
    const out = JSON.parse(text);
    const req = out.entries[0].request;
    expect(req.url).toBe("https://litellm.example/v1/chat/completions");
    expect(out.entries[0].key).toBe(requestKey(req.method, req.url, req.body));
    expect(text).not.toContain("litellm.sisainen");
    expect(models).toEqual(["deepseek-flash"]);
    expect(count).toBe(1);
  });

  it("repon oma kasetti pysyy tavu tavulta samana (idempotentti)", () => {
    const raw = readFileSync(join(__dirname, "cassettes", "fi.json"), "utf8");
    expect(anonymizeCassette(JSON.parse(raw)).text).toBe(raw);
  });

  it.each([
    ["tailnet 100.64/10", "yhteys 100.101.102.103 katkesi"],
    ["10/8", "palvelin 10.20.30.40:4000 ei vastaa"],
    ["192.168/16", "osoite 192.168.1.5"],
    ["172.16/12", "osoite 172.20.3.4"],
    ["127/8", "http://127.0.0.1:4000"],
  ])("kieltäytyy, jos vastauksessa on yksityinen IPv4 (%s)", (_n, content) => {
    expect(refusal(cassette("https://litellm.example/v1/chat/completions", content))).toMatch(
      /yksityinen IPv4-osoite/,
    );
  });

  it.each([
    ["julkinen 172.32", "osoite 172.32.0.1"],
    ["100.5 ei ole tailnet-aluetta", "osoite 100.5.1.2"],
    ["versionumero", "versio 1.10.0.1.2 julkaistu"],
  ])("ei kieltäydy turhaan (%s)", (_n, content) => {
    expect(() => anonymizeCassette(cassette("https://litellm.example/v1/chat/completions", content))).not.toThrow();
  });

  it("kieltäytyy sk-avaimesta eikä tulosta sitä", () => {
    const secret = "sk-or-v1-abcdefghijklmnopqrstuvwxyz0123";
    const msg = refusal(cassette("https://litellm.example/v1/chat/completions", `virhe: ${secret}`));
    expect(msg).toMatch(/sk-alkuinen avain/);
    expect(msg).not.toContain(secret);
  });

  it("kieltäytyy, jos alkuperäinen palvelin jäi vastauksen runkoon", () => {
    const data = cassette(
      "http://litellm.sisainen:4000/v1/chat/completions",
      '{"error":"upstream http://litellm.sisainen:4000 aikakatkaisu"}',
    );
    expect(refusal(data)).toMatch(/alkuperainen palvelinosoite/);
  });

  it("säilyttää vanhat tarkistukset (ts.net, bearer)", () => {
    expect(refusal(cassette("https://kone.tail1234.ts.net/v1/chat/completions", "kone.tail1234.ts.net"))).toMatch(
      /ts\.net/,
    );
    expect(refusal(cassette("https://litellm.example/v1/chat/completions", "Authorization: Bearer x"))).toMatch(
      /bearer/,
    );
  });

  it("tuntematon muoto ja väärä osoite", () => {
    try {
      anonymizeCassette({ version: 2, entries: [] });
      throw new Error("ei heittänyt");
    } catch (err) {
      expect((err as { exitCode: number }).exitCode).toBe(2);
    }
    expect(refusal(cassette("https://litellm.example/v1/embeddings"))).toMatch(/Odottamaton osoite/);
  });
});

describe("anonymize-cassette CLI", () => {
  it("kirjoittaa anonymisoidun tiedoston ja palauttaa 0", () => {
    const dir = mkdtempSync(join(tmpdir(), "kasetti-"));
    const file = join(dir, "k.json");
    writeFileSync(file, JSON.stringify(cassette("http://litellm.sisainen:4000/v1/chat/completions")));
    const r = spawnSync(process.execPath, [SCRIPT, file], { encoding: "utf8" });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Kasetti anonymisoitu: 1 merkintaa");
    expect(readFileSync(file, "utf8")).toContain("https://litellm.example/v1/chat/completions");
  });

  it("kieltäytyessään ei muuta tiedostoa ja palauttaa 1", () => {
    const dir = mkdtempSync(join(tmpdir(), "kasetti-"));
    const file = join(dir, "k.json");
    const original = JSON.stringify(cassette("http://10.20.30.40:4000/v1/chat/completions", "10.20.30.40"));
    writeFileSync(file, original);
    const r = spawnSync(process.execPath, [SCRIPT, file], { encoding: "utf8" });
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/Tiedostoa ei kirjoitettu/);
    expect(readFileSync(file, "utf8")).toBe(original);
  });

  it("ilman argumenttia palauttaa 2", () => {
    const r = spawnSync(process.execPath, [SCRIPT], { encoding: "utf8" });
    expect(r.status).toBe(2);
  });
});
