import pathlib
import importlib.util
import unittest

_POLKU = pathlib.Path(__file__).resolve().parent.parent / "tools" / "automerge.py"
_spec = importlib.util.spec_from_file_location("automerge_saannot_under_test", _POLKU)
am = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(am)

SHA = "a" * 40
PR = {"draft": False, "head_repo": "o/r", "base_repo": "o/r", "labels": [], "author": "tonyweckstrom1987",
      "head_ref": "korjaus/x", "base_ref": "main", "head_sha": SHA}


def tied(nimi, patch="@@ -1 +1 @@\n-a\n+b"):
    return {"filename": nimi, "status": "modified", "changes": 2, "patch": patch}


class SalaisuusSaantoTesti(unittest.TestCase):
    def test_salaisuuden_avainsanat_ja_paatteet(self):
        for polku in ("secrets/x.txt", "a/secret.yml", "credentials.json", "a.key", "x/y.pem", "private_key.txt",
                      "docs/passwords.md", "my-token.json", "x/api_key"):
            self.assertEqual(am.rajattu("r", polku), "salaisuudet", polku)

    def test_env_vain_segmentin_alussa(self):
        for polku in (".env", "a/.env", "a/.env.production"):
            self.assertEqual(am.rajattu("r", polku), "salaisuudet", polku)
        for polku in ("env.py", "notes.env", "src/environment.py"):
            self.assertIsNone(am.rajattu("r", polku), polku)

    def test_paate_vaatii_pisteen_ja_loppuun_asti(self):
        for polku in ("keyboard.py", "pem.txt", "a.pem.txt", "a.keys"):
            self.assertIsNone(am.rajattu("r", polku), polku)

    def test_ssh_avaimet_nimen_mukaan(self):
        for polku in ("id_rsa", "ssh/id_ed25519", "ssh/id_rsa.pub"):
            self.assertEqual(am.rajattu("r", polku), "salaisuudet", polku)
        self.assertIsNone(am.rajattu("r", "ssh/id_ecdsa"))


class AnkkurointiTesti(unittest.TestCase):
    def test_action_ja_dist_vain_juuressa(self):
        for polku in ("action.yml", "action.yaml", "dist/index.js", "dist/a/b.js"):
            self.assertEqual(am.rajattu("r", polku), "julkaistu Action", polku)
        for polku in ("sub/action.yml", "src/dist/x.js", "action.yml.bak", "distribution/x.py"):
            self.assertIsNone(am.rajattu("r", polku), polku)

    def test_claudejono_varaus_vain_juuressa(self):
        self.assertEqual(am.rajattu("r", "claudejono/varaus.py"), "kulukatot (Tonyn varaus)")
        self.assertIsNone(am.rajattu("r", "x/claudejono/varaus.py"))
        self.assertIsNone(am.rajattu("r", "claudejono/varaus.pyc"))

    def test_yojono_vain_juuressa_ja_testin_nimi_tarkka(self):
        self.assertIsNone(am.rajattu("r", "yojono/test_uusi_2.py"))
        self.assertIsNone(am.rajattu("r", "x/yojono/ajuri.py"))
        self.assertEqual(am.rajattu("r", "yojono/test_Uusi.py"), "kulukatot (yojono)")
        self.assertEqual(am.rajattu("r", "yojono/test_.py"), "kulukatot (yojono)")
        self.assertEqual(am.rajattu("r", "yojono/__init__.py"), "kulukatot (yojono)")

    def test_rajat_ja_config_py_millä_tahansa_hakemistolla_mutta_vain_koko_nimi(self):
        for polku in ("rajat.py", "src/config.py", "a/b/rajat.py"):
            self.assertEqual(am.rajattu("r", polku), "kulukatot ja rajat", polku)
        for polku in ("myconfig.py", "config.pyc", "config.yaml", "rajat.txt"):
            self.assertIsNone(am.rajattu("r", polku), polku)

    def test_oikeuksien_tiedostot_sisakkaisina(self):
        for polku in ("pr_kutsu.py", "agentti/github_app.py", "a/claudejono-pr", "etc/sudoers.d/x", "sudoers"):
            self.assertEqual(am.rajattu("r", polku), "oikeudet", polku)
        for polku in ("pr_kutsu.pyc", "mysudoers", "claudejono-pr2", "pr_kutsu_apu.py"):
            self.assertIsNone(am.rajattu("r", polku), polku)

    def test_palomuuri_kirjainkoosta_riippumatta(self):
        for polku in ("UFW.rules", "docs/Firewall.md", "iptables-rules.v4", "a/NFTABLES.conf", "palomuuri.sh"):
            self.assertEqual(am.rajattu("r", polku), "palomuuri", polku)


class PolkuSaantoTesti(unittest.TestCase):
    def test_ylahakemisto_missa_tahansa_kohdassa(self):
        for polku in ("a/../b.py", "a/..", "../x", "a/b/../../c"):
            self.assertEqual(am.rajattu("r", polku), "polku", polku)

    def test_kaksi_pistetta_nimen_osana_ei_ole_ylahakemisto(self):
        for polku in ("a/..b.py", "a..b.py", "a/b..", "v1..2/x.py"):
            self.assertIsNone(am.rajattu("r", polku), polku)

    def test_ensimmainen_osuma_voittaa(self):
        self.assertEqual(am.rajattu("r", ".github/secret.yml"), "tyonkulut (.github)")
        self.assertEqual(am.rajattu("r", "agentti/config.py"), "kulukatot ja rajat")
        self.assertEqual(am.rajattu("kauppatiimi", "config.py"), "kulukatot ja rajat")


class KauppatiiminRahaTesti(unittest.TestCase):
    def test_paatteet_ja_tiedostot(self):
        for polku in ("a.timer", "a.sqlite", "a.sqlite3", "x/riskivahti.py", "y/asetukset.py", "data/x/y.csv",
                      "kirjanpito.py", "a.db", "a.service"):
            self.assertEqual(am.rajattu("kauppatiimi", polku), "oikea raha", polku)

    def test_ei_osu_lahelle_osuviin_nimiin(self):
        for polku in ("a.sqlite4", "a.dbx", "src/data/x.csv", "database.py", "riskivahti_testi.py", "a.services", "strategia.py"):
            self.assertIsNone(am.rajattu("kauppatiimi", polku), polku)

    def test_yleinen_luokka_voittaa_repokohtaisen(self):
        self.assertEqual(am.rajattu("kauppatiimi", ".github/x.yml"), "tyonkulut (.github)")
        self.assertEqual(am.rajattu("kauppatiimi", "rajat.py"), "kulukatot ja rajat")

    def test_toisessa_reposs_ei_oikean_rahan_saantoa(self):
        for polku in ("riskivahti.py", "data/x.csv", "a.timer", "a.db"):
            self.assertIsNone(am.rajattu("muu", polku), polku)

    def test_arvioi_kauppatiimin_repo_nimen_perusteella(self):
        pr = dict(PR, head_repo="omistaja/kauppatiimi", base_repo="omistaja/kauppatiimi")
        syyt = am.rakenne_syyt(pr, [tied("a.timer")])
        self.assertEqual(syyt, ["rajattu (oikea raha): a.timer"])


class OsoiteSaantoTesti(unittest.TestCase):
    def osuu(self, rivi):
        return bool(am.rakenne_syyt(PR, [tied("a.py", patch="@@\n+" + rivi)]))

    def test_yksityiset_alueet_osuvat(self):
        for ip in ("10." + "255.255.255", "192." + "168.0.1", "172." + "16.0.1", "172." + "31.9.9"):
            self.assertTrue(self.osuu("x = '" + ip + "'"), ip)

    def test_vaaran_muotoinen_tai_ulkopuolinen_ei_osu(self):
        for ip in ("10." + "1.2", "192." + "169.0.1", "11." + "0.0.1", "1.2.3.4", "100." + "128.0.1"):
            self.assertFalse(self.osuu("x = " + ip), ip)

    def test_tailnet_nimi_vaatii_sanarajan(self):
        self.assertTrue(self.osuu("host.tail1." + "ts.net"))
        self.assertTrue(self.osuu("https://a-b." + "ts.net/x"))
        self.assertFalse(self.osuu("host." + "ts.networks"))
        self.assertFalse(self.osuu("ts." + "net"))

    def test_osoite_poistetulla_tai_otsikkorivilla_ei_laukea(self):
        osoite = "10." + "0.0.5"
        self.assertEqual(am.rakenne_syyt(PR, [tied("a.py", patch="+++ b/" + osoite + "\n-" + osoite)]), [])


class ArvioiRajattuTesti(unittest.TestCase):
    def test_kelvollinen_botin_haara_ja_rajattu_tiedosto_antavat_syyn(self):
        pr = dict(PR, head_repo="agenttifirma-bot/r", author="agenttifirma-bot", head_ref="yo/x")
        self.assertEqual(am.rakenne_syyt(pr, [tied("a.key")]), ["rajattu (salaisuudet): a.key"])

    def test_rajattu_repo_ja_forkki_antavat_molemmat_syyt(self):
        pr = dict(PR, head_repo="joku/agenttifirma-docs", base_repo="o/agenttifirma-docs")
        syyt = am.rakenne_syyt(pr, [tied("a.md")])
        self.assertEqual(syyt[0], "rajattu repo: Tonyn paatokset (docs-repo)")
        self.assertIn("forkista vain botin PR", syyt)


if __name__ == "__main__":
    unittest.main()
