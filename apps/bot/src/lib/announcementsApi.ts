import { config } from "../config";

export interface ScheduledAnnouncement {
  id: string;
  guildId: string;
  channelId: string;
  content: string;
  embedsJson: string | null;
  /** Anuncios viejos: URLs de Discord que vencen. Los nuevos usan `attachments`. */
  attachmentUrlsJson: string | null;
  attachments: Array<{ id: string; name: string }>;
  scheduledAt: string;
  recurrenceDays: string | null;
  createdById: string | null;
}

export interface NewAnnouncement {
  guildId: string;
  channelId: string;
  content: string;
  embedsJson: string | null;
  attachments: Array<{ name: string; dataBase64: string }>;
  scheduledAt: string;
  recurrenceDays: string | null;
  createdById: string;
}

async function request(path: string, init: RequestInit = {}): Promise<Response> {
  return fetch(`${config.apiUrl}/api/discord/announcements${path}`, {
    ...init,
    headers: {
      "x-bot-api-key": config.botApiKey,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
  });
}

async function assertOk(response: Response, operation: string): Promise<void> {
  if (response.ok) return;
  const body = await response.text().catch(() => "");
  throw new Error(`${operation} failed (${response.status}): ${body}`);
}

export async function createAnnouncement(announcement: NewAnnouncement): Promise<Response> {
  return request("", { method: "POST", body: JSON.stringify(announcement) });
}

export async function fetchDueAnnouncements(): Promise<ScheduledAnnouncement[]> {
  const response = await request("/due");
  await assertOk(response, "fetch due announcements");
  return (await response.json()) as ScheduledAnnouncement[];
}

export async function fetchGuildAnnouncements(guildId: string): Promise<ScheduledAnnouncement[]> {
  const response = await request(`?guildId=${encodeURIComponent(guildId)}`);
  await assertOk(response, "fetch guild announcements");
  return (await response.json()) as ScheduledAnnouncement[];
}

export async function fetchAnnouncementAttachment(id: string): Promise<Buffer> {
  const response = await request(`/attachments/${encodeURIComponent(id)}`);
  await assertOk(response, "fetch announcement attachment");
  return Buffer.from(await response.arrayBuffer());
}

export async function rescheduleAnnouncement(id: string, scheduledAt: Date): Promise<void> {
  const response = await request(`/${encodeURIComponent(id)}`, {
    method: "PATCH",
    body: JSON.stringify({ scheduledAt: scheduledAt.toISOString() }),
  });
  await assertOk(response, "reschedule announcement");
}

/** Devuelve false si el anuncio ya no existía. */
export async function deleteAnnouncement(id: string, guildId: string): Promise<boolean> {
  const response = await request(
    `/${encodeURIComponent(id)}?guildId=${encodeURIComponent(guildId)}`,
    { method: "DELETE" }
  );
  if (response.status === 404) return false;
  await assertOk(response, "delete announcement");
  return true;
}
