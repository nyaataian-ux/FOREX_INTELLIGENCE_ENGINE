"""Unit tests for leakage-safe ML splitting, uncertainty metrics, and sklearn calibration."""

from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from config import IntelligenceSettings
from intelligence.features import build_causal_dataset
from intelligence.ml_model import (
    SKLEARN_AVAILABLE,
    MLModelManager,
    binary_entropy_normalized,
    chronological_purged_split,
    compute_brier_score,
)
from tests.helpers import make_trending_candles


class TestMLPipeline(unittest.TestCase):
    def test_chronological_purged_split_has_zero_overlap(self) -> None:
        candles = make_trending_candles(count=250, direction=1)
        horizon = 3
        rows = build_causal_dataset(candles, horizon_bars=horizon)
        split = chronological_purged_split(
            rows, train_ratio=0.60, val_ratio=0.20, purge_gap_bars=horizon
        )

        self.assertGreater(len(split.train), 0)
        self.assertGreater(len(split.validation), 0)
        self.assertGreater(len(split.test), 0)

        # Verify strict chronological ordering & target-horizon purge gap
        max_train_idx = split.train[-1].index
        min_val_idx = split.validation[0].index
        max_val_idx = split.validation[-1].index
        min_test_idx = split.test[0].index

        self.assertGreaterEqual(min_val_idx - max_train_idx, horizon + 1)
        self.assertGreaterEqual(min_test_idx - max_val_idx, horizon + 1)

    def test_uncertainty_entropy_and_brier_score(self) -> None:
        self.assertAlmostEqual(binary_entropy_normalized(0.5), 1.0, places=3)
        self.assertLess(binary_entropy_normalized(0.95), 0.35)
        brier = compute_brier_score([1, 0, 1, 0], [0.9, 0.1, 0.8, 0.2])
        self.assertAlmostEqual(brier, 0.025, places=6)

    @unittest.skipUnless(SKLEARN_AVAILABLE, "Requires scikit-learn, numpy, and joblib installed")
    def test_sklearn_training_calibration_and_inference(self) -> None:
        candles = make_trending_candles(count=450, direction=1)
        with tempfile.TemporaryDirectory() as tmpdir:
            mgr = MLModelManager(Path(tmpdir), IntelligenceSettings(min_bars_for_ml_training=200))
            report = mgr.train_and_calibrate("EURUSD", "H1", candles)
            self.assertIn("validation", report.split_metrics)
            self.assertIn("test_oos", report.split_metrics)
            pred = mgr.predict("EURUSD", "H1", candles)
            self.assertTrue(pred.available)
            self.assertIsNotNone(pred.prob_up)
            self.assertIn("NOT probability of trade profitability", pred.meaning_note)


if __name__ == "__main__":
    unittest.main()
