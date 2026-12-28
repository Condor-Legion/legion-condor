import type { Client } from "discord.js";
import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  DiscordAPIError,
  MessageFlags,
  PermissionFlagsBits,
  AttachmentBuilder,
  EmbedBuilder,
  type ButtonInteraction,
  type Message,
  type ChatInputCommandInteraction,
  type Role,
  type TextBasedChannel,
} from "discord.js";
import { config } from "../config";
import { log } from "../logger";
import { AttachmentCopyError, copyMessageAttachments } from "../lib/announcementAttachments";
import { createAnnouncement } from "../lib/announcementsApi";
import { getDayInGmt3 } from "../lib/announcementSchedule";
import { renderBirthdayAnnouncementMessage } from "../lib/birthdayAnnouncementMessage";
import type { BirthdayButtonPayload } from "../lib/birthdayButtons";
import { syncMembers, syncRoster } from "../lib/sync";
import { buildSetupActionRow } from "../tickets";
import { confirmIfSlotTaken } from "./announcements";

const GMT3 = "-03:00";
const GULAG_PAGE_SIZE = 20;
const GULAG_PAGE_BUTTON_PREFIX = "gulag_page";
const DISCORD_MESSAGE_MAX_LENGTH = 2000;
const TEMPORARY_ROLE_LIST_LIMIT = 25;
const TEMPORARY_ROLE_PAGE_SIZE = 10;
const TEMPORARY_ROLE_PAGE_BUTTON_PREFIX = "temporary_roles_page";
const DAY_NAMES: Record<string, number> = {
  domingo: 0,
  dom: 0,
  lunes: 1,
  lun: 1,
  martes: 2,
  mar: 2,
  miercoles: 3,
  miércoles: 3,
  mie: 3,
  mié: 3,
  jueves: 4,
  jue: 4,
  viernes: 5,
  vie: 5,
  sabado: 6,
  sábado: 6,
  sab: 6,
  sáb: 6,
};

type MyRankApiResponse = {
  member: { id: string; discordId: string; displayName: string };
  period: "7d" | "30d" | "all";
  aggregate: {
    kills: number;
    deaths: number;
    score: number;
    matches: number;
    combat: number;
    offense: number;
    defense: number;
    support: number;
    killDeathRatio: number;
  };
  averages: {
    killsPerMinute: number;
    deathsPerMinute: number;
    scorePerMatch: number;
    combatPerMatch: number;
    offensePerMatch: number;
    defensePerMatch: number;
    supportPerMatch: number;
  };
  lastUsedProviderId: string | null;
};

type LastEventsApiResponse = {
  member: { id: string; discordId: string; displayName: string };
  period: "7d" | "30d" | "all";
  events: Array<{
    importId: string;
    eventId: string | null;
    title: string;
    eventDate: string | null;
    importedAt: string;
    gameId: string;
    sourceUrl: string;
    aggregate: {
      kills: number;
      deaths: number;
      score: number;
      combat: number;
      offense: number;
      defense: number;
      support: number;
      killDeathRatio: number;
    };
    averages: {
      killsPerMinute: number;
      deathsPerMinute: number;
      killDeathRatio: number;
    };
  }>;
};

type GulagApiResponse = {
  generatedAt: string;
  inactivityDays: number;
  totalMembersEvaluated: number;
  gulag: Array<{
    memberId: string;
    discordId: string;
    displayName: string;
    joinedAt: string | null;
    tenureDays: number | null;
    eventsWithoutPlay: number;
    lastPlayedAt: string | null;
    daysWithoutPlay: number | null;
    status: "GULAG";
  }>;
};

type LeaderboardApiResponse = {
  leaderboard: Array<{
    memberId: string;
    discordId: string;
    displayName: string;
    matches: number;
    kills: number;
    deaths: number;
    score: number;
    combat: number;
    offense: number;
    defense: number;
    support: number;
    kdr: number;
    value: number;
  }>;
  metric: string;
  periodStart: string | null;
};

type MembersReportApiResponse = {
  generatedAt: string;
  totalMembers: number;
  rows: Array<{
    memberId: string;
    discordId: string;
    id: string | null;
    displayName: string;
    joinedAt: string | null;
    birthday: string | null;
    tenureDays: number | null;
    eventsParticipated: number;
    kills: number;
    deaths: number;
    avgKillDeathRatio: number;
    avgCombat: number;
    avgOffense: number;
    avgDefense: number;
    avgSupport: number;
    avgDeathsPerMinute: number;
    lastPlayedAt: string | null;
  }>;
};

type MemberByDiscordApiResponse = {
  member: {
    displayName: string;
    birthday: string | null;
    gameAccounts: Array<{
      provider: "STEAM" | "EPIC" | "XBOX_PASS";
      providerId: string;
    }>;
  };
};

type MemberGameAccount =
  MemberByDiscordApiResponse["member"]["gameAccounts"][number];

function formatInt(value: number): string {
  return new Intl.NumberFormat("es-AR").format(Math.round(value));
}

function formatFloat(value: number, digits = 2): string {
  return Number.isFinite(value) ? value.toFixed(digits) : "0.00";
}

function describeWindow(
  days: number | null,
  events: number | null,
  fallback = "Histórico"
): string {
  if (typeof days === "number") return `Últimos ${days} días`;
  if (typeof events === "number") return `Últimos ${events} eventos`;
  return fallback;
}

function formatProvider(provider: MemberGameAccount["provider"]): string {
  if (provider === "XBOX_PASS") return "XBOX";
  return provider;
}

function buildRankIdsValue(
  accounts: MemberGameAccount[],
  lastUsedProviderId: string | null
): string {
  if (accounts.length === 0) {
    return lastUsedProviderId
      ? `Última usada (stats): \`${lastUsedProviderId}\``
      : "No vinculado";
  }

  const orderedAccounts = [...accounts].sort(
    (a, b) =>
      Number(b.providerId === lastUsedProviderId) -
      Number(a.providerId === lastUsedProviderId)
  );

  const rows = orderedAccounts.map((account) => {
    const isLastUsed = account.providerId === lastUsedProviderId;
    return `${formatProvider(account.provider)}: \`${account.providerId}\`${isLastUsed ? " (última usada)" : ""}`;
  });

  if (
    lastUsedProviderId &&
    !accounts.some((account) => account.providerId === lastUsedProviderId)
  ) {
    rows.unshift(`Última usada (stats): \`${lastUsedProviderId}\``);
  }

  return rows.join("\n");
}

function formatDiscordTimestamp(iso: string): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) return "Fecha no disponible";
  return `<t:${Math.floor(parsed / 1000)}:f>`;
}

function truncateFieldValue(value: string, max = 1024): string {
  if (value.length <= max) return value;
  return `${value.slice(0, max - 3)}...`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function formatDateLocal(iso: string | null): string {
  if (!iso) return "N/D";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "N/D";
  return date.toLocaleDateString("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
  });
}

function formatBirthdayValue(value: string | null): string {
  if (!value) return "No registrado";
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return value;
  return `${match[3]}/${match[2]}/${match[1]}`;
}

function formatDateTimeLocal(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "N/D";
  return date.toLocaleString("es-AR", {
    timeZone: "America/Argentina/Buenos_Aires",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

function padTableCell(value: string, width: number): string {
  const normalized = value.replace(/\s+/g, " ").trim();
  const chars = Array.from(normalized);
  const safe =
    chars.length > width
      ? `${chars.slice(0, Math.max(0, width - 3)).join("")}...`
      : normalized;
  return safe.padEnd(width, " ");
}

function buildAccountsSummary(
  displayName: string,
  accounts: MemberGameAccount[]
): string {
  if (accounts.length === 0) return "No hay cuentas vinculadas.";

  return accounts
    .map(
      (account) =>
        `Usuario: **${displayName}** | Plataforma: **${formatProvider(
          account.provider
        )}** | ID: \`${account.providerId}\``
    )
    .join("\n");
}

function parseDiasSemana(value: string): string {
  const days = value
    .toLowerCase()
    .split(/[\s,]+/)
    .map((d) => DAY_NAMES[d.trim()])
    .filter((n) => n !== undefined);
  return [...new Set(days)].sort((a, b) => a - b).join(",");
}

function nextScheduledAt(
  hora: string,
  recurrenceDays: string,
  fromDate?: string
): Date {
  const [h, m] = hora.split(":").map(Number);
  const hour = Number.isFinite(h) ? h : 12;
  const minute = Number.isFinite(m) ? m : 0;
  const timePart = `${hour.toString().padStart(2, "0")}:${minute.toString().padStart(2, "0")}:00`;
  const days = recurrenceDays.split(",").map(Number);
  const now = new Date();

  const todayStr = now.toLocaleDateString("en-CA", {
    timeZone: "America/Argentina/Buenos_Aires",
  });
  const [y, mo, d] = todayStr.split("-").map(Number);
  const base = new Date(y, mo - 1, d);

  for (let i = 0; i <= 8; i++) {
    const d2 = new Date(base);
    d2.setDate(d2.getDate() + i);
    const dateStr =
      d2.getFullYear() +
      "-" +
      (d2.getMonth() + 1).toString().padStart(2, "0") +
      "-" +
      d2.getDate().toString().padStart(2, "0");
    const candidate = new Date(`${dateStr}T${timePart}${GMT3}`);
    const dayOfWeek = getDayInGmt3(candidate);
    if (!days.includes(dayOfWeek)) continue;
    if (fromDate && dateStr < fromDate) continue;
    if (candidate.getTime() > now.getTime()) return candidate;
  }
  const nextWeek = new Date(base);
  nextWeek.setDate(nextWeek.getDate() + 7);
  const dateStr =
    nextWeek.getFullYear() +
    "-" +
    (nextWeek.getMonth() + 1).toString().padStart(2, "0") +
    "-" +
    nextWeek.getDate().toString().padStart(2, "0");
  return new Date(`${dateStr}T${timePart}${GMT3}`);
}

/** Embeds de tipo "image" son las vistas previas automaticas; si hay adjuntos, no los copiamos para no duplicar la imagen. */
function embedsToCopy(message: Message): unknown[] {
  const hasAttachments = message.attachments.size > 0;
  return message.embeds
    .filter((e) => {
      const type = (e as { data?: { type?: string }; type?: string }).data?.type ?? (e as { type?: string }).type;
      if (hasAttachments && type === "image") return false;
      return true;
    })
    .map((e) => e.toJSON());
}

async function fetchAttachmentFiles(
  message: Message
): Promise<AttachmentBuilder[]> {
  const files: AttachmentBuilder[] = [];
  for (const [, att] of message.attachments) {
    try {
      const res = await fetch(att.url);
      if (!res.ok) continue;
      const buf = Buffer.from(await res.arrayBuffer());
      const name = att.name ?? "attachment";
      files.push(new AttachmentBuilder(buf, { name }));
    } catch {
      // skip failed attachment
    }
  }
  return files;
}

export async function handleSyncMembers(
  interaction: ChatInputCommandInteraction,
  _client: Client
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: "Este comando solo funciona dentro de un servidor.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const count = await syncMembers(_client, interaction.guildId);
    await interaction.editReply(`Sincronizados ${count} miembros.`);
  } catch (error) {
    log.commands.error({ err: error, command: "sync-miembros", userId: interaction.user.id }, "command failed");
    await interaction.editReply("Error sincronizando miembros.");
  }
}

export async function handleSyncRoster(
  interaction: ChatInputCommandInteraction,
  client: Client
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: "Este comando solo funciona dentro de un servidor.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const count = await syncRoster(client, interaction.guildId);
    await interaction.editReply(`Roster sincronizado: ${count} miembros.`);
  } catch (error) {
    log.commands.error({ err: error, command: "sync-roster", userId: interaction.user.id }, "command failed");
    const message =
      error instanceof Error ? error.message : "Error sincronizando roster.";
    await interaction.editReply(message);
  }
}

export async function handleBirthdayButton(
  interaction: ButtonInteraction,
  payload: BirthdayButtonPayload
): Promise<void> {
  if (interaction.user.id !== payload.discordId) {
    if (interaction.inGuild()) {
      await interaction.reply({
        content: "Este boton no corresponde a tu usuario.",
        flags: MessageFlags.Ephemeral,
      });
    } else {
      await interaction.reply("Este boton no corresponde a tu usuario.");
    }
    return;
  }

  if (payload.action === "cancel") {
    await interaction.update({
      content: "Actualizacion de cumpleaños cancelada.",
      components: [],
    });
    return;
  }

  await interaction.deferUpdate();
  try {
    const response = await fetch(
      `${config.apiUrl}/api/discord/members/${interaction.user.id}/birthday`,
      {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "x-bot-api-key": config.botApiKey,
        },
        body: JSON.stringify({ birthday: payload.birthday }),
      }
    );

    if (response.status === 404) {
      await interaction.editReply({
        content:
          "No encontramos tu registro en DiscordMember. Ejecuta /sync-miembros y reintenta.",
        components: [],
      });
      return;
    }

    if (!response.ok) {
      const text = await response.text();
      await interaction.editReply({
        content: `No se pudo actualizar el cumpleaños (${response.status}). ${text}`,
        components: [],
      });
      return;
    }

    const data = (await response.json()) as { birthday: string };
    await interaction.editReply({
      content: `Cumpleaños actualizado a **${formatBirthdayValue(data.birthday)}**.`,
      components: [],
    });
  } catch (error) {
    log.commands.error({ err: error, command: "birthday-button", userId: interaction.user.id }, "command failed");
    await interaction.editReply({
      content: "Error actualizando tu cumpleaños.",
      components: [],
    });
  }
}

export async function handleCreateAccount(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: "Este comando solo funciona dentro de un servidor.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const isAdmin =
    interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ??
    false;
  if (!isAdmin) {
    await interaction.reply({
      content: "Solo administradores pueden usar este comando.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const provider = interaction.options.getString("provider", true);
  const providerId = interaction.options.getString("id", true);
  const targetUser = interaction.options.getUser("usuario", true);

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  try {
    const guildMember = await interaction.guild?.members
      .fetch(targetUser.id)
      .catch(() => null);
    const roles = guildMember
      ? guildMember.roles.cache
          .filter((role) => role.id !== interaction.guildId)
          .map((role) => ({ id: role.id, name: role.name }))
      : undefined;

    const res = await fetch(`${config.apiUrl}/api/discord/account-requests`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-bot-api-key": config.botApiKey,
      },
      body: JSON.stringify({
        discordId: targetUser.id,
        provider,
        providerId,
        username: targetUser.username,
        nickname: guildMember?.nickname ?? null,
        joinedAt: guildMember?.joinedAt?.toISOString() ?? null,
        roles,
      }),
    });

    if (res.status === 404) {
      await interaction.editReply(
        "Ese usuario no está en el roster. Ejecutá /sync-roster o /sync-miembros antes."
      );
      return;
    }
    if (res.status === 409) {
      await interaction.editReply("Esa cuenta ya existe.");
      return;
    }
    if (!res.ok) {
      const text = await res.text();
      await interaction.editReply(
        `Error creando cuenta: ${res.status} ${text}`
      );
      return;
    }

    await interaction.editReply(
      `Cuenta creada correctamente para <@${targetUser.id}>.`
    );
  } catch (error) {
    log.commands.error({ err: error, command: "crear-cuenta", userId: interaction.user.id }, "command failed");
    await interaction.editReply("Error creando cuenta.");
  }
}

export async function handleTemporaryRoleGrant(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: "Este comando solo funciona dentro de un servidor.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const canManageRoles =
    interaction.memberPermissions?.has(PermissionFlagsBits.ManageRoles) ?? false;
  if (!canManageRoles) {
    await interaction.reply({
      content: "Necesitas permiso para administrar roles.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const targetUser = interaction.options.getUser("usuario", true);
  const selectedRole = interaction.options.getRole("rol", true);
  const days = interaction.options.getInteger("cantidad_de_dias", true);

  if (!("position" in selectedRole)) {
    await interaction.reply({
      content: "Solo se pueden asignar roles del servidor.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  try {
    const guild = interaction.guild;
    if (!guild) {
      await interaction.editReply("No se pudo determinar el servidor.");
      return;
    }

    const role = selectedRole as Role;
    const targetMember = await guild.members.fetch(targetUser.id).catch(() => null);
    const actorMember = await guild.members.fetch(interaction.user.id).catch(() => null);

    if (!targetMember) {
      await interaction.editReply("No se pudo encontrar a ese miembro en el servidor.");
      return;
    }

    if (!actorMember) {
      await interaction.editReply("No se pudo validar tu miembro del servidor.");
      return;
    }

    const botMember = guild.members.me ?? (await guild.members.fetchMe().catch(() => null));
    if (!botMember) {
      await interaction.editReply("No se pudo determinar los permisos del bot.");
      return;
    }

    if (role.id === guild.id) {
      await interaction.editReply("No se puede asignar el rol @everyone.");
      return;
    }

    if (role.managed) {
      await interaction.editReply("Ese rol es administrado por una integración y no se puede asignar manualmente.");
      return;
    }

    if (botMember.roles.highest.position <= role.position) {
      await interaction.editReply("No puedo asignar ese rol porque está por encima de mi rol más alto.");
      return;
    }

    if (actorMember.roles.highest.position <= role.position) {
      await interaction.editReply("No puedes asignar un rol igual o superior a tu rol más alto.");
      return;
    }

    const expiresAt = new Date(Date.now() + days * 24 * 60 * 60 * 1000);
    const alreadyHadRole = targetMember.roles.cache.has(role.id);

    await targetMember.roles.add(role, `Rol temporal por ${days} día(s) asignado por ${interaction.user.tag}`);

    const response = await fetch(`${config.apiUrl}/api/discord/temporary-roles`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-bot-api-key": config.botApiKey,
      },
      body: JSON.stringify({
        guildId: interaction.guildId,
        userId: targetUser.id,
        roleId: role.id,
        assignedById: interaction.user.id,
        expiresAt: expiresAt.toISOString(),
      }),
    });

    if (!response.ok) {
      if (!alreadyHadRole) {
        await targetMember.roles.remove(
          role,
          "Revirtiendo asignacion temporal: no se pudo persistir el vencimiento",
        ).catch(() => null);
      }
      const text = await response.text();
      await interaction.editReply(`No se pudo guardar el vencimiento del rol: ${response.status} ${text}`);
      return;
    }

    const expiresAtLabel = formatDateTimeLocal(expiresAt.toISOString());
    await interaction.editReply(
      alreadyHadRole
        ? `Se renovó el vencimiento de <@&${role.id}> para <@${targetUser.id}> hasta ${expiresAtLabel}.`
        : `Se asignó <@&${role.id}> a <@${targetUser.id}> hasta ${expiresAtLabel}.`
    );
  } catch (error) {
    log.commands.error({ err: error, command: "dar-rol", userId: interaction.user.id }, "command failed");
    await interaction.editReply("Error asignando el rol temporal.");
  }
}

type TemporaryRoleGrantListItem = {
  userId: string;
  roleId: string;
  assignedById: string | null;
  expiresAt: string;
  createdAt: string;
};

function buildTemporaryRolePageCustomId(page: number, roleId: string): string {
  return `${TEMPORARY_ROLE_PAGE_BUTTON_PREFIX}:${page}:${roleId || "all"}`;
}

function parseTemporaryRolePageCustomId(customId: string): { page: number; roleId: string } | null {
  const [prefix, pageRaw, roleId = "all"] = customId.split(":");
  const page = Number(pageRaw);
  if (prefix !== TEMPORARY_ROLE_PAGE_BUTTON_PREFIX || !Number.isInteger(page) || page < 1) return null;
  return { page, roleId: roleId === "all" ? "" : roleId };
}

function buildTemporaryRolePagination(page: number, totalPages: number, roleId: string) {
  if (totalPages <= 1) return [];
  return [new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder().setCustomId(buildTemporaryRolePageCustomId(Math.max(1, page - 1), roleId)).setLabel("< Anterior").setStyle(ButtonStyle.Secondary).setDisabled(page <= 1),
    new ButtonBuilder().setCustomId("temporary_roles_page_info").setLabel(`Página ${page}/${totalPages}`).setStyle(ButtonStyle.Primary).setDisabled(true),
    new ButtonBuilder().setCustomId(buildTemporaryRolePageCustomId(Math.min(totalPages, page + 1), roleId)).setLabel("Siguiente >").setStyle(ButtonStyle.Secondary).setDisabled(page >= totalPages),
  )];
}

function renderTemporaryRoleList(
  grants: TemporaryRoleGrantListItem[],
  client: Client,
  guildId: string,
  memberNames: Map<string, string>,
  requestedPage: number,
  selectedRoleId: string
): { content: string; page: number; totalPages: number } {
  const totalPages = Math.max(1, Math.ceil(grants.length / TEMPORARY_ROLE_PAGE_SIZE));
  const page = Math.min(Math.max(requestedPage, 1), totalPages);
  const rows = grants.slice((page - 1) * TEMPORARY_ROLE_PAGE_SIZE, page * TEMPORARY_ROLE_PAGE_SIZE);
  const guild = client.guilds.cache.get(guildId);
  const dateFormat = new Intl.DateTimeFormat("es-AR", { timeZone: "America/Argentina/Buenos_Aires", dateStyle: "short", timeStyle: "short" });
  const table = rows.map((grant) => {
    const role = guild?.roles.cache.get(grant.roleId);
    const remainingMs = Math.max(0, new Date(grant.expiresAt).getTime() - Date.now());
    const remainingHours = Math.floor(remainingMs / 3_600_000);
    const remaining = remainingHours >= 24 ? `${Math.floor(remainingHours / 24)}d ${remainingHours % 24}h` : `${remainingHours}h`;
    const assignedBy = grant.assignedById === "BOT" ? "Bot" : grant.assignedById ? `<@${grant.assignedById}>` : "Desconocido";
    return [
      padTableCell((memberNames.get(grant.userId) ?? `<@${grant.userId}>`).slice(0, 20), 20),
      padTableCell((role?.name ?? grant.roleId).slice(0, 18), 18),
      padTableCell(remaining, 7),
      assignedBy,
    ].join(" ");
  });
  const header = [padTableCell("Miembro", 20), padTableCell("Rol", 18), padTableCell("Resta", 7), "Asignado"].join(" ");
  return {
    page,
    totalPages,
    content: [
      `**Roles temporales activos** (${grants.length})`,
      `Página: **${page}/${totalPages}**`,
      "```",
      [header, "-".repeat(header.length), ...table].join("\n"),
      "```",
      `Mostrando ${((page - 1) * TEMPORARY_ROLE_PAGE_SIZE) + 1}-${Math.min(page * TEMPORARY_ROLE_PAGE_SIZE, grants.length)} de ${grants.length}.`,
      `Vencimientos: horario Argentina (GMT-3).`,
    ].join("\n"),
  };
}

async function resolveTemporaryRoleMemberNames(
  client: Client,
  guildId: string,
  grants: TemporaryRoleGrantListItem[]
): Promise<Map<string, string>> {
  const guild = await client.guilds.fetch(guildId);
  const names = new Map<string, string>();
  await Promise.all(Array.from(new Set(grants.map((grant) => grant.userId))).map(async (userId) => {
    const member = guild.members.cache.get(userId) ?? await guild.members.fetch(userId).catch(() => null);
    if (member) names.set(userId, member.displayName);
  }));
  return names;
}

export async function handleTemporaryRoleList(
  interaction: ChatInputCommandInteraction,
  client: Client
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({ content: "Este comando solo funciona dentro de un servidor." });
    return;
  }

  await interaction.deferReply();
  const selectedRole = interaction.options.getRole("rol");
  const roleQuery = selectedRole ? `&roleId=${encodeURIComponent(selectedRole.id)}` : "";

  try {
    const response = await fetch(
      `${config.apiUrl}/api/discord/temporary-roles?guildId=${encodeURIComponent(interaction.guildId)}${roleQuery}`,
      { headers: { "x-bot-api-key": config.botApiKey } }
    );
    if (!response.ok) {
      await interaction.editReply("No se pudieron consultar los roles temporales.");
      return;
    }

    const grants = (await response.json()) as TemporaryRoleGrantListItem[];
    if (grants.length === 0) {
      await interaction.editReply(selectedRole
        ? `No hay asignaciones temporales activas para ${selectedRole}.`
        : "No hay asignaciones temporales activas.");
      return;
    }

    const guild = await client.guilds.fetch(interaction.guildId).catch(() => null);
    if (!guild) {
      await interaction.editReply("No se pudo consultar el servidor.");
      return;
    }
    const memberNames = await resolveTemporaryRoleMemberNames(client, guild.id, grants);
    const rendered = renderTemporaryRoleList(grants, client, guild.id, memberNames, 1, selectedRole?.id ?? "");
    await interaction.editReply({
      content: rendered.content,
      components: buildTemporaryRolePagination(rendered.page, rendered.totalPages, selectedRole?.id ?? ""),
    });
  } catch (error) {
    log.commands.error({ err: error, command: "ver-rol", userId: interaction.user.id }, "command failed");
    await interaction.editReply("Error consultando los roles temporales.");
  }
}

export async function handleTemporaryRolePageButton(
  interaction: ButtonInteraction,
  client: Client
): Promise<void> {
  const parsed = parseTemporaryRolePageCustomId(interaction.customId);
  if (!parsed || !interaction.guildId) {
    await interaction.reply({ content: "Botón de paginación inválido.", flags: MessageFlags.Ephemeral });
    return;
  }
  await interaction.deferUpdate();
  try {
    const roleQuery = parsed.roleId ? `&roleId=${encodeURIComponent(parsed.roleId)}` : "";
    const response = await fetch(`${config.apiUrl}/api/discord/temporary-roles?guildId=${encodeURIComponent(interaction.guildId)}${roleQuery}`, { headers: { "x-bot-api-key": config.botApiKey } });
    if (!response.ok) throw new Error(`temporary roles request failed (${response.status})`);
    const grants = await response.json() as TemporaryRoleGrantListItem[];
    const memberNames = await resolveTemporaryRoleMemberNames(client, interaction.guildId, grants);
    const rendered = renderTemporaryRoleList(grants, client, interaction.guildId, memberNames, parsed.page, parsed.roleId);
    await interaction.editReply({ content: rendered.content, components: buildTemporaryRolePagination(rendered.page, rendered.totalPages, parsed.roleId) });
  } catch (error) {
    log.commands.error({ err: error, command: "ver-rol-pagination", userId: interaction.user.id }, "command failed");
    await interaction.editReply({ content: "Error consultando los roles temporales.", components: [] });
  }
}

export async function handleSetupTickets(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: "Este comando solo funciona dentro de un servidor.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  if (!interaction.channel || !interaction.channel.isTextBased()) {
    await interaction.reply({
      content: "No se pudo determinar el canal actual.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });
  await interaction.channel.send({
    content:
      "Presioná el botón para crear tu ticket de ingreso a la Legión Cóndor.",
    components: [buildSetupActionRow()],
  });
  await interaction.editReply("Mensaje de tickets enviado.");
}

export async function handleMyRank(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  const days = interaction.options.getInteger("dias");
  const events = interaction.options.getInteger("eventos");
  if (days !== null && events !== null) {
    await interaction.reply({
      content: "Usá solo una opción: `dias` o `eventos`.",
    });
    return;
  }

  const query = new URLSearchParams();
  if (days !== null) query.set("days", String(days));
  if (events !== null) query.set("events", String(events));

  await interaction.deferReply();

  try {
    const suffix = query.size > 0 ? `?${query.toString()}` : "";
    const [rankRes, memberRes] = await Promise.all([
      fetch(`${config.apiUrl}/api/stats/myrank/${interaction.user.id}${suffix}`, {
        headers: { "x-bot-api-key": config.botApiKey },
      }),
      fetch(`${config.apiUrl}/api/members/by-discord/${interaction.user.id}`, {
        headers: { "x-bot-api-key": config.botApiKey },
      }),
    ]);

    if (rankRes.status === 404) {
      await interaction.editReply(
        "No encontramos tu cuenta en el roster o todavía no tenés stats vinculadas."
      );
      return;
    }

    if (!rankRes.ok) {
      const text = await rankRes.text();
      await interaction.editReply(
        `No se pudieron obtener tus stats (${rankRes.status}). ${text}`
      );
      return;
    }

    const data = (await rankRes.json()) as MyRankApiResponse;
    const aggregate = data.aggregate;
    const averages = data.averages;
    const windowLabel = describeWindow(days, events, "Histórico");
    const memberData = memberRes.ok
      ? ((await memberRes.json()) as MemberByDiscordApiResponse)
      : null;
    const idValue = memberData
      ? buildRankIdsValue(memberData.member.gameAccounts, data.lastUsedProviderId)
      : data.lastUsedProviderId
      ? `Última usada (stats): \`${data.lastUsedProviderId}\``
      : "No vinculado";
    const embed = new EmbedBuilder()
      .setColor(0xe74c3c)
      .setTitle("📊 Tu resumen en el clan")
      .setDescription(
        `Aquí tenés el resumen de tu desempeño.\nVentana: **${windowLabel}**`
      )
      .addFields(
        {
          name: "📛 Usuario",
          value: data.member.displayName,
          inline: true,
        },
        {
          name: "🆔 ID",
          value: truncateFieldValue(idValue),
          inline: true,
        },
        {
          name: "📅 Eventos Participados",
          value: formatInt(aggregate.matches),
          inline: false,
        },
        {
          name: "🔫 Estadísticas",
          value: [
            `Kills: **${formatInt(aggregate.kills)}**`,
            `Deaths: **${formatInt(aggregate.deaths)}**`,
            `K.p.m avg: **${formatFloat(averages.killsPerMinute)}**`,
            `K/D avg: **${formatFloat(aggregate.killDeathRatio)}**`,
          ].join("\n"),
          inline: true,
        },
        {
          name: "\u200B",
          value: "\u200B",
          inline: true,
        },
        {
          name: "🎯 Puntos Promedio",
          value: [
            `Combate: **${formatInt(averages.combatPerMatch)}**`,
            `Ataque: **${formatInt(averages.offensePerMatch)}**`,
            `Defensa: **${formatInt(averages.defensePerMatch)}**`,
            `Soporte: **${formatInt(averages.supportPerMatch)}**`,
          ].join("\n"),
          inline: true,
        }
      )
      .setTimestamp(new Date());

    await interaction.editReply({ embeds: [embed] });
  } catch (error) {
    log.commands.error({ err: error, command: "mi-rank", userId: interaction.user.id }, "command failed");
    await interaction.editReply("Error consultando tus stats.");
  }
}

export async function handleMyAccount(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  await interaction.deferReply();

  try {
    const [rankRes, memberRes, lastEventRes] = await Promise.all([
      fetch(`${config.apiUrl}/api/stats/myrank/${interaction.user.id}`, {
        headers: { "x-bot-api-key": config.botApiKey },
      }),
      fetch(`${config.apiUrl}/api/members/by-discord/${interaction.user.id}`, {
        headers: { "x-bot-api-key": config.botApiKey },
      }),
      fetch(
        `${config.apiUrl}/api/stats/last-events/${interaction.user.id}?events=1`,
        {
          headers: { "x-bot-api-key": config.botApiKey },
        }
      ),
    ]);

    if (rankRes.status === 404 || memberRes.status === 404) {
      await interaction.editReply(
        "No encontramos tu cuenta en el roster o todavía no tenés stats vinculadas."
      );
      return;
    }

    if (!rankRes.ok) {
      const text = await rankRes.text();
      await interaction.editReply(
        `No se pudieron obtener tus stats (${rankRes.status}). ${text}`
      );
      return;
    }

    if (!memberRes.ok) {
      const text = await memberRes.text();
      await interaction.editReply(
        `No se pudieron obtener tus cuentas (${memberRes.status}). ${text}`
      );
      return;
    }

    const statsData = (await rankRes.json()) as MyRankApiResponse;
    const memberData = (await memberRes.json()) as MemberByDiscordApiResponse;
    const lastEventsData = lastEventRes.ok
      ? ((await lastEventRes.json()) as LastEventsApiResponse)
      : null;
    const lastEvent = lastEventsData?.events[0] ?? null;

    const accountsSummary = buildAccountsSummary(
      statsData.member.displayName,
      memberData.member.gameAccounts
    );

    const recentActivity = lastEvent
      ? [
          `Evento: **${lastEvent.title}**`,
          `Kills: **${formatInt(lastEvent.aggregate.kills)}** | Deaths: **${formatInt(lastEvent.aggregate.deaths)}**`,
          `Importado: ${formatDiscordTimestamp(lastEvent.importedAt)}`,
        ].join("\n")
      : "No hay eventos recientes registrados.";

    const averages = statsData.averages;
    const aggregate = statsData.aggregate;

    const embed = new EmbedBuilder()
      .setColor(0x1abc9c)
      .setTitle("Mi cuenta")
      .setDescription("Resumen general de tu perfil y estadísticas.")
      .addFields(
        {
          name: "Usuario",
          value: statsData.member.displayName,
          inline: true,
        },
        {
          name: "Discord",
          value: `<@${interaction.user.id}>`,
          inline: true,
        },
        {
          name: "Cumpleaños",
          value: formatBirthdayValue(memberData.member.birthday),
          inline: true,
        },
        {
          name: "Eventos participados",
          value: formatInt(aggregate.matches),
          inline: true,
        },
        {
          name: "Estadísticas generales",
          value: [
            `Kills: **${formatInt(aggregate.kills)}**`,
            `Deaths: **${formatInt(aggregate.deaths)}**`,
            `K.p.m avg: **${formatFloat(averages.killsPerMinute)}**`,
            `K/D avg: **${formatFloat(aggregate.killDeathRatio)}**`,
          ].join("\n"),
          inline: false,
        },
        {
          name: "Cuentas asociadas",
          value: truncateFieldValue(accountsSummary),
          inline: false,
        },
        {
          name: "Actividad reciente",
          value: truncateFieldValue(recentActivity),
          inline: false,
        }
      )
      .setTimestamp(new Date());

    await interaction.editReply({ embeds: [embed] });
  } catch (error) {
    log.commands.error({ err: error, command: "mi-cuenta", userId: interaction.user.id }, "command failed");
    await interaction.editReply("Error consultando tu cuenta.");
  }
}

type GulagRenderResult = {
  content: string;
  currentPage: number;
  totalPages: number;
  hasRows: boolean;
};

function buildGulagPageCustomId(page: number): string {
  return `${GULAG_PAGE_BUTTON_PREFIX}:${page}`;
}

function parseGulagPageCustomId(customId: string): { page: number } | null {
  const [prefix, pageRaw] = customId.split(":");
  if (prefix !== GULAG_PAGE_BUTTON_PREFIX) return null;
  const page = Number(pageRaw);
  if (!Number.isInteger(page) || page < 1) return null;
  return { page };
}

function buildGulagPaginationComponents(
  currentPage: number,
  totalPages: number
): Array<ActionRowBuilder<ButtonBuilder>> {
  if (totalPages <= 1) return [];

  const previousPage = Math.max(1, currentPage - 1);
  const nextPage = Math.min(totalPages, currentPage + 1);

  return [
    new ActionRowBuilder<ButtonBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(buildGulagPageCustomId(previousPage))
        .setLabel("< Anterior")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(currentPage <= 1),
      new ButtonBuilder()
        .setCustomId(`gulag_page_info:${currentPage}:${totalPages}`)
        .setLabel(`Pagina ${currentPage}/${totalPages}`)
        .setStyle(ButtonStyle.Primary)
        .setDisabled(true),
      new ButtonBuilder()
        .setCustomId(buildGulagPageCustomId(nextPage))
        .setLabel("Siguiente >")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(currentPage >= totalPages)
    ),
  ];
}

async function requestGulagData(): Promise<
  { data: GulagApiResponse } | { error: string }
> {
  const response = await fetch(`${config.apiUrl}/api/stats/gulag`, {
    headers: { "x-bot-api-key": config.botApiKey },
  });

  if (!response.ok) {
    const text = await response.text();
    return { error: `No se pudo consultar Gulag (${response.status}). ${text}` };
  }

  return { data: (await response.json()) as GulagApiResponse };
}

function buildGulagContent(
  data: GulagApiResponse,
  requestedPage: number
): GulagRenderResult {
  if (data.totalMembersEvaluated === 0) {
    return {
      content: "No hay miembros activos para evaluar Gulag.",
      currentPage: 1,
      totalPages: 1,
      hasRows: false,
    };
  }

  if (data.gulag.length === 0) {
    return {
      content: `No hay jugadores en Gulag. Evaluados: ${formatInt(
        data.totalMembersEvaluated
      )} | Regla: sin jugar hace ${formatInt(
        data.inactivityDays
      )} dias o mas.`,
      currentPage: 1,
      totalPages: 1,
      hasRows: false,
    };
  }

  const totalPages = Math.max(1, Math.ceil(data.gulag.length / GULAG_PAGE_SIZE));
  const safeRequestedPage = Number.isInteger(requestedPage) ? requestedPage : 1;
  const currentPage = Math.min(Math.max(safeRequestedPage, 1), totalPages);
  const pageStart = (currentPage - 1) * GULAG_PAGE_SIZE;
  const rows = data.gulag.slice(pageStart, pageStart + GULAG_PAGE_SIZE);

  const header = [
    padTableCell("Nick", 20),
    padTableCell("EvSinJugar", 10),
    padTableCell("DiasSin", 8),
    "Estado",
  ].join(" ");

  const separator = "-".repeat(header.length);
  const tableRows = rows.map((row) =>
    [
      padTableCell(row.displayName, 20),
      padTableCell(formatInt(row.eventsWithoutPlay), 10),
      padTableCell(
        row.daysWithoutPlay === null ? "N/D" : formatInt(row.daysWithoutPlay),
        8
      ),
      row.status,
    ].join(" ")
  );

  const table = [header, separator, ...tableRows].join("\n");
  const shownFrom = pageStart + 1;
  const shownTo = pageStart + rows.length;
  const adjustedPageNotice =
    safeRequestedPage !== currentPage
      ? `\nPagina solicitada ${formatInt(
          safeRequestedPage
        )} no existe. Mostrando pagina ${formatInt(currentPage)}.`
      : "";

  const content = [
    `Jugadores evaluados: **${formatInt(
      data.totalMembersEvaluated
    )}** | Regla: **sin jugar hace ${formatInt(
      data.inactivityDays
    )} dias o mas**`,
    `En Gulag: **${formatInt(data.gulag.length)}**`,
    `Pagina: **${formatInt(currentPage)}/${formatInt(totalPages)}**`,
    "```",
    table,
    "```",
    `Mostrando ${formatInt(shownFrom)}-${formatInt(shownTo)} de ${formatInt(
      data.gulag.length
    )} jugadores en Gulag.`,
    adjustedPageNotice,
  ]
    .join("\n")
    .trim();

  return { content, currentPage, totalPages, hasRows: true };
}

export async function handleGulag(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  await interaction.deferReply();

  try {
    const result = await requestGulagData();
    if ("error" in result) {
      await interaction.editReply({ content: result.error, components: [] });
      return;
    }

    const rendered = buildGulagContent(result.data, 1);
    const components = rendered.hasRows
      ? buildGulagPaginationComponents(rendered.currentPage, rendered.totalPages)
      : [];

    await interaction.editReply({
      content: rendered.content,
      components,
    });
  } catch (error) {
    log.commands.error({ err: error, command: "gulag", userId: interaction.user.id }, "command failed");
    await interaction.editReply({
      content: "Error consultando Gulag.",
      components: [],
    });
  }
}

export async function handleGulagPageButton(
  interaction: ButtonInteraction
): Promise<void> {
  const parsed = parseGulagPageCustomId(interaction.customId);
  if (!parsed) {
    await interaction.reply({
      content: "Boton de paginacion invalido.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const isAdmin =
    interaction.memberPermissions?.has(PermissionFlagsBits.Administrator) ??
    false;
  if (!isAdmin) {
    await interaction.reply({
      content: "Solo administradores pueden usar esta paginacion.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  await interaction.deferUpdate();

  try {
    const result = await requestGulagData();
    if ("error" in result) {
      await interaction.editReply({ content: result.error, components: [] });
      return;
    }

    const rendered = buildGulagContent(result.data, parsed.page);
    const components = rendered.hasRows
      ? buildGulagPaginationComponents(rendered.currentPage, rendered.totalPages)
      : [];

    await interaction.editReply({
      content: rendered.content,
      components,
    });
  } catch (error) {
    log.commands.error({ err: error, command: "gulag-pagination", userId: interaction.user.id }, "command failed");
    await interaction.editReply({
      content: "Error consultando Gulag.",
      components: [],
    });
  }
}

export async function handlePrintMembers(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  await interaction.deferReply();

  try {
    const response = await fetch(`${config.apiUrl}/api/stats/members-report`, {
      headers: { "x-bot-api-key": config.botApiKey },
    });

    if (!response.ok) {
      const text = await response.text();
      await interaction.editReply(
        `No se pudo generar el reporte (${response.status}). ${text}`
      );
      return;
    }

    const data = (await response.json()) as MembersReportApiResponse;
    const rowsHtml = data.rows
      .map((row, index) => {
        const joinedAtText = formatDateLocal(row.joinedAt);
        const joinedAtSortValue = row.joinedAt ?? "";
        const birthdayText = formatBirthdayValue(row.birthday);
        const birthdaySortValue = row.birthday ?? "";
        const tenureSortValue = row.tenureDays ?? -1;
        return `
          <tr>
            <td class="rank" data-sort="${index + 1}">${index + 1}</td>
            <td data-sort="${escapeHtml(row.id ?? "")}"><code>${escapeHtml(
              row.id ?? "N/D"
            )}</code></td>
            <td data-sort="${escapeHtml(row.displayName.toLowerCase())}">${escapeHtml(
              row.displayName
            )}</td>
            <td data-sort="${escapeHtml(joinedAtSortValue)}">${escapeHtml(
              joinedAtText
            )}</td>
            <td data-sort="${tenureSortValue}">${
              row.tenureDays === null ? "N/D" : formatInt(row.tenureDays)
            }</td>
            <td data-sort="${escapeHtml(birthdaySortValue)}">${escapeHtml(
              birthdayText
            )}</td>
            <td data-sort="${row.eventsParticipated}">${formatInt(
              row.eventsParticipated
            )}</td>
            <td data-sort="${row.kills}">${formatInt(row.kills)}</td>
            <td data-sort="${row.deaths}">${formatInt(row.deaths)}</td>
            <td data-sort="${row.avgKillDeathRatio}">${formatFloat(
              row.avgKillDeathRatio
            )}</td>
            <td data-sort="${row.avgCombat}">${formatInt(row.avgCombat)}</td>
            <td data-sort="${row.avgOffense}">${formatInt(row.avgOffense)}</td>
            <td data-sort="${row.avgDefense}">${formatInt(row.avgDefense)}</td>
            <td data-sort="${row.avgSupport}">${formatInt(row.avgSupport)}</td>
            <td data-sort="${row.avgDeathsPerMinute}">${formatFloat(
              row.avgDeathsPerMinute
            )}</td>
          </tr>`;
      })
      .join("\n");

    const html = `<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Reporte de Miembros</title>
  <style>
    :root {
      --bg: #0f172a;
      --panel: #111827;
      --line: #2b3648;
      --text: #e5e7eb;
      --muted: #9ca3af;
      --accent: #22c55e;
      --accent-soft: rgba(34, 197, 94, 0.18);
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: "Segoe UI", Tahoma, sans-serif;
      color: var(--text);
      background:
        radial-gradient(1000px 400px at -10% -20%, #1f2937 0%, transparent 65%),
        radial-gradient(1000px 400px at 110% -20%, #0b3b2e 0%, transparent 65%),
        var(--bg);
    }
    .wrap {
      width: min(1800px, calc(100vw - 16px));
      margin: 22px auto;
      padding: 18px;
      background: linear-gradient(180deg, rgba(17,24,39,0.95), rgba(15,23,42,0.95));
      border: 1px solid var(--line);
      border-radius: 14px;
      box-shadow: 0 18px 35px rgba(0,0,0,0.35);
    }
    .top {
      display: flex;
      flex-wrap: wrap;
      gap: 10px 24px;
      align-items: baseline;
      margin-bottom: 14px;
    }
    h1 {
      margin: 0;
      font-size: 22px;
      letter-spacing: 0.3px;
    }
    .badge {
      border: 1px solid var(--accent);
      color: #c8ffd8;
      background: var(--accent-soft);
      border-radius: 999px;
      padding: 4px 10px;
      font-size: 12px;
      text-transform: uppercase;
      letter-spacing: 0.08em;
    }
    .meta {
      color: var(--muted);
      font-size: 13px;
    }
    .toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      justify-content: space-between;
      gap: 10px;
      margin-bottom: 12px;
    }
    .search {
      width: min(100%, 420px);
      border: 1px solid var(--line);
      border-radius: 8px;
      background: rgba(2, 6, 23, 0.75);
      color: var(--text);
      padding: 8px 10px;
      outline: none;
      font-size: 13px;
    }
    .search::placeholder {
      color: var(--muted);
    }
    .table-wrap {
      border: 1px solid var(--line);
      border-radius: 10px;
      overflow-x: auto;
      overflow-y: hidden;
      -webkit-overflow-scrolling: touch;
      background: rgba(2, 6, 23, 0.5);
    }
    table {
      width: 100%;
      border-collapse: collapse;
      min-width: 1180px;
      font-size: 13px;
    }
    thead th {
      position: sticky;
      top: 0;
      z-index: 2;
      background: #0b1220;
      color: #d1d5db;
      border-bottom: 1px solid var(--line);
      text-align: left;
      padding: 10px 12px;
      white-space: nowrap;
    }
    thead th.sortable {
      cursor: pointer;
      user-select: none;
    }
    thead th.sortable::after {
      content: "  ↕";
      color: #64748b;
      font-size: 11px;
    }
    thead th.sort-asc::after {
      content: "  ↑";
      color: #cbd5e1;
    }
    thead th.sort-desc::after {
      content: "  ↓";
      color: #cbd5e1;
    }
    tbody td {
      border-bottom: 1px solid rgba(43,54,72,0.6);
      padding: 9px 12px;
      white-space: nowrap;
    }
    tbody tr:nth-child(even) {
      background: rgba(255,255,255,0.02);
    }
    tbody tr:hover {
      background: rgba(34,197,94,0.08);
    }
    code {
      color: #cfe3ff;
      background: rgba(99,102,241,0.15);
      padding: 2px 6px;
      border-radius: 6px;
      font-family: Consolas, "Courier New", monospace;
      font-size: 12px;
      overflow-wrap: anywhere;
      word-break: break-word;
    }
    @media (max-width: 960px) {
      .wrap {
        width: calc(100vw - 12px);
        margin: 8px auto;
        padding: 12px;
        border-radius: 12px;
      }
      .top {
        gap: 8px 12px;
        margin-bottom: 10px;
      }
      h1 {
        font-size: 18px;
      }
      .badge {
        padding: 3px 8px;
        font-size: 11px;
      }
      .meta {
        font-size: 12px;
      }
      .toolbar {
        flex-direction: column;
        align-items: stretch;
      }
      .search {
        width: 100%;
      }
      table {
        min-width: 860px;
        font-size: 12px;
      }
      thead th,
      tbody td {
        padding: 8px 9px;
      }
    }
    @media (max-width: 560px) {
      body {
        background: var(--bg);
      }
      .wrap {
        width: calc(100vw - 8px);
        margin: 4px auto;
        padding: 10px;
      }
      table {
        min-width: 760px;
        font-size: 11px;
      }
    }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="top">
      <h1>Reporte de Miembros</h1>
      <span class="badge">Roster</span>
      <span class="meta">Total miembros: <strong>${formatInt(data.totalMembers)}</strong></span>
      <span class="meta">Generado: <strong>${escapeHtml(
        formatDateTimeLocal(data.generatedAt)
      )}</strong></span>
    </div>
    <div class="toolbar">
      <input
        id="members-search"
        class="search"
        type="search"
        placeholder="Buscar en todas las columnas..."
      />
      <span class="meta">Mostrando: <strong id="members-visible">${formatInt(
        data.rows.length
      )}</strong> / <strong>${formatInt(data.rows.length)}</strong></span>
    </div>
    <div class="table-wrap">
      <table id="members-table">
        <thead>
          <tr>
            <th class="sortable" data-index="0" data-type="number">#</th>
            <th class="sortable" data-index="1" data-type="text">SteamID64 / ID</th>
            <th class="sortable" data-index="2" data-type="text">Nick</th>
            <th class="sortable" data-index="3" data-type="text">Ingreso</th>
            <th class="sortable" data-index="4" data-type="number">Antiguedad (Dias)</th>
            <th class="sortable" data-index="5" data-type="text">Cumpleaños</th>
            <th class="sortable" data-index="6" data-type="number">Eventos Participados</th>
            <th class="sortable" data-index="7" data-type="number">Mato</th>
            <th class="sortable" data-index="8" data-type="number">Murio</th>
            <th class="sortable" data-index="9" data-type="number">Avg. K/D</th>
            <th class="sortable" data-index="10" data-type="number">Avg. Pts de combate</th>
            <th class="sortable" data-index="11" data-type="number">Avg. Pts de ataque</th>
            <th class="sortable" data-index="12" data-type="number">Avg. Pts de defensa</th>
            <th class="sortable" data-index="13" data-type="number">Avg. Pts de soporte</th>
            <th class="sortable" data-index="14" data-type="number">Avg. Muertes x Min</th>
          </tr>
        </thead>
        <tbody>
          ${rowsHtml}
        </tbody>
      </table>
    </div>
  </div>
  <script>
    (function () {
      const table = document.getElementById("members-table");
      if (!table) return;
      const tbody = table.tBodies[0];
      if (!tbody) return;
      const searchInput = document.getElementById("members-search");
      const visibleLabel = document.getElementById("members-visible");
      const headers = Array.from(table.querySelectorAll("th.sortable"));

      const state = { index: 7, dir: "desc" };

      function normalizeText(value) {
        return String(value || "").toLowerCase();
      }

      function parseCellValue(row, columnIndex, type) {
        const cell = row.cells[columnIndex];
        if (!cell) return type === "number" ? Number.NEGATIVE_INFINITY : "";
        const rawValue = cell.getAttribute("data-sort") || cell.textContent || "";
        if (type === "number") {
          const clean = String(rawValue)
            .replace(/\\./g, "")
            .replace(/,/g, ".")
            .replace(/[^0-9.-]/g, "");
          const numeric = Number(clean);
          return Number.isFinite(numeric) ? numeric : Number.NEGATIVE_INFINITY;
        }
        return normalizeText(rawValue);
      }

      function updateHeaderState() {
        headers.forEach(function (header) {
          header.classList.remove("sort-asc", "sort-desc");
          const index = Number(header.getAttribute("data-index"));
          if (index === state.index) {
            header.classList.add(state.dir === "asc" ? "sort-asc" : "sort-desc");
          }
        });
      }

      function sortRows() {
        const rows = Array.from(tbody.rows);
        const activeHeader = headers.find(function (header) {
          return Number(header.getAttribute("data-index")) === state.index;
        });
        const type = activeHeader?.getAttribute("data-type") || "text";
        rows.sort(function (a, b) {
          const aValue = parseCellValue(a, state.index, type);
          const bValue = parseCellValue(b, state.index, type);
          if (aValue < bValue) return state.dir === "asc" ? -1 : 1;
          if (aValue > bValue) return state.dir === "asc" ? 1 : -1;
          return 0;
        });
        rows.forEach(function (row) {
          tbody.appendChild(row);
        });
      }

      function applyFilter() {
        const term = normalizeText(searchInput && searchInput.value ? searchInput.value.trim() : "");
        let visibleCount = 0;
        Array.from(tbody.rows).forEach(function (row) {
          const show =
            term.length === 0 ||
            normalizeText(row.textContent || "").indexOf(term) !== -1;
          row.style.display = show ? "" : "none";
          const rankCell = row.querySelector("td.rank");
          if (show) {
            visibleCount += 1;
            if (rankCell) rankCell.textContent = String(visibleCount);
          } else if (rankCell) {
            rankCell.textContent = "";
          }
        });
        if (visibleLabel) visibleLabel.textContent = String(visibleCount);
      }

      headers.forEach(function (header) {
        header.addEventListener("click", function () {
          const clickedIndex = Number(header.getAttribute("data-index"));
          if (clickedIndex === state.index) {
            state.dir = state.dir === "asc" ? "desc" : "asc";
          } else {
            state.index = clickedIndex;
            state.dir = clickedIndex === 7 ? "desc" : "asc";
          }
          sortRows();
          updateHeaderState();
          applyFilter();
        });
      });

      if (searchInput) {
        searchInput.addEventListener("input", function () {
          applyFilter();
        });
      }

      sortRows();
      updateHeaderState();
      applyFilter();
    })();
  </script>
</body>
</html>`;

    const fileName = `miembros-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.html`;
    const attachment = new AttachmentBuilder(Buffer.from(html, "utf-8"), {
      name: fileName,
    });

    await interaction.editReply({
      content: `Reporte generado. Miembros: ${formatInt(data.totalMembers)}.`,
      files: [attachment],
    });
  } catch (error) {
    log.commands.error({ err: error, command: "imprimir-miembros", userId: interaction.user.id }, "command failed");
    await interaction.editReply("Error generando el reporte de miembros.");
  }
}

export async function handleLastEvents(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  const days = interaction.options.getInteger("dias");
  const count = interaction.options.getInteger("cantidad");
  if (days !== null && count !== null) {
    await interaction.reply({
      content: "Usá solo una opción: `dias` o `cantidad`.",
    });
    return;
  }

  const events = count ?? 5;
  const query = new URLSearchParams();
  if (days !== null) {
    query.set("days", String(days));
  } else {
    query.set("events", String(events));
  }

  await interaction.deferReply();

  try {
    const response = await fetch(
      `${config.apiUrl}/api/stats/last-events/${interaction.user.id}?${query.toString()}`,
      {
        headers: { "x-bot-api-key": config.botApiKey },
      }
    );

    if (response.status === 404) {
      await interaction.editReply(
        "No encontramos tu cuenta en el roster o todavía no tenés stats vinculadas."
      );
      return;
    }

    if (!response.ok) {
      const text = await response.text();
      await interaction.editReply(
        `No se pudieron obtener tus últimos eventos (${response.status}). ${text}`
      );
      return;
    }

    const data = (await response.json()) as LastEventsApiResponse;
    if (!data.events.length) {
      const emptyWindow = describeWindow(days, days === null ? events : null);
      await interaction.editReply(
        `No hay eventos para mostrar en ${emptyWindow}.`
      );
      return;
    }

    const titleWindow =
      typeof days === "number"
        ? `los últimos ${days} días`
        : `los últimos ${events} eventos`;

    const embed = new EmbedBuilder()
      .setColor(0xc0392b)
      .setTitle(`📅 Tu desempeño en ${titleWindow}`)
      .setDescription(
        "Aquí está tu rendimiento en los eventos recientes."
      )
      .addFields({
        name: "Usuario",
        value: data.member.displayName,
        inline: false,
      })
      .setTimestamp(new Date());

    for (const [index, event] of data.events.entries()) {
      const totalPoints =
        event.aggregate.combat +
        event.aggregate.offense +
        event.aggregate.defense +
        event.aggregate.support;
      const roleLine =
        totalPoints === 0
          ? "**Combate | Ataque | Defensa | Soporte:** El servidor no guardó estas stats."
          : [
              `**Combate:** ${formatInt(event.aggregate.combat)}`,
              `**Ataque:** ${formatInt(event.aggregate.offense)}`,
              `**Defensa:** ${formatInt(event.aggregate.defense)}`,
              `**Soporte:** ${formatInt(event.aggregate.support)}`,
            ].join(" | ");

      const value = [
        `**Evento:** ${event.title}`,
        [
          `**Kills:** ${formatInt(event.aggregate.kills)}`,
          `**Deaths:** ${formatInt(event.aggregate.deaths)}`,
          `**K.p.m:** ${formatFloat(event.averages.killsPerMinute)}`,
          `**K/D:** ${formatFloat(event.aggregate.killDeathRatio)}`,
        ].join(" | "),
        roleLine,
      ].join("\n");

      embed.addFields({
        name: `🔸 Evento ${index + 1}`,
        value: value.slice(0, 1024),
        inline: false,
      });
    }

    await interaction.editReply({ embeds: [embed] });
  } catch (error) {
    log.commands.error({ err: error, command: "ultimos-eventos", userId: interaction.user.id }, "command failed");
    await interaction.editReply("Error consultando tus últimos eventos.");
  }
}
const LEADERBOARD_METRIC_LABELS: Record<string, string> = {
  ascenso: "Ascenso (Combate)",
  kills: "Kills",
  score: "Score Total",
  kdr: "K/D Ratio",
  combat: "Combate",
  offense: "Ataque",
  defense: "Defensa",
  support: "Soporte",
};

const LEADERBOARD_MEDALS = ["🥇", "🥈", "🥉"];

type RankCondorApiResponse = {
  member: { id: string; discordId: string; displayName: string };
  week: {
    weekNumber: number;
    year: number;
    start: string;
    end: string;
    qualifiedMatches: number;
    ascensoScore: number;
    kills: number;
    deaths: number;
    avgKdr: number;
  };
  lastQualifiedMatches: Array<{
    importId: string;
    importedAt: string;
    mapName: string | null;
    kills: number;
    deaths: number;
    kdr: number;
    combat: number;
    offense: number;
    defense: number;
    support: number;
    ascensoScore: number;
  }>;
};

export async function handleTopCondor(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  const metric = interaction.options.getString("metrica") ?? "ascenso";
  const days = interaction.options.getInteger("dias");
  const limit = interaction.options.getInteger("cantidad") ?? 10;

  const query = new URLSearchParams({ metric, limit: String(limit) });
  if (days !== null) {
    query.set("days", String(days));
  } else {
    query.set("period", "week");
  }

  await interaction.deferReply();

  try {
    const response = await fetch(
      `${config.apiUrl}/api/stats/leaderboard?${query.toString()}`,
      { headers: { "x-bot-api-key": config.botApiKey } }
    );

    if (!response.ok) {
      const text = await response.text();
      await interaction.editReply(
        `No se pudo obtener el leaderboard (${response.status}). ${text}`
      );
      return;
    }

    const data = (await response.json()) as LeaderboardApiResponse;

    if (data.leaderboard.length === 0) {
      const windowLabel =
        days !== null ? `los últimos ${days} días` : "la semana actual";
      await interaction.editReply(
        `No hay datos para mostrar en ${windowLabel}.`
      );
      return;
    }

    const windowLabel =
      days !== null ? `Últimos ${days} días` : "Semana actual (GMT-3)";
    const metricLabel = LEADERBOARD_METRIC_LABELS[metric] ?? metric;
    const isFloat = metric === "kdr";

    const lines = data.leaderboard.map((entry, index) => {
      const medal = LEADERBOARD_MEDALS[index] ?? `**${index + 1}.**`;
      const valueStr = isFloat
        ? formatFloat(entry.value)
        : formatInt(entry.value);
      return `${medal} **${entry.displayName}** — ${valueStr} (${formatInt(entry.matches)} ev.)`;
    });

    const embed = new EmbedBuilder()
      .setColor(0xf4d03f)
      .setTitle(`🏔️ Top ${data.leaderboard.length} — ${metricLabel}`)
      .setDescription(`**Ventana:** ${windowLabel}\n\n${lines.join("\n")}`)
      .setTimestamp(new Date());

    await interaction.editReply({ embeds: [embed] });
  } catch (error) {
    log.commands.error({ err: error, command: "top-condor", userId: interaction.user.id }, "command failed");
    await interaction.editReply("Error consultando el leaderboard.");
  }
}

export async function handleRankCondor(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  await interaction.deferReply();

  try {
    const response = await fetch(
      `${config.apiUrl}/api/stats/rank-condor/${interaction.user.id}`,
      { headers: { "x-bot-api-key": config.botApiKey } }
    );

    if (response.status === 404) {
      await interaction.editReply(
        "No encontramos tu cuenta en el roster."
      );
      return;
    }

    if (!response.ok) {
      const text = await response.text();
      await interaction.editReply(
        `No se pudo obtener tu rank Cóndor (${response.status}). ${text}`
      );
      return;
    }

    const data = (await response.json()) as RankCondorApiResponse;
    const { member, week, lastQualifiedMatches } = data;

    const startTs = Math.floor(new Date(week.start).getTime() / 1000);
    const endTs = Math.floor(new Date(week.end).getTime() / 1000);

    let description: string;
    if (week.qualifiedMatches === 0) {
      description = [
        `<t:${startTs}:D> → <t:${endTs}:D>`,
        "",
        "Sin partidas clasificadas esta semana.",
        `Requisitos: **≥ 40 kills de infantería** y **KDR ≥ 1.0**`,
      ].join("\n");
    } else {
      description = [
        `<t:${startTs}:D> → <t:${endTs}:D>`,
        "",
        `Partidas clasificadas: **${week.qualifiedMatches}**`,
        `Puntuación Ascenso: **${formatInt(week.ascensoScore)} pts**`,
        `Kills: **${formatInt(week.kills)}** | Deaths: **${formatInt(week.deaths)}** | K/D avg: **${formatFloat(week.avgKdr)}**`,
      ].join("\n");
    }

    const embed = new EmbedBuilder()
      .setColor(0xf4d03f)
      .setTitle("🏔️ Ascenso del Cóndor")
      .setDescription(description)
      .addFields({
        name: "📛 Jugador",
        value: member.displayName,
        inline: false,
      });

    if (lastQualifiedMatches.length === 0) {
      embed.addFields({
        name: "Últimas partidas clasificadas",
        value: "No hay historial clasificado.",
        inline: false,
      });
    } else {
      for (const [index, match] of lastQualifiedMatches.entries()) {
        const ts = Math.floor(new Date(match.importedAt).getTime() / 1000);
        const mapDisplay = match.mapName ?? "Mapa no disponible";
        const matchValue = [
          `Mapa: ${mapDisplay}  |  <t:${ts}:f>`,
          `Kills: ${formatInt(match.kills)} | Deaths: ${formatInt(match.deaths)} | K/D: ${formatFloat(match.kdr)}`,
          `Combate: ${formatInt(match.combat)} | Ataque: ${formatInt(match.offense)} | Def: ${formatInt(match.defense)} | Sop: ${formatInt(match.support)}`,
          `Ascenso: **${formatInt(match.ascensoScore)} pts**`,
        ].join("\n");
        embed.addFields({
          name: `🔸 Partida ${index + 1}`,
          value: matchValue.slice(0, 1024),
          inline: false,
        });
      }
    }

    embed.setTimestamp(new Date());
    await interaction.editReply({ embeds: [embed] });
  } catch (error) {
    log.commands.error({ err: error, command: "rank-condor", userId: interaction.user.id }, "command failed");
    await interaction.editReply("Error consultando tu Ascenso del Cóndor.");
  }
}

export async function handleTestBirthday(
  interaction: ChatInputCommandInteraction
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: "Este comando solo funciona dentro de un servidor.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const channel = interaction.channel;
  if (!channel?.isTextBased() || channel.isDMBased()) {
    await interaction.reply({
      content: "Este comando debe usarse en un canal de texto del servidor.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const roleId = config.birthdayAnnouncementRoleId;
  if (!roleId) {
    await interaction.reply({
      content:
        "Falta configurar DISCORD_BIRTHDAY_ANNOUNCE_ROLE_ID para probar el saludo.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const content = renderBirthdayAnnouncementMessage(
    config.birthdayAnnouncementMessage,
    interaction.user.id,
    roleId
  );

  await interaction.reply({
    content,
    allowedMentions: {
      parse: [],
      users: [interaction.user.id],
      roles: [roleId],
    },
  });
}

export async function handleAnunciar(
  interaction: ChatInputCommandInteraction,
  _client: Client
): Promise<void> {
  if (!interaction.inGuild() || !interaction.guildId) {
    await interaction.reply({
      content: "Este comando solo funciona dentro de un servidor.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }
  const channel = interaction.channel;
  if (!channel?.isTextBased() || channel.isDMBased()) {
    await interaction.reply({
      content: "Este comando debe usarse en un canal de texto del servidor.",
      flags: MessageFlags.Ephemeral,
    });
    return;
  }

  const mensajeId = interaction.options.getString("mensaje_id", true).trim();
  const canalMensajeOption = interaction.options.getChannel("canal_mensaje");
  const canalOption = interaction.options.getChannel("canal");
  const hora = interaction.options.getString("hora")?.trim();
  const fecha = interaction.options.getString("fecha")?.trim();
  const diasSemanaRaw = interaction.options.getString("dias_semana")?.trim();

  const sourceChannel =
    canalMensajeOption &&
    "messages" in canalMensajeOption &&
    typeof (canalMensajeOption as { messages: { fetch: (id: string) => Promise<unknown> } }).messages?.fetch === "function"
      ? (canalMensajeOption as { messages: { fetch: (id: string) => Promise<Message> } })
      : null;
  const channelToFetchFrom = sourceChannel ?? channel;

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  let sourceMessage;
  try {
    sourceMessage = await channelToFetchFrom.messages.fetch(mensajeId);
  } catch {
    await interaction.editReply(
      "No se pudo encontrar ese mensaje en el canal indicado (o en este canal si no elegiste uno). Revisa el ID y que el canal sea de texto (Modo desarrollador -> clic derecho en el mensaje -> Copiar ID)."
    );
    return;
  }

  const content = sourceMessage.content || "";
  const embedsToSend = embedsToCopy(sourceMessage);
  const embedsJson =
    embedsToSend.length > 0 ? JSON.stringify(embedsToSend) : null;

  const targetChannel: TextBasedChannel =
    canalOption && "send" in canalOption && typeof canalOption.send === "function"
      ? (canalOption as TextBasedChannel)
      : channel;
  const targetChannelId = targetChannel.id;

  const publishNow = !hora && !fecha && !diasSemanaRaw;

  if (publishNow) {
    if (content && content.length > DISCORD_MESSAGE_MAX_LENGTH) {
      await interaction.editReply(
        `El mensaje es demasiado largo. Discord permite hasta ${DISCORD_MESSAGE_MAX_LENGTH} caracteres por mensaje.`
      );
      return;
    }

    try {
      const files = await fetchAttachmentFiles(sourceMessage);
      const payload: {
        content?: string;
        embeds?: unknown[];
        files?: AttachmentBuilder[];
        nonce: string;
        enforceNonce: boolean;
      } = { nonce: interaction.id, enforceNonce: true };
      if (content) payload.content = content;
      if (embedsToSend.length > 0) payload.embeds = embedsToSend;
      if (files.length > 0) payload.files = files;
      await (targetChannel as { send: (opts: object) => Promise<Message> }).send(
        payload
      );
      await interaction.editReply(
        `Anuncio publicado en <#${targetChannelId}>.`
      );
    } catch (err) {
      log.commands.error({ err, command: "anunciar", userId: interaction.user.id }, "anunciar send error");
      if (
        err instanceof DiscordAPIError &&
        err.code === 50035 &&
        content &&
        content.length > DISCORD_MESSAGE_MAX_LENGTH
      ) {
        await interaction.editReply(
          `El mensaje es demasiado largo. Discord permite hasta ${DISCORD_MESSAGE_MAX_LENGTH} caracteres por mensaje.`
        );
        return;
      }

      await interaction.editReply(
        "No se pudo enviar el mensaje en ese canal (permisos o canal no válido)."
      );
    }
    return;
  }

  if (!hora) {
    await interaction.editReply(
      "Si programás con fecha o días recurrentes, tenés que indicar la hora (ej: 14:30)."
    );
    return;
  }

  let scheduledAt: Date;
  let recurrenceDays: string | null = null;

  if (diasSemanaRaw) {
    recurrenceDays = parseDiasSemana(diasSemanaRaw);
    if (!recurrenceDays) {
      await interaction.editReply(
        "Días de la semana no válidos. Usá: lunes, martes, miércoles, jueves, viernes, sábado, domingo (separados por coma)."
      );
      return;
    }
    scheduledAt = nextScheduledAt(hora, recurrenceDays, fecha ?? undefined);
  } else if (fecha) {
    const [hh, mm] = hora.split(":").map(Number);
    const timeStr = `${(Number.isFinite(hh) ? hh : 12).toString().padStart(2, "0")}:${(Number.isFinite(mm) ? mm : 0).toString().padStart(2, "0")}:00`;
    scheduledAt = new Date(`${fecha}T${timeStr}${GMT3}`);
    if (scheduledAt.getTime() <= Date.now()) {
      await interaction.editReply(
        "La fecha y hora indicadas ya pasaron. Usa una fecha futura."
      );
      return;
    }
  } else {
    await interaction.editReply(
      "Indicá fecha (para una sola vez) o días de la semana (para recurrente)."
    );
    return;
  }

  try {
    const attachments = await copyMessageAttachments(sourceMessage);
    const confirmed = await confirmIfSlotTaken(interaction, {
      channelId: targetChannelId,
      scheduledAt,
      recurrenceDays,
    });
    if (!confirmed) return;

    const res = await createAnnouncement({
      guildId: interaction.guildId,
      channelId: targetChannelId,
      content,
      embedsJson,
      attachments,
      scheduledAt: scheduledAt.toISOString(),
      recurrenceDays,
      createdById: interaction.user.id,
    });
    if (!res.ok) {
      const text = await res.text();
      await interaction.editReply({
        content: `Error al programar el anuncio: ${res.status} ${text}`,
        embeds: [],
        components: [],
      });
      return;
    }
    const nextAt = scheduledAt.toLocaleString("es-AR", {
      timeZone: "America/Argentina/Buenos_Aires",
      dateStyle: "short",
      timeStyle: "short",
    });
    await interaction.editReply({
      content: recurrenceDays
        ? `Anuncio programado de forma recurrente. Próxima publicación: ${nextAt} (GMT-3).`
        : `Anuncio programado para ${nextAt} (GMT-3).`,
      embeds: [],
      components: [],
    });
  } catch (err) {
    if (err instanceof AttachmentCopyError) {
      await interaction.editReply(`No se programó el anuncio. ${err.message}`);
      return;
    }
    log.commands.error({ err, command: "anunciar", userId: interaction.user.id }, "anunciar schedule error");
    await interaction.editReply({
      content: "Error de conexión con la API al programar el anuncio.",
      embeds: [],
      components: [],
    });
  }
}
