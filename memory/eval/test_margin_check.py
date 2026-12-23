import contextlib
import io
import unittest

from memory.eval.margin_check import evaluate, load_free_plan, load_pro_quotas, main


class MarginCheckTest(unittest.TestCase):
    def test_parses_pro_quotas_and_free_plan(self):
        quotas = load_pro_quotas()
        self.assertEqual(quotas["database"], 8_000_000_000)
        self.assertEqual(quotas["storage"], 100_000_000_000)
        self.assertEqual(quotas["egress"], 250_000_000_000)
        self.assertEqual(quotas["invocations"], 2_000_000)
        self.assertEqual(quotas["mau"], 100_000)

        plan = load_free_plan()
        self.assertEqual(plan["seats"], 100)
        self.assertEqual(plan["entries_total"], 25)
        self.assertEqual(plan["recalls_month"], 50)
        self.assertEqual(plan["remembers_month"], 15)
        self.assertEqual(plan["blob_bytes_total"], 0)
        self.assertEqual(plan["openai_tokens_month"], 300_000)
        self.assertEqual(plan["hook_bytes_month"], 10_000_000)

    def test_every_free_seat_fits_pro_with_room_for_twice_as_many(self):
        seats = load_free_plan()["seats"]
        self.assertTrue(evaluate(2 * seats)[0])
        ok, report = evaluate(seats)
        self.assertTrue(ok)
        self.assertTrue(all(m["ok"] for m in report["metrics"].values()))
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(main(["--free", str(seats), "--json"]), 0)

    def test_excess_free_accounts_fail_pro_quotas(self):
        ok, report = evaluate(10_000)
        self.assertFalse(ok)
        self.assertFalse(report["metrics"]["database"]["ok"])
        self.assertFalse(report["metrics"]["invocations"]["ok"])
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(main(["--free", "10000"]), 1)


if __name__ == "__main__":
    unittest.main()
