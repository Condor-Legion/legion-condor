import assert from "node:assert/strict";
import {
  announcementsOverlap,
  buildAnnouncementNonce,
  nextRecurrence,
} from "../apps/bot/src/lib/announcementSchedule";

const at = (value: string) => new Date(`${value}:00-03:00`);
const next = (previous: string, days: string, now: string) =>
  nextRecurrence(at(previous), days, at(now)).toISOString();

// 2026-12-28 es lunes.
assert.equal(next("2026-12-28T20:00", "1,5", "2026-12-28T20:01"), at("2027-01-01T20:00").toISOString());
assert.equal(next("2027-01-01T20:00", "1,5", "2027-01-01T20:01"), at("2027-01-04T20:00").toISOString());
assert.equal(next("2026-12-28T20:00", "1", "2026-12-28T20:01"), at("2027-01-04T20:00").toISOString());
// 22:00 en Argentina ya es martes en UTC.
assert.equal(next("2026-12-28T22:00", "1", "2026-12-28T22:01"), at("2027-01-04T22:00").toISOString());
// Tras una caída larga va directo a la próxima fecha futura.
assert.equal(next("2026-12-28T20:00", "1,5", "2027-01-20T10:00"), at("2027-01-22T20:00").toISOString());
assert.throws(() => next("2026-12-28T20:00", "9", "2026-12-28T20:01"));

const slot = (scheduledAt: string, recurrenceDays: string | null, channelId = "a") => ({
  channelId,
  scheduledAt: at(scheduledAt),
  recurrenceDays,
});
const recurring = slot("2026-12-28T20:00", "1,5");
assert.equal(announcementsOverlap(recurring, slot("2027-01-01T20:00", "5,6")), true);
assert.equal(announcementsOverlap(recurring, slot("2026-12-29T20:00", "2")), false);
assert.equal(announcementsOverlap(recurring, slot("2026-12-28T21:00", "1")), false);
assert.equal(announcementsOverlap(recurring, slot("2026-12-28T20:00", "1", "b")), false);
assert.equal(announcementsOverlap(recurring, slot("2027-01-01T20:00", null)), true);
assert.equal(announcementsOverlap(slot("2027-01-02T20:00", null), recurring), false);
assert.equal(announcementsOverlap(slot("2027-01-02T20:00", null), slot("2027-01-02T20:00", null)), true);
assert.equal(announcementsOverlap(slot("2027-01-02T20:00", null), slot("2027-01-09T20:00", null)), false);

const nonce = buildAnnouncementNonce("id", "2026-12-28T23:00:00.000Z");
assert.equal(nonce.length, 25);
assert.equal(nonce, buildAnnouncementNonce("id", "2026-12-28T23:00:00.000Z"));
assert.notEqual(nonce, buildAnnouncementNonce("id", "2027-01-01T23:00:00.000Z"));

console.log("announcement schedule: ok");
