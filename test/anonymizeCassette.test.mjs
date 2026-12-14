// scripts/anonymize-cassette.mjs: osoitteen korvaus, avainten uudelleenlasku ja vuotosuoja.
// Skripti kopioidaan tilapaiseen hakemistoon, jossa llm-cassette on tynka (requestKey on sen oma asia),
// joten testi ei tarvitse node_modules-hakemistoa eika verkkoa. Aja: node --test test/anonymizeCassette.test.mjs
import { after, before, describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const alkuperainen = join(dirname(fileURLToPath(import.meta.url)), "..", "scripts", "anonymize-cassette.mjs");
const OLETUS = "https://litellm.example/v1";
const stubKey = (method, url, body) => `key:${method}:${url}:${body}`;

let juuri;
let skripti;

before(() => {
  juuri = mkdtempSync(join(tmpdir(), "anonymize-cassette-"));
  mkdirSync(join(juuri, "scripts"));
  skripti = join(juuri, "scripts", "anonymize-cassette.mjs");
  copyFileSync(alkuperainen, skripti);
  const lib = join(juuri, "node_modules", "llm-cassette");
  mkdirSync(lib, { recursive: true });
  writeFileSync(join(lib, "package.json"), JSON.stringify({ name: "llm-cassette", type: "module", exports: "./index.js" }));
  writeFileSync(join(lib, "index.js"), "export const requestKey = (m, u, b) => `key:${m}:${u}:${b}`;\n");
});

after(() => rmSync(juuri, { recursive: true, force: true }));

function merkinta(url, body, method = "POST") {
  return { key: "vanha", request: { method, url, headers: {}, body } };
}

function kirjoitaKasetti(nimi, data) {
  const polku = join(juuri, nimi);
  writeFileSync(polku, typeof data === "string" ? data : JSON.stringify(data));
  return polku;
}

function aja(...args) {
  const r = spawnSync(process.execPath, [skripti, ...args], { cwd: juuri, encoding: "utf8", timeout: 20_000 });
  return { koodi: r.status, ulos: r.stdout, virhe: r.stderr };
}

describe("scripts/anonymize-cassette.mjs", () => {
  it("korvaa palvelinosan oletuspaikkamerkilla ja laskee avaimet uudelleen", () => {
    const body = JSON.stringify({ model: "deepseek-flash", messages: [] });
    const vanhaUrl = "https://litellm-host.tail" + "1234.ts" + ".net/v1/chat/completions";
    const polku = kirjoitaKasetti("a.json", { version: 1, entries: [merkinta(vanhaUrl, body)] });

    const r = aja(polku);

    assert.equal(r.koodi, 0, r.virhe);
    const data = JSON.parse(readFileSync(polku, "utf8"));
    assert.equal(data.entries[0].request.url, OLETUS + "/chat/completions");
    assert.equal(data.entries[0].key, stubKey("POST", OLETUS + "/chat/completions", body));
    assert.match(r.ulos, /Kasetti anonymisoitu: 1 merkintaa, osoite https:\/\/litellm\.example\/v1/);
    assert.match(r.ulos, /Mallit: deepseek-flash\n/);
  });

  it("kirjoittaa muotoillun JSON:n rivinvaihtoon paattyen ja sailyttaa muut kentat", () => {
    const polku = kirjoitaKasetti("b.json", {
      version: 1,
      entries: [{ ...merkinta("http://x/chat/completions", "{}"), response: { status: 200 } }],
    });
    assert.equal(aja(polku).koodi, 0);
    const teksti = readFileSync(polku, "utf8");
    assert.ok(teksti.endsWith("}\n"));
    assert.ok(teksti.includes('\n  "version": 1'));
    assert.deepEqual(JSON.parse(teksti).entries[0].response, { status: 200 });
  });

  it("kayttaa annettua paikkamerkkia ja poistaa sen loppukauttaviivat", () => {
    const polku = kirjoitaKasetti("c.json", { version: 1, entries: [merkinta("https://a/b/chat/completions", "{}")] });
    const r = aja(polku, "https://proxy.example/api///");
    assert.equal(r.koodi, 0, r.virhe);
    assert.equal(JSON.parse(readFileSync(polku, "utf8")).entries[0].request.url, "https://proxy.example/api/chat/completions");
    assert.match(r.ulos, /osoite https:\/\/proxy\.example\/api\/\/\/\n/);
  });

  it("listaa jokaisen mallin kerran ja sietaa rungon, joka ei ole JSON tai puuttuu", () => {
    const polku = kirjoitaKasetti("d.json", {
      version: 1,
      entries: [
        merkinta("http://x/chat/completions", JSON.stringify({ model: "a" })),
        merkinta("http://x/chat/completions", JSON.stringify({ model: "b" })),
        merkinta("http://x/chat/completions", JSON.stringify({ model: "a" })),
        merkinta("http://x/chat/completions", "ei json"),
        merkinta("http://x/chat/completions", JSON.stringify({ model: 5 })),
        merkinta("http://x/chat/completions", undefined),
      ],
    });
    const r = aja(polku);
    assert.equal(r.koodi, 0, r.virhe);
    assert.match(r.ulos, /6 merkintaa/);
    assert.match(r.ulos, /Mallit: a,b\n/);
  });

  it("tyhja kasetti kay lapi ilman malleja", () => {
    const polku = kirjoitaKasetti("e.json", { version: 1, entries: [] });
    const r = aja(polku);
    assert.equal(r.koodi, 0, r.virhe);
    assert.match(r.ulos, /0 merkintaa/);
    assert.match(r.ulos, /Mallit: \n/);
  });

  it("ilman tiedostoargumenttia tulostaa kayton ja palauttaa 2", () => {
    const r = aja();
    assert.equal(r.koodi, 2);
    assert.match(r.virhe, /Kaytto: node scripts\/anonymize-cassette\.mjs/);
  });

  it("hylkaa tuntemattoman kasettimuodon koskematta tiedostoon", () => {
    for (const [nimi, data] of [["v2.json", { version: 2, entries: [] }], ["ei-lista.json", { version: 1, entries: {} }]]) {
      const polku = kirjoitaKasetti(nimi, data);
      const ennen = readFileSync(polku, "utf8");
      const r = aja(polku);
      assert.equal(r.koodi, 2, nimi);
      assert.match(r.virhe, /Tuntematon kasettimuoto/);
      assert.equal(readFileSync(polku, "utf8"), ennen);
    }
  });

  it("keskeytyy koodilla 1, jos osoite ei pääty /chat/completions, eika kirjoita tiedostoa", () => {
    const polku = kirjoitaKasetti("f.json", {
      version: 1,
      entries: [merkinta("http://x/chat/completions", "{}"), merkinta("http://x/v1/embeddings", "{}")],
    });
    const ennen = readFileSync(polku, "utf8");
    const r = aja(polku);
    assert.equal(r.koodi, 1);
    assert.match(r.virhe, /Odottamaton osoite .*: http:\/\/x\/v1\/embeddings/);
    assert.equal(readFileSync(polku, "utf8"), ennen);
  });

  it("estaa kirjoituksen, jos tulos sisaltaa epailyttavan merkkijonon", () => {
    const epailyttavat = ["x.ts" + ".net", "tail" + "scale", "Bear" + "er abc", "api" + "_key", "API-" + "KEY"];
    for (const [i, osa] of epailyttavat.entries()) {
      const polku = kirjoitaKasetti(`vuoto${i}.json`, {
        version: 1,
        entries: [merkinta("http://x/chat/completions", JSON.stringify({ model: "m", viesti: osa }))],
      });
      const ennen = readFileSync(polku, "utf8");
      const r = aja(polku);
      assert.equal(r.koodi, 1, osa);
      assert.match(r.virhe, /VAROITUS: kasetti sisaltaa epailyttavan merkkijonon/);
      assert.equal(readFileSync(polku, "utf8"), ennen, osa);
    }
  });

  it("vuotosuoja koskee vain tulosta: alkuperainen palvelinosa ei laukaise sita, kun se korvataan", () => {
    const polku = kirjoitaKasetti("g.json", {
      version: 1,
      entries: [merkinta("https://koti.tail" + "9.ts" + ".net/chat/completions", JSON.stringify({ model: "m" }))],
    });
    const r = aja(polku);
    assert.equal(r.koodi, 0, r.virhe);
    assert.ok(!/ts\.net/.test(readFileSync(polku, "utf8")));
  });

  it("on idempotentti: toinen ajo ei muuta jo anonymisoitua kasettia", () => {
    const polku = kirjoitaKasetti("h.json", {
      version: 1,
      entries: [merkinta("https://koti.example/v1/chat/completions", JSON.stringify({ model: "m" }))],
    });
    assert.equal(aja(polku).koodi, 0);
    const ensin = readFileSync(polku, "utf8");
    assert.equal(aja(polku).koodi, 0);
    assert.equal(readFileSync(polku, "utf8"), ensin);
  });
});
