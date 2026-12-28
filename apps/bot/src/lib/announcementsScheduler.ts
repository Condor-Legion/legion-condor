import type { APIEmbed } from "discord-api-types/v10";
import type { Client, MessageCreateOptions } from "discord.js";
import { log } from "../logger";
import { loadAnnouncementFiles } from "./announcementAttachments";
import { buildAnnouncementNonce, nextRecurrence } from "./announcementSchedule";
import {
  deleteAnnouncement,
  fetchDueAnnouncements,
  rescheduleAnnouncement,
  type ScheduledAnnouncement,
} from "./announcementsApi";

const TICK_INTERVAL_MS = 60 * 1000;
const RETRY_DELAY_MS = 15 * 60 * 1000;

interface DeliveryState {
  scheduledAt: string;
  /** Ya salió en Discord: solo falta reprogramarlo o borrarlo. */
  sent: boolean;
  retryAt: number;
}

async function buildMessage(
  client: Client,
  announcement: ScheduledAnnouncement
): Promise<MessageCreateOptions> {
  const message: MessageCreateOptions = {
    // Si Discord tarda y la librería reintenta, el nonce evita que se publique dos veces.
    nonce: buildAnnouncementNonce(announcement.id, announcement.scheduledAt),
    enforceNonce: true,
  };
  if (announcement.content) message.content = announcement.content;
  if (announcement.embedsJson) {
    try {
      message.embeds = JSON.parse(announcement.embedsJson) as APIEmbed[];
    } catch {
      // ignore invalid embeds
    }
  }
  const files = await loadAnnouncementFiles(client, announcement);
  if (files.length > 0) message.files = files;
  return message;
}

export function setupAnnouncementsScheduler(client: Client): void {
  const deliveries = new Map<string, DeliveryState>();
  let isTickRunning = false;

  async function processAnnouncement(announcement: ScheduledAnnouncement): Promise<void> {
    let state = deliveries.get(announcement.id);
    if (!state || state.scheduledAt !== announcement.scheduledAt) {
      state = { scheduledAt: announcement.scheduledAt, sent: false, retryAt: 0 };
      deliveries.set(announcement.id, state);
    }
    if (Date.now() < state.retryAt) return;

    if (!state.sent) {
      const channel = await client.channels.fetch(announcement.channelId).catch(() => null);
      if (!channel?.isSendable() || channel.isDMBased()) {
        log.announcements.warn(
          { channelId: announcement.channelId, announcementId: announcement.id },
          "announcement channel invalid or not found"
        );
        state.retryAt = Date.now() + RETRY_DELAY_MS;
        return;
      }
      const message = await buildMessage(client, announcement);
      const startedAt = Date.now();
      const sentMessage = await channel.send(message);
      state.sent = true;
      log.announcements.info(
        {
          announcementId: announcement.id,
          channelId: announcement.channelId,
          messageId: sentMessage.id,
          durationMs: Date.now() - startedAt,
        },
        "announcement sent"
      );
    }

    if (announcement.recurrenceDays) {
      await rescheduleAnnouncement(
        announcement.id,
        nextRecurrence(new Date(announcement.scheduledAt), announcement.recurrenceDays, new Date())
      );
    } else {
      await deleteAnnouncement(announcement.id, announcement.guildId);
    }
    deliveries.delete(announcement.id);
  }

  async function runTick(): Promise<void> {
    const due = await fetchDueAnnouncements();
    const dueIds = new Set(due.map(({ id }) => id));
    for (const id of deliveries.keys()) {
      if (!dueIds.has(id)) deliveries.delete(id);
    }

    for (const announcement of due) {
      try {
        await processAnnouncement(announcement);
      } catch (err) {
        const state = deliveries.get(announcement.id);
        // Si ya se envió, se reintenta solo la reprogramación en el próximo tick.
        if (state && !state.sent) state.retryAt = Date.now() + RETRY_DELAY_MS;
        log.announcements.error(
          { err, announcementId: announcement.id, sent: state?.sent ?? false },
          "announcement processing error"
        );
      }
    }
  }

  setInterval(async () => {
    if (isTickRunning) {
      log.announcements.warn("announcements scheduler tick skipped: previous tick still running");
      return;
    }
    isTickRunning = true;
    try {
      await runTick();
    } catch (err) {
      log.announcements.error({ err }, "failed to fetch due announcements");
    } finally {
      isTickRunning = false;
    }
  }, TICK_INTERVAL_MS);
}
