# Recall rerank A/B · idle

Model: Qwen3-Reranker-4B-mxfp8. Timeout: 5000 ms. Warm-ups: 3/3 succeeded, excluded.
The baseline is the daemon or harness order from one retrieval of up to 20 hits per query. Each arm reranks the top K and retains the remaining hits in order.
Latency uses nearest-rank percentiles across attempted reranks, including failed calls. Errors, timeouts and skips retain the baseline order.

## cited (n=219)

Matched 219 distinct query/session pairs. For each non-backfill citation, the join selects the latest nonempty MCP query that returned the cited session in the 30 minutes through the citation time. Pairs are deduplicated and evaluated in citation order.
Selection requires the cited session to appear in the historical candidate list. R@1 measures ordering on this selected sample. The suite cannot estimate candidate recall.
Read-only daemon GETs use the default recall mode. Session bodies are fetched only when absent from recall and cached in memory.
Unavailable candidate bodies: 0. A missing body skips the affected body arm for that query.

| Arm | R@1 | R@3 | R@5 | Wins / losses / ties | p50 ms | p95 ms | Timeouts / attempts | Errors | Skipped |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| Baseline | 10.5% | 23.7% | 32.4% | — | — | — | — | — | — |
| K=10 summary | 13.7% | 28.8% | 38.4% | 52 / 31 / 136 | 415.0 | 578.8 | 0 / 219 | 0 | 0 |
| K=10 body | 11.4% | 24.7% | 31.1% | 50 / 42 / 127 | 761.8 | 1143.4 | 0 / 219 | 0 | 0 |
| K=15 summary | 14.6% | 30.6% | 37.9% | 69 / 37 / 113 | 584.7 | 855.0 | 0 / 219 | 0 | 0 |
| K=15 body | 13.7% | 26.5% | 32.4% | 59 / 57 / 103 | 1159.0 | 1565.6 | 0 / 219 | 0 | 0 |
| K=20 summary | 16.0% | 32.4% | 40.2% | 80 / 54 / 85 | 737.9 | 1214.6 | 0 / 219 | 0 | 0 |
| K=20 body | 13.2% | 27.9% | 32.4% | 74 / 63 / 82 | 1565.1 | 2281.6 | 0 / 219 | 0 | 0 |
