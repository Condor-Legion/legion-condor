import { Router } from "express";
import { z } from "zod";
import { SYNC_CHUNK_SIZE } from "@legion/shared";
import { getAdminFromRequest, getBotApiKey } from "../auth";
import { prisma } from "../prisma";
import { syncRosterSheet } from "../utils/googleSheets";

export const discordRouter = Router();

const roleSchema = z.object({
  id: z.string(),
  name: z.string(),
});

const memberSchema = z.object({
  discordId: z.string(),
  username: z.string(),
  nickname: z.string().nullable().optional(),
  joinedAt: z.string().datetime().nullable().optional(),
  roles: z.array(roleSchema),
});

const syncBodySchema = z.object({
  members: z.array(memberSchema).min(1),
});

const rosterMemberSchema = z.object({
  discordId: z.string(),
  displayName: z.string().min(1),
  username: z.string().optional(),
  nickname: z.string().nullable().optional(),
  joinedAt: z.string().datetime().nullable().optional(),
  roles: z.array(roleSchema).optional(),
});

const rosterSyncBodySchema = z.object({
  members: z.array(rosterMemberSchema),
});

const accountRequestSchema = z.object({
  discordId: z.string(),
  provider: z.enum(["STEAM", "EPIC", "XBOX_PASS"]),
  providerId: z.string().min(1),
  username: z.string().optional(),
  nickname: z.string().nullable().optional(),
  joinedAt: z.string().datetime().nullable().optional(),
  roles: z.array(roleSchema).optional(),
});

const updateBirthdaySchema = z.object({
  birthday: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
});

const birthdaysByDateQuerySchema = z.object({
  month: z.coerce.number().int().min(1).max(12),
  day: z.coerce.number().int().min(1).max(31),
});

/** Alcanza para 25 MB de adjuntos codificados en base64. */
export const ANNOUNCEMENT_BODY_LIMIT = "35mb";

const announcementAttachmentsInclude = {
  attachments: {
    select: { id: true, name: true },
    orderBy: { position: "asc" },
  },
} as const;

const createAnnouncementSchema = z.object({
  guildId: z.string(),
  channelId: z.string(),
  content: z.string().max(2000).default(""),
  embedsJson: z.string().nullable().optional(),
  attachments: z
    .array(z.object({ name: z.string().min(1), dataBase64: z.string().min(1) }))
    .max(10)
    .default([]),
  scheduledAt: z.string().datetime(),
  recurrenceDays: z.string().nullable().optional(), // "0,1,2" = Dom,Lun,Mar
  createdById: z.string().optional(),
});

const createTemporaryRoleGrantSchema = z.object({
  guildId: z.string(),
  userId: z.string(),
  roleId: z.string(),
  assignedById: z.string().optional(),
  expiresAt: z.string().datetime(),
});

function resolveDisplayName(input: {
  nickname?: string | null;
  displayName?: string;
  username?: string;
  fallback?: string;
}) {
  const nickname = input.nickname?.trim();
  if (nickname) return nickname;
  const displayName = input.displayName?.trim();
  if (displayName) return displayName;
  const username = input.username?.trim();
  if (username) return username;
  return (input.fallback ?? "").trim();
}

function parseBirthdayDate(value: string): Date | null {
  const match = value.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!match) return null;

  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return null;
  }

  const parsed = new Date(Date.UTC(year, month - 1, day));
  if (
    parsed.getUTCFullYear() !== year ||
    parsed.getUTCMonth() !== month - 1 ||
    parsed.getUTCDate() !== day
  ) {
    return null;
  }

  return parsed;
}

export async function requireBotOrAdmin(
  req: import("express").Request,
  res: import("express").Response,
  next: import("express").NextFunction,
) {
  const botKey = getBotApiKey(req);
  const expectedKey = process.env.BOT_API_KEY;
  if (botKey && expectedKey && botKey === expectedKey) return next();
  const admin = await getAdminFromRequest(req);
  if (!admin) return res.status(401).json({ error: "Unauthorized" });
  (req as import("express").Request & { adminId?: string }).adminId = admin.id;
  return next();
}

discordRouter.post("/members/sync", requireBotOrAdmin, async (req, res) => {
  const parsed = syncBodySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payload" });
  }

  const members = parsed.data.members;
  const chunks: (typeof members)[] = [];
  for (let i = 0; i < members.length; i += SYNC_CHUNK_SIZE) {
    chunks.push(members.slice(i, i + SYNC_CHUNK_SIZE));
  }

  for (const batch of chunks) {
    await prisma.$transaction(
      batch.flatMap((member) => {
        const displayName = resolveDisplayName({
          nickname: member.nickname,
          username: member.username,
        });
        return [
          prisma.discordMember.upsert({
            where: { discordId: member.discordId },
            update: {
              username: member.username,
              nickname: member.nickname ?? null,
              joinedAt: member.joinedAt ? new Date(member.joinedAt) : null,
              roles: member.roles,
              isActive: true,
            },
            create: {
              discordId: member.discordId,
              username: member.username,
              nickname: member.nickname ?? null,
              joinedAt: member.joinedAt ? new Date(member.joinedAt) : null,
              roles: member.roles,
              isActive: true,
            },
          }),
          prisma.member.updateMany({
            where: { discordId: member.discordId },
            data: { displayName },
          }),
        ];
      }),
    );
  }

  await prisma.discordMember.updateMany({
    where: {
      discordId: { notIn: members.map((m) => m.discordId) },
    },
    data: { isActive: false },
  });

  return res.json({ ok: true, count: members.length });
});

discordRouter.post("/account-requests", requireBotOrAdmin, async (req, res) => {
  const parsed = accountRequestSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payload" });
  }

  let discordMember = await prisma.discordMember.findUnique({
    where: { discordId: parsed.data.discordId },
  });
  if (!discordMember) {
    if (!parsed.data.username) {
      return res.status(400).json({ error: "Missing username for new member" });
    }
    discordMember = await prisma.discordMember.create({
      data: {
        discordId: parsed.data.discordId,
        username: parsed.data.username,
        nickname: parsed.data.nickname ?? null,
        joinedAt: parsed.data.joinedAt ? new Date(parsed.data.joinedAt) : null,
        roles: parsed.data.roles ?? [],
        isActive: true,
      },
    });
  }

  const displayName = resolveDisplayName({
    nickname: discordMember.nickname,
    username: discordMember.username,
  });

  const existing = await prisma.gameAccount.findUnique({
    where: {
      provider_providerId: {
        provider: parsed.data.provider,
        providerId: parsed.data.providerId,
      },
    },
    include: {
      member: {
        select: { discordId: true },
      },
    },
  });
  if (existing && existing.member.discordId !== parsed.data.discordId) {
    return res.status(409).json({ error: "Account already exists" });
  }

  const member = await prisma.member.upsert({
    where: { discordId: parsed.data.discordId },
    update: { displayName, isActive: true },
    create: { discordId: parsed.data.discordId, displayName, isActive: true },
  });

  if (existing) {
    const account = await prisma.gameAccount.update({
      where: { id: existing.id },
      data: { approved: true },
    });

    await prisma.playerMatchStats.updateMany({
      where: {
        providerId: account.providerId,
        gameAccountId: null,
      },
      data: { gameAccountId: account.id },
    });

    return res.status(200).json({ account, alreadyExisted: true });
  }

  const created = await prisma.gameAccount.create({
    data: {
      memberId: member.id,
      provider: parsed.data.provider,
      providerId: parsed.data.providerId,
      approved: true,
    },
  });

  await prisma.playerMatchStats.updateMany({
    where: {
      providerId: created.providerId,
      gameAccountId: null,
    },
    data: { gameAccountId: created.id },
  });

  return res.status(201).json({ account: created });
});

discordRouter.post("/roster/sync", requireBotOrAdmin, async (req, res) => {
  const parsed = rosterSyncBodySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payload" });
  }

  const members = parsed.data.members;
  const chunks: (typeof members)[] = [];
  for (let i = 0; i < members.length; i += SYNC_CHUNK_SIZE) {
    chunks.push(members.slice(i, i + SYNC_CHUNK_SIZE));
  }

  for (const batch of chunks) {
    await prisma.$transaction(
      batch.flatMap((member) => {
        const displayName = resolveDisplayName({
          nickname: member.nickname,
          displayName: member.displayName,
          username: member.username,
        });
        return [
          prisma.member.upsert({
            where: { discordId: member.discordId },
            update: { displayName, isActive: true },
            create: {
              discordId: member.discordId,
              displayName,
              isActive: true,
            },
          }),
          prisma.discordMember.upsert({
            where: { discordId: member.discordId },
            update: {
              username: member.username ?? member.displayName,
              nickname: member.nickname ?? null,
              joinedAt: member.joinedAt ? new Date(member.joinedAt) : null,
              roles: member.roles ?? [],
              isActive: true,
            },
            create: {
              discordId: member.discordId,
              username: member.username ?? member.displayName,
              nickname: member.nickname ?? null,
              joinedAt: member.joinedAt ? new Date(member.joinedAt) : null,
              roles: member.roles ?? [],
              isActive: true,
            },
          }),
        ];
      }),
    );
  }

  const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
  await prisma.member.updateMany({
    where: {
      discordId: { notIn: members.map((m) => m.discordId) },
      createdAt: { lte: cutoff },
    },
    data: { isActive: false },
  });

  const sheetRows = members.map((member) => ({
    discordId: member.discordId,
    username: member.username ?? member.displayName,
    displayName: resolveDisplayName({
      nickname: member.nickname,
      displayName: member.displayName,
      username: member.username,
    }),
    joinedAt: member.joinedAt ?? null,
    roleIds: (member.roles ?? []).map((role) => role.id),
  }));
  await syncRosterSheet(sheetRows);

  return res.json({
    ok: true,
    count: members.length,
    sheetUpdated: true,
  });
});

discordRouter.patch(
  "/members/:discordId/birthday",
  requireBotOrAdmin,
  async (req, res) => {
    const parsed = updateBirthdaySchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: "Invalid payload" });
    }

    const birthday = parseBirthdayDate(parsed.data.birthday);
    if (!birthday) {
      return res
        .status(400)
        .json({ error: "Invalid birthday format. Expected YYYY-MM-DD." });
    }

    const updated = await prisma.discordMember.updateMany({
      where: { discordId: req.params.discordId },
      data: { birthday },
    });

    if (updated.count === 0) {
      return res.status(404).json({ error: "DiscordMember not found" });
    }

    return res.json({
      ok: true,
      discordId: req.params.discordId,
      birthday: parsed.data.birthday,
    });
  }
);

discordRouter.get("/birthdays/by-date", requireBotOrAdmin, async (req, res) => {
  const parsed = birthdaysByDateQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid query" });
  }

  const { month, day } = parsed.data;
  const birthdays = await prisma.$queryRaw<Array<{ discordId: string }>>`
    SELECT "discordId"
    FROM "DiscordMember"
    WHERE "isActive" = true
      AND "birthday" IS NOT NULL
      AND EXTRACT(MONTH FROM "birthday") = ${month}
      AND EXTRACT(DAY FROM "birthday") = ${day}
    ORDER BY "discordId" ASC
  `;

  return res.json({
    ok: true,
    month,
    day,
    birthdays,
  });
});

// --- Anuncios programados (comando /anunciar del bot) ---

discordRouter.post("/announcements", requireBotOrAdmin, async (req, res) => {
  const parsed = createAnnouncementSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
  }
  const data = parsed.data;
  const created = await prisma.scheduledAnnouncement.create({
    data: {
      guildId: data.guildId,
      channelId: data.channelId,
      content: data.content,
      embedsJson: data.embedsJson ?? null,
      scheduledAt: new Date(data.scheduledAt),
      recurrenceDays: data.recurrenceDays ?? null,
      createdById: data.createdById ?? null,
      attachments: {
        create: data.attachments.map((attachment, position) => ({
          position,
          name: attachment.name,
          data: Buffer.from(attachment.dataBase64, "base64"),
        })),
      },
    },
    include: announcementAttachmentsInclude,
  });
  return res.status(201).json(created);
});

discordRouter.get("/announcements", requireBotOrAdmin, async (req, res) => {
  const guildId = typeof req.query.guildId === "string" ? req.query.guildId : null;
  if (!guildId) {
    return res.status(400).json({ error: "guildId is required" });
  }
  const announcements = await prisma.scheduledAnnouncement.findMany({
    where: { guildId },
    orderBy: { scheduledAt: "asc" },
    include: announcementAttachmentsInclude,
  });
  return res.json(announcements);
});

discordRouter.get("/announcements/due", requireBotOrAdmin, async (_req, res) => {
  const now = new Date();
  const due = await prisma.scheduledAnnouncement.findMany({
    where: { scheduledAt: { lte: now } },
    orderBy: { scheduledAt: "asc" },
    include: announcementAttachmentsInclude,
  });
  return res.json(due);
});

discordRouter.get("/announcements/attachments/:id", requireBotOrAdmin, async (req, res) => {
  const attachment = await prisma.scheduledAnnouncementAttachment.findUnique({
    where: { id: req.params.id },
  });
  if (!attachment) return res.status(404).json({ error: "Not found" });
  return res.type("application/octet-stream").send(Buffer.from(attachment.data));
});

discordRouter.patch("/announcements/:id", requireBotOrAdmin, async (req, res) => {
  const id = req.params.id;
  const body = z.object({ scheduledAt: z.string().datetime() }).safeParse(req.body);
  if (!body.success) {
    return res.status(400).json({ error: "scheduledAt (ISO) required" });
  }
  const updated = await prisma.scheduledAnnouncement.update({
    where: { id },
    data: { scheduledAt: new Date(body.data.scheduledAt) },
  });
  return res.json(updated);
});

discordRouter.delete("/announcements/:id", requireBotOrAdmin, async (req, res) => {
  const guildId = typeof req.query.guildId === "string" ? req.query.guildId : undefined;
  const { count } = await prisma.scheduledAnnouncement.deleteMany({
    where: { id: req.params.id, ...(guildId ? { guildId } : {}) },
  });
  if (count === 0) return res.status(404).json({ error: "Not found" });
  return res.status(204).send();
});

discordRouter.post("/temporary-roles", requireBotOrAdmin, async (req, res) => {
  const parsed = createTemporaryRoleGrantSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: "Invalid payload", details: parsed.error.flatten() });
  }

  const data = parsed.data;
  const requestedExpiresAt = new Date(data.expiresAt);
  const existingGrant = await prisma.temporaryDiscordRoleGrant.findUnique({
    where: {
      guildId_userId_roleId: {
        guildId: data.guildId,
        userId: data.userId,
        roleId: data.roleId,
      },
    },
    select: { expiresAt: true },
  });
  const expiresAt = existingGrant && existingGrant.expiresAt > new Date()
    ? new Date(existingGrant.expiresAt.getTime() + (requestedExpiresAt.getTime() - Date.now()))
    : requestedExpiresAt;

  const grant = await prisma.temporaryDiscordRoleGrant.upsert({
    where: {
      guildId_userId_roleId: {
        guildId: data.guildId,
        userId: data.userId,
        roleId: data.roleId,
      },
    },
    update: {
      expiresAt,
      assignedById: data.assignedById ?? null,
    },
    create: {
      guildId: data.guildId,
      userId: data.userId,
      roleId: data.roleId,
      assignedById: data.assignedById ?? null,
      expiresAt,
    },
  });

  return res.status(201).json(grant);
});

discordRouter.get("/temporary-roles", requireBotOrAdmin, async (req, res) => {
  const guildId = typeof req.query.guildId === "string" ? req.query.guildId : null;
  const roleId = typeof req.query.roleId === "string" ? req.query.roleId : undefined;
  if (!guildId) {
    return res.status(400).json({ error: "guildId is required" });
  }

  const grants = await prisma.temporaryDiscordRoleGrant.findMany({
    where: {
      guildId,
      ...(roleId ? { roleId } : {}),
      expiresAt: { gt: new Date() },
    },
    orderBy: { expiresAt: "asc" },
  });

  return res.json(grants);
});

discordRouter.get("/temporary-roles/due", requireBotOrAdmin, async (_req, res) => {
  const due = await prisma.temporaryDiscordRoleGrant.findMany({
    where: { expiresAt: { lte: new Date() } },
    orderBy: { expiresAt: "asc" },
  });
  return res.json(due);
});

discordRouter.patch("/temporary-roles/:id", requireBotOrAdmin, async (req, res) => {
  const body = z.object({ expiresAt: z.string().datetime() }).safeParse(req.body);
  if (!body.success) {
    return res.status(400).json({ error: "expiresAt (ISO) required" });
  }

  const updated = await prisma.temporaryDiscordRoleGrant.update({
    where: { id: req.params.id },
    data: { expiresAt: new Date(body.data.expiresAt) },
  });
  return res.json(updated);
});

discordRouter.delete("/temporary-roles/:id", requireBotOrAdmin, async (req, res) => {
  await prisma.temporaryDiscordRoleGrant.delete({ where: { id: req.params.id } });
  return res.status(204).send();
});
