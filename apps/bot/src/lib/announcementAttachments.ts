import type { Client, Message } from "discord.js";
import { AttachmentBuilder } from "discord.js";
import { log } from "../logger";
import { fetchAnnouncementAttachment, type ScheduledAnnouncement } from "./announcementsApi";

/** Límite de Discord por archivo para bots en servidores sin mejoras. */
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 25 * 1024 * 1024;

/** Error con un mensaje pensado para mostrarle al usuario. */
export class AttachmentCopyError extends Error {}

async function download(url: string): Promise<Buffer | null> {
  const response = await fetch(url).catch(() => null);
  if (!response?.ok) return null;
  return Buffer.from(await response.arrayBuffer());
}

/** Descarga los adjuntos del mensaje para guardarlos: las URLs de Discord vencen. */
export async function copyMessageAttachments(
  message: Message
): Promise<Array<{ name: string; dataBase64: string }>> {
  const attachments = [...message.attachments.values()];
  if (attachments.some((attachment) => attachment.size > MAX_FILE_BYTES)) {
    throw new AttachmentCopyError("Cada adjunto puede pesar hasta 10 MB.");
  }
  if (attachments.reduce((total, attachment) => total + attachment.size, 0) > MAX_TOTAL_BYTES) {
    throw new AttachmentCopyError("Los adjuntos pueden sumar hasta 25 MB.");
  }

  const copies: Array<{ name: string; dataBase64: string }> = [];
  for (const attachment of attachments) {
    const data = await download(attachment.url);
    if (!data) throw new AttachmentCopyError(`No se pudo descargar el adjunto "${attachment.name}".`);
    copies.push({ name: attachment.name, dataBase64: data.toString("base64") });
  }
  return copies;
}

async function refreshUrl(client: Client, url: string): Promise<string | null> {
  try {
    const result = (await client.rest.post("/attachments/refresh-urls", {
      body: { attachment_urls: [url] },
    })) as { refreshed_urls: Array<{ refreshed: string }> };
    return result.refreshed_urls[0]?.refreshed ?? null;
  } catch (err) {
    log.announcements.warn({ err }, "failed to refresh attachment url");
    return null;
  }
}

async function loadLegacyFiles(
  client: Client,
  announcement: ScheduledAnnouncement
): Promise<AttachmentBuilder[]> {
  if (!announcement.attachmentUrlsJson) return [];
  let list: Array<{ url: string; name: string }>;
  try {
    list = JSON.parse(announcement.attachmentUrlsJson) as Array<{ url: string; name: string }>;
  } catch {
    return [];
  }

  const files: AttachmentBuilder[] = [];
  for (const { url, name } of list) {
    let data = await download(url);
    if (!data) {
      const refreshedUrl = await refreshUrl(client, url);
      data = refreshedUrl ? await download(refreshedUrl) : null;
    }
    if (!data) {
      log.announcements.warn(
        { announcementId: announcement.id, name },
        "announcement attachment expired, sending without it"
      );
      continue;
    }
    files.push(new AttachmentBuilder(data, { name: name || "attachment" }));
  }
  return files;
}

export async function loadAnnouncementFiles(
  client: Client,
  announcement: ScheduledAnnouncement
): Promise<AttachmentBuilder[]> {
  if (announcement.attachments.length === 0) return loadLegacyFiles(client, announcement);
  return Promise.all(
    announcement.attachments.map(
      async ({ id, name }) =>
        new AttachmentBuilder(await fetchAnnouncementAttachment(id), { name })
    )
  );
}
