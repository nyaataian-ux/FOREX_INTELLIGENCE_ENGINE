# Safety and Risk Controls

## Non-Negotiable Invariants

1. **REAL Accounts Are Read-Only**: FIE can monitor market data and positions on a REAL account, but order checks and submissions are blocked. Only a verified DEMO account can reach the guarded order workflow; CONTEST and UNKNOWN accounts are also read-only.
2. **Execution Disabled by Default**: `FIE_EXECUTION_ENABLED` defaults to `false`.
3. **Visible User Confirmation**: Initial/manual demo orders require `user_confirmed=True`.
4. **Walk-Forward Acceptance Gate**: Unattended demo automation remains locked (`automation_unlocked=false`) until out-of-sample walk-forward results meet all criteria in `config.AcceptanceCriteria`.
5. **Independent Risk Approval**: Neither ML probabilities nor technical rule scores can override `RiskManager` rejections.
6. **Persistent Emergency Kill Switch**: Stored in SQLite `system_state` so restarts do not clear an active halt.
7. **No Blind Retries**: `TIMEOUT` or transport errors mark the order `UNCERTAIN_NEEDS_RECONCILIATION` and lock subsequent orders until reconciled.
8. **ML Probability Interpretation**: Classifier outputs estimate forward directional close probability before transaction costs and path risk—never probability of trade profit.
