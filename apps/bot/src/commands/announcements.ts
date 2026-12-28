import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  EmbedBuilder,
  MessageFlags,
  type AutocompleteInteraction,
  type ChatInputCommandInteraction,
  type Client,
} from "discord.js";
import {
  announcementsOverlap,
  formatRecurrenceDays,
  formatTimeInGmt3,
  type AnnouncementSlot,
} from "../lib/announcementSchedule";
import {
  deleteAnnouncement,
  fetchGuildAnnouncements,
  type ScheduledAnnouncement,
} from "../lib/announcementsApi";
import { log } from "../logger";

const CONFIRM_BUTTON_ID = "announcement_confirm";
const CANCEL_BUTTON_ID = "announcement_cancel";
const CONFIRM_TIMEOUT_MS = 2 * 60 * 1000;
const MAX_LISTED = 25;
const AUTOCOMPLETE_NAME_MAX_LENGTH = 100;

type ConfirmationResult = "confirmed" | "cancelled" | "expired";

function truncate(value: string, maxLength: number): string {
  const chars = Array.from(value);
  return chars.length > maxLength ? `${chars.slice(0, maxLength - 1).join("")}…` : value;
}

function describeContent(announcement: ScheduledAnnouncement, maxLength: number): string {
  const text = announcement.content.replace(/\s+/g, " ").trim();
  return text ? truncate(text, maxLength) : "(sin texto)";
}

function describeSchedule(announcement: ScheduledAnnouncement): string {
  const scheduledAt = new Date(announcement.scheduledAt);
  const time = formatTimeInGmt3(scheduledAt);
  if (announcement.recurrenceDays) {
    return `${formatRecurrenceDays(announcement.recurrenceDays)} ${time}`;
  }
  const date = scheduledAt.toLocaleDateString("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
  });
  return `${date} ${time} (una vez)`;
}

function describeAnnouncement(announcement: ScheduledAnnouncement): string {
  const nextAt = Math.floor(new Date(announcement.scheduledAt).getTime() / 1000);
  const author = announcement.createdById ? `<@${announcement.createdById}>` : "desconocido";
  return [
    `Canal: <#${announcement.channelId}>`,
    `Próximo envío: <t:${nextAt}:R>`,
    `Programado por: ${author}`,
    `> ${describeContent(announcement, 80)}`,
  ].join("\n");
}

function buildAnnouncementsEmbed(
  title: string,
  announcements: ScheduledAnnouncement[]
): EmbedBuilder {
  const embed = new EmbedBuilder()
    .setColor(0xf4d03f)
    .setTitle(title)
    .addFields(
      announcements.slice(0, MAX_LISTED).map((announcement) => ({
        name: describeSchedule(announcement),
        value: describeAnnouncement(announcement),
      }))
    );
  const hidden = announcements.length - MAX_LISTED;
  return embed.setFooter({
    text: hidden > 0 ? `Horarios en GMT-3. Hay ${hidden} más sin mostrar.` : "Horarios en GMT-3.",
  });
}

async function askConfirmation(
  interaction: ChatInputCommandInteraction,
  options: { content: string; embed: EmbedBuilder; confirmLabel: string; confirmStyle: ButtonStyle }
): Promise<ConfirmationResult> {
  const reply = await interaction.editReply({
    content: options.content,
    embeds: [options.embed],
    components: [
      new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(CONFIRM_BUTTON_ID)
          .setLabel(options.confirmLabel)
          .setStyle(options.confirmStyle),
        new ButtonBuilder()
          .setCustomId(CANCEL_BUTTON_ID)
          .setLabel("Cancelar")
          .setStyle(ButtonStyle.Secondary)
      ),
    ],
  });
  const button = await reply
    .awaitMessageComponent({
      componentType: ComponentType.Button,
      filter: ({ user }) => user.id === interaction.user.id,
      time: CONFIRM_TIMEOUT_MS,
    })
    .catch(() => null);
  if (!button) return "expired";
  await button.deferUpdate();
  return button.customId === CONFIRM_BUTTON_ID ? "confirmed" : "cancelled";
}

/** Si ya hay anuncios en ese canal y horario, pide confirmación. Devuelve false si no hay que programar. */
export async function confirmIfSlotTaken(
  interaction: ChatInputCommandInteraction<"cached" | "raw">,
  slot: AnnouncementSlot
): Promise<boolean> {
  const overlapping = (await fetchGuildAnnouncements(interaction.guildId)).filter((existing) =>
    announcementsOverlap(slot, { ...existing, scheduledAt: new Date(existing.scheduledAt) })
  );
  if (overlapping.length === 0) return true;

  const result = await askConfirmation(interaction, {
    content: "⚠️ Ya hay un anuncio programado en ese canal y horario. ¿Querés programar este también?",
    embed: buildAnnouncementsEmbed("Ya programado", overlapping),
    confirmLabel: "Programar igual",
    confirmStyle: ButtonStyle.Primary,
  });
  if (result === "confirmed") return true;
  await interaction.editReply({
    content:
      result === "expired"
        ? "No hubo respuesta: el anuncio nuevo no se programó."
        : "Cancelado: el anuncio nuevo no se programó.",
    embeds: [],
    components: [],
  });
  return false;
}

export async function handleListAnnouncements(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  if (!interaction.inGuild()) {
    await interaction.reply({
      content: "Este comando solo funciona dentro de un servidor.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const announcements = await fetchGuildAnnouncements(interaction.guildId);
    if (announcements.length === 0) {
      await interaction.editReply("No hay anuncios programados.");
      return;
    }
    await interaction.editReply({
      embeds: [
        buildAnnouncementsEmbed(`Anuncios programados (${announcements.length})`, announcements),
      ],
    });
  } catch (err) {
    log.commands.error(
      { err, command: interaction.commandName, userId: interaction.user.id },
      "command failed"
    );
    await interaction.editReply("Error consultando los anuncios programados.");
  }
}

export async function handleDeleteAnnouncement(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  if (!interaction.inGuild()) {
    await interaction.reply({
      content: "Este comando solo funciona dentro de un servidor.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const id = interaction.options.getString("anuncio", true);
    const announcement = (await fetchGuildAnnouncements(interaction.guildId)).find(
      (candidate) => candidate.id === id
    );
    if (!announcement) {
      await interaction.editReply("No encontré ese anuncio. Elegilo de la lista que aparece al escribir.");
      return;
    }

    const result = await askConfirmation(interaction, {
      content: "¿Borrar este anuncio programado? No se puede deshacer.",
      embed: buildAnnouncementsEmbed("Anuncio a borrar", [announcement]),
      confirmLabel: "Borrar",
      confirmStyle: ButtonStyle.Danger,
    });
    let content = "Cancelado: el anuncio sigue programado.";
    if (result === "expired") content = "No hubo respuesta: el anuncio sigue programado.";
    if (result === "confirmed") {
      const deleted = await deleteAnnouncement(id, interaction.guildId);
      content = deleted ? "Anuncio borrado. No se va a volver a enviar." : "Ese anuncio ya no existía.";
      log.commands.info(
        { command: interaction.commandName, userId: interaction.user.id, announcementId: id, deleted },
        "scheduled announcement delete requested"
      );
    }
    await interaction.editReply({ content, embeds: [], components: [] });
  } catch (err) {
    log.commands.error(
      { err, command: interaction.commandName, userId: interaction.user.id },
      "command failed"
    );
    await interaction.editReply({
      content: "Error borrando el anuncio programado.",
      embeds: [],
      components: [],
    });
  }
}

export async function handleAnnouncementAutocomplete(
  interaction: AutocompleteInteraction,
  client: Client
): Promise<void> {
  try {
    if (!interaction.inGuild()) {
      await interaction.respond([]);
      return;
    }
    const query = interaction.options.getFocused().toLowerCase();
    const options = (await fetchGuildAnnouncements(interaction.guildId))
      .map((announcement) => {
        const channel = client.channels.cache.get(announcement.channelId);
        const channelName = channel && "name" in channel ? `#${channel.name}` : "canal desconocido";
        const label = `${describeSchedule(announcement)} · ${channelName} · ${describeContent(announcement, 80)}`;
        return { name: truncate(label, AUTOCOMPLETE_NAME_MAX_LENGTH), value: announcement.id };
      })
      .filter(({ name }) => name.toLowerCase().includes(query));
    await interaction.respond(options.slice(0, MAX_LISTED));
  } catch (err) {
    log.commands.error(
      { err, command: interaction.commandName, userId: interaction.user.id },
      "autocomplete failed"
    );
  }
}
