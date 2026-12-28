import crypto from "node:crypto";

const GMT3_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const NONCE_MAX_LENGTH = 25;
const DAY_LABELS = ["dom", "lun", "mar", "mié", "jue", "vie", "sáb"];

export interface AnnouncementSlot {
  channelId: string;
  scheduledAt: Date;
  recurrenceDays: string | null;
}

function toGmt3(date: Date): Date {
  return new Date(date.getTime() - GMT3_OFFSET_MS);
}

export function getDayInGmt3(date: Date): number {
  return toGmt3(date).getUTCDay();
}

export function formatTimeInGmt3(date: Date): string {
  return toGmt3(date).toISOString().slice(11, 16);
}

function parseDays(recurrenceDays: string): number[] {
  return recurrenceDays.split(",").map(Number);
}

export function formatRecurrenceDays(recurrenceDays: string): string {
  return parseDays(recurrenceDays)
    .map((day) => DAY_LABELS[day] ?? "?")
    .join(", ");
}

/** Próxima repetición futura a la misma hora. Saltea las que ya pasaron para no enviarlas todas juntas. */
export function nextRecurrence(previous: Date, recurrenceDays: string, now: Date): Date {
  const days = parseDays(recurrenceDays);
  const elapsedDays = Math.floor((now.getTime() - previous.getTime()) / DAY_MS);
  const firstOffset = Math.max(1, elapsedDays);
  for (let offset = firstOffset; offset <= firstOffset + 8; offset++) {
    // Argentina no tiene horario de verano: sumar días completos conserva la hora.
    const candidate = new Date(previous.getTime() + offset * DAY_MS);
    if (candidate > now && days.includes(getDayInGmt3(candidate))) return candidate;
  }
  throw new Error(`Invalid recurrence days: ${recurrenceDays}`);
}

/** Indica si dos anuncios van a salir en el mismo canal, a la misma hora y algún mismo día. */
export function announcementsOverlap(a: AnnouncementSlot, b: AnnouncementSlot): boolean {
  if (a.channelId !== b.channelId) return false;
  if (formatTimeInGmt3(a.scheduledAt) !== formatTimeInGmt3(b.scheduledAt)) return false;

  if (a.recurrenceDays && b.recurrenceDays) {
    const daysOfB = parseDays(b.recurrenceDays);
    return parseDays(a.recurrenceDays).some((day) => daysOfB.includes(day));
  }
  if (!a.recurrenceDays && !b.recurrenceDays) {
    return Math.abs(a.scheduledAt.getTime() - b.scheduledAt.getTime()) < 60 * 1000;
  }
  const [recurring, single] = a.recurrenceDays ? [a, b] : [b, a];
  return (
    single.scheduledAt >= recurring.scheduledAt &&
    parseDays(recurring.recurrenceDays ?? "").includes(getDayInGmt3(single.scheduledAt))
  );
}

/** Mismo anuncio y misma fecha dan el mismo nonce: Discord descarta el envío repetido. */
export function buildAnnouncementNonce(announcementId: string, scheduledAt: string): string {
  return crypto
    .createHash("sha256")
    .update(`${announcementId}:${scheduledAt}`)
    .digest("hex")
    .slice(0, NONCE_MAX_LENGTH);
}
