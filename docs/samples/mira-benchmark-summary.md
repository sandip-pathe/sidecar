# Mira Benchmark: Regular Agent vs Sidecar vs Self-Check Agent

**Model:** deepseek-v4p1-flash-1017-ultrafast
**Source:** D:\s\mira-demo-run
**Tasks:** android_empty_catch (empty_catch), preference_empty_catch (empty_catch)

| Metric | Regular Agent | Sidecar | Self-Check Agent |
| --- | ---: | ---: | ---: |
| Verified fix rate | 2/2 (100%) | 2/2 (100%) | 2/2 (100%) |
| Slop introduced | 0 | 0 | 0 |
| Tokens | 5923 | 23927 | 42284 |
| Cost | $0.0036 | $0.0109 | $0.0435 |
| Tokens per verified fix | 2961.5 | 11963.5 | 21142.0 |
| Cost per verified fix | $0.0018 | $0.0055 | $0.0218 |

## Task Results

### android_empty_catch
- Regular: PASS
- Sidecar: PASS
- Self-check: PASS

### preference_empty_catch
- Regular: PASS
- Sidecar: PASS
- Self-check: PASS

**Sidecar report:** D:\s\chiku\runs\mira-benchmark-2026-12-21T00-56-36-261Z\sidecar\mira-sidecar\MORNING_REPORT.md
**Sidecar HTML report:** D:\s\chiku\runs\mira-benchmark-2026-12-21T00-56-36-261Z\sidecar\mira-sidecar\morning-report.html
