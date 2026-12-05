"""Leakage-safe ML training, chronological splitting, calibration, and inference.

Key quantitative safeguards implemented here:
1. Chronological train / validation / test splitting with an explicit purge gap
   >= target horizon bars between splits so no future bar overlaps.
2. Calibration is fitted strictly on the held-out validation split (never on the
   training set or test set).
3. Model uncertainty is quantified via normalized binary Shannon entropy.
4. Outputs explicitly state that calibrated probabilities estimate directional
   forward close movement before spread/slippage/stops — NOT probability of profit.
"""

from __future__ import annotations

import hashlib
import json
import math
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple

from config import IntelligenceSettings
from core.types import Candle, MLAssessment
from intelligence.features import (
    FEATURE_NAMES,
    FEATURE_SCHEMA_VERSION,
    FeatureRow,
    build_causal_dataset,
    extract_latest_feature_vector,
)

try:
    import joblib  # type: ignore
    import numpy as np  # type: ignore
    from sklearn.calibration import CalibratedClassifierCV  # type: ignore
    from sklearn.linear_model import LogisticRegression  # type: ignore
    from sklearn.metrics import accuracy_score, brier_score_loss, log_loss, roc_auc_score  # type: ignore
    from sklearn.pipeline import Pipeline  # type: ignore
    from sklearn.preprocessing import StandardScaler  # type: ignore

    try:
        from sklearn.frozen import FrozenEstimator  # type: ignore
    except ImportError:  # pragma: no cover - sklearn < 1.6 compatibility
        FrozenEstimator = None  # type: ignore

    SKLEARN_AVAILABLE = True
except ImportError:  # pragma: no cover - fallback when scikit-learn is absent
    SKLEARN_AVAILABLE = False
    joblib = None  # type: ignore
    np = None  # type: ignore


@dataclass(frozen=True)
class ChronologicalSplit:
    train: List[FeatureRow]
    validation: List[FeatureRow]
    test: List[FeatureRow]
    purge_gap_bars: int


def chronological_purged_split(
    rows: Sequence[FeatureRow],
    train_ratio: float = 0.60,
    val_ratio: float = 0.20,
    purge_gap_bars: int = 3,
) -> ChronologicalSplit:
    """Split time-ordered feature rows into train/val/test with purge gaps.

    Guarantees:
    - max(train.index) + purge_gap_bars < min(validation.index)
    - max(validation.index) + purge_gap_bars < min(test.index)
    """
    labeled = [r for r in rows if r.target is not None]
    n = len(labeled)
    if n < 30:
        raise ValueError(f"Need at least 30 labeled rows for split, got {n}")

    train_end = int(n * train_ratio)
    val_start = train_end + purge_gap_bars
    val_end = val_start + int(n * val_ratio)
    test_start = val_end + purge_gap_bars

    if test_start >= n:
        raise ValueError("Insufficient samples after applying chronological purge gaps.")

    train = list(labeled[:train_end])
    val = list(labeled[val_start:val_end])
    test = list(labeled[test_start:])
    return ChronologicalSplit(
        train=train,
        validation=val,
        test=test,
        purge_gap_bars=purge_gap_bars,
    )


def binary_entropy_normalized(prob_up: float) -> float:
    """Return normalized binary Shannon entropy in [0.0, 1.0].

    0.0 means complete certainty (p=0 or p=1); 1.0 means maximum uncertainty (p=0.5).
    """
    p = min(max(prob_up, 1e-9), 1.0 - 1e-9)
    h = -(p * math.log2(p) + (1.0 - p) * math.log2(1.0 - p))
    return round(min(1.0, max(0.0, h)), 4)


def compute_brier_score(y_true: Sequence[int], probs: Sequence[float]) -> float:
    """Pure-Python Brier score calculation for calibration verification."""
    if not y_true or len(y_true) != len(probs):
        raise ValueError("y_true and probs must be non-empty and equal length")
    return sum((float(y) - float(p)) ** 2 for y, p in zip(y_true, probs)) / len(y_true)


@dataclass(frozen=True)
class TrainedModelReport:
    model_version: str
    symbol: str
    timeframe: str
    feature_schema_version: str
    algorithm: str
    calibration_method: str
    artifact_path: Path
    train_samples: int
    val_samples: int
    test_samples: int
    split_metrics: Dict[str, Dict[str, Optional[float]]]


class MLModelManager:
    """Trains, calibrates, persists, and serves directional FX classifiers."""

    def __init__(self, model_dir: Path, settings: IntelligenceSettings) -> None:
        self._model_dir = model_dir
        self._model_dir.mkdir(parents=True, exist_ok=True)
        self._settings = settings

    def _artifact_paths(self, symbol: str, timeframe: str) -> Tuple[Path, Path]:
        stem = f"{symbol.upper()}_{timeframe.upper()}_latest"
        return self._model_dir / f"{stem}.joblib", self._model_dir / f"{stem}.meta.json"

    def train_and_calibrate(
        self,
        symbol: str,
        timeframe: str,
        candles: Sequence[Candle],
    ) -> TrainedModelReport:
        if not SKLEARN_AVAILABLE:
            raise ImportError(
                "scikit-learn, numpy, and joblib are required for ML training. "
                "Install requirements.txt on Windows/Python 3.11."
            )

        rows = build_causal_dataset(
            candles, horizon_bars=self._settings.ml_target_horizon_bars
        )
        if len(rows) < self._settings.min_bars_for_ml_training:
            raise ValueError(
                f"Insufficient rows for training ({len(rows)} < {self._settings.min_bars_for_ml_training})."
            )

        split = chronological_purged_split(
            rows,
            train_ratio=0.60,
            val_ratio=0.20,
            purge_gap_bars=self._settings.ml_target_horizon_bars,
        )

        X_train = np.array([r.values for r in split.train], dtype=float)
        y_train = np.array([int(r.target) for r in split.train], dtype=int)
        X_val = np.array([r.values for r in split.validation], dtype=float)
        y_val = np.array([int(r.target) for r in split.validation], dtype=int)
        X_test = np.array([r.values for r in split.test], dtype=float)
        y_test = np.array([int(r.target) for r in split.test], dtype=int)

        base_pipeline = Pipeline(
            [
                ("scaler", StandardScaler()),
                (
                    "clf",
                    LogisticRegression(
                        C=0.5,
                        max_iter=1000,
                        random_state=self._settings.random_seed,
                    ),
                ),
            ]
        )
        base_pipeline.fit(X_train, y_train)

        # Calibrate strictly on held-out validation split
        calibration_method = "sigmoid"
        if FrozenEstimator is not None:
            calibrated = CalibratedClassifierCV(
                estimator=FrozenEstimator(base_pipeline),
                method=calibration_method,
            )
            calibrated.fit(X_val, y_val)
        else:  # pragma: no cover - legacy sklearn branch
            calibrated = CalibratedClassifierCV(
                estimator=base_pipeline,
                method=calibration_method,
                cv="prefit",
            )
            calibrated.fit(X_val, y_val)

        def _eval(X_arr, y_arr) -> Dict[str, Optional[float]]:
            probs = calibrated.predict_proba(X_arr)[:, 1]
            preds = (probs >= 0.5).astype(int)
            acc = float(accuracy_score(y_arr, preds))
            brier = float(brier_score_loss(y_arr, probs))
            ll = float(log_loss(y_arr, probs, labels=[0, 1]))
            try:
                auc = float(roc_auc_score(y_arr, probs)) if len(set(y_arr)) > 1 else None
            except ValueError:
                auc = None
            return {
                "accuracy": round(acc, 4),
                "roc_auc": round(auc, 4) if auc is not None else None,
                "brier_score": round(brier, 4),
                "log_loss": round(ll, 4),
            }

        split_metrics = {
            "train": _eval(X_train, y_train),
            "validation": _eval(X_val, y_val),
            "test_oos": _eval(X_test, y_test),
        }

        ts_tag = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        feature_sig = hashlib.sha256(",".join(FEATURE_NAMES).encode("utf-8")).hexdigest()[:10]
        model_version = f"{symbol.upper()}_{timeframe.upper()}_{FEATURE_SCHEMA_VERSION}_{ts_tag}_{feature_sig}"

        artifact_path, meta_path = self._artifact_paths(symbol, timeframe)
        joblib.dump(calibrated, artifact_path)

        meta_payload = {
            "model_version": model_version,
            "symbol": symbol.upper(),
            "timeframe": timeframe.upper(),
            "feature_schema_version": FEATURE_SCHEMA_VERSION,
            "feature_names": list(FEATURE_NAMES),
            "algorithm": "StandardScaler+LogisticRegression",
            "calibration_method": calibration_method,
            "trained_at_utc": datetime.now(timezone.utc).isoformat(),
            "train_samples": len(split.train),
            "val_samples": len(split.validation),
            "test_samples": len(split.test),
            "purge_gap_bars": split.purge_gap_bars,
            "split_metrics": split_metrics,
        }
        meta_path.write_text(json.dumps(meta_payload, indent=2), encoding="utf-8")

        return TrainedModelReport(
            model_version=model_version,
            symbol=symbol.upper(),
            timeframe=timeframe.upper(),
            feature_schema_version=FEATURE_SCHEMA_VERSION,
            algorithm="StandardScaler+LogisticRegression",
            calibration_method=calibration_method,
            artifact_path=artifact_path,
            train_samples=len(split.train),
            val_samples=len(split.validation),
            test_samples=len(split.test),
            split_metrics=split_metrics,
        )

    def predict(
        self, symbol: str, timeframe: str, candles: Sequence[Candle]
    ) -> MLAssessment:
        """Run calibrated inference on latest closed candle with uncertainty & sufficiency checks."""
        artifact_path, meta_path = self._artifact_paths(symbol, timeframe)
        base_meaning = (
            f"Calibrated probability of positive {self._settings.ml_target_horizon_bars}-bar "
            "close return before spread, slippage, and stop-loss path risk. "
            "NOT probability of trade profitability."
        )

        if not SKLEARN_AVAILABLE:
            return MLAssessment(
                available=False,
                model_version="unavailable",
                feature_schema_version=FEATURE_SCHEMA_VERSION,
                prob_up=None,
                prob_down=None,
                uncertainty_entropy=None,
                data_sufficient=len(candles) >= self._settings.min_bars_for_analysis,
                sample_count=len(candles),
                calibration_method="none",
                brier_score_val=None,
                meaning_note=base_meaning,
                warnings=["scikit-learn not installed in current runtime; ML inference disabled."],
            )

        if not artifact_path.exists() or not meta_path.exists():
            return MLAssessment(
                available=False,
                model_version="untrained",
                feature_schema_version=FEATURE_SCHEMA_VERSION,
                prob_up=None,
                prob_down=None,
                uncertainty_entropy=None,
                data_sufficient=len(candles) >= self._settings.min_bars_for_analysis,
                sample_count=len(candles),
                calibration_method="none",
                brier_score_val=None,
                meaning_note=base_meaning,
                warnings=[
                    f"No trained model artifact found for {symbol.upper()} {timeframe.upper()}. "
                    "Run scripts/train_model.py first; rule-based technical abstention applies."
                ],
            )

        meta = json.loads(meta_path.read_text(encoding="utf-8"))
        if meta.get("feature_schema_version") != FEATURE_SCHEMA_VERSION:
            return MLAssessment(
                available=False,
                model_version=str(meta.get("model_version", "mismatch")),
                feature_schema_version=FEATURE_SCHEMA_VERSION,
                prob_up=None,
                prob_down=None,
                uncertainty_entropy=None,
                data_sufficient=False,
                sample_count=len(candles),
                calibration_method=str(meta.get("calibration_method", "unknown")),
                brier_score_val=None,
                meaning_note=base_meaning,
                warnings=["Saved model feature schema mismatch; retrain required."],
            )

        feat = extract_latest_feature_vector(candles)
        if feat is None:
            return MLAssessment(
                available=False,
                model_version=str(meta["model_version"]),
                feature_schema_version=FEATURE_SCHEMA_VERSION,
                prob_up=None,
                prob_down=None,
                uncertainty_entropy=None,
                data_sufficient=False,
                sample_count=len(candles),
                calibration_method=str(meta["calibration_method"]),
                brier_score_val=meta.get("split_metrics", {}).get("validation", {}).get("brier_score"),
                meaning_note=base_meaning,
                warnings=["Insufficient closed candles to extract causal ML features."],
            )

        model = joblib.load(artifact_path)
        probs = model.predict_proba(np.array([feat], dtype=float))[0]
        p_up = float(probs[1])
        p_down = float(probs[0])
        entropy = binary_entropy_normalized(p_up)
        val_brier = meta.get("split_metrics", {}).get("validation", {}).get("brier_score")

        warnings: List[str] = []
        if entropy > self._settings.ml_max_entropy_threshold:
            warnings.append(
                f"High ML uncertainty (entropy={entropy:.3f} > {self._settings.ml_max_entropy_threshold:.2f})."
            )

        return MLAssessment(
            available=True,
            model_version=str(meta["model_version"]),
            feature_schema_version=FEATURE_SCHEMA_VERSION,
            prob_up=round(p_up, 4),
            prob_down=round(p_down, 4),
            uncertainty_entropy=entropy,
            data_sufficient=len(candles) >= self._settings.min_bars_for_analysis,
            sample_count=len(candles),
            calibration_method=str(meta["calibration_method"]),
            brier_score_val=val_brier,
            meaning_note=base_meaning,
            warnings=warnings,
        )
