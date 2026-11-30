/**
 * T1769 — backlog-age transitions: classifier and embedding backlogs older
 * than 15 minutes fire once after two consecutive over-age checks and once
 * more on recovery. Idle resets/recovers; unknown leaves state untouched.
 */

import { describe, expect, it } from "vitest";
import {
  BACKLOG_AGE_ALERT_MINUTES,
  DEFAULT_BACKLOG_AGE_ALERT_STATE,
  evaluateClassifierBacklogTransition,
  evaluateEmbeddingBacklogTransition,
  type BacklogAgeObservation,
} from "../../../../src/core/alerts/backlog-age-transition.js";

const MIN = 60_000;
const NOW = new Date("2026-11-29T12:00:00Z");
const OLD = new Date(NOW.getTime() - 30 * MIN).toISOString();
const JUST_OVER = new Date(NOW.getTime() - (BACKLOG_AGE_ALERT_MINUTES * MIN + 1000)).toISOString();
const AT_TARGET = new Date(NOW.getTime() - BACKLOG_AGE_ALERT_MINUTES * MIN).toISOString();
const FRESH = new Date(NOW.getTime() - 5 * MIN).toISOString();

const waiting = (oldestAt: string): BacklogAgeObservation => ({
  status: "waiting",
  oldestAt,
  summary: "test backlog",
});
const idle: BacklogAgeObservation = { status: "idle" };
const unknown: BacklogAgeObservation = { status: "unknown" };

describe("backlog-age target", () => {
  it("stays on the 15-minute SLO target", () => {
    expect(BACKLOG_AGE_ALERT_MINUTES).toBe(15);
  });
});

for (const [name, evaluate, eventType] of [
  ["classifier", evaluateClassifierBacklogTransition, "nlm.health.classifier_backlog"],
  ["embedding", evaluateEmbeddingBacklogTransition, "nlm.health.embedding_backlog"],
] as const) {
  describe(`${name} backlog transition`, () => {
    it("fires on the 2nd consecutive over-age check, not the 1st", () => {
      const first = evaluate(DEFAULT_BACKLOG_AGE_ALERT_STATE, waiting(OLD), NOW);
      expect(first.event).toBeNull();
      expect(first.next.overAgeStreak).toBe(1);
      expect(first.next.alerted).toBe(false);

      const second = evaluate(first.next, waiting(OLD), NOW);
      expect(second.event?.type).toBe(eventType);
      expect(second.next.alerted).toBe(true);
      expect(second.event?.data.since).toBe(first.next.since);
    });

    it("does not fire at or under the target", () => {
      expect(evaluate(DEFAULT_BACKLOG_AGE_ALERT_STATE, waiting(AT_TARGET), NOW).event).toBeNull();
      expect(evaluate(DEFAULT_BACKLOG_AGE_ALERT_STATE, waiting(FRESH), NOW).event).toBeNull();
    });

    it("fires just over the target", () => {
      const first = evaluate(DEFAULT_BACKLOG_AGE_ALERT_STATE, waiting(JUST_OVER), NOW);
      const second = evaluate(first.next, waiting(JUST_OVER), NOW);
      expect(second.event?.type).toBe(eventType);
    });

    it("stays quiet while idle and recovers after an alert", () => {
      const isIdle = evaluate(DEFAULT_BACKLOG_AGE_ALERT_STATE, idle, NOW);
      expect(isIdle.event).toBeNull();
      expect(isIdle.next).toEqual(DEFAULT_BACKLOG_AGE_ALERT_STATE);

      const first = evaluate(DEFAULT_BACKLOG_AGE_ALERT_STATE, waiting(OLD), NOW);
      const fired = evaluate(first.next, waiting(OLD), NOW);
      expect(fired.next.alerted).toBe(true);

      const recovered = evaluate(fired.next, idle, NOW);
      expect(recovered.event?.type).toBe(eventType);
      expect(recovered.event?.data.current).toBe("caught up");
      expect(recovered.next).toEqual(DEFAULT_BACKLOG_AGE_ALERT_STATE);
    });

    it("recovers when the backlog drains under the target without emptying", () => {
      const first = evaluate(DEFAULT_BACKLOG_AGE_ALERT_STATE, waiting(OLD), NOW);
      const fired = evaluate(first.next, waiting(OLD), NOW);
      const recovered = evaluate(fired.next, waiting(FRESH), NOW);
      expect(recovered.event?.type).toBe(eventType);
      expect(recovered.event?.data.current).toBe("caught up");
    });

    it("leaves state untouched on unknown (never clears, never starts)", () => {
      const midStreak = evaluate(DEFAULT_BACKLOG_AGE_ALERT_STATE, waiting(OLD), NOW).next;
      const kept = evaluate(midStreak, unknown, NOW);
      expect(kept.event).toBeNull();
      expect(kept.next).toEqual(midStreak);

      const first = evaluate(DEFAULT_BACKLOG_AGE_ALERT_STATE, waiting(OLD), NOW);
      const fired = evaluate(first.next, waiting(OLD), NOW);
      const armedUnknown = evaluate(fired.next, unknown, NOW);
      expect(armedUnknown.event).toBeNull();
      expect(armedUnknown.next).toEqual(fired.next);
    });

    it("leaves state untouched on an unparseable timestamp", () => {
      const midStreak = evaluate(DEFAULT_BACKLOG_AGE_ALERT_STATE, waiting(OLD), NOW).next;
      const kept = evaluate(midStreak, waiting("not-a-date"), NOW);
      expect(kept.event).toBeNull();
      expect(kept.next).toEqual(midStreak);
    });

    it("does not re-fire while the episode continues", () => {
      const first = evaluate(DEFAULT_BACKLOG_AGE_ALERT_STATE, waiting(OLD), NOW);
      const fired = evaluate(first.next, waiting(OLD), NOW);
      const third = evaluate(fired.next, waiting(OLD), NOW);
      expect(third.event).toBeNull();
      expect(third.next.alerted).toBe(true);
    });
  });
}
